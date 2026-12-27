// The rules of the M4a operations on a unit of work of their own, so that each condition is seen alone: a store can
// reach some of them only together with another (an attempt that no longer holds its slot has also been resolved), and
// only a unit of its own can move the clock or change an input at the exact point where a write waits.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { m4aClaimOf, m4aIds, m4aPlan, m4aTerminalOf } from '../testing/m4a-store-contract.js';
import { InvalidDataError } from '../store.js';
import { m4aDispatchDigest, recordOutcome, stageDispatch, type M4aUnit } from './operations.js';
import type {
  M4aAttemptRecord,
  M4aDecisionRecord,
  M4aDispatchClaimRequest,
  M4aDispatchRecord,
  M4aObservationRecord,
  M4aOutcomeRecord,
  M4aRequestRecord,
  M4aSlotHead,
  NewM4aOutcome,
} from './records.js';

const T0 = Date.parse('2026-12-26T10:00:00.000Z');
const MIN = 60_000;
const ids = m4aIds(1);
const LEASE_UNTIL = T0 + 60 * MIN;

const attempt: M4aAttemptRecord = {
  attemptId: ids.attempt,
  runId: ids.run,
  approvalId: ids.approval,
  direction: 'apply',
  rollbackOfAttemptId: null,
  targetEpoch: 3,
  slot: 'lab-marker',
  generation: 1,
  reservedAt: T0,
  reservedBy: null,
  eventSeq: 2,
  auditSeq: 3,
  dispatch: null,
  sendResult: null,
  outcome: null,
  resolution: null,
  release: null,
};

const request: M4aRequestRecord = {
  runId: ids.run,
  idempotencyKey: ids.key,
  requestDigest: `v1:${'0'.repeat(64)}`,
  direction: 'apply',
  plan: m4aPlan(1),
  approvalId: ids.approval,
  attemptId: ids.attempt,
  rollbackOfRunId: null,
  rollbackOfAttemptId: null,
  targetEpoch: 3,
  slot: 'lab-marker',
  requestedBy: null,
  requestedAt: T0,
  auditSeq: 1,
};

/** Granted before the reservation, usable until `T0 + 15 min`. */
const decision: M4aDecisionRecord = {
  approvalId: ids.approval,
  runId: ids.run,
  idempotencyKey: ids.decisionKey,
  requestDigest: `v1:${'1'.repeat(64)}`,
  decision: 'approved',
  planHash: ids.planHash,
  envelopeHash: ids.envelopeHash,
  decidedBy: { id: '0193f5a0-7b3c-7000-8000-0000000000a1', name: 'owner' },
  selfApproval: false,
  stepUp: true,
  decidedAt: T0 - MIN,
  validUntil: T0 + 14 * MIN,
  eventSeq: 1,
  auditSeq: 2,
};

interface Probe {
  unit: M4aUnit;
  written: M4aDispatchRecord[];
  outcomes: M4aOutcomeRecord[];
  clock: { time: number };
}

/**
 * A unit that holds one reserved attempt of a held run; `head` says who holds the slot, `onSlotLock` runs while the slot
 * lock is being taken (the point where a write may wait), `onObservation` when an observation is looked up.
 */
function unitWith(
  head: M4aSlotHead | null,
  options: {
    readonly current?: M4aAttemptRecord;
    readonly onSlotLock?: (clock: { time: number }) => Promise<void> | void;
    readonly onObservation?: () => void;
    readonly observation?: M4aObservationRecord;
    readonly cancelRequestedAt?: number | null;
  } = {},
): Probe {
  const written: M4aDispatchRecord[] = [];
  const outcomes: M4aOutcomeRecord[] = [];
  const clock = { time: T0 + MIN };
  const unused = (): Promise<never> => Promise.reject(new Error('not used by this operation'));
  const unit: M4aUnit = {
    now: () => clock.time,
    lockKey: () => Promise.resolve(),
    lockRun: () => Promise.resolve(),
    lockSlot: async () => {
      await options.onSlotLock?.(clock);
    },
    run: () =>
      Promise.resolve({
        workflowKey: request.plan.workflowKey,
        planHash: request.plan.planHash,
        state: 'running',
        workerId: 'worker-a',
        leaseExpiresAt: LEASE_UNTIL,
        fence: 0,
        cancelRequestedAt: options.cancelRequestedAt ?? null,
      }),
    keyOwner: unused,
    request: () => Promise.resolve(request),
    requestByAttempt: unused,
    requestByApproval: unused,
    rollbacksOf: unused,
    decision: () => Promise.resolve(decision),
    revocation: () => Promise.resolve(null),
    attempt: () => Promise.resolve(options.current ?? attempt),
    slotHead: () => Promise.resolve(head),
    observation: () => {
      options.onObservation?.();
      return Promise.resolve(options.observation ?? null);
    },
    observationsOf: unused,
    lastSlotSeq: unused,
    observationAt: unused,
    newerObservation: () => Promise.resolve(false),
    latestObservedAt: () => Promise.resolve(null),
    evidence: unused,
    evidenceUsed: unused,
    resolutionTaken: unused,
    emit: () => Promise.resolve(4),
    audit: () => Promise.resolve(5),
    insertKey: unused,
    insertRequest: unused,
    insertDecision: unused,
    insertRevocation: unused,
    insertRevocationEffect: unused,
    insertAttempt: unused,
    insertDispatch: (_attempt, _request, dispatch) => {
      written.push(dispatch);
      return Promise.resolve();
    },
    insertSendResult: unused,
    insertObservation: unused,
    insertEvidence: unused,
    insertOutcome: (_attempt, outcome) => {
      outcomes.push(outcome);
      return Promise.resolve();
    },
    insertResolution: unused,
  };
  return { unit, written, outcomes, clock };
}

const holds: M4aSlotHead = { attemptId: ids.attempt, generation: 1, released: false };

/** The token a store makes for one claim (a canonical UUID); an abandonment has none. */
const TOKEN = '0193f5a0-7b3c-7000-8000-00000000f001';
const tokenFor = (kind: M4aDispatchRecord['kind']): string | null =>
  kind === 'claimed' ? TOKEN : null;
const stage = (unit: M4aUnit, input: M4aDispatchClaimRequest, kind: M4aDispatchRecord['kind']) =>
  stageDispatch(unit, input, kind, tokenFor(kind));

describe('the dispatch transition on its own unit', () => {
  for (const [name, head] of [
    [
      'another attempt holds the slot',
      { attemptId: m4aIds(2).attempt, generation: 2, released: false },
    ],
    [
      'the guard of the attempt is released',
      { attemptId: ids.attempt, generation: 1, released: true },
    ],
    ['the slot has no holder at all', null],
  ] as const) {
    it(`is not the owner when ${name}, and writes nothing`, async () => {
      for (const kind of ['claimed', 'abandoned'] as const) {
        const { unit, written } = unitWith(head);
        assert.equal(await stage(unit, m4aClaimOf(1, T0 + MIN), kind), 'not_owner');
        assert.deepEqual(written, []);
      }
    });
  }

  it('stages the transition when the attempt holds its slot, and never answers claimed itself', async () => {
    for (const kind of ['claimed', 'abandoned'] as const) {
      const { unit, written } = unitWith(holds);
      // Over a unit that has not committed, the answer is `staged`: no form of it authorizes a send.
      assert.equal(await stage(unit, m4aClaimOf(1, T0 + MIN), kind), 'staged');
      assert.deepEqual(written, [
        {
          kind,
          at: T0 + MIN,
          fence: 0,
          eventSeq: kind === 'claimed' ? 4 : null,
          claimDigest: kind === 'claimed' ? m4aDispatchDigest(TOKEN) : null,
        },
      ]);
    }
  });

  it('records the time of its own clock, not the time the executor gave', async () => {
    const { unit, written, clock } = unitWith(holds);
    clock.time = T0 + 2 * MIN;
    // The executor says it called a minute earlier: the record keeps when the store made the transition.
    assert.equal(await stage(unit, m4aClaimOf(1, T0 + MIN), 'claimed'), 'staged');
    assert.equal(written[0]?.at, T0 + 2 * MIN);
  });

  it('judges the lease at its clock after the locks, not at the time the executor called', async () => {
    for (const kind of ['claimed', 'abandoned'] as const) {
      // The executor calls while its lease runs; the write waits for the slot lock past the end of the lease.
      const { unit, written } = unitWith(holds, {
        onSlotLock: (clock) => {
          clock.time = LEASE_UNTIL;
        },
      });
      assert.equal(await stage(unit, m4aClaimOf(1, LEASE_UNTIL - 1), kind), 'not_owner', kind);
      assert.deepEqual(written, []);
    }
  });

  it('claims only while the approval can still be used at its clock; giving the send up needs none', async () => {
    const until = decision.validUntil ?? 0;
    const waits = (clock: { time: number }) => {
      clock.time = until;
    };
    const claim = unitWith(holds, { onSlotLock: waits });
    // The caller still owns the reserved attempt, but its approval ended while the write waited: it is told so (not
    // `not_owner`), so it can close the attempt it never sent.
    assert.equal(await stage(claim.unit, m4aClaimOf(1, until - 1), 'claimed'), 'approval_unusable');
    assert.deepEqual(claim.written, []);
    const abandon = unitWith(holds, { onSlotLock: waits });
    assert.equal(await stage(abandon.unit, m4aClaimOf(1, until - 1), 'abandoned'), 'staged');
    assert.deepEqual(abandon.written, [
      { kind: 'abandoned', at: until, fence: 0, eventSeq: null, claimDigest: null },
    ]);
  });

  it('keeps only the digest of the token a claim was given, and needs one for a claim and none otherwise', async () => {
    const { unit, written } = unitWith(holds);
    assert.equal(await stage(unit, m4aClaimOf(1, T0 + MIN), 'claimed'), 'staged');
    assert.equal(written[0]?.claimDigest, m4aDispatchDigest(TOKEN));
    assert.notEqual(written[0].claimDigest, TOKEN);
    for (const [kind, token] of [
      ['claimed', null],
      ['claimed', 'not-a-uuid'],
      ['abandoned', TOKEN],
    ] as const) {
      const probe = unitWith(holds);
      await assert.rejects(
        stageDispatch(probe.unit, m4aClaimOf(1, T0 + MIN), kind, token),
        InvalidDataError,
      );
      assert.deepEqual(probe.written, []);
    }
  });

  it('claims nothing while a cancel is pending, and the abandonment that carries it out still goes through', async () => {
    const claim = unitWith(holds, { cancelRequestedAt: T0 });
    assert.equal(await stage(claim.unit, m4aClaimOf(1, T0 + MIN), 'claimed'), 'cancel_pending');
    assert.deepEqual(claim.written, []);
    const abandon = unitWith(holds, { cancelRequestedAt: T0 });
    assert.equal(await stage(abandon.unit, m4aClaimOf(1, T0 + MIN), 'abandoned'), 'staged');
    assert.equal(abandon.written[0]?.kind, 'abandoned');
  });

  it('decides on the input it was called with, whatever the caller changes while it waits', async () => {
    const input = { ...m4aClaimOf(1, T0 + MIN) };
    const { unit, written } = unitWith(holds, {
      onSlotLock: () => {
        // While the write waits for the slot, the caller points the same object at another fence and envelope.
        Object.assign(input, { fence: 7, envelopeHash: 'f'.repeat(64) });
      },
    });
    assert.equal(await stage(unit, input, 'claimed'), 'staged');
    assert.equal(written[0]?.fence, 0);
  });
});

describe('an outcome on its own unit', () => {
  const claimed: M4aAttemptRecord = {
    ...attempt,
    dispatch: {
      kind: 'claimed',
      at: T0 + MIN,
      fence: 0,
      eventSeq: 3,
      claimDigest: m4aDispatchDigest(TOKEN),
    },
  };
  const verifying: M4aObservationRecord = {
    observationId: '0193f5a0-7b3c-7000-8000-000000000141',
    runId: ids.run,
    attemptId: ids.attempt,
    purpose: 'verify_apply',
    observedAt: T0 + 2 * MIN,
    targetAlias: 'lab-one',
    targetEpoch: 3,
    accessRevision: 4,
    destinationRevision: 7,
    slot: 'present_owned',
    ownerAttemptId: ids.attempt,
    unrelatedEntries: 'unchanged',
    noLateWriter: 'proven',
    ledger: 'consistent',
    eventSeq: 5,
    slotSeq: 1,
  };

  it('records the verifying observation it checked, even when the caller changes it during the lookup', async () => {
    const input: NewM4aOutcome = {
      attemptId: ids.attempt,
      outcome: 'succeeded',
      failure: null,
      uncertainty: null,
      unverified: [],
      verifiedByObservationId: verifying.observationId,
      terminal: m4aTerminalOf(1, 'created', T0 + MIN + 1, 11),
      confirmation: null,
    };
    const { unit, outcomes, clock } = unitWith(holds, {
      current: claimed,
      observation: verifying,
      onObservation: () => {
        // The evidence lookup has begun: the caller now names an observation that was never checked.
        (input as { verifiedByObservationId: string }).verifiedByObservationId =
          '0193f5a0-7b3c-7000-8000-0000000001ff';
      },
    });
    clock.time = T0 + 3 * MIN;
    await recordOutcome(unit, input);
    assert.equal(outcomes[0]?.verifiedByObservationId, verifying.observationId);
    assert.equal(outcomes[0].resolvedAt, T0 + 3 * MIN);
  });
});
