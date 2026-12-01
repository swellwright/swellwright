import assert from 'node:assert/strict';
import { it } from 'node:test';

import { reduceRetainedStepEvidence } from './retained-step-evidence.js';
import type {
  RetainedStepContext,
  RetainedStepEvidence,
  StepObservation,
} from './retained-step-evidence.js';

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

function entry(
  sequence: number,
  observation: StepObservation,
  override: Partial<RetainedStepEvidence> = {},
): RetainedStepEvidence {
  return { sequence, binding: context.binding, host: context.host, observation, ...override };
}

function assess(...journal: RetainedStepEvidence[]) {
  return reduceRetainedStepEvidence(context, journal);
}

const member = entry(1, { kind: 'member-populated' });
const closed = entry(2, { kind: 'admission-closed' });
const empty = entry(6, { kind: 'recursive-empty' });
const recheck = entry(7, { kind: 'cleanup-recheck', inputId: context.inputId });
const ack = entry(8, { kind: 'cleanup-ack', inputId: context.inputId, recheckSequence: 7 });

it('records a natural exit 0 on the complete trace', () => {
  assert.deepEqual(
    assess(member, closed, entry(3, { kind: 'exit-observed', code: 0 }), empty, recheck, ack),
    {
      outcome: { kind: 'exit', code: 0 },
      quiescenceProved: true,
      cleanupEligible: false,
      cleanupConfirmed: true,
      blocked: false,
    },
  );
});

it('records a nonzero exit 17 on the complete trace', () => {
  const result = assess(
    member,
    closed,
    entry(3, { kind: 'exit-observed', code: 17 }),
    empty,
    recheck,
    ack,
  );
  assert.deepEqual(result, {
    outcome: { kind: 'exit', code: 17 },
    quiescenceProved: true,
    cleanupEligible: false,
    cleanupConfirmed: true,
    blocked: false,
  });
});

it('records a positively observed kill after stop and late output', () => {
  const result = assess(
    member,
    closed,
    entry(3, { kind: 'stop-requested' }),
    entry(4, { kind: 'late-output' }),
    entry(5, { kind: 'kill-observed' }),
    empty,
    recheck,
    ack,
  );
  assert.deepEqual(result, {
    outcome: { kind: 'signal_kill' },
    quiescenceProved: true,
    cleanupEligible: false,
    cleanupConfirmed: true,
    blocked: false,
  });
});

const groupSignal = { kind: 'group-signal-observed' } as const;

it('does not rewrite an observed exit when a signal is observed in the remaining group', () => {
  const result = assess(
    member,
    closed,
    entry(3, { kind: 'exit-observed', code: 17 }),
    entry(5, groupSignal),
    empty,
    recheck,
    ack,
  );
  assert.deepEqual(
    [result.outcome, result.blocked, result.cleanupConfirmed],
    [{ kind: 'exit', code: 17 }, false, true],
  );
});

it('does not establish an outcome or quiescence from a signal observed in the group', () => {
  const result = assess(member, closed, entry(5, groupSignal), recheck, ack);
  assert.deepEqual(result, {
    outcome: { kind: 'unknown' },
    quiescenceProved: false,
    cleanupEligible: false,
    cleanupConfirmed: false,
    blocked: false,
  });
});

it('does not prove quiescence when the leader exited but the group is still populated', () => {
  const result = assess(
    member,
    closed,
    entry(3, { kind: 'exit-observed', code: 0 }),
    entry(4, { kind: 'populated' }),
  );
  assert.equal(result.quiescenceProved, false);
});

it('does not turn a stop request into an observed outcome', () => {
  const result = assess(member, closed, entry(3, { kind: 'stop-requested' }));
  assert.deepEqual(result.outcome, { kind: 'unknown' });
});

it('does not reuse an empty read taken before admission was closed', () => {
  const result = assess(
    member,
    entry(2, { kind: 'recursive-empty' }),
    entry(3, { kind: 'admission-closed' }),
  );
  assert.equal(result.quiescenceProved, false);
});

it('requires a positively established member, not only an empty retained group', () => {
  assert.equal(assess(closed, empty).quiescenceProved, false);
});

it('does not count disappearance of a previously populated group as empty', () => {
  const result = assess(member, closed, entry(3, { kind: 'group-unavailable' }));
  assert.equal(result.quiescenceProved, false);
});

for (const key of ['bootId', 'invocationId', 'groupId'] as const) {
  it(`blocks new proof after ${key} differs from the original host context`, () => {
    const mismatch = entry(
      4,
      { kind: 'recursive-empty' },
      { host: { ...context.host, [key]: 'other' } },
    );
    const result = assess(member, closed, mismatch, empty, recheck, ack);
    assert.deepEqual([result.blocked, result.quiescenceProved], [true, false]);
  });
}

for (const mismatch of [
  { attemptId: 'other-attempt' },
  { expectedSha256: 'b'.repeat(64) },
  { scope: 'sudo', loginUid: 1000 },
  { loginUid: 1000 },
  { effectiveUid: 1000 },
  { destinationId: 'other-destination' },
  { destinationRevision: 1 },
  { accessId: 'other-access' },
  { accessRevision: 4 },
] satisfies Partial<RetainedStepContext['binding']>[]) {
  it(`blocks new proof on a conflicting ${Object.keys(mismatch).join('/')} binding`, () => {
    const conflict = entry(
      4,
      { kind: 'recursive-empty' },
      { binding: { ...context.binding, ...mismatch } },
    );
    const result = assess(member, closed, conflict, empty, recheck, ack);
    assert.deepEqual([result.blocked, result.quiescenceProved], [true, false]);
  });
}

it('treats a semantic duplicate of an earlier accepted read as idempotent', () => {
  const copied = entry(
    7,
    { inputId: context.inputId, kind: 'cleanup-recheck' },
    { host: { ...context.host } },
  );
  assert.equal(assess(member, closed, empty, recheck, copied, ack, copied).cleanupConfirmed, true);
});

for (const kind of ['journal-disconnected', 'group-unavailable'] as const) {
  const reset = entry(8, { kind });
  const late = entry(9, { kind: 'late-output' });
  const delayedAck = entry(10, ack.observation);

  it(`refuses a new cleanup acknowledgement across ${kind} in either arrival order`, () => {
    for (const boundary of [
      [reset, late],
      [late, reset],
    ]) {
      const result = assess(member, closed, empty, recheck, ...boundary, delayedAck);
      assert.deepEqual(
        [result.quiescenceProved, result.cleanupEligible, result.cleanupConfirmed],
        [true, false, false],
      );
    }
  });

  it(`does not stitch a partial quiescence proof across a late ${kind}`, () => {
    const result = assess(member, closed, late, reset, entry(10, empty.observation));
    assert.equal(result.quiescenceProved, false);
  });

  it(`requires new cleanup evidence after first learning about an older ${kind}`, () => {
    const olderReset = entry(5, { kind });
    const result = assess(member, closed, empty, recheck, olderReset, ack);
    assert.deepEqual(
      [result.quiescenceProved, result.cleanupEligible, result.cleanupConfirmed],
      [true, false, false],
    );
  });

  it(`does not clear a fresh recheck when the same late ${kind} is delivered again`, () => {
    const fresh = entry(10, recheck.observation);
    const freshAck = entry(11, {
      kind: 'cleanup-ack',
      inputId: context.inputId,
      recheckSequence: 10,
    });
    assert.equal(
      assess(member, closed, empty, recheck, late, reset, fresh, { ...reset }, freshAck)
        .cleanupConfirmed,
      true,
    );
  });
}

it('keeps already confirmed removal when a previously unseen reset arrives late', () => {
  const result = assess(
    member,
    closed,
    empty,
    recheck,
    ack,
    entry(5, { kind: 'journal-disconnected' }),
  );
  assert.equal(result.cleanupConfirmed, true);
});

it('does not backfill a missing earlier recheck from a late first observation', () => {
  const result = assess(
    member,
    closed,
    empty,
    entry(8, { kind: 'late-output' }),
    recheck,
    entry(9, ack.observation),
  );
  assert.equal(result.cleanupConfirmed, false);
});

it('keeps already confirmed proof but blocks a new acknowledgement on a conflicting historical read', () => {
  const conflict = entry(6, { kind: 'group-unavailable' });
  const result = assess(member, closed, empty, recheck, conflict, ack);
  assert.deepEqual(
    [result.blocked, result.quiescenceProved, result.cleanupConfirmed],
    [true, true, false],
  );
});

it('does not accept further evidence after the same admitted group reports renewed population', () => {
  const conflict = entry(7, { kind: 'populated' });
  const result = assess(
    member,
    closed,
    empty,
    conflict,
    entry(9, { kind: 'cleanup-recheck', inputId: context.inputId }),
  );
  assert.deepEqual([result.blocked, result.cleanupEligible], [true, false]);
});

it('blocks new proof when a late read shows renewed population after the positive empty', () => {
  const result = assess(
    member,
    closed,
    empty,
    recheck,
    entry(9, { kind: 'late-output' }),
    entry(8, { kind: 'populated' }),
    entry(10, ack.observation),
  );
  assert.deepEqual(
    [result.blocked, result.quiescenceProved, result.cleanupConfirmed],
    [true, true, false],
  );
});

it('blocks new proof when a late exit read contradicts the recorded exit', () => {
  const result = assess(
    member,
    closed,
    entry(3, { kind: 'exit-observed', code: 0 }),
    empty,
    recheck,
    entry(4, { kind: 'exit-observed', code: 17 }),
    ack,
  );
  assert.deepEqual(
    [result.blocked, result.outcome, result.cleanupConfirmed],
    [true, { kind: 'exit', code: 0 }, false],
  );
});

const staleExit = entry(3, { kind: 'exit-observed', code: 17 });
const freshExit = entry(9, { kind: 'exit-observed', code: 0 });
const laterAck = entry(10, ack.observation);

for (const [label, exits, outcome] of [
  ['stale first', [staleExit, freshExit], { kind: 'unknown' }],
  ['fresh first', [freshExit, staleExit], { kind: 'exit', code: 0 }],
] as const) {
  it(`blocks a new cleanup acknowledgement on contradictory exits (${label})`, () => {
    const result = assess(member, closed, empty, recheck, ...exits, laterAck);
    assert.deepEqual(result, {
      outcome,
      quiescenceProved: true,
      cleanupEligible: false,
      cleanupConfirmed: false,
      blocked: true,
    });
  });
}

it('blocks a new acknowledgement on two contradictory stale exit reads', () => {
  const secondStale = entry(4, freshExit.observation);
  const result = assess(member, closed, empty, recheck, staleExit, secondStale, laterAck);
  assert.deepEqual(result, {
    outcome: { kind: 'unknown' },
    quiescenceProved: true,
    cleanupEligible: false,
    cleanupConfirmed: false,
    blocked: true,
  });
});

it('does not turn a sole stale exit read into an established outcome', () => {
  const result = assess(member, closed, empty, recheck, staleExit, laterAck);
  assert.deepEqual(
    [result.outcome, result.blocked, result.cleanupConfirmed],
    [{ kind: 'unknown' }, false, true],
  );
});

it('does not block when stale and fresh exit reads agree in either delivery order', () => {
  const matchingStale = entry(3, freshExit.observation);
  for (const exits of [
    [matchingStale, freshExit],
    [freshExit, matchingStale],
  ]) {
    const result = assess(member, closed, empty, recheck, ...exits, laterAck);
    assert.deepEqual(
      [result.outcome, result.blocked, result.cleanupConfirmed],
      [{ kind: 'exit', code: 0 }, false, true],
    );
  }
});

it('preserves confirmed cleanup when conflicting stale exit reads arrive afterwards', () => {
  const result = assess(
    member,
    closed,
    empty,
    recheck,
    ack,
    staleExit,
    entry(4, freshExit.observation),
  );
  assert.deepEqual(
    [result.outcome, result.blocked, result.cleanupConfirmed],
    [{ kind: 'unknown' }, true, true],
  );
});

const staleKill = entry(4, { kind: 'kill-observed' });
const freshKill = entry(10, staleKill.observation);

for (const [label, terminalReads, outcome] of [
  ['stale SIGKILL first', [staleKill, freshExit], { kind: 'unknown' }],
  ['fresh exit first', [freshExit, staleKill], { kind: 'exit', code: 0 }],
  ['stale exit first', [staleExit, freshKill], { kind: 'unknown' }],
  ['fresh SIGKILL first', [freshKill, staleExit], { kind: 'signal_kill' }],
  ['both stale, exit first', [staleExit, staleKill], { kind: 'unknown' }],
  ['both stale, SIGKILL first', [staleKill, staleExit], { kind: 'unknown' }],
  ['both fresh, exit first', [freshExit, freshKill], { kind: 'exit', code: 0 }],
  [
    'both fresh, SIGKILL first',
    [entry(9, staleKill.observation), entry(10, freshExit.observation)],
    { kind: 'signal_kill' },
  ],
] as const) {
  it(`blocks new cleanup acknowledgement on exit/SIGKILL conflict (${label})`, () => {
    const result = assess(
      member,
      closed,
      empty,
      recheck,
      ...terminalReads,
      entry(11, ack.observation),
    );
    assert.deepEqual(result, {
      outcome,
      quiescenceProved: true,
      cleanupEligible: false,
      cleanupConfirmed: false,
      blocked: true,
    });
  });
}

it('does not promote a lone stale SIGKILL to a positive outcome', () => {
  const result = assess(member, closed, empty, recheck, staleKill, laterAck);
  assert.deepEqual(
    [result.outcome, result.blocked, result.cleanupConfirmed],
    [{ kind: 'unknown' }, false, true],
  );
});

it('treats identical terminal SIGKILL facts as compatible at the same or different sequences', () => {
  for (const reads of [
    [staleKill, freshKill],
    [freshKill, staleKill],
  ]) {
    const result = assess(
      member,
      closed,
      empty,
      recheck,
      ...reads,
      { ...freshKill },
      entry(11, ack.observation),
    );
    assert.deepEqual(
      [result.outcome, result.blocked, result.cleanupConfirmed],
      [{ kind: 'signal_kill' }, false, true],
    );
  }
});

it('retains the established exit and cleanup when contradictory SIGKILL is observed afterwards', () => {
  const result = assess(member, closed, empty, recheck, freshExit, laterAck, staleKill);
  assert.deepEqual(
    [result.outcome, result.blocked, result.cleanupConfirmed],
    [{ kind: 'exit', code: 0 }, true, true],
  );
});

it('can confirm address-specific cleanup even when the process outcome was lost', () => {
  const result = assess(
    entry(1, { kind: 'journal-disconnected' }),
    entry(2, { kind: 'member-populated' }),
    entry(3, { kind: 'admission-closed' }),
    empty,
    recheck,
    ack,
  );
  assert.deepEqual([result.outcome, result.cleanupConfirmed], [{ kind: 'unknown' }, true]);
});

it('does not stitch a partial quiescence proof across journal disconnect', () => {
  const result = assess(member, closed, entry(4, { kind: 'journal-disconnected' }), empty);
  assert.equal(result.quiescenceProved, false);
});

it('keeps proved quiescence separate from eligibility for the original input', () => {
  const result = assess(member, closed, empty);
  assert.deepEqual([result.quiescenceProved, result.cleanupEligible], [true, false]);
});

it('does not infer removal when a positive cleanup recheck has no acknowledgement', () => {
  const result = assess(member, closed, empty, recheck);
  assert.deepEqual([result.cleanupEligible, result.cleanupConfirmed], [true, false]);
});

it('does not allow a cleanup recheck to replace the first positive recursive-empty observation', () => {
  const result = assess(member, closed, recheck, ack);
  assert.deepEqual([result.quiescenceProved, result.cleanupConfirmed], [false, false]);
});

it('does not accept an acknowledgement for a different synthetic input', () => {
  const result = assess(
    member,
    closed,
    empty,
    recheck,
    entry(8, { kind: 'cleanup-ack', inputId: 'different-input', recheckSequence: 7 }),
  );
  assert.deepEqual([result.blocked, result.cleanupConfirmed], [true, false]);
});

it('does not use an acknowledgement for a recheck that was invalidated by disconnect', () => {
  const result = assess(
    member,
    closed,
    empty,
    recheck,
    entry(8, { kind: 'journal-disconnected' }),
    entry(9, { kind: 'cleanup-recheck', inputId: context.inputId }),
    entry(10, ack.observation),
  );
  assert.deepEqual([result.cleanupEligible, result.cleanupConfirmed], [true, false]);
});

it('accepts an acknowledgement for the first of two still-valid rechecks', () => {
  const result = assess(
    member,
    closed,
    empty,
    recheck,
    entry(8, recheck.observation),
    entry(9, ack.observation),
  );
  assert.deepEqual([result.cleanupEligible, result.cleanupConfirmed], [false, true]);
});

it('does not confirm an acknowledgement for a recheck that was never observed', () => {
  const result = assess(
    member,
    closed,
    empty,
    entry(8, recheck.observation),
    entry(9, ack.observation),
  );
  assert.deepEqual([result.cleanupEligible, result.cleanupConfirmed], [true, false]);
});

for (const kind of ['journal-disconnected', 'group-unavailable'] as const) {
  it(`invalidates every pre-reset recheck on ${kind}`, () => {
    const result = assess(
      member,
      closed,
      empty,
      recheck,
      entry(8, recheck.observation),
      entry(9, { kind }),
      entry(10, recheck.observation),
      entry(11, ack.observation),
      entry(12, { kind: 'cleanup-ack', inputId: context.inputId, recheckSequence: 8 }),
    );
    assert.deepEqual([result.cleanupEligible, result.cleanupConfirmed], [true, false]);
  });
}

it('keeps a previously acknowledged removal as historical fact after context changes', () => {
  const change = entry(
    9,
    { kind: 'recursive-empty' },
    { host: { ...context.host, bootId: 'other' } },
  );
  const result = assess(member, closed, empty, recheck, ack, change);
  assert.deepEqual([result.blocked, result.cleanupConfirmed], [true, true]);
});

it('has no fallback when the original access revision is missing', () => {
  const legacy = {
    ...context,
    binding: { ...context.binding, accessRevision: undefined },
  } as unknown as RetainedStepContext;
  const journal = [member, closed, empty, recheck, ack].map((e) => ({
    ...e,
    binding: legacy.binding,
  }));
  const result = reduceRetainedStepEvidence(legacy, journal);
  assert.deepEqual(result, {
    outcome: { kind: 'unknown' },
    quiescenceProved: false,
    cleanupEligible: false,
    cleanupConfirmed: false,
    blocked: true,
  });
});
