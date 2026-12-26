// The rules every `M4aStore` must keep (ADR 0057), as tests. The store in memory and the one over PostgreSQL are both
// run through this one suite, so the rules cannot be one thing in the model and another in the database. Every value is
// synthetic: made-up identifiers, hashes and times, one alias and no address, path or secret.
//
// Usage: `runM4aStoreContract('memory', (options) => Promise.resolve({ ... }))` inside a test file.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  M4A_ACTION_FOR_DIRECTION,
  M4A_WORKFLOW_KEYS,
  type M4aDirection,
  type M4aPlan,
} from '@swellwright/contracts';

import type { M4aStoreHooks } from '../m4a/memory-store.js';
import {
  M4aCommitUnknownError,
  M4aRefusedError,
  type M4aActorRef,
  type M4aDispatchClaimRequest,
  type M4aFailureConfirmation,
  type M4aStore,
  type NewM4aObservation,
  type NewM4aOutcome,
} from '../m4a/records.js';
import { InvalidDataError, NotFoundError, StateConflictError } from '../store.js';

/** What the run row was planned for: the versioned workflow key and the plan hash (ADR 0057). */
export interface M4aRunBinding {
  readonly workflowKey: string;
  readonly planHash: string;
}

/** What the run store does to the row of a run (ADR 0048): a claim, a renewal, a takeover, a finish. */
export interface M4aRunChange {
  readonly state?: string;
  readonly workerId?: string | null;
  readonly leaseExpiresAt?: number | null;
  readonly fence?: number;
}

export interface M4aStoreUnderTest {
  readonly store: M4aStore;
  /** Makes the run that the records belong to (in PostgreSQL a row of the run store), awaiting approval, unheld. */
  readonly createRun: (runId: string, binding: M4aRunBinding) => Promise<void>;
  /** The types of the events of a run, oldest first. */
  readonly eventTypes: (runId: string) => Promise<readonly string[]>;
  /** Changes the row of the run as the run store would. */
  readonly setRun: (runId: string, change: M4aRunChange) => Promise<void>;
  /** How many strict audit entries the store had written in writes that committed. */
  readonly auditCount: () => Promise<number>;
  /** The same data seen by a new store, as after a restart of the process; absent when nothing outlives the store. */
  readonly reopen?: () => Promise<M4aStore>;
  readonly close?: () => Promise<void>;
}

export interface M4aStoreTestOptions {
  /** Asked before every strict audit entry: true makes the auditor fail. */
  readonly failAudit?: () => boolean;
  readonly hooks?: M4aStoreHooks;
}

export type MakeM4aStore = (options: M4aStoreTestOptions) => Promise<M4aStoreUnderTest>;

const T0 = Date.parse('2026-12-26T10:00:00.000Z');
const MIN = 60_000;
const NOT_AFTER = T0 + 60 * MIN;
const EVIDENCE_EXPIRES = T0 + 45 * MIN;

const OWNER: M4aActorRef = { id: '0193f5a0-7b3c-7000-8000-0000000000a1', name: 'owner' };
const OPERATOR: M4aActorRef = { id: '0193f5a0-7b3c-7000-8000-0000000000a2', name: 'operator' };

export const m4aTestId = (n: number): string =>
  `0193f5a0-7b3c-7000-8000-${n.toString(16).padStart(12, '0')}`;
const hash = (n: number): string => (n % 16).toString(16).repeat(64);

/** The identities of the n-th synthetic run. */
export function m4aIds(n: number) {
  const base = n * 0x100;
  return {
    run: m4aTestId(base + 1),
    attempt: m4aTestId(base + 2),
    approval: m4aTestId(base + 3),
    key: m4aTestId(base + 4),
    decisionKey: m4aTestId(base + 5),
    planHash: hash(n),
    envelopeHash: hash(n + 1),
  };
}

/** The binding of the row of the n-th run, as planned for the plan of `m4aPlan`. */
export const m4aRunBinding = (n: number, direction: M4aDirection = 'apply'): M4aRunBinding => ({
  workflowKey: M4A_WORKFLOW_KEYS[direction],
  planHash: m4aIds(n).planHash,
});

/** When the lease of the executor in these tests runs out: after every time a test uses. */
export const M4A_TEST_LEASE_UNTIL = T0 + 240 * MIN;

/** The run held by the executor of this direction with this fence, its lease running (what a claim of the run does). */
export const m4aHeld = (direction: M4aDirection = 'apply', fence = 0): M4aRunChange => ({
  state: direction === 'apply' ? 'running' : 'rolling_back',
  workerId: 'worker-a',
  leaseExpiresAt: M4A_TEST_LEASE_UNTIL,
  fence,
});

/** A plan as the server would build it, for the n-th run. */
export function m4aPlan(
  n: number,
  direction: M4aDirection = 'apply',
  rollbackOfAttemptId: string | null = null,
  targetEpoch = 3,
): M4aPlan {
  const ids = m4aIds(n);
  const apply = direction === 'apply';
  return {
    workflowKey: M4A_WORKFLOW_KEYS[direction],
    workflowVersion: 1,
    planHash: ids.planHash,
    direction,
    action: M4A_ACTION_FOR_DIRECTION[direction],
    mode: 'emulator',
    risk: 'high',
    targetAlias: 'lab-one',
    expectation: apply ? 'marker_absent' : 'marker_owned_by_attempt',
    verification: apply ? 'fresh_observation_marker_owned' : 'fresh_observation_marker_absent',
    inverse: apply ? 'lab.marker.remove.v1' : null,
    exclusions: ['receiver_ledger', 'tombstones', 'audit_history'],
    approvalMaxAgeSeconds: 900,
    binding: {
      envelopeVersion: 1,
      envelopeHash: ids.envelopeHash,
      planHash: ids.planHash,
      direction,
      action: M4A_ACTION_FOR_DIRECTION[direction],
      runId: ids.run,
      attemptId: ids.attempt,
      rollbackOfAttemptId,
      targetEpoch,
      admissionGeneration: 2,
      labSetRevision: 5,
      evidenceId: m4aTestId(n * 0x100 + 9),
      evidenceExpiresAt: new Date(EVIDENCE_EXPIRES).toISOString(),
      hostPin: 'SHA256:abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPA',
      accessRevision: 4,
      destinationRevision: 7,
      helperDigest: '9'.repeat(64),
      slot: 'lab-marker',
      policyVersion: 1,
      notBefore: new Date(T0).toISOString(),
      notAfter: new Date(NOT_AFTER).toISOString(),
    },
  };
}

async function withStore(
  make: MakeM4aStore,
  options: M4aStoreTestOptions,
  body: (t: M4aStoreUnderTest) => Promise<void>,
): Promise<void> {
  const t = await make(options);
  try {
    await body(t);
  } finally {
    await t.close?.();
  }
}

const refusedWith =
  (code: string, reason?: string) =>
  (error: unknown): boolean => {
    assert.ok(error instanceof M4aRefusedError, String(error));
    assert.equal(error.code, code);
    if (reason !== undefined) {
      assert.equal(error.details.reason, reason);
    }
    return true;
  };

/** A run with its request. */
async function requested(
  t: M4aStoreUnderTest,
  n: number,
  direction: M4aDirection = 'apply',
  source: string | null = null,
  targetEpoch = 3,
) {
  const ids = m4aIds(n);
  await t.createRun(ids.run, m4aRunBinding(n, direction));
  const write = await t.store.recordRequest({
    request:
      source === null
        ? { idempotencyKey: ids.key }
        : { idempotencyKey: ids.key, sourceAttemptId: source },
    plan: m4aPlan(n, direction, source, targetEpoch),
    approvalId: ids.approval,
    requestedBy: OPERATOR,
    now: T0,
  });
  return { ids, write };
}

/** A run with its request and an approval, decided at `at`. */
async function approved(
  t: M4aStoreUnderTest,
  n: number,
  at = T0 + 2 * MIN,
  direction: M4aDirection = 'apply',
  source: string | null = null,
  targetEpoch = 3,
) {
  const { ids } = await requested(t, n, direction, source, targetEpoch);
  const decision = await t.store.recordDecision({
    runId: ids.run,
    request: {
      decision: 'approve',
      idempotencyKey: ids.decisionKey,
      planHash: ids.planHash,
      envelopeHash: ids.envelopeHash,
    },
    actor: OWNER,
    stepUp: true,
    now: at,
  });
  return { ids, decision: decision.record };
}

/** A fresh observation of the attempt at `at`. */
function seen(
  n: number,
  serial: number,
  at: number,
  extra: Partial<NewM4aObservation> = {},
): NewM4aObservation {
  const ids = m4aIds(n);
  return {
    observationId: m4aTestId(n * 0x100 + 0x40 + serial),
    runId: ids.run,
    attemptId: ids.attempt,
    purpose: 'verify_apply',
    observedAt: at,
    targetAlias: 'lab-one',
    targetEpoch: 3,
    accessRevision: 4,
    destinationRevision: 7,
    slot: 'present_owned',
    ownerAttemptId: ids.attempt,
    unrelatedEntries: 'unchanged',
    noLateWriter: 'proven',
    ledger: 'consistent',
    now: at,
    ...extra,
  };
}

/** An approved apply, reserved, dispatched and verified as succeeded. */
async function succeeded(t: M4aStoreUnderTest, n: number) {
  const { ids } = await approved(t, n);
  await t.store.reserve({ runId: ids.run, actor: OWNER, now: T0 + 3 * MIN });
  await claim(t, n, T0 + 3 * MIN + 1);
  const observation = await t.store.recordObservation(seen(n, 1, T0 + 4 * MIN));
  await t.store.recordOutcome({
    attemptId: ids.attempt,
    outcome: 'succeeded',
    failure: null,
    uncertainty: null,
    unverified: [],
    verifiedByObservationId: observation.record.observationId,
    confirmation: null,
    admission: { admittedAt: T0 + 3 * MIN + 2, receiverSeq: 10 + n },
    now: T0 + 5 * MIN,
  });
  return ids;
}

/** An approved apply, reserved, dispatched and lost. */
async function lost(t: M4aStoreUnderTest, n: number, targetEpoch = 3) {
  const { ids } = await approved(t, n, T0 + 2 * MIN, 'apply', null, targetEpoch);
  await t.store.reserve({ runId: ids.run, actor: OWNER, now: T0 + 3 * MIN });
  await claim(t, n, T0 + 3 * MIN + 1);
  const write = await t.store.recordOutcome({
    attemptId: ids.attempt,
    outcome: 'lost',
    failure: null,
    uncertainty: 'admission',
    unverified: [],
    verifiedByObservationId: null,
    confirmation: null,
    admission: null,
    now: T0 + 4 * MIN,
  });
  return { ids, attempt: write.record };
}

const instant = (ms: number): string => new Date(ms).toISOString();

/** The claim request of the executor of the n-th run, with the fence 0 of a run nobody has claimed again. */
export function m4aClaimOf(
  n: number,
  at: number,
  extra: Partial<M4aDispatchClaimRequest> = {},
): M4aDispatchClaimRequest {
  const ids = m4aIds(n);
  return {
    runId: ids.run,
    attemptId: ids.attempt,
    envelopeHash: ids.envelopeHash,
    fence: 0,
    at: instant(at),
    ...extra,
  };
}
const claimOf = m4aClaimOf;

/** The executor of this direction takes the n-th run (fence 0), then claims the send. */
async function claim(
  t: M4aStoreUnderTest,
  n: number,
  at: number,
  direction: M4aDirection = 'apply',
): Promise<void> {
  await t.setRun(m4aIds(n).run, m4aHeld(direction));
  assert.deepEqual(await t.store.claimDispatch(claimOf(n, at)), { kind: 'claimed' });
}

async function abandon(
  t: M4aStoreUnderTest,
  n: number,
  at: number,
  direction: M4aDirection = 'apply',
): Promise<void> {
  await t.setRun(m4aIds(n).run, m4aHeld(direction));
  assert.deepEqual(await t.store.abandonDispatch(claimOf(n, at)), { kind: 'abandoned' });
}

const EVIDENCE = {
  sender: true,
  queuedDelivery: true,
  receiver: true,
  noEffect: true,
  noRemainingWriter: true,
  slotOwnership: true,
  slotRevision: true,
} as const;

export function runM4aStoreContract(
  label: string,
  make: MakeM4aStore,
  options: { readonly skip?: string | false } = {},
): void {
  const skip = options.skip ?? false;

  describe(`the M4a store (${label})`, { skip }, () => {
    it('records a request once and replays it, refuses the key with other content, and needs the run', async () => {
      await withStore(make, {}, async (t) => {
        const { ids, write } = await requested(t, 1);
        assert.equal(write.replayed, false);
        assert.equal(write.record.attemptId, ids.attempt);
        const again = await t.store.recordRequest({
          request: { idempotencyKey: ids.key },
          plan: m4aPlan(1),
          approvalId: ids.approval,
          requestedBy: OPERATOR,
          now: T0 + 1,
        });
        assert.equal(again.replayed, true);
        assert.deepEqual(again.record, write.record);
        assert.deepEqual(await t.store.findRequest(ids.key), write.record);
        // The same key for a rollback, and for a decision: other content.
        await t.createRun(m4aIds(2).run, m4aRunBinding(2, 'rollback'));
        await assert.rejects(
          t.store.recordRequest({
            request: { idempotencyKey: ids.key, sourceAttemptId: m4aTestId(77) },
            plan: m4aPlan(2, 'rollback', m4aTestId(77)),
            approvalId: m4aIds(2).approval,
            requestedBy: OPERATOR,
            now: T0,
          }),
          refusedWith('m4a_idempotency_mismatch'),
        );
        await assert.rejects(
          t.store.recordDecision({
            runId: ids.run,
            request: { decision: 'reject', idempotencyKey: ids.key, planHash: ids.planHash },
            actor: OWNER,
            stepUp: true,
            now: T0 + MIN,
          }),
          refusedWith('m4a_idempotency_mismatch'),
        );
        // No run, no request.
        const other = m4aIds(3);
        await assert.rejects(
          t.store.recordRequest({
            request: { idempotencyKey: other.key },
            plan: m4aPlan(3),
            approvalId: other.approval,
            requestedBy: null,
            now: T0,
          }),
          NotFoundError,
        );
        assert.equal(await t.store.getRequest(other.run), null);
      });
    });

    it('binds an approval to the plan and envelope it saw, for at most 15 minutes, with a step-up', async () => {
      await withStore(make, {}, async (t) => {
        const { ids } = await requested(t, 1);
        const approve = (extra: object, now = T0 + 2 * MIN, stepUp = true) =>
          t.store.recordDecision({
            runId: ids.run,
            request: {
              decision: 'approve',
              idempotencyKey: ids.decisionKey,
              planHash: ids.planHash,
              envelopeHash: ids.envelopeHash,
              ...extra,
            },
            actor: OWNER,
            stepUp,
            now,
          });
        await assert.rejects(approve({}, T0 + 2 * MIN, false), InvalidDataError);
        await assert.rejects(approve({ planHash: hash(9) }), (error: unknown) => {
          assert.ok(error instanceof M4aRefusedError);
          assert.equal(error.code, 'm4a_approval_stale');
          assert.deepEqual(error.details.staleReasons, ['plan_changed']);
          return true;
        });
        await assert.rejects(approve({ envelopeHash: hash(9) }), refusedWith('m4a_approval_stale'));
        const first = await approve({});
        assert.equal(first.replayed, false);
        assert.equal(first.record.decision, 'approved');
        assert.equal(first.record.validUntil, T0 + 17 * MIN);
        assert.equal(first.record.selfApproval, false);
        assert.deepEqual((await approve({})).record, first.record);
        // A second decision, under another key: the first one was recorded first.
        await assert.rejects(
          t.store.recordDecision({
            runId: ids.run,
            request: { decision: 'reject', idempotencyKey: m4aTestId(999), planHash: ids.planHash },
            actor: OWNER,
            stepUp: true,
            now: T0 + 3 * MIN,
          }),
          refusedWith('m4a_decision_conflict'),
        );
        assert.deepEqual(await t.eventTypes(ids.run), ['run.approve']);
      });
    });

    it('ends an approval no later than the window or the evidence, and refuses one that is too late', async () => {
      await withStore(make, {}, async (t) => {
        const late = await approved(t, 1, EVIDENCE_EXPIRES - 5 * MIN);
        assert.equal(late.decision.validUntil, EVIDENCE_EXPIRES);
        const { ids } = await requested(t, 2);
        await assert.rejects(
          t.store.recordDecision({
            runId: ids.run,
            request: {
              decision: 'approve',
              idempotencyKey: ids.decisionKey,
              planHash: ids.planHash,
              envelopeHash: ids.envelopeHash,
            },
            actor: OWNER,
            stepUp: true,
            now: NOT_AFTER,
          }),
          (error: unknown) => {
            assert.ok(error instanceof M4aRefusedError);
            assert.deepEqual(error.details.staleReasons, ['window_closed', 'evidence_expired']);
            return true;
          },
        );
      });
    });

    it('records a self-approval only when it is confirmed', async () => {
      await withStore(make, {}, async (t) => {
        const { ids } = await requested(t, 1);
        const decide = (confirm: boolean | undefined) =>
          t.store.recordDecision({
            runId: ids.run,
            request: {
              decision: 'approve',
              idempotencyKey: ids.decisionKey,
              planHash: ids.planHash,
              envelopeHash: ids.envelopeHash,
              ...(confirm === undefined ? {} : { confirmSelfApproval: confirm }),
            },
            actor: OPERATOR,
            stepUp: true,
            now: T0 + MIN,
          });
        await assert.rejects(decide(undefined), InvalidDataError);
        const write = await decide(true);
        assert.equal(write.record.selfApproval, true);
      });
    });

    it('reserves an approval once, before its deadline, and a repeat returns the original attempt', async () => {
      await withStore(make, {}, async (t) => {
        const { ids: none } = await requested(t, 9);
        await assert.rejects(
          t.store.reserve({ runId: none.run, actor: OWNER, now: T0 + MIN }),
          StateConflictError,
        );
        const { ids, decision } = await approved(t, 1);
        const until = decision.validUntil ?? 0;
        // Exactly the deadline is too late.
        await assert.rejects(
          t.store.reserve({ runId: ids.run, actor: OWNER, now: until }),
          (error: unknown) => {
            assert.ok(error instanceof M4aRefusedError);
            assert.equal(error.code, 'm4a_approval_stale');
            assert.deepEqual(error.details.staleReasons, ['approval_age_exceeded']);
            return true;
          },
        );
        const first = await t.store.reserve({ runId: ids.run, actor: OWNER, now: until - 1 });
        assert.equal(first.replayed, false);
        assert.equal(first.record.attemptId, ids.attempt);
        assert.equal(first.record.generation, 1);
        assert.equal(first.record.release, null);
        // After the deadline, the repeat still only reads back what was written.
        const again = await t.store.reserve({ runId: ids.run, actor: OWNER, now: until + MIN });
        assert.equal(again.replayed, true);
        assert.deepEqual(again.record, first.record);
        assert.deepEqual(await t.eventTypes(ids.run), ['run.approve', 'm4a.attempt.reserved']);
        assert.deepEqual(await t.store.slotHead(3, 'lab-marker'), {
          attemptId: ids.attempt,
          generation: 1,
          released: false,
        });
      });
    });

    it('refuses to reserve a rejected approval', async () => {
      await withStore(make, {}, async (t) => {
        const { ids } = await requested(t, 1);
        const rejected = await t.store.recordDecision({
          runId: ids.run,
          request: { decision: 'reject', idempotencyKey: ids.decisionKey, planHash: ids.planHash },
          actor: OWNER,
          stepUp: false,
          now: T0 + MIN,
        });
        assert.equal(rejected.record.validUntil, null);
        await assert.rejects(
          t.store.reserve({ runId: ids.run, actor: OWNER, now: T0 + 2 * MIN }),
          refusedWith('m4a_decision_conflict'),
        );
        assert.equal(await t.store.getAttempt(ids.attempt), null);
      });
    });

    it('holds the slot for one attempt across runs and directions until an outcome releases it', async () => {
      await withStore(make, {}, async (t) => {
        const a = await approved(t, 1);
        const b = await approved(t, 2);
        await t.store.reserve({ runId: a.ids.run, actor: OWNER, now: T0 + 3 * MIN });
        await assert.rejects(
          t.store.reserve({ runId: b.ids.run, actor: OWNER, now: T0 + 3 * MIN }),
          (error: unknown) => {
            assert.ok(error instanceof M4aRefusedError);
            assert.equal(error.code, 'm4a_guard_held');
            assert.equal(error.details.attemptId, a.ids.attempt);
            return true;
          },
        );
        // Another installation of the target is another slot.
        const c = await approved(t, 3, T0 + 2 * MIN, 'apply', null, 4);
        assert.equal(
          (await t.store.reserve({ runId: c.ids.run, actor: OWNER, now: T0 + 3 * MIN })).record
            .generation,
          1,
        );
        // A definite rejection before any send (the send abandoned) releases the guard with the outcome.
        await abandon(t, 1, T0 + 4 * MIN);
        const failed = await t.store.recordOutcome({
          attemptId: a.ids.attempt,
          outcome: 'failed',
          failure: 'definite_rejection',
          uncertainty: null,
          unverified: [],
          verifiedByObservationId: null,
          confirmation: null,
          admission: null,
          now: T0 + 4 * MIN,
        });
        assert.equal(failed.record.outcome?.guard, 'released');
        assert.deepEqual(failed.record.release, { kind: 'outcome', releasedAt: T0 + 4 * MIN });
        const next = await t.store.reserve({ runId: b.ids.run, actor: OWNER, now: T0 + 5 * MIN });
        assert.equal(next.record.generation, 2);
      });
    });

    it('keeps a lost guard and the original outcome: no retry, no cancel, no restart releases it', async () => {
      await withStore(make, {}, async (t) => {
        const { ids, attempt } = await lost(t, 1);
        assert.equal(attempt.outcome?.guard, 'retained');
        assert.equal(attempt.release, null);
        // A retry of the outcome with other content, and a cancel after the send, are refused.
        for (const retry of [
          { outcome: 'failed', failure: 'terminal_accounted', uncertainty: null },
          { outcome: 'failed', failure: 'cancelled_before_send', uncertainty: null },
          { outcome: 'lost', failure: null, uncertainty: 'effect' },
        ] as const) {
          await assert.rejects(
            t.store.recordOutcome({
              attemptId: ids.attempt,
              unverified: [],
              verifiedByObservationId: null,
              confirmation: null,
              admission: null,
              now: T0 + 6 * MIN,
              ...retry,
            }),
            StateConflictError,
          );
        }
        // A claim or an abandonment of a resolved attempt changes nothing: it never adds a send.
        assert.deepEqual(await t.store.claimDispatch(claimOf(1, T0 + 6 * MIN)), {
          kind: 'not_owner',
        });
        assert.deepEqual(await t.store.abandonDispatch(claimOf(1, T0 + 6 * MIN)), {
          kind: 'not_owner',
        });
        const other = await approved(t, 2);
        await assert.rejects(
          t.store.reserve({ runId: other.ids.run, actor: OWNER, now: T0 + 7 * MIN }),
          refusedWith('m4a_guard_held'),
        );
        const reopened = (await t.reopen?.()) ?? t.store;
        const after = await reopened.getAttempt(ids.attempt);
        assert.equal(after?.outcome?.outcome, 'lost');
        assert.equal(after.release, null);
        await assert.rejects(
          reopened.reserve({ runId: other.ids.run, actor: OWNER, now: T0 + 8 * MIN }),
          refusedWith('m4a_guard_held'),
        );
      });
    });

    it('never ends a dispatched attempt as cancelled before send', async () => {
      await withStore(make, {}, async (t) => {
        const { ids } = await approved(t, 1);
        await t.store.reserve({ runId: ids.run, actor: OWNER, now: T0 + 3 * MIN });
        await claim(t, 1, T0 + 3 * MIN);
        await assert.rejects(
          t.store.recordOutcome({
            attemptId: ids.attempt,
            outcome: 'failed',
            failure: 'cancelled_before_send',
            uncertainty: null,
            unverified: [],
            verifiedByObservationId: null,
            confirmation: null,
            admission: null,
            now: T0 + 4 * MIN,
          }),
          StateConflictError,
        );
        assert.equal((await t.store.getAttempt(ids.attempt))?.outcome, null);
      });
    });

    it('needs the admission and a fresh verifying observation for a success', async () => {
      await withStore(make, {}, async (t) => {
        const { ids } = await approved(t, 1);
        await t.store.reserve({ runId: ids.run, actor: OWNER, now: T0 + 3 * MIN });
        await claim(t, 1, T0 + 3 * MIN);
        const old = await t.store.recordObservation(seen(1, 1, T0 + 3 * MIN + 1));
        const foreign = await t.store.recordObservation(
          seen(1, 2, T0 + 9 * MIN, { slot: 'present_foreign', ownerAttemptId: null }),
        );
        const fresh = await t.store.recordObservation(seen(1, 3, T0 + 9 * MIN));
        const succeed = (observation: string, admission: boolean) =>
          t.store.recordOutcome({
            attemptId: ids.attempt,
            outcome: 'succeeded',
            failure: null,
            uncertainty: null,
            unverified: [],
            verifiedByObservationId: observation,
            confirmation: null,
            admission: admission ? { admittedAt: T0, receiverSeq: 5 } : null,
            now: T0 + 10 * MIN,
          });
        await assert.rejects(succeed(fresh.record.observationId, false), InvalidDataError);
        // Older than 300 seconds when it is used.
        await assert.rejects(succeed(old.record.observationId, true), InvalidDataError);
        await assert.rejects(succeed(foreign.record.observationId, true), InvalidDataError);
        const done = await succeed(fresh.record.observationId, true);
        assert.equal(done.record.outcome?.outcome, 'succeeded');
        assert.equal(done.record.outcome.guard, 'released');
        assert.deepEqual(done.record.outcome.admission, { admittedAt: T0, receiverSeq: 5 });
        assert.equal((await succeed(fresh.record.observationId, true)).replayed, true);
      });
    });

    it('links one rollback to one successful create, and none to an unresolved or failed one', async () => {
      await withStore(make, {}, async (t) => {
        const source = await succeeded(t, 1);
        const rollback = await approved(t, 2, T0 + 6 * MIN, 'rollback', source.attempt);
        assert.equal((await t.store.getRequest(rollback.ids.run))?.rollbackOfRunId, source.run);
        // While the first rollback can still remove the marker, a second one is not let in.
        await assert.rejects(
          requested(t, 3, 'rollback', source.attempt),
          refusedWith('m4a_rollback_unavailable', 'source_unresolved'),
        );
        const unresolved = await lost(t, 4, 5);
        await assert.rejects(
          requested(t, 5, 'rollback', unresolved.ids.attempt),
          refusedWith('m4a_rollback_unavailable', 'source_unresolved'),
        );
        await assert.rejects(
          requested(t, 6, 'rollback', m4aTestId(0xdead)),
          refusedWith('m4a_rollback_unavailable', 'source_not_succeeded'),
        );
        // The rollback takes the slot after the create released it, and a remove can end partial but keep the guard.
        const reserved = await t.store.reserve({
          runId: rollback.ids.run,
          actor: OWNER,
          now: T0 + 7 * MIN,
        });
        assert.equal(reserved.record.rollbackOfAttemptId, source.attempt);
        assert.equal(reserved.record.generation, 2);
      });
    });

    it('keeps the guard of a partial rollback that leaves it open, and needs proof that no writer remains', async () => {
      await withStore(make, {}, async (t) => {
        const source = await succeeded(t, 1);
        const rollback = await approved(t, 2, T0 + 6 * MIN, 'rollback', source.attempt);
        await t.store.reserve({ runId: rollback.ids.run, actor: OWNER, now: T0 + 7 * MIN });
        await claim(t, 2, T0 + 7 * MIN, 'rollback');
        const partial = (now: number) =>
          t.store.recordOutcome({
            attemptId: rollback.ids.attempt,
            outcome: 'rollback_partial',
            failure: null,
            uncertainty: null,
            unverified: ['guard_retained', 'unrelated_entries_unchanged'],
            verifiedByObservationId: null,
            confirmation: null,
            admission: null,
            now,
          });
        await assert.rejects(partial(T0 + 8 * MIN), InvalidDataError);
        await t.store.recordObservation(
          seen(2, 1, T0 + 8 * MIN, {
            purpose: 'verify_rollback',
            slot: 'absent',
            ownerAttemptId: null,
            unrelatedEntries: 'unknown',
          }),
        );
        const write = await partial(T0 + 9 * MIN);
        assert.deepEqual(write.record.outcome?.unverified, [
          'unrelated_entries_unchanged',
          'guard_retained',
        ]);
        assert.equal(write.record.outcome.guard, 'retained');
        assert.equal((await t.store.slotHead(3, 'lab-marker'))?.released, false);
      });
    });

    it('releases a lost guard only on bound, fresh evidence of no effect, once, with a step-up', async () => {
      await withStore(make, {}, async (t) => {
        const { ids } = await lost(t, 1);
        const at = T0 + 10 * MIN;
        const absentOnly = await t.store.recordObservation(
          seen(1, 1, at, {
            purpose: 'reconcile',
            slot: 'absent',
            ownerAttemptId: null,
            noLateWriter: 'not_proven',
          }),
        );
        const proof = await t.store.recordObservation(
          seen(1, 2, at, { purpose: 'reconcile', slot: 'absent', ownerAttemptId: null }),
        );
        const weak = await t.store.recordEvidence({
          evidenceId: m4aTestId(0x1e1),
          attemptId: ids.attempt,
          observationId: absentOnly.record.observationId,
          accounted: EVIDENCE,
          now: at,
        });
        const strong = await t.store.recordEvidence({
          evidenceId: m4aTestId(0x1e2),
          attemptId: ids.attempt,
          observationId: proof.record.observationId,
          accounted: EVIDENCE,
          now: at,
        });
        const resolve = (evidenceId: string, key: number, now: number, stepUp = true) =>
          t.store.resolveNoEffect({
            runId: ids.run,
            request: {
              decision: 'resolve_no_effect',
              idempotencyKey: m4aTestId(key),
              attemptId: ids.attempt,
              evidenceId,
            },
            resolutionId: m4aTestId(key + 0x1000),
            actor: OWNER,
            stepUp,
            now,
          });
        await assert.rejects(resolve(strong.record.evidenceId, 0x1f0, at, false), InvalidDataError);
        await assert.rejects(
          resolve(weak.record.evidenceId, 0x1f1, at),
          refusedWith('m4a_resolution_refused', 'evidence_insufficient'),
        );
        await assert.rejects(
          resolve(strong.record.evidenceId, 0x1f2, at + 300_001),
          refusedWith('m4a_resolution_refused', 'evidence_stale'),
        );
        // Exactly 300 seconds old is still fresh.
        const done = await resolve(strong.record.evidenceId, 0x1f3, at + 300_000);
        assert.equal(done.record.outcome?.outcome, 'lost');
        assert.equal(done.record.resolution?.kind, 'proven_no_effect');
        assert.deepEqual(done.record.release, { kind: 'resolution', releasedAt: at + 300_000 });
        assert.equal((await resolve(strong.record.evidenceId, 0x1f3, at + 300_000)).replayed, true);
        await assert.rejects(
          resolve(strong.record.evidenceId, 0x1f4, at + 300_000),
          refusedWith('m4a_resolution_refused', 'already_resolved'),
        );
        const types = await t.eventTypes(ids.run);
        assert.equal(types.at(-1), 'm4a.resolution.recorded');
        // The slot is free for a new, separately approved run.
        const next = await approved(t, 2, at + 300_000);
        assert.equal(
          (await t.store.reserve({ runId: next.ids.run, actor: OWNER, now: at + 300_001 })).record
            .generation,
          2,
        );
      });
    });

    it('refuses a resolution of an attempt that is not lost', async () => {
      await withStore(make, {}, async (t) => {
        const ids = await succeeded(t, 1);
        await assert.rejects(
          t.store.resolveNoEffect({
            runId: ids.run,
            request: {
              decision: 'resolve_no_effect',
              idempotencyKey: m4aTestId(0x1f9),
              attemptId: ids.attempt,
              evidenceId: m4aTestId(0x1e9),
            },
            resolutionId: m4aTestId(0x2f9),
            actor: OWNER,
            stepUp: true,
            now: T0 + 10 * MIN,
          }),
          refusedWith('m4a_resolution_refused', 'attempt_not_lost'),
        );
      });
    });

    it('orders a revocation against the reservation and the admission, and never reports a pending one as effective', async () => {
      await withStore(make, {}, async (t) => {
        const a = await approved(t, 1);
        const revoke = (n: number, approvalId: string, runId: string, now: number) =>
          t.store.requestRevocation({
            runId,
            request: { decision: 'revoke', idempotencyKey: m4aTestId(n), approvalId },
            actor: OWNER,
            now,
          });
        const pending = await revoke(0x3a1, a.ids.approval, a.ids.run, T0 + 3 * MIN);
        assert.equal(pending.record.effect, null);
        assert.equal((await revoke(0x3a1, a.ids.approval, a.ids.run, T0 + 3 * MIN)).replayed, true);
        // A pending revocation leaves the approval granted: it can still be reserved.
        await t.store.reserve({ runId: a.ids.run, actor: OWNER, now: T0 + 4 * MIN });
        await claim(t, 1, T0 + 4 * MIN);
        const effective = await t.store.recordRevocationEffect({
          approvalId: a.ids.approval,
          receiverSeq: 7,
          effectiveAt: T0,
          now: T0 + 5 * MIN,
        });
        assert.equal(effective.record.effect?.receiverSeq, 7);
        // The receiver put the revocation first: an admission after it admitted nothing.
        await t.store.recordObservation(seen(1, 1, T0 + 6 * MIN));
        await assert.rejects(
          t.store.recordOutcome({
            attemptId: a.ids.attempt,
            outcome: 'succeeded',
            failure: null,
            uncertainty: null,
            unverified: [],
            verifiedByObservationId: m4aTestId(0x141),
            confirmation: null,
            admission: { admittedAt: T0, receiverSeq: 8 },
            now: T0 + 6 * MIN,
          }),
          StateConflictError,
        );
        // An effective revocation before the reservation: nothing is reserved after it.
        const b = await approved(t, 2);
        await revoke(0x3a2, b.ids.approval, b.ids.run, T0 + 3 * MIN);
        await t.store.recordRevocationEffect({
          approvalId: b.ids.approval,
          receiverSeq: 9,
          effectiveAt: T0,
          now: T0 + 3 * MIN,
        });
        await assert.rejects(
          t.store.reserve({ runId: b.ids.run, actor: OWNER, now: T0 + 4 * MIN }),
          refusedWith('m4a_decision_conflict'),
        );
        assert.deepEqual(await t.eventTypes(b.ids.run), [
          'run.approve',
          'm4a.approval.revocation',
          'm4a.approval.revocation',
        ]);
      });
    });

    it('writes nothing when the strict audit fails, and the same attempt ID is reserved afterwards', async () => {
      let fail = false;
      await withStore(make, { failAudit: () => fail }, async (t) => {
        const { ids } = await approved(t, 1);
        const audits = await t.auditCount();
        fail = true;
        await assert.rejects(
          t.store.reserve({ runId: ids.run, actor: OWNER, now: T0 + 3 * MIN }),
          M4aCommitUnknownError,
        );
        fail = false;
        assert.equal(await t.store.getAttempt(ids.attempt), null);
        assert.equal(await t.auditCount(), audits);
        assert.deepEqual(await t.eventTypes(ids.run), ['run.approve']);
        const write = await t.store.reserve({ runId: ids.run, actor: OWNER, now: T0 + 3 * MIN });
        assert.equal(write.record.attemptId, ids.attempt);
        assert.equal(await t.auditCount(), audits + 1);
      });
    });

    it('reports a reservation whose acknowledgement was lost as unknown, and the lookup finds the original', async () => {
      let lose = false;
      await withStore(
        make,
        {
          hooks: {
            afterCommit: (operation) => {
              if (lose && operation === 'reserve') {
                throw new Error('the reply was lost');
              }
            },
          },
        },
        async (t) => {
          const { ids } = await approved(t, 1);
          lose = true;
          await assert.rejects(
            t.store.reserve({ runId: ids.run, actor: OWNER, now: T0 + 3 * MIN }),
            (error: unknown) => {
              assert.ok(error instanceof M4aCommitUnknownError);
              assert.equal(error.attemptId, ids.attempt);
              return true;
            },
          );
          lose = false;
          const found = await t.store.getAttempt(ids.attempt);
          assert.equal(found?.attemptId, ids.attempt);
          const again = await t.store.reserve({ runId: ids.run, actor: OWNER, now: T0 + 30 * MIN });
          assert.equal(again.replayed, true);
          assert.deepEqual(again.record, found);
          assert.deepEqual(await t.eventTypes(ids.run), ['run.approve', 'm4a.attempt.reserved']);
        },
      );
    });

    it('writes nothing when a write breaks before its commit', async () => {
      let crash = false;
      await withStore(
        make,
        {
          hooks: {
            beforeCommit: (operation) => {
              if (crash && operation === 'recordOutcome') {
                throw new Error('the process stopped');
              }
            },
          },
        },
        async (t) => {
          const { ids } = await approved(t, 1);
          await t.store.reserve({ runId: ids.run, actor: OWNER, now: T0 + 3 * MIN });
          await abandon(t, 1, T0 + 3 * MIN);
          const audits = await t.auditCount();
          crash = true;
          await assert.rejects(
            t.store.recordOutcome({
              attemptId: ids.attempt,
              outcome: 'failed',
              failure: 'definite_rejection',
              uncertainty: null,
              unverified: [],
              verifiedByObservationId: null,
              confirmation: null,
              admission: null,
              now: T0 + 4 * MIN,
            }),
            M4aCommitUnknownError,
          );
          crash = false;
          // The strict audit entry of the outcome was part of the write: it was not published either.
          assert.equal(await t.auditCount(), audits);
          const attempt = await t.store.getAttempt(ids.attempt);
          assert.equal(attempt?.outcome, null);
          assert.equal(attempt.release, null);
          assert.equal((await t.store.slotHead(3, 'lab-marker'))?.released, false);
        },
      );
    });
  });
  // The one transition of a reserved attempt: claimed (the claimer sends exactly once) or abandoned (nothing was or will
  // be sent), compared and set in one write.
  describe(`the dispatch claim of the M4a store (${label})`, { skip }, () => {
    /** The n-th run approved and reserved, held by its executor with fence 0, the send not yet claimed. */
    const reserved = async (
      t: M4aStoreUnderTest,
      n: number,
      now = T0 + 3 * MIN,
      targetEpoch = 3,
    ) => {
      const { ids } = await approved(t, n, T0 + 2 * MIN, 'apply', null, targetEpoch);
      await t.store.reserve({ runId: ids.run, actor: OWNER, now });
      await t.setRun(ids.run, m4aHeld('apply'));
      return ids;
    };
    const kinds = (answers: readonly { readonly kind: string }[]) =>
      answers.map((answer) => answer.kind).sort();

    it('gives the claim to exactly one of many claimers, and every later call is not the owner', async () => {
      await withStore(make, {}, async (t) => {
        const ids = await reserved(t, 1);
        const answers = await Promise.all(
          [1, 2, 3, 4, 5].map((i) => t.store.claimDispatch(claimOf(1, T0 + 3 * MIN + i))),
        );
        assert.deepEqual(kinds(answers), [
          'claimed',
          'not_owner',
          'not_owner',
          'not_owner',
          'not_owner',
        ]);
        assert.deepEqual(await t.store.claimDispatch(claimOf(1, T0 + 9 * MIN)), {
          kind: 'not_owner',
        });
        assert.deepEqual(await t.store.abandonDispatch(claimOf(1, T0 + 9 * MIN)), {
          kind: 'not_owner',
        });
        const attempt = await t.store.getAttempt(ids.attempt);
        assert.equal(attempt?.dispatch?.kind, 'claimed');
        assert.equal(attempt.dispatch.fence, 0);
        assert.equal(attempt.outcome, null);
        assert.equal(attempt.release, null);
        assert.deepEqual(
          (await t.eventTypes(ids.run)).filter((type) => type === 'm4a.attempt.dispatched'),
          ['m4a.attempt.dispatched'],
        );
      });
    });

    it('is not the owner with a stale fence or another envelope, writes nothing, and the current owner claims', async () => {
      await withStore(make, {}, async (t) => {
        const ids = await reserved(t, 1);
        // A takeover raised the fence: the executor of fence 0 is stale.
        await t.setRun(ids.run, { fence: 1 });
        const events = await t.eventTypes(ids.run);
        for (const request of [
          claimOf(1, T0 + 4 * MIN),
          claimOf(1, T0 + 4 * MIN, { fence: 2 }),
          claimOf(1, T0 + 4 * MIN, { fence: 1, envelopeHash: hash(9) }),
        ]) {
          assert.deepEqual(await t.store.claimDispatch(request), { kind: 'not_owner' });
          assert.deepEqual(await t.store.abandonDispatch(request), { kind: 'not_owner' });
        }
        assert.equal((await t.store.getAttempt(ids.attempt))?.dispatch, null);
        assert.deepEqual(await t.eventTypes(ids.run), events);
        assert.deepEqual(await t.store.claimDispatch(claimOf(1, T0 + 4 * MIN, { fence: 1 })), {
          kind: 'claimed',
        });
        assert.equal((await t.store.getAttempt(ids.attempt))?.dispatch?.fence, 1);
      });
    });

    it('is not the owner unless the run is held now, by an executor of its direction, with a lease that runs', async () => {
      await withStore(make, {}, async (t) => {
        const ids = await reserved(t, 1);
        const at = T0 + 4 * MIN;
        const events = await t.eventTypes(ids.run);
        for (const change of [
          // A finish clears the holder and its lease (together, as the run store keeps them) and keeps the fence: an
          // equal fence alone proves nothing.
          { workerId: null, leaseExpiresAt: null },
          { state: 'succeeded', workerId: null, leaseExpiresAt: null },
          // The lease ran out at the moment of the transition, or before it.
          { leaseExpiresAt: at },
          { leaseExpiresAt: at - 1 },
          // Held, but not by an executor of the attempt's direction, or not executing at all.
          { state: 'rolling_back' },
          { state: 'awaiting_approval' },
          { state: 'succeeded' },
        ] as const) {
          await t.setRun(ids.run, { ...m4aHeld('apply'), ...change });
          assert.deepEqual(
            await t.store.claimDispatch(claimOf(1, at)),
            { kind: 'not_owner' },
            JSON.stringify(change),
          );
          assert.deepEqual(
            await t.store.abandonDispatch(claimOf(1, at)),
            { kind: 'not_owner' },
            JSON.stringify(change),
          );
        }
        assert.equal((await t.store.getAttempt(ids.attempt))?.dispatch, null);
        assert.deepEqual(await t.eventTypes(ids.run), events);
        // Held again, with a lease that runs past the transition: the claim is made.
        await t.setRun(ids.run, { ...m4aHeld('apply'), leaseExpiresAt: at + 1 });
        assert.deepEqual(await t.store.claimDispatch(claimOf(1, at)), { kind: 'claimed' });
      });
    });

    it('answers not_reserved for an attempt that was never reserved for this run', async () => {
      await withStore(make, {}, async (t) => {
        const { ids } = await approved(t, 1);
        const other = await reserved(t, 2);
        for (const request of [
          // Approved, not reserved.
          claimOf(1, T0 + 4 * MIN),
          // Reserved, but for another run.
          claimOf(1, T0 + 4 * MIN, { attemptId: other.attempt }),
          // No such attempt, no such run.
          claimOf(1, T0 + 4 * MIN, { attemptId: m4aTestId(0xbad) }),
          claimOf(1, T0 + 4 * MIN, { runId: m4aTestId(0xbad), attemptId: other.attempt }),
        ]) {
          assert.deepEqual(await t.store.claimDispatch(request), { kind: 'not_reserved' });
          assert.deepEqual(await t.store.abandonDispatch(request), { kind: 'not_reserved' });
        }
        assert.equal(await t.store.getAttempt(ids.attempt), null);
        assert.equal((await t.store.getAttempt(other.attempt))?.dispatch, null);
      });
    });

    it('abandons once: no claim after it, the guard stays held, and only a failure can follow', async () => {
      await withStore(make, {}, async (t) => {
        const ids = await reserved(t, 1);
        const outcome = (
          over: Pick<NewM4aOutcome, 'outcome' | 'failure' | 'uncertainty'>,
          now = T0 + 5 * MIN,
        ) =>
          t.store.recordOutcome({
            attemptId: ids.attempt,
            unverified: [],
            verifiedByObservationId: null,
            confirmation: null,
            admission: null,
            now,
            ...over,
          });
        // No transition yet: a claim could still come, so no outcome is recorded.
        await assert.rejects(
          outcome({ outcome: 'failed', failure: 'cancelled_before_send', uncertainty: null }),
          StateConflictError,
        );
        await abandon(t, 1, T0 + 4 * MIN);
        assert.deepEqual(await t.store.claimDispatch(claimOf(1, T0 + 4 * MIN)), {
          kind: 'not_owner',
        });
        assert.deepEqual(await t.store.abandonDispatch(claimOf(1, T0 + 4 * MIN)), {
          kind: 'not_owner',
        });
        const attempt = await t.store.getAttempt(ids.attempt);
        assert.deepEqual(attempt?.dispatch, {
          kind: 'abandoned',
          at: T0 + 4 * MIN,
          fence: 0,
          eventSeq: null,
        });
        // ADR 0057 releases a guard only with an outcome: after the abandonment it is still held.
        assert.equal(attempt.release, null);
        const next = await approved(t, 2);
        await assert.rejects(
          t.store.reserve({ runId: next.ids.run, actor: OWNER, now: T0 + 4 * MIN }),
          refusedWith('m4a_guard_held'),
        );
        // Nothing was sent: no outcome that needs a send.
        await assert.rejects(
          outcome({ outcome: 'lost', failure: null, uncertainty: 'send' }),
          InvalidDataError,
        );
        const done = await outcome({
          outcome: 'failed',
          failure: 'cancelled_before_send',
          uncertainty: null,
        });
        assert.equal(done.record.outcome?.dispatchedAt, null);
        assert.equal(done.record.outcome.guard, 'released');
        assert.equal(
          (await t.store.reserve({ runId: next.ids.run, actor: OWNER, now: T0 + 6 * MIN })).record
            .generation,
          2,
        );
        assert.equal(
          (await t.eventTypes(ids.run)).includes('m4a.attempt.dispatched'),
          false,
          'an abandonment is no dispatch',
        );
      });
    });

    it('lets exactly one of a claim and an abandonment made at the same moment win', async () => {
      await withStore(make, {}, async (t) => {
        // Two pairs, each on a slot of its own (another installation of the target), the calls in both orders.
        for (const n of [1, 2]) {
          const ids = await reserved(t, n, T0 + 3 * MIN, 3 + n);
          const calls = [
            t.store.claimDispatch(claimOf(n, T0 + 4 * MIN)),
            t.store.abandonDispatch(claimOf(n, T0 + 4 * MIN)),
          ];
          const answers = await Promise.all(n === 1 ? calls : calls.reverse());
          const won = answers.filter((answer) => answer.kind !== 'not_owner');
          assert.equal(won.length, 1, JSON.stringify(answers));
          const attempt = await t.store.getAttempt(ids.attempt);
          assert.equal(attempt?.dispatch?.kind, won[0]?.kind);
        }
      });
    });

    it('decides on the holder of the guard in the transition, not on what the caller read before', async () => {
      await withStore(make, {}, async (t) => {
        const a = await reserved(t, 1);
        // The caller reads: the attempt is reserved and holds the slot.
        const read = await t.store.slotHead(3, 'lab-marker');
        assert.deepEqual(read, { attemptId: a.attempt, generation: 1, released: false });
        // Meanwhile another executor gives the send up, the attempt ends and another run takes the slot.
        await abandon(t, 1, T0 + 4 * MIN);
        await t.store.recordOutcome({
          attemptId: a.attempt,
          outcome: 'failed',
          failure: 'cancelled_before_send',
          uncertainty: null,
          unverified: [],
          verifiedByObservationId: null,
          confirmation: null,
          admission: null,
          now: T0 + 4 * MIN,
        });
        const b = await reserved(t, 2, T0 + 5 * MIN);
        const events = await t.eventTypes(a.run);
        // The claim on what was read is not the owner, and it changes nothing for either attempt.
        assert.deepEqual(await t.store.claimDispatch(claimOf(1, T0 + 5 * MIN)), {
          kind: 'not_owner',
        });
        assert.deepEqual(await t.store.abandonDispatch(claimOf(1, T0 + 5 * MIN)), {
          kind: 'not_owner',
        });
        assert.equal((await t.store.getAttempt(a.attempt))?.dispatch?.kind, 'abandoned');
        assert.equal((await t.store.getAttempt(a.attempt))?.outcome?.outcome, 'failed');
        assert.equal((await t.store.getAttempt(b.attempt))?.dispatch, null);
        assert.deepEqual(await t.eventTypes(a.run), events);
        assert.deepEqual(await t.store.slotHead(3, 'lab-marker'), {
          attemptId: b.attempt,
          generation: 2,
          released: false,
        });
      });
    });

    for (const operation of ['claimDispatch', 'abandonDispatch'] as const) {
      const done = operation === 'claimDispatch' ? 'claimed' : 'abandoned';
      const call = (t: M4aStoreUnderTest, at: number) =>
        operation === 'claimDispatch'
          ? t.store.claimDispatch(claimOf(1, at))
          : t.store.abandonDispatch(claimOf(1, at));

      it(`reports ${operation} as unknown when it broke before its commit, and nothing was written`, async () => {
        let crash = false;
        await withStore(
          make,
          {
            hooks: {
              beforeCommit: (name) => {
                if (crash && name === operation) {
                  throw new Error('the process stopped');
                }
              },
            },
          },
          async (t) => {
            const ids = await reserved(t, 1);
            const events = await t.eventTypes(ids.run);
            crash = true;
            await assert.rejects(call(t, T0 + 4 * MIN), (error: unknown) => {
              assert.ok(error instanceof M4aCommitUnknownError);
              assert.equal(error.attemptId, ids.attempt);
              return true;
            });
            crash = false;
            assert.equal((await t.store.getAttempt(ids.attempt))?.dispatch, null);
            assert.deepEqual(await t.eventTypes(ids.run), events);
            // It did not commit, so the transition is still to be made, once.
            assert.deepEqual(await call(t, T0 + 5 * MIN), { kind: done });
            assert.deepEqual(await call(t, T0 + 6 * MIN), { kind: 'not_owner' });
          },
        );
      });

      it(`reports ${operation} as unknown when its acknowledgement was lost, and no later call claims`, async () => {
        let lose = false;
        await withStore(
          make,
          {
            hooks: {
              afterCommit: (name) => {
                if (lose && name === operation) {
                  throw new Error('the reply was lost');
                }
              },
            },
          },
          async (t) => {
            const ids = await reserved(t, 1);
            lose = true;
            await assert.rejects(call(t, T0 + 4 * MIN), M4aCommitUnknownError);
            lose = false;
            // It did commit: the lookup by the attempt ID finds it, and nobody can claim or abandon again.
            assert.equal((await t.store.getAttempt(ids.attempt))?.dispatch?.kind, done);
            assert.deepEqual(await t.store.claimDispatch(claimOf(1, T0 + 5 * MIN)), {
              kind: 'not_owner',
            });
            assert.deepEqual(await t.store.abandonDispatch(claimOf(1, T0 + 5 * MIN)), {
              kind: 'not_owner',
            });
            const reopened = (await t.reopen?.()) ?? t.store;
            assert.deepEqual(await reopened.claimDispatch(claimOf(1, T0 + 6 * MIN)), {
              kind: 'not_owner',
            });
          },
        );
      });
    }

    it('accepts only lower-case canonical UUIDs, a 64-digit envelope hash, a fence and a UTC instant with Z', async () => {
      await withStore(make, {}, async (t) => {
        const ids = await reserved(t, 1);
        const at = T0 + 4 * MIN;
        for (const bad of [
          { runId: ids.run.toUpperCase() },
          { attemptId: ids.attempt.toUpperCase() },
          { attemptId: `{${ids.attempt}}` },
          { envelopeHash: ids.envelopeHash.toUpperCase().replace(/^./u, 'A') },
          { envelopeHash: 'a'.repeat(63) },
          { fence: -1 },
          { fence: 1.5 },
          { at: '2026-12-26T10:04:00+00:00' },
          { at: '2026-12-26T10:04:00' },
          { at: '2026-12-26T10:04:00.123456Z' },
          { at: '2026-02-30T10:04:00.000Z' },
          { at: '2026-12-26 10:04:00Z' },
        ]) {
          await assert.rejects(t.store.claimDispatch(claimOf(1, at, bad)), InvalidDataError);
          await assert.rejects(t.store.abandonDispatch(claimOf(1, at, bad)), InvalidDataError);
        }
        assert.equal((await t.store.getAttempt(ids.attempt))?.dispatch, null);
        // Seconds without a fraction are an instant too.
        assert.deepEqual(
          await t.store.claimDispatch(claimOf(1, at, { at: '2026-12-26T10:04:00Z' })),
          { kind: 'claimed' },
        );
      });
    });
  });

  // What a record proves, and nothing more: the proofs ADR 0057 asks for, read exactly, and a history that a caller cannot
  // bend by changing what it holds.
  describe(`the proofs of the M4a store (${label})`, { skip }, () => {
    const outcomeOf = (attemptId: string, over: Partial<NewM4aOutcome>): NewM4aOutcome => ({
      attemptId,
      outcome: 'failed',
      failure: null,
      uncertainty: null,
      unverified: [],
      verifiedByObservationId: null,
      admission: null,
      confirmation: null,
      now: T0 + 5 * MIN,
      ...over,
    });
    const confirmationOf = (n: number, extra: object = {}): M4aFailureConfirmation => ({
      attemptId: m4aIds(n).attempt,
      envelopeHash: m4aIds(n).envelopeHash,
      action: M4A_ACTION_FOR_DIRECTION.apply,
      effect: 'none',
      receiverSeq: 20,
      reportedAt: T0 + 4 * MIN,
      ...extra,
    });
    const absentProof = (n: number, serial: number, at: number) =>
      seen(n, serial, at, { purpose: 'reconcile', slot: 'absent', ownerAttemptId: null });
    const resolveWith = (t: M4aStoreUnderTest, n: number, evidenceId: string, now: number) =>
      t.store.resolveNoEffect({
        runId: m4aIds(n).run,
        request: {
          decision: 'resolve_no_effect',
          idempotencyKey: m4aTestId(n * 0x100 + 0xf1),
          attemptId: m4aIds(n).attempt,
          evidenceId,
        },
        resolutionId: m4aTestId(n * 0x100 + 0xf2),
        actor: OWNER,
        stepUp: true,
        now,
      });
    const evidenceOn = (t: M4aStoreUnderTest, n: number, observationId: string, now: number) =>
      t.store.recordEvidence({
        evidenceId: m4aTestId(n * 0x100 + 0xe1),
        attemptId: m4aIds(n).attempt,
        observationId,
        accounted: EVIDENCE,
        now,
      });

    it('answers with copies and keeps its own: changing a record or an input afterwards changes nothing it holds', async () => {
      await withStore(make, {}, async (t) => {
        const { ids } = await approved(t, 1);
        const reservation = await t.store.reserve({
          runId: ids.run,
          actor: OWNER,
          now: T0 + 3 * MIN,
        });
        await claim(t, 1, T0 + 3 * MIN + 1);
        // The caller rewrites what it was given: the claim gone, the guard released, another generation.
        const got = (await t.store.getAttempt(ids.attempt)) as unknown as Record<string, unknown>;
        got['dispatch'] = null;
        got['release'] = { kind: 'outcome', releasedAt: T0 };
        (reservation.record as unknown as Record<string, unknown>)['generation'] = 9;
        assert.deepEqual(await t.store.claimDispatch(claimOf(1, T0 + 4 * MIN)), {
          kind: 'not_owner',
        });
        const after = await t.store.getAttempt(ids.attempt);
        assert.equal(after?.dispatch?.kind, 'claimed');
        assert.equal(after.release, null);
        assert.equal(after.generation, 1);
        // An input changed after its write: the request keeps the plan it was given.
        const other = m4aIds(2);
        const plan = m4aPlan(2);
        await t.createRun(other.run, m4aRunBinding(2));
        await t.store.recordRequest({
          request: { idempotencyKey: other.key },
          plan,
          approvalId: other.approval,
          requestedBy: OPERATOR,
          now: T0,
        });
        (plan.binding as unknown as Record<string, unknown>)['envelopeHash'] = hash(9);
        assert.equal(
          (await t.store.getRequest(other.run))?.plan.binding.envelopeHash,
          other.envelopeHash,
        );
      });
    });

    it('releases the guard of a failure after a claim only with the receiver’s confirmation of no effect', async () => {
      await withStore(make, {}, async (t) => {
        const { ids } = await approved(t, 1);
        await t.store.reserve({ runId: ids.run, actor: OWNER, now: T0 + 3 * MIN });
        await claim(t, 1, T0 + 3 * MIN + 1);
        const fail = (over: Partial<NewM4aOutcome>) =>
          t.store.recordOutcome(outcomeOf(ids.attempt, over));
        // Without a confirmation the claim may have sent: no failure releases the guard (the attempt is lost instead).
        for (const failure of ['definite_rejection', 'terminal_accounted'] as const) {
          await assert.rejects(fail({ failure }), InvalidDataError, failure);
        }
        // A confirmation of another attempt, envelope or action, of an effect, out of the receiver order, or with more.
        for (const bad of [
          { attemptId: m4aTestId(0xbad) },
          { envelopeHash: hash(9) },
          { action: M4A_ACTION_FOR_DIRECTION.rollback },
          { effect: 'unknown' },
          { receiverSeq: 0 },
          { receiverSeq: 1.5 },
          { reportedAt: -1 },
          { note: 'extra' },
        ]) {
          await assert.rejects(
            fail({ failure: 'definite_rejection', confirmation: confirmationOf(1, bad) }),
            InvalidDataError,
            JSON.stringify(bad),
          );
        }
        // An accounted end needs, besides, a current observation that shows no effect, and a confirmation after the
        // admission.
        await assert.rejects(
          fail({ failure: 'terminal_accounted', confirmation: confirmationOf(1) }),
          InvalidDataError,
        );
        const present = await t.store.recordObservation(seen(1, 1, T0 + 4 * MIN));
        await assert.rejects(
          fail({
            failure: 'terminal_accounted',
            confirmation: confirmationOf(1),
            verifiedByObservationId: present.record.observationId,
          }),
          InvalidDataError,
        );
        const absent = await t.store.recordObservation(
          seen(1, 2, T0 + 4 * MIN + 1, { slot: 'absent', ownerAttemptId: null }),
        );
        const admission = { admittedAt: T0 + 3 * MIN + 2, receiverSeq: 20 };
        await assert.rejects(
          fail({
            failure: 'terminal_accounted',
            confirmation: confirmationOf(1),
            verifiedByObservationId: absent.record.observationId,
            admission,
          }),
          InvalidDataError,
          'a confirmation that does not follow the admission',
        );
        assert.equal((await t.store.getAttempt(ids.attempt))?.outcome, null);
        assert.equal((await t.store.slotHead(3, 'lab-marker'))?.released, false);
        const input = {
          failure: 'terminal_accounted',
          confirmation: confirmationOf(1, { receiverSeq: 21 }),
          verifiedByObservationId: absent.record.observationId,
          admission,
        } as const;
        const done = await fail(input);
        assert.equal(done.record.outcome?.guard, 'released');
        assert.deepEqual(done.record.outcome.confirmation, confirmationOf(1, { receiverSeq: 21 }));
        assert.equal((await fail(input)).replayed, true);
        const reopened = (await t.reopen?.()) ?? t.store;
        assert.deepEqual(
          (await reopened.getAttempt(ids.attempt))?.outcome?.confirmation,
          confirmationOf(1, { receiverSeq: 21 }),
        );
        // After an abandonment nothing was sent: there is nothing to confirm.
        const quiet = await approved(t, 2, T0 + 2 * MIN, 'apply', null, 4);
        await t.store.reserve({ runId: quiet.ids.run, actor: OWNER, now: T0 + 3 * MIN });
        await abandon(t, 2, T0 + 4 * MIN);
        await assert.rejects(
          t.store.recordOutcome(
            outcomeOf(quiet.ids.attempt, {
              failure: 'definite_rejection',
              confirmation: confirmationOf(2),
            }),
          ),
          InvalidDataError,
        );
        const rejected = await t.store.recordOutcome(
          outcomeOf(quiet.ids.attempt, { failure: 'definite_rejection' }),
        );
        assert.equal(rejected.record.outcome?.confirmation, null);
      });
    });

    it('takes evidence that accounts for exactly its seven items, each true, and nothing else', async () => {
      await withStore(make, {}, async (t) => {
        const { ids } = await lost(t, 1);
        const proof = await t.store.recordObservation(absentProof(1, 1, T0 + 10 * MIN));
        const record = (serial: number, accounted: unknown) =>
          t.store.recordEvidence({
            evidenceId: m4aTestId(0x1e0 + serial),
            attemptId: ids.attempt,
            observationId: proof.record.observationId,
            accounted: accounted as typeof EVIDENCE,
            now: T0 + 10 * MIN,
          });
        const six = Object.fromEntries(
          Object.entries(EVIDENCE).filter(([item]) => item !== 'slotRevision'),
        );
        const refused: readonly unknown[] = [
          // The names of an earlier draft: none of them is an item.
          {
            senderAccounted: true,
            queuedDeliveryAccounted: true,
            receiverAccounted: true,
            noEffectProven: true,
            noRemainingWriterProven: true,
            slotOwnershipConfirmed: true,
            slotRevisionConfirmed: true,
          },
          six,
          { ...EVIDENCE, extra: true },
          { ...EVIDENCE, receiver: false },
          { ...EVIDENCE, noEffect: 'true' },
          [true, true, true, true, true, true, true],
          null,
        ];
        for (const [serial, accounted] of refused.entries()) {
          await assert.rejects(
            record(serial, accounted),
            InvalidDataError,
            JSON.stringify(accounted),
          );
          assert.equal(await t.store.getEvidence(m4aTestId(0x1e0 + serial)), null);
        }
        const done = await record(9, { ...EVIDENCE });
        assert.deepEqual(done.record.accounted, EVIDENCE);
        assert.deepEqual(await t.store.getEvidence(m4aTestId(0x1e9)), done.record);
      });
    });

    it('verifies only by an observation made after the claim, in the run’s order and strictly by the clock', async () => {
      const succeed = (t: M4aStoreUnderTest, observationId: string, now: number) =>
        t.store.recordOutcome(
          outcomeOf(m4aIds(1).attempt, {
            outcome: 'succeeded',
            verifiedByObservationId: observationId,
            admission: { admittedAt: now - 2, receiverSeq: 5 },
            now,
          }),
        );
      const atClaim = T0 + 4 * MIN;
      // Recorded before the claim (an earlier event of the run), though its clock says it was made after it.
      await withStore(make, {}, async (t) => {
        const { ids } = await approved(t, 1);
        await t.store.reserve({ runId: ids.run, actor: OWNER, now: T0 + 3 * MIN });
        const early = await t.store.recordObservation({
          ...seen(1, 1, atClaim + 1),
          now: atClaim + 5,
        });
        await claim(t, 1, atClaim);
        await assert.rejects(
          succeed(t, early.record.observationId, atClaim + 10),
          InvalidDataError,
        );
        assert.equal((await t.store.getAttempt(ids.attempt))?.outcome, null);
      });
      // Recorded after the claim, but made in the same millisecond: it may have been made before the claim.
      await withStore(make, {}, async (t) => {
        const { ids } = await approved(t, 1);
        await t.store.reserve({ runId: ids.run, actor: OWNER, now: T0 + 3 * MIN });
        await claim(t, 1, atClaim);
        const same = await t.store.recordObservation(seen(1, 1, atClaim));
        await assert.rejects(succeed(t, same.record.observationId, atClaim + 10), InvalidDataError);
        const later = await t.store.recordObservation(seen(1, 2, atClaim + 1));
        const done = await succeed(t, later.record.observationId, atClaim + 10);
        assert.equal(done.record.outcome?.outcome, 'succeeded');
      });
    });

    it('refuses a resolution that a newer observation refutes, or whose observation was made before the claim', async () => {
      const at = T0 + 10 * MIN;
      // A later observation of the same attempt that sees the marker.
      await withStore(make, {}, async (t) => {
        const { ids } = await lost(t, 1);
        const proof = await t.store.recordObservation(absentProof(1, 1, at));
        const evidence = await evidenceOn(t, 1, proof.record.observationId, at);
        await t.store.recordObservation(seen(1, 2, at + 1, { purpose: 'reconcile' }));
        await assert.rejects(
          resolveWith(t, 1, evidence.record.evidenceId, at + 2),
          refusedWith('m4a_resolution_refused', 'evidence_stale'),
        );
        assert.equal((await t.store.getAttempt(ids.attempt))?.release, null);
      });
      // A later observation of the same target and installation, made for another run.
      await withStore(make, {}, async (t) => {
        const { ids } = await lost(t, 1);
        const proof = await t.store.recordObservation(absentProof(1, 1, at));
        const evidence = await evidenceOn(t, 1, proof.record.observationId, at);
        await requested(t, 2);
        await t.store.recordObservation(
          seen(2, 1, at + 1, {
            attemptId: null,
            purpose: 'inspect',
            slot: 'present_foreign',
            ownerAttemptId: null,
          }),
        );
        await assert.rejects(
          resolveWith(t, 1, evidence.record.evidenceId, at + 2),
          refusedWith('m4a_resolution_refused', 'evidence_stale'),
        );
        assert.equal((await t.store.getAttempt(ids.attempt))?.release, null);
      });
      // Made before the claim of the send (at T0 + 3 min + 1), recorded after it.
      await withStore(make, {}, async (t) => {
        const { ids } = await lost(t, 1);
        const proof = await t.store.recordObservation({
          ...absentProof(1, 1, T0 + 3 * MIN),
          now: T0 + 4 * MIN,
        });
        const evidence = await evidenceOn(t, 1, proof.record.observationId, T0 + 4 * MIN);
        await assert.rejects(
          resolveWith(t, 1, evidence.record.evidenceId, T0 + 4 * MIN),
          refusedWith('m4a_resolution_refused', 'evidence_stale'),
        );
        assert.equal((await t.store.getAttempt(ids.attempt))?.release, null);
      });
    });

    it('takes only lower-case canonical idempotency keys, so one key cannot be spelled two ways', async () => {
      await withStore(make, {}, async (t) => {
        const { ids, write } = await requested(t, 1);
        const other = m4aIds(2);
        await t.createRun(other.run, m4aRunBinding(2));
        for (const key of [ids.key.toUpperCase(), other.key.toUpperCase()]) {
          await assert.rejects(
            t.store.recordRequest({
              request: { idempotencyKey: key },
              plan: m4aPlan(2),
              approvalId: other.approval,
              requestedBy: OPERATOR,
              now: T0,
            }),
            InvalidDataError,
            key,
          );
        }
        assert.equal(await t.store.getRequest(other.run), null);
        await assert.rejects(
          t.store.recordDecision({
            runId: ids.run,
            request: {
              decision: 'reject',
              idempotencyKey: ids.decisionKey.toUpperCase(),
              planHash: ids.planHash,
            },
            actor: OWNER,
            stepUp: false,
            now: T0 + MIN,
          }),
          InvalidDataError,
        );
        assert.equal(await t.store.getDecision(ids.run), null);
        assert.deepEqual(await t.store.findRequest(ids.key), write.record);
      });
    });

    it('records a request only for a run planned for its workflow and its plan', async () => {
      await withStore(make, {}, async (t) => {
        const audits = await t.auditCount();
        const ask = (n: number) =>
          t.store.recordRequest({
            request: { idempotencyKey: m4aIds(n).key },
            plan: m4aPlan(n),
            approvalId: m4aIds(n).approval,
            requestedBy: OPERATOR,
            now: T0,
          });
        await t.createRun(m4aIds(1).run, m4aRunBinding(1, 'rollback'));
        await assert.rejects(ask(1), InvalidDataError);
        await t.createRun(m4aIds(2).run, {
          workflowKey: M4A_WORKFLOW_KEYS.apply,
          planHash: hash(9),
        });
        await assert.rejects(ask(2), InvalidDataError);
        assert.equal(await t.store.getRequest(m4aIds(1).run), null);
        assert.equal(await t.store.getRequest(m4aIds(2).run), null);
        assert.equal(await t.auditCount(), audits);
      });
    });

    it('lets a new rollback follow one that was rejected or ended lost without effect, and none follow a removal', async () => {
      await withStore(make, {}, async (t) => {
        const source = await succeeded(t, 1);
        // A rejected rollback leaves the marker: its request stays in the history, and a new run may ask again.
        const { ids: rejected } = await requested(t, 2, 'rollback', source.attempt);
        await t.store.recordDecision({
          runId: rejected.run,
          request: {
            decision: 'reject',
            idempotencyKey: rejected.decisionKey,
            planHash: rejected.planHash,
          },
          actor: OWNER,
          stepUp: false,
          now: T0 + 6 * MIN,
        });
        const second = await approved(t, 3, T0 + 6 * MIN, 'rollback', source.attempt);
        assert.equal((await t.store.getRequest(rejected.run))?.rollbackOfAttemptId, source.attempt);
        // It ends lost; while that is unresolved, no other rollback is let in.
        await t.store.reserve({ runId: second.ids.run, actor: OWNER, now: T0 + 7 * MIN });
        await claim(t, 3, T0 + 7 * MIN + 1, 'rollback');
        await t.store.recordOutcome(
          outcomeOf(second.ids.attempt, {
            outcome: 'lost',
            uncertainty: 'admission',
            now: T0 + 8 * MIN,
          }),
        );
        await assert.rejects(
          requested(t, 4, 'rollback', source.attempt),
          refusedWith('m4a_rollback_unavailable', 'source_unresolved'),
        );
        // Resolved: the remove left the marker of its create, as proven, so a new rollback may ask.
        const kept = await t.store.recordObservation(
          seen(3, 1, T0 + 9 * MIN, { purpose: 'reconcile', ownerAttemptId: source.attempt }),
        );
        const evidence = await evidenceOn(t, 3, kept.record.observationId, T0 + 9 * MIN);
        await resolveWith(t, 3, evidence.record.evidenceId, T0 + 10 * MIN);
        const third = await approved(t, 5, T0 + 11 * MIN, 'rollback', source.attempt);
        // It removes the marker: that is final, and no rollback follows it.
        await t.store.reserve({ runId: third.ids.run, actor: OWNER, now: T0 + 12 * MIN });
        await claim(t, 5, T0 + 12 * MIN + 1, 'rollback');
        const gone = await t.store.recordObservation(
          seen(5, 1, T0 + 13 * MIN, {
            purpose: 'verify_rollback',
            slot: 'absent',
            ownerAttemptId: null,
          }),
        );
        const removed = await t.store.recordOutcome(
          outcomeOf(third.ids.attempt, {
            outcome: 'rolled_back',
            verifiedByObservationId: gone.record.observationId,
            admission: { admittedAt: T0 + 12 * MIN + 2, receiverSeq: 30 },
            now: T0 + 14 * MIN,
          }),
        );
        assert.equal(removed.record.outcome?.outcome, 'rolled_back');
        await assert.rejects(
          requested(t, 6, 'rollback', source.attempt),
          refusedWith('m4a_rollback_unavailable', 'already_rolled_back'),
        );
      });
    });
  });
}
