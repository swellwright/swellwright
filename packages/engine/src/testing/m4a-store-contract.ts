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
  M4aAttemptViewSchema,
  type M4aDirection,
  type M4aPlan,
} from '@swellwright/contracts';

import type { M4aStoreHooks } from '../m4a/memory-store.js';
import {
  M4aCommitUnknownError,
  M4aRefusedError,
  type M4aActorRef,
  type M4aAttemptRecord,
  type M4aClock,
  type M4aDispatchClaim,
  type M4aDispatchClaimRequest,
  type M4aFailureConfirmation,
  type M4aStore,
  type M4aTerminalAnswer,
  type M4aTerminalEffect,
  type NewM4aObservation,
  type NewM4aOutcome,
  type NewM4aSendResult,
} from '../m4a/records.js';
import type { JsonValue } from '../plan.js';
import { InvalidDataError, NotFoundError, StateConflictError } from '../store.js';
import { FakeClock } from './fixtures.js';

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
  /** The store's trusted clock: the store must read it, and nothing else, for every time it decides on or keeps. */
  readonly clock: M4aClock;
}

export type MakeM4aStore = (options: M4aStoreTestOptions) => Promise<M4aStoreUnderTest>;

/**
 * An input of a write with, for the convenience of a test, the time the store's clock shows when the write is called
 * (`now`). The store never sees `now`: the wrapper sets the clock to it and passes the rest.
 */
export type M4aTimed<I> = I & { readonly now?: number };

type M4aWriteName =
  | 'recordRequest'
  | 'recordDecision'
  | 'requestRevocation'
  | 'recordRevocationEffect'
  | 'reserve'
  | 'claimDispatch'
  | 'abandonDispatch'
  | 'recordObservation'
  | 'recordEvidence'
  | 'recordOutcome'
  | 'recordSendResult'
  | 'resolveNoEffect';

/** The answer of a claim as a test compares it: its kind alone (the send token is kept by the timed store). */
export interface M4aClaimSeen {
  readonly kind: M4aDispatchClaim['kind'];
}

/** A store whose writes take `M4aTimed` inputs (see `m4aTimedStore`). */
export type M4aTimedStore = Omit<M4aStore, M4aWriteName> & {
  readonly [K in Exclude<M4aWriteName, 'claimDispatch'>]: (
    input: M4aTimed<Parameters<M4aStore[K]>[0]>,
  ) => ReturnType<M4aStore[K]>;
} & {
  /** The claim, answered by its kind; the token of a `claimed` answer is kept (`sendTokenOf`). */
  readonly claimDispatch: (input: M4aTimed<M4aDispatchClaimRequest>) => Promise<M4aClaimSeen>;
  /** The send token the winning claim of the attempt was given, or undefined when no call of this store won it. */
  readonly sendTokenOf: (attemptId: string) => string | undefined;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The kind of a claim's answer, after checking that a `claimed` one carries a token of the canonical form. */
export function m4aClaimSeen(answer: M4aDispatchClaim): M4aClaimSeen {
  if (answer.kind === 'claimed') {
    assert.match(answer.sendToken, UUID);
  } else {
    assert.equal('sendToken' in answer, false);
  }
  return { kind: answer.kind };
}

/**
 * The store with writes that set the test clock first: to `now` when the input has it, otherwise, for a claim or an
 * abandonment, to the executor's `at` (in these tests the executor calls at the instant the store's clock shows). A
 * test that moves the clock while a write waits uses the store itself (`raw`) and the clock directly.
 */
export function m4aTimedStore(store: M4aStore, clock: FakeClock): M4aTimedStore {
  const tokens = new Map<string, string>();
  const strip = <I extends object>(input: M4aTimed<I>, fallback?: number): I => {
    if (input.now !== undefined) {
      clock.time = input.now;
    } else if (fallback !== undefined && Number.isSafeInteger(fallback)) {
      clock.time = fallback;
    }
    return untimed(input);
  };
  return {
    recordRequest: (input) => store.recordRequest(strip(input)),
    recordDecision: (input) => store.recordDecision(strip(input)),
    requestRevocation: (input) => store.requestRevocation(strip(input)),
    recordRevocationEffect: (input) => store.recordRevocationEffect(strip(input)),
    reserve: (input) => store.reserve(strip(input)),
    claimDispatch: async (input) => {
      const answer = await store.claimDispatch(strip(input, Date.parse(input.at)));
      if (answer.kind === 'claimed') {
        tokens.set(input.attemptId, answer.sendToken);
      }
      return m4aClaimSeen(answer);
    },
    sendTokenOf: (attemptId) => tokens.get(attemptId),
    recordSendResult: (input) => store.recordSendResult(strip(input)),
    abandonDispatch: (input) => store.abandonDispatch(strip(input, Date.parse(input.at))),
    recordObservation: (input) => store.recordObservation(strip(input)),
    recordEvidence: (input) => store.recordEvidence(strip(input)),
    recordOutcome: (input) => store.recordOutcome(strip(input)),
    resolveNoEffect: (input) => store.resolveNoEffect(strip(input)),
    getRequest: (runId) => store.getRequest(runId),
    findRequest: (key) => store.findRequest(key),
    getDecision: (runId) => store.getDecision(runId),
    getRevocation: (approvalId) => store.getRevocation(approvalId),
    getAttempt: (attemptId) => store.getAttempt(attemptId),
    listObservations: (runId) => store.listObservations(runId),
    getObservation: (observationId) => store.getObservation(observationId),
    getEvidence: (evidenceId) => store.getEvidence(evidenceId),
    slotHead: (targetEpoch, slot) => store.slotHead(targetEpoch, slot),
  };
}

/** What a test of the suite works with: the store with timed writes, the store itself, and its clock. */
export interface M4aSuiteStore extends Omit<M4aStoreUnderTest, 'store' | 'reopen'> {
  readonly store: M4aTimedStore;
  readonly raw: M4aStore;
  readonly clock: FakeClock;
  readonly reopen?: () => Promise<M4aTimedStore>;
}

/** The input without the test's `now`, for a call of the store itself. */
function untimed<I extends object>(input: M4aTimed<I>): I {
  const rest: Record<string, unknown> = { ...input };
  Reflect.deleteProperty(rest, 'now');
  return rest as I;
}

/**
 * Holds the next write of an operation before its commit, with its locks held, until it is released: whatever needs one
 * of those locks waits meanwhile (in memory, every write waits its turn).
 */
function writeGate(): {
  readonly hooks: M4aStoreHooks;
  readonly hold: (operation: string) => {
    readonly reached: Promise<void>;
    readonly release: () => void;
  };
} {
  let armed: string | null = null;
  let reach: () => void = () => undefined;
  let released: Promise<void> = Promise.resolve();
  return {
    hooks: {
      beforeCommit: async (operation) => {
        if (operation === armed) {
          armed = null;
          reach();
          await released;
        }
      },
    },
    hold: (operation) => {
      armed = operation;
      let release: () => void = () => undefined;
      released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const reached = new Promise<void>((resolve) => {
        reach = resolve;
      });
      return {
        reached,
        release: () => {
          release();
        },
      };
    },
  };
}

const tick = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

/** Makes a store for a test with a clock of its own, at the first time of the synthetic plans. */
export async function m4aSuiteStore(
  make: MakeM4aStore,
  options: Omit<M4aStoreTestOptions, 'clock'> = {},
): Promise<M4aSuiteStore> {
  const clock = new FakeClock(T0);
  const t = await make({ ...options, clock: clock.now });
  const { reopen, store, ...rest } = t;
  return {
    ...rest,
    store: m4aTimedStore(store, clock),
    raw: store,
    clock,
    ...(reopen === undefined ? {} : { reopen: async () => m4aTimedStore(await reopen(), clock) }),
  };
}

const T0 = Date.parse('2026-12-26T10:00:00.000Z');
const MIN = 60_000;
const NOT_AFTER = T0 + 60 * MIN;
const EVIDENCE_EXPIRES = T0 + 45 * MIN;

const OWNER: M4aActorRef = { id: '0193f5a0-7b3c-7000-8000-0000000000a1', name: 'owner' };
const OPERATOR: M4aActorRef = { id: '0193f5a0-7b3c-7000-8000-0000000000a2', name: 'operator' };

export const m4aTestId = (n: number): string =>
  `0193f5a0-7b3c-7000-8000-${n.toString(16).padStart(12, '0')}`;
const hash = (n: number): string => (n % 16).toString(16).repeat(64);

/**
 * The run numbers the shared contracts (and the tests of the files that register them) take: those below this. Their
 * PostgreSQL files run at the same time as other files on one database, and a claim tries the advisory lock of
 * `hashtext(runId)`, which no schema separates: another PostgreSQL file numbers its runs from here up.
 */
export const M4A_SHARED_RUNS = 0x1000;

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
  options: Omit<M4aStoreTestOptions, 'clock'>,
  body: (t: M4aSuiteStore) => Promise<void>,
): Promise<void> {
  const t = await m4aSuiteStore(make, options);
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
  t: M4aSuiteStore,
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
  t: M4aSuiteStore,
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
  extra: Partial<M4aTimed<NewM4aObservation>> = {},
): M4aTimed<NewM4aObservation> {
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
async function succeeded(t: M4aSuiteStore, n: number) {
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
    terminal: m4aTerminalOf(n, 'created', T0 + 3 * MIN + 2, 10 + n),
    now: T0 + 5 * MIN,
  });
  return ids;
}

/** An approved apply, reserved, dispatched and lost. */
async function lost(t: M4aSuiteStore, n: number, targetEpoch = 3) {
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
    terminal: null,
    now: T0 + 4 * MIN,
  });
  return { ids, attempt: write.record };
}

const instant = (ms: number): string => new Date(ms).toISOString();

/**
 * The `terminal` answer of the receiver port for the n-th run's attempt, as it comes (steps' `M4aDispatchResult`): its
 * attempt and envelope, the effect of the direction given, and the receiver's admission at `admittedAt` and `receiverSeq`.
 */
export function m4aTerminalOf(
  n: number,
  effect: M4aTerminalEffect,
  admittedAt: number,
  receiverSeq: number,
  extra: Partial<Record<keyof M4aTerminalAnswer, unknown>> = {},
): M4aTerminalAnswer {
  const ids = m4aIds(n);
  return {
    kind: 'terminal',
    attemptId: ids.attempt,
    envelopeHash: ids.envelopeHash,
    effect,
    admission: { admittedAt: instant(admittedAt), receiverSeq },
    replayed: false,
    ...extra,
  } as M4aTerminalAnswer;
}
const terminalOf = m4aTerminalOf;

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
  t: M4aSuiteStore,
  n: number,
  at: number,
  direction: M4aDirection = 'apply',
): Promise<void> {
  await t.setRun(m4aIds(n).run, m4aHeld(direction));
  assert.deepEqual(await t.store.claimDispatch(claimOf(n, at)), { kind: 'claimed' });
}

async function abandon(
  t: M4aSuiteStore,
  n: number,
  at: number,
  direction: M4aDirection = 'apply',
): Promise<void> {
  await t.setRun(m4aIds(n).run, m4aHeld(direction));
  assert.deepEqual(await t.store.abandonDispatch(claimOf(n, at)), { kind: 'abandoned' });
}

/** The attempt as the contract's view shows it (`M4aAttemptViewSchema`), built from a record of the store. */
export function m4aAttemptView(attempt: M4aAttemptRecord): Record<string, unknown> {
  const iso = (ms: number): string => new Date(ms).toISOString();
  const outcome = attempt.outcome;
  return {
    id: attempt.attemptId,
    direction: attempt.direction,
    action: M4A_ACTION_FOR_DIRECTION[attempt.direction],
    approvalId: attempt.approvalId,
    rollbackOfAttemptId: attempt.rollbackOfAttemptId,
    phase:
      outcome !== null
        ? 'resolved'
        : attempt.dispatch?.kind === 'claimed'
          ? 'dispatched'
          : 'reserved',
    outcome: outcome?.outcome ?? null,
    failure: outcome?.failure ?? null,
    uncertainty: outcome?.uncertainty ?? null,
    unverified: outcome?.unverified ?? [],
    verifiedByObservationId: outcome?.verifiedByObservationId ?? null,
    guard: {
      state: attempt.release === null ? 'held' : 'released',
      since: iso(attempt.reservedAt),
      releasedAt: attempt.release === null ? null : iso(attempt.release.releasedAt),
    },
    reservedAt: iso(attempt.reservedAt),
    dispatchedAt: attempt.dispatch?.kind === 'claimed' ? iso(attempt.dispatch.at) : null,
    admission:
      outcome?.terminal == null
        ? null
        : {
            admittedAt: iso(outcome.terminal.admission.admittedAt),
            receiverSeq: outcome.terminal.admission.receiverSeq,
          },
    resolvedAt: outcome === null ? null : iso(outcome.resolvedAt),
  };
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
        // A refusal of the contract that names what is missing (400 over HTTP), not a malformed write (500); none written.
        for (const confirm of [undefined, false]) {
          await assert.rejects(decide(confirm), (error: unknown) => {
            assert.ok(error instanceof M4aRefusedError, String(error));
            assert.equal(error.code, 'm4a_self_approval_unconfirmed');
            return true;
          });
        }
        assert.equal(await t.store.getDecision(ids.run), null);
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
          terminal: null,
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
              terminal: null,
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
            terminal: null,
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
        // Strictly after the foreign look: a look of the same millisecond would leave both unordered, so neither proves.
        const fresh = await t.store.recordObservation(seen(1, 3, T0 + 9 * MIN + 1));
        const succeed = (observation: string, admission: boolean) =>
          t.store.recordOutcome({
            attemptId: ids.attempt,
            outcome: 'succeeded',
            failure: null,
            uncertainty: null,
            unverified: [],
            verifiedByObservationId: observation,
            confirmation: null,
            terminal: admission ? terminalOf(1, 'created', T0, 5) : null,
            now: T0 + 10 * MIN,
          });
        await assert.rejects(succeed(fresh.record.observationId, false), InvalidDataError);
        // Older than 300 seconds when it is used.
        await assert.rejects(succeed(old.record.observationId, true), InvalidDataError);
        await assert.rejects(succeed(foreign.record.observationId, true), InvalidDataError);
        // The terminal answer counts only for this attempt, its envelope and the effect of its direction, read exactly as
        // the port gives it: another attempt's, envelope's or effect's answer, or one of another form, proves nothing.
        for (const bad of [
          { attemptId: m4aIds(2).attempt },
          { envelopeHash: hash(9) },
          { effect: 'removed' },
          { kind: 'refused' },
          { replayed: 'no' },
          { note: 'extra' },
          { attemptId: ids.attempt.toUpperCase() },
          { admission: { admittedAt: T0, receiverSeq: 5 } },
          { admission: { admittedAt: '2026-12-26T10:00:00+00:00', receiverSeq: 5 } },
          { admission: { admittedAt: '2026-12-26T10:00:00.123456Z', receiverSeq: 5 } },
          { admission: { admittedAt: instant(T0), receiverSeq: 0 } },
          { admission: { admittedAt: instant(T0), receiverSeq: 5, note: 'extra' } },
        ]) {
          await assert.rejects(
            t.store.recordOutcome({
              attemptId: ids.attempt,
              outcome: 'succeeded',
              failure: null,
              uncertainty: null,
              unverified: [],
              verifiedByObservationId: fresh.record.observationId,
              confirmation: null,
              terminal: terminalOf(1, 'created', T0, 5, bad),
              now: T0 + 10 * MIN,
            }),
            InvalidDataError,
            JSON.stringify(bad),
          );
        }
        assert.equal((await t.store.getAttempt(ids.attempt))?.outcome, null);
        const done = await succeed(fresh.record.observationId, true);
        assert.equal(done.record.outcome?.outcome, 'succeeded');
        assert.equal(done.record.outcome.guard, 'released');
        assert.deepEqual(done.record.outcome.terminal, {
          ...terminalOf(1, 'created', T0, 5),
          admission: { admittedAt: T0, receiverSeq: 5 },
        });
        assert.equal((await succeed(fresh.record.observationId, true)).replayed, true);
        // A repeat with another terminal answer is not the same outcome; the one recorded stays.
        await assert.rejects(
          t.store.recordOutcome({
            attemptId: ids.attempt,
            outcome: 'succeeded',
            failure: null,
            uncertainty: null,
            unverified: [],
            verifiedByObservationId: fresh.record.observationId,
            confirmation: null,
            terminal: terminalOf(1, 'created', T0, 6),
            now: T0 + 10 * MIN,
          }),
          StateConflictError,
        );
        const reread = (await t.reopen?.()) ?? t.store;
        assert.deepEqual(
          (await reread.getAttempt(ids.attempt))?.outcome?.terminal,
          done.record.outcome.terminal,
        );
      });
    });

    it('verifies by no look that was recorded late: a newer look of the slot recorded first refutes it', async () => {
      for (const [label, newerAt] of [
        ['a newer look', T0 + 9 * MIN + 5],
        // Two looks in the same millisecond cannot be ordered: neither is the latest.
        ['a look of the same millisecond', T0 + 9 * MIN],
      ] as const) {
        await withStore(make, {}, async (t) => {
          const { ids } = await approved(t, 1);
          await t.store.reserve({ runId: ids.run, actor: OWNER, now: T0 + 3 * MIN });
          await claim(t, 1, T0 + 3 * MIN);
          // The later look is recorded first; the earlier one arrives after it, last in receipt order.
          const newer = await t.store.recordObservation(
            seen(1, 2, newerAt, { unrelatedEntries: 'changed' }),
          );
          const older = await t.store.recordObservation({
            ...seen(1, 1, T0 + 9 * MIN),
            now: T0 + 9 * MIN + 6,
          });
          assert.ok(older.record.slotSeq > newer.record.slotSeq, label);
          const succeed = (observationId: string) =>
            t.store.recordOutcome({
              attemptId: ids.attempt,
              outcome: 'succeeded',
              failure: null,
              uncertainty: null,
              unverified: [],
              verifiedByObservationId: observationId,
              confirmation: null,
              terminal: terminalOf(1, 'created', T0, 5),
              now: T0 + 10 * MIN,
            });
          await assert.rejects(succeed(older.record.observationId), InvalidDataError, label);
          assert.equal((await t.store.getAttempt(ids.attempt))?.outcome, null, label);
          // Nor the newer one: a look recorded after it is not ordered before it by receipt alone.
          await assert.rejects(succeed(newer.record.observationId), InvalidDataError, label);
          // The control: a new look, made and recorded after both, verifies.
          const fresh = await t.store.recordObservation(seen(1, 3, T0 + 9 * MIN + 10));
          const done = await succeed(fresh.record.observationId);
          assert.equal(done.record.outcome?.outcome, 'succeeded', label);
        });
      }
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
        // The receiver's terminal answer to this remove: its record of the admission.
        const admitted = terminalOf(2, 'removed', T0 + 7 * MIN + 2, 40);
        const partial = (now: number, terminal: M4aTerminalAnswer | null = admitted) =>
          t.store.recordOutcome({
            attemptId: rollback.ids.attempt,
            outcome: 'rollback_partial',
            failure: null,
            uncertainty: null,
            unverified: ['guard_retained', 'unrelated_entries_unchanged'],
            verifiedByObservationId: null,
            confirmation: null,
            terminal,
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
        // A partial end is a terminal execution of this very remove: without the receiver's terminal answer (its
        // admission) a fresh observation alone does not make one.
        await assert.rejects(partial(T0 + 9 * MIN, null), InvalidDataError);
        // Nor does the terminal answer of the create it undoes, or one that names the create's effect.
        await assert.rejects(
          partial(T0 + 9 * MIN, terminalOf(1, 'created', T0 + 3 * MIN + 2, 11)),
          InvalidDataError,
        );
        await assert.rejects(
          partial(T0 + 9 * MIN, terminalOf(2, 'created', T0 + 7 * MIN + 2, 40)),
          InvalidDataError,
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
        // A look a millisecond before the proof (looks of one millisecond cannot be ordered, so each refutes the other).
        const absentOnly = await t.store.recordObservation(
          seen(1, 1, at - 1, {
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

    it('refuses to revoke the approval of a run still awaiting it as a wrong state, and an unknown approval as none', async () => {
      await withStore(make, {}, async (t) => {
        const { ids } = await requested(t, 2);
        const revoke = (approvalId: string, key: number) =>
          t.store.requestRevocation({
            runId: ids.run,
            request: { decision: 'revoke', idempotencyKey: m4aTestId(key), approvalId },
            actor: OWNER,
            now: T0 + MIN,
          });
        // Its own approval, not granted yet: 409 over HTTP, never "no such approval".
        await assert.rejects(revoke(ids.approval, 0x3b1), StateConflictError);
        // An approval that is not the run's at all is still none.
        await assert.rejects(revoke(m4aTestId(0x3b9), 0x3b2), NotFoundError);
        assert.equal(await t.store.getRevocation(ids.approval), null);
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
            terminal: terminalOf(1, 'created', T0, 8),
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
              terminal: null,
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
    const reserved = async (t: M4aSuiteStore, n: number, now = T0 + 3 * MIN, targetEpoch = 3) => {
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
            terminal: null,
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
          claimDigest: null,
        });
        assert.equal(attempt.sendResult, null);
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
          terminal: null,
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
      const call = (t: M4aSuiteStore, at: number) =>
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

    it('tells the owner of a reserved attempt that its approval ended, and leaves a claimed attempt untouched', async () => {
      await withStore(make, {}, async (t) => {
        // A revocation in effect ends the approval as its deadline does: the owner is told, and closes the attempt.
        const a = await approved(t, 1);
        await t.store.reserve({ runId: a.ids.run, actor: OWNER, now: T0 + 3 * MIN });
        await t.setRun(a.ids.run, m4aHeld());
        await t.store.requestRevocation({
          runId: a.ids.run,
          request: {
            decision: 'revoke',
            idempotencyKey: m4aTestId(0x3b1),
            approvalId: a.ids.approval,
          },
          actor: OWNER,
          now: T0 + 3 * MIN,
        });
        await t.store.recordRevocationEffect({
          approvalId: a.ids.approval,
          receiverSeq: 7,
          effectiveAt: T0,
          now: T0 + 3 * MIN,
        });
        assert.deepEqual(await t.store.claimDispatch(claimOf(1, T0 + 4 * MIN)), {
          kind: 'approval_unusable',
        });
        assert.equal((await t.store.getAttempt(a.ids.attempt))?.dispatch, null);
        assert.deepEqual(await t.store.abandonDispatch(claimOf(1, T0 + 4 * MIN)), {
          kind: 'abandoned',
        });
        // A competitor that claimed in time: past the deadline its attempt is not this caller's to close.
        const b = await approved(t, 2, T0 + 2 * MIN, 'apply', null, 4);
        const until = b.decision.validUntil ?? 0;
        await t.store.reserve({ runId: b.ids.run, actor: OWNER, now: T0 + 3 * MIN });
        await claim(t, 2, T0 + 3 * MIN + 1);
        assert.deepEqual(await t.store.claimDispatch(claimOf(2, until + 1)), { kind: 'not_owner' });
        assert.deepEqual(await t.store.abandonDispatch(claimOf(2, until + 1)), {
          kind: 'not_owner',
        });
        assert.equal((await t.store.getAttempt(b.ids.attempt))?.dispatch?.kind, 'claimed');
      });
    });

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
  describe(`the send result of the M4a store (${label})`, { skip }, () => {
    /** The n-th run approved, reserved and held with fence 0; the send claimed at `T0 + 4 min` by this store. */
    const claimedSend = async (t: M4aSuiteStore, n: number) => {
      const { ids } = await approved(t, n);
      await t.store.reserve({ runId: ids.run, actor: OWNER, now: T0 + 3 * MIN });
      await t.setRun(ids.run, m4aHeld('apply'));
      assert.deepEqual(await t.store.claimDispatch(claimOf(n, T0 + 4 * MIN)), { kind: 'claimed' });
      const token = t.store.sendTokenOf(ids.attempt);
      assert.ok(token !== undefined);
      return { ids, token };
    };
    const resultOf = (n: number, sendToken: string, extra: Partial<NewM4aSendResult> = {}) => ({
      runId: m4aIds(n).run,
      attemptId: m4aIds(n).attempt,
      fence: 0,
      sendToken,
      answer: m4aTerminalOf(n, 'created', T0 + 4 * MIN + 1, 11) as unknown as JsonValue,
      ...extra,
    });

    it('keeps the winner’s result once, at its clock, and replays only the same content', async () => {
      await withStore(make, {}, async (t) => {
        const { ids, token } = await claimedSend(t, 1);
        assert.deepEqual(
          await t.store.recordSendResult({ ...resultOf(1, token), now: T0 + 5 * MIN }),
          {
            kind: 'recorded',
            replayed: false,
          },
        );
        const attempt = await t.store.getAttempt(ids.attempt);
        assert.deepEqual(attempt?.sendResult, {
          fence: 0,
          answer: m4aTerminalOf(1, 'created', T0 + 4 * MIN + 1, 11),
          recordedAt: T0 + 5 * MIN,
        });
        // The digest of the token is kept, never the token: a reader of the attempt cannot give it back.
        assert.notEqual(attempt.dispatch?.claimDigest, token);
        assert.ok(!JSON.stringify(attempt).includes(token));
        assert.deepEqual(
          await t.store.recordSendResult({ ...resultOf(1, token), now: T0 + 6 * MIN }),
          {
            kind: 'recorded',
            replayed: true,
          },
        );
        // Another answer for the same send is never taken: the first one stands.
        assert.deepEqual(
          await t.store.recordSendResult({
            ...resultOf(1, token, { answer: null }),
            now: T0 + 6 * MIN,
          }),
          { kind: 'not_owner' },
        );
        assert.equal((await t.store.getAttempt(ids.attempt))?.sendResult?.recordedAt, T0 + 5 * MIN);
      });
    });

    it('takes a result only with the token of the winning claim: a loser, a reader and a guess write nothing', async () => {
      await withStore(make, {}, async (t) => {
        const { ids } = await approved(t, 1);
        await t.store.reserve({ runId: ids.run, actor: OWNER, now: T0 + 3 * MIN });
        await t.setRun(ids.run, m4aHeld('apply'));
        const answers = await Promise.all(
          [1, 2, 3].map((i) => t.raw.claimDispatch(claimOf(1, T0 + 4 * MIN + i))),
        );
        const winners = answers.filter((answer) => answer.kind === 'claimed');
        assert.equal(winners.length, 1);
        // What the losers and a reader of the attempt know: the IDs of the plan, the digest, a made-up token.
        const attempt = await t.store.getAttempt(ids.attempt);
        for (const guess of [ids.attempt, ids.run, ids.approval, m4aTestId(0x7777)]) {
          assert.deepEqual(
            await t.store.recordSendResult({ ...resultOf(1, guess), now: T0 + 5 * MIN }),
            {
              kind: 'not_owner',
            },
          );
        }
        await assert.rejects(
          t.store.recordSendResult({
            ...resultOf(1, attempt?.dispatch?.claimDigest ?? ''),
            now: T0 + 5 * MIN,
          }),
          InvalidDataError,
        );
        assert.equal((await t.store.getAttempt(ids.attempt))?.sendResult, null);
        const winner = winners[0];
        assert.ok(winner?.kind === 'claimed');
        assert.deepEqual(
          await t.store.recordSendResult({ ...resultOf(1, winner.sendToken), now: T0 + 5 * MIN }),
          { kind: 'recorded', replayed: false },
        );
      });
    });

    it('gives no token to a claim whose acknowledgement was lost, so that caller never records a result', async () => {
      let lose = false;
      await withStore(
        make,
        {
          hooks: {
            afterCommit: (name) => {
              if (lose && name === 'claimDispatch') {
                throw new Error('the reply was lost');
              }
            },
          },
        },
        async (t) => {
          const { ids } = await approved(t, 1);
          await t.store.reserve({ runId: ids.run, actor: OWNER, now: T0 + 3 * MIN });
          await t.setRun(ids.run, m4aHeld('apply'));
          lose = true;
          await assert.rejects(
            t.store.claimDispatch(claimOf(1, T0 + 4 * MIN)),
            M4aCommitUnknownError,
          );
          lose = false;
          // The claim committed, and nobody holds its token: the caller does not know whether it won, so it cannot say
          // what a send did; whatever it guesses is refused, and the attempt is left to be lost.
          assert.equal((await t.store.getAttempt(ids.attempt))?.dispatch?.kind, 'claimed');
          assert.equal(t.store.sendTokenOf(ids.attempt), undefined);
          for (const guess of [ids.attempt, m4aTestId(0x7778)]) {
            assert.deepEqual(
              await t.store.recordSendResult({ ...resultOf(1, guess), now: T0 + 5 * MIN }),
              { kind: 'not_owner' },
            );
          }
          assert.equal((await t.store.getAttempt(ids.attempt))?.sendResult, null);
        },
      );
    });

    it('takes the winner’s result only under its live hold: not at the end of its lease, nor after a takeover', async () => {
      await withStore(make, {}, async (t) => {
        const { ids, token } = await claimedSend(t, 1);
        // At the exact end of the lease the hold has run out.
        await t.setRun(ids.run, { leaseExpiresAt: T0 + 5 * MIN });
        assert.deepEqual(
          await t.store.recordSendResult({ ...resultOf(1, token), now: T0 + 5 * MIN }),
          {
            kind: 'not_owner',
          },
        );
        // A takeover with a new fence: neither the old fence nor the new one writes the winner's result.
        await t.setRun(ids.run, { ...m4aHeld('apply', 1), workerId: 'worker-b' });
        assert.deepEqual(
          await t.store.recordSendResult({ ...resultOf(1, token), now: T0 + 6 * MIN }),
          {
            kind: 'not_owner',
          },
        );
        assert.deepEqual(
          await t.store.recordSendResult({
            ...resultOf(1, token, { fence: 1 }),
            now: T0 + 6 * MIN,
          }),
          { kind: 'not_owner' },
        );
        assert.equal((await t.store.getAttempt(ids.attempt))?.sendResult, null);
      });
    });

    it('refuses a result that is not JSON, or after an outcome, and writes nothing', async () => {
      await withStore(make, {}, async (t) => {
        const { ids, token } = await claimedSend(t, 1);
        await assert.rejects(
          t.store.recordSendResult({
            ...resultOf(1, token, { answer: { n: Number.NaN } as unknown as JsonValue }),
            now: T0 + 5 * MIN,
          }),
          InvalidDataError,
        );
        // Only an answer of the receiver port, field for field: a field of its own (at the top or inside the admission),
        // another kind, a free text or a refusal of the sender is refused before anything is written.
        const terminal = m4aTerminalOf(1, 'created', T0 + 4 * MIN + 1, 11) as unknown as Record<
          string,
          JsonValue
        >;
        for (const answer of [
          { ...terminal, note: 'receiver printed: /etc/secret' },
          {
            ...terminal,
            admission: {
              ...(terminal['admission'] as Record<string, JsonValue>),
              host: '192.0.2.9',
            },
          },
          { ...terminal, kind: 'admitted' },
          { kind: 'unknown', uncertainty: 'admission', detail: 'timeout' },
          { kind: 'rejected', rejection: 'the receiver said no' },
          'receiver printed: /etc/secret',
          42,
          [],
          {},
        ] as JsonValue[]) {
          await assert.rejects(
            t.store.recordSendResult({ ...resultOf(1, token, { answer }), now: T0 + 5 * MIN }),
            (error: unknown) => {
              assert.ok(error instanceof InvalidDataError, String(error));
              assert.equal(error.message.includes('secret'), false, error.message);
              return true;
            },
            JSON.stringify(answer),
          );
        }
        assert.equal((await t.store.getAttempt(ids.attempt))?.sendResult, null);
        await t.store.recordOutcome({
          attemptId: ids.attempt,
          outcome: 'lost',
          failure: null,
          uncertainty: 'admission',
          unverified: [],
          verifiedByObservationId: null,
          confirmation: null,
          terminal: null,
          now: T0 + 5 * MIN,
        });
        assert.deepEqual(
          await t.store.recordSendResult({ ...resultOf(1, token), now: T0 + 6 * MIN }),
          {
            kind: 'not_owner',
          },
        );
        assert.equal((await t.store.getAttempt(ids.attempt))?.sendResult, null);
      });
    });
  });

  describe(`the proofs of the M4a store (${label})`, { skip }, () => {
    const outcomeOf = (
      attemptId: string,
      over: Partial<M4aTimed<NewM4aOutcome>>,
    ): M4aTimed<NewM4aOutcome> => ({
      attemptId,
      outcome: 'failed',
      failure: null,
      uncertainty: null,
      unverified: [],
      verifiedByObservationId: null,
      terminal: null,
      confirmation: null,
      now: T0 + 5 * MIN,
      ...over,
    });
    // The `refused` answer of the receiver port, as it comes (steps' `M4aDispatchResult`).
    const confirmationOf = (
      n: number,
      extra: object = {},
      refusal: object = {},
    ): M4aFailureConfirmation => ({
      kind: 'refused',
      attemptId: m4aIds(n).attempt,
      envelopeHash: m4aIds(n).envelopeHash,
      refusal: {
        cause: 'approval_consumed',
        code: 'm4a_admission_refused',
        reason: null,
        staleReasons: [],
        checks: [],
        attemptId: null,
        ...refusal,
      },
      replayed: false,
      receiverSeq: 20,
      ...extra,
    });
    const absentProof = (n: number, serial: number, at: number) =>
      seen(n, serial, at, { purpose: 'reconcile', slot: 'absent', ownerAttemptId: null });
    const resolveWith = (t: M4aSuiteStore, n: number, evidenceId: string, now: number) =>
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
    const evidenceOn = (t: M4aSuiteStore, n: number, observationId: string, now: number) =>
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
        // A confirmation of another attempt or envelope, another kind of answer, one the receiver did not record (no
        // place in its order), out of the receiver order, with more or other fields, or a refusal that is the sender's
        // or not from the closed lists.
        for (const [bad, refusal] of [
          [{ attemptId: m4aTestId(0xbad) }, {}],
          [{ envelopeHash: hash(9) }, {}],
          [{ kind: 'terminal' }, {}],
          [{ receiverSeq: null }, {}],
          [{ receiverSeq: 0 }, {}],
          [{ receiverSeq: 1.5 }, {}],
          [{ replayed: 'no' }, {}],
          [{ note: 'extra' }, {}],
          [{ reportedAt: T0 }, {}],
          [{}, { cause: 'sender_policy' }],
          [{}, { cause: 'not_reserved' }],
          [{}, { cause: 'Free text' }],
          [{}, { code: 'm4a_unknown' }],
          [{}, { reason: 'because' }],
          [{}, { staleReasons: ['later'] }],
          [{}, { checks: ['Free text'] }],
          // Well-formed names that are not on the closed lists, and a check named twice.
          [{}, { cause: 'receiver_mood' }],
          [{}, { checks: ['not_a_check'] }],
          [{}, { checks: ['window_closed', 'window_closed'] }],
          [{}, { attemptId: 'A' }],
          [{}, { note: 'extra' }],
        ] as const) {
          await assert.rejects(
            fail({ failure: 'definite_rejection', confirmation: confirmationOf(1, bad, refusal) }),
            InvalidDataError,
            JSON.stringify([bad, refusal]),
          );
        }
        // What a recorded refusal proves (ADR 0057, "What a receiver answer proves"): the attempt was not admitted. It
        // confirms a definite rejection and nothing else: never an accounted end or a partial one, and never next to an
        // admission, whatever observation comes with it.
        const absent = await t.store.recordObservation(
          seen(1, 1, T0 + 4 * MIN, { slot: 'absent', ownerAttemptId: null }),
        );
        const terminal = terminalOf(1, 'created', T0 + 3 * MIN + 2, 20);
        for (const [label, over] of [
          [
            'an accounted end on a refusal',
            { failure: 'terminal_accounted', confirmation: confirmationOf(1) },
          ],
          [
            'an accounted end on a refusal, with an observation of no effect',
            {
              failure: 'terminal_accounted',
              confirmation: confirmationOf(1),
              verifiedByObservationId: absent.record.observationId,
            },
          ],
          [
            'an accounted end on a refusal and an admission',
            {
              failure: 'terminal_accounted',
              confirmation: confirmationOf(1, { receiverSeq: 21 }),
              verifiedByObservationId: absent.record.observationId,
              terminal,
            },
          ],
          [
            'an accounted end on an admission alone',
            {
              failure: 'terminal_accounted',
              verifiedByObservationId: absent.record.observationId,
              terminal,
            },
          ],
          [
            'a rejection on a refusal and an admission',
            {
              failure: 'definite_rejection',
              confirmation: confirmationOf(1, { receiverSeq: 21 }),
              terminal,
            },
          ],
        ] as const) {
          await assert.rejects(fail(over), InvalidDataError, label);
        }
        assert.equal((await t.store.getAttempt(ids.attempt))?.outcome, null);
        assert.equal((await t.store.slotHead(3, 'lab-marker'))?.released, false);
        const input = {
          failure: 'definite_rejection',
          confirmation: confirmationOf(1, { receiverSeq: 21 }),
        } as const;
        const done = await fail(input);
        // What the store holds is what the API may show: the view of the contract takes it as it is.
        const view = M4aAttemptViewSchema.safeParse(m4aAttemptView(done.record));
        assert.ok(view.success, JSON.stringify(view.error?.issues));
        assert.equal(done.record.outcome?.guard, 'released');
        assert.equal(done.record.outcome.terminal, null);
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
      const succeed = (t: M4aSuiteStore, observationId: string, now: number) =>
        t.store.recordOutcome(
          outcomeOf(m4aIds(1).attempt, {
            outcome: 'succeeded',
            verifiedByObservationId: observationId,
            terminal: terminalOf(1, 'created', now - 2, 5),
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
            terminal: terminalOf(5, 'removed', T0 + 12 * MIN + 2, 30),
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
    it('lets a new rollback follow a remove the receiver refused, which is no partial removal', async () => {
      await withStore(make, {}, async (t) => {
        const source = await succeeded(t, 1);
        const rollback = await approved(t, 2, T0 + 6 * MIN, 'rollback', source.attempt);
        await t.store.reserve({ runId: rollback.ids.run, actor: OWNER, now: T0 + 7 * MIN });
        await claim(t, 2, T0 + 7 * MIN + 1, 'rollback');
        // The receiver refused the remove and recorded it; a fresh look shows the marker of the create still there.
        const kept = await t.store.recordObservation(
          seen(2, 1, T0 + 8 * MIN, {
            purpose: 'verify_rollback',
            slot: 'present_owned',
            ownerAttemptId: source.attempt,
          }),
        );
        assert.equal(kept.record.noLateWriter, 'proven');
        // An adapter that mixes up the answers hands on the create's terminal answer (its confirmation) for this remove,
        // or the remove's own with the create's effect or another envelope: none is this operation's terminal answer, so
        // nothing is recorded, the guard stays held and the removal of the create stays open.
        for (const [label, terminal] of [
          ['the create’s answer', terminalOf(1, 'created', T0 + 3 * MIN + 2, 11)],
          ['the create’s answer, as a removal', terminalOf(1, 'removed', T0 + 3 * MIN + 2, 11)],
          ['the create’s effect', terminalOf(2, 'created', T0 + 7 * MIN + 2, 30)],
          [
            'another envelope',
            terminalOf(2, 'removed', T0 + 7 * MIN + 2, 30, { envelopeHash: hash(9) }),
          ],
        ] as const) {
          for (const [outcome, unverified] of [
            ['rollback_partial', ['slot_absent']],
            ['rolled_back', []],
          ] as const) {
            await assert.rejects(
              t.store.recordOutcome(
                outcomeOf(rollback.ids.attempt, {
                  outcome,
                  unverified,
                  verifiedByObservationId:
                    outcome === 'rolled_back' ? kept.record.observationId : null,
                  terminal,
                  now: T0 + 9 * MIN,
                }),
              ),
              InvalidDataError,
              `${label}, ${outcome}`,
            );
          }
        }
        assert.equal((await t.store.getAttempt(rollback.ids.attempt))?.outcome, null);
        assert.equal((await t.store.slotHead(3, 'lab-marker'))?.released, false);
        // A refusal proves the remove was not admitted: it is no partial removal, with or without the refusal named.
        for (const confirmation of [null, confirmationOf(2)]) {
          await assert.rejects(
            t.store.recordOutcome(
              outcomeOf(rollback.ids.attempt, {
                outcome: 'rollback_partial',
                unverified: ['slot_absent'],
                confirmation,
                now: T0 + 9 * MIN,
              }),
            ),
            InvalidDataError,
          );
        }
        const rejected = await t.store.recordOutcome(
          outcomeOf(rollback.ids.attempt, {
            failure: 'definite_rejection',
            confirmation: confirmationOf(2),
            now: T0 + 9 * MIN,
          }),
        );
        assert.equal(rejected.record.outcome?.guard, 'released');
        // The marker is still the create's: a new rollback may ask for it, and takes the slot.
        const next = await approved(t, 3, T0 + 10 * MIN, 'rollback', source.attempt);
        const reserved = await t.store.reserve({
          runId: next.ids.run,
          actor: OWNER,
          now: T0 + 11 * MIN,
        });
        assert.equal(reserved.record.rollbackOfAttemptId, source.attempt);
      });
    });
  });
  // What a later look at the slot, an input changed while a write waits, a closed run and the uniqueness of the IDs mean.
  describe(`the order and the inputs of the M4a store (${label})`, { skip }, () => {
    const proofOf = (n: number, serial: number, at: number) =>
      seen(n, serial, at, { purpose: 'reconcile', slot: 'absent', ownerAttemptId: null });
    const evidenceFor = (t: M4aSuiteStore, n: number, observationId: string, now: number) =>
      t.store.recordEvidence({
        evidenceId: m4aTestId(n * 0x100 + 0xe1),
        attemptId: m4aIds(n).attempt,
        observationId,
        accounted: EVIDENCE,
        now,
      });
    const resolutionOf = (n: number, evidenceId: string, now: number, resolution = 0xf2) => ({
      runId: m4aIds(n).run,
      request: {
        decision: 'resolve_no_effect' as const,
        idempotencyKey: m4aTestId(n * 0x100 + 0xf1),
        attemptId: m4aIds(n).attempt,
        evidenceId,
      },
      resolutionId: m4aTestId(n * 0x100 + resolution),
      actor: OWNER,
      stepUp: true,
      now,
    });

    it('refutes a proof by any later observation of the same physical slot, of the same millisecond too', async () => {
      const at = T0 + 10 * MIN;
      // A look at the slot for another run, with no attempt, made in the same millisecond as the proof.
      await withStore(make, {}, async (t) => {
        const { ids } = await lost(t, 1);
        const proof = await t.store.recordObservation(proofOf(1, 1, at));
        const evidence = await evidenceFor(t, 1, proof.record.observationId, at);
        await requested(t, 2);
        await t.store.recordObservation(
          seen(2, 1, at, {
            attemptId: null,
            purpose: 'inspect',
            slot: 'present_foreign',
            ownerAttemptId: null,
          }),
        );
        await assert.rejects(
          t.store.resolveNoEffect(resolutionOf(1, evidence.record.evidenceId, at + 1)),
          refusedWith('m4a_resolution_refused', 'evidence_stale'),
        );
        assert.equal((await t.store.getAttempt(ids.attempt))?.release, null);
      });
      // A lost remove whose proof shows the marker kept, and then the create's own run sees the slot empty.
      await withStore(make, {}, async (t) => {
        const source = await succeeded(t, 1);
        const rollback = await approved(t, 2, T0 + 6 * MIN, 'rollback', source.attempt);
        await t.store.reserve({ runId: rollback.ids.run, actor: OWNER, now: T0 + 7 * MIN });
        await claim(t, 2, T0 + 7 * MIN + 1, 'rollback');
        await t.store.recordOutcome({
          attemptId: rollback.ids.attempt,
          outcome: 'lost',
          failure: null,
          uncertainty: 'admission',
          unverified: [],
          verifiedByObservationId: null,
          confirmation: null,
          terminal: null,
          now: T0 + 8 * MIN,
        });
        const kept = await t.store.recordObservation(
          seen(2, 1, at, { purpose: 'reconcile', ownerAttemptId: source.attempt }),
        );
        const evidence = await evidenceFor(t, 2, kept.record.observationId, at);
        await t.store.recordObservation(
          seen(1, 9, at, {
            purpose: 'reconcile',
            attemptId: source.attempt,
            slot: 'absent',
            ownerAttemptId: null,
          }),
        );
        await assert.rejects(
          t.store.resolveNoEffect(resolutionOf(2, evidence.record.evidenceId, at + 1)),
          refusedWith('m4a_resolution_refused', 'evidence_stale'),
        );
        assert.equal((await t.store.getAttempt(rollback.ids.attempt))?.release, null);
      });
    });

    it('takes no look at the slot that arrived late for a fresh one: a later look recorded first refutes it', async () => {
      const at = T0 + 10 * MIN;
      await withStore(make, {}, async (t) => {
        const { ids } = await lost(t, 1);
        await requested(t, 2);
        // Run 2 looks at the slot at `at + 5` and sees a foreign marker; its record arrives first.
        await t.store.recordObservation(
          seen(2, 1, at + 5, {
            attemptId: null,
            purpose: 'inspect',
            slot: 'present_foreign',
            ownerAttemptId: null,
          }),
        );
        // The proof of run 1, made earlier (`at`), arrives after it: it is last in receipt order, not the latest look.
        const proof = await t.store.recordObservation({ ...proofOf(1, 1, at), now: at + 6 });
        const evidence = await evidenceFor(t, 1, proof.record.observationId, at + 7);
        await assert.rejects(
          t.store.resolveNoEffect(resolutionOf(1, evidence.record.evidenceId, at + 8)),
          refusedWith('m4a_resolution_refused', 'evidence_stale'),
        );
        assert.equal((await t.store.getAttempt(ids.attempt))?.release, null);
      });
      // A look of the same millisecond recorded first: the two cannot be ordered, so the proof is not the latest.
      await withStore(make, {}, async (t) => {
        const { ids } = await lost(t, 1);
        await requested(t, 2);
        await t.store.recordObservation(
          seen(2, 1, at, {
            attemptId: null,
            purpose: 'inspect',
            slot: 'present_foreign',
            ownerAttemptId: null,
          }),
        );
        const proof = await t.store.recordObservation({ ...proofOf(1, 1, at), now: at + 1 });
        const evidence = await evidenceFor(t, 1, proof.record.observationId, at + 2);
        await assert.rejects(
          t.store.resolveNoEffect(resolutionOf(1, evidence.record.evidenceId, at + 3)),
          refusedWith('m4a_resolution_refused', 'evidence_stale'),
        );
        assert.equal((await t.store.getAttempt(ids.attempt))?.release, null);
      });
    });

    it('decides at its clock after waiting for the slot, not at the time the write was called', async () => {
      const inspect = (at: number) =>
        untimed(
          seen(2, 1, at, {
            attemptId: null,
            purpose: 'inspect',
            slot: 'absent',
            ownerAttemptId: null,
          }),
        );
      // A claim called just before the approval's deadline that gets the slot at the deadline sends nothing; giving the
      // send up at the same instant needs no usable approval.
      for (const kind of ['claimed', 'abandoned'] as const) {
        const gate = writeGate();
        await withStore(make, { hooks: gate.hooks }, async (t) => {
          const { ids, decision } = await approved(t, 1);
          const until = decision.validUntil ?? 0;
          await t.store.reserve({ runId: ids.run, actor: OWNER, now: T0 + 3 * MIN });
          await t.setRun(ids.run, m4aHeld());
          await requested(t, 2);
          t.clock.time = until - 2;
          const held = gate.hold('recordObservation');
          const looking = t.raw.recordObservation(inspect(until - 2));
          await held.reached;
          t.clock.time = until - 1;
          const request = claimOf(1, until - 1);
          const dispatching =
            kind === 'claimed' ? t.raw.claimDispatch(request) : t.raw.abandonDispatch(request);
          await tick();
          t.clock.time = until;
          held.release();
          await looking;
          const answer = await dispatching;
          const dispatch = (await t.store.getAttempt(ids.attempt))?.dispatch ?? null;
          if (kind === 'claimed') {
            // The caller owns the attempt, and the approval ended at the store's clock: not `not_owner`, so that it
            // closes the attempt it never sent, and only through a committed abandonment.
            assert.deepEqual(answer, { kind: 'approval_unusable' });
            assert.equal(dispatch, null);
            assert.deepEqual(await t.store.abandonDispatch(claimOf(1, until)), {
              kind: 'abandoned',
            });
            // Once the attempt is closed (or claimed by another), a late claim is `not_owner`: nothing to close.
            assert.deepEqual(await t.store.claimDispatch(claimOf(1, until + 1)), {
              kind: 'not_owner',
            });
          } else {
            assert.deepEqual(answer, { kind: 'abandoned' });
            assert.equal(dispatch?.at, until);
          }
        });
      }
      // A reservation called before the deadline that gets the slot at it is refused, and reserves nothing.
      {
        const gate = writeGate();
        await withStore(make, { hooks: gate.hooks }, async (t) => {
          const { ids, decision } = await approved(t, 1);
          const until = decision.validUntil ?? 0;
          await requested(t, 2);
          t.clock.time = until - 2;
          const held = gate.hold('recordObservation');
          const looking = t.raw.recordObservation(inspect(until - 2));
          await held.reached;
          t.clock.time = until - 1;
          const reserving = t.raw.reserve({ runId: ids.run, actor: OWNER });
          await tick();
          t.clock.time = until;
          held.release();
          await looking;
          await assert.rejects(reserving, refusedWith('m4a_approval_stale'));
          assert.equal(await t.store.getAttempt(ids.attempt), null);
          assert.equal(await t.store.slotHead(3, 'lab-marker'), null);
        });
      }
      // An outcome called while its verifying look is 300 s old at most that gets the slot past that is refused.
      {
        const gate = writeGate();
        await withStore(make, { hooks: gate.hooks }, async (t) => {
          const { ids } = await approved(t, 1);
          await t.store.reserve({ runId: ids.run, actor: OWNER, now: T0 + 3 * MIN });
          await claim(t, 1, T0 + 3 * MIN + 1);
          const look = await t.store.recordObservation(seen(1, 1, T0 + 4 * MIN));
          const oldest = T0 + 4 * MIN + 300_000;
          t.clock.time = oldest - 1;
          // A write that holds the run and the slot and adds no look of its own.
          const held = gate.hold('recordEvidence');
          const accounting = t.raw.recordEvidence({
            evidenceId: m4aTestId(0x1e1),
            attemptId: ids.attempt,
            observationId: look.record.observationId,
            accounted: EVIDENCE,
          });
          await held.reached;
          const recording = t.raw.recordOutcome({
            attemptId: ids.attempt,
            outcome: 'succeeded',
            failure: null,
            uncertainty: null,
            unverified: [],
            verifiedByObservationId: look.record.observationId,
            confirmation: null,
            terminal: terminalOf(1, 'created', T0 + 3 * MIN + 2, 11),
          });
          await tick();
          t.clock.time = oldest + 1;
          held.release();
          await accounting;
          await assert.rejects(recording, InvalidDataError);
          assert.equal((await t.store.getAttempt(ids.attempt))?.outcome, null);
        });
      }
    });

    it('keeps the inputs it was called with, whatever the caller changes while the write waits', async () => {
      await withStore(make, {}, async (t) => {
        const { ids } = await approved(t, 1);
        await t.store.reserve({ runId: ids.run, actor: OWNER, now: T0 + 3 * MIN });
        await claim(t, 1, T0 + 3 * MIN + 1);
        const foreign = await t.store.recordObservation(
          seen(1, 1, T0 + 4 * MIN, { slot: 'present_foreign', ownerAttemptId: null }),
        );
        // An observation input changed after the call: the store records what it was called with. (The store itself,
        // not the timed wrapper: the wrapper's own copy would hide a store that keeps the caller's object.)
        const look = untimed(seen(1, 2, T0 + 4 * MIN + 1));
        t.clock.time = T0 + 4 * MIN + 1;
        const looking = t.raw.recordObservation(look);
        (look as unknown as Record<string, unknown>)['slot'] = 'absent';
        (look as unknown as Record<string, unknown>)['ownerAttemptId'] = null;
        const fresh = await looking;
        assert.equal(fresh.record.slot, 'present_owned');
        // An outcome whose verifying observation is changed after the call (to one that does not show the success).
        const input = {
          attemptId: ids.attempt,
          outcome: 'succeeded' as const,
          failure: null,
          uncertainty: null,
          unverified: [],
          verifiedByObservationId: fresh.record.observationId,
          confirmation: null,
          terminal: terminalOf(1, 'created', T0 + 3 * MIN + 2, 5),
        };
        t.clock.time = T0 + 5 * MIN;
        const recording = t.raw.recordOutcome(input);
        (input as unknown as Record<string, unknown>)['verifiedByObservationId'] =
          foreign.record.observationId;
        // And its terminal answer, to another attempt's: the store bound the one it was called with.
        (input.terminal as unknown as Record<string, unknown>)['attemptId'] = m4aIds(2).attempt;
        const done = await recording;
        assert.equal(done.record.outcome?.verifiedByObservationId, fresh.record.observationId);
        assert.equal(done.record.outcome.terminal?.attemptId, ids.attempt);
        assert.equal(
          (await t.store.getAttempt(ids.attempt))?.outcome?.verifiedByObservationId,
          fresh.record.observationId,
        );
      });
      await withStore(make, {}, async (t) => {
        const { ids } = await lost(t, 1);
        const at = T0 + 10 * MIN;
        const proof = await t.store.recordObservation(proofOf(1, 1, at));
        const evidence = await evidenceFor(t, 1, proof.record.observationId, at);
        const resolution = untimed(resolutionOf(1, evidence.record.evidenceId, at + 1));
        t.clock.time = at + 1;
        const resolving = t.raw.resolveNoEffect(resolution);
        (resolution.request as unknown as Record<string, unknown>)['evidenceId'] = m4aTestId(0xbad);
        const done = await resolving;
        assert.equal(done.record.resolution?.evidenceId, evidence.record.evidenceId);
        assert.equal(done.record.attemptId, ids.attempt);
      });
    });

    it('closes a run that ended before its attempt was reserved: a new rollback may follow, and it never reserves', async () => {
      await withStore(make, {}, async (t) => {
        const source = await succeeded(t, 1);
        // A rollback requested and then cancelled before anybody decided on it: the run is final.
        const { ids: cancelled } = await requested(t, 2, 'rollback', source.attempt);
        await t.setRun(cancelled.run, { state: 'cancelled', workerId: null, leaseExpiresAt: null });
        const next = await approved(t, 3, T0 + 6 * MIN, 'rollback', source.attempt);
        assert.equal((await t.store.getRequest(next.ids.run))?.rollbackOfAttemptId, source.attempt);
        // An apply approved and then cancelled before its reservation never takes the slot afterwards.
        const apply = await approved(t, 4, T0 + 2 * MIN, 'apply', null, 6);
        await t.setRun(apply.ids.run, { state: 'cancelled', workerId: null, leaseExpiresAt: null });
        await assert.rejects(
          t.store.reserve({ runId: apply.ids.run, actor: OWNER, now: T0 + 3 * MIN }),
          refusedWith('m4a_decision_conflict'),
        );
        assert.equal(await t.store.getAttempt(apply.ids.attempt), null);
        assert.equal(await t.store.slotHead(6, 'lab-marker'), null);
      });
    });

    it('keeps an approval ID and a resolution ID to one record each, and refuses another spelling of an ID on a read', async () => {
      await withStore(make, {}, async (t) => {
        const first = await requested(t, 1);
        const other = m4aIds(2);
        await t.createRun(other.run, m4aRunBinding(2));
        await assert.rejects(
          t.store.recordRequest({
            request: { idempotencyKey: other.key },
            plan: m4aPlan(2),
            approvalId: first.ids.approval,
            requestedBy: OPERATOR,
            now: T0,
          }),
          StateConflictError,
        );
        assert.equal(await t.store.getRequest(other.run), null);
        // Two lost attempts on two installations, resolved under one resolution ID: the second is refused.
        const a = await lost(t, 3, 5);
        const b = await lost(t, 4, 6);
        const at = T0 + 10 * MIN;
        const proofA = await t.store.recordObservation({ ...proofOf(3, 1, at), targetEpoch: 5 });
        const proofB = await t.store.recordObservation({ ...proofOf(4, 1, at), targetEpoch: 6 });
        const evidenceA = await evidenceFor(t, 3, proofA.record.observationId, at);
        const evidenceB = await evidenceFor(t, 4, proofB.record.observationId, at);
        await t.store.resolveNoEffect(resolutionOf(3, evidenceA.record.evidenceId, at + 1, 0xf2));
        await assert.rejects(
          t.store.resolveNoEffect({
            ...resolutionOf(4, evidenceB.record.evidenceId, at + 1, 0xf2),
            resolutionId: m4aTestId(3 * 0x100 + 0xf2),
          }),
          StateConflictError,
        );
        assert.equal((await t.store.getAttempt(b.ids.attempt))?.release, null);
        // Reads take the canonical form only, as writes do.
        const upper = first.ids.run.toUpperCase();
        for (const read of [
          () => t.store.getRequest(upper),
          () => t.store.findRequest(first.ids.key.toUpperCase()),
          () => t.store.getDecision(upper),
          () => t.store.getRevocation(first.ids.approval.toUpperCase()),
          () => t.store.getAttempt(a.ids.attempt.toUpperCase()),
          () => t.store.listObservations(upper),
          () => t.store.getEvidence(evidenceA.record.evidenceId.toUpperCase()),
        ]) {
          await assert.rejects(read(), InvalidDataError);
        }
      });
    });
  });
}
