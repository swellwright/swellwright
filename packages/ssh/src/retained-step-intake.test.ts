import assert from 'node:assert/strict';
import { it } from 'node:test';

import type { RetainedStepContext, StepObservation } from './retained-step-evidence.js';
import { createRetainedStepIntake } from './retained-step-intake.js';

const context: RetainedStepContext = {
  binding: {
    attemptId: 'attempt-a',
    expectedSha256: 'a'.repeat(64),
    scope: 'root',
    loginUid: 0,
    effectiveUid: 0,
    destinationId: 'destination-a',
    destinationRevision: 2,
    accessId: 'access-a',
    accessRevision: 3,
  },
  host: { bootId: 'boot-a', invocationId: 'invocation-a', groupId: 'group-a' },
  inputId: 'synthetic-input-a',
};
const origin = { context, generation: 1 };
const inputId = context.inputId;

function fact(position: number, sequence: number, observation: StepObservation) {
  return { position, sequence, observation };
}

function batch(from: number, records: readonly unknown[], overrides: Record<string, unknown> = {}) {
  return { ...origin, from, to: from + records.length, records, ...overrides };
}

const member = fact(0, 1, { kind: 'member-populated' });
const closed = fact(1, 3, { kind: 'admission-closed' });
const empty = fact(2, 8, { kind: 'recursive-empty' });
const recheck = fact(3, 10, { kind: 'cleanup-recheck', inputId });
const ack = fact(4, 20, { kind: 'cleanup-ack', inputId, recheckSequence: 10 });
const prefix = [member, closed, empty, recheck];

it('gives the same assessment for a full or split contiguous trace with sequence gaps', () => {
  const start = createRetainedStepIntake(origin);
  const full = start.ingest(batch(0, [...prefix, ack]));
  const first = start.ingest(batch(0, prefix));
  const second = first.reader.ingest(batch(4, [ack]));
  assert.equal(first.reader.assessment.cleanupEligible, true);
  assert.deepEqual(
    [full.diagnostic, second.diagnostic, full.reader.cursor, second.reader.cursor],
    ['accepted', 'accepted', 5, 5],
  );
  assert.deepEqual(second.reader.assessment, full.reader.assessment);
  assert.equal(full.reader.assessment.cleanupConfirmed, true);
  assert.equal(start.cursor, 0);
});

it('preserves delivery order rather than promoting a late first observation', () => {
  const start = createRetainedStepIntake(origin);
  const delayedMember = fact(1, 1, member.observation);
  const earlyClose = fact(0, 3, closed.observation);
  const result = start.ingest(batch(0, [earlyClose, delayedMember, empty, recheck, ack]));
  assert.equal(result.diagnostic, 'accepted');
  assert.equal(result.reader.assessment.cleanupConfirmed, false);
});

it('treats a group signal as nonterminal and not evidence of group quiescence', () => {
  const signal = fact(2, 8, { kind: 'group-signal-observed' });
  const result = createRetainedStepIntake(origin).ingest(batch(0, [member, closed, signal]));
  assert.equal(result.diagnostic, 'accepted');
  assert.deepEqual(result.reader.assessment, {
    outcome: { kind: 'unknown' },
    quiescenceProved: false,
    cleanupEligible: false,
    cleanupConfirmed: false,
    blocked: false,
  });
});

it('recognizes a prior range exactly without advancing or refreshing its reader', () => {
  const accepted = createRetainedStepIntake(origin).ingest(batch(0, prefix)).reader;
  const exact = accepted.ingest(batch(2, [{ ...empty }, { ...recheck }]));
  assert.equal(exact.diagnostic, 'repeated');
  assert.equal(exact.reader, accepted);
});

it('retains the original record when the caller later mutates its input object', () => {
  const observation = { kind: 'exit-observed', code: 17 } as const;
  const mutable = { ...observation, code: 17 };
  const accepted = createRetainedStepIntake(origin).ingest(batch(0, [fact(0, 1, mutable)])).reader;
  mutable.code = 0;
  const replay = accepted.ingest(batch(0, [fact(0, 1, observation)]));
  assert.deepEqual(
    [replay.diagnostic, replay.reader.assessment.outcome],
    ['repeated', { kind: 'exit', code: 17 }],
  );
});

it('rejects a changed repeat and suppresses earlier cleanup eligibility', () => {
  const accepted = createRetainedStepIntake(origin).ingest(batch(0, prefix)).reader;
  const changed = accepted.ingest(batch(2, [fact(2, 8, { kind: 'group-unavailable' })]));
  assert.deepEqual(
    [changed.diagnostic, changed.reader.cursor, changed.reader.assessment.cleanupEligible],
    ['record-conflict', 4, false],
  );
  assert.equal(changed.reader.assessment.quiescenceProved, true);
});

it('refuses a cold tail even with the correct attempt and recheck reference', () => {
  const result = createRetainedStepIntake(origin).ingest(batch(4, [ack]));
  assert.deepEqual([result.diagnostic, result.reader.cursor], ['position', 0]);
});

it('does not append a tail piggybacked on a partial replay', () => {
  const disconnected = createRetainedStepIntake(origin)
    .ingest(batch(0, prefix))
    .reader.disconnect();
  const first = disconnected.ingest(batch(0, prefix.slice(0, 2)));
  const mixed = first.reader.ingest(batch(2, [empty, recheck, ack]));
  assert.deepEqual(
    [mixed.diagnostic, mixed.reader.cursor, mixed.reader.assessment.cleanupConfirmed],
    ['replay-required', 4, false],
  );
});

it('rejects a missing position and never advances a partial batch', () => {
  const result = createRetainedStepIntake(origin).ingest(batch(0, [member, empty]));
  assert.deepEqual([result.diagnostic, result.reader.cursor], ['position', 0]);
});

it('rejects a corrupted last observation before accepting any fact in the batch', () => {
  const invalid = { ...recheck, observation: { kind: 'cleanup-recheck' } };
  const result = createRetainedStepIntake(origin).ingest(
    batch(0, [member, closed, empty, invalid]),
  );
  assert.deepEqual([result.diagnostic, result.reader.cursor], ['invalid-batch', 0]);
  assert.equal(result.reader.assessment.quiescenceProved, false);
});

it('rejects different contents for the same record sequence at another position', () => {
  const result = createRetainedStepIntake(origin).ingest(
    batch(0, [member, closed, fact(2, 3, { kind: 'recursive-empty' })]),
  );
  assert.deepEqual([result.diagnostic, result.reader.cursor], ['record-conflict', 0]);
});

for (const [label, overrides] of [
  ['generation', { generation: 2 }],
  ['boot', { context: { ...context, host: { ...context.host, bootId: 'other-boot' } } }],
  ['invocation', { context: { ...context, host: { ...context.host, invocationId: 'other' } } }],
  ['group', { context: { ...context, host: { ...context.host, groupId: 'other' } } }],
  [
    'access revision',
    { context: { ...context, binding: { ...context.binding, accessRevision: 4 } } },
  ],
  [
    'destination revision',
    { context: { ...context, binding: { ...context.binding, destinationRevision: 3 } } },
  ],
  [
    'script SHA',
    { context: { ...context, binding: { ...context.binding, expectedSha256: 'b'.repeat(64) } } },
  ],
  ['attempt', { context: { ...context, binding: { ...context.binding, attemptId: 'another' } } }],
  ['original input', { context: { ...context, inputId: 'another' } }],
] as const) {
  it(`refuses a different ${label} without advancing the accepted cursor`, () => {
    const accepted = createRetainedStepIntake(origin).ingest(batch(0, prefix)).reader;
    const denied = accepted.ingest(batch(4, [ack], overrides));
    assert.deepEqual(
      [denied.diagnostic, denied.reader.cursor, denied.reader.assessment.cleanupEligible],
      ['identity-mismatch', 4, false],
    );
  });
}

it('requires replay from the beginning of the exact accepted prefix after a disconnect', () => {
  const ready = createRetainedStepIntake(origin).ingest(batch(0, prefix)).reader;
  const disconnected = ready.disconnect();
  assert.equal(disconnected.assessment.cleanupEligible, false);
  assert.equal(disconnected.ingest(batch(4, [ack])).diagnostic, 'replay-required');
  assert.equal(disconnected.ingest(batch(2, prefix.slice(2))).diagnostic, 'replay-required');
  const verified = disconnected.ingest(batch(0, prefix.slice(0, 2)));
  assert.equal(verified.diagnostic, 'replay-progress');
  assert.equal(verified.reader.ingest(batch(4, [ack])).diagnostic, 'replay-required');
  const complete = verified.reader.ingest(batch(2, prefix.slice(2)));
  assert.deepEqual(
    [complete.diagnostic, complete.reader.cursor, complete.reader.assessment.cleanupEligible],
    ['replay-complete', 4, false],
  );
});

it('cannot recover a changed prefix even if its tail is correct', () => {
  const disconnected = createRetainedStepIntake(origin)
    .ingest(batch(0, prefix))
    .reader.disconnect();
  const wrong = disconnected.ingest(batch(0, [member, fact(1, 3, { kind: 'late-output' })]));
  assert.equal(wrong.diagnostic, 'record-conflict');
  assert.equal(wrong.reader.ingest(batch(2, prefix.slice(2))).diagnostic, 'replay-required');
});

it('does not confirm a pre-break recheck with a post-replay acknowledgement', () => {
  const disconnected = createRetainedStepIntake(origin)
    .ingest(batch(0, prefix))
    .reader.disconnect();
  const recovered = disconnected.ingest(batch(0, prefix)).reader;
  const result = recovered.ingest(batch(4, [ack]));
  assert.deepEqual(
    [result.diagnostic, result.reader.cursor, result.reader.assessment.cleanupConfirmed],
    ['stale-recheck', 4, false],
  );
});

it('preserves a real journal disconnect in the supplied order between recheck and acknowledgement', () => {
  const ready = createRetainedStepIntake(origin).ingest(batch(0, prefix)).reader;
  const disconnected = fact(4, 15, { kind: 'journal-disconnected' });
  const laterAck = fact(5, 20, ack.observation);
  const result = ready.ingest(batch(4, [disconnected, laterAck]));
  assert.deepEqual(
    [
      result.diagnostic,
      result.reader.assessment.cleanupEligible,
      result.reader.assessment.cleanupConfirmed,
    ],
    ['accepted', false, false],
  );
});

it('allows a new recheck and acknowledgement after exact replay without inventing a sequence', () => {
  const disconnected = createRetainedStepIntake(origin)
    .ingest(batch(0, prefix))
    .reader.disconnect();
  const recovered = disconnected.ingest(batch(0, prefix)).reader;
  const late = recovered.ingest(batch(4, [fact(4, 20, { kind: 'late-output' })]));
  assert.equal(late.reader.assessment.cleanupEligible, false);
  const fresh = late.reader.ingest(batch(5, [fact(5, 24, recheck.observation)]));
  assert.equal(fresh.reader.assessment.cleanupEligible, true);
  const result = fresh.reader.ingest(
    batch(6, [fact(6, 31, { kind: 'cleanup-ack', inputId, recheckSequence: 24 })]),
  );
  assert.equal(result.reader.assessment.cleanupConfirmed, true);
});

it('does not refresh an old recheck by accepting a same-sequence duplicate at a new position', () => {
  const disconnected = createRetainedStepIntake(origin)
    .ingest(batch(0, prefix))
    .reader.disconnect();
  const recovered = disconnected.ingest(batch(0, prefix)).reader;
  const duplicate = recovered.ingest(batch(4, [fact(4, recheck.sequence, recheck.observation)]));
  assert.deepEqual(
    [duplicate.diagnostic, duplicate.reader.cursor, duplicate.reader.assessment.cleanupEligible],
    ['accepted', 5, false],
  );
});

const partial = [member, closed];
const brokenAck = fact(4, 20, ack.observation);

for (const breakKind of ['disconnect', 'refusal'] as const) {
  for (const delivery of ['single page', 'split pages'] as const) {
    it(`does not finish a pre-break group proof after ${breakKind} with ${delivery}`, () => {
      const reader = createRetainedStepIntake(origin).ingest(batch(0, partial)).reader;
      const broken =
        breakKind === 'disconnect'
          ? reader.disconnect()
          : reader.ingest(batch(3, [recheck])).reader;
      const recovered = broken.ingest(batch(0, partial)).reader;
      const tail = [empty, recheck, brokenAck];
      const result =
        delivery === 'single page'
          ? recovered.ingest(batch(2, tail))
          : recovered.ingest(batch(2, tail.slice(0, 1))).reader.ingest(batch(3, tail.slice(1)));
      assert.deepEqual(
        [
          result.diagnostic,
          result.reader.assessment.quiescenceProved,
          result.reader.assessment.cleanupConfirmed,
        ],
        ['accepted', false, false],
      );
    });
  }
}

it('can prove quiescence from a new complete chain after verified replay', () => {
  const broken = createRetainedStepIntake(origin).ingest(batch(0, partial)).reader.disconnect();
  const recovered = broken.ingest(batch(0, partial)).reader;
  const freshChain = [
    fact(2, 8, member.observation),
    fact(3, 10, closed.observation),
    fact(4, 14, empty.observation),
    fact(5, 15, recheck.observation),
    fact(6, 20, { kind: 'cleanup-ack', inputId, recheckSequence: 15 }),
  ];
  const result = recovered.ingest(batch(2, freshChain));
  assert.deepEqual(
    [
      result.diagnostic,
      result.reader.assessment.quiescenceProved,
      result.reader.assessment.cleanupConfirmed,
    ],
    ['accepted', true, true],
  );
});

it('does not let a later break upgrade history across an earlier boundary', () => {
  const broken = createRetainedStepIntake(origin).ingest(batch(0, partial)).reader.disconnect();
  const recovered = broken.ingest(batch(0, partial)).reader;
  const middle = recovered.ingest(batch(2, [empty])).reader;
  const secondBreak = middle.disconnect();
  const complete = secondBreak.ingest(batch(0, [...partial, empty]));
  const after = complete.reader.ingest(batch(3, [recheck, brokenAck]));
  assert.deepEqual(
    [
      after.diagnostic,
      after.reader.assessment.quiescenceProved,
      after.reader.assessment.cleanupConfirmed,
    ],
    ['accepted', false, false],
  );
});

it('preserves established group proof through two separate replays without reviving old rechecks', () => {
  const first = createRetainedStepIntake(origin).ingest(batch(0, prefix)).reader.disconnect();
  const recovered = first.ingest(batch(0, prefix)).reader;
  const freshCheck = fact(4, 20, recheck.observation);
  const middle = recovered.ingest(batch(4, [freshCheck])).reader;
  assert.equal(middle.assessment.cleanupEligible, true);
  const twice = middle.disconnect().ingest(batch(0, [...prefix, freshCheck])).reader;
  assert.deepEqual(
    [
      twice.assessment.quiescenceProved,
      twice.assessment.cleanupEligible,
      twice.assessment.cleanupConfirmed,
    ],
    [true, false, false],
  );
});

it('keeps historically confirmed cleanup across an intake refusal', () => {
  const ready = createRetainedStepIntake(origin).ingest(batch(0, [...prefix, ack])).reader;
  const result = ready.ingest(batch(6, [fact(6, 21, { kind: 'late-output' })]));
  assert.deepEqual(
    [
      result.diagnostic,
      result.reader.assessment.cleanupConfirmed,
      result.reader.assessment.cleanupEligible,
    ],
    ['position', true, false],
  );
});

function lateFacts(from: number, count: number) {
  return Array.from({ length: count }, (_, i) =>
    fact(from + i, from + i + 1, { kind: 'late-output' }),
  );
}

it('accepts 64 entries at once and refuses 65 without advancing', () => {
  const start = createRetainedStepIntake(origin);
  assert.equal(start.ingest(batch(0, lateFacts(0, 64))).reader.cursor, 64);
  const excess = start.ingest(batch(0, lateFacts(0, 65)));
  assert.deepEqual([excess.diagnostic, excess.reader.cursor], ['limit', 0]);
});

it('accepts 256 retained entries, refuses a 257th, and replays all 256 without eviction', () => {
  let reader = createRetainedStepIntake(origin);
  for (let from = 0; from < 256; from += 64) {
    reader = reader.ingest(batch(from, lateFacts(from, 64))).reader;
  }
  assert.equal(reader.cursor, 256);
  const excess = reader.ingest(batch(256, lateFacts(256, 1)));
  assert.deepEqual([excess.diagnostic, excess.reader.cursor], ['limit', 256]);
  reader = excess.reader;
  for (let from = 0; from < 256; from += 64) {
    const replay = reader.ingest(batch(from, lateFacts(from, 64)));
    assert.equal(replay.diagnostic, from === 192 ? 'replay-complete' : 'replay-progress');
    reader = replay.reader;
  }
  assert.equal(reader.cursor, 256);
});

it('measures identifiers in UTF-8 bytes and rejects 129 bytes', () => {
  const maximum = { ...context, inputId: 'é'.repeat(64) };
  const pinned = { ...origin, context: maximum };
  const start = createRetainedStepIntake(pinned);
  assert.equal(start.ingest(batch(0, [member], pinned)).diagnostic, 'accepted');
  const excess = { ...origin, context: { ...maximum, inputId: `${maximum.inputId}x` } };
  assert.equal(start.ingest(batch(0, [member], excess)).diagnostic, 'limit');
});

it('accepts the largest safe sequence but rejects the next integer', () => {
  const start = createRetainedStepIntake(origin);
  const largest = fact(0, Number.MAX_SAFE_INTEGER, member.observation);
  assert.equal(start.ingest(batch(0, [largest])).diagnostic, 'accepted');
  const unsafe = { ...largest, sequence: largest.sequence + 1 };
  assert.equal(start.ingest(batch(0, [unsafe])).diagnostic, 'invalid-batch');
});

it('rejects an incomplete batch envelope rather than inferring the end cursor', () => {
  const start = createRetainedStepIntake(origin);
  assert.equal(start.ingest({ ...origin, from: 0, records: [member] }).diagnostic, 'invalid-batch');
});
