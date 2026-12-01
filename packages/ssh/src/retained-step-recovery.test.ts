import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { RetainedStepContext, StepObservation } from './retained-step-evidence.js';
import { recoverRetainedStep } from './retained-step-recovery.js';
import type { RetainedStepRecoveryInput } from './retained-step-recovery.js';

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
const origin = { generation: 1, context };
const inputId = context.inputId;

function fact(position: number, sequence: number, observation: StepObservation) {
  return { position, sequence, observation };
}

function batch(from: number, records: readonly unknown[], overrides: Record<string, unknown> = {}) {
  return { ...origin, from, to: from + records.length, records, ...overrides };
}

function recover(
  batches: readonly unknown[],
  length: number,
  breaks: readonly number[] = [],
  original: unknown = origin,
) {
  return recoverRetainedStep({ original, batches, verified: { length, breaks } });
}

const member = fact(0, 1, { kind: 'member-populated' });
const closed = fact(1, 3, { kind: 'admission-closed' });
const empty = fact(2, 8, { kind: 'recursive-empty' });
const exit0 = fact(3, 9, { kind: 'exit-observed', code: 0 });
const recheck = fact(4, 10, { kind: 'cleanup-recheck', inputId });
const ack = fact(5, 20, { kind: 'cleanup-ack', inputId, recheckSequence: 10 });
const full = [member, closed, empty, exit0, recheck, ack];

const nothingKnown = {
  outcome: { kind: 'unknown' },
  quiescenceProved: false,
  cleanupConfirmed: false,
};

function malformed(value: unknown): RetainedStepRecoveryInput {
  return value as RetainedStepRecoveryInput;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

describe('a verified unchanged prefix', () => {
  it('recovers exactly the facts it proved, split or whole, and still keeps the hold', () => {
    const whole = recover([batch(0, full)], 6);
    const split = recover([batch(0, full.slice(0, 3)), batch(3, full.slice(3))], 6);
    assert.deepEqual(split, whole);
    assert.deepEqual(whole.historical, {
      outcome: { kind: 'exit', code: 0 },
      quiescenceProved: true,
      cleanupConfirmed: true,
    });
    assert.deepEqual(whole.unresolved, []);
    assert.equal(whole.acceptedLength, 6);
    assert.equal(whole.hold, 'retained');
    assert.equal(whole.retry, 'never');
  });

  it('reports what the prefix did not prove as unresolved, not as a fact', () => {
    const result = recover([batch(0, [fact(0, 1, { kind: 'exit-observed', code: 17 })])], 1);
    assert.deepEqual(result.historical, {
      outcome: { kind: 'exit', code: 17 },
      quiescenceProved: false,
      cleanupConfirmed: false,
    });
    assert.deepEqual(result.unresolved, ['quiescence-unproved', 'cleanup-unconfirmed']);
  });

  it('emits only facts, unresolved reasons and the fixed hold: no command or authority', () => {
    const result = recover([batch(0, full)], 6);
    assert.deepEqual(Object.keys(result).sort(), [
      'acceptedLength',
      'factsThrough',
      'historical',
      'hold',
      'retry',
      'unresolved',
    ]);
    assert.ok(Object.isFrozen(result));
    assert.ok(Object.isFrozen(result.historical));
    assert.ok(Object.isFrozen(result.unresolved));
  });

  it('does not mutate its input and does not depend on later mutation of it', () => {
    const input = deepFreeze({
      original: origin,
      batches: [batch(0, full)],
      verified: { length: 6, breaks: [] },
    });
    const result = recoverRetainedStep(input);
    assert.equal(result.historical.cleanupConfirmed, true);
  });
});

describe('lost or absent evidence', () => {
  it('knows nothing when there is no evidence', () => {
    const result = recover([], 0);
    assert.deepEqual(result.historical, nothingKnown);
    assert.deepEqual(result.unresolved, [
      'no-evidence',
      'outcome-unknown',
      'quiescence-unproved',
      'cleanup-unconfirmed',
    ]);
    assert.equal(result.acceptedLength, 0);
  });

  it('keeps only what a shorter-than-verified prefix proves and flags the shortfall', () => {
    const result = recover([batch(0, [member, closed])], 6);
    assert.deepEqual(result.historical, nothingKnown);
    assert.deepEqual(result.unresolved, [
      'prefix-incomplete',
      'outcome-unknown',
      'quiescence-unproved',
      'cleanup-unconfirmed',
    ]);
    assert.equal(result.acceptedLength, 2);
    const kept = recover([batch(0, [fact(0, 1, { kind: 'exit-observed', code: 3 })])], 4);
    assert.deepEqual(kept.historical.outcome, { kind: 'exit', code: 3 });
    assert.ok(kept.unresolved.includes('prefix-incomplete'));
  });

  it('keeps nothing when the evidence is longer than the verified boundary', () => {
    const result = recover([batch(0, full)], 4);
    assert.deepEqual(result.historical, nothingKnown);
    assert.ok(result.unresolved.includes('boundary-mismatch'));
    assert.equal(result.acceptedLength, 0);
  });
});

describe('invalid input', () => {
  it('refuses an invalid original, boundary or evidence list without proving anything', () => {
    const cases: unknown[] = [
      recover([batch(0, full)], 6, [], { generation: 0, context }),
      recover([batch(0, full)], 6, [], 'origin'),
      recover([batch(0, full)], 7.5),
      recover([batch(0, full)], 6, [0]),
      recover([batch(0, full)], 6, [7]),
      recover([batch(0, full)], 6, [3, 3]),
      recover([batch(0, full)], 257),
      recoverRetainedStep(
        malformed({ original: origin, batches: 'x', verified: { length: 0, breaks: [] } }),
      ),
      recoverRetainedStep(malformed({ original: origin, batches: [], verified: undefined })),
      recoverRetainedStep(malformed(undefined)),
    ];
    for (const result of cases) {
      const recovery = result as ReturnType<typeof recover>;
      assert.deepEqual(recovery.historical, nothingKnown);
      assert.ok(recovery.unresolved.includes('invalid-input'));
      assert.equal(recovery.hold, 'retained');
    }
  });

  it('refuses a repeated batch in what must be an exact prefix', () => {
    const result = recover([batch(0, full), batch(0, full.slice(0, 2))], 6);
    assert.deepEqual(result.historical, nothingKnown);
    assert.ok(result.unresolved.includes('invalid-input'));
  });
});

describe('a different attempt, revision, boot or generation', () => {
  const foreign: [string, Record<string, unknown>][] = [
    [
      'attempt',
      { context: { ...context, binding: { ...context.binding, attemptId: 'attempt-b' } } },
    ],
    [
      'destination revision',
      { context: { ...context, binding: { ...context.binding, destinationRevision: 3 } } },
    ],
    [
      'access revision',
      { context: { ...context, binding: { ...context.binding, accessRevision: 4 } } },
    ],
    ['boot', { context: { ...context, host: { ...context.host, bootId: 'boot-b' } } }],
    ['group', { context: { ...context, host: { ...context.host, groupId: 'group-b' } } }],
    ['generation', { generation: 2 }],
  ];
  for (const [name, overrides] of foreign) {
    it(`proves nothing from evidence of another ${name}`, () => {
      const result = recover([batch(0, full, overrides)], 6);
      assert.deepEqual(result.historical, nothingKnown);
      assert.ok(result.unresolved.includes('refused:identity-mismatch'));
      assert.equal(result.acceptedLength, 0);
    });
  }

  it('cannot let a new boot complete an older partial proof, and keeps the older facts', () => {
    const result = recover(
      [
        batch(0, [
          fact(0, 1, { kind: 'exit-observed', code: 0 }),
          fact(1, 2, { kind: 'member-populated' }),
        ]),
        batch(
          2,
          [fact(2, 3, { kind: 'admission-closed' }), fact(3, 8, { kind: 'recursive-empty' })],
          {
            context: { ...context, host: { ...context.host, bootId: 'boot-b' } },
          },
        ),
      ],
      4,
    );
    assert.deepEqual(result.historical, {
      outcome: { kind: 'exit', code: 0 },
      quiescenceProved: false,
      cleanupConfirmed: false,
    });
    assert.ok(result.unresolved.includes('refused:identity-mismatch'));
    assert.ok(result.unresolved.includes('quiescence-unproved'));
    assert.equal(result.acceptedLength, 2);
  });

  it('does not let a foreign cleanup input identity count', () => {
    const wrong = fact(4, 10, { kind: 'cleanup-recheck', inputId: 'other-input' });
    const result = recover([batch(0, [...full.slice(0, 4), wrong])], 5);
    assert.equal(result.historical.cleanupConfirmed, false);
    assert.ok(result.unresolved.includes('refused:identity-mismatch'));
  });
});

describe('conflicting evidence', () => {
  it('trusts no fact of a journal with two different terminal outcomes', () => {
    const result = recover(
      [
        batch(0, [
          fact(0, 1, { kind: 'exit-observed', code: 0 }),
          fact(1, 2, { kind: 'exit-observed', code: 1 }),
        ]),
      ],
      2,
    );
    assert.deepEqual(result.historical, nothingKnown);
    assert.ok(result.unresolved.includes('conflicting-evidence'));
    assert.equal(result.acceptedLength, 2);
  });

  it('trusts no fact of a journal that populates after it proved empty', () => {
    const result = recover(
      [batch(0, [member, closed, empty, fact(3, 9, { kind: 'populated' })])],
      4,
    );
    assert.deepEqual(result.historical, nothingKnown);
    assert.ok(result.unresolved.includes('conflicting-evidence'));
  });

  it('refuses a later batch that rewrites an earlier record and keeps the earlier fact', () => {
    const result = recover(
      [
        batch(0, [fact(0, 1, { kind: 'exit-observed', code: 0 })]),
        batch(1, [fact(1, 1, { kind: 'exit-observed', code: 1 })]),
      ],
      2,
    );
    assert.deepEqual(result.historical.outcome, { kind: 'exit', code: 0 });
    assert.ok(result.unresolved.includes('refused:record-conflict'));
    assert.equal(result.acceptedLength, 1);
  });
});

describe('a known gap in continuity', () => {
  it('never completes an older partial member proof across a gap', () => {
    const result = recover([batch(0, [member, closed]), batch(2, [empty])], 3, [2]);
    assert.deepEqual(result.historical, nothingKnown);
    assert.ok(result.unresolved.includes('continuity-gap'));
    assert.ok(result.unresolved.includes('quiescence-unproved'));
    assert.equal(result.acceptedLength, 3);
  });

  it('is the same as no gap when the proof completes without crossing one', () => {
    const bare = recover([batch(0, [member, closed, empty])], 3);
    const gapAfter = recover([batch(0, [member, closed, empty]), batch(3, [exit0])], 4, [3]);
    assert.equal(bare.historical.quiescenceProved, true);
    assert.equal(gapAfter.historical.quiescenceProved, true);
    assert.deepEqual(gapAfter.historical.outcome, { kind: 'exit', code: 0 });
    assert.deepEqual(gapAfter.unresolved, ['continuity-gap', 'cleanup-unconfirmed']);
  });

  it('accepts a gap at the end of the verified prefix without proving anything new', () => {
    const result = recover([batch(0, [member, closed])], 2, [2]);
    assert.deepEqual(result.historical, nothingKnown);
    assert.ok(result.unresolved.includes('continuity-gap'));
  });

  it('refuses a gap that is not at a boundary of the saved evidence', () => {
    const result = recover([batch(0, full)], 6, [3]);
    assert.deepEqual(result.historical, nothingKnown);
    assert.ok(result.unresolved.includes('invalid-input'));
  });
});

describe('cleanup claims never release the hold or turn unknown into known', () => {
  it('ignores an isolated acknowledgement', () => {
    const result = recover(
      [batch(0, [fact(0, 5, { kind: 'cleanup-ack', inputId, recheckSequence: 2 })])],
      1,
    );
    assert.deepEqual(result.historical, nothingKnown);
    assert.equal(result.hold, 'retained');
  });

  it('ignores a matching recheck without a proved empty group', () => {
    const result = recover(
      [batch(0, [member, closed, fact(2, 4, { kind: 'cleanup-recheck', inputId })])],
      3,
    );
    assert.deepEqual(result.historical, nothingKnown);
  });

  it('ignores an acknowledgement whose recheck is a different or unknown sequence', () => {
    const result = recover(
      [
        batch(0, [
          member,
          closed,
          empty,
          fact(3, 10, { kind: 'cleanup-recheck', inputId }),
          fact(4, 20, { kind: 'cleanup-ack', inputId, recheckSequence: 9 }),
        ]),
      ],
      5,
    );
    assert.equal(result.historical.quiescenceProved, true);
    assert.equal(result.historical.cleanupConfirmed, false);
    assert.ok(result.unresolved.includes('cleanup-unconfirmed'));
  });

  it('refuses an acknowledgement of a recheck from before a gap', () => {
    const priorRecheck = fact(3, 10, { kind: 'cleanup-recheck', inputId });
    const lateAck = fact(4, 20, { kind: 'cleanup-ack', inputId, recheckSequence: 10 });
    const result = recover(
      [batch(0, [member, closed, empty, priorRecheck]), batch(4, [lateAck])],
      5,
      [4],
    );
    assert.equal(result.historical.quiescenceProved, true);
    assert.equal(result.historical.cleanupConfirmed, false);
    assert.ok(result.unresolved.includes('refused:stale-recheck'));
    assert.ok(result.unresolved.includes('cleanup-unconfirmed'));
    assert.equal(result.acceptedLength, 4);
  });

  it('keeps the hold even with a full positive cleanup chain', () => {
    const result = recover([batch(0, full)], 6);
    assert.equal(result.historical.cleanupConfirmed, true);
    assert.equal(result.hold, 'retained');
    assert.equal(result.retry, 'never');
  });

  it('does not treat late output, a stop request or a group signal as an outcome or emptiness', () => {
    const result = recover(
      [
        batch(0, [
          fact(0, 1, { kind: 'stop-requested' }),
          fact(1, 2, { kind: 'late-output' }),
          fact(2, 3, { kind: 'group-signal-observed' }),
        ]),
      ],
      3,
    );
    assert.deepEqual(result.historical, nothingKnown);
  });
});

describe('the verified boundary always wins over a refused suffix', () => {
  const exitOnly = fact(0, 1, { kind: 'exit-observed', code: 0 });
  const foreignSuffix = (from: number) => batch(from, [member], { generation: 2 });

  it('keeps nothing when a same-origin batch exceeds the bound, even before a refused one', () => {
    const alone = recover([batch(0, [exitOnly])], 0);
    const withSuffix = recover([batch(0, [exitOnly]), foreignSuffix(1)], 0);
    assert.deepEqual(withSuffix, alone);
    assert.deepEqual(withSuffix.historical, nothingKnown);
    assert.ok(withSuffix.unresolved.includes('boundary-mismatch'));
    assert.equal(withSuffix.acceptedLength, 0);
    assert.equal(withSuffix.factsThrough, 0);
  });

  it('keeps nothing when the accepted records overshoot a nonzero bound before a refusal', () => {
    const result = recover([batch(0, [member, closed, empty]), foreignSuffix(3)], 2);
    assert.deepEqual(result.historical, nothingKnown);
    assert.ok(result.unresolved.includes('boundary-mismatch'));
    assert.ok(!result.unresolved.includes('refused:identity-mismatch'));
    assert.equal(result.acceptedLength, 0);
  });

  it('keeps accepted facts and reports a refused suffix that lies beyond the bound', () => {
    const result = recover([batch(0, [exitOnly]), foreignSuffix(1)], 1);
    assert.deepEqual(result.historical.outcome, { kind: 'exit', code: 0 });
    assert.ok(result.unresolved.includes('refused:identity-mismatch'));
    assert.equal(result.acceptedLength, 1);
    assert.equal(result.factsThrough, 1);
  });
});

describe('a known break and a refused suffix', () => {
  const foreignSuffix = (from: number) => batch(from, [member], { generation: 2 });

  it('rejects a break inside an accepted batch even when a refused batch follows', () => {
    for (const batches of [
      [batch(0, [member, closed, empty])],
      [batch(0, [member, closed, empty]), foreignSuffix(3)],
    ]) {
      const result = recover(batches, 3, [2]);
      assert.deepEqual(result.historical, nothingKnown);
      assert.ok(result.unresolved.includes('invalid-input'));
      assert.equal(result.acceptedLength, 0);
      assert.equal(result.factsThrough, 0);
    }
  });

  it('ignores a break that lies beyond the accepted short prefix, with or without a refusal', () => {
    const short = recover([batch(0, [member])], 6, [5]);
    assert.ok(!short.unresolved.includes('invalid-input'));
    assert.ok(!short.unresolved.includes('continuity-gap'));
    assert.ok(short.unresolved.includes('prefix-incomplete'));
    assert.equal(short.acceptedLength, 1);
    const refusedToo = recover([batch(0, [member]), foreignSuffix(1)], 6, [5]);
    assert.ok(!refusedToo.unresolved.includes('invalid-input'));
    assert.ok(!refusedToo.unresolved.includes('continuity-gap'));
    assert.ok(refusedToo.unresolved.includes('refused:identity-mismatch'));
    assert.ok(refusedToo.unresolved.includes('prefix-incomplete'));
    assert.equal(refusedToo.acceptedLength, 1);
  });

  it('still applies a break at the end of the accepted prefix before a refusal', () => {
    const result = recover([batch(0, [member, closed]), foreignSuffix(2)], 4, [2]);
    assert.ok(result.unresolved.includes('continuity-gap'));
    assert.ok(result.unresolved.includes('refused:identity-mismatch'));
    assert.equal(result.acceptedLength, 2);
  });
});

describe('a later contradictory batch does not erase earlier verified facts', () => {
  const exitZero = fact(0, 1, { kind: 'exit-observed', code: 0 });
  const exitOne = fact(1, 2, { kind: 'exit-observed', code: 1 });

  it('keeps the outcome proved before it and reports the conflict as unresolved', () => {
    const result = recover([batch(0, [exitZero]), batch(1, [exitOne])], 2);
    assert.deepEqual(result.historical, {
      outcome: { kind: 'exit', code: 0 },
      quiescenceProved: false,
      cleanupConfirmed: false,
    });
    assert.ok(result.unresolved.includes('conflicting-evidence'));
    assert.equal(result.factsThrough, 1);
    assert.equal(result.acceptedLength, 2);
    assert.equal(result.hold, 'retained');
    assert.equal(result.retry, 'never');
  });

  it('keeps proved quiescence when a later batch populates the group again', () => {
    const result = recover(
      [batch(0, [member, closed, empty]), batch(3, [fact(3, 9, { kind: 'populated' })])],
      4,
    );
    assert.equal(result.historical.quiescenceProved, true);
    assert.ok(result.unresolved.includes('conflicting-evidence'));
    assert.equal(result.factsThrough, 3);
  });

  it('never states the contradicting fact, nor relies on batches after the conflict', () => {
    const result = recover(
      [
        batch(0, [exitZero]),
        batch(1, [exitOne]),
        batch(2, [
          fact(2, 3, { kind: 'member-populated' }),
          fact(3, 4, { kind: 'admission-closed' }),
        ]),
        batch(4, [fact(4, 5, { kind: 'recursive-empty' })]),
      ],
      5,
    );
    assert.deepEqual(result.historical.outcome, { kind: 'exit', code: 0 });
    assert.equal(result.historical.quiescenceProved, false);
    assert.equal(result.acceptedLength, 2);
    assert.equal(result.factsThrough, 1);
  });

  it('keeps nothing when the contradiction is inside the first batch', () => {
    const result = recover([batch(0, [exitZero, exitOne])], 2);
    assert.deepEqual(result.historical, nothingKnown);
    assert.equal(result.factsThrough, 0);
    assert.ok(result.unresolved.includes('conflicting-evidence'));
  });

  it('does not exceed the bound even when the contradictory batch is the one that exceeds it', () => {
    const result = recover([batch(0, [exitZero]), batch(1, [exitOne])], 1);
    assert.deepEqual(result.historical, nothingKnown);
    assert.ok(result.unresolved.includes('boundary-mismatch'));
    assert.equal(result.factsThrough, 0);
  });
});
