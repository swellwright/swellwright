import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  ENROLLMENT_APPROVAL_MAX_AGE_SECONDS,
  ENROLLMENT_DEADLINE_REFUSALS,
  ENROLLMENT_DISPATCH_TIME_REFUSALS,
  EnrollmentStageDeadlineSchema,
  EnrollmentStageReadyInputSchema,
  M4A_APPROVAL_MAX_AGE_SECONDS,
  type EnrollmentStageDeadline,
} from '@swellwright/contracts';

import {
  checkEnrollmentDispatchTime,
  checkEnrollmentHostWrite,
  computeEnrollmentDeadline,
  ENROLLMENT_APPROVAL_MAX_AGE_MS,
  enrollmentDeadlineInputOf,
  enrollmentUptimeMs,
  toEnrollmentDeadline,
  type EnrollmentClockReading,
  type EnrollmentDeadlineFacts,
  type EnrollmentDeadlineInput,
  type EnrollmentDeadlineLimits,
  type EnrollmentDispatchTimeInput,
} from './enrollment-deadline.js';
import { m4aInstantMs } from './m4a-admission.js';

// Every number below is a test number: the deadline policy of the product has no default here or anywhere.

const MIN = 60_000;
const T0 = m4aInstantMs('2026-12-28T10:00:00.000Z');
const BOOT = '5d1c9f60-8a43-4c1e-9d07-3b6a2f7e4c10';
const OTHER_BOOT = '0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d';
/** The number of generated cases of each property. */
const CASES = 3_000;

// A seeded generator for the properties: no library, so a failure is reproducible by its seed.
function generator(seed: number): (low: number, high: number) => number {
  let state = seed >>> 0 || 1;
  return (low, high) => {
    // xorshift32
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return low + (state % (high - low + 1));
  };
}

/** The evidence lifetime of the base case: an observation at T0 - 5 min lasts until T0 + 20 min. */
const EVIDENCE_AGE = 25 * MIN;

const at = (atMs: number, uncertaintyMs: number | null = 0): EnrollmentClockReading => ({
  atMs,
  uncertaintyMs,
});
const limitsOf = (
  installLimitMs: number,
  marginMs: number,
  evidenceMaxAgeMs = EVIDENCE_AGE,
): EnrollmentDeadlineLimits => ({ installLimitMs, marginMs, evidenceMaxAgeMs });
/** An observation whose evidence, with a bound of zero, expires at `expiresAtMs` under the base lifetime. */
const expiringAt = (expiresAtMs: number, uncertaintyMs = 0): EnrollmentClockReading =>
  at(expiresAtMs - EVIDENCE_AGE, uncertaintyMs);

/**
 * The base case: decided at T0 + 1 min with a bound of zero, so the approval ends at T0 + 16 min; the window is T0 to
 * T0 + 60 min; the evidence expires at T0 + 20 min; READY at T0 + 3 min with a bound of 250 ms; a large install limit,
 * so delta is set by E: 13 min - 250 ms - margin.
 */
function base(overrides: Partial<EnrollmentDeadlineInput> = {}): EnrollmentDeadlineInput {
  return {
    approvalDecidedAt: at(T0 + MIN),
    windowStartMs: T0,
    windowEndMs: T0 + 60 * MIN,
    evidenceObservedAt: [expiringAt(T0 + 20 * MIN)],
    limits: limitsOf(15 * MIN, 30_000),
    ready: {
      receivedAt: at(T0 + 3 * MIN, 250),
      bootId: BOOT,
      uptimeMs: 3_600_000,
    },
    ...overrides,
  };
}

function withReady(
  input: EnrollmentDeadlineInput,
  ready: Partial<EnrollmentDeadlineInput['ready']>,
): EnrollmentDeadlineInput {
  return { ...input, ready: { ...input.ready, ...ready } };
}

function deadlineOf(input: EnrollmentDeadlineInput): EnrollmentDeadlineFacts {
  const result = computeEnrollmentDeadline(input);
  assert.ok(result.ok, `expected a deadline, got ${JSON.stringify(result)}`);
  return result.deadline;
}

function refusedWith(input: EnrollmentDeadlineInput, reasons: readonly string[]): void {
  const result = computeEnrollmentDeadline(input);
  assert.deepEqual(result, { ok: false, reasons });
}

describe('the lifetime of decision C', () => {
  it('is the 15 minutes of ADR 0054, the same value the M4a admission uses', () => {
    assert.equal(ENROLLMENT_APPROVAL_MAX_AGE_SECONDS, 900);
    assert.equal(ENROLLMENT_APPROVAL_MAX_AGE_SECONDS, M4A_APPROVAL_MAX_AGE_SECONDS);
    assert.equal(ENROLLMENT_APPROVAL_MAX_AGE_MS, 900_000);
  });
});

describe('computeEnrollmentDeadline', () => {
  it('fixes E, delta and Dboot by the formula, taking the latest time READY can be', () => {
    const deadline = deadlineOf(base());
    assert.equal(deadline.approvalEndsAtMs, T0 + 16 * MIN);
    assert.equal(deadline.expiresAtMs, T0 + 16 * MIN);
    assert.equal(deadline.expiryBound, 'approval');
    assert.equal(deadline.deltaMs, 13 * MIN - 250 - 30_000);
    assert.equal(deadline.deltaBound, 'expiry');
    assert.equal(deadline.bootDeadlineMs, 3_600_000 + deadline.deltaMs);
  });

  it('builds its input from the records of a plan, a decision and a READY, and the record it gives parses', () => {
    const plan = {
      window: { notBefore: '2026-12-28T10:00:00.000Z', notAfter: '2026-12-28T11:00:00.000Z' },
      evidence: [
        {
          kind: 'preflight' as const,
          id: '6b9a3a0e-2c5f-4f3e-8d2a-0c1f5a9e7b11',
          observedAt: '2026-12-28T09:55:00.000Z',
          clockUncertaintyMs: 0,
        },
      ],
      policy: {
        version: 1,
        installLimitMs: 15 * MIN,
        marginMs: 30_000,
        evidenceMaxAgeMs: 25 * MIN,
      },
    };
    const input = enrollmentDeadlineInputOf(
      plan,
      { decidedAt: '2026-12-28T10:01:00.000Z', clockUncertaintyMs: 0 },
      { bootId: BOOT, uptimeMs: 3_600_000 },
      at(T0 + 3 * MIN, 250),
    );
    assert.deepEqual(input, base());
    const record = toEnrollmentDeadline(deadlineOf(input));
    assert.ok(EnrollmentStageDeadlineSchema.safeParse(record).success);
    assert.equal(record.expiresAt, '2026-12-28T10:16:00.000Z');
  });

  describe('each of the three bounds of E, separately', () => {
    it('the approval plus 15 minutes', () => {
      const deadline = deadlineOf(base());
      assert.equal(deadline.expiryBound, 'approval');
      assert.equal(deadline.expiresAtMs, T0 + MIN + ENROLLMENT_APPROVAL_MAX_AGE_MS);
    });

    it('the end of the window', () => {
      const deadline = deadlineOf(base({ windowEndMs: T0 + 10 * MIN }));
      assert.equal(deadline.expiryBound, 'window');
      assert.equal(deadline.expiresAtMs, T0 + 10 * MIN);
      assert.equal(deadline.deltaMs, 7 * MIN - 250 - 30_000);
    });

    it('the earliest of every mandatory evidence expiry', () => {
      const deadline = deadlineOf(
        base({
          evidenceObservedAt: [
            expiringAt(T0 + 20 * MIN),
            expiringAt(T0 + 9 * MIN),
            expiringAt(T0 + 30 * MIN),
          ],
        }),
      );
      assert.equal(deadline.expiryBound, 'evidence');
      assert.equal(deadline.expiresAtMs, T0 + 9 * MIN);
      assert.equal(deadline.evidenceExpiresAtMs, T0 + 9 * MIN);
      assert.equal(deadline.deltaMs, 6 * MIN - 250 - 30_000);
    });

    it('an evidence expires its lifetime after its observation, by the lifetime of the policy version', () => {
      const deadline = deadlineOf(
        base({
          evidenceObservedAt: [at(T0)],
          limits: limitsOf(15 * MIN, 30_000, 8 * MIN),
        }),
      );
      assert.equal(deadline.evidenceExpiresAtMs, T0 + 8 * MIN);
      assert.equal(deadline.expiryBound, 'evidence');
    });

    it('refuses with the reason of the bound that has passed, each alone', () => {
      const readyAt = (ms: number) => withReady(base(), { receivedAt: at(ms) });
      refusedWith(readyAt(T0 + 16 * MIN), ['approval_expired']);
      refusedWith({ ...readyAt(T0 + 5 * MIN), windowEndMs: T0 + 5 * MIN }, ['window_closed']);
      refusedWith({ ...readyAt(T0 + 5 * MIN), evidenceObservedAt: [expiringAt(T0 + 5 * MIN)] }, [
        'evidence_expired',
      ]);
      refusedWith({ ...readyAt(T0 + 20 * MIN), windowEndMs: T0 + 20 * MIN }, [
        'approval_expired',
        'window_closed',
        'evidence_expired',
      ]);
    });
  });

  describe('the clock bounds of the anchors (decision C and every evidence observation)', () => {
    it('take each anchor at the earliest its true time can be: each bound makes E earlier by itself', () => {
      const approval = deadlineOf(base({ approvalDecidedAt: at(T0 + MIN, 700) }));
      assert.equal(approval.approvalEndsAtMs, T0 + 16 * MIN - 700);
      assert.equal(approval.expiresAtMs, T0 + 16 * MIN - 700);
      const evidence = deadlineOf(base({ evidenceObservedAt: [expiringAt(T0 + 9 * MIN, 900)] }));
      assert.equal(evidence.evidenceExpiresAtMs, T0 + 9 * MIN - 900);
      assert.equal(evidence.expiresAtMs, T0 + 9 * MIN - 900);
    });

    it('a clock corrected back between decision C and READY does not stretch the 15 minutes', () => {
      // At C the clock ran 500 ms ahead, inside its declared bound, and then it was corrected. READY comes exactly 15
      // minutes after the true time of C: without the bound of C the approval would still look valid for 500 ms.
      const truthOfC = T0 + MIN;
      refusedWith(
        base({
          approvalDecidedAt: at(truthOfC + 500, 500),
          ready: { receivedAt: at(truthOfC + 15 * MIN), bootId: BOOT, uptimeMs: 3_600_000 },
        }),
        ['approval_expired'],
      );
    });

    it('a clock corrected back after an observation does not make the evidence last longer', () => {
      const truthOfObservation = T0 - 5 * MIN;
      refusedWith(
        base({
          evidenceObservedAt: [at(truthOfObservation + 400, 400)],
          ready: {
            receivedAt: at(truthOfObservation + EVIDENCE_AGE),
            bootId: BOOT,
            uptimeMs: 3_600_000,
          },
          approvalDecidedAt: at(T0 + 10 * MIN),
        }),
        ['evidence_expired'],
      );
    });

    it('refuses an unknown bound of decision C or of any evidence', () => {
      for (const uncertaintyMs of [null, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        refusedWith(base({ approvalDecidedAt: at(T0 + MIN, uncertaintyMs) }), [
          'clock_bound_unknown',
        ]);
        refusedWith(
          base({
            evidenceObservedAt: [expiringAt(T0 + 20 * MIN), at(T0, uncertaintyMs)],
          }),
          ['clock_bound_unknown'],
        );
      }
    });
  });

  it('takes the install limit when it is the smaller term', () => {
    const deadline = deadlineOf(base({ limits: limitsOf(90_000, 30_000) }));
    assert.equal(deadline.deltaMs, 90_000);
    assert.equal(deadline.deltaBound, 'install_limit');
    assert.equal(deadline.bootDeadlineMs, 3_690_000);
  });

  it('refuses at exactly the deadline and one millisecond inside it is the least delta', () => {
    // E - (T_ready + u) - margin = 0 refuses; = 1 gives delta 1.
    const exact = withReady(base({ limits: limitsOf(MIN, 1) }), {
      receivedAt: at(T0 + 16 * MIN - 250, 250),
    });
    refusedWith(exact, ['approval_expired']);
    const withMargin = withReady(base({ limits: limitsOf(MIN, 1_000) }), {
      receivedAt: at(T0 + 16 * MIN - 1_250, 250),
    });
    refusedWith(withMargin, ['delta_not_positive']);
    const least = withReady(base({ limits: limitsOf(MIN, 1_000) }), {
      receivedAt: at(T0 + 16 * MIN - 1_251, 250),
    });
    assert.equal(deadlineOf(least).deltaMs, 1);
  });

  it('subtracts the bound of the clock: a wider bound gives a smaller delta, never a larger one', () => {
    const narrow = deadlineOf(base());
    const wide = deadlineOf(withReady(base(), { receivedAt: at(T0 + 3 * MIN, 5_250) }));
    assert.equal(narrow.deltaMs - wide.deltaMs, 5_000);
  });

  it('refuses a READY clock with no known bound', () => {
    for (const uncertaintyMs of [null, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      refusedWith(withReady(base(), { receivedAt: at(T0 + 3 * MIN, uncertaintyMs) }), [
        'clock_bound_unknown',
      ]);
    }
  });

  it('refuses limits that are not integers, a zero install limit, margin or evidence lifetime', () => {
    for (const limits of [
      limitsOf(0, 1),
      limitsOf(-1, 1),
      limitsOf(1.5, 1),
      limitsOf(MIN, 0),
      limitsOf(MIN, -1),
      limitsOf(MIN, 0.5),
      limitsOf(Number.NaN, 1),
      limitsOf(MIN, 1, 0),
      limitsOf(MIN, 1, -1),
      limitsOf(MIN, 1, 1.5),
    ]) {
      refusedWith(base({ limits }), ['limits_invalid']);
    }
  });

  it('refuses without mandatory evidence and with an empty window', () => {
    refusedWith(base({ evidenceObservedAt: [] }), ['evidence_missing']);
    refusedWith(base({ windowEndMs: T0 }), ['window_invalid']);
  });

  it('refuses a time that is not a whole non-negative millisecond', () => {
    for (const bad of [Number.NaN, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      refusedWith(base({ approvalDecidedAt: at(bad) }), ['time_unreadable']);
      refusedWith(base({ windowStartMs: bad }), ['time_unreadable']);
      refusedWith(base({ windowEndMs: bad }), ['time_unreadable']);
      refusedWith(base({ evidenceObservedAt: [expiringAt(T0 + 20 * MIN), at(bad)] }), [
        'time_unreadable',
      ]);
      refusedWith(withReady(base(), { receivedAt: at(bad) }), ['time_unreadable']);
    }
    // A record whose time is not a UTC instant gives NaN and refuses the same way.
    const input = enrollmentDeadlineInputOf(
      {
        window: { notBefore: '2026-12-28T10:00:00.000Z', notAfter: '2026-12-28T11:00:00.000Z' },
        evidence: [
          {
            kind: 'preflight',
            id: '6b9a3a0e-2c5f-4f3e-8d2a-0c1f5a9e7b11',
            observedAt: '2026-12-28T09:55:00.000Z',
            clockUncertaintyMs: 0,
          },
        ],
        policy: { version: 1, installLimitMs: MIN, marginMs: 1, evidenceMaxAgeMs: EVIDENCE_AGE },
      },
      { decidedAt: '2026-12-28T10:01:00+01:00', clockUncertaintyMs: 0 },
      { bootId: BOOT, uptimeMs: 1 },
      at(T0 + 3 * MIN),
    );
    refusedWith(input, ['time_unreadable']);
  });

  it('refuses a boot ID that is not the lower-case UUID of Linux, and a bad uptime', () => {
    refusedWith(withReady(base(), { bootId: BOOT.toUpperCase() }), ['boot_id_invalid']);
    refusedWith(withReady(base(), { bootId: '' }), ['boot_id_invalid']);
    refusedWith(withReady(base(), { uptimeMs: -1 }), ['uptime_invalid']);
    refusedWith(withReady(base(), { uptimeMs: 0.5 }), ['uptime_invalid']);
    refusedWith(withReady(base(), { bootId: 'x', uptimeMs: -1 }), [
      'boot_id_invalid',
      'uptime_invalid',
    ]);
  });

  it('refuses a READY that is not after decision C', () => {
    refusedWith(withReady(base(), { receivedAt: at(T0 + MIN) }), ['ready_not_after_approval']);
    assert.ok(computeEnrollmentDeadline(withReady(base(), { receivedAt: at(T0 + MIN + 1) })).ok);
  });

  it('refuses a sum that leaves the safe integers', () => {
    refusedWith(withReady(base(), { uptimeMs: Number.MAX_SAFE_INTEGER }), ['overflow']);
    const late = Number.MAX_SAFE_INTEGER - 10;
    refusedWith(
      {
        ...base(),
        approvalDecidedAt: at(late - 2),
        windowStartMs: late - 5,
        windowEndMs: late,
        evidenceObservedAt: [at(late - 3)],
        ready: { receivedAt: at(late - 1), bootId: BOOT, uptimeMs: 0 },
      },
      ['overflow'],
    );
    refusedWith(
      {
        ...base(),
        approvalDecidedAt: at(late - 2),
        windowStartMs: late - 5,
        windowEndMs: late,
        evidenceObservedAt: [at(late - 3)],
        ready: { receivedAt: at(late - 1), bootId: 'x', uptimeMs: 0 },
      },
      ['boot_id_invalid', 'overflow'],
    );
    refusedWith(base({ evidenceObservedAt: [at(Number.MAX_SAFE_INTEGER - EVIDENCE_AGE + 1)] }), [
      'overflow',
    ]);
  });

  it('lists its reasons once each, in the order of the contract', () => {
    const result = computeEnrollmentDeadline(
      withReady(base(), { bootId: 'x', uptimeMs: -1, receivedAt: at(T0 + 30 * MIN) }),
    );
    assert.equal(result.ok, false);
    assert.ok(!result.ok);
    const order = result.reasons.map((reason) => ENROLLMENT_DEADLINE_REFUSALS.indexOf(reason));
    assert.deepEqual(
      order,
      [...order].sort((a, b) => a - b),
    );
    assert.equal(new Set(result.reasons).size, result.reasons.length);
    assert.deepEqual(result.reasons, [
      'boot_id_invalid',
      'uptime_invalid',
      'approval_expired',
      'evidence_expired',
    ]);
  });

  describe('delays', () => {
    it('a delayed start shortens delta by the delay, and a long one refuses', () => {
      const early = deadlineOf(base());
      const delayed = deadlineOf(
        withReady(base(), { receivedAt: at(T0 + 3 * MIN + 7_000, 250), uptimeMs: 3_607_000 }),
      );
      assert.equal(early.deltaMs - delayed.deltaMs, 7_000);
      // The host deadline in true time (boot time plus Dboot) does not move later.
      assert.equal(delayed.bootDeadlineMs, early.bootDeadlineMs);
      refusedWith(
        withReady(base(), {
          receivedAt: at(T0 + 16 * MIN - 250 - 30_000, 250),
          uptimeMs: 3_700_000,
        }),
        ['delta_not_positive'],
      );
    });

    it('a delayed READY (U0 read early, received late) gives an earlier Dboot, never a later one', () => {
      const prompt = deadlineOf(base());
      const late = deadlineOf(withReady(base(), { receivedAt: at(T0 + 3 * MIN + 4_000, 250) }));
      assert.equal(prompt.bootDeadlineMs - late.bootDeadlineMs, 4_000);
    });
  });

  it('never reads the wall clock of the host: the READY input has no field for it', () => {
    const ready = {
      installId: 'host-1',
      bootId: BOOT,
      uptimeMs: 3_600_000,
      receivedAt: '2026-12-28T10:03:00.000Z',
      clockUncertaintyMs: 250,
    };
    assert.equal(EnrollmentStageReadyInputSchema.safeParse(ready).success, true);
    // The answer must name the installation the plan read: a READY without it is not a READY of this plan.
    const withoutInstall: Record<string, unknown> = { ...ready };
    delete withoutInstall['installId'];
    assert.equal(EnrollmentStageReadyInputSchema.safeParse(withoutInstall).success, false);
    for (const field of ['hostTime', 'hostClockMs', 'wallClock', 'date', 'now']) {
      assert.equal(
        EnrollmentStageReadyInputSchema.safeParse({ ...ready, [field]: 1_000 }).success,
        false,
        `${field} is refused`,
      );
    }
    const input = enrollmentDeadlineInputOf(
      {
        window: { notBefore: '2026-12-28T10:00:00.000Z', notAfter: '2026-12-28T11:00:00.000Z' },
        evidence: [
          {
            kind: 'preflight',
            id: '6b9a3a0e-2c5f-4f3e-8d2a-0c1f5a9e7b11',
            observedAt: '2026-12-28T09:55:00.000Z',
            clockUncertaintyMs: 0,
          },
        ],
        policy: { version: 1, installLimitMs: MIN, marginMs: 1, evidenceMaxAgeMs: EVIDENCE_AGE },
      },
      { decidedAt: '2026-12-28T10:01:00.000Z', clockUncertaintyMs: 0 },
      ready,
      at(m4aInstantMs(ready.receivedAt), 250),
    );
    assert.deepEqual(Object.keys(input.ready).sort(), ['bootId', 'receivedAt', 'uptimeMs']);
  });
});

/** A dispatch at `atMs` of the deadline `input` gives, recorded as READY recorded it, both clocks agreeing. */
function dispatchFor(
  input: EnrollmentDeadlineInput,
  atMs: number,
  uncertaintyMs: number | null = 250,
): EnrollmentDispatchTimeInput {
  return {
    inputs: input,
    recorded: toEnrollmentDeadline(deadlineOf(input)),
    now: at(atMs, uncertaintyMs),
    elapsedSinceReadyMs: atMs - input.ready.receivedAt.atMs,
    channelBootId: BOOT,
  };
}

/** The deadline of the base case and a dispatch 1 s after READY on both clocks. */
function dispatchBase(
  overrides: Partial<EnrollmentDispatchTimeInput> = {},
): EnrollmentDispatchTimeInput {
  return { ...dispatchFor(base(), T0 + 3 * MIN + 1_000), ...overrides };
}

function dispatchRefused(input: EnrollmentDispatchTimeInput, reasons: readonly string[]): void {
  assert.deepEqual(checkEnrollmentDispatchTime(input), { ok: false, reasons });
}

describe('checkEnrollmentDispatchTime', () => {
  it('allows a dispatch inside every bound', () => {
    assert.deepEqual(checkEnrollmentDispatchTime(dispatchBase()), { ok: true });
  });

  it('refuses before the window opens, the clock bound counted against it, and allows its first moment', () => {
    // READY may come before the window; the dispatch may not.
    const input = base({ windowStartMs: T0 + 4 * MIN, limits: limitsOf(15 * MIN, 1) });
    dispatchRefused(dispatchFor(input, T0 + 4 * MIN), ['window_not_open']);
    dispatchRefused(dispatchFor(input, T0 + 4 * MIN + 249), ['window_not_open']);
    assert.deepEqual(checkEnrollmentDispatchTime(dispatchFor(input, T0 + 4 * MIN + 250)), {
      ok: true,
    });
  });

  it('refuses at each bound of E by name, at exactly the bound, and allows a millisecond before', () => {
    const limits = limitsOf(15 * MIN, 1);
    const cases = [
      [base({ limits }), T0 + 16 * MIN, 'approval_expired'],
      [base({ limits, windowEndMs: T0 + 10 * MIN }), T0 + 10 * MIN, 'window_closed'],
      [
        base({ limits, evidenceObservedAt: [expiringAt(T0 + 9 * MIN)] }),
        T0 + 9 * MIN,
        'evidence_expired',
      ],
    ] as const;
    for (const [input, bound, reason] of cases) {
      const u = 60_000;
      dispatchRefused(dispatchFor(input, bound - u, u), [reason]);
      assert.deepEqual(
        checkEnrollmentDispatchTime(dispatchFor(input, bound - u - 1, u)),
        { ok: true },
        reason,
      );
    }
  });

  it('refuses when the clock bound is unknown, whatever else holds', () => {
    for (const uncertaintyMs of [null, -1, 0.5, Number.NaN]) {
      dispatchRefused(dispatchBase({ now: at(T0 + 3 * MIN + 1_000, uncertaintyMs) }), [
        'clock_bound_unknown',
      ]);
    }
  });

  it('refuses a channel of another boot (a reboot before GO)', () => {
    dispatchRefused(dispatchBase({ channelBootId: OTHER_BOOT }), ['boot_changed']);
  });

  it('refuses a jump of the clock beyond the two bounds, forward or back, and allows the bounds themselves', () => {
    const now = T0 + 3 * MIN + 1_000;
    // tolerance = 250 + 250.
    assert.deepEqual(checkEnrollmentDispatchTime(dispatchBase({ now: at(now + 500, 250) })), {
      ok: true,
    });
    dispatchRefused(dispatchBase({ now: at(now + 501, 250) }), ['clock_jump']);
    assert.deepEqual(checkEnrollmentDispatchTime(dispatchBase({ now: at(now - 500, 250) })), {
      ok: true,
    });
    dispatchRefused(dispatchBase({ now: at(now - 501, 250) }), ['clock_jump']);
  });

  it('refuses a delayed GO once the budget since READY is spent, by either clock', () => {
    const input = base({ limits: limitsOf(90_000, 30_000) });
    const readyAt = input.ready.receivedAt.atMs;
    const after = (elapsed: number): EnrollmentDispatchTimeInput =>
      dispatchFor(input, readyAt + elapsed);
    assert.deepEqual(checkEnrollmentDispatchTime(after(89_999)), { ok: true });
    dispatchRefused(after(90_000), ['budget_exhausted']);
    // The monotonic clock alone says the budget is spent (the wall clock lags inside its bound).
    dispatchRefused({ ...after(89_700), elapsedSinceReadyMs: 90_000 }, ['budget_exhausted']);
  });

  describe('computes the deadline again from its immutable inputs and refuses any difference', () => {
    const recorded = toEnrollmentDeadline(deadlineOf(base()));
    const withRecorded = (patch: Partial<EnrollmentStageDeadline>): EnrollmentDispatchTimeInput =>
      dispatchBase({ recorded: { ...recorded, ...patch } });

    it('a delta and a Dboot inflated together, so that they agree with each other', () => {
      dispatchRefused(
        withRecorded({
          deltaMs: recorded.deltaMs + MIN,
          bootDeadlineMs: recorded.bootDeadlineMs + MIN,
        }),
        ['deadline_invalid'],
      );
    });

    it('any one recorded field changed', () => {
      for (const patch of [
        { bootDeadlineMs: recorded.bootDeadlineMs + 1 },
        { deltaMs: recorded.deltaMs - 1 },
        { expiresAt: new Date(T0 + 16 * MIN + 1).toISOString() },
        { expiresAt: '2026-12-28T10:16:00+01:00' },
        { expiryBound: 'window' as const },
        { deltaBound: 'install_limit' as const },
      ]) {
        dispatchRefused(withRecorded(patch), ['deadline_invalid']);
      }
    });

    it('an input changed after READY, and inputs that give no deadline at all', () => {
      dispatchRefused(dispatchBase({ inputs: base({ limits: limitsOf(15 * MIN, 30_001) }) }), [
        'deadline_invalid',
      ]);
      dispatchRefused(
        dispatchBase({ inputs: withReady(base(), { receivedAt: at(T0 + 3 * MIN, 251) }) }),
        ['deadline_invalid'],
      );
      dispatchRefused(dispatchBase({ inputs: base({ approvalDecidedAt: at(T0 + MIN, 1) }) }), [
        'deadline_invalid',
      ]);
      dispatchRefused(
        dispatchBase({ inputs: withReady(base(), { receivedAt: at(T0 + 17 * MIN) }) }),
        ['deadline_invalid'],
      );
    });

    it('a recorded deadline equal to the recomputed one is kept, written in another form of the same instant', () => {
      assert.deepEqual(
        checkEnrollmentDispatchTime(withRecorded({ expiresAt: '2026-12-28T10:16:00Z' })),
        { ok: true },
      );
    });
  });

  it('refuses an unreadable time and an overflow', () => {
    dispatchRefused(dispatchBase({ now: at(Number.NaN) }), ['time_unreadable']);
    dispatchRefused(dispatchBase({ elapsedSinceReadyMs: -1 }), ['time_unreadable']);
    dispatchRefused(dispatchBase({ now: at(T0, Number.MAX_SAFE_INTEGER) }), ['overflow']);
  });

  it('lists every reason that applies, in the order of the contract', () => {
    const input = base({ windowStartMs: T0 + 30 * MIN, windowEndMs: T0 + 40 * MIN });
    const result = checkEnrollmentDispatchTime({
      ...dispatchFor(input, input.ready.receivedAt.atMs + 20 * MIN, 0),
      elapsedSinceReadyMs: 1_000,
      channelBootId: OTHER_BOOT,
    });
    assert.deepEqual(result, {
      ok: false,
      reasons: [
        'boot_changed',
        'clock_jump',
        'window_not_open',
        'approval_expired',
        'evidence_expired',
        'budget_exhausted',
      ],
    });
    if (!result.ok) {
      const order = result.reasons.map((reason) =>
        ENROLLMENT_DISPATCH_TIME_REFUSALS.indexOf(reason),
      );
      assert.deepEqual(
        order,
        [...order].sort((a, b) => a - b),
      );
    }
  });
});

describe('checkEnrollmentHostWrite', () => {
  const bound = { boundBootId: BOOT, bootDeadlineMs: 3_720_000 };

  it('allows a write strictly before Dboot of the same boot, and refuses at it and after', () => {
    assert.deepEqual(checkEnrollmentHostWrite({ ...bound, bootId: BOOT, uptimeMs: 3_719_999 }), {
      ok: true,
    });
    assert.deepEqual(checkEnrollmentHostWrite({ ...bound, bootId: BOOT, uptimeMs: 3_720_000 }), {
      ok: false,
      reasons: ['deadline_reached'],
    });
    assert.deepEqual(checkEnrollmentHostWrite({ ...bound, bootId: BOOT, uptimeMs: 9_000_000 }), {
      ok: false,
      reasons: ['deadline_reached'],
    });
  });

  it('refuses a write a truncated uptime would hide: a true 12 349 ms printed as 12.34 against a Dboot of 12 345', () => {
    const uptimeMs = enrollmentUptimeMs('12.34', 'upper');
    assert.equal(uptimeMs, 12_350);
    assert.deepEqual(
      checkEnrollmentHostWrite({
        boundBootId: BOOT,
        bootDeadlineMs: 12_345,
        bootId: BOOT,
        uptimeMs,
      }),
      { ok: false, reasons: ['deadline_reached'] },
    );
  });

  it('refuses after a reboot, even with an uptime far below Dboot', () => {
    assert.deepEqual(checkEnrollmentHostWrite({ ...bound, bootId: OTHER_BOOT, uptimeMs: 5_000 }), {
      ok: false,
      reasons: ['boot_changed'],
    });
  });

  it('refuses an unreadable uptime or deadline', () => {
    assert.deepEqual(checkEnrollmentHostWrite({ ...bound, bootId: BOOT, uptimeMs: -1 }), {
      ok: false,
      reasons: ['uptime_invalid'],
    });
    assert.deepEqual(
      checkEnrollmentHostWrite({ ...bound, bootDeadlineMs: 0, bootId: BOOT, uptimeMs: 0 }),
      { ok: false, reasons: ['deadline_invalid'] },
    );
    assert.deepEqual(
      checkEnrollmentHostWrite({ ...bound, boundBootId: 'x', bootId: 'x', uptimeMs: 0 }),
      { ok: false, reasons: ['deadline_invalid'] },
    );
  });
});

describe('enrollmentUptimeMs', () => {
  it('reads /proc/uptime as a lower bound and as an upper bound one whole step of its last digit above', () => {
    assert.equal(enrollmentUptimeMs('3600.00', 'lower'), 3_600_000);
    assert.equal(enrollmentUptimeMs('3600.00', 'upper'), 3_600_010);
    assert.equal(enrollmentUptimeMs('3600', 'upper'), 3_601_000);
    assert.equal(enrollmentUptimeMs('12.34', 'lower'), 12_340);
    assert.equal(enrollmentUptimeMs('12.34', 'upper'), 12_350);
    assert.equal(enrollmentUptimeMs('12.5', 'lower'), 12_500);
    assert.equal(enrollmentUptimeMs('12.5', 'upper'), 12_600);
    assert.equal(enrollmentUptimeMs('12.345', 'upper'), 12_346);
    assert.equal(enrollmentUptimeMs('12.3456', 'lower'), 12_345);
    assert.equal(enrollmentUptimeMs('12.3450', 'upper'), 12_346);
  });

  it('brackets the true uptime for every truncated reading of two digits: lower <= true < upper', () => {
    const next = generator(4_242);
    for (let index = 0; index < CASES; index += 1) {
      const micros = next(0, 2_000_000_000) * 1_000 + next(0, 999);
      const seconds = Math.floor(micros / 1_000_000);
      const hundredths = Math.floor(micros / 10_000) % 100;
      const text = `${String(seconds)}.${String(hundredths).padStart(2, '0')}`;
      const lower = enrollmentUptimeMs(text, 'lower') ?? Number.NaN;
      const upper = enrollmentUptimeMs(text, 'upper') ?? Number.NaN;
      assert.ok(lower * 1_000 <= micros, text);
      assert.ok(micros < upper * 1_000, text);
    }
  });

  it('refuses anything else', () => {
    for (const text of [
      '',
      'x',
      '-1',
      '1e3',
      '12.',
      '.5',
      ' 12.00',
      '12.00 34.00',
      '1234567890123',
    ]) {
      assert.equal(enrollmentUptimeMs(text, 'lower'), null, text);
      assert.equal(enrollmentUptimeMs(text, 'upper'), null, text);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Properties over many generated cases, from the seeded generator at the top of this file.

interface Scenario {
  readonly seed: number;
  readonly input: EnrollmentDeadlineInput;
  readonly u0At: number;
  readonly bootAt: number;
  readonly readyAt: number;
  readonly uDispatch: number;
  /** `E` in true time: each anchor at its true time, which the recorded readings miss by up to their bounds. */
  readonly trueExpiresAt: number;
}

function scenario(seed: number): Scenario {
  const next = generator(seed);
  /** A reading of a true time by a clock whose error is anywhere inside a bound of up to 2 s. */
  const reading = (truth: number): EnrollmentClockReading => {
    const bound = next(0, 2_000);
    return at(truth + next(-bound, bound), bound);
  };
  const decided = T0 + next(0, 10 * MIN);
  const windowStart = decided + next(-10 * MIN, 10 * MIN);
  const windowEnd = windowStart + next(1, 60 * MIN);
  const evidenceAge = next(1, 30 * MIN);
  const observed = Array.from({ length: next(1, 3) }, () => decided + next(-20 * MIN, 5 * MIN));
  const uDispatch = next(0, 2_000);
  const startDelay = next(0, 20 * MIN);
  const transit = next(0, 5 * MIN);
  const u0At = decided + 1 + startDelay;
  const readyAt = u0At + transit;
  const bootAt = u0At - next(0, 10_000_000);
  return {
    seed,
    u0At,
    bootAt,
    readyAt,
    uDispatch,
    trueExpiresAt: Math.min(
      decided + ENROLLMENT_APPROVAL_MAX_AGE_MS,
      windowEnd,
      ...observed.map((truth) => truth + evidenceAge),
    ),
    input: {
      approvalDecidedAt: reading(decided),
      windowStartMs: windowStart,
      windowEndMs: windowEnd,
      evidenceObservedAt: observed.map(reading),
      limits: limitsOf(next(1, 15 * MIN), next(1, 2 * MIN), evidenceAge),
      ready: { receivedAt: reading(readyAt), bootId: BOOT, uptimeMs: u0At - bootAt },
    },
  };
}

describe('properties of the deadline', () => {
  it('delta never exceeds the install limit or E - (T_ready + u) - margin, and Dboot is U0 + delta', () => {
    let fixed = 0;
    for (let seed = 1; seed <= CASES; seed += 1) {
      const { input } = scenario(seed);
      const result = computeEnrollmentDeadline(input);
      if (!result.ok) {
        assert.ok(result.reasons.length > 0, `seed ${String(seed)}`);
        continue;
      }
      fixed += 1;
      const d = result.deadline;
      const readyAt = input.ready.receivedAt.atMs;
      const u = input.ready.receivedAt.uncertaintyMs ?? Number.NaN;
      assert.ok(d.deltaMs >= 1, `seed ${String(seed)}`);
      assert.ok(d.deltaMs <= input.limits.installLimitMs, `seed ${String(seed)}`);
      assert.ok(
        d.deltaMs <= d.expiresAtMs - readyAt - u - input.limits.marginMs,
        `seed ${String(seed)}`,
      );
      assert.equal(d.bootDeadlineMs, input.ready.uptimeMs + d.deltaMs);
      const earliest = (reading: EnrollmentClockReading): number =>
        reading.atMs - (reading.uncertaintyMs ?? Number.NaN);
      assert.equal(
        d.expiresAtMs,
        Math.min(
          earliest(input.approvalDecidedAt) + ENROLLMENT_APPROVAL_MAX_AGE_MS,
          input.windowEndMs,
          ...input.evidenceObservedAt.map(
            (reading) => earliest(reading) + input.limits.evidenceMaxAgeMs,
          ),
        ),
      );
    }
    assert.ok(fixed > CASES / 10, `only ${String(fixed)} cases fixed a deadline`);
  });

  it('whatever the delays and the clock errors inside their bounds, the host writes only before E - margin in true time', () => {
    for (let seed = 1; seed <= CASES; seed += 1) {
      const s = scenario(seed);
      const result = computeEnrollmentDeadline(s.input);
      if (!result.ok) {
        continue;
      }
      const d = result.deadline;
      // The host's uptime runs with true time from its boot: the last moment a write passes is bootAt + Dboot - 1.
      const lastWrite = s.bootAt + d.bootDeadlineMs - 1;
      const pass = checkEnrollmentHostWrite({
        boundBootId: BOOT,
        bootDeadlineMs: d.bootDeadlineMs,
        bootId: BOOT,
        uptimeMs: lastWrite - s.bootAt,
      });
      const stop = checkEnrollmentHostWrite({
        boundBootId: BOOT,
        bootDeadlineMs: d.bootDeadlineMs,
        bootId: BOOT,
        uptimeMs: lastWrite + 1 - s.bootAt,
      });
      assert.deepEqual(pass, { ok: true }, `seed ${String(s.seed)}`);
      assert.deepEqual(
        stop,
        { ok: false, reasons: ['deadline_reached'] },
        `seed ${String(s.seed)}`,
      );
      assert.ok(lastWrite < d.expiresAtMs - s.input.limits.marginMs, `seed ${String(s.seed)}`);
      // In true time too: a clock that read C or an observation late, inside its bound, stretches nothing.
      assert.ok(lastWrite < s.trueExpiresAt - s.input.limits.marginMs, `seed ${String(s.seed)}`);
    }
  });

  it('a dispatch the check allows is inside the window and before E in true time, with the budget unspent', () => {
    let allowed = 0;
    for (let seed = 1; seed <= CASES; seed += 1) {
      const s = scenario(seed);
      const result = computeEnrollmentDeadline(s.input);
      if (!result.ok) {
        continue;
      }
      const next = generator(seed * 7919);
      const goDelay = next(0, 3 * MIN);
      const dispatchAt = s.readyAt + goDelay;
      const offset = next(-s.uDispatch, s.uDispatch);
      const check = checkEnrollmentDispatchTime({
        inputs: s.input,
        recorded: toEnrollmentDeadline(result.deadline),
        now: at(dispatchAt + offset, s.uDispatch),
        elapsedSinceReadyMs: goDelay,
        channelBootId: BOOT,
      });
      if (!check.ok) {
        assert.ok(!check.reasons.includes('clock_jump'), `seed ${String(seed)}`);
        assert.ok(!check.reasons.includes('deadline_invalid'), `seed ${String(seed)}`);
        continue;
      }
      allowed += 1;
      assert.ok(dispatchAt >= result.deadline.windowStartsAtMs, `seed ${String(seed)}`);
      assert.ok(dispatchAt < result.deadline.expiresAtMs, `seed ${String(seed)}`);
      assert.ok(dispatchAt < s.trueExpiresAt, `seed ${String(seed)}`);
      assert.ok(goDelay < result.deadline.deltaMs, `seed ${String(seed)}`);
    }
    assert.ok(allowed > 0, 'no dispatch was allowed');
  });

  it('a step of the clock outside the two bounds between READY and GO is always a clock jump', () => {
    for (let seed = 1; seed <= CASES; seed += 1) {
      const s = scenario(seed);
      const result = computeEnrollmentDeadline(s.input);
      if (!result.ok) {
        continue;
      }
      const next = generator(seed * 104_729);
      const goDelay = next(0, 30_000);
      const beyond = result.deadline.readyUncertaintyMs + s.uDispatch + next(1, 60_000);
      const step = next(0, 1) === 0 ? beyond : -beyond;
      const check = checkEnrollmentDispatchTime({
        inputs: s.input,
        recorded: toEnrollmentDeadline(result.deadline),
        now: at(result.deadline.readyAtMs + goDelay + step, s.uDispatch),
        elapsedSinceReadyMs: goDelay,
        channelBootId: BOOT,
      });
      assert.ok(!check.ok && check.reasons.includes('clock_jump'), `seed ${String(seed)}`);
    }
  });
});
