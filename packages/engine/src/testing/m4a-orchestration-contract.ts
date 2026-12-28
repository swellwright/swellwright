// The rules of the M4a orchestration (ADR 0057, Delivery slice 4a), as tests that the store in memory and the one over
// PostgreSQL both run: every change of an M4a run moves its row, its steps, its records, its events and their strict audit
// in one transaction, a person's transaction holds only on a sealed authority whose session is live inside it, the run is
// planned by the server's planner from the intent and the identifiers alone, an outcome after a send stands only on what
// the winner of the send recorded, and no generic entry point of the run store moves an M4a run at all. Every value is
// synthetic.
//
// Usage: `runM4aOrchestrationContract('memory', (options) => Promise.resolve({ ... }))` inside a test file.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  M4A_ACTION_FOR_DIRECTION,
  M4A_ERROR_MESSAGES,
  M4A_WORKFLOW_KEYS,
  type CreateM4aRunRequest,
  type M4aDirection,
  type M4aPlan,
  type RequestM4aRollbackRequest,
} from '@swellwright/contracts';

import { serverResource } from '../locks.js';
import type { M4aStoreHooks } from '../m4a/memory-store.js';
import { m4aIssueNoEffect, type M4aNoEffectToSeal } from '../m4a/no-effect-seal.js';
import { m4aIssueObservation } from '../m4a/observation-seal.js';
import { m4aIssueRevocationAck } from '../m4a/revocation-seal.js';
import {
  M4A_LOST_WAITING,
  M4aAuthorityError,
  m4aAuthoritySealed,
  m4aIssueAuthority,
  type M4aAuthority,
  type M4aAuthorityOperation,
  type M4aAuthorityRefusal,
  type M4aHeldInstallation,
  type M4aInstallationHold,
  type M4aOrchestrationStore,
  type M4aPlannedRun,
  type M4aRunIds,
  type M4aRunPlanner,
  type M4aSessionRow,
} from '../m4a/orchestration.js';
import {
  M4aCommitUnknownError,
  M4aRefusedError,
  type M4aActorRef,
  type M4aExecutionRecords,
  type NewM4aObservation,
  type NewM4aOutcome,
} from '../m4a/records.js';
import { M4aGenericEntryError } from '../m4a/workflow.js';
import { buildPlan, planHash, type JsonValue, type RunPlan } from '../plan.js';
import {
  FenceLostError,
  InvalidDataError,
  NotFoundError,
  StateConflictError,
  type Claim,
  type RunStore,
} from '../store.js';
import { FakeClock } from './fixtures.js';
import {
  M4A_SHARED_RUNS,
  m4aClaimOf,
  m4aIds,
  m4aPlan,
  m4aTerminalOf,
  m4aTestId,
} from './m4a-store-contract.js';

export interface M4aOrchestrationTestOptions {
  /** Asked before every strict audit entry: true makes the auditor fail. */
  readonly failAudit?: () => boolean;
  readonly hooks?: M4aStoreHooks;
  /** The trusted clock of the database: the M4a transactions and every write of a holder of an M4a run read it. */
  readonly clock: () => number;
  /** The planner the store plans every request with. */
  readonly planner: M4aRunPlanner;
  /**
   * The source that holds the installation through a transaction (slice 4c.2); none: the store has no such source, and
   * releases nothing on evidence.
   */
  readonly installation?: M4aInstallationHold;
}

/** The installation the synthetic plans are bound to (`m4aPlan`), with the access current at the start of a test. */
export const M4A_TEST_INSTALLATION: M4aHeldInstallation = Object.freeze({
  targetAlias: 'lab-one',
  targetEpoch: 3,
  hostPin: 'SHA256:abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPA',
  helperDigest: '9'.repeat(64),
  accessRevision: 4,
  destinationRevision: 7,
});

/**
 * A controlled source of the installation for a test stand (slice 4c.2): `hold` answers it as it is and keeps every
 * change waiting until each hold was released (`change` resolves only once it was made). It counts its holds, so a test
 * sees that a transaction held it and let it go.
 */
export interface M4aTestInstallation extends M4aInstallationHold {
  /** The installation as it is now. */
  readonly now: () => M4aHeldInstallation;
  /** How many holds were taken, and how many are not released. */
  readonly holds: () => number;
  readonly active: () => number;
  /** Changes the installation once nothing holds it; a hold taken meanwhile waits for nothing but delays the change. */
  change(next: Partial<M4aHeldInstallation>): Promise<void>;
  /** `hold` fails from now on (a source that cannot hold it), or works again. */
  unavailable: boolean;
}

export function m4aTestInstallation(
  initial: M4aHeldInstallation = M4A_TEST_INSTALLATION,
): M4aTestInstallation {
  let state: M4aHeldInstallation = { ...initial };
  let active = 0;
  let holds = 0;
  const idle: (() => void)[] = [];
  const source: M4aTestInstallation = {
    unavailable: false,
    now: () => ({ ...state }),
    holds: () => holds,
    active: () => active,
    hold: () => {
      if (source.unavailable) {
        return Promise.reject(new Error('The installation cannot be held now.'));
      }
      active += 1;
      holds += 1;
      let released = false;
      return Promise.resolve({
        installation: { ...state },
        release: () => {
          if (released) {
            return;
          }
          released = true;
          active -= 1;
          if (active === 0) {
            for (const resume of idle.splice(0)) {
              resume();
            }
          }
        },
      });
    },
    change: async (next) => {
      while (active > 0) {
        await new Promise<void>((resume) => idle.push(resume));
      }
      state = { ...state, ...next };
    },
  };
  return source;
}

/** The sessions and users a transaction reads, as a test sets them up (memory: a fake; PostgreSQL: real rows). */
export interface M4aTestSessions {
  /** Makes the session (and its user) exactly this, replacing what was there. */
  put(row: M4aSessionRow): Promise<void>;
  /** Ends the session, as a sign-out or a revocation does. */
  remove(sessionId: string): Promise<void>;
}

/** An entry of the strict audit that committed: its number in the chain and its action. */
export interface M4aAuditSeen {
  readonly seq: number;
  readonly action: string;
}

export interface M4aOrchestrationUnderTest {
  /** The orchestration, with the reads and the send's own commits of the same store: no record-only writer. */
  readonly store: M4aOrchestrationStore & M4aExecutionRecords;
  /** The generic run store over the same database. */
  readonly runs: RunStore;
  /** The strict audit entries of the writes that committed, oldest first. */
  readonly audit: () => Promise<readonly M4aAuditSeen[]>;
  readonly sessions: M4aTestSessions;
  readonly close?: () => Promise<void>;
}

export type MakeM4aOrchestration = (
  options: M4aOrchestrationTestOptions,
) => Promise<M4aOrchestrationUnderTest>;

const T0 = Date.parse('2026-12-26T10:00:00.000Z');
const SEC = 1000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const LEASE = 10 * MIN;

/** The owner who decides; a second owner asks for the runs, so no approval in these tests is one's own. */
const OWNER: M4aActorRef = { id: '0193f5a0-7b3c-7000-8000-0000000000a1', name: 'owner' };
const REQUESTER: M4aActorRef = { id: '0193f5a0-7b3c-7000-8000-0000000000a2', name: 'operator' };
const OWNER_SESSION = '0193f5a0-7b3c-7000-8000-0000000000b1';
const REQUESTER_SESSION = '0193f5a0-7b3c-7000-8000-0000000000b2';
const CONTEXT = { ip: '192.0.2.10', requestId: 'req-orchestration' } as const;

/** A live, finished session of an active owner of epoch 1, with a step-up that stays fresh through every test. */
export function m4aSessionRow(
  sessionId: string,
  actor: M4aActorRef,
  extra: Partial<M4aSessionRow> = {},
): M4aSessionRow {
  return {
    sessionId,
    userId: actor.id,
    actor,
    role: 'owner',
    userActive: true,
    stage: 'active',
    expiresAt: T0 + 24 * HOUR,
    absoluteExpiresAt: T0 + 48 * HOUR,
    elevatedUntil: T0 + 24 * HOUR,
    sameEpoch: true,
    credentialEpoch: '1',
    ...extra,
  };
}

/** The step that verifies each direction (synthetic: the registered workflow's own step keys are the steps package's). */
const VERIFY_STEP = {
  apply: 'lab.marker.verify-present.v1',
  rollback: 'lab.marker.verify-absent.v1',
} as const;

/** The engine plan of the n-th synthetic M4a run: the send, then its verification, with the lock of the lab target. */
export function m4aRunPlanOf(n: number, direction: M4aDirection = 'apply'): RunPlan {
  return buildPlan({
    workflowKey: M4A_WORKFLOW_KEYS[direction],
    params: { n },
    steps: [
      {
        key: M4A_ACTION_FOR_DIRECTION[direction],
        title: 'Send',
        estimateSeconds: 1,
        input: null,
        locks: [serverResource('lab-one')],
        items: [],
      },
      {
        key: VERIFY_STEP[direction],
        title: 'Verify',
        estimateSeconds: 1,
        input: null,
        locks: [],
        items: [],
      },
    ],
  });
}

/** The M4a plan of the n-th run, bound to its engine plan by the plan hash. */
export function m4aBoundPlan(
  n: number,
  direction: M4aDirection = 'apply',
  source: string | null = null,
): { readonly runPlan: RunPlan; readonly plan: M4aPlan } {
  const runPlan = m4aRunPlanOf(n, direction);
  const base = m4aPlan(n, direction, source);
  const hash = planHash(runPlan);
  return {
    runPlan,
    plan: { ...base, planHash: hash, binding: { ...base.binding, planHash: hash } },
  };
}

/** The identifiers the server would choose for the n-th run. */
export const m4aRunIdsOf = (n: number): M4aRunIds => {
  const ids = m4aIds(n);
  return {
    runId: ids.run,
    attemptId: ids.attempt,
    approvalId: ids.approval,
  };
};

/** The number of the synthetic run these identifiers are of, or null for any others. */
function runNumberOf(ids: M4aRunIds): number | null {
  const n = (Number.parseInt(ids.runId.slice(-12), 16) - 1) / 0x100;
  if (!Number.isSafeInteger(n) || n < 0) {
    return null;
  }
  const expected = m4aRunIdsOf(n);
  return expected.runId === ids.runId &&
    expected.attemptId === ids.attemptId &&
    expected.approvalId === ids.approvalId
    ? n
    : null;
}

/** The test's stand-in for the server's planner: it plans the synthetic runs, and a test can break or disable it. */
export interface M4aTestPlanner extends M4aRunPlanner {
  /** Changes what the next plans are, after they were built (a planner that does not keep its own rules). */
  tamper: ((planned: M4aPlannedRun) => M4aPlannedRun) | null;
  /** Refuses every plan as the disabled build does. */
  disabled: boolean;
  /** How many plans it built. */
  readonly planned: () => number;
}

export function m4aTestPlanner(): M4aTestPlanner {
  let count = 0;
  const planner: M4aTestPlanner = {
    tamper: null,
    disabled: false,
    planned: () => count,
    slotOf: () => Promise.resolve({ targetEpoch: 3, slot: 'lab-marker' }),
    plan: ({ request, ids }) => {
      if (planner.disabled) {
        return Promise.reject(new M4aRefusedError('m4a_disabled', { reason: 'build_disabled' }));
      }
      const n = runNumberOf(ids);
      // Only the shared contracts' numbers: those above belong to other PostgreSQL files (`M4A_SHARED_RUNS`).
      if (n === null || n >= M4A_SHARED_RUNS) {
        return Promise.reject(
          new InvalidDataError('The test planner plans only the synthetic runs.'),
        );
      }
      const source = 'sourceAttemptId' in request ? request.sourceAttemptId : null;
      const { runPlan, plan } = m4aBoundPlan(n, source === null ? 'apply' : 'rollback', source);
      count += 1;
      const planned: M4aPlannedRun = { runPlan, risk: 'high', plan };
      return Promise.resolve(planner.tamper === null ? planned : planner.tamper(planned));
    },
  };
  return planner;
}

/** The writes of a person's command: each takes an authority only for exactly the command of its input (PR 5b). */
const COMMAND_WRITES: ReadonlySet<PropertyKey> = new Set([
  'requestRun',
  'decide',
  'requestRevoke',
  'resolve',
]);

/**
 * The store as the API's boundary of the commands drives it: a sealed authority for no command (`m4aAuthorityFor`) is
 * issued again, with the same session, operation, subject and context, for exactly the command a write is given, as the
 * boundary issues one for the command it derived. Anything else (an authority bound already, an unsealed or altered one,
 * a value that is no authority) is passed on as it is, so every refusal of the authority is still the store's own. The
 * store itself (`raw`) takes only an authority bound to its input.
 */
/** The stores `m4aCommandBound` made: the shared contract refuses to be given one (it binds the store itself). */
const COMMAND_BOUND = new WeakSet<object>();

export function m4aCommandBound<S extends object>(store: S): S {
  const bind = (given: unknown): unknown => {
    if (typeof given !== 'object' || given === null) {
      return given;
    }
    const input = given as {
      readonly authority?: unknown;
      readonly request?: unknown;
      readonly sourceRunId?: unknown;
    };
    const authority = input.authority as M4aAuthority | undefined;
    if (authority?.commandDigest !== null || !m4aAuthoritySealed(authority)) {
      return given;
    }
    return {
      ...input,
      authority: m4aIssueAuthority({
        sessionId: authority.sessionId,
        userId: authority.userId,
        sessionEpoch: authority.sessionEpoch,
        operation: authority.operation,
        subject: authority.subject,
        context: authority.context,
        command: {
          request: input.request,
          ...(typeof input.sourceRunId === 'string' ? { sourceRunId: input.sourceRunId } : {}),
        },
      }),
    };
  };
  const bound = new Proxy(store, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') {
        return value;
      }
      const method = value as (...args: unknown[]) => unknown;
      return COMMAND_WRITES.has(property)
        ? (input: unknown, ...rest: unknown[]) => method.call(target, bind(input), ...rest)
        : (...args: unknown[]) => method.apply(target, args);
    },
  });
  COMMAND_BOUND.add(bound);
  return bound;
}

interface Suite extends M4aOrchestrationUnderTest {
  /** The store itself, without `m4aCommandBound`: what a test of the binding of a command calls. */
  readonly raw: M4aOrchestrationStore;
  readonly clock: FakeClock;
  readonly planner: M4aTestPlanner;
  /** The controlled installation the store holds through its transactions (none with `installation: 'none'`). */
  readonly installation: M4aTestInstallation;
}

async function withSuite(
  make: MakeM4aOrchestration,
  options: Omit<M4aOrchestrationTestOptions, 'clock' | 'planner' | 'installation'> & {
    /** `none`: the store is given no source of the installation. */
    readonly installation?: 'none';
  },
  body: (t: Suite) => Promise<void>,
): Promise<void> {
  const clock = new FakeClock(T0);
  const planner = m4aTestPlanner();
  const installation = m4aTestInstallation();
  const { installation: given, ...rest } = options;
  const t = await make({
    ...rest,
    clock: clock.now,
    planner,
    ...(given === 'none' ? {} : { installation }),
  });
  try {
    // The store itself: one bound already would bind the authorities of the tests of the binding (`raw`) as well.
    assert.ok(
      !COMMAND_BOUND.has(t.store),
      'the contract is given the store itself, not one bound by m4aCommandBound',
    );
    await t.sessions.put(m4aSessionRow(OWNER_SESSION, OWNER));
    await t.sessions.put(m4aSessionRow(REQUESTER_SESSION, REQUESTER));
    await body({
      ...t,
      store: m4aCommandBound(t.store),
      raw: t.store,
      clock,
      planner,
      installation,
    });
  } finally {
    await t.close?.();
  }
}

/** The sealed authority of a person for one operation on one subject, as the API issues it from the session. */
export function m4aAuthorityFor(
  operation: M4aAuthorityOperation,
  subject: string,
  sessionId = OWNER_SESSION,
  actor: M4aActorRef = OWNER,
): M4aAuthority {
  return m4aIssueAuthority({
    sessionId,
    userId: actor.id,
    sessionEpoch: '1',
    operation,
    subject,
    context: CONTEXT,
  });
}

const refusedWith =
  (code: string) =>
  (error: unknown): boolean => {
    assert.ok(error instanceof M4aRefusedError, String(error));
    assert.equal(error.code, code);
    return true;
  };

const authorityRefused =
  (reason: M4aAuthorityRefusal) =>
  (error: unknown): boolean => {
    assert.ok(error instanceof M4aAuthorityError, String(error));
    assert.equal(error.reason, reason);
    return true;
  };

const genericEntry = (error: unknown): boolean => {
  assert.ok(error instanceof M4aGenericEntryError, String(error));
  return true;
};

const actions = async (t: Suite): Promise<readonly string[]> =>
  (await t.audit()).map((entry) => entry.action);

function clientRequest(
  n: number,
  source: string | null,
): CreateM4aRunRequest | RequestM4aRollbackRequest {
  const key = m4aIds(n).key;
  return source === null
    ? { idempotencyKey: key }
    : { idempotencyKey: key, sourceAttemptId: source };
}

/** The run a rollback is asked for (the run of its path) and the attempt of it the rollback undoes. */
interface M4aRollbackSource {
  readonly run: string;
  readonly attempt: string;
}

/**
 * The requester asks for the n-th run at `at`: the intent and the server's identifiers, nothing planned by the caller. A
 * rollback names the run it is asked for, as the route's path does, and the attempt of that run it undoes.
 */
async function requested(
  t: Suite,
  n: number,
  direction: M4aDirection = 'apply',
  source: M4aRollbackSource | null = null,
  at = T0,
) {
  const ids = m4aIds(n);
  const { runPlan, plan } = m4aBoundPlan(n, direction, source?.attempt ?? null);
  t.clock.time = at;
  const write = await t.store.requestRun({
    request: clientRequest(n, source?.attempt ?? null),
    ...(source === null ? {} : { sourceRunId: source.run }),
    ids: m4aRunIdsOf(n),
    authority: m4aAuthorityFor('request', ids.key, REQUESTER_SESSION, REQUESTER),
  });
  return { ids, plan, runPlan, write };
}

function approval(
  n: number,
  planHashOf: string,
  envelopeHash: string,
  key = m4aIds(n).decisionKey,
) {
  return {
    decision: 'approve' as const,
    idempotencyKey: key,
    planHash: planHashOf,
    envelopeHash,
  };
}

async function approved(
  t: Suite,
  n: number,
  direction: M4aDirection = 'apply',
  source: M4aRollbackSource | null = null,
) {
  const r = await requested(t, n, direction, source);
  t.clock.time = T0 + 2 * MIN;
  const decision = await t.store.decide({
    runId: r.ids.run,
    request: approval(n, r.plan.planHash, r.plan.binding.envelopeHash),
    authority: m4aAuthorityFor('approve', r.ids.run),
  });
  return { ...r, decision };
}

/** The M4a executor takes the next run at `at` and takes the locks of its plan. */
async function claimed(t: Suite, at: number, worker = 'm4a-worker-a'): Promise<Claim> {
  t.clock.time = at;
  const got = await t.store.claimNextM4a({ workerId: worker, leaseMs: LEASE });
  assert.equal(got?.kind, 'claimed');
  const claim = got.claimed.claim;
  const locks = await t.runs.acquireLocks(claim, { now: at, ttlMs: LEASE });
  assert.equal(locks.ok, true);
  return claim;
}

/** An approved apply, claimed, reserved and sent (the send's own commit): the winner's token comes with it. */
async function sent(t: Suite, n: number) {
  const r = await approved(t, n);
  const claim = await claimed(t, T0 + 3 * MIN);
  t.clock.time = T0 + 3 * MIN;
  const reservation = await t.store.reserveForExecution({ claim, actor: OWNER });
  assert.equal(reservation.kind, 'reserved');
  t.clock.time = T0 + 3 * MIN + 1;
  const answer = await t.store.claimDispatch(
    m4aClaimOf(n, T0 + 3 * MIN + 1, {
      fence: claim.fence,
      envelopeHash: r.plan.binding.envelopeHash,
    }),
  );
  assert.equal(answer.kind, 'claimed');
  return { ...r, claim, sendToken: answer.sendToken };
}

/** The winner records what its send did: the receiver's answer, or null when nothing readable came back. */
async function recorded(
  t: Suite,
  n: number,
  claim: Claim,
  sendToken: string,
  answer: JsonValue,
): Promise<void> {
  const write = await t.store.recordSendResult({
    runId: m4aIds(n).run,
    attemptId: m4aIds(n).attempt,
    fence: claim.fence,
    sendToken,
    answer,
  });
  assert.deepEqual(write, { kind: 'recorded', replayed: false });
}

const lostOutcome = (n: number): NewM4aOutcome => ({
  attemptId: m4aIds(n).attempt,
  outcome: 'lost',
  failure: null,
  uncertainty: 'admission',
  unverified: [],
  verifiedByObservationId: null,
  confirmation: null,
  terminal: null,
});

/** The terminal answer of the receiver to the send of the n-th run, made right after the send. */
const terminalOf = (n: number) =>
  m4aTerminalOf(n, 'created', T0 + 3 * MIN + 2, 10 + n, {
    envelopeHash: m4aBoundPlan(n).plan.binding.envelopeHash,
  });

/** The look that verifies the create of the n-th run at `at`, as the receiver adapter makes it from the live answer. */
function verifiedLook(
  n: number,
  at: number,
  extra: Partial<NewM4aObservation> = {},
): NewM4aObservation {
  const ids = m4aIds(n);
  return {
    observationId: m4aTestId(n * 0x100 + 0x41),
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
    ...extra,
  };
}

/** A look sealed as the receiver adapter seals it, for the envelope of the n-th run's binding unless another is named. */
const issued = (
  n: number,
  look: NewM4aObservation,
  envelopeHash = m4aBoundPlan(n).plan.binding.envelopeHash,
) => m4aIssueObservation({ ...look, envelopeHash });

/** The executor's steps after the send: the terminal answer checkpointed with the send, the verification observed. */
async function checkpointed(t: Suite, n: number, claim: Claim, at = T0 + 4 * MIN) {
  const terminal = terminalOf(n);
  t.clock.time = at;
  await t.runs.beginStep(claim, 0, { now: at });
  await t.runs.checkpointStep(claim, 0, {
    now: at,
    output: { answer: terminal as unknown as JsonValue },
    undo: [],
  });
  const ids = m4aIds(n);
  // The one product writer of an observation: sealed as the receiver adapter seals what the receiver answered, and under
  // the live hold of the run.
  const observation = await t.store.recordHeldObservation({
    claim,
    observation: issued(n, verifiedLook(n, at)),
  });
  await t.runs.beginStep(claim, 1, { now: at });
  await t.runs.checkpointStep(claim, 1, {
    now: at,
    output: { observationId: observation.record.observationId },
    undo: [],
  });
  const succeeded: NewM4aOutcome = {
    attemptId: ids.attempt,
    outcome: 'succeeded',
    failure: null,
    uncertainty: null,
    unverified: [],
    verifiedByObservationId: observation.record.observationId,
    confirmation: null,
    terminal,
  };
  return { terminal, succeeded };
}

async function eventTypes(t: Suite, runId: string): Promise<readonly string[]> {
  return (await t.runs.listEvents(runId, 0, 1000)).map((event) => event.type);
}

/** The event numbers of a run are 1..n, without a gap, whoever wrote them. */
async function assertDense(t: Suite, runId: string): Promise<void> {
  const seqs = (await t.runs.listEvents(runId, 0, 1000)).map((event) => event.seq);
  assert.deepEqual(
    seqs,
    seqs.map((_, index) => index + 1),
  );
}

export function runM4aOrchestrationContract(
  label: string,
  make: MakeM4aOrchestration,
  options: { readonly skip?: string | false } = {},
): void {
  const skip = options.skip ?? false;

  describe(`the M4a orchestration (${label})`, { skip }, () => {
    it('takes the authority of a command only for exactly that command: a mixed or unbound one writes nothing', async () => {
      await withSuite(make, {}, async (t) => {
        const n = 0xd0;
        const ids = m4aIds(n);
        const other = m4aIds(n + 1);
        const boundTo = (
          operation: M4aAuthorityOperation,
          subject: string,
          request: unknown,
          extra: { readonly sourceRunId?: string; readonly as?: 'requester' } = {},
        ): M4aAuthority =>
          m4aIssueAuthority({
            sessionId: extra.as === 'requester' ? REQUESTER_SESSION : OWNER_SESSION,
            userId: extra.as === 'requester' ? REQUESTER.id : OWNER.id,
            sessionEpoch: '1',
            operation,
            subject,
            context: CONTEXT,
            command: {
              request,
              ...(extra.sourceRunId === undefined ? {} : { sourceRunId: extra.sourceRunId }),
            },
          });
        const nothingWritten = async (write: () => Promise<unknown>, runId: string | null) => {
          const audit = await actions(t);
          const events = runId === null ? [] : await eventTypes(t, runId);
          await assert.rejects(write(), authorityRefused('authority_mismatch'));
          assert.deepEqual(await actions(t), audit);
          if (runId !== null) {
            assert.deepEqual(await eventTypes(t, runId), events);
          }
        };

        // A request for a run: an authority for no command, for the rollback of another run with the same key, and for
        // this request through another run.
        const ask = { request: { idempotencyKey: ids.key }, ids: m4aRunIdsOf(n) };
        for (const authority of [
          m4aAuthorityFor('request', ids.key, REQUESTER_SESSION, REQUESTER),
          boundTo(
            'request',
            ids.key,
            { idempotencyKey: ids.key, sourceAttemptId: other.attempt },
            { sourceRunId: other.run, as: 'requester' },
          ),
        ]) {
          await nothingWritten(() => t.raw.requestRun({ ...ask, authority }), null);
        }
        assert.equal(await t.runs.getRun(ids.run), null);
        // A rollback: the authority of the same body for the run of another path is not this rollback's, and one
        // for the rollback is not a request for a new run.
        const undo = { idempotencyKey: other.key, sourceAttemptId: ids.attempt };
        await nothingWritten(
          () =>
            t.raw.requestRun({
              request: undo,
              sourceRunId: ids.run,
              ids: m4aRunIdsOf(n + 2),
              authority: boundTo('request', other.key, undo, {
                sourceRunId: other.run,
                as: 'requester',
              }),
            }),
          null,
        );
        await nothingWritten(
          () =>
            t.raw.requestRun({
              request: { idempotencyKey: other.key },
              ids: m4aRunIdsOf(n + 2),
              authority: boundTo('request', other.key, undo, {
                sourceRunId: ids.run,
                as: 'requester',
              }),
            }),
          null,
        );
        const asked = await t.raw.requestRun({
          ...ask,
          authority: boundTo('request', ids.key, ask.request, { as: 'requester' }),
        });
        assert.equal(asked.replayed, false);

        // A decision: the authority of another decision of the same run (another key, a confirmation it did not
        // give, a rejection), and one for no command.
        const plan = asked.request.plan;
        t.clock.time = T0 + 2 * MIN;
        const approve = approval(n, plan.planHash, plan.binding.envelopeHash);
        for (const authority of [
          m4aAuthorityFor('approve', ids.run),
          boundTo('approve', ids.run, { ...approve, idempotencyKey: other.decisionKey }),
          boundTo('approve', ids.run, { ...approve, confirmSelfApproval: true }),
          boundTo('approve', ids.run, { ...approve, envelopeHash: plan.planHash }),
        ]) {
          await nothingWritten(
            () => t.raw.decide({ runId: ids.run, request: approve, authority }),
            ids.run,
          );
        }
        await t.raw.decide({
          runId: ids.run,
          request: approve,
          authority: boundTo('approve', ids.run, approve),
        });

        // A revocation and a resolution: the authority of another key, and one for no command.
        const revoke = {
          decision: 'revoke' as const,
          idempotencyKey: m4aTestId(n * 0x100 + 0xd1),
          approvalId: ids.approval,
        };
        for (const authority of [
          m4aAuthorityFor('revoke', ids.run),
          boundTo('revoke', ids.run, { ...revoke, idempotencyKey: m4aTestId(n * 0x100 + 0xd2) }),
        ]) {
          await nothingWritten(
            () => t.raw.requestRevoke({ runId: ids.run, request: revoke, authority }),
            ids.run,
          );
        }
        const resolve = {
          decision: 'resolve_no_effect' as const,
          idempotencyKey: m4aTestId(n * 0x100 + 0xd3),
          attemptId: ids.attempt,
          evidenceId: m4aTestId(n * 0x100 + 0xd4),
        };
        for (const authority of [
          m4aAuthorityFor('resolve', ids.run),
          boundTo('resolve', ids.run, { ...resolve, evidenceId: m4aTestId(n * 0x100 + 0xd5) }),
        ]) {
          await nothingWritten(
            () => t.raw.resolve({ runId: ids.run, request: resolve, authority }),
            ids.run,
          );
        }
        // What is no person's command takes no authority of a command: a cancel, and the owner's read of a lost attempt
        // (the first step of gathering evidence), each refused before anything is read or written.
        const cancelling = boundTo('cancel', ids.run, { request: 'cancel' });
        await nothingWritten(
          () => t.raw.cancel({ runId: ids.run, authority: cancelling }),
          ids.run,
        );
        await nothingWritten(
          () =>
            t.raw.readLost({
              runId: ids.run,
              authority: boundTo('resolve', ids.run, resolve),
            }),
          ids.run,
        );
        // The authority of exactly this revocation is taken.
        const revoked = await t.raw.requestRevoke({
          runId: ids.run,
          request: revoke,
          authority: boundTo('revoke', ids.run, revoke),
        });
        assert.equal(revoked.replayed, false);
      });
    });

    it('creates the run, its steps, its request and its audit together, and replays a key', async () => {
      await withSuite(make, {}, async (t) => {
        const { ids, runPlan, write } = await requested(t, 1);
        assert.equal(write.replayed, false);
        assert.equal(write.run.state, 'awaiting_approval');
        assert.equal(write.run.planHash, planHash(runPlan));
        assert.equal(write.run.requestedBy, REQUESTER.id);
        assert.deepEqual(write.request.requestedBy, REQUESTER);
        assert.equal((await t.runs.getSteps(ids.run)).length, 2);
        assert.deepEqual(await eventTypes(t, ids.run), ['run.created', 'run.request_approval']);
        assert.deepEqual(await actions(t), ['m4a.run.requested']);
        // The same key again, as a new request of the server with identifiers of its own: the first run, nothing new.
        const replay = await t.store.requestRun({
          request: { idempotencyKey: ids.key },
          ids: m4aRunIdsOf(0x99),
          authority: m4aAuthorityFor('request', ids.key, REQUESTER_SESSION, REQUESTER),
        });
        assert.equal(replay.replayed, true);
        assert.equal(replay.run.id, ids.run);
        assert.equal(await t.runs.getRun(m4aRunIdsOf(0x99).runId), null);
        assert.deepEqual(await actions(t), ['m4a.run.requested']);
        // The key with other content (a rollback of the attempt of that very run, so that it passes the check of its
        // source and reaches the key) is refused.
        await assert.rejects(
          t.store.requestRun({
            request: { idempotencyKey: ids.key, sourceAttemptId: ids.attempt },
            sourceRunId: ids.run,
            ids: m4aRunIdsOf(2),
            authority: m4aAuthorityFor('request', ids.key, REQUESTER_SESSION, REQUESTER),
          }),
          refusedWith('m4a_idempotency_mismatch'),
        );
        // The same key and content from another person is another request: refused, and nothing is replayed to them.
        await assert.rejects(
          t.store.requestRun({
            request: { idempotencyKey: ids.key },
            ids: m4aRunIdsOf(2),
            authority: m4aAuthorityFor('request', ids.key),
          }),
          refusedWith('m4a_idempotency_mismatch'),
        );
        assert.equal(await t.runs.getRun(m4aIds(2).run), null);
      });
    });

    it('plans only through the server’s planner: a plan it does not keep its rules for writes nothing', async () => {
      await withSuite(make, {}, async (t) => {
        const ids = m4aIds(3);
        const request = (): Promise<unknown> =>
          t.store.requestRun({
            request: { idempotencyKey: ids.key },
            ids: m4aRunIdsOf(3),
            authority: m4aAuthorityFor('request', ids.key, REQUESTER_SESSION, REQUESTER),
          });
        const tampered: readonly ((planned: M4aPlannedRun) => M4aPlannedRun)[] = [
          // The approval binds the plan hash: a run that is not that plan.
          (p) => ({ ...p, plan: { ...p.plan, planHash: 'a'.repeat(64) } }),
          (p) => ({ ...p, risk: 'low' }),
          (p) => ({ ...p, runPlan: { ...p.runPlan, workflowKey: 'test.workflow' } }),
          // The run locks are not covered by the plan hash: they must be exactly the locks of the steps.
          (p) => ({ ...p, runPlan: { ...p.runPlan, locks: [] } }),
          // Bound to identifiers other than the server's.
          (p) => ({
            ...p,
            plan: { ...p.plan, binding: { ...p.plan.binding, runId: m4aTestId(0x9902) } },
          }),
          (p) => ({
            ...p,
            plan: { ...p.plan, binding: { ...p.plan.binding, attemptId: m4aTestId(0x9903) } },
          }),
          // The evidence is the snapshot the planner read, with an ID of its own: never one of the run's.
          (p) => ({
            ...p,
            plan: { ...p.plan, binding: { ...p.plan.binding, evidenceId: m4aIds(3).run } },
          }),
        ];
        for (const tamper of tampered) {
          t.planner.tamper = tamper;
          await assert.rejects(request(), InvalidDataError);
        }
        // A plan for another installation than the slot that was locked says nothing about its guard.
        t.planner.tamper = (p) => ({
          ...p,
          plan: { ...p.plan, binding: { ...p.plan.binding, targetEpoch: 4 } },
        });
        await assert.rejects(request(), StateConflictError);
        t.planner.tamper = null;
        // The disabled build plans nothing, and nothing is ever created.
        t.planner.disabled = true;
        await assert.rejects(request(), refusedWith('m4a_disabled'));
        assert.equal(await t.runs.getRun(ids.run), null);
        assert.equal(await t.store.findRequest(ids.key), null);
        assert.deepEqual(await actions(t), []);
        t.planner.disabled = false;
        // Identifiers that are not three distinct canonical UUIDs are refused before anything is planned.
        const planned = t.planner.planned();
        await assert.rejects(
          t.store.requestRun({
            request: { idempotencyKey: ids.key },
            ids: { ...m4aRunIdsOf(3), approvalId: m4aRunIdsOf(3).runId },
            authority: m4aAuthorityFor('request', ids.key, REQUESTER_SESSION, REQUESTER),
          }),
          InvalidDataError,
        );
        assert.equal(t.planner.planned(), planned);
        const { write } = await requested(t, 3);
        assert.equal(write.replayed, false);
      });
    });

    it('rolls the whole request back when its audit fails, or a fault comes before the commit', async () => {
      let failing = true;
      let fault: string | null = null;
      await withSuite(
        make,
        {
          failAudit: () => failing,
          hooks: {
            beforeCommit: (operation) => {
              if (operation === fault) {
                throw new Error('the connection broke before the commit');
              }
            },
          },
        },
        async (t) => {
          const ids = m4aIds(4);
          await assert.rejects(requested(t, 4), M4aCommitUnknownError);
          assert.equal(await t.runs.getRun(ids.run), null);
          assert.equal(await t.store.findRequest(ids.key), null);
          failing = false;
          fault = 'requestRun';
          await assert.rejects(requested(t, 4), M4aCommitUnknownError);
          assert.equal(await t.runs.getRun(ids.run), null);
          assert.deepEqual(await actions(t), []);
          fault = null;
          const { write } = await requested(t, 4);
          assert.equal(write.replayed, false);
          assert.deepEqual(await eventTypes(t, ids.run), ['run.created', 'run.request_approval']);
        },
      );
    });

    it('keeps a commit whose answer was lost, and the repeat finds it', async () => {
      let fault: string | null = 'requestRun';
      await withSuite(
        make,
        {
          hooks: {
            afterCommit: (operation) => {
              if (operation === fault) {
                fault = null;
                throw new Error('the answer was lost after the commit');
              }
            },
          },
        },
        async (t) => {
          const ids = m4aIds(5);
          await assert.rejects(requested(t, 5), M4aCommitUnknownError);
          assert.equal((await t.runs.getRun(ids.run))?.state, 'awaiting_approval');
          const { write } = await requested(t, 5);
          assert.equal(write.replayed, true);
          assert.deepEqual(await actions(t), ['m4a.run.requested']);
        },
      );
    });

    it('moves the run with its decision, once, and the actor is the session’s user', async () => {
      let failing = false;
      await withSuite(make, { failAudit: () => failing }, async (t) => {
        const { ids, plan } = await requested(t, 6);
        const input = {
          runId: ids.run,
          request: approval(6, plan.planHash, plan.binding.envelopeHash),
          authority: m4aAuthorityFor('approve', ids.run),
        };
        t.clock.time = T0 + MIN;
        failing = true;
        await assert.rejects(t.store.decide(input), M4aCommitUnknownError);
        failing = false;
        assert.equal((await t.runs.getRun(ids.run))?.state, 'awaiting_approval');
        assert.equal(await t.store.getDecision(ids.run), null);
        const first = await t.store.decide(input);
        assert.equal(first.replayed, false);
        assert.equal(first.run.state, 'queued');
        assert.deepEqual(first.decision.decidedBy, OWNER);
        assert.equal(first.decision.stepUp, true);
        const again = await t.store.decide(input);
        assert.equal(again.replayed, true);
        assert.equal(again.run.state, 'queued');
        await assert.rejects(
          t.store.decide({
            ...input,
            request: approval(6, plan.planHash, plan.binding.envelopeHash, m4aTestId(0x9903)),
          }),
          refusedWith('m4a_decision_conflict'),
        );
        assert.deepEqual(await eventTypes(t, ids.run), [
          'run.created',
          'run.request_approval',
          'run.approve',
        ]);
        assert.deepEqual(await actions(t), ['m4a.run.requested', 'm4a.approval.granted']);
        await assertDense(t, ids.run);
      });
    });

    it('ends a rejected run as cancelled, with the audit of the rejection', async () => {
      await withSuite(make, {}, async (t) => {
        const { ids, plan } = await requested(t, 7);
        t.clock.time = T0 + MIN;
        const rejected = await t.store.decide({
          runId: ids.run,
          request: { decision: 'reject', idempotencyKey: ids.decisionKey, planHash: plan.planHash },
          authority: m4aAuthorityFor('reject', ids.run),
        });
        assert.equal(rejected.run.state, 'cancelled');
        assert.equal(rejected.run.finishedAt, T0 + MIN);
        assert.deepEqual(await actions(t), ['m4a.run.requested', 'm4a.approval.rejected']);
      });
    });

    it('holds a person’s transaction only on a sealed authority for it, of a live owner session, replays included', async () => {
      await withSuite(make, {}, async (t) => {
        const { ids, plan } = await requested(t, 21);
        const request = approval(21, plan.planHash, plan.binding.envelopeHash);
        const decide = (authority: M4aAuthority) =>
          t.store.decide({ runId: ids.run, request, authority });
        t.clock.time = T0 + MIN;
        const good = m4aAuthorityFor('approve', ids.run);
        // Built by the caller, or changed after it was sealed: not an authority.
        await assert.rejects(
          decide({ ...good, seal: '0'.repeat(64) }),
          authorityRefused('authority_unverified'),
        );
        await assert.rejects(
          decide({ ...good, seal: 'not a seal' }),
          authorityRefused('authority_unverified'),
        );
        await assert.rejects(
          decide({ ...good, userId: REQUESTER.id }),
          authorityRefused('authority_unverified'),
        );
        await assert.rejects(
          decide({ ...good, sessionEpoch: '2' }),
          authorityRefused('authority_unverified'),
        );
        // Sealed, but for another operation or another run.
        await assert.rejects(
          decide(m4aAuthorityFor('reject', ids.run)),
          authorityRefused('authority_mismatch'),
        );
        await assert.rejects(
          decide(m4aAuthorityFor('approve', m4aIds(22).run)),
          authorityRefused('authority_mismatch'),
        );
        // The session as it is now, inside the transaction: its stage, its expiry, its user and their epoch and role.
        const live = m4aSessionRow(OWNER_SESSION, OWNER);
        for (const [change, reason] of [
          [{ stage: 'password_verified' }, 'session_invalid'],
          [{ expiresAt: T0 + MIN }, 'session_invalid'],
          [{ absoluteExpiresAt: T0 + MIN }, 'session_invalid'],
          [{ userActive: false }, 'session_invalid'],
          [{ sameEpoch: false }, 'session_invalid'],
          [{ credentialEpoch: '2' }, 'session_invalid'],
          [{ role: 'operator' }, 'not_owner'],
          [{ elevatedUntil: null }, 'step_up_required'],
          [{ elevatedUntil: T0 + MIN }, 'step_up_required'],
        ] as const) {
          await t.sessions.put({ ...live, ...change });
          await assert.rejects(decide(good), authorityRefused(reason));
        }
        await t.sessions.remove(OWNER_SESSION);
        await assert.rejects(decide(good), authorityRefused('session_invalid'));
        assert.equal((await t.runs.getRun(ids.run))?.state, 'awaiting_approval');
        assert.equal(await t.store.getDecision(ids.run), null);
        assert.deepEqual(await actions(t), ['m4a.run.requested']);
        // A rejection needs no step-up; it is recorded that there was none.
        await t.sessions.put({ ...live, elevatedUntil: null });
        const rejected = await t.store.decide({
          runId: ids.run,
          request: { decision: 'reject', idempotencyKey: ids.decisionKey, planHash: plan.planHash },
          authority: m4aAuthorityFor('reject', ids.run),
        });
        assert.equal(rejected.decision.stepUp, false);
        // A replay needs the authority of the first, still live: after the session ended it is refused, not replayed.
        await t.sessions.remove(OWNER_SESSION);
        await assert.rejects(
          t.store.decide({
            runId: ids.run,
            request: {
              decision: 'reject',
              idempotencyKey: ids.decisionKey,
              planHash: plan.planHash,
            },
            authority: m4aAuthorityFor('reject', ids.run),
          }),
          authorityRefused('session_invalid'),
        );
        // A request and a cancel hold on the same rules.
        await t.sessions.put({ ...m4aSessionRow(REQUESTER_SESSION, REQUESTER), role: 'observer' });
        await assert.rejects(requested(t, 23), authorityRefused('not_owner'));
        assert.equal(await t.runs.getRun(m4aIds(23).run), null);
        await assert.rejects(
          t.store.cancel({ runId: ids.run, authority: m4aAuthorityFor('cancel', ids.run) }),
          authorityRefused('session_invalid'),
        );
      });
    });

    it('never lets a generic entry point create, move, claim or finish an M4a run', async () => {
      await withSuite(make, {}, async (t) => {
        const { runPlan } = m4aBoundPlan(8);
        await assert.rejects(
          t.runs.createRun({
            id: m4aIds(8).run,
            plan: runPlan,
            risk: 'high',
            requestedBy: null,
            now: T0,
          }),
          genericEntry,
        );
        const { ids, plan } = await requested(t, 9);
        for (const event of ['approve', 'reject', 'cancel'] as const) {
          await assert.rejects(t.runs.applyEvent(ids.run, event, { now: T0 }), genericEntry);
        }
        await assert.rejects(t.runs.requestCancel(ids.run, T0), genericEntry);
        await assert.rejects(t.runs.requestPause(ids.run, T0), genericEntry);
        t.clock.time = T0 + 2 * MIN;
        await t.store.decide({
          runId: ids.run,
          request: approval(9, plan.planHash, plan.binding.envelopeHash),
          authority: m4aAuthorityFor('approve', ids.run),
        });
        assert.equal(
          await t.runs.claimNext({ workerId: 'generic', now: T0 + 3 * MIN, leaseMs: LEASE }),
          null,
        );
        const claim = await claimed(t, T0 + 3 * MIN);
        await assert.rejects(
          t.runs.finishRun(claim, 'succeed', { now: T0 + 3 * MIN }),
          genericEntry,
        );
        await assert.rejects(t.runs.finishRun(claim, 'fail', { now: T0 + 3 * MIN }), genericEntry);
        // Nothing at all is appended to the timeline of an M4a run by a holder: not an M4a event, not a run event, not
        // a step or a lock event.
        for (const type of [
          'm4a.attempt.resolved',
          'run.succeed',
          'step.succeed',
          'locks.acquired',
        ] as const) {
          await assert.rejects(t.runs.appendEvent(claim, type, {}, T0 + 3 * MIN), genericEntry);
        }
        // A takeover by the generic loop never happens either, not even after the lease ran out.
        assert.equal(
          await t.runs.claimNext({
            workerId: 'generic',
            now: T0 + 3 * MIN + 2 * LEASE,
            leaseMs: LEASE,
          }),
          null,
        );
        assert.equal((await t.runs.getRun(ids.run))?.state, 'running');
      });
    });

    it('claims an approved run once, takes it over after its lease, and reserves under the live claim only', async () => {
      await withSuite(make, {}, async (t) => {
        const { ids } = await approved(t, 10);
        const first = await claimed(t, T0 + 3 * MIN);
        assert.equal(first.fence, 1);
        t.clock.time = T0 + 3 * MIN + 1;
        assert.equal(
          await t.store.claimNextM4a({ workerId: 'm4a-worker-b', leaseMs: LEASE }),
          null,
        );
        // A reservation by a worker that is not the holder writes nothing.
        await assert.rejects(
          t.store.reserveForExecution({
            claim: { ...first, workerId: 'm4a-worker-b' },
            actor: OWNER,
          }),
          FenceLostError,
        );
        // The lease ran out: the holder can no longer reserve, and another executor takes the run over.
        t.clock.time = T0 + 3 * MIN + LEASE;
        await assert.rejects(
          t.store.reserveForExecution({ claim: first, actor: OWNER }),
          FenceLostError,
        );
        const second = await claimed(t, T0 + 3 * MIN + LEASE, 'm4a-worker-b');
        assert.equal(second.fence, 2);
        await assert.rejects(
          t.store.reserveForExecution({ claim: first, actor: OWNER }),
          FenceLostError,
        );
        assert.equal(await t.store.getAttempt(ids.attempt), null);
        const reserved = await t.store.reserveForExecution({ claim: second, actor: OWNER });
        assert.equal(reserved.kind, 'reserved');
        const replay = await t.store.reserveForExecution({ claim: second, actor: OWNER });
        assert.equal(replay.kind, 'reserved');
        assert.equal(replay.replayed, true);
        assert.deepEqual(await actions(t), [
          'm4a.run.requested',
          'm4a.approval.granted',
          'm4a.attempt.reserved',
        ]);
        await assertDense(t, ids.run);
      });
    });

    it('lets a holder of an M4a run write only while its lease runs by the database’s clock, whatever time it says', async () => {
      await withSuite(make, {}, async (t) => {
        await approved(t, 24);
        const claim = await claimed(t, T0 + 3 * MIN);
        // A renewal counts from the database's clock, not from the earlier time the holder gives.
        t.clock.time = T0 + 5 * MIN;
        const renewed = await t.runs.renewLease(claim, { now: T0, leaseMs: LEASE });
        assert.equal(renewed.leaseExpiresAt, T0 + 5 * MIN + LEASE);
        // Every time a holder write keeps is the database's, read once in it: neither an earlier nor a later one it says.
        const begun = await t.runs.beginStep(claim, 0, { now: T0 });
        assert.equal(begun.startedAt, T0 + 5 * MIN);
        t.clock.time = T0 + 6 * MIN;
        // A step of an M4a run goes back, or fails, only with what the contract lists, and the store writes the text:
        // a free reason, a code of another list or a receiver's words are refused before anything is written.
        for (const reason of ['later', 'receiver printed: /etc/secret', '']) {
          await assert.rejects(
            t.runs.deferStep(claim, 0, { now: T0, reason }),
            (error: unknown) => {
              assert.ok(error instanceof InvalidDataError, String(error));
              assert.equal(error.message.includes('secret'), false, error.message);
              return true;
            },
          );
        }
        const deferred = await t.runs.deferStep(claim, 0, {
          now: T0 + 9 * HOUR,
          reason: 'window_closed',
        });
        assert.equal(deferred.state, 'pending');
        await t.runs.beginStep(claim, 0, { now: T0 + 9 * HOUR });
        // A code only a command answers with (before anything is written) is no failure of a step either.
        for (const code of [
          'test_failure',
          'M4A_DISABLED',
          'receiver printed: /etc/secret',
          'm4a_self_approval_unconfirmed',
        ]) {
          await assert.rejects(
            t.runs.failStep(claim, 0, { now: T0, code, message: 'a test failure' }),
            InvalidDataError,
          );
        }
        assert.equal((await t.runs.getSteps(claim.runId))[0]?.state, 'running');
        const failedAt = await t.runs.failStep(claim, 0, {
          now: T0 + 9 * HOUR,
          code: 'm4a_admission_refused',
          message: 'receiver printed: /etc/secret',
        });
        assert.equal(failedAt.finishedAt, T0 + 6 * MIN);
        assert.equal(failedAt.errorCode, 'm4a_admission_refused');
        assert.equal(failedAt.errorMessage, M4A_ERROR_MESSAGES.m4a_admission_refused);
        const timeline = await t.runs.listEvents(claim.runId, 0, 100);
        for (const type of ['step.start', 'step.defer', 'step.fail']) {
          const times = timeline.filter((event) => event.type === type).map((event) => event.at);
          assert.ok(times.length > 0, type);
          assert.ok(
            times.every((time) => time === T0 + 5 * MIN || time === T0 + 6 * MIN),
            `${type}: ${times.join(', ')}`,
          );
        }
        // A refusal of a holder write of an M4a run has a fixed text: no name of a worker the caller gave.
        await assert.rejects(
          t.runs.renewLease(
            { ...claim, workerId: 'worker <b>not-the-holder</b>' },
            { now: T0, leaseMs: LEASE },
          ),
          (error: unknown) => {
            assert.ok(error instanceof FenceLostError, String(error));
            assert.equal(error.message.includes('not-the-holder'), false, error.message);
            return true;
          },
        );
        // At the exact deadline the lease has run out: no renewal, no lock, no step, whatever time the holder says.
        t.clock.time = T0 + 5 * MIN + LEASE;
        const before = T0 + 5 * MIN + LEASE - 1;
        await assert.rejects(
          t.runs.renewLease(claim, { now: before, leaseMs: LEASE }),
          FenceLostError,
        );
        await assert.rejects(
          t.runs.acquireLocks(claim, { now: before, ttlMs: LEASE }),
          FenceLostError,
        );
        await assert.rejects(
          t.runs.checkpointStep(claim, 0, { now: before, output: null, undo: [] }),
          FenceLostError,
        );
        await assert.rejects(
          t.runs.deferStep(claim, 0, { now: before, reason: 'later' }),
          FenceLostError,
        );
        await assert.rejects(t.store.reserveForExecution({ claim, actor: OWNER }), FenceLostError);
      });
    });

    it('fails the run without an attempt when the approval lapsed before the reservation', async () => {
      await withSuite(make, {}, async (t) => {
        const { ids } = await approved(t, 11);
        const claim = await claimed(t, T0 + 30 * MIN);
        const got = await t.store.reserveForExecution({ claim, actor: OWNER });
        assert.equal(got.kind, 'approval_unusable');
        assert.equal(got.run.state, 'failed');
        assert.equal(await t.store.getAttempt(ids.attempt), null);
        assert.deepEqual(await t.runs.listLocks(), []);
      });
    });

    it('settles a verified success with the run, its locks and the guard, and replays an unknown commit', async () => {
      let fault: string | null = null;
      await withSuite(
        make,
        {
          hooks: {
            afterCommit: (operation) => {
              if (operation === fault) {
                fault = null;
                throw new Error('the answer was lost after the commit');
              }
            },
          },
        },
        async (t) => {
          const { ids, claim, sendToken } = await sent(t, 12);
          const { terminal, succeeded } = await checkpointed(t, 12, claim);
          await recorded(t, 12, claim, sendToken, terminal as unknown as JsonValue);
          t.clock.time = T0 + 5 * MIN;
          fault = 'settle';
          await assert.rejects(
            t.store.settle({ claim, outcome: succeeded, sendToken }),
            M4aCommitUnknownError,
          );
          const again = await t.store.settle({ claim, outcome: succeeded, sendToken });
          assert.equal(again.replayed, true);
          assert.equal(again.run.state, 'succeeded');
          assert.equal(again.attempt.release !== null, true);
          // The outcome stands: a later `lost` is refused, by this holder or anyone.
          await assert.rejects(
            t.store.settle({ claim, outcome: lostOutcome(12), sendToken }),
            StateConflictError,
          );
          assert.deepEqual(await t.runs.listLocks(), []);
          const run = await t.runs.getRun(ids.run);
          assert.equal(run?.workerId, null);
          assert.equal(run.leaseExpiresAt, null);
          assert.equal((await eventTypes(t, ids.run)).at(-1), 'm4a.attempt.resolved');
          await assertDense(t, ids.run);
        },
      );
    });

    it('settles nothing on the hold of the send before its winner recorded what the send did, not even lost', async () => {
      await withSuite(make, {}, async (t) => {
        const { ids, claim, sendToken } = await sent(t, 25);
        const { terminal, succeeded } = await checkpointed(t, 25, claim);
        // A second call of the same hold loses the claim; it does not know what the winner's send did, and the
        // winner may still wait for its answer: whatever it settles is refused, `lost` too, and nothing is written.
        assert.deepEqual(
          (await t.store.claimDispatch(m4aClaimOf(25, T0 + 4 * MIN, { fence: claim.fence }))).kind,
          'not_owner',
        );
        t.clock.time = T0 + 5 * MIN;
        for (const outcome of [lostOutcome(25), succeeded]) {
          await assert.rejects(t.store.settle({ claim, outcome }), StateConflictError);
          await assert.rejects(t.store.settle({ claim, outcome, sendToken }), StateConflictError);
        }
        assert.equal((await t.store.getAttempt(ids.attempt))?.outcome, null);
        assert.equal((await t.runs.getRun(ids.run))?.state, 'running');
        // The winner records the answer that came back, and settles on exactly that answer.
        await recorded(t, 25, claim, sendToken, terminal as unknown as JsonValue);
        await assert.rejects(
          t.store.settle({
            claim,
            outcome: {
              ...succeeded,
              terminal: m4aTerminalOf(25, 'created', T0 + 3 * MIN + 2, 99, {
                envelopeHash: m4aBoundPlan(25).plan.binding.envelopeHash,
              }),
            },
            sendToken,
          }),
          StateConflictError,
        );
        const done = await t.store.settle({ claim, outcome: succeeded, sendToken });
        assert.equal(done.run.state, 'succeeded');
      });
    });

    it('settles on the winning hold only with the winner’s send token, even after the winner recorded its result', async () => {
      await withSuite(make, {}, async (t) => {
        const { ids, claim, sendToken } = await sent(t, 30);
        const { terminal, succeeded } = await checkpointed(t, 30, claim);
        // A second call of the same hold loses the claim: it has the same claim, and no token.
        assert.equal(
          (await t.store.claimDispatch(m4aClaimOf(30, T0 + 4 * MIN, { fence: claim.fence }))).kind,
          'not_owner',
        );
        // The winner records what came back; the loser runs between that record and the winner's settlement.
        await recorded(t, 30, claim, sendToken, terminal as unknown as JsonValue);
        t.clock.time = T0 + 5 * MIN;
        for (const token of [undefined, null, m4aTestId(0x7778)]) {
          for (const outcome of [lostOutcome(30), succeeded]) {
            await assert.rejects(
              t.store.settle({
                claim,
                outcome,
                ...(token === undefined ? {} : { sendToken: token }),
              }),
              StateConflictError,
            );
          }
        }
        assert.equal((await t.store.getAttempt(ids.attempt))?.outcome, null);
        assert.equal((await t.runs.getRun(ids.run))?.state, 'running');
        // The winner settles on what it recorded.
        const done = await t.store.settle({ claim, outcome: succeeded, sendToken });
        assert.equal(done.run.state, 'succeeded');
        // The loser is not told that it settled, not even as a replay of the winner's outcome; the winner is.
        await assert.rejects(t.store.settle({ claim, outcome: succeeded }), StateConflictError);
        assert.equal(
          (await t.store.settle({ claim, outcome: succeeded, sendToken })).replayed,
          true,
        );
      });
    });

    it('settles after a takeover only as lost unless the winner recorded the answer, and never for the old holder', async () => {
      await withSuite(make, {}, async (t) => {
        const { ids, claim } = await sent(t, 13);
        const later = T0 + 3 * MIN + LEASE;
        const second = await claimed(t, later, 'm4a-worker-b');
        // The new holder checkpoints the receiver's terminal answer with the send step, observes the slot owned by the
        // attempt and checks the verification in: everything a success needs but the winner's record of the send. No
        // checkpoint of a holder is an answer of the receiver, so the success is refused (run 29 below is the same run
        // with that record, and succeeds).
        const { terminal, succeeded } = await checkpointed(t, 13, second, later + 1);
        await assert.rejects(t.store.settle({ claim, outcome: lostOutcome(13) }), FenceLostError);
        await assert.rejects(
          t.store.settle({ claim: second, outcome: succeeded }),
          StateConflictError,
        );
        assert.equal((await t.store.getAttempt(ids.attempt))?.outcome, null);
        // Nor can it write the winner's result: it has no token of a claim it won.
        assert.deepEqual(
          await t.store.recordSendResult({
            runId: ids.run,
            attemptId: ids.attempt,
            fence: second.fence,
            sendToken: m4aTestId(0x7779),
            answer: terminal as unknown as JsonValue,
          }),
          { kind: 'not_owner' },
        );
        const lost = await t.store.settle({ claim: second, outcome: lostOutcome(13) });
        assert.equal(lost.run.state, 'awaiting_input');
        assert.equal(lost.run.waiting, M4A_LOST_WAITING);
        assert.equal(lost.attempt.release, null);
        await assert.rejects(
          t.store.cancel({ runId: ids.run, authority: m4aAuthorityFor('cancel', ids.run) }),
          refusedWith('m4a_guard_held'),
        );
      });
    });

    it('settles a success after a takeover on the answer the winner recorded, and the rest the new holder did', async () => {
      await withSuite(make, {}, async (t) => {
        const { ids, claim, sendToken } = await sent(t, 29);
        // The same run as run 13 above, but the winner recorded the receiver's answer while its lease ran.
        t.clock.time = T0 + 3 * MIN + 2;
        await recorded(t, 29, claim, sendToken, terminalOf(29) as unknown as JsonValue);
        const later = T0 + 3 * MIN + LEASE;
        const second = await claimed(t, later, 'm4a-worker-b');
        const { succeeded } = await checkpointed(t, 29, second, later + 1);
        const done = await t.store.settle({ claim: second, outcome: succeeded });
        assert.equal(done.run.state, 'succeeded');
        assert.equal((await t.store.getAttempt(ids.attempt))?.outcome?.outcome, 'succeeded');
      });
    });

    it('fails a step only with a code of the contract and its fixed text', async () => {
      await withSuite(make, {}, async (t) => {
        const { ids, claim, sendToken } = await sent(t, 26);
        await recorded(t, 26, claim, sendToken, null);
        t.clock.time = T0 + 4 * MIN;
        await t.runs.beginStep(claim, 0, { now: T0 + 4 * MIN });
        await assert.rejects(
          t.store.settle({
            claim,
            outcome: lostOutcome(26),
            failedStep: { index: 0, code: 'receiver printed: /etc/secret' as never },
            sendToken,
          }),
          InvalidDataError,
        );
        // A code of the contract that only a command answers with, before anything is written, fails no step.
        const events = await eventTypes(t, ids.run);
        await assert.rejects(
          t.store.settle({
            claim,
            outcome: lostOutcome(26),
            failedStep: { index: 0, code: 'm4a_self_approval_unconfirmed' as never },
            sendToken,
          }),
          InvalidDataError,
        );
        assert.deepEqual(await eventTypes(t, ids.run), events);
        assert.equal((await t.runs.getSteps(ids.run))[0]?.state, 'running');
        assert.equal((await t.store.getAttempt(ids.attempt))?.outcome?.outcome ?? null, null);
        const lost = await t.store.settle({
          claim,
          outcome: lostOutcome(26),
          failedStep: { index: 0, code: 'm4a_commit_unknown' },
          sendToken,
        });
        assert.equal(lost.run.state, 'awaiting_input');
        const [step] = await t.runs.getSteps(ids.run);
        assert.equal(step?.state, 'failed');
        assert.equal(step.errorCode, 'm4a_commit_unknown');
        assert.equal(step.errorMessage, M4A_ERROR_MESSAGES.m4a_commit_unknown);
      });
    });

    it('cancels at once while nothing was or can be sent, and only asks once a send was possible', async () => {
      let failing = false;
      await withSuite(make, { failAudit: () => failing }, async (t) => {
        // Awaiting approval: cancelled, with the audit of the request.
        const a = await requested(t, 14);
        const cancelA = { runId: a.ids.run, authority: m4aAuthorityFor('cancel', a.ids.run) };
        failing = true;
        await assert.rejects(t.store.cancel(cancelA), M4aCommitUnknownError);
        failing = false;
        assert.equal((await t.runs.getRun(a.ids.run))?.cancelRequestedAt, null);
        const cancelled = await t.store.cancel(cancelA);
        assert.equal(cancelled.kind, 'cancelled');
        assert.equal(cancelled.run.state, 'cancelled');

        // Held, reserved and not sent: the send is closed in the same transaction, the guard released.
        const b = await approved(t, 15);
        const claim = await claimed(t, T0 + 3 * MIN);
        await t.store.reserveForExecution({ claim, actor: OWNER });
        const closed = await t.store.cancel({
          runId: b.ids.run,
          authority: m4aAuthorityFor('cancel', b.ids.run),
        });
        assert.equal(closed.kind, 'cancelled');
        assert.equal(closed.attempt?.outcome?.failure, 'cancelled_before_send');
        assert.notEqual(closed.attempt.release, null);
        assert.deepEqual(
          (
            await t.store.claimDispatch(
              m4aClaimOf(15, T0 + 3 * MIN + 1, {
                fence: claim.fence,
                envelopeHash: b.plan.binding.envelopeHash,
              }),
            )
          ).kind,
          'not_owner',
        );
        await assert.rejects(t.store.reserveForExecution({ claim, actor: OWNER }), FenceLostError);
        assert.deepEqual(await t.runs.listLocks(), []);

        // Sent: only a request; a later lost outcome keeps it and parks the run for a person.
        const c = await sent(t, 16);
        const cancelC = { runId: c.ids.run, authority: m4aAuthorityFor('cancel', c.ids.run) };
        const asked = await t.store.cancel(cancelC);
        assert.equal(asked.kind, 'requested');
        assert.notEqual(asked.run.cancelRequestedAt, null);
        assert.equal(asked.run.state, 'running');
        const repeat = await t.store.cancel(cancelC);
        assert.equal(repeat.kind, 'requested');
        // A pending cancel never makes the caller's `cancelled_before_send` true after a send.
        await recorded(t, 16, c.claim, c.sendToken, null);
        await assert.rejects(
          t.store.settle({
            claim: c.claim,
            outcome: {
              ...lostOutcome(16),
              outcome: 'failed',
              failure: 'cancelled_before_send',
              uncertainty: null,
            },
            sendToken: c.sendToken,
          }),
          (error: unknown) =>
            error instanceof InvalidDataError || error instanceof StateConflictError,
        );
        const lost = await t.store.settle({
          claim: c.claim,
          outcome: lostOutcome(16),
          sendToken: c.sendToken,
        });
        assert.equal(lost.run.state, 'awaiting_input');
        assert.notEqual(lost.run.cancelRequestedAt, null);
        const cancels = (await actions(t)).filter(
          (action) => action === 'm4a.run.cancel_requested',
        );
        assert.equal(cancels.length, 3);
      });
    });

    it('names the audit entry of a cancel in the event of its request', async () => {
      await withSuite(make, {}, async (t) => {
        const { ids } = await requested(t, 27);
        t.clock.time = T0 + MIN;
        await t.store.cancel({ runId: ids.run, authority: m4aAuthorityFor('cancel', ids.run) });
        const audit = await t.audit();
        const entry = audit.find((seen) => seen.action === 'm4a.run.cancel_requested');
        assert.ok(entry !== undefined);
        const event = (await t.runs.listEvents(ids.run, 0, 100)).find(
          (seen) => seen.type === 'run.cancel_requested',
        );
        assert.deepEqual(event?.data, { auditSeq: entry.seq });
      });
    });

    it('ends a run cancelled only for a cancel it keeps, never on the caller’s word', async () => {
      await withSuite(make, {}, async (t) => {
        const { ids, plan } = await approved(t, 28);
        const claim = await claimed(t, T0 + 3 * MIN);
        await t.store.reserveForExecution({ claim, actor: OWNER });
        const transition = m4aClaimOf(28, T0 + 3 * MIN, {
          fence: claim.fence,
          envelopeHash: plan.binding.envelopeHash,
        });
        assert.equal((await t.store.abandonDispatch(transition)).kind, 'abandoned');
        await assert.rejects(
          t.store.settle({
            claim,
            outcome: {
              ...lostOutcome(28),
              outcome: 'failed',
              failure: 'cancelled_before_send',
              uncertainty: null,
            },
          }),
          StateConflictError,
        );
        assert.equal((await t.store.getAttempt(ids.attempt))?.outcome, null);
      });
    });

    it('carries a cancel out at the next M4a claim when nobody held the run live', async () => {
      await withSuite(make, {}, async (t) => {
        const { ids } = await approved(t, 17);
        const claim = await claimed(t, T0 + 3 * MIN);
        await t.store.reserveForExecution({ claim, actor: OWNER });
        // The lease ran out with the attempt reserved: no abandonment can be made for its holder now.
        t.clock.time = T0 + 3 * MIN + LEASE;
        const asked = await t.store.cancel({
          runId: ids.run,
          authority: m4aAuthorityFor('cancel', ids.run),
        });
        assert.equal(asked.kind, 'requested');
        t.clock.time = T0 + 3 * MIN + LEASE + 1;
        const got = await t.store.claimNextM4a({ workerId: 'm4a-worker-b', leaseMs: LEASE });
        assert.equal(got?.kind, 'cancelled');
        assert.equal(got.run.state, 'cancelled');
        assert.equal(got.attempt?.outcome?.failure, 'cancelled_before_send');
        await assertDense(t, ids.run);
      });
    });

    it('cancels an approved rollback that was never reserved, through the edge only M4a takes', async () => {
      await withSuite(make, {}, async (t) => {
        // A rollback of an attempt that does not exist is refused, writing nothing.
        await assert.rejects(
          requested(t, 18, 'rollback', { run: m4aIds(17).run, attempt: m4aTestId(0x7777) }),
          refusedWith('m4a_rollback_unavailable'),
        );
        assert.equal(await t.runs.getRun(m4aIds(18).run), null);
        // The source: a verified apply.
        const { ids: source, claim, sendToken } = await sent(t, 19);
        const { terminal, succeeded } = await checkpointed(t, 19, claim);
        await recorded(t, 19, claim, sendToken, terminal as unknown as JsonValue);
        t.clock.time = T0 + 5 * MIN;
        await t.store.settle({ claim, outcome: succeeded, sendToken });
        const r = await requested(t, 20, 'rollback', source, T0 + 5 * MIN + 1);
        t.clock.time = T0 + 6 * MIN;
        const decided = await t.store.decide({
          runId: r.ids.run,
          request: approval(20, r.plan.planHash, r.plan.binding.envelopeHash),
          authority: m4aAuthorityFor('approve', r.ids.run),
        });
        assert.equal(decided.run.state, 'rollback_requested');
        await assert.rejects(
          t.runs.applyEvent(r.ids.run, 'cancel', { now: T0 + 6 * MIN }),
          genericEntry,
        );
        assert.equal(
          await t.runs.claimNext({ workerId: 'generic', now: T0 + 7 * MIN, leaseMs: LEASE }),
          null,
        );
        const rollbackClaim = await claimed(t, T0 + 7 * MIN);
        assert.equal((await t.runs.getRun(rollbackClaim.runId))?.state, 'rolling_back');
        const cancelled = await t.store.cancel({
          runId: r.ids.run,
          authority: m4aAuthorityFor('cancel', r.ids.run),
        });
        assert.equal(cancelled.kind, 'cancelled');
        assert.equal(cancelled.run.state, 'cancelled');
        assert.equal(await t.store.getAttempt(r.ids.attempt), null);
      });
    });

    it('undoes only the attempt of the run the rollback is asked for, on its first request and on a repeat', async () => {
      await withSuite(make, {}, async (t) => {
        // The source: a verified apply (run 0xa0); another run of the same person, still waiting (0xa1).
        const { ids: source, claim, sendToken } = await sent(t, 0xa0);
        const { terminal, succeeded } = await checkpointed(t, 0xa0, claim);
        await recorded(t, 0xa0, claim, sendToken, terminal as unknown as JsonValue);
        t.clock.time = T0 + 5 * MIN;
        await t.store.settle({ claim, outcome: succeeded, sendToken });
        const other = await requested(t, 0xa1, 'apply', null, T0 + 5 * MIN);
        const n = 0xa2;
        const key = m4aIds(n).key;
        const ask = (sourceRunId: unknown): Promise<unknown> =>
          t.store.requestRun({
            request: { idempotencyKey: key, sourceAttemptId: source.attempt },
            sourceRunId: sourceRunId as string,
            ids: m4aRunIdsOf(n),
            authority: m4aAuthorityFor('request', key, REQUESTER_SESSION, REQUESTER),
          });
        t.clock.time = T0 + 5 * MIN + 1;
        const audit = await actions(t);
        const planned = t.planner.planned();
        // The attempt of one run, asked for through another run (an existing one, or one that does not exist): refused
        // under the locks of the transaction, and nothing is planned or written.
        for (const runId of [other.ids.run, m4aTestId(0x7778)]) {
          await assert.rejects(ask(runId), (error: unknown) => {
            assert.ok(error instanceof M4aRefusedError, String(error));
            assert.equal(error.code, 'm4a_rollback_unavailable');
            assert.deepEqual(error.details, { reason: 'source_not_succeeded' });
            return true;
          });
        }
        // No run at all, or not an ID: refused before anything is read.
        await assert.rejects(ask(undefined), InvalidDataError);
        await assert.rejects(ask('not-a-run'), InvalidDataError);
        // A new run names no run to undo.
        await assert.rejects(
          t.store.requestRun({
            request: { idempotencyKey: m4aIds(0xa3).key },
            sourceRunId: source.run,
            ids: m4aRunIdsOf(0xa3),
            authority: m4aAuthorityFor('request', m4aIds(0xa3).key, REQUESTER_SESSION, REQUESTER),
          }),
          InvalidDataError,
        );
        assert.equal(t.planner.planned(), planned);
        assert.equal(await t.runs.getRun(m4aIds(n).run), null);
        assert.equal(await t.store.findRequest(key), null);
        assert.deepEqual(await actions(t), audit);
        // Through its own run it is the rollback; a repeat through another run is refused too, and replays nothing.
        const first = (await ask(source.run)) as { readonly replayed: boolean };
        assert.equal(first.replayed, false);
        const recordedAudit = await actions(t);
        await assert.rejects(ask(other.ids.run), refusedWith('m4a_rollback_unavailable'));
        assert.deepEqual(await actions(t), recordedAudit);
        const again = (await ask(source.run)) as { readonly replayed: boolean };
        assert.equal(again.replayed, true);
        assert.deepEqual(await actions(t), recordedAudit);
      });
    });

    describe('what a holder reads and observes (slice 4b)', () => {
      it('writes only an observation the trusted receiver adapter sealed, field for field', async () => {
        await withSuite(make, {}, async (t) => {
          const { ids, claim } = await sent(t, 40);
          t.clock.time = T0 + 4 * MIN;
          const look = verifiedLook(40, T0 + 4 * MIN);
          const sealed = issued(40, look);
          const forged: unknown[] = [
            // No seal at all: findings a caller made up, the ones a step checkpoint could carry.
            look,
            { ...look, seal: '0'.repeat(64) },
            // The seal of the adapter over other findings: a proof of no late writer it never saw.
            { ...sealed, noLateWriter: 'not_proven' },
            {
              ...issued(40, { ...look, noLateWriter: 'not_proven' }),
              noLateWriter: 'proven',
            },
            { ...issued(40, { ...look, ledger: 'missing' }), ledger: 'consistent' },
            { ...sealed, observedAt: T0 + 4 * MIN - 1 },
            // The envelope the look was made for is sealed too, and no other can be put in its place.
            { ...issued(40, look, 'e'.repeat(64)), envelopeHash: sealed.envelopeHash },
            Object.fromEntries(Object.entries(sealed).filter(([key]) => key !== 'envelopeHash')),
            // A field more, or one fewer, than the adapter sealed.
            { ...sealed, extra: true },
            Object.fromEntries(Object.entries(sealed).filter(([key]) => key !== 'ledger')),
            null,
            'sealed',
          ];
          for (const observation of forged) {
            await assert.rejects(
              t.store.recordHeldObservation({ claim, observation: observation as never }),
              InvalidDataError,
              JSON.stringify(observation),
            );
          }
          assert.deepEqual(await t.store.listObservations(ids.run), []);
          // The product surface has no writer of an observation with the findings a caller gives.
          const raw = (t.store as unknown as Record<string, unknown>)['recordObservation'];
          if (typeof raw === 'function') {
            await assert.rejects(
              (raw as (input: unknown) => Promise<unknown>).call(t.store, look),
              genericEntry,
            );
          }
          assert.deepEqual(await t.store.listObservations(ids.run), []);
          // What the adapter sealed is written once; the same again is a replay of that record, never dated again.
          const first = await t.store.recordHeldObservation({ claim, observation: sealed });
          assert.equal(first.replayed, false);
          assert.equal(first.record.noLateWriter, 'proven');
          t.clock.time = T0 + 4 * MIN + 5;
          const again = await t.store.recordHeldObservation({ claim, observation: sealed });
          assert.deepEqual(again, { record: first.record, replayed: true });
          // Another look under the same ID is not a replay.
          await assert.rejects(
            t.store.recordHeldObservation({
              claim,
              observation: issued(40, { ...look, observedAt: T0 + 4 * MIN + 1 }),
            }),
            StateConflictError,
          );
          assert.equal((await t.store.listObservations(ids.run)).length, 1);
        });
      });

      it('writes only the verification of the attempt of its own run, under its live hold', async () => {
        await withSuite(make, {}, async (t) => {
          const { ids, claim } = await sent(t, 41);
          t.clock.time = T0 + 4 * MIN;
          const at = T0 + 4 * MIN;
          const other = m4aIds(42);
          const refusedLooks: [Partial<NewM4aObservation>, string][] = [
            [{ runId: other.run }, 'another run'],
            [{ attemptId: null }, 'no attempt'],
            [{ attemptId: other.attempt }, 'another attempt'],
            [{ purpose: 'verify_rollback' }, 'the other direction'],
            [{ purpose: 'inspect' }, 'a look in general'],
            [{ purpose: 'reconcile' }, 'a reconcile'],
            [{ targetEpoch: 4 }, 'another installation'],
            [{ targetAlias: 'lab-two' }, 'another target'],
            [{ observedAt: at + 1 }, 'a look after now'],
          ];
          for (const [extra, label] of refusedLooks) {
            await assert.rejects(
              t.store.recordHeldObservation({
                claim,
                observation: issued(41, verifiedLook(41, at, extra)),
              }),
              InvalidDataError,
              label,
            );
          }
          // Sealed by the adapter, but for another envelope than the binding of the run under its lock.
          await assert.rejects(
            t.store.recordHeldObservation({
              claim,
              observation: issued(41, verifiedLook(41, at), 'e'.repeat(64)),
            }),
            InvalidDataError,
            'another envelope',
          );
          const sealed = issued(41, verifiedLook(41, at));
          for (const stale of [
            { ...claim, fence: claim.fence + 1 },
            { ...claim, workerId: 'm4a-worker-b' },
          ]) {
            await assert.rejects(
              t.store.recordHeldObservation({ claim: stale, observation: sealed }),
              FenceLostError,
            );
          }
          // At the exact deadline of the lease the hold has run out, whatever the look says.
          t.clock.time = T0 + 3 * MIN + LEASE;
          await assert.rejects(
            t.store.recordHeldObservation({ claim, observation: sealed }),
            FenceLostError,
          );
          assert.deepEqual(await t.store.listObservations(ids.run), []);
        });
      });

      it('reads the run, its records, the guard and the latest look at the physical slot together, for its holder only', async () => {
        await withSuite(make, {}, async (t) => {
          await approved(t, 43);
          const claim = await claimed(t, T0 + 3 * MIN);
          t.clock.time = T0 + 3 * MIN;
          const before = await t.store.readExecution({ claim });
          assert.equal(before.now, T0 + 3 * MIN);
          assert.equal(before.run.id, m4aIds(43).run);
          assert.equal(before.request.attemptId, m4aIds(43).attempt);
          assert.equal(before.decision?.decision, 'approved');
          assert.equal(before.revocation, null);
          assert.equal(before.attempt, null);
          assert.equal(before.slotObservation, null);
          assert.equal(before.slotObservationCurrent, true);
          assert.equal(before.slotLatestObservedAt, null);
          await t.store.reserveForExecution({ claim, actor: OWNER });
          t.clock.time = T0 + 3 * MIN + 1;
          const reserved = await t.store.readExecution({ claim });
          assert.ok(reserved.attempt !== null);
          assert.equal(reserved.attempt.attemptId, m4aIds(43).attempt);
          assert.equal(reserved.attempt.dispatch, null);
          assert.equal(reserved.slotHead?.attemptId, m4aIds(43).attempt);
          // Not the holder: a stale fence, another worker, the exact deadline of the lease.
          for (const stale of [
            { ...claim, fence: claim.fence + 1 },
            { ...claim, workerId: 'm4a-worker-b' },
          ]) {
            await assert.rejects(t.store.readExecution({ claim: stale }), FenceLostError);
          }
          t.clock.time = T0 + 3 * MIN + LEASE;
          await assert.rejects(t.store.readExecution({ claim }), FenceLostError);
        });
      });

      it('reads the latest look at the physical slot whatever run made it', async () => {
        await withSuite(make, {}, async (t) => {
          const { ids: source, claim, sendToken } = await sent(t, 44);
          const { terminal, succeeded } = await checkpointed(t, 44, claim);
          const [look] = await t.store.listObservations(source.run);
          assert.ok(look !== undefined);
          const mine = await t.store.readExecution({ claim });
          assert.deepEqual(mine.slotObservation, look);
          assert.equal(mine.slotObservationCurrent, true);
          await recorded(t, 44, claim, sendToken, terminal as unknown as JsonValue);
          t.clock.time = T0 + 5 * MIN;
          await t.store.settle({ claim, outcome: succeeded, sendToken });
          // The rollback of that create is another run on the same physical slot: its holder reads the look of the create.
          const r = await requested(t, 45, 'rollback', source, T0 + 5 * MIN + 1);
          t.clock.time = T0 + 6 * MIN;
          await t.store.decide({
            runId: r.ids.run,
            request: approval(45, r.plan.planHash, r.plan.binding.envelopeHash),
            authority: m4aAuthorityFor('approve', r.ids.run),
          });
          const rollbackClaim = await claimed(t, T0 + 7 * MIN);
          assert.equal(rollbackClaim.runId, r.ids.run);
          const theirs = await t.store.readExecution({ claim: rollbackClaim });
          assert.equal(theirs.request.runId, r.ids.run);
          assert.deepEqual(theirs.slotObservation, look);
          assert.equal(theirs.attempt, null);
          // The holder of the create has let go: it reads nothing any more.
          await assert.rejects(t.store.readExecution({ claim }), FenceLostError);
        });
      });

      it('settles a partial rollback only on the newest current look it names, with exactly what that look leaves open', async () => {
        await withSuite(make, {}, async (t) => {
          // The source: a verified apply of the marker.
          const { ids: source, claim, sendToken } = await sent(t, 47);
          const { terminal, succeeded } = await checkpointed(t, 47, claim);
          await recorded(t, 47, claim, sendToken, terminal as unknown as JsonValue);
          t.clock.time = T0 + 5 * MIN;
          await t.store.settle({ claim, outcome: succeeded, sendToken });
          // Its rollback, reserved, sent and answered terminal, both steps checkpointed.
          const r = await requested(t, 48, 'rollback', source, T0 + 5 * MIN + 1);
          t.clock.time = T0 + 6 * MIN;
          await t.store.decide({
            runId: r.ids.run,
            request: approval(48, r.plan.planHash, r.plan.binding.envelopeHash),
            authority: m4aAuthorityFor('approve', r.ids.run),
          });
          const held = await claimed(t, T0 + 7 * MIN);
          assert.equal(
            (await t.store.reserveForExecution({ claim: held, actor: OWNER })).kind,
            'reserved',
          );
          t.clock.time = T0 + 7 * MIN + 1;
          const won = await t.store.claimDispatch(
            m4aClaimOf(48, T0 + 7 * MIN + 1, {
              fence: held.fence,
              envelopeHash: r.plan.binding.envelopeHash,
            }),
          );
          assert.equal(won.kind, 'claimed');
          const removed = m4aTerminalOf(48, 'removed', T0 + 7 * MIN + 2, 60, {
            envelopeHash: r.plan.binding.envelopeHash,
          });
          await recorded(t, 48, held, won.sendToken, removed as unknown as JsonValue);
          const at = T0 + 8 * MIN;
          t.clock.time = at;
          for (const index of [0, 1]) {
            await t.runs.beginStep(held, index, { now: at });
            await t.runs.checkpointStep(held, index, { now: at, output: { index }, undo: [] });
          }
          // Look A: the marker is still there. Look B, a second later: the slot is empty, an unrelated entry changed.
          const lookOf = (id: number, when: number, extra: Partial<NewM4aObservation>) =>
            issued(
              48,
              verifiedLook(48, when, {
                observationId: m4aTestId(48 * 0x100 + id),
                purpose: 'verify_rollback',
                ...extra,
              }),
              r.plan.binding.envelopeHash,
            );
          const a = await t.store.recordHeldObservation({
            claim: held,
            observation: lookOf(0x51, at, {
              slot: 'present_owned',
              ownerAttemptId: source.attempt,
            }),
          });
          t.clock.time = at + SEC;
          const b = await t.store.recordHeldObservation({
            claim: held,
            observation: lookOf(0x52, at + SEC, {
              slot: 'absent',
              ownerAttemptId: null,
              unrelatedEntries: 'changed',
            }),
          });
          t.clock.time = at + 2 * SEC;
          const partial = (unverified: NewM4aOutcome['unverified']): NewM4aOutcome => ({
            attemptId: r.ids.attempt,
            outcome: 'rollback_partial',
            failure: null,
            uncertainty: null,
            unverified,
            verifiedByObservationId: null,
            confirmation: null,
            terminal: removed,
          });
          const fromA = partial(['slot_absent', 'guard_retained']);
          const fromB = partial(['unrelated_entries_unchanged']);
          const before = { events: await eventTypes(t, r.ids.run), audit: await actions(t) };
          const refusals: [
            string,
            Parameters<typeof t.store.settle>[0],
            (error: unknown) => boolean,
          ][] = [
            // The list of A, on A: an older look the newer B refutes.
            [
              'a stale basis',
              {
                claim: held,
                sendToken: won.sendToken,
                outcome: fromA,
                basisObservationId: a.record.observationId,
              },
              (error) => error instanceof StateConflictError,
            ],
            // The list of A, naming B: not what B leaves open.
            [
              'a list of another look',
              {
                claim: held,
                sendToken: won.sendToken,
                outcome: fromA,
                basisObservationId: b.record.observationId,
              },
              (error) => error instanceof StateConflictError,
            ],
            // No basis at all.
            [
              'no basis',
              { claim: held, sendToken: won.sendToken, outcome: fromB },
              (error) => error instanceof InvalidDataError,
            ],
          ];
          for (const [label, input, refused] of refusals) {
            await assert.rejects(t.store.settle(input), refused, label);
            assert.equal((await t.store.getAttempt(r.ids.attempt))?.outcome, null, label);
            assert.deepEqual(
              { events: await eventTypes(t, r.ids.run), audit: await actions(t) },
              before,
              label,
            );
          }
          // A basis on another outcome is refused too.
          await assert.rejects(
            t.store.settle({
              claim: held,
              sendToken: won.sendToken,
              outcome: { ...lostOutcome(48), uncertainty: 'effect' },
              basisObservationId: b.record.observationId,
            }),
            InvalidDataError,
          );
          // The list of B, on B: settled, and the guard released (the slot is shown empty).
          const settled = await t.store.settle({
            claim: held,
            sendToken: won.sendToken,
            outcome: fromB,
            basisObservationId: b.record.observationId,
          });
          assert.equal(settled.run.state, 'rollback_partial');
          assert.deepEqual(settled.attempt.outcome?.unverified, ['unrelated_entries_unchanged']);
          assert.equal(settled.attempt.outcome.guard, 'released');
        });
      });

      it('reads no current look when the looks at the slot disagree on their order', async () => {
        for (const [label, laterAt] of [
          // A look made before the one recorded first, recorded after it: the highest place is not the newest look.
          ['an older look recorded late', T0 + 4 * MIN - 1],
          // Two looks in the same millisecond: neither is the current one.
          ['two looks at the same time', T0 + 4 * MIN],
        ] as const) {
          await withSuite(make, {}, async (t) => {
            const { claim } = await sent(t, 46);
            const at = T0 + 4 * MIN;
            t.clock.time = at;
            await t.store.recordHeldObservation({
              claim,
              observation: issued(46, verifiedLook(46, at)),
            });
            const first = await t.store.readExecution({ claim });
            assert.equal(first.slotObservationCurrent, true, label);
            t.clock.time = at + 1;
            const late = await t.store.recordHeldObservation({
              claim,
              observation: issued(
                46,
                verifiedLook(46, laterAt, { observationId: m4aTestId(46 * 0x100 + 0x42) }),
              ),
            });
            const read = await t.store.readExecution({ claim });
            assert.deepEqual(read.slotObservation, late.record, label);
            assert.equal(read.slotObservationCurrent, false, label);
            // The latest time a look was made, not the time of the look recorded last.
            assert.equal(first.slotLatestObservedAt, at, label);
            assert.equal(read.slotLatestObservedAt, at, label);
          });
        }
      });
    });
  });

  // The revocation of an approval (slice 4c.1). Its runs are numbered from 0x60 up, apart from every other test of the
  // shared contracts: their PostgreSQL files run at the same time on one database, and advisory locks span its schemas.
  describe(`the revocation of an M4a approval (${label})`, { skip }, () => {
    it('asks for it pending, with its event and strict audit, and changes nothing else about the run', async () => {
      await withSuite(make, {}, async (t) => {
        const n = 0x60;
        const { ids } = await approved(t, n);
        const before = await eventTypes(t, ids.run);
        t.clock.time = T0 + 3 * MIN;
        const first = await revoke(t, n);
        assert.equal(first.replayed, false);
        assert.equal(first.record.effect, null);
        assert.equal(first.record.runId, ids.run);
        assert.equal(first.record.approvalId, ids.approval);
        assert.equal(first.record.requestedAt, T0 + 3 * MIN);
        // The actor is the session's user, never a name the caller gave.
        assert.deepEqual(first.record.requestedBy, OWNER);
        assert.deepEqual(await eventTypes(t, ids.run), [...before, 'm4a.approval.revocation']);
        assert.deepEqual(await actions(t), [
          'm4a.run.requested',
          'm4a.approval.granted',
          'm4a.revocation.requested',
        ]);
        assert.deepEqual(await t.store.getRevocation(ids.approval), first.record);
        // The run, its decision and its guard are as they were: a pending revocation changes nothing.
        assert.equal((await t.runs.getRun(ids.run))?.state, 'queued');
        assert.equal((await t.store.getDecision(ids.run))?.decision, 'approved');
        await assertDense(t, ids.run);
        // A repeat by the same person is a replay, after the session was checked again: nothing new.
        t.clock.time = T0 + 4 * MIN;
        const again = await revoke(t, n);
        assert.equal(again.replayed, true);
        assert.deepEqual(again.record, first.record);
        assert.equal((await actions(t)).length, 3);
        // A revocation needs no step-up: an expired one does not refuse a repeat.
        await t.sessions.put(m4aSessionRow(OWNER_SESSION, OWNER, { elevatedUntil: null }));
        assert.equal((await revoke(t, n)).replayed, true);
        // The same key and content from another owner is another request: refused, and nothing is replayed to them.
        await assert.rejects(
          revoke(t, n, {
            authority: m4aAuthorityFor('revoke', ids.run, REQUESTER_SESSION, REQUESTER),
          }),
          refusedWith('m4a_idempotency_mismatch'),
        );
        // A repeat whose session has ended is refused before any replay.
        await t.sessions.remove(OWNER_SESSION);
        await assert.rejects(revoke(t, n), authorityRefused('session_invalid'));
        assert.equal((await actions(t)).length, 3);
        // The approval still admits: the executor reserves on it while the revocation is only pending.
        const claim = await claimed(t, T0 + 5 * MIN);
        t.clock.time = T0 + 5 * MIN;
        assert.equal((await t.store.reserveForExecution({ claim, actor: null })).kind, 'reserved');
      });
    });

    it('refuses another run’s approval, another operation or subject, and anyone but a live owner, writing nothing', async () => {
      await withSuite(make, {}, async (t) => {
        const n = 0x61;
        const { ids } = await approved(t, n);
        t.clock.time = T0 + 3 * MIN;
        const audit = await actions(t);
        const events = await eventTypes(t, ids.run);
        const refusals: readonly [string, () => Promise<unknown>, (error: unknown) => boolean][] = [
          [
            'an approval that is not this run’s',
            () => revoke(t, n, { approvalId: m4aTestId(n * 0x100 + 0x33) }),
            (error) => error instanceof NotFoundError,
          ],
          [
            'an authority for another operation',
            () => revoke(t, n, { authority: m4aAuthorityFor('cancel', ids.run) }),
            authorityRefused('authority_mismatch'),
          ],
          [
            'an authority for another run',
            () => revoke(t, n, { authority: m4aAuthorityFor('revoke', m4aIds(n + 1).run) }),
            authorityRefused('authority_mismatch'),
          ],
          [
            'an authority whose fields were changed after it was sealed',
            () =>
              revoke(t, n, {
                authority: { ...m4aAuthorityFor('revoke', ids.run), userId: REQUESTER.id },
              }),
            authorityRefused('authority_unverified'),
          ],
          [
            'a request that is not a revocation',
            () =>
              t.store.requestRevoke({
                runId: ids.run,
                request: {
                  decision: 'approve',
                  idempotencyKey: revokeKey(n),
                } as never,
                authority: m4aAuthorityFor('revoke', ids.run),
              }),
            (error) => error instanceof InvalidDataError,
          ],
        ];
        for (const [what, attempt, refused] of refusals) {
          await assert.rejects(attempt(), refused, what);
        }
        // A person who is not an owner now.
        await t.sessions.put(m4aSessionRow(OWNER_SESSION, OWNER, { role: 'operator' }));
        await assert.rejects(revoke(t, n), authorityRefused('not_owner'));
        await t.sessions.put(m4aSessionRow(OWNER_SESSION, OWNER));
        assert.deepEqual(await actions(t), audit);
        assert.deepEqual(await eventTypes(t, ids.run), events);
        assert.equal(await t.store.getRevocation(ids.approval), null);
        // A run that was never approved, and one that was rejected, have no approval to revoke: the first is in a state
        // that cannot be revoked (409 `conflict` over HTTP), not a run without that approval.
        const w = 0x65;
        const waiting = await requested(t, w);
        t.clock.time = T0 + 3 * MIN;
        await assert.rejects(revoke(t, w), (error) => error instanceof StateConflictError);
        await t.store.decide({
          runId: waiting.ids.run,
          request: {
            decision: 'reject',
            idempotencyKey: waiting.ids.decisionKey,
            planHash: waiting.plan.planHash,
          },
          authority: m4aAuthorityFor('reject', waiting.ids.run),
        });
        await assert.rejects(
          revoke(t, w, { approvalId: waiting.ids.approval }),
          refusedWith('m4a_decision_conflict'),
        );
        assert.equal(await t.store.getRevocation(waiting.ids.approval), null);
        // The key of a revocation is not the key of anything else: the decision's key with a revocation is refused.
        await assert.rejects(
          revoke(t, n, { idempotencyKey: ids.decisionKey }),
          refusedWith('m4a_idempotency_mismatch'),
        );
      });
    });

    it('rolls the whole request back when its audit fails, and keeps a commit whose answer was lost', async () => {
      let failing = false;
      let lost: string | null = null;
      await withSuite(
        make,
        {
          failAudit: () => failing,
          hooks: {
            afterCommit: (operation) => {
              if (operation === lost) {
                lost = null;
                throw new Error('the answer was lost after the commit');
              }
            },
          },
        },
        async (t) => {
          const n = 0x62;
          const { ids } = await approved(t, n);
          const events = await eventTypes(t, ids.run);
          t.clock.time = T0 + 3 * MIN;
          failing = true;
          await assert.rejects(revoke(t, n), M4aCommitUnknownError);
          failing = false;
          assert.equal(await t.store.getRevocation(ids.approval), null);
          assert.deepEqual(await eventTypes(t, ids.run), events);
          lost = 'requestRevoke';
          await assert.rejects(revoke(t, n), M4aCommitUnknownError);
          // Read back by the IDs the caller holds: the revocation committed, pending.
          const back = await t.store.getRevocation(ids.approval);
          assert.equal(back?.effect, null);
          const again = await revoke(t, n);
          assert.equal(again.replayed, true);
          assert.deepEqual(again.record, back);
          assert.deepEqual(await eventTypes(t, ids.run), [...events, 'm4a.approval.revocation']);
          // The acknowledgement too: its audit fails whole, and a lost answer is found again.
          failing = true;
          await assert.rejects(
            t.store.recordRevocationAck({ ack: ackOf(n, 40) }),
            M4aCommitUnknownError,
          );
          failing = false;
          assert.equal((await t.store.getRevocation(ids.approval))?.effect, null);
          lost = 'recordRevocationAck';
          await assert.rejects(
            t.store.recordRevocationAck({ ack: ackOf(n, 40) }),
            M4aCommitUnknownError,
          );
          assert.equal((await t.store.getRevocation(ids.approval))?.effect?.receiverSeq, 40);
          assert.equal((await t.store.recordRevocationAck({ ack: ackOf(n, 40) })).replayed, true);
        },
      );
    });

    it('records the receiver’s acknowledgement only as the composition sealed it, for exactly this request', async () => {
      await withSuite(make, {}, async (t) => {
        const n = 0x63;
        const { ids } = await approved(t, n);
        // Nothing was asked for: an acknowledgement has nothing to answer.
        t.clock.time = T0 + 3 * MIN;
        await assert.rejects(
          t.store.recordRevocationAck({ ack: ackOf(n, 30) }),
          (error) => error instanceof NotFoundError,
        );
        await revoke(t, n);
        const audit = await actions(t);
        const events = await eventTypes(t, ids.run);
        const sealed = ackOf(n, 30);
        const fields = Object.fromEntries(
          Object.entries(sealed).filter(([name]) => name !== 'seal'),
        );
        const forged: readonly [string, unknown][] = [
          ['no seal', fields],
          ['a seal of other fields', { ...sealed, receiverSeq: 31 }],
          ['a later time under the seal', { ...sealed, effectiveAt: '2026-12-26T10:09:00.000Z' }],
          ['a field of its own', { ...sealed, admitted: false }],
          ['a seal that is not hex', { ...sealed, seal: 'z'.repeat(64) }],
          ['not an object', 'ack'],
          ['null', null],
        ];
        for (const [what, ack] of forged) {
          await assert.rejects(
            t.store.recordRevocationAck({ ack: ack as never }),
            (error) => error instanceof InvalidDataError,
            what,
          );
        }
        // Sealed, but for another request than this one's.
        const other: readonly [string, Parameters<typeof ackOf>[2]][] = [
          ['another run', { runId: m4aIds(n + 1).run }],
          ['another idempotency key', { idempotencyKey: m4aTestId(n * 0x100 + 0x0f) }],
          ['another installation', { targetEpoch: 4 }],
          ['a time that is not an instant', { effectiveAt: 'yesterday' }],
          ['a place that is not one', { receiverSeq: 0 }],
        ];
        for (const [what, extra] of other) {
          await assert.rejects(
            t.store.recordRevocationAck({ ack: ackOf(n, 30, extra) }),
            (error) => error instanceof InvalidDataError,
            what,
          );
        }
        await assert.rejects(
          t.store.recordRevocationAck({
            ack: ackOf(n, 30, { approvalId: m4aTestId(n * 0x100 + 0x33) }),
          }),
          (error) => error instanceof NotFoundError,
        );
        assert.deepEqual(await actions(t), audit);
        assert.deepEqual(await eventTypes(t, ids.run), events);
        assert.equal((await t.store.getRevocation(ids.approval))?.effect, null);
        // This request's acknowledgement: the receiver's place and time, the store's time of the record.
        t.clock.time = T0 + 4 * MIN;
        const effective = await t.store.recordRevocationAck({ ack: sealed });
        assert.equal(effective.replayed, false);
        assert.equal(effective.record.effect?.receiverSeq, 30);
        assert.equal(effective.record.effect.effectiveAt, Date.parse(sealed.effectiveAt));
        assert.equal(effective.record.effect.recordedAt, T0 + 4 * MIN);
        assert.deepEqual(await actions(t), [...audit, 'm4a.revocation.effective']);
        assert.deepEqual(await eventTypes(t, ids.run), [...events, 'm4a.approval.revocation']);
        // The same acknowledgement again is a replay; another place in the order is refused.
        assert.equal((await t.store.recordRevocationAck({ ack: sealed })).replayed, true);
        await assert.rejects(
          t.store.recordRevocationAck({ ack: ackOf(n, 31) }),
          (error) => error instanceof StateConflictError,
        );
        assert.equal((await actions(t)).length, audit.length + 1);
        // The run is as it was, and its approval admits nothing more: the executor fails the run without an attempt.
        assert.equal((await t.runs.getRun(ids.run))?.state, 'queued');
        const claim = await claimed(t, T0 + 5 * MIN);
        t.clock.time = T0 + 5 * MIN;
        const reservation = await t.store.reserveForExecution({ claim, actor: null });
        assert.ok(reservation.kind === 'approval_unusable', reservation.kind);
        assert.equal(reservation.revoked, true);
        assert.equal(await t.store.getAttempt(ids.attempt), null);
      });
    });

    it('orders an acknowledgement after the admission the winner recorded, and leaves an admitted attempt alone', async () => {
      await withSuite(make, {}, async (t) => {
        const n = 0x64;
        const { claim, sendToken } = await sent(t, n);
        const ids = m4aIds(n);
        // The receiver admitted the send at its place 10 + n, and the winner recorded that answer.
        t.clock.time = T0 + 3 * MIN + 2;
        await recorded(t, n, claim, sendToken, terminalOf(n) as unknown as JsonValue);
        t.clock.time = T0 + 3 * MIN + 3;
        await revoke(t, n);
        const audit = await actions(t);
        for (const receiverSeq of [10 + n - 1, 10 + n]) {
          // The receiver would say the revocation came first, and also that it admitted the send: refused.
          await assert.rejects(
            t.store.recordRevocationAck({ ack: ackOf(n, receiverSeq) }),
            (error) => error instanceof StateConflictError,
            String(receiverSeq),
          );
        }
        assert.deepEqual(await actions(t), audit);
        const effective = await t.store.recordRevocationAck({ ack: ackOf(n, 10 + n + 1) });
        assert.equal(effective.record.effect?.receiverSeq, 10 + n + 1);
        // An admitted operation is not undone: the run is still held, its attempt claimed, its guard held.
        assert.equal((await t.runs.getRun(ids.run))?.state, 'running');
        const attempt = await t.store.getAttempt(ids.attempt);
        assert.equal(attempt?.dispatch?.kind, 'claimed');
        assert.equal(attempt.outcome, null);
        assert.equal(attempt.release, null);
        assert.deepEqual(await t.store.slotHead(3, 'lab-marker'), {
          attemptId: ids.attempt,
          generation: 1,
          released: false,
        });
      });
    });

    it('settles nothing on an admission at or after the place of a revocation the store took first', async () => {
      await withSuite(make, {}, async (t) => {
        const n = 0x66;
        const { claim, sendToken } = await sent(t, n);
        const ids = m4aIds(n);
        t.clock.time = T0 + 3 * MIN + 2;
        await revoke(t, n);
        // The acknowledgement is recorded before the winner records the answer of its send.
        await t.store.recordRevocationAck({ ack: ackOf(n, 10 + n) });
        // The receiver's answer says it admitted the send at that same place: the record of it is only the answer.
        await recorded(t, n, claim, sendToken, terminalOf(n) as unknown as JsonValue);
        const { succeeded } = await checkpointed(t, n, claim);
        await assert.rejects(
          t.store.settle({ claim, outcome: succeeded, sendToken }),
          (error) => error instanceof StateConflictError && error.message.includes('revocation'),
        );
        const attempt = await t.store.getAttempt(ids.attempt);
        assert.equal(attempt?.outcome, null);
        assert.equal(attempt.release, null);
        assert.equal((await t.store.slotHead(3, 'lab-marker'))?.released, false);
      });
    });

    describe('the evidence of no effect of a lost attempt and its resolution (slice 4c.2)', () => {
      it('releases a lost create’s guard once, on the receiver’s recorded refusal, and keeps the attempt lost', async () => {
        await withSuite(make, {}, async (t) => {
          const n = 0x80;
          const ids = m4aIds(n);
          await lostAt(t, n);
          const look = T0 + 3 * MIN + 30 * SEC;
          t.clock.time = T0 + 4 * MIN;
          const audit = await actions(t);
          // The owner's read of the lost attempt, under the locks: what the composition asks its receiver about.
          const lost = await t.store.readLost({
            runId: ids.run,
            authority: m4aAuthorityFor('resolve', ids.run),
          });
          assert.equal(lost.attempt.attemptId, ids.attempt);
          assert.equal(lost.attempt.outcome?.outcome, 'lost');
          assert.equal(lost.request.runId, ids.run);
          const prepared = await prepare(t, n, look);
          assert.equal(prepared.replayed, false);
          assert.equal(prepared.observation.purpose, 'reconcile');
          assert.equal(prepared.observation.observedAt, look);
          assert.equal(prepared.evidence.observationId, prepared.observation.observationId);
          assert.equal(prepared.evidence.recordedAt, T0 + 4 * MIN);
          assert.deepEqual(prepared.evidence.accounted, {
            sender: true,
            queuedDelivery: true,
            receiver: true,
            noEffect: true,
            noRemainingWriter: true,
            slotOwnership: true,
            slotRevision: true,
          });
          // The evidence releases nothing, and has no audit of its own.
          assert.deepEqual(await actions(t), audit);
          assert.equal((await t.store.slotHead(3, 'lab-marker'))?.released, false);
          assert.equal((await t.store.getAttempt(ids.attempt))?.release, null);
          // The same evidence again, after the session and the installation were checked again: a replay.
          const again = await prepare(t, n, look);
          assert.equal(again.replayed, true);
          assert.deepEqual(again.evidence, prepared.evidence);
          assert.equal((await t.store.listObservations(ids.run)).length, 1);
          t.clock.time = T0 + 5 * MIN;
          const resolved = await t.store.resolve(resolveOf(n, prepared.evidence.evidenceId));
          assert.equal(resolved.replayed, false);
          assert.equal(resolved.record.outcome?.outcome, 'lost');
          assert.equal(resolved.record.outcome.guard, 'retained');
          assert.equal(resolved.record.resolution?.kind, 'proven_no_effect');
          assert.equal(resolved.record.resolution.evidenceId, prepared.evidence.evidenceId);
          assert.equal(resolved.record.resolution.idempotencyKey, resolveKey(n));
          assert.deepEqual(resolved.record.resolution.resolvedBy, OWNER);
          assert.deepEqual(resolved.record.release, {
            kind: 'resolution',
            releasedAt: T0 + 5 * MIN,
          });
          // The run stays where it waits; only a new approved run may use the slot now.
          const run = await t.runs.getRun(ids.run);
          assert.equal(run?.state, 'awaiting_input');
          assert.equal(run.waiting, M4A_LOST_WAITING);
          assert.equal((await t.store.slotHead(3, 'lab-marker'))?.released, true);
          assert.deepEqual(await actions(t), [...audit, 'm4a.resolution.recorded']);
          assert.equal((await eventTypes(t, ids.run)).at(-1), 'm4a.resolution.recorded');
          await assertDense(t, ids.run);
          // A replay of the key, by the same person after the session was checked again: nothing new.
          const replay = await t.store.resolve(resolveOf(n, prepared.evidence.evidenceId));
          assert.equal(replay.replayed, true);
          assert.deepEqual(replay.record.resolution, resolved.record.resolution);
          assert.deepEqual(await actions(t), [...audit, 'm4a.resolution.recorded']);
          // Another key on the same guard, or the same evidence again: refused.
          await assert.rejects(
            t.store.resolve(resolveOf(n, prepared.evidence.evidenceId, { key: resolveKey(n, 1) })),
            resolutionRefused('already_resolved'),
          );
          await assert.rejects(
            prepare(t, n, T0 + 4 * MIN + SEC, {}, 0x43),
            resolutionRefused('already_resolved'),
          );
          assert.equal(t.installation.active(), 0);
          assert.ok(t.installation.holds() >= 4);
        });
      });

      it('releases a lost remove’s guard only while the slot holds the marker of its source create', async () => {
        await withSuite(make, {}, async (t) => {
          const { source, r } = await lostRollback(t, 0x84, 0x85);
          const n = 0x85;
          const look = T0 + 7 * MIN + 30 * SEC;
          t.clock.time = T0 + 8 * MIN;
          const remove = {
            operation: 'remove' as const,
            sourceAttemptId: source.attempt,
            envelopeHash: r.plan.binding.envelopeHash,
            slot: 'present_owned' as const,
            ownerAttemptId: source.attempt,
          };
          // An empty slot is as compatible with a removal that happened; a marker of another attempt is not the source's.
          // Each look is written, with no evidence on it.
          for (const [extra, serial] of [
            [{ slot: 'absent' as const, ownerAttemptId: null }, 0x44],
            [{ ownerAttemptId: m4aTestId(0x7777) }, 0x45],
            [{ sourceAttemptId: null }, 0x46],
            [{ operation: 'create' as const }, 0x47],
          ] as const) {
            await lookOnly(
              t,
              n,
              look,
              { ...remove, ...extra },
              serial,
              undefined,
              JSON.stringify(extra),
            );
          }
          assert.equal((await t.store.listObservations(r.ids.run)).length, 4);
          const prepared = await prepare(t, n, look + SEC, remove);
          t.clock.time = T0 + 9 * MIN;
          const resolved = await t.store.resolve(resolveOf(n, prepared.evidence.evidenceId));
          assert.equal(resolved.record.resolution?.kind, 'proven_no_effect');
          assert.equal(resolved.record.outcome?.outcome, 'lost');
          assert.equal((await t.runs.getRun(r.ids.run))?.state, 'awaiting_input');
        });
      });

      it('records no evidence that is not exactly this attempt’s, or not of now, and only the look of its slot then', async () => {
        await withSuite(make, {}, async (t) => {
          const n = 0x81;
          const ids = m4aIds(n);
          await lostAt(t, n);
          const look = T0 + 3 * MIN + 30 * SEC;
          t.clock.time = T0 + 4 * MIN;
          const audit = await actions(t);
          const events = await eventTypes(t, ids.run);
          const other = m4aBoundPlan(n + 1).plan.binding;
          // Not a reconcile look of this attempt's physical slot, or one after now: nothing is written.
          const cases: readonly [
            string,
            Partial<M4aNoEffectToSeal>,
            (error: unknown) => boolean,
          ][] = [
            [
              'a verification instead of a reconcile',
              { purpose: 'verify_apply' },
              resolutionRefused('evidence_insufficient'),
            ],
            [
              'another installation epoch',
              { targetEpoch: 4 },
              resolutionRefused('evidence_insufficient'),
            ],
            [
              'a look after now',
              { observedAt: T0 + 4 * MIN + 1 },
              resolutionRefused('evidence_stale'),
            ],
            [
              'another attempt',
              { attemptId: m4aIds(n + 1).attempt },
              (error) => error instanceof NotFoundError,
            ],
          ];
          let serial = 0x44;
          for (const [what, extra, refused] of cases) {
            await assert.rejects(record(t, n, look, extra, serial), refused, what);
            serial += 1;
          }
          assert.deepEqual(await t.store.listObservations(ids.run), []);
          // A look of the slot for it that does not show no effect of a refusal of exactly this attempt: the look is
          // written, with no evidence on it.
          const unsupported: readonly [string, Partial<M4aNoEffectToSeal>][] = [
            // What the look was made with is not the plan's or not current: the evidence is withheld.
            ['another envelope', { envelopeHash: other.envelopeHash }],
            ['another host key', { hostPin: 'SHA256:ZYXWVUTSRQPONMLKJIHGFEDCBAzyxwvutsrqponmlkA' }],
            ['no refusal recorded', NO_REFUSAL],
            ['another approval', { approvalId: m4aTestId(n * 0x100 + 0x33) }],
            ['another operation', { operation: 'remove' }],
            ['a source of a create', { sourceAttemptId: m4aTestId(0x7777) }],
            ['no place in the order', { refusalSeq: 0 }],
            ['a marker in the slot', { slot: 'present_owned', ownerAttemptId: ids.attempt }],
            ['a foreign file in the slot', { slot: 'present_foreign' }],
            ['a writer not proven ended', { noLateWriter: 'not_proven' }],
          ];
          for (const [what, extra] of unsupported) {
            await lookOnly(t, n, look, extra, serial, 'evidence_insufficient', what);
            serial += 1;
          }
          // Access that is not current, a look before the claim of the send, or one older than the window at the time
          // the store reads: written, and stale.
          await lookOnly(t, n, look, { accessRevision: 5 }, serial, 'evidence_stale');
          serial += 1;
          await lookOnly(t, n, T0 + 3 * MIN, {}, serial, 'evidence_stale');
          serial += 1;
          t.clock.time = look + 5 * MIN + 1;
          await lookOnly(t, n, look, {}, serial, 'evidence_stale');
          serial += 1;
          t.clock.time = T0 + 4 * MIN;
          // The installation held is not the plan's, or none can be held: written, with no evidence.
          await t.installation.change({
            hostPin: 'SHA256:ZYXWVUTSRQPONMLKJIHGFEDCBAzyxwvutsrqponmlkA',
          });
          await lookOnly(t, n, look, {}, serial);
          serial += 1;
          await t.installation.change({ hostPin: M4A_TEST_INSTALLATION.hostPin });
          t.installation.unavailable = true;
          await lookOnly(t, n, look, {}, serial);
          serial += 1;
          t.installation.unavailable = false;
          const looks = (await t.store.listObservations(ids.run)).length;
          assert.equal(looks, unsupported.length + 5);
          assert.ok(serial < 0x80);
          // Not sealed by the composition, or for another operation of a person, or with a session that ended.
          await assert.rejects(
            t.store.recordNoEffectEvidence({
              evidence: { ...noEffect(n, look), seal: '0'.repeat(64) },
              authority: m4aAuthorityFor('resolve', ids.run),
            }),
            InvalidDataError,
          );
          await assert.rejects(
            t.store.recordNoEffectEvidence({
              evidence: noEffect(n, look),
              authority: m4aAuthorityFor('revoke', ids.run),
            }),
            authorityRefused('authority_mismatch'),
          );
          await t.sessions.remove(OWNER_SESSION);
          await assert.rejects(prepare(t, n, look), authorityRefused('session_invalid'));
          await assert.rejects(
            t.store.readLost({ runId: ids.run, authority: m4aAuthorityFor('resolve', ids.run) }),
            authorityRefused('session_invalid'),
          );
          await t.sessions.put(m4aSessionRow(OWNER_SESSION, OWNER));
          // An operator may not have the receiver asked either, nor an authority for another operation or run.
          await t.sessions.put(m4aSessionRow(REQUESTER_SESSION, REQUESTER, { role: 'operator' }));
          for (const [authority, reason] of [
            [m4aAuthorityFor('resolve', ids.run, REQUESTER_SESSION, REQUESTER), 'not_owner'],
            [m4aAuthorityFor('revoke', ids.run), 'authority_mismatch'],
            [m4aAuthorityFor('resolve', m4aIds(n + 1).run), 'authority_mismatch'],
          ] as const) {
            await assert.rejects(
              t.store.readLost({ runId: ids.run, authority }),
              authorityRefused(reason),
            );
          }
          await t.sessions.put(m4aSessionRow(REQUESTER_SESSION, REQUESTER));
          // An authority for something else is refused before the run is read, a run that does not exist included.
          await assert.rejects(
            t.store.readLost({
              runId: m4aIds(n + 1).run,
              authority: m4aAuthorityFor('revoke', m4aIds(n + 1).run),
            }),
            authorityRefused('authority_mismatch'),
          );
          // No audit; the run's events are those of the looks only.
          assert.deepEqual(await actions(t), audit);
          assert.deepEqual(await eventTypes(t, ids.run), [
            ...events,
            ...Array.from({ length: looks }, () => 'm4a.observation.recorded'),
          ]);
          assert.equal((await t.store.listObservations(ids.run)).length, looks);
          assert.equal((await t.store.slotHead(3, 'lab-marker'))?.released, false);
          assert.equal(t.installation.active(), 0);
        });
      });

      it('has nothing to prove of an attempt that is not lost', async () => {
        await withSuite(make, {}, async (t) => {
          // Sent, nothing settled: the attempt has no outcome yet.
          const n = 0x82;
          await sent(t, n);
          t.clock.time = T0 + 4 * MIN;
          await assert.rejects(
            prepare(t, n, T0 + 3 * MIN + 30 * SEC),
            resolutionRefused('attempt_not_lost'),
          );
          await assert.rejects(
            t.store.readLost({
              runId: m4aIds(n).run,
              authority: m4aAuthorityFor('resolve', m4aIds(n).run),
            }),
            resolutionRefused('attempt_not_lost'),
          );
          await assert.rejects(
            t.store.resolve(resolveOf(n, m4aTestId(n * 0x100 + 0xc2))),
            resolutionRefused('attempt_not_lost'),
          );
          assert.deepEqual(await t.store.listObservations(m4aIds(n).run), []);
          assert.equal(t.installation.active(), 0);
        });
      });

      it('resolves only with a fresh step-up, on unused current evidence, at the installation held through its commit', async () => {
        let failing = false;
        await withSuite(make, { failAudit: () => failing }, async (t) => {
          const n = 0x83;
          const ids = m4aIds(n);
          await lostAt(t, n);
          t.clock.time = T0 + 4 * MIN;
          const first = await prepare(t, n, T0 + 3 * MIN + 30 * SEC);
          const evidenceId = first.evidence.evidenceId;
          const audit = await actions(t);
          // No step-up, or a step-up that ran out: refused (also below, for a replay).
          await t.sessions.put(m4aSessionRow(OWNER_SESSION, OWNER, { elevatedUntil: null }));
          await assert.rejects(
            t.store.resolve(resolveOf(n, evidenceId)),
            authorityRefused('step_up_required'),
          );
          await t.sessions.put(m4aSessionRow(OWNER_SESSION, OWNER));
          // Evidence of no record, of another kind of operation, or of another attempt.
          await assert.rejects(
            t.store.resolve(resolveOf(n, m4aTestId(n * 0x100 + 0x99))),
            resolutionRefused('evidence_insufficient'),
          );
          await assert.rejects(
            t.store.resolve({
              ...resolveOf(n, evidenceId),
              authority: m4aAuthorityFor('revoke', ids.run),
            }),
            authorityRefused('authority_mismatch'),
          );
          await assert.rejects(
            t.store.resolve(resolveOf(n, evidenceId, { attemptId: m4aIds(n + 1).attempt })),
            (error) => error instanceof NotFoundError,
          );
          // The access moved since the look, or the identity of the installation: the look is not of now.
          await t.installation.change({ accessRevision: 5 });
          await assert.rejects(
            t.store.resolve(resolveOf(n, evidenceId)),
            resolutionRefused('evidence_stale'),
          );
          await t.installation.change({ accessRevision: 4, helperDigest: 'a'.repeat(64) });
          await assert.rejects(
            t.store.resolve(resolveOf(n, evidenceId)),
            resolutionRefused('evidence_insufficient'),
          );
          await t.installation.change({ helperDigest: M4A_TEST_INSTALLATION.helperDigest });
          // A newer look of the slot makes the first evidence stale; the newer one stands.
          const second = await prepare(t, n, T0 + 3 * MIN + 40 * SEC, {}, 0x43);
          await assert.rejects(
            t.store.resolve(resolveOf(n, evidenceId)),
            resolutionRefused('evidence_stale'),
          );
          // Past the window of the newer look: stale too.
          t.clock.time = T0 + 3 * MIN + 40 * SEC + 5 * MIN + 1;
          await assert.rejects(
            t.store.resolve(resolveOf(n, second.evidence.evidenceId)),
            resolutionRefused('evidence_stale'),
          );
          assert.deepEqual(await actions(t), audit);
          assert.equal((await t.store.getAttempt(ids.attempt))?.release, null);
          // A fresh look, and the strict audit down: nothing commits; up again, the resolution does.
          t.clock.time = T0 + 9 * MIN;
          const third = await prepare(t, n, T0 + 9 * MIN - SEC, {}, 0x45);
          failing = true;
          await assert.rejects(t.store.resolve(resolveOf(n, third.evidence.evidenceId)));
          failing = false;
          assert.equal((await t.store.getAttempt(ids.attempt))?.release, null);
          const done = await t.store.resolve(resolveOf(n, third.evidence.evidenceId));
          assert.equal(done.replayed, false);
          // A replay needs the step-up too, and is only the same person's.
          await t.sessions.put(m4aSessionRow(OWNER_SESSION, OWNER, { elevatedUntil: null }));
          await assert.rejects(
            t.store.resolve(resolveOf(n, third.evidence.evidenceId)),
            authorityRefused('step_up_required'),
          );
          await t.sessions.put(m4aSessionRow(OWNER_SESSION, OWNER));
          await assert.rejects(
            t.store.resolve({
              ...resolveOf(n, third.evidence.evidenceId),
              authority: m4aAuthorityFor('resolve', ids.run, REQUESTER_SESSION, REQUESTER),
            }),
            refusedWith('m4a_idempotency_mismatch'),
          );
          assert.equal(
            (await t.store.resolve(resolveOf(n, third.evidence.evidenceId))).replayed,
            true,
          );
          assert.equal(t.installation.active(), 0);
        });
      });

      it('releases nothing without a source that holds the installation through the commit', async () => {
        await withSuite(make, { installation: 'none' }, async (t) => {
          const n = 0x86;
          await lostAt(t, n);
          t.clock.time = T0 + 4 * MIN;
          // The look is recorded (it can only refute), its evidence is withheld, and nothing is resolved.
          await lookOnly(t, n, T0 + 3 * MIN + 30 * SEC, {}, 0x42);
          await assert.rejects(
            t.store.resolve(resolveOf(n, m4aTestId(n * 0x100 + 0xc2))),
            StateConflictError,
          );
          assert.equal((await t.store.slotHead(3, 'lab-marker'))?.released, false);
          assert.equal((await t.store.listObservations(m4aIds(n).run)).length, 1);
        });
      });

      it('keeps the installation held to the commit of the evidence and the resolution, and lets it go on a rollback', async () => {
        const at: { commit: ((operation: string) => Promise<void>) | null } = { commit: null };
        const hooks: M4aStoreHooks = { beforeCommit: (operation) => at.commit?.(operation) };
        await withSuite(make, { hooks }, async (t) => {
          const n = 0x87;
          await lostAt(t, n);
          t.clock.time = T0 + 4 * MIN;
          /**
           * At the commit of `operation`, the transaction's work all done: a change of the installation is asked for, and
           * it still waits after the turns of the loop that would let a released hold go.
           */
          const atCommit = (operation: string, next: Partial<M4aHeldInstallation>) => {
            const seen: { change: Promise<void> | null; made: boolean } = {
              change: null,
              made: false,
            };
            at.commit = async (name) => {
              if (name !== operation || seen.change !== null) {
                return;
              }
              seen.change = t.installation.change(next).then(() => {
                seen.made = true;
              });
              for (let turn = 0; turn < 5; turn += 1) {
                await new Promise<void>((resume) => setImmediate(resume));
              }
              assert.equal(seen.made, false);
              assert.equal(t.installation.active(), 1);
            };
            return seen;
          };
          const forEvidence = atCommit('recordNoEffectEvidence', {});
          const prepared = await prepare(t, n, T0 + 3 * MIN + 30 * SEC);
          assert.ok(forEvidence.change !== null);
          await forEvidence.change;
          assert.equal(forEvidence.made, true);
          assert.equal(t.installation.active(), 0);
          // A fault at the commit of the resolution: it rolled back, which is known, so the hold is let go.
          t.clock.time = T0 + 5 * MIN;
          at.commit = (name) =>
            name === 'resolve'
              ? Promise.reject(new Error('fault before the commit'))
              : Promise.resolve();
          await assert.rejects(t.store.resolve(resolveOf(n, prepared.evidence.evidenceId)));
          assert.equal(t.installation.active(), 0);
          assert.equal((await t.store.getAttempt(m4aIds(n).attempt))?.resolution, null);
          // The change is asked for at the commit of the resolution, which decides on the installation it held.
          const forResolution = atCommit('resolve', { accessRevision: 5 });
          const resolved = await t.store.resolve(resolveOf(n, prepared.evidence.evidenceId));
          assert.equal(resolved.record.resolution?.kind, 'proven_no_effect');
          assert.ok(forResolution.change !== null);
          await forResolution.change;
          assert.equal(forResolution.made, true);
          assert.equal(t.installation.now().accessRevision, 5);
          assert.equal(t.installation.active(), 0);
        });
      });

      it('refuses earlier evidence once a later look no longer supports it, and keeps the guard', async () => {
        await withSuite(make, {}, async (t) => {
          const n = 0x88;
          const ids = m4aIds(n);
          await lostAt(t, n);
          t.clock.time = T0 + 4 * MIN;
          const audit = await actions(t);
          const later: readonly [string, Partial<M4aNoEffectToSeal>][] = [
            // A foreign file in the slot, the receiver's refusal still recorded.
            ['a foreign file', { slot: 'present_foreign' }],
            // A ledger that was restored, or is not consistent: nothing is proven of the slot, and no refusal.
            [
              'a restored ledger',
              { ...NO_REFUSAL, slot: 'unknown', ledger: 'restored', noLateWriter: 'not_proven' },
            ],
            [
              'an inconsistent ledger',
              {
                ...NO_REFUSAL,
                slot: 'unknown',
                ledger: 'inconsistent',
                noLateWriter: 'not_proven',
              },
            ],
          ];
          let serial = 0x42;
          let time = T0 + 3 * MIN + 30 * SEC;
          for (const [what, extra] of later) {
            const earlier = await prepare(t, n, time, {}, serial);
            await lookOnly(t, n, time + SEC, extra, serial + 1, 'evidence_insufficient', what);
            await assert.rejects(
              t.store.resolve(resolveOf(n, earlier.evidence.evidenceId)),
              resolutionRefused('evidence_stale'),
              what,
            );
            serial += 2;
            time += 2 * SEC;
          }
          assert.equal((await t.store.slotHead(3, 'lab-marker'))?.released, false);
          const attempt = await t.store.getAttempt(ids.attempt);
          assert.equal(attempt?.resolution, null);
          assert.equal(attempt.release, null);
          assert.deepEqual(await actions(t), audit);
          assert.ok(!(await eventTypes(t, ids.run)).includes('m4a.resolution.recorded'));
          assert.equal(t.installation.active(), 0);
        });
      });

      it('records a look made while the held installation has another helper, which refutes older evidence for good', async () => {
        await withSuite(make, {}, async (t) => {
          const n = 0x8c;
          const ids = m4aIds(n);
          await lostAt(t, n);
          t.clock.time = T0 + 4 * MIN;
          const audit = await actions(t);
          const earlier = await prepare(t, n, T0 + 3 * MIN + 30 * SEC);
          // The helper changes in the held installation: a look made now is recorded, with no evidence, even one that
          // would show no effect; the next one sees a foreign file.
          await t.installation.change({ helperDigest: 'a'.repeat(64) });
          await lookOnly(t, n, T0 + 3 * MIN + 35 * SEC, {}, 0x43);
          await lookOnly(t, n, T0 + 3 * MIN + 40 * SEC, { slot: 'present_foreign' }, 0x44);
          // The helper is back within the window: the older evidence stays refuted by the newer looks.
          await t.installation.change({ helperDigest: M4A_TEST_INSTALLATION.helperDigest });
          await assert.rejects(
            t.store.resolve(resolveOf(n, earlier.evidence.evidenceId)),
            resolutionRefused('evidence_stale'),
          );
          assert.equal((await t.store.slotHead(3, 'lab-marker'))?.released, false);
          assert.equal((await t.store.getAttempt(ids.attempt))?.release, null);
          assert.deepEqual(await actions(t), audit);
          assert.equal(t.installation.active(), 0);
        });
      });

      it('refuses the evidence of a lost remove once a later look finds the marker of its source gone', async () => {
        await withSuite(make, {}, async (t) => {
          const { source, r } = await lostRollback(t, 0x8a, 0x8b);
          const n = 0x8b;
          t.clock.time = T0 + 8 * MIN;
          const audit = await actions(t);
          const remove = {
            operation: 'remove' as const,
            sourceAttemptId: source.attempt,
            envelopeHash: r.plan.binding.envelopeHash,
            slot: 'present_owned' as const,
            ownerAttemptId: source.attempt,
          };
          const earlier = await prepare(t, n, T0 + 7 * MIN + 30 * SEC, remove);
          await lookOnly(
            t,
            n,
            T0 + 7 * MIN + 31 * SEC,
            { ...remove, slot: 'absent', ownerAttemptId: null },
            0x43,
          );
          await assert.rejects(
            t.store.resolve(resolveOf(n, earlier.evidence.evidenceId)),
            resolutionRefused('evidence_stale'),
          );
          assert.equal((await t.store.slotHead(3, 'lab-marker'))?.released, false);
          assert.equal((await t.store.getAttempt(r.ids.attempt))?.release, null);
          assert.deepEqual(await actions(t), audit);
          assert.equal(t.installation.active(), 0);
        });
      });

      it('judges the step-up and the age of the evidence at the clock read after the installation was held', async () => {
        await withSuite(make, {}, async (t) => {
          const n = 0x89;
          const ids = m4aIds(n);
          await lostAt(t, n);
          const original = t.installation.hold.bind(t.installation);
          /** The next hold answers only once the clock reads `to`: as a wait for the installation that took that long. */
          const slowHold = (to: number): void => {
            t.installation.hold = async () => {
              t.installation.hold = original;
              const hold = await original();
              t.clock.time = to;
              return hold;
            };
          };
          const audit = await actions(t);
          // The evidence: its look exactly at the end of the window when asked, one millisecond past it once held.
          const first = T0 + 3 * MIN + 30 * SEC;
          t.clock.time = first + 5 * MIN;
          slowHold(first + 5 * MIN + 1);
          await lookOnly(t, n, first, {}, 0x42, 'evidence_stale');
          // The resolution: a step-up that runs out while the installation is held.
          t.clock.time = T0 + 9 * MIN;
          const look = T0 + 9 * MIN - 10 * SEC;
          const evidence = (await prepare(t, n, look, {}, 0x43)).evidence.evidenceId;
          await t.sessions.put(
            m4aSessionRow(OWNER_SESSION, OWNER, { elevatedUntil: T0 + 9 * MIN + 1 }),
          );
          slowHold(T0 + 9 * MIN + 1);
          await assert.rejects(
            t.store.resolve(resolveOf(n, evidence)),
            authorityRefused('step_up_required'),
          );
          await t.sessions.put(m4aSessionRow(OWNER_SESSION, OWNER));
          // The evidence of the resolution: at the end of the window when asked, one millisecond past it once held.
          t.clock.time = look + 5 * MIN;
          slowHold(look + 5 * MIN + 1);
          await assert.rejects(
            t.store.resolve(resolveOf(n, evidence)),
            resolutionRefused('evidence_stale'),
          );
          assert.equal((await t.store.getAttempt(ids.attempt))?.release, null);
          assert.deepEqual(await actions(t), audit);
          // Fresh evidence, a resolution; its replay with a step-up that runs out while held is refused.
          t.clock.time = T0 + 20 * MIN;
          const fresh = (await prepare(t, n, T0 + 20 * MIN - SEC, {}, 0x44)).evidence.evidenceId;
          assert.equal((await t.store.resolve(resolveOf(n, fresh))).replayed, false);
          await t.sessions.put(
            m4aSessionRow(OWNER_SESSION, OWNER, { elevatedUntil: T0 + 20 * MIN + 1 }),
          );
          slowHold(T0 + 20 * MIN + 1);
          await assert.rejects(
            t.store.resolve(resolveOf(n, fresh)),
            authorityRefused('step_up_required'),
          );
          await t.sessions.put(m4aSessionRow(OWNER_SESSION, OWNER));
          assert.equal((await t.store.resolve(resolveOf(n, fresh))).replayed, true);
          assert.equal(t.installation.active(), 0);
        });
      });
    });
  });
}

/** The n-th run's apply, sent, its answer lost, and settled `lost` by its winner: the guard held, the run waiting. */
async function lostAt(t: Suite, n: number) {
  const r = await sent(t, n);
  t.clock.time = T0 + 3 * MIN + 2;
  await recorded(t, n, r.claim, r.sendToken, null);
  t.clock.time = T0 + 3 * MIN + 3;
  const settled = await t.store.settle({
    claim: r.claim,
    outcome: lostOutcome(n),
    sendToken: r.sendToken,
  });
  assert.equal(settled.attempt.outcome?.outcome, 'lost');
  assert.equal(settled.run.state, 'awaiting_input');
  return r;
}

/** A verified create (run `s`), and its rollback (run `n`), sent at 10:07, its answer lost, settled `lost`. */
async function lostRollback(t: Suite, s: number, n: number) {
  const { ids: source, claim, sendToken } = await sent(t, s);
  const { terminal, succeeded } = await checkpointed(t, s, claim);
  await recorded(t, s, claim, sendToken, terminal as unknown as JsonValue);
  t.clock.time = T0 + 5 * MIN;
  await t.store.settle({ claim, outcome: succeeded, sendToken });
  const r = await requested(t, n, 'rollback', source, T0 + 5 * MIN + 1);
  t.clock.time = T0 + 6 * MIN;
  await t.store.decide({
    runId: r.ids.run,
    request: approval(n, r.plan.planHash, r.plan.binding.envelopeHash),
    authority: m4aAuthorityFor('approve', r.ids.run),
  });
  const held = await claimed(t, T0 + 7 * MIN);
  assert.equal((await t.store.reserveForExecution({ claim: held, actor: OWNER })).kind, 'reserved');
  t.clock.time = T0 + 7 * MIN + 1;
  const won = await t.store.claimDispatch(
    m4aClaimOf(n, T0 + 7 * MIN + 1, {
      fence: held.fence,
      envelopeHash: r.plan.binding.envelopeHash,
    }),
  );
  assert.equal(won.kind, 'claimed');
  t.clock.time = T0 + 7 * MIN + 2;
  await recorded(t, n, held, won.sendToken, null);
  t.clock.time = T0 + 7 * MIN + 3;
  const settled = await t.store.settle({
    claim: held,
    outcome: lostOutcome(n),
    sendToken: won.sendToken,
  });
  assert.equal(settled.attempt.outcome?.outcome, 'lost');
  return { source, r };
}

/**
 * What the composition seals from the receiver's recorded refusal of the n-th run's apply, with its look of the slot at
 * `at`; `serial` gives the look and the evidence IDs of their own.
 */
function noEffect(n: number, at: number, extra: Partial<M4aNoEffectToSeal> = {}, serial = 0x42) {
  const ids = m4aIds(n);
  const binding = m4aBoundPlan(n).plan.binding;
  return m4aIssueNoEffect({
    evidenceId: m4aTestId(n * 0x100 + serial + 0x80),
    observationId: m4aTestId(n * 0x100 + serial),
    runId: ids.run,
    attemptId: ids.attempt,
    purpose: 'reconcile',
    observedAt: at,
    targetAlias: 'lab-one',
    targetEpoch: 3,
    accessRevision: 4,
    destinationRevision: 7,
    slot: 'absent',
    ownerAttemptId: null,
    unrelatedEntries: 'unchanged',
    noLateWriter: 'proven',
    ledger: 'consistent',
    hostPin: binding.hostPin,
    envelopeHash: binding.envelopeHash,
    operation: 'create',
    approvalId: ids.approval,
    sourceAttemptId: null,
    refusalSeq: 9,
    ...extra,
  });
}

/** The owner's look (and evidence, when it shows no effect) of the n-th run's lost attempt, at the suite's clock. */
const record = (
  t: Suite,
  n: number,
  at: number,
  extra: Partial<M4aNoEffectToSeal> = {},
  serial = 0x42,
) =>
  t.store.recordNoEffectEvidence({
    evidence: noEffect(n, at, extra, serial),
    authority: m4aAuthorityFor('resolve', m4aIds(n).run),
  });

/** The owner's evidence of no effect of the n-th run's lost attempt, at the suite's clock: written, or the test fails. */
async function prepare(
  t: Suite,
  n: number,
  at: number,
  extra: Partial<M4aNoEffectToSeal> = {},
  serial = 0x42,
) {
  const write = await record(t, n, at, extra, serial);
  assert.ok(write.evidence !== null, `no evidence: ${String(write.unproven)}`);
  assert.equal(write.unproven, null);
  return { ...write, evidence: write.evidence };
}

/** The look of the n-th run's lost attempt, written with no evidence on it, for `reason`. */
async function lookOnly(
  t: Suite,
  n: number,
  at: number,
  extra: Partial<M4aNoEffectToSeal>,
  serial: number,
  reason: 'evidence_insufficient' | 'evidence_stale' = 'evidence_insufficient',
  what: string = reason,
) {
  const write = await record(t, n, at, extra, serial);
  assert.equal(write.evidence, null, what);
  assert.equal(write.unproven, reason, what);
  assert.equal(write.replayed, false, what);
  assert.equal(write.observation.purpose, 'reconcile', what);
  assert.equal(write.observation.observedAt, at, what);
  assert.equal(await t.store.getEvidence(m4aTestId(n * 0x100 + serial + 0x80)), null, what);
  return write.observation;
}

/** What the receiver names when it holds no refusal of the attempt. */
const NO_REFUSAL = {
  operation: null,
  approvalId: null,
  sourceAttemptId: null,
  refusalSeq: null,
} as const satisfies Partial<M4aNoEffectToSeal>;

/** The key of a resolution of the n-th run's lost attempt. */
const resolveKey = (n: number, k = 0): string => m4aTestId(n * 0x100 + 0x30 + k);

/** The owner's resolution of the n-th run's lost attempt on `evidenceId`. */
const resolveOf = (
  n: number,
  evidenceId: string,
  extra: { readonly key?: string; readonly attemptId?: string } = {},
) => ({
  runId: m4aIds(n).run,
  request: {
    decision: 'resolve_no_effect' as const,
    idempotencyKey: extra.key ?? resolveKey(n),
    attemptId: extra.attemptId ?? m4aIds(n).attempt,
    evidenceId,
  },
  authority: m4aAuthorityFor('resolve', m4aIds(n).run),
});

const resolutionRefused =
  (reason: string) =>
  (error: unknown): boolean => {
    assert.ok(error instanceof M4aRefusedError, String(error));
    assert.equal(error.code, 'm4a_resolution_refused');
    assert.equal(error.details.reason, reason);
    return true;
  };

/** The key of the revocation of the n-th run's approval: of its own, in the identities of that run. */
const revokeKey = (n: number): string => m4aTestId(n * 0x100 + 0x0e);

/** The owner revokes the approval of the n-th run, at the suite's clock. */
function revoke(
  t: Suite,
  n: number,
  extra: {
    readonly approvalId?: string;
    readonly idempotencyKey?: string;
    readonly authority?: M4aAuthority;
  } = {},
) {
  const ids = m4aIds(n);
  return t.store.requestRevoke({
    runId: ids.run,
    request: {
      decision: 'revoke',
      idempotencyKey: extra.idempotencyKey ?? revokeKey(n),
      approvalId: extra.approvalId ?? ids.approval,
    },
    authority: extra.authority ?? m4aAuthorityFor('revoke', ids.run),
  });
}

/** The receiver's acknowledgement of the n-th run's revocation, sealed as the composition seals what it answered. */
function ackOf(
  n: number,
  receiverSeq: number,
  extra: Partial<Parameters<typeof m4aIssueRevocationAck>[0]> = {},
) {
  const ids = m4aIds(n);
  return m4aIssueRevocationAck({
    runId: ids.run,
    approvalId: ids.approval,
    idempotencyKey: revokeKey(n),
    targetEpoch: 3,
    receiverSeq,
    effectiveAt: '2026-12-26T10:03:30.000Z',
    ...extra,
  });
}
