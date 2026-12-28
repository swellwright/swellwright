// The transactions of the M4a orchestration (ADR 0057, Delivery slice 4a): every change of an M4a run is one of them, and
// each moves the run row, its steps, its M4a records, its run events and their strict audit together, in one unit of
// work that each store gives (the store in memory over one staged copy of the run tables and the records, the one over
// PostgreSQL over one transaction). They are written once here, over `M4aRunUnit`, so the two stores cannot keep different
// rules, and the suite in `testing/m4a-orchestration-contract.ts` holds both to them.
//
//   - `m4aRequestRun`: the run that the server's planner built (`M4aRunPlanner`), its steps, the M4a request with its audit
//     and `request_approval`, or, for a key used before by the same person with the same content, the run of the first
//     request and nothing new;
//   - `m4aDecide`: the decision with its audit and the move of the run (`approve` to `queued`, `approve_rollback` to
//     `rollback_requested`, `reject` to `cancelled`); a repeat moves nothing again;
//   - `m4aClaimNext`: the claim of the M4a executor, the only one that takes an M4a run (the generic `claimNext` never
//     does); it takes a run only with a granted approval of its own request, and a run whose cancel is pending and that
//     sent nothing is closed instead of handed out;
//   - `m4aReserveForExecution`: under a live claim, the one reservation of the approval, with the intent and the guard,
//     or, when the approval lapsed or was revoked before any attempt exists, the failure of the run (no attempt invented);
//   - `m4aSettle`: under a live claim, the outcome of the attempt, the move of the run, a failed step, the release of its
//     lease and resource locks, and (only through `recordOutcome`) the release of the guard. After a claim of the send an
//     outcome stands only on what the winner of that claim recorded (`M4aSendResultRecord`);
//   - `m4aCancel`: the request of a person; it ends the run at once only while nothing was or can be sent (no attempt, or
//     an attempt whose send it closes atomically with an abandonment), and is only a request once a send was possible;
//   - `m4aReadExecution` (slice 4b): under a live claim, the one consistent read of the run, its records, the guard of the
//     slot and the latest look at it, from which the API builds what a step is about to send on; it writes nothing;
//   - `m4aRecordHeldObservation` (slice 4b): under a live claim, the one product writer of an observation, which takes
//     only an observation that the trusted receiver adapter sealed (`observation-seal.ts`);
//   - `m4aRequestRevoke` (slice 4c.1): a person's request to revoke the approval of a run, `pending` until the receiver
//     orders it; it needs no hold and changes nothing else about the run, its attempt or its guard;
//   - `m4aRecordRevocationAck` (slice 4c.1): the one writer of the receiver's acknowledgement that the revocation took
//     effect, which takes only an acknowledgement that the composition of the executor sealed from the live answer of its
//     receiver (`revocation-seal.ts`), for exactly this request, and orders it after any admission the store recorded;
//   - `m4aReadLost` (slice 4c.2): an owner's read of the run's lost attempt, under its locks, before the composition asks
//     its receiver about it; it writes nothing;
//   - `m4aRecordNoEffectEvidence` (slice 4c.2): the look of the slot that the composition sealed from one answer of its
//     receiver about the run's lost attempt (`no-effect-seal.ts`), recorded whatever it shows, so that a later look
//     refutes earlier evidence, and the evidence of no effect on it only when it shows no effect and the receiver's
//     final record of the refusal of exactly that attempt; on a live owner's authority; it releases nothing;
//   - `m4aResolve` (slice 4c.2): the one release of a lost guard, `proven_no_effect`, by an owner with a fresh step-up,
//     on that evidence, checked again at the moment it is used; the attempt stays `lost` and the run where it waits.
// Both read the installation from a source that holds it through their commit (`M4aInstallationHold`), after their
// locks and before the session and the clock, so nothing they judge is of a time read before a wait for it; a store
// that has none writes no evidence (only the look) and no resolution.
//
// A person's transaction (a request, a decision, a cancel, a revocation) carries an `M4aAuthority`, which it checks again inside the
// transaction against the session rows (`M4aRunUnit.session`), replays included: the session is live and of an active
// owner of the same credential epoch, and an approval has a step-up that is still fresh. The actor and the audit context
// come from it.
//
// The order of the locks is the one of the records: the run, the idempotency key, the slot, then the resource locks of
// the run. Every lock is taken before the first audit entry, and the store's clock is read once, after the locks: every
// time a transaction decides on or keeps is that one reading (`m4aOneTime`). The claim alone also reads the clock before
// its locks, to select candidates, and decides again at the reading after them. No network call is made inside any of
// them. The send itself is not here: `claimDispatch` stays its own commit (a staged claim authorizes nothing), and it
// refuses while a cancel is pending (`cancel_pending`). Nothing in the product calls these transactions yet: there is no
// M4a executor (slice 4b).

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import {
  M4A_ERROR_MESSAGES,
  M4A_EVIDENCE_MAX_AGE_SECONDS,
  M4A_OUTCOMES_FOR_DIRECTION,
  M4aKeptErrorCodeSchema,
  type CreateM4aRunRequest,
  type M4aDecisionRequest,
  type M4aDirection,
  type M4aKeptErrorCode,
  type M4aOutcome,
  type M4aPlan,
  type M4aStaleReason,
  type RequestM4aRollbackRequest,
} from '@swellwright/contracts';

import { canonicalJson, planHash, runLocksOf, sha256Hex, type RunPlan } from '../plan.js';
import { InvalidTransitionError } from '../machine.js';
import { transition as runTransition, type RunEvent, type RunState } from '../run-state.js';
import { remoteId } from '../step.js';
import { transitionStep as stepTransition, type StepEvent, type StepState } from '../step-state.js';
import {
  FenceLostError,
  InvalidDataError,
  NotFoundError,
  StateConflictError,
  StoreError,
  type Claim,
  type Claimed,
  type RunRecord,
  type RunRisk,
  type StepRecord,
} from '../store.js';
import { uuidv7 } from '../id.js';
import {
  m4aAssertId,
  m4aAssertPartialBasis,
  m4aClientRequest,
  m4aDispatchDigest,
  m4aDecisionReplay,
  m4aEvidenceProblem,
  m4aInstantMs,
  m4aRequestReplay,
  m4aSnapshot,
  recordDecision,
  recordEvidence,
  recordObservation,
  recordOutcome,
  recordRequest,
  recordRevocationEffect,
  requestRevocation,
  reserve,
  resolveNoEffect,
  stageDispatch,
  type M4aUnit,
} from './operations.js';
import { m4aUnsealNoEffect, type M4aSealedNoEffect } from './no-effect-seal.js';
import { m4aUnsealObservation, type M4aSealedObservation } from './observation-seal.js';
import { m4aUnsealRevocationAck, type M4aSealedRevocationAck } from './revocation-seal.js';
import {
  M4aRefusedError,
  type M4aActorRef,
  type M4aAttemptRecord,
  type M4aDecisionRecord,
  type M4aEvidenceRecord,
  type M4aObservationRecord,
  type M4aRequestContext,
  type M4aRequestRecord,
  type M4aRevocationRecord,
  type M4aSlotHead,
  type M4aWrite,
  type NewM4aOutcome,
} from './records.js';
import { m4aDirectionOf } from './workflow.js';

// ---------------------------------------------------------------------------------------------------------------
// The authority of a person.

/** What a person may ask of an M4a run, each a transaction of its own. */
export const M4A_AUTHORITY_OPERATIONS = [
  'request',
  'approve',
  'reject',
  'cancel',
  'revoke',
  // Slice 4c.2: the evidence of no effect of a lost attempt, and its resolution (which also needs a fresh step-up).
  'resolve',
] as const;
export type M4aAuthorityOperation = (typeof M4A_AUTHORITY_OPERATIONS)[number];

/** What the API verified of a person's request, before it is sealed (`m4aIssueAuthority`). */
export interface M4aAuthorityGrant {
  /** The session the request came on, as the API authenticated it from the cookie. */
  readonly sessionId: string;
  readonly userId: string;
  /** The credential epoch of that session when the API authenticated it (ADR 0049), as a decimal string. */
  readonly sessionEpoch: string;
  readonly operation: M4aAuthorityOperation;
  /** What it is asked of: the run of a decision or a cancel, the idempotency key of a request. */
  readonly subject: string;
  readonly context: M4aRequestContext | null;
  /**
   * The exact command the authority is for, as the API validated it (PR 5b): a request for a run, a rollback, a
   * decision, a revocation or a resolution. Its digest is sealed; the store's write of that command takes the authority
   * only for a command of its own input with the same digest. Absent for what is not a command of a person's request
   * (a cancel, an owner's read of a lost attempt, the gathering of evidence of no effect).
   */
  readonly command?: M4aAuthorityCommand | null;
}

/** A command of a person, as the API validated it: its request body, and for a rollback the run of its path. */
export interface M4aAuthorityCommand {
  readonly request: unknown;
  readonly sourceRunId?: string;
}

/**
 * The authority of a person's request: a grant that the API made from the session it authenticated, sealed by
 * `m4aIssueAuthority` so that no object built elsewhere passes for one. It is trusted for nothing on its own: the
 * transaction checks the seal, reads the session again after its locks, and refuses anything else than the operation,
 * the subject and (for the write of a command) the exact command the authority names.
 *
 * A copy keeps the seal, and nothing makes an authority single-use (ADR 0057, Delivery PR 5b): bound to one exact
 * command, a copy can only ask for that same command again, which is idempotent by its key and checked again under the
 * locks of the store, the session included.
 */
export interface M4aAuthority {
  readonly sessionId: string;
  readonly userId: string;
  readonly sessionEpoch: string;
  readonly operation: M4aAuthorityOperation;
  readonly subject: string;
  readonly context: M4aRequestContext | null;
  /** The digest of the command the authority is for (`m4aCommandDigest`), or null when it is for none. */
  readonly commandDigest: string | null;
  /** The seal of the issuer over every other field; a copy of the object keeps it. */
  readonly seal: string;
}

/**
 * A session as the store holds it now, read inside the transaction under a lock that a revocation of it waits for (in
 * PostgreSQL the rows of the session and its user `FOR SHARE`): the orchestration decides on it, in both stores alike.
 */
export interface M4aSessionRow {
  readonly sessionId: string;
  readonly userId: string;
  /** The user as the audit names them. */
  readonly actor: M4aActorRef;
  /** The role of the user now (`owner`, `operator`, ...). */
  readonly role: string;
  readonly userActive: boolean;
  /** `active` for a finished sign-in; a session that only verified a password may not act. */
  readonly stage: string;
  readonly expiresAt: number;
  readonly absoluteExpiresAt: number;
  /** Until when a step-up of the session counts as fresh; null when it never had one. */
  readonly elevatedUntil: number | null;
  /** Whether the session was issued for the credential epoch its user has now (ADR 0049). */
  readonly sameEpoch: boolean;
  /** The credential epoch of the session row, as a decimal string: the one the API authenticated, or it changed since. */
  readonly credentialEpoch: string;
}

export const M4A_AUTHORITY_REFUSALS = [
  'authority_unverified',
  'authority_mismatch',
  'session_invalid',
  'not_owner',
  'step_up_required',
] as const;
export type M4aAuthorityRefusal = (typeof M4A_AUTHORITY_REFUSALS)[number];

const AUTHORITY_MESSAGES: Readonly<Record<M4aAuthorityRefusal, string>> = {
  authority_unverified: 'The authority was not issued for a verified session.',
  authority_mismatch: 'The authority was verified for another operation.',
  session_invalid: 'The session is not live.',
  not_owner: 'Only the owner may do this.',
  step_up_required: 'This needs a fresh step-up.',
};

/**
 * Where the request of an authority came from, for the audit of its transaction; null when it names nothing (or is not an
 * authority at all, which the transaction then refuses).
 */
export function m4aAuthorityContext(authority: unknown): M4aRequestContext | null {
  if (typeof authority !== 'object' || authority === null) {
    return null;
  }
  const context: unknown = (authority as { readonly context?: unknown }).context;
  if (typeof context !== 'object' || context === null) {
    return null;
  }
  const { ip, requestId } = context as { readonly ip?: unknown; readonly requestId?: unknown };
  return {
    ip: typeof ip === 'string' ? ip : null,
    requestId: typeof requestId === 'string' ? requestId : null,
  };
}

/**
 * The key of the seal: made when the process loads this module and never leaves it, so only `m4aIssueAuthority` in this
 * process seals an authority that the transactions accept, and a stored or forwarded authority is worthless elsewhere.
 */
const SEAL_KEY = randomBytes(32);

const sealOf = (fields: Omit<M4aAuthority, 'seal'>): string =>
  createHmac('sha256', SEAL_KEY)
    .update(
      canonicalJson({
        sessionId: fields.sessionId,
        userId: fields.userId,
        sessionEpoch: fields.sessionEpoch,
        operation: fields.operation,
        subject: fields.subject,
        context: fields.context,
        commandDigest: fields.commandDigest,
      }),
    )
    .digest('hex');

/**
 * The digest of a person's command (PR 5b): its operation, its subject, the run of the path of a rollback and its request
 * body as the API validated it, in canonical JSON. What the issuer seals and what each write of a command recomputes from
 * its own input. The kind of command is part of it without a field of its own: the operation names a request, an
 * approval, a rejection, a revocation or a resolution, and of the requests only a rollback has a run of its path
 * (`sourceRunId`, null for a new run) and a `sourceAttemptId` in its body.
 */
export function m4aCommandDigest(
  operation: M4aAuthorityOperation,
  subject: string,
  command: M4aAuthorityCommand,
): string {
  return `v1:${sha256Hex(
    canonicalJson({
      operation,
      subject,
      sourceRunId: command.sourceRunId ?? null,
      request: command.request,
    }),
  )}`;
}

/**
 * Seals what the API verified of a person's request into the authority the transactions take. The API calls it only
 * from the session it authenticated, for the one command of the one request that carries it
 * (`apps/api/src/m4a/m4a-http-commands.ts`); the transaction still checks the session row
 * itself, inside its locks. Malformed grants are refused (`InvalidDataError`).
 */
export function m4aIssueAuthority(given: M4aAuthorityGrant): M4aAuthority {
  const grant = m4aSnapshot(given);
  m4aAssertId(grant.sessionId, 'The session ID');
  m4aAssertId(grant.userId, 'The user ID');
  if (
    typeof grant.sessionEpoch !== 'string' ||
    !/^(0|[1-9][0-9]{0,18})$/.test(grant.sessionEpoch)
  ) {
    invalid('The credential epoch of the session is not a decimal number.');
  }
  if (!(M4A_AUTHORITY_OPERATIONS as readonly string[]).includes(grant.operation)) {
    invalid('The authority names no operation of M4a.');
  }
  if (typeof grant.subject !== 'string' || grant.subject.length === 0) {
    invalid('The authority names no subject.');
  }
  const context = m4aAuthorityContext(grant);
  let commandDigest: string | null = null;
  if (grant.command !== undefined && grant.command !== null) {
    try {
      commandDigest = m4aCommandDigest(grant.operation, grant.subject, grant.command);
    } catch {
      invalid('The command of the authority is not a value of the contract.');
    }
  }
  const fields: Omit<M4aAuthority, 'seal'> = {
    sessionId: grant.sessionId,
    userId: grant.userId,
    sessionEpoch: grant.sessionEpoch,
    operation: grant.operation,
    subject: grant.subject,
    context,
    commandDigest,
  };
  return Object.freeze({ ...fields, seal: sealOf(fields) });
}

/**
 * Whether a value is an authority with the seal of this process over exactly its fields. For the tests of the engine
 * (`@swellwright/engine/testing`); not in the public index.
 */
export function m4aAuthoritySealed(authority: unknown): boolean {
  return typeof authority === 'object' && authority !== null && sealed(authority as M4aAuthority);
}

/** Whether the authority carries the seal of this process over exactly its fields. */
function sealed(authority: M4aAuthority): boolean {
  if (typeof authority.seal !== 'string' || !/^[0-9a-f]{64}$/.test(authority.seal)) {
    return false;
  }
  let expected: Buffer;
  try {
    expected = Buffer.from(sealOf(authority), 'hex');
  } catch {
    // A field that is not a value of JSON was never sealed.
    return false;
  }
  return timingSafeEqual(expected, Buffer.from(authority.seal, 'hex'));
}

/** The authority of a person's transaction did not hold inside it: nothing was written (the API answers 401 or 403). */
export class M4aAuthorityError extends StoreError {
  constructor(readonly reason: M4aAuthorityRefusal) {
    super(AUTHORITY_MESSAGES[reason]);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The planner of the server.

/** The guard of a slot as the planner is told it (the shape of the policy's `M4aGuardFact`). */
export type M4aGuardState =
  { readonly state: 'free' } | { readonly state: 'held'; readonly attemptId: string };

/**
 * The identifiers the server chose for a request, before anything is planned or written (UUIDv7s). The evidence the plan
 * rests on is not among them: its ID is the one of the stored snapshot the planner read (`M4aPlanningFacts`), never one
 * chosen apart from it.
 */
export interface M4aRunIds {
  readonly runId: string;
  readonly attemptId: string;
  readonly approvalId: string;
}

/** What the planner built: the engine plan from the registered workflow, its risk and the sealed M4a plan. */
export interface M4aPlannedRun {
  readonly runPlan: RunPlan;
  readonly risk: RunRisk;
  readonly plan: M4aPlan;
}

/** The physical slot a request acts on: the installation of the configured target and the one slot of M4a. */
export interface M4aTargetSlot {
  readonly targetEpoch: number;
  readonly slot: string;
}

/**
 * The server's planner (the steps package gives it, `m4aRunPlanner`; the engine never depends on the steps). From the
 * client's request and the identifiers alone it plans the run from the registered workflow of the exact key, derives the
 * locks from the steps, seals the envelope and asks the policy (stage `plan`); it refuses (`M4aRefusedError`, the disabled
 * build included) what may not be planned now. It writes nothing and makes no network call: it runs inside the
 * transaction of the request, after its locks.
 */
export interface M4aRunPlanner {
  /**
   * The slot the request would act on, from the server's configuration alone: the transaction locks it before it reads
   * the clock, and refuses a plan for any other.
   */
  slotOf(request: CreateM4aRunRequest | RequestM4aRollbackRequest): Promise<M4aTargetSlot>;
  plan(input: {
    readonly request: CreateM4aRunRequest | RequestM4aRollbackRequest;
    readonly ids: M4aRunIds;
    /** The store's clock when the request is planned (the time of its transaction). */
    readonly now: number;
    /** The guard of that slot as the store holds it now, under the lock of the slot. */
    readonly guard: M4aGuardState;
  }): Promise<M4aPlannedRun>;
}

// ---------------------------------------------------------------------------------------------------------------
// The unit of work.

/** What an M4a transaction may change on the row of its run (never its plan, its workflow or its ID). */
export type M4aRunPatch = Partial<
  Pick<
    RunRecord,
    | 'state'
    | 'startedAt'
    | 'finishedAt'
    | 'cancelRequestedAt'
    | 'pauseRequestedAt'
    | 'workerId'
    | 'leaseExpiresAt'
    | 'fence'
    | 'waiting'
    | 'retryAfter'
  >
>;

export type M4aStepPatch = Partial<
  Pick<StepRecord, 'state' | 'errorCode' | 'errorMessage' | 'finishedAt'>
>;

/**
 * The records' unit of work, and the tables of the run store in the same unit: one transaction in PostgreSQL, one staged
 * copy in memory. Everything is read after the lock of its run (`lockRun`, `lockRunId`), which is the run store's own.
 * Its methods are plain functions (no `this`): the orchestration wraps a unit by spreading it.
 */
export interface M4aRunUnit extends M4aUnit {
  /**
   * The store's clock read now, apart from the one reading of the transaction (`now`): only for the selection of the
   * claim, which is decided again at `now`, after its locks.
   */
  readClock(): number;
  /** The lock of a run ID that need not have a row yet: the run that this transaction creates. */
  lockRunId(runId: string): Promise<void>;
  /** Takes the lock of the run when it is free now; false when another transaction holds it. */
  tryLockRun(runId: string): Promise<boolean>;
  /** The run row, read after its lock; null when there is none. */
  runRecord(runId: string): Promise<RunRecord | null>;
  /** The steps of the run, in their order. */
  steps(runId: string): Promise<readonly StepRecord[]>;
  insertRun(run: RunRecord, steps: readonly StepRecord[]): Promise<void>;
  updateRun(runId: string, patch: M4aRunPatch): Promise<void>;
  updateStep(runId: string, index: number, patch: M4aStepPatch): Promise<void>;
  /** The locks of the resources of the run's plan, in their fixed order, held to the end of the unit. */
  lockResources(run: RunRecord): Promise<void>;
  /** Under those locks: every lock of the plan is still a row of this run with this fence, else `LockLostError`. */
  verifyLocks(run: RunRecord, claim: Claim): Promise<void>;
  /** Under the same locks: the resource locks the run holds are released. */
  releaseLocks(run: RunRecord): Promise<void>;
  /**
   * The M4a runs an M4a executor might take at `now`, oldest first, at most `limit`: a selection only, decided again
   * after the lock of each run.
   */
  claimCandidates(now: number, limit: number): Promise<readonly string[]>;
  /** The session and its user as they are now, under a lock that a revocation waits for; null when there is none. */
  session(sessionId: string): Promise<M4aSessionRow | null>;
  /**
   * The installation of the lab target as the store's source holds it now (slice 4c.2), held unchanged by that source
   * until this unit is known to have ended (committed or rolled back), and for good when its end is not known; null when
   * the store has no source that can hold it. Only the evidence of no effect and its resolution read it, after the locks
   * of the run, the key and the slot and before the session and the clock: without it no evidence is written (the look
   * is) and nothing is resolved.
   */
  installation(): Promise<M4aHeldInstallation | null>;
}

/**
 * The installation of the lab target as the control plane holds it (slice 4c.2): its identity and the access that is
 * current. What a transaction decides on it holds through its commit only when the source held it (`M4aInstallationHold`).
 */
export interface M4aHeldInstallation {
  readonly targetAlias: string;
  readonly targetEpoch: number;
  readonly hostPin: string;
  readonly helperDigest: string;
  readonly accessRevision: number;
  readonly destinationRevision: number;
}

/**
 * A source of the installation that can hold it through a transaction (slice 4c.2): `hold` answers the installation as it
 * is now, and no change of it is made until `release` is called; the store calls `release` only once it knows how the
 * transaction ended (committed, or rolled back), and never when it does not (a COMMIT whose answer was lost may still be
 * applied: the hold is kept, fail closed). A source that cannot promise that is not one: the product has none yet (a
 * durable installation that the transaction itself locks is a prerequisite of ADR 0057, Delivery), so its stores release
 * nothing on evidence. A test stand gives a controlled source that a change of the installation waits for.
 */
export interface M4aInstallationHold {
  hold(): Promise<{ readonly installation: M4aHeldInstallation; release(): void }>;
}

// ---------------------------------------------------------------------------------------------------------------
// What a caller gives and gets.

/** A person's request for a run: the client's request, the identifiers the server chose, and the person's authority. */
export interface M4aRunRequestInput {
  readonly request: CreateM4aRunRequest | RequestM4aRollbackRequest;
  /**
   * For a rollback, and only for one: the run the person asked to roll back (the run of `POST /runs/{id}/rollback`).
   * The transaction checks, under its locks and before any replay or write, that the attempt the request undoes is the
   * one this run asked for; otherwise it writes nothing (`m4a_rollback_unavailable`).
   */
  readonly sourceRunId?: string;
  readonly ids: M4aRunIds;
  /** Of the operation `request`, for the idempotency key of the request. */
  readonly authority: M4aAuthority;
}

export interface M4aRunWrite {
  readonly run: RunRecord;
  readonly request: M4aRequestRecord;
  /** The key was used before for exactly this: the first run, and nothing was written. */
  readonly replayed: boolean;
}

export interface M4aDecideInput {
  readonly runId: string;
  readonly request: Extract<M4aDecisionRequest, { decision: 'approve' | 'reject' }>;
  /** Of the operation `approve` or `reject` (as the request says), for this run. */
  readonly authority: M4aAuthority;
}

export interface M4aDecideWrite {
  readonly run: RunRecord;
  readonly decision: M4aDecisionRecord;
  readonly replayed: boolean;
}

export interface M4aClaimInput {
  readonly workerId: string;
  readonly leaseMs: number;
}

export type M4aClaimResult =
  | { readonly kind: 'claimed'; readonly claimed: Claimed }
  /** The run had a cancel pending and nothing was or could be sent: it was closed instead of handed out. */
  | {
      readonly kind: 'cancelled';
      readonly run: RunRecord;
      readonly attempt: M4aAttemptRecord | null;
    };

export interface M4aReserveInput {
  readonly claim: Claim;
  readonly actor: M4aActorRef | null;
}

export type M4aReservation =
  | { readonly kind: 'reserved'; readonly attempt: M4aAttemptRecord; readonly replayed: boolean }
  /** No attempt was reserved: the approval could not be used any more, and the run failed for it (no outcome is invented). */
  | {
      readonly kind: 'approval_unusable';
      readonly run: RunRecord;
      readonly staleReasons: readonly M4aStaleReason[];
      readonly revoked: boolean;
    }
  /** No attempt was reserved: a cancel was pending, and the run was cancelled. */
  | { readonly kind: 'cancelled'; readonly run: RunRecord };

export interface M4aSettleInput {
  readonly claim: Claim;
  readonly outcome: NewM4aOutcome;
  /**
   * The step that failed, written as failed in the same transaction, with a code of the contract and its fixed text
   * (`M4A_ERROR_MESSAGES`): nothing a receiver or a library printed reaches the step or its event.
   */
  readonly failedStep?: {
    readonly index: number;
    readonly code: M4aKeptErrorCode;
  };
  /**
   * The send token the winning claim of the send was given (`claimDispatch`). On the fence of that claim every outcome,
   * `lost` included, needs it: a call of the same hold without it lost the claim or does not know that it won. On a later
   * fence (a takeover) it is not needed: the new holder reads the result the winner recorded and settles on that.
   */
  readonly sendToken?: string | null;
  /**
   * Internal to the settlement (no API field, no column): the look the open postconditions of a `rollback_partial` were
   * read from. Required for that outcome and refused for any other; under the slot lock it must be the newest current
   * look of the attempt, and `unverified` exactly what it leaves open (`m4aPartialUnverified`), or nothing is written.
   */
  readonly basisObservationId?: string;
}

export interface M4aSettleWrite {
  readonly run: RunRecord;
  readonly attempt: M4aAttemptRecord;
  /** The outcome was recorded already, with this content: nothing was written. */
  readonly replayed: boolean;
}

export interface M4aCancelInput {
  readonly runId: string;
  /** Of the operation `cancel`, for this run. */
  readonly authority: M4aAuthority;
}

export type M4aCancelResult =
  /** The run ended: nothing was or can be sent (`attempt` is the one closed without a send, if there was one). */
  | {
      readonly kind: 'cancelled';
      readonly run: RunRecord;
      readonly attempt: M4aAttemptRecord | null;
    }
  /** A send was possible, or nobody holds the run live: the cancel is a request, kept on the run and in its events. */
  | { readonly kind: 'requested'; readonly run: RunRecord };

export interface M4aExecutionReadInput {
  /** The live hold of the run that reads (ADR 0048): a read for anybody else is refused (`FenceLostError`). */
  readonly claim: Claim;
}

/**
 * What the holder of an M4a run reads in one transaction, under the locks of the run, its slot and its resources and at
 * the store's clock read after them (slice 4b): the run, its request, the decision and a revocation of its approval, the
 * attempt, the head of the chain of guards of the physical slot, and the latest look at that slot in any run. Nothing
 * of it is read apart from the rest, so no fact of it is older or newer than another.
 */
export interface M4aExecutionRead {
  /** The store's clock, read once after the locks: the time every fact here holds at. */
  readonly now: number;
  readonly run: RunRecord;
  readonly request: M4aRequestRecord;
  readonly decision: M4aDecisionRecord | null;
  readonly revocation: M4aRevocationRecord | null;
  /** Null while nothing is reserved for the run. */
  readonly attempt: M4aAttemptRecord | null;
  readonly slotHead: M4aSlotHead | null;
  /** The look at the physical slot `(targetEpoch, slot)` with the highest place among its looks, in any run; or null. */
  readonly slotObservation: M4aObservationRecord | null;
  /**
   * Whether that look is the current one: no other look at the slot was made at or after it (`newerObservation`). False
   * when the looks disagree on their order; true when there is none.
   */
  readonly slotObservationCurrent: boolean;
  /**
   * The latest time any look at the physical slot was made, in any run, whatever order they were recorded in (the
   * greatest `observedAt`, read under the slot lock); null when there is none. A snapshot that is to stand for the slot
   * must be strictly newer than it.
   */
  readonly slotLatestObservedAt: number | null;
}

export interface M4aHeldObservationInput {
  /** The live hold of the run the observation is of. */
  readonly claim: Claim;
  /**
   * The observation as the trusted receiver adapter made it from the live answer of one look, with its seal
   * (`@swellwright/engine/m4a-observation-issuer`): anything else is refused before a lock is taken.
   */
  readonly observation: M4aSealedObservation;
}

export interface M4aRevokeInput {
  readonly runId: string;
  /** The approval of this run, revoked under a key of its own. */
  readonly request: Extract<M4aDecisionRequest, { decision: 'revoke' }>;
  /** Of the operation `revoke`, for this run. */
  readonly authority: M4aAuthority;
}

export interface M4aRevocationAckInput {
  /**
   * The receiver's acknowledgement that the revocation took effect, as the composition of the executor read it from the
   * live answer of its receiver and sealed it (`@swellwright/engine/m4a-revocation-issuer`): anything else is refused
   * before a lock is taken.
   */
  readonly ack: M4aSealedRevocationAck;
}

export interface M4aLostReadInput {
  readonly runId: string;
  /** Of the operation `resolve`, for this run. */
  readonly authority: M4aAuthority;
}

/** The run's request and its lost attempt, as the store holds them for an owner who may resolve it (`readLost`). */
export interface M4aLostRead {
  readonly request: M4aRequestRecord;
  readonly attempt: M4aAttemptRecord;
}

export interface M4aNoEffectEvidenceInput {
  /**
   * What the composition of the executor read from one answer of its receiver about the run's lost attempt (the look of
   * the slot and the receiver's record of the refusal), with the IDs it made, sealed by it
   * (`@swellwright/engine/m4a-no-effect-issuer`): anything else is refused before a lock is taken.
   */
  readonly evidence: M4aSealedNoEffect;
  /** Of the operation `resolve`, for the run of the evidence. */
  readonly authority: M4aAuthority;
}

/**
 * The look and the evidence on it, as written (or as they were written before, for a replay). A look that does not show
 * no effect of exactly this attempt is written too, with no evidence (`evidence` null, `unproven` why): it is newer than
 * any earlier evidence of the slot, which no resolution can use then.
 */
export interface M4aNoEffectEvidenceWrite {
  readonly observation: M4aObservationRecord;
  readonly evidence: M4aEvidenceRecord | null;
  /** Null exactly when `evidence` is not. */
  readonly unproven: 'evidence_insufficient' | 'evidence_stale' | null;
  readonly replayed: boolean;
}

export interface M4aResolveInput {
  readonly runId: string;
  /** The run's lost attempt, the evidence the store holds for it, under a key of its own. */
  readonly request: Extract<M4aDecisionRequest, { decision: 'resolve_no_effect' }>;
  /** Of the operation `resolve`, for this run, with a fresh step-up. */
  readonly authority: M4aAuthority;
}

/**
 * The transactions of the M4a orchestration, each one commit (see the head of `orchestration.ts`). A call that throws
 * something other than a refusal of the store has an unknown outcome (`M4aCommitUnknownError`): nothing it would have
 * authorized is granted, and the caller reads back by the IDs it already holds (the run, the attempt of the plan).
 */
export interface M4aOrchestrationStore {
  requestRun(input: M4aRunRequestInput): Promise<M4aRunWrite>;
  decide(input: M4aDecideInput): Promise<M4aDecideWrite>;
  claimNextM4a(input: M4aClaimInput): Promise<M4aClaimResult | null>;
  reserveForExecution(input: M4aReserveInput): Promise<M4aReservation>;
  settle(input: M4aSettleInput): Promise<M4aSettleWrite>;
  cancel(input: M4aCancelInput): Promise<M4aCancelResult>;
  /** The holder's one consistent read of what its executor decides on (see `M4aExecutionRead`). Writes nothing. */
  readExecution(input: M4aExecutionReadInput): Promise<M4aExecutionRead>;
  /**
   * The one product writer of an observation (slice 4b): under a live hold, with its locks, the seal of the trusted
   * receiver adapter checked, and only the verification of the attempt of this run, of its target and in its direction;
   * a repeat of the same observation is a replay (its record as it was written, never dated again).
   */
  recordHeldObservation(input: M4aHeldObservationInput): Promise<M4aWrite<M4aObservationRecord>>;
  /**
   * A person's request to revoke the approval of a run (slice 4c.1): `pending`, with its event and strict audit, on the
   * authority of a live owner session; a repeat of the same request by the same person is a replay, after the session
   * was checked again. It needs no hold, asks no receiver and changes nothing else.
   */
  requestRevoke(input: M4aRevokeInput): Promise<M4aWrite<M4aRevocationRecord>>;
  /**
   * The receiver's acknowledgement that a pending revocation took effect (slice 4c.1), only as the composition of the
   * executor sealed it for this request, and only after any admission the store recorded for the run's attempt. A repeat
   * of the same acknowledgement is a replay; another place in the receiver order is refused.
   */
  recordRevocationAck(input: M4aRevocationAckInput): Promise<M4aWrite<M4aRevocationRecord>>;
  /**
   * The evidence that the run's lost attempt had no effect (slice 4c.2): the look of the slot (`purpose: 'reconcile'`),
   * whatever it shows, and the evidence on it only when it shows no effect of a refusal the receiver recorded of exactly
   * this attempt, in one transaction, only as the composition of the executor sealed them from one answer of its
   * receiver, on the authority of a live owner. It releases nothing: only `resolve` does.
   */
  recordNoEffectEvidence(input: M4aNoEffectEvidenceInput): Promise<M4aNoEffectEvidenceWrite>;
  /**
   * The run's lost attempt for an owner who may resolve it (slice 4c.2), read under the locks of the run and its slot
   * after the session was checked: still `lost`, unresolved and the holder of its guard, or refused as the evidence
   * would be. Writes nothing: what the composition reads before it asks its receiver about the attempt, so that nobody
   * else has the receiver asked (the evidence's own transaction checks all of it again).
   */
  readLost(input: M4aLostReadInput): Promise<M4aLostRead>;
  /**
   * The one release of the guard of a lost attempt (slice 4c.2): `proven_no_effect`, on the evidence the store holds, by
   * an owner with a fresh step-up, replays included. The attempt stays `lost` and the run where it waits.
   */
  resolve(input: M4aResolveInput): Promise<M4aWrite<M4aAttemptRecord>>;
}

// ---------------------------------------------------------------------------------------------------------------
// Helpers.

/** How many claimable M4a runs `m4aClaimNext` looks at in one transaction. */
const CLAIM_WINDOW = 20;

/** The state in which an executor of each direction holds its run, and the one from which it first claims it. */
const HELD_STATE = { apply: 'running', rollback: 'rolling_back' } as const;
const ADMITTED_STATE = { apply: 'queued', rollback: 'rollback_requested' } as const;

/** States in which an M4a run never moves again. */
const ENDED: ReadonlySet<RunState> = new Set<RunState>([
  'succeeded',
  'failed',
  'cancelled',
  'rolled_back',
  'rollback_partial',
]);

/** The outcomes that stand on the receiver's terminal answer: the steps of the run must all have their checkpoint. */
const ADMITTED_OUTCOMES: readonly M4aOutcome[] = ['succeeded', 'rolled_back', 'rollback_partial'];

/** Why a run waits for a person after a lost attempt. */
export const M4A_LOST_WAITING = 'm4a_attempt_lost';

const invalid = (message: string): never => {
  throw new InvalidDataError(message);
};

/**
 * A move the state does not take is a definite refusal of the store (nothing is written), never an unknown commit: the
 * machines' own error is not a `StoreError`, so it is said again as one.
 */
function refuseMove<T>(move: () => T): T {
  try {
    return move();
  } catch (error) {
    if (error instanceof InvalidTransitionError) {
      throw new StateConflictError(error.message);
    }
    throw error;
  }
}

const transition = (state: RunState, event: RunEvent): RunState =>
  refuseMove(() => runTransition(state, event));

const transitionStep = (state: StepState, event: StepEvent): StepState =>
  refuseMove(() => stepTransition(state, event));

/**
 * The unit with one reading of the clock: the first `now()` after the locks is the time of the whole transaction, so the
 * run row, its events and its records never keep different instants. With a context, every audit fact of the unit names
 * where the request came from.
 */
export function m4aOneTime<U extends M4aRunUnit>(
  u: U,
  context: M4aRequestContext | null = null,
): U {
  let time: number | null = null;
  return {
    ...u,
    now: () => {
      time ??= u.now();
      return time;
    },
    audit: (fact) => u.audit(context === null ? fact : { ...fact, context }),
  };
}

function clock(u: M4aUnit): number {
  const now = u.now();
  if (!Number.isSafeInteger(now) || now < 0) {
    invalid('The clock of the store is not a time in milliseconds.');
  }
  return now;
}

const iso = (ms: number): string => new Date(ms).toISOString();

function directionOfRun(run: RunRecord): M4aDirection {
  const direction = m4aDirectionOf(run.workflowKey);
  if (direction === null) {
    throw new StateConflictError('The run is not an M4a run.');
  }
  return direction;
}

async function requireRun(u: M4aRunUnit, runId: string): Promise<RunRecord> {
  const run = await u.runRecord(runId);
  if (run === null) {
    throw new NotFoundError('There is no such run.');
  }
  return run;
}

async function requestOf(u: M4aRunUnit, runId: string): Promise<M4aRequestRecord> {
  const request = await u.request(runId);
  if (request === null) {
    throw new NotFoundError('There is no M4a request for the run.');
  }
  return request;
}

/**
 * What an authority was made for, judged without reading anything: it is one the issuer sealed, it names this operation
 * and this subject, and it carries the digest of exactly this command, or of none where there is no command.
 */
function assertPurpose(
  authority: M4aAuthority,
  operation: M4aAuthorityOperation,
  subject: string,
  command: M4aAuthorityCommand | null,
): void {
  // Checked as a value at run time: a caller outside the type system may pass anything.
  const given: unknown = authority;
  if (typeof given !== 'object' || given === null || !sealed(authority)) {
    throw new M4aAuthorityError('authority_unverified');
  }
  if (authority.operation !== operation || authority.subject !== subject) {
    throw new M4aAuthorityError('authority_mismatch');
  }
  if (command !== null) {
    // The write of a command takes only an authority for exactly the command of its own input (PR 5b): the key, the
    // hashes, the confirmation, the attempt and evidence it names, the run of a rollback.
    let digest: string | null;
    try {
      digest = m4aCommandDigest(operation, subject, command);
    } catch {
      // An input that is not a value of JSON is no command any authority was sealed for.
      digest = null;
    }
    if (digest === null || authority.commandDigest !== digest) {
      throw new M4aAuthorityError('authority_mismatch');
    }
  } else if (authority.commandDigest !== null) {
    // What is not a person's command (a cancel, the owner's read of a lost attempt, the gathering of evidence of no
    // effect) takes only an authority for no command (ADR 0057): the authority a POST sealed for its command, a
    // resolution's included, stands for that command alone and never asks a receiver or records a look.
    throw new M4aAuthorityError('authority_mismatch');
  }
}

/**
 * The authority of a person, checked inside the transaction: it was made for this write (`assertPurpose`), its session
 * is live (finished sign-in, not expired, not revoked, of an active user of the same credential epoch), the user is the
 * owner now, and, where `stepUp` says so, a step-up of the session is still fresh. The session is read under its lock
 * first and the store's clock after it, so a wait for a revocation or a role change never leaves an older time behind:
 * that reading is the time of the whole transaction (`now`). The actor of the records is the session's user, never a
 * name the caller gave. The caller holds every advisory lock of the transaction already and has not read the clock.
 */
async function authorize(
  u: M4aRunUnit,
  authority: M4aAuthority,
  operation: M4aAuthorityOperation,
  subject: string,
  stepUp: 'required' | 'recorded',
  command: M4aAuthorityCommand | null,
): Promise<{ readonly actor: M4aActorRef; readonly stepUp: boolean; readonly now: number }> {
  assertPurpose(authority, operation, subject, command);
  const row = await u.session(authority.sessionId);
  const now = clock(u);
  if (
    row?.sessionId !== authority.sessionId ||
    row.userId !== authority.userId ||
    !row.userActive ||
    row.stage !== 'active' ||
    !row.sameEpoch ||
    row.credentialEpoch !== authority.sessionEpoch ||
    row.expiresAt <= now ||
    row.absoluteExpiresAt <= now
  ) {
    throw new M4aAuthorityError('session_invalid');
  }
  if (row.role !== 'owner') {
    throw new M4aAuthorityError('not_owner');
  }
  const fresh = row.elevatedUntil !== null && row.elevatedUntil > now;
  if (stepUp === 'required' && !fresh) {
    throw new M4aAuthorityError('step_up_required');
  }
  return { actor: { id: row.actor.id, name: row.actor.name }, stepUp: fresh, now };
}

/**
 * The run, its request, and every lock a transaction about it may need, in the order of the records: the run, the slot
 * of its request, the resources of its plan. Nothing is decided before they are all held.
 */
async function lockAll(
  u: M4aRunUnit,
  runId: string,
): Promise<{
  readonly run: RunRecord;
  readonly request: M4aRequestRecord;
  readonly direction: M4aDirection;
}> {
  await u.lockRun(runId);
  const request = await requestOf(u, runId);
  await u.lockSlot(request.targetEpoch, request.slot);
  const run = await requireRun(u, runId);
  await u.lockResources(run);
  const direction = directionOfRun(run);
  if (request.direction !== direction || request.plan.planHash !== run.planHash) {
    throw new StateConflictError('The M4a request is not the one its run was planned for.');
  }
  return { run, request, direction };
}

/** The run is held live by somebody now: an executor of its direction with a lease that still runs. */
const heldLive = (run: RunRecord, direction: M4aDirection, now: number): boolean =>
  run.state === HELD_STATE[direction] &&
  run.workerId !== null &&
  run.leaseExpiresAt !== null &&
  run.leaseExpiresAt > now;

/**
 * The claim is the live hold of the run now, at the store's clock read after the locks: the fence, the worker, the state
 * of an executor of the run's direction and a lease that still runs (at the exact deadline it has run out). Otherwise
 * the caller is not the holder and writes nothing (`FenceLostError`).
 */
function assertHolder(run: RunRecord, claim: Claim, direction: M4aDirection, now: number): void {
  if (
    run.fence !== claim.fence ||
    run.workerId !== claim.workerId ||
    !heldLive(run, direction, now)
  ) {
    throw new FenceLostError(claim.runId, 'The run is not held now by this claim.');
  }
}

function assertClaim(claim: Claim): void {
  m4aAssertId(claim.runId, 'The run ID of the claim');
  if (typeof claim.workerId !== 'string' || claim.workerId.length === 0) {
    invalid('The claim names no worker.');
  }
  if (!Number.isSafeInteger(claim.fence) || claim.fence < 1) {
    invalid('The fence of the claim is not a fence of a claimed run.');
  }
}

/** The run lets go of its holder, its lease and its resource locks and moves on `event`, in this unit. */
async function release(
  u: M4aRunUnit,
  run: RunRecord,
  event: RunEvent,
  now: number,
  patch: M4aRunPatch = {},
): Promise<RunState> {
  const next = transition(run.state, event);
  await u.releaseLocks(run);
  await u.updateRun(run.id, {
    state: next,
    workerId: null,
    leaseExpiresAt: null,
    waiting: null,
    retryAfter: null,
    pauseRequestedAt: null,
    finishedAt: ENDED.has(next) ? now : null,
    ...patch,
  });
  return next;
}

/** Steps that were begun and never sent anything go back to `pending`, as the loop's `deferStep` does. */
async function putBackRunningSteps(
  u: M4aRunUnit,
  run: RunRecord,
  now: number,
  reason: string,
): Promise<void> {
  for (const step of await u.steps(run.id)) {
    if (step.state === 'running') {
      await u.updateStep(run.id, step.index, { state: transitionStep(step.state, 'defer') });
      await u.emit(run.id, now, 'step.defer', { index: step.index, reason });
    }
  }
}

const noSendOutcome = (attemptId: string): NewM4aOutcome => ({
  attemptId,
  outcome: 'failed',
  failure: 'cancelled_before_send',
  uncertainty: null,
  unverified: [],
  verifiedByObservationId: null,
  terminal: null,
  confirmation: null,
});

/**
 * Whether a cancel can end the run now (see `closeForCancel`): nothing was reserved, or the attempt has no outcome, was
 * never claimed, and is either abandoned already or reserved under a live hold whose send the cancel can close.
 */
function cancelClosable(
  run: RunRecord,
  attempt: M4aAttemptRecord | null,
  direction: M4aDirection,
  now: number,
): boolean {
  if (attempt === null) {
    return true;
  }
  if (attempt.outcome !== null || attempt.dispatch?.kind === 'claimed') {
    return false;
  }
  return attempt.dispatch !== null || heldLive(run, direction, now);
}

/**
 * Carries out a pending (or just accepted) cancel of a locked, not ended run, when nothing was or can be sent: with no
 * attempt the run is cancelled; with an attempt whose send was abandoned, or one that is reserved and not sent under a
 * live hold (the send is closed here, `abandoned`, exclusive with any claim of it), the attempt ends
 * `cancelled_before_send` (which releases its guard, as `recordOutcome` decides) and the run is cancelled. Anything else
 * (a send was possible, or nobody holds the run live, so no abandonment can be made under its owner) leaves it a
 * request: null. The caller holds every lock (`lockAll`), and the run has its cancel request (`cancelRequestedAt`).
 */
async function closeForCancel(
  u: M4aRunUnit,
  run: RunRecord,
  request: M4aRequestRecord,
  direction: M4aDirection,
): Promise<{ readonly run: RunRecord; readonly attempt: M4aAttemptRecord | null } | null> {
  if (run.cancelRequestedAt === null) {
    throw new StateConflictError('Only a cancel that was asked for is carried out.');
  }
  const now = clock(u);
  const attempt = await u.attempt(request.attemptId);
  if (!cancelClosable(run, attempt, direction, now)) {
    return null;
  }
  if (attempt === null) {
    await putBackRunningSteps(u, run, now, 'run_cancelled');
    await release(u, run, 'cancel', now, { cancelRequestedAt: run.cancelRequestedAt });
    await u.emit(run.id, now, 'run.cancel', { from: run.state, to: 'cancelled' });
    return { run: await requireRun(u, run.id), attempt: null };
  }
  if (attempt.outcome !== null || attempt.dispatch?.kind === 'claimed') {
    return null;
  }
  if (attempt.dispatch === null) {
    if (!heldLive(run, direction, now)) {
      return null;
    }
    const staged = await stageDispatch(
      u,
      {
        runId: run.id,
        attemptId: attempt.attemptId,
        envelopeHash: request.plan.binding.envelopeHash,
        fence: run.fence,
        at: iso(now),
      },
      // The cancel's own abandonment: no claim is made, so no send token exists.
      'abandoned',
      null,
    );
    if (staged !== 'staged') {
      return null;
    }
  }
  // The send is abandoned (here or before): nothing was or can be sent, so the cancel ends the attempt and the run.
  const closed = await recordOutcome(u, noSendOutcome(attempt.attemptId));
  await putBackRunningSteps(u, run, now, 'run_cancelled');
  await release(u, run, 'cancel', now, { cancelRequestedAt: run.cancelRequestedAt });
  return { run: await requireRun(u, run.id), attempt: closed.record };
}

// ---------------------------------------------------------------------------------------------------------------
// The request.

/**
 * The run the planner built, checked once more before anything is locked: the plan of the run is exactly the plan of its
 * steps (its run locks are the ones the steps declare, which the plan hash does not cover), the M4a plan is bound to it by
 * its hash and to these identifiers, and the risk is high.
 */
function checkPlanned(
  given: M4aPlannedRun,
  request: CreateM4aRunRequest | RequestM4aRollbackRequest,
  ids: M4aRunIds,
  target: M4aTargetSlot,
): M4aPlannedRun {
  const planned = m4aSnapshot(given);
  const direction = m4aDirectionOf(planned.runPlan.workflowKey);
  if (direction === null) {
    return invalid('The run is not planned from an M4a workflow.');
  }
  if (direction !== ('sourceAttemptId' in request ? 'rollback' : 'apply')) {
    invalid('The run is planned for another direction than the request.');
  }
  if (
    planned.plan.workflowKey !== planned.runPlan.workflowKey ||
    planned.plan.direction !== direction
  ) {
    invalid('The M4a plan is for another workflow than the plan of its run.');
  }
  if (canonicalJson(runLocksOf(planned.runPlan.steps)) !== canonicalJson(planned.runPlan.locks)) {
    invalid('The locks of the run are not the locks of its steps.');
  }
  // The approval binds the plan hash, so the run must be exactly the plan that hash names.
  if (planHash(planned.runPlan) !== planned.plan.planHash) {
    invalid('The M4a plan is not bound to the plan of its run (the plan hashes differ).');
  }
  const binding = planned.plan.binding;
  if (binding.runId !== ids.runId || binding.attemptId !== ids.attemptId) {
    invalid('The M4a plan is bound to other identifiers than the server chose.');
  }
  // The evidence is named by the snapshot the planner read: an ID of its own, never one of the run's.
  m4aAssertId(binding.evidenceId, 'The evidence ID of the plan');
  if ([ids.runId, ids.attemptId, ids.approvalId].includes(binding.evidenceId)) {
    invalid('The evidence of the plan has an ID of its own.');
  }
  if (binding.targetEpoch !== target.targetEpoch || binding.slot !== target.slot) {
    // The slot that was locked is the one the plan acts on, or the guard it was planned against says nothing.
    throw new StateConflictError(
      'The M4a plan acts on another slot than the one it was planned for.',
    );
  }
  if (planned.risk !== 'high') {
    invalid('An M4a run is high risk.');
  }
  return planned;
}

function checkIds(ids: M4aRunIds): void {
  m4aAssertId(ids.runId, 'The run ID');
  m4aAssertId(ids.attemptId, 'The attempt ID');
  m4aAssertId(ids.approvalId, 'The approval ID');
  if (new Set([ids.runId, ids.attemptId, ids.approvalId]).size !== 3) {
    invalid('The run, the attempt and the approval have IDs of their own.');
  }
}

/**
 * A person's request for a run (see the head of this file). Only the intent and the identifiers come in: the run is
 * planned here, by the server's planner, under the locks of the run ID, the key and the slot, after the session was
 * checked and the clock read, and against the guard of the slot as it stands under its lock. A refusal of the planner or
 * the policy writes nothing (in the disabled build nothing is ever created).
 */
export async function m4aRequestRun(
  u: M4aRunUnit,
  given: M4aRunRequestInput,
  planner: M4aRunPlanner,
): Promise<M4aRunWrite> {
  const input = m4aSnapshot(given);
  const clientRequest = m4aClientRequest(input.request);
  checkIds(input.ids);
  // Checked as a value: a caller outside the type system may pass anything.
  const sourceRunId: unknown = input.sourceRunId;
  if ('sourceAttemptId' in clientRequest) {
    m4aAssertId(sourceRunId, 'The run the rollback undoes');
  } else if (sourceRunId !== undefined) {
    invalid('A request for a new run names no run to undo.');
  }
  const key = clientRequest.idempotencyKey;
  const target = m4aSnapshot(await planner.slotOf(clientRequest));
  // Run, key, slot: the order of every M4a write, all of them before the session is read and the clock after it. Nobody
  // else knows this run ID yet; the key is what two requests share.
  await u.lockRunId(input.ids.runId);
  await u.lockKey(key);
  await u.lockSlot(target.targetEpoch, target.slot);
  const { actor, now } = await authorize(u, input.authority, 'request', key, 'recorded', {
    request: input.request,
    ...(typeof sourceRunId === 'string' ? { sourceRunId } : {}),
  });
  if ('sourceAttemptId' in clientRequest) {
    // The attempt a rollback undoes is the one of the run it was asked for, before a replay and before any write: a
    // request for one run never undoes the attempt of another. A request record never changes its run.
    const of = await u.requestByAttempt(clientRequest.sourceAttemptId);
    if (of === null || of.runId !== sourceRunId) {
      throw new M4aRefusedError('m4a_rollback_unavailable', { reason: 'source_not_succeeded' });
    }
  }
  const replay = await m4aRequestReplay(u, clientRequest);
  if (replay !== null) {
    // A repeat is the same person's: another one's request with the same key is another request, refused.
    if (replay.requestedBy?.id !== actor.id) {
      throw new M4aRefusedError('m4a_idempotency_mismatch');
    }
    const run = await requireRun(u, replay.runId);
    if (run.state === 'planned') {
      throw new StateConflictError('The run of the request was never shown for approval.');
    }
    return { run, request: replay, replayed: true };
  }
  if ((await u.runRecord(input.ids.runId)) !== null) {
    throw new StateConflictError('The run exists already.');
  }
  const head = await u.slotHead(target.targetEpoch, target.slot);
  const guard: M4aGuardState =
    head === null || head.released
      ? { state: 'free' }
      : { state: 'held', attemptId: head.attemptId };
  const planned = checkPlanned(
    await planner.plan({ request: clientRequest, ids: input.ids, now, guard }),
    clientRequest,
    input.ids,
    target,
  );
  const request = {
    request: clientRequest,
    plan: planned.plan,
    approvalId: input.ids.approvalId,
    requestedBy: actor,
  };
  const run: RunRecord = {
    id: input.ids.runId,
    workflowKey: planned.runPlan.workflowKey,
    params: planned.runPlan.params,
    plan: planned.runPlan,
    planHash: planned.plan.planHash,
    state: 'planned',
    risk: planned.risk,
    requestedBy: actor.id,
    createdAt: now,
    startedAt: null,
    finishedAt: null,
    cancelRequestedAt: null,
    pauseRequestedAt: null,
    workerId: null,
    leaseExpiresAt: null,
    fence: 0,
    waiting: null,
    retryAfter: null,
  };
  const steps = planned.runPlan.steps.map((step): StepRecord => ({
    runId: run.id,
    index: step.index,
    key: step.key,
    state: 'pending',
    attempt: 0,
    remoteId: remoteId(run.id, step.index),
    input: step.input,
    output: null,
    errorCode: null,
    errorMessage: null,
    startedAt: null,
    finishedAt: null,
    retryApproved: false,
  }));
  await u.insertRun(run, steps);
  await u.emit(run.id, now, 'run.created', {
    workflowKey: run.workflowKey,
    planHash: run.planHash,
    steps: steps.length,
  });
  // The request with its strict audit, then the run is shown for approval: a run never stays `planned` past this commit.
  const write = await recordRequest(u, request);
  const next = transition(run.state, 'request_approval');
  await u.updateRun(run.id, { state: next });
  await u.emit(run.id, now, 'run.request_approval', { from: run.state, to: next });
  return { run: await requireRun(u, run.id), request: write.record, replayed: false };
}

// ---------------------------------------------------------------------------------------------------------------
// The decision.

export async function m4aDecide(u: M4aRunUnit, given: M4aDecideInput): Promise<M4aDecideWrite> {
  const input = m4aSnapshot(given);
  m4aAssertId(input.runId, 'The run ID');
  m4aAssertId(input.request.idempotencyKey, 'The idempotency key');
  const approve = input.request.decision === 'approve';
  await u.lockRun(input.runId);
  await u.lockKey(input.request.idempotencyKey);
  const run = await requireRun(u, input.runId);
  const direction = directionOfRun(run);
  // The session again, after the locks and before any replay: a repeat needs the authority of the first, still live.
  const authority = await authorize(
    u,
    input.authority,
    approve ? 'approve' : 'reject',
    run.id,
    approve ? 'required' : 'recorded',
    { request: input.request },
  );
  const now = authority.now;
  const decisionInput = {
    runId: input.runId,
    request: input.request,
    actor: authority.actor,
    stepUp: authority.stepUp,
  };
  const replay = await m4aDecisionReplay(u, decisionInput);
  if (replay !== null) {
    // The decision committed with its move: a run still waiting for one was not decided by this transaction.
    if (replay.runId !== run.id || run.state === 'awaiting_approval' || run.state === 'planned') {
      throw new StateConflictError('The decision of the key did not move its run.');
    }
    if (replay.decidedBy.id !== authority.actor.id) {
      throw new M4aRefusedError('m4a_idempotency_mismatch');
    }
    return { run, decision: replay, replayed: true };
  }
  if (run.state !== 'awaiting_approval') {
    throw new M4aRefusedError('m4a_decision_conflict', { runId: run.id });
  }
  const request = await requestOf(u, run.id);
  if (request.direction !== direction || request.plan.planHash !== run.planHash) {
    throw new StateConflictError('The M4a request is not the one its run was planned for.');
  }
  if (approve && request.requestedBy === null) {
    // Whether an approval is one's own is decided against the person who asked: a request of nobody is approved by nobody.
    throw new StateConflictError('A request that names nobody who asked is not approved.');
  }
  const write = await recordDecision(u, decisionInput);
  const event: RunEvent =
    write.record.decision === 'rejected'
      ? 'reject'
      : direction === 'rollback'
        ? 'approve_rollback'
        : 'approve';
  const next = transition(run.state, event);
  await u.updateRun(run.id, {
    state: next,
    waiting: null,
    retryAfter: null,
    finishedAt: ENDED.has(next) ? now : null,
  });
  // The decision's own event (`run.approve`, `run.reject`) is the event of the move: one event, as the contract shows it.
  return { run: await requireRun(u, run.id), decision: write.record, replayed: false };
}

// ---------------------------------------------------------------------------------------------------------------
// The claim of the M4a executor.

/** The run may be taken at `at`: admitted, or held by an executor whose lease ran out, and not told to wait. */
const claimableAt = (run: RunRecord, direction: M4aDirection, at: number): boolean =>
  (run.state === ADMITTED_STATE[direction] ||
    (run.state === HELD_STATE[direction] &&
      (run.leaseExpiresAt === null || run.leaseExpiresAt <= at))) &&
  (run.retryAfter === null || run.retryAfter <= at);

export async function m4aClaimNext(
  u: M4aRunUnit,
  given: M4aClaimInput,
): Promise<M4aClaimResult | null> {
  const input = m4aSnapshot(given);
  if (typeof input.workerId !== 'string' || input.workerId.length === 0) {
    invalid('The claim names no worker.');
  }
  if (!Number.isSafeInteger(input.leaseMs) || input.leaseMs <= 0) {
    invalid('The lease is a positive whole number of milliseconds.');
  }
  // A selection, at a reading of the clock before any lock: each candidate is decided under its own run lock, which is
  // only tried, never waited for. A candidate that cannot be taken is dropped there, before the slot and resource locks:
  // those are taken for one run only, and a transaction that holds them never goes on to another candidate (whose locks
  // it would take in another order than `acquireLocks` does, and wait for it).
  const selectedAt = u.readClock();
  for (const runId of await u.claimCandidates(selectedAt, CLAIM_WINDOW)) {
    if (!(await u.tryLockRun(runId))) {
      continue;
    }
    const seen = await u.runRecord(runId);
    const direction = seen === null ? null : m4aDirectionOf(seen.workflowKey);
    if (seen === null || direction === null || !claimableAt(seen, direction, selectedAt)) {
      continue;
    }
    const request = await u.request(runId);
    const decision = await u.decision(runId);
    if (
      request?.direction !== direction ||
      request.plan.planHash !== seen.planHash ||
      decision?.decision !== 'approved'
    ) {
      // Never: only a granted approval admits a run. Fail closed, and leave it to a person.
      continue;
    }
    // This run, and no other: its slot, its resources, then the time of the transaction, after every lock.
    await u.lockSlot(request.targetEpoch, request.slot);
    await u.lockResources(seen);
    const now = clock(u);
    const run = await requireRun(u, runId);
    if (!claimableAt(run, direction, now)) {
      // The row cannot change under its lock, and a later time only lets more leases run out: never. Fail closed.
      return null;
    }
    const takeover = run.state === HELD_STATE[direction];
    const fence = run.fence + 1;
    const next = transition(run.state, 'claim');
    await u.updateRun(runId, {
      state: next,
      workerId: input.workerId,
      leaseExpiresAt: now + input.leaseMs,
      fence,
      waiting: null,
      retryAfter: null,
      startedAt: run.startedAt ?? now,
    });
    await u.emit(runId, now, 'run.claim', {
      from: run.state,
      to: next,
      workerId: input.workerId,
      fence,
      takeover,
    });
    const held = await requireRun(u, runId);
    if (held.cancelRequestedAt !== null) {
      // The cancel came while nobody held the run live: carried out now, if nothing was or can be sent.
      const closed = await closeForCancel(u, held, request, direction);
      if (closed !== null) {
        return { kind: 'cancelled', run: closed.run, attempt: closed.attempt };
      }
    }
    return {
      kind: 'claimed',
      claimed: {
        claim: { runId, workerId: input.workerId, fence },
        run: held,
        steps: await u.steps(runId),
      },
    };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// The reservation under a live claim.

export async function m4aReserveForExecution(
  u: M4aRunUnit,
  given: M4aReserveInput,
): Promise<M4aReservation> {
  const input = m4aSnapshot(given);
  assertClaim(input.claim);
  const { claim } = input;
  const { run, request, direction } = await lockAll(u, claim.runId);
  const now = clock(u);
  assertHolder(run, claim, direction, now);
  await u.verifyLocks(run, claim);
  // A reservation that committed is the original: read back, never minted again (a new holder after a takeover too).
  const original = await u.attempt(request.attemptId);
  if (original !== null) {
    return { kind: 'reserved', attempt: original, replayed: true };
  }
  if (run.cancelRequestedAt !== null) {
    // Nothing is reserved after a cancel that came first; the run ends without an attempt.
    const closed = await closeForCancel(u, run, request, direction);
    if (closed === null) {
      throw new StateConflictError('A cancel is pending and the run could not be closed.');
    }
    return { kind: 'cancelled', run: closed.run };
  }
  try {
    const write = await reserve(u, { runId: claim.runId, actor: input.actor });
    return { kind: 'reserved', attempt: write.record, replayed: write.replayed };
  } catch (error) {
    // The approval cannot be used any more and, under these locks, no attempt exists: the run fails for that reason, in
    // this transaction. No outcome of an attempt is invented for it. `reserve` wrote nothing before it refused.
    const stale = error instanceof M4aRefusedError && error.code === 'm4a_approval_stale';
    const revoked =
      error instanceof M4aRefusedError &&
      error.code === 'm4a_decision_conflict' &&
      (await u.revocation(request.approvalId))?.effect != null;
    if (!stale && !revoked) {
      throw error;
    }
    const staleReasons = stale ? [...(error.details.staleReasons ?? [])] : [];
    await putBackRunningSteps(u, run, now, 'approval_unusable');
    const next = await release(u, run, 'fail', now, {
      cancelRequestedAt: run.cancelRequestedAt,
    });
    await u.emit(run.id, now, 'run.fail', {
      from: run.state,
      to: next,
      data: { reason: revoked ? 'approval_revoked' : 'approval_stale', staleReasons },
    });
    return {
      kind: 'approval_unusable',
      run: await requireRun(u, run.id),
      staleReasons,
      revoked,
    };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// What a holder reads and observes (slice 4b).

export async function m4aReadExecution(
  u: M4aRunUnit,
  given: M4aExecutionReadInput,
): Promise<M4aExecutionRead> {
  const input = m4aSnapshot(given);
  assertClaim(input.claim);
  const { claim } = input;
  const { run, request, direction } = await lockAll(u, claim.runId);
  const now = clock(u);
  assertHolder(run, claim, direction, now);
  await u.verifyLocks(run, claim);
  const decision = await u.decision(run.id);
  const revocation = await u.revocation(request.approvalId);
  const attempt = await u.attempt(request.attemptId);
  const slotHead = await u.slotHead(request.targetEpoch, request.slot);
  // Under the lock of the slot, which every observation of it takes: no look appears between these two reads.
  const last = await u.lastSlotSeq(request.targetEpoch, request.slot);
  const slotObservation =
    last === 0 ? null : await u.observationAt(request.targetEpoch, request.slot, last);
  if (last !== 0 && slotObservation === null) {
    throw new StateConflictError('The latest look at the slot is missing.');
  }
  // The latest by its place is the current one only when no other look was made at or after it (a late record of an
  // older look, or two looks in the same millisecond, leave the slot without a current look).
  const slotObservationCurrent =
    slotObservation === null || !(await u.newerObservation(slotObservation, request.slot));
  const slotLatestObservedAt = await u.latestObservedAt(request.targetEpoch, request.slot);
  return {
    now,
    run,
    request,
    decision,
    revocation,
    attempt,
    slotHead,
    slotObservation,
    slotObservationCurrent,
    slotLatestObservedAt,
  };
}

/** The purpose of an observation that verifies each direction. */
const VERIFY_PURPOSE = { apply: 'verify_apply', rollback: 'verify_rollback' } as const;

export async function m4aRecordHeldObservation(
  u: M4aRunUnit,
  given: M4aHeldObservationInput,
): Promise<M4aWrite<M4aObservationRecord>> {
  const input = m4aSnapshot(given);
  assertClaim(input.claim);
  const { claim } = input;
  // Only what the trusted receiver adapter sealed, field for field: findings a caller made up are refused before a lock.
  const { observation, envelopeHash } = m4aUnsealObservation(input.observation);
  if (observation.runId !== claim.runId) {
    invalid('The observation is of another run than the hold.');
  }
  const { run, request, direction } = await lockAll(u, claim.runId);
  const now = clock(u);
  assertHolder(run, claim, direction, now);
  await u.verifyLocks(run, claim);
  if (
    observation.targetEpoch !== request.targetEpoch ||
    observation.targetAlias !== request.plan.targetAlias
  ) {
    invalid('The observation is of another target than the run.');
  }
  // Under a hold, only the verification of the attempt of the run, in its direction: the one look its executor makes.
  if (
    observation.attemptId !== request.attemptId ||
    observation.purpose !== VERIFY_PURPOSE[direction]
  ) {
    invalid('The observation is not the verification of the attempt of this run.');
  }
  // The look was made for the envelope of this run's binding as it is now under the lock, and for no other: a binding
  // that changed since the look was asked for is not the one it verifies. The hash is checked here and is not stored.
  if (envelopeHash !== request.plan.binding.envelopeHash) {
    invalid('The observation was made for another envelope than the run’s.');
  }
  return recordObservation(u, observation);
}

// ---------------------------------------------------------------------------------------------------------------
// The outcome under a live claim.

/**
 * The run event that each outcome moves the run with (the state is the one `m4a.attempt.resolved` names). A failure
 * before any send ends the run `cancelled` only for a cancel that a person asked for and the run keeps: the caller's
 * word that it was one is never enough.
 */
function eventFor(outcome: NewM4aOutcome, cancelRequested: boolean): RunEvent {
  switch (outcome.outcome) {
    case 'succeeded':
      return 'succeed';
    case 'rolled_back':
      return 'rollback_done';
    case 'rollback_partial':
      return 'rollback_partial';
    case 'lost':
      return 'await_input';
    case 'failed':
      if (outcome.failure !== 'cancelled_before_send') {
        return 'fail';
      }
      if (!cancelRequested) {
        throw new StateConflictError(
          'An attempt ends cancelled before its send only for a cancel that was asked for.',
        );
      }
      return 'cancel';
  }
}

/**
 * After a claim of the send, what the outcome may stand on (ADR 0057, slice 4a): the result the winner of the claim
 * recorded (`M4aSendResultRecord`, written only with the send token of the winning call's committed answer, under its
 * fence and live hold).
 *   - On the fence of the claim (the winner's hold), every outcome, `lost` included, needs the winner's send token and that
 *     record: a call of the same hold that lost the claim, or does not know whether it won, has no token and settles
 *     nothing, even after the winner recorded its result (the winner may still be about to settle on it).
 *   - On a later fence (a takeover) `lost` is always possible, and nothing else without that record: a new holder reads
 *     the winner's result, and can never write one.
 *   - An outcome other than `lost` is the receiver's answer that the winner recorded, word for word.
 */
/**
 * On the fence that claimed the send, only the winner of the claim settles, a replay of a settlement included: every call of
 * that hold has the same claim, and only the winner has the token of the claim that committed.
 */
function assertWinner(attempt: M4aAttemptRecord, claim: Claim, sendToken: string | null): void {
  const dispatch = attempt.dispatch;
  if (
    dispatch?.kind === 'claimed' &&
    claim.fence === dispatch.fence &&
    (sendToken === null ||
      dispatch.claimDigest === null ||
      dispatch.claimDigest !== m4aDispatchDigest(sendToken))
  ) {
    throw new StateConflictError(
      'The hold that claimed the send settles only as the winner of the claim, with its send token.',
    );
  }
}

function assertSendEvidence(
  attempt: M4aAttemptRecord,
  claim: Claim,
  outcome: NewM4aOutcome,
  sendToken: string | null,
): void {
  const dispatch = attempt.dispatch;
  if (dispatch?.kind !== 'claimed') {
    return;
  }
  const result = attempt.sendResult;
  assertWinner(attempt, claim, sendToken);
  if (claim.fence === dispatch.fence && result === null) {
    throw new StateConflictError(
      'The hold that claimed the send settles only after its winner recorded what the send did.',
    );
  }
  if (outcome.outcome === 'lost') {
    return;
  }
  const answer = outcome.terminal ?? outcome.confirmation;
  // No record, or a record that nothing readable came back: nothing stands on it but `lost`.
  const recorded = result?.answer ?? null;
  if (recorded === null || answer === null || canonicalJson(recorded) !== canonicalJson(answer)) {
    throw new StateConflictError(
      'An outcome after a send stands only on the answer its winner recorded; otherwise the attempt is lost.',
    );
  }
}

export async function m4aSettle(u: M4aRunUnit, given: M4aSettleInput): Promise<M4aSettleWrite> {
  const input = m4aSnapshot(given);
  assertClaim(input.claim);
  const { claim, outcome } = input;
  m4aAssertId(outcome.attemptId, 'The attempt ID');
  if (input.sendToken !== undefined && input.sendToken !== null) {
    m4aAssertId(input.sendToken, 'The send token');
  }
  let failedCode: M4aKeptErrorCode | null = null;
  if (input.failedStep !== undefined) {
    // Only a code a refusal is kept with, as the step of the run store takes (`m4aStepFailure`).
    const parsed = M4aKeptErrorCodeSchema.safeParse(input.failedStep.code);
    if (!parsed.success || !Number.isSafeInteger(input.failedStep.index)) {
      return invalid('A failed step is named by its index and a code of the contract.');
    }
    failedCode = parsed.data;
  }
  const { run, request, direction } = await lockAll(u, claim.runId);
  if (outcome.attemptId !== request.attemptId) {
    invalid('The outcome is not of the attempt of this run.');
  }
  const attempt = await u.attempt(request.attemptId);
  if (attempt === null) {
    throw new StateConflictError('Nothing was reserved for the run: it has no attempt to settle.');
  }
  if (attempt.outcome !== null) {
    // Recorded already (an unknown commit, read back): the same outcome is a replay that writes nothing, another one is
    // refused. The original stands: a possible success is never replaced by `lost`, by this holder or a later one. On the
    // fence that claimed the send only its winner hears the replay: a loser of the claim is not told it settled.
    assertWinner(attempt, claim, input.sendToken ?? null);
    const write = await recordOutcome(u, outcome);
    return { run, attempt: write.record, replayed: true };
  }
  const now = clock(u);
  if (!(M4A_OUTCOMES_FOR_DIRECTION[direction] as readonly M4aOutcome[]).includes(outcome.outcome)) {
    invalid(`A ${direction} attempt cannot end ${outcome.outcome}.`);
  }
  assertHolder(run, claim, direction, now);
  await u.verifyLocks(run, claim);
  assertSendEvidence(attempt, claim, outcome, input.sendToken ?? null);
  const event = eventFor(outcome, run.cancelRequestedAt !== null);
  const steps = await u.steps(run.id);
  if (ADMITTED_OUTCOMES.includes(outcome.outcome) && steps.some((s) => s.state !== 'succeeded')) {
    throw new StateConflictError(
      'An admitted outcome needs the checkpoint of every step of the run (the send and its verification).',
    );
  }
  let failedStep: StepRecord | null = null;
  if (input.failedStep !== undefined) {
    failedStep = steps[input.failedStep.index] ?? null;
    if (failedStep === null) {
      throw new NotFoundError('The run has no such step.');
    }
    // Checked before any write: a step that cannot fail now refuses the whole settlement.
    transitionStep(failedStep.state, 'fail');
  }
  if (outcome.outcome === 'rollback_partial') {
    await m4aAssertPartialBasis(
      u,
      request,
      attempt,
      input.basisObservationId,
      outcome.unverified,
      now,
    );
  } else if (input.basisObservationId !== undefined) {
    invalid('Only a partial rollback names the look its open postconditions were read from.');
  }
  const write = await recordOutcome(u, outcome);
  if (failedStep !== null && failedCode !== null) {
    await u.updateStep(run.id, failedStep.index, {
      state: transitionStep(failedStep.state, 'fail'),
      errorCode: failedCode,
      errorMessage: M4A_ERROR_MESSAGES[failedCode],
      finishedAt: now,
    });
    await u.emit(run.id, now, 'step.fail', { index: failedStep.index, code: failedCode });
  }
  // `m4a.attempt.resolved` is the event of the move; a lost attempt parks the run for a person with its guard held and
  // its cancel request, if any, kept (a pending cancel never turns `lost` into `cancelled`).
  await release(u, run, event, now, {
    cancelRequestedAt: run.cancelRequestedAt,
    waiting: outcome.outcome === 'lost' ? M4A_LOST_WAITING : null,
  });
  return { run: await requireRun(u, run.id), attempt: write.record, replayed: write.replayed };
}

// ---------------------------------------------------------------------------------------------------------------
// The cancel of a person.

export async function m4aCancel(u: M4aRunUnit, given: M4aCancelInput): Promise<M4aCancelResult> {
  const input = m4aSnapshot(given);
  m4aAssertId(input.runId, 'The run ID');
  const { run, request, direction } = await lockAll(u, input.runId);
  const { actor, now } = await authorize(u, input.authority, 'cancel', run.id, 'recorded', null);
  if (ENDED.has(run.state) || run.state === 'planned') {
    throw new StateConflictError('The run has ended: there is nothing to cancel.');
  }
  const attempt = await u.attempt(request.attemptId);
  if (run.state === 'awaiting_input') {
    // Only a lost attempt parks an M4a run for a person: a cancel never completes it, and never releases its guard.
    if (attempt !== null && attempt.release === null) {
      throw new M4aRefusedError('m4a_guard_held', {
        attemptId: attempt.attemptId,
        runId: run.id,
      });
    }
    throw new StateConflictError(
      'A run that waits after a lost attempt is not finished by a cancel; further work is a new run.',
    );
  }
  const fresh = run.cancelRequestedAt === null;
  const closable = cancelClosable(run, attempt, direction, now);
  if (!fresh && !closable) {
    // A repeat of a request that is still only a request: nothing new to keep, nothing to audit again.
    return { kind: 'requested', run };
  }
  // The audit of the cancel comes first and is part of the transaction: if it is not written, nothing of the cancel
  // commits. Its number is kept in the event of the request, so the timeline names the audit entry that stands for it.
  const auditSeq = await u.audit({
    kind: 'cancel',
    object: { type: 'm4a_run', id: run.id },
    runId: run.id,
    attemptId: attempt?.attemptId ?? null,
    approvalId: request.approvalId,
    actor,
    details: {
      state: run.state,
      attempt:
        attempt === null ? 'none' : attempt.dispatch === null ? 'reserved' : attempt.dispatch.kind,
      carried_out: closable,
    },
  });
  if (fresh) {
    await u.updateRun(run.id, { cancelRequestedAt: now });
    await u.emit(run.id, now, 'run.cancel_requested', { auditSeq });
  }
  const flagged = await requireRun(u, run.id);
  if (!closable) {
    return { kind: 'requested', run: flagged };
  }
  const closed = await closeForCancel(u, flagged, request, direction);
  if (closed === null) {
    // Never: the attempt and the hold were read under the same locks. Fail closed: nothing of this commits.
    throw new StateConflictError('The cancel could not be carried out as it was audited.');
  }
  return { kind: 'cancelled', run: closed.run, attempt: closed.attempt };
}

// ---------------------------------------------------------------------------------------------------------------
// The revocation of an approval (slice 4c.1).

/**
 * A person's request to revoke the approval of a run (see the head of this file). Under the lock of the run and then of
 * the key of the revocation, the session is checked (a live owner; a revocation needs no step-up), and only then is a
 * repeat looked for: a replay is the same request of the same person, its record as it was written. A new request must
 * name the approval the run's decision granted, which no revocation has asked for yet; it is written `pending`, with
 * its event and its strict audit (`requestRevocation`), and nothing else about the run, its attempt or its guard moves.
 * No hold is needed, and no receiver is asked here: until the receiver orders it, the approval still admits.
 */
export async function m4aRequestRevoke(
  u: M4aRunUnit,
  given: M4aRevokeInput,
): Promise<M4aWrite<M4aRevocationRecord>> {
  const input = m4aSnapshot(given);
  m4aAssertId(input.runId, 'The run ID');
  const request: unknown = input.request;
  if (
    typeof request !== 'object' ||
    request === null ||
    (request as { readonly decision?: unknown }).decision !== 'revoke'
  ) {
    return invalid('This is not a revocation.');
  }
  const key = (request as { readonly idempotencyKey?: unknown }).idempotencyKey;
  m4aAssertId(key, 'The idempotency key');
  // The run, then the key: the order of every M4a write, both before the session is read and the clock after it.
  await u.lockRun(input.runId);
  await u.lockKey(key);
  const run = await requireRun(u, input.runId);
  directionOfRun(run);
  const { actor } = await authorize(u, input.authority, 'revoke', run.id, 'recorded', {
    request: input.request,
  });
  const write = await requestRevocation(u, { runId: run.id, request: input.request, actor });
  if (write.replayed) {
    // The key of this request with this content was used before: a repeat only of the same person, for this run.
    if (write.record.runId !== run.id) {
      throw new StateConflictError('The revocation of the key is of another run.');
    }
    if (write.record.requestedBy.id !== actor.id) {
      throw new M4aRefusedError('m4a_idempotency_mismatch');
    }
  }
  return write;
}

/** Whether a value is a plain object, for reading a stored answer field by field. */
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The place in the receiver order at which the winner of the send recorded, before any settlement, that the receiver
 * admitted it, or null: only a terminal answer has an admission, and a stored answer with no readable place says
 * nothing. A settled admission is checked by `recordRevocationEffect` itself.
 */
function sentAdmissionSeq(attempt: M4aAttemptRecord | null): number | null {
  const answer = attempt?.sendResult?.answer;
  const admission = isRecord(answer) && answer['kind'] === 'terminal' ? answer['admission'] : null;
  const sent = isRecord(admission) ? admission['receiverSeq'] : null;
  return typeof sent === 'number' ? sent : null;
}

/**
 * The receiver's acknowledgement that a pending revocation took effect (see the head of this file). The seal is checked
 * before any lock: only an acknowledgement that the composition of the executor read from the live answer of its
 * receiver is taken, field for field. Under the lock of the run it names, the acknowledgement must answer exactly the
 * revocation the store holds: its run, its approval, its idempotency key, and the installation of the run's request.
 * The receiver's place and time are its own (its clock is not compared with the store's); the time of the record is the
 * store's. A place at or before an admission that the winner of the send recorded, or that a settlement kept, is refused:
 * the receiver cannot have admitted an operation after a revocation it had already ordered. An admitted operation is not
 * undone: the run, its attempt and its guard do not move. A repeat of the same acknowledgement is a replay; another
 * place is refused (`recordRevocationEffect`). The audit is the system's: no person's authority is involved.
 */
export async function m4aRecordRevocationAck(
  u: M4aRunUnit,
  given: M4aRevocationAckInput,
): Promise<M4aWrite<M4aRevocationRecord>> {
  const input = m4aSnapshot(given);
  const ack = m4aUnsealRevocationAck(input.ack);
  m4aAssertId(ack.runId, 'The run ID');
  m4aAssertId(ack.approvalId, 'The approval ID');
  m4aAssertId(ack.idempotencyKey, 'The idempotency key');
  const effectiveAt = m4aInstantMs(ack.effectiveAt, 'The receiver time');
  if (!Number.isSafeInteger(ack.receiverSeq) || ack.receiverSeq < 1) {
    invalid('The acknowledgement names no place in the receiver order.');
  }
  // Which run the revocation is of: read first, then decided on under the lock of that run.
  const found = await u.revocation(ack.approvalId);
  if (found === null) {
    throw new NotFoundError('No revocation of the approval was asked for.');
  }
  if (found.runId !== ack.runId) {
    invalid('The acknowledgement is not of the revocation of this run.');
  }
  await u.lockRun(found.runId);
  const revocation = await u.revocation(ack.approvalId);
  if (revocation?.runId !== ack.runId) {
    throw new StateConflictError('The revocation changed while its run was locked.');
  }
  const request = await requestOf(u, revocation.runId);
  if (
    request.approvalId !== ack.approvalId ||
    revocation.idempotencyKey !== ack.idempotencyKey ||
    request.targetEpoch !== ack.targetEpoch
  ) {
    invalid('The acknowledgement is not of this revocation request, or of its installation.');
  }
  if (revocation.effect === null) {
    // Read under the lock of the run, which the winner's record of its send takes too.
    const admitted = sentAdmissionSeq(await u.attempt(request.attemptId));
    if (admitted !== null && ack.receiverSeq <= admitted) {
      throw new StateConflictError(
        'The receiver order puts this revocation before an admission the store holds.',
      );
    }
  }
  return recordRevocationEffect(u, {
    approvalId: ack.approvalId,
    receiverSeq: ack.receiverSeq,
    effectiveAt,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The evidence of no effect of a lost attempt and its resolution (slice 4c.2).

const EVIDENCE_MAX_AGE_MS = M4A_EVIDENCE_MAX_AGE_SECONDS * 1000;

/** The refusal of a resolution, or of the evidence it would rest on: nothing is written. */
const resolutionRefused = (
  reason: 'attempt_not_lost' | 'already_resolved' | 'evidence_insufficient' | 'evidence_stale',
  attemptId: string,
): M4aRefusedError => new M4aRefusedError('m4a_resolution_refused', { reason, attemptId });

/** Whether the installation's identity (alias, epoch, host key, helper) is the one the plan was bound to. Pure. */
const boundInstallation = (installation: M4aHeldInstallation, plan: M4aPlan): boolean =>
  installation.targetAlias === plan.targetAlias &&
  installation.targetEpoch === plan.binding.targetEpoch &&
  installation.hostPin === plan.binding.hostPin &&
  installation.helperDigest === plan.binding.helperDigest;

/**
 * The installation as the store's source held it (`M4aRunUnit.installation`, read after the locks and before the session
 * and the clock), and the plan's own: otherwise nothing is written. A store that cannot hold it releases nothing on
 * evidence (see `M4aInstallationHold`). Checked after the person, so nobody else learns about it.
 */
function boundHeld(
  installation: M4aHeldInstallation | null,
  request: M4aRequestRecord,
): M4aHeldInstallation {
  if (installation === null) {
    throw new StateConflictError(
      'The installation cannot be held through this transaction: nothing is released on evidence.',
    );
  }
  if (!boundInstallation(installation, request.plan)) {
    throw resolutionRefused('evidence_insufficient', request.attemptId);
  }
  return installation;
}

/**
 * The lost attempt of the run, still `lost`, unresolved and the holder of the guard of its slot, with its run where a
 * lost attempt leaves it (`awaiting_input`) and its send claimed: what both the evidence and the resolution need.
 */
async function lostAttemptOf(
  u: M4aRunUnit,
  run: RunRecord,
  request: M4aRequestRecord,
  attemptId: string,
): Promise<M4aAttemptRecord & { readonly dispatch: { readonly kind: 'claimed' } }> {
  const attempt = await u.attempt(request.attemptId);
  if (attempt === null && attemptId === request.attemptId) {
    // The run's attempt was never reserved: nothing was sent, and nothing is lost.
    throw resolutionRefused('attempt_not_lost', attemptId);
  }
  if (attempt?.runId !== run.id || attempt.attemptId !== attemptId) {
    throw new NotFoundError(`The run ${run.id} has no attempt ${attemptId}.`);
  }
  if (attempt.outcome?.outcome !== 'lost') {
    throw resolutionRefused('attempt_not_lost', attempt.attemptId);
  }
  if (attempt.resolution !== null || attempt.release !== null) {
    throw resolutionRefused('already_resolved', attempt.attemptId);
  }
  const head = await u.slotHead(attempt.targetEpoch, attempt.slot);
  if (head?.attemptId !== attempt.attemptId || head.released) {
    throw new StateConflictError('The guard of the slot is not held by this attempt.');
  }
  if (run.state !== 'awaiting_input' || run.waiting !== M4A_LOST_WAITING) {
    throw new StateConflictError('The run does not wait for a person after its lost attempt.');
  }
  if (attempt.dispatch?.kind !== 'claimed') {
    // A lost attempt always followed the claim of its send; one that did not has nothing to prove.
    throw resolutionRefused('evidence_insufficient', attempt.attemptId);
  }
  return attempt as M4aAttemptRecord & { readonly dispatch: { readonly kind: 'claimed' } };
}

/** Whether a stored look is the sealed one, field for field (the store's places aside). */
const sameLook = (stored: M4aObservationRecord, look: Readonly<Record<string, unknown>>): boolean =>
  canonicalJson({ ...stored, eventSeq: 0, slotSeq: 0 }) ===
  canonicalJson({ ...look, eventSeq: 0, slotSeq: 0 });

/**
 * The evidence that the run's lost attempt had no effect (see `M4aOrchestrationStore.recordNoEffectEvidence`). The seal is
 * checked before any lock: only what the composition of the executor read from one answer of the receiver authority
 * behind its own port is taken. Under the locks of the run and its slot, the installation is held by its source, then
 * the session is checked (a live owner; the evidence releases nothing, so it needs no step-up) and the store's clock is
 * read once after it: a wait for the installation leaves no older time behind. A repeat of the same evidence is a replay
 * (its records as they were written), after both were checked again.
 *
 * Before the look is written only what makes it no look of this attempt's physical slot by this writer is refused,
 * writing nothing: the seal, the person, the run's attempt (still `lost`, its guard held, unresolved: evidence exists and
 * is used only for such an attempt, so nothing else is there to refute), a look of the reconcile kind for the plan's
 * target and epoch (its slot is the slot locked), and a time not after now (no record is older than what it records).
 * The look (`purpose: 'reconcile'`) is then written WHATEVER it shows and whatever it was made with, under the slot lock
 * and before anything is decided on it, so that a later look that no longer supports earlier evidence makes that
 * evidence stale. Every other mismatch only withholds the evidence: no installation held, one that is not the plan's (its
 * alias, epoch, host key or helper), another host key or envelope in the answer, access that is not current, a look not
 * after the claim of the send. The evidence (its seven items, which the store derives here) is written with it only
 * when none of those holds, the receiver's record of the refusal names exactly the run's own (its approval, the
 * operation of its direction, the create a remove undoes, a place in the order), the look shows the slot as no effect
 * leaves it (a create: empty; a remove: the marker of its source), no late writer and a consistent ledger, within the
 * evidence window at the clock read after the hold, and it is the newest look of the slot; otherwise the look commits
 * alone (`evidence` null, `unproven` why).
 */
export async function m4aRecordNoEffectEvidence(
  u: M4aRunUnit,
  given: M4aNoEffectEvidenceInput,
): Promise<M4aNoEffectEvidenceWrite> {
  const input = m4aSnapshot(given);
  const { evidenceId, observation, hostPin, envelopeHash, refusal } = m4aUnsealNoEffect(
    input.evidence,
  );
  m4aAssertId(evidenceId, 'The evidence ID');
  m4aAssertId(observation.runId, 'The run ID');
  m4aAssertId(observation.attemptId, 'The attempt ID');
  m4aAssertId(observation.observationId, 'The observation ID');
  const attemptId = observation.attemptId;
  // The run, then its slot: the order of every M4a write. No key: the evidence ID is the composition's own.
  await u.lockRun(observation.runId);
  const request = await requestOf(u, observation.runId);
  await u.lockSlot(request.targetEpoch, request.slot);
  const run = await requireRun(u, observation.runId);
  const direction = directionOfRun(run);
  // The installation is held before the session and the clock are read; the person is checked first all the same:
  // nothing about the run, its attempt or its installation is answered to anyone else.
  const held = await u.installation();
  const { now } = await authorize(u, input.authority, 'resolve', run.id, 'recorded', null);
  const existing = await u.evidence(evidenceId);
  if (existing !== null) {
    const seen = await u.observation(existing.observationId);
    if (
      existing.attemptId !== attemptId ||
      existing.runId !== run.id ||
      existing.observationId !== observation.observationId ||
      seen === null ||
      !sameLook(seen, observation)
    ) {
      throw new StateConflictError('The evidence ID is used for other evidence.');
    }
    return { observation: seen, evidence: existing, unproven: null, replayed: true };
  }
  const attempt = await lostAttemptOf(u, run, request, attemptId);
  const binding = request.plan.binding;
  // Not a reconcile look of this attempt's physical slot (the plan's target and epoch, the slot locked): nothing is
  // written. A look of another kind is not this writer's to record.
  if (
    observation.purpose !== 'reconcile' ||
    observation.targetAlias !== request.plan.targetAlias ||
    observation.targetEpoch !== attempt.targetEpoch
  ) {
    throw resolutionRefused('evidence_insufficient', attempt.attemptId);
  }
  // A look after now cannot be recorded (`recordObservation` refuses one too): the composition reads the store's trusted
  // clock before it asks, so only a clock that went back makes one.
  if (observation.observedAt > now) {
    throw resolutionRefused('evidence_stale', attempt.attemptId);
  }
  // The look first, whatever it shows and whatever it was made with: under the slot lock, newer than every earlier look
  // of the slot it follows. Every mismatch below only withholds the evidence.
  const look = await recordObservation(u, observation);
  const installation = held !== null && boundInstallation(held, request.plan) ? held : null;
  const withheld =
    installation === null || hostPin !== binding.hostPin || envelopeHash !== binding.envelopeHash
      ? ('evidence_insufficient' as const)
      : observation.accessRevision !== installation.accessRevision ||
          observation.destinationRevision !== installation.destinationRevision ||
          observation.observedAt <= attempt.dispatch.at
        ? ('evidence_stale' as const)
        : null;
  const refused =
    refusal !== null &&
    Number.isSafeInteger(refusal.refusalSeq) &&
    refusal.refusalSeq >= 1 &&
    refusal.approvalId === request.approvalId &&
    refusal.approvalId === attempt.approvalId &&
    refusal.operation === (direction === 'apply' ? 'create' : 'remove') &&
    refusal.sourceAttemptId === attempt.rollbackOfAttemptId;
  const problem = m4aEvidenceProblem(request, attempt, look.record, now);
  const unproven =
    withheld ??
    (!refused ||
    observation.noLateWriter !== 'proven' ||
    observation.ledger !== 'consistent' ||
    !showsNoEffectOf(attempt, observation) ||
    problem === 'insufficient'
      ? ('evidence_insufficient' as const)
      : problem !== null ||
          now - observation.observedAt > EVIDENCE_MAX_AGE_MS ||
          (await u.newerObservation(look.record, request.slot))
        ? ('evidence_stale' as const)
        : null);
  if (look.replayed) {
    // A look written before without this evidence (its IDs are made fresh for each look): it stays without one.
    return {
      observation: look.record,
      evidence: null,
      unproven: unproven ?? 'evidence_stale',
      replayed: true,
    };
  }
  if (unproven !== null) {
    return { observation: look.record, evidence: null, unproven, replayed: false };
  }
  const evidence = await recordEvidence(u, {
    evidenceId,
    attemptId: attempt.attemptId,
    observationId: look.record.observationId,
    // Derived here, by the store, from what it checked above: the receiver's final record of the attempt accounts for
    // the sender, a delivery still queued and the receiver (a burned attempt is admitted by no later delivery), and the
    // look made with it for the effect, the writer, the ownership of the slot and its revision.
    accounted: {
      sender: true,
      queuedDelivery: true,
      receiver: true,
      noEffect: true,
      noRemainingWriter: true,
      slotOwnership: true,
      slotRevision: true,
    },
  });
  return { observation: look.record, evidence: evidence.record, unproven: null, replayed: false };
}

/**
 * The run's lost attempt for an owner (see `M4aOrchestrationStore.readLost`): under the locks of the run and its slot the
 * session is checked (a live owner, as for the evidence) and the attempt must be what the evidence needs. Writes nothing.
 */
export async function m4aReadLost(u: M4aRunUnit, given: M4aLostReadInput): Promise<M4aLostRead> {
  const input = m4aSnapshot(given);
  m4aAssertId(input.runId, 'The run ID');
  // Before anything is read: an authority made for something else hears nothing about the run, not even that it is
  // missing.
  assertPurpose(input.authority, 'resolve', input.runId, null);
  await u.lockRun(input.runId);
  const request = await requestOf(u, input.runId);
  await u.lockSlot(request.targetEpoch, request.slot);
  const run = await requireRun(u, input.runId);
  directionOfRun(run);
  await authorize(u, input.authority, 'resolve', run.id, 'recorded', null);
  const attempt = await lostAttemptOf(u, run, request, request.attemptId);
  return { request, attempt };
}

/** What a look of no effect shows: a create left the slot empty, a remove left the marker of its create. */
const showsNoEffectOf = (
  attempt: M4aAttemptRecord,
  seen: Pick<M4aObservationRecord, 'slot' | 'ownerAttemptId'>,
): boolean =>
  attempt.direction === 'apply'
    ? seen.slot === 'absent' && seen.ownerAttemptId === null
    : seen.slot === 'present_owned' &&
      attempt.rollbackOfAttemptId !== null &&
      seen.ownerAttemptId === attempt.rollbackOfAttemptId;

/**
 * The resolution of a lost attempt as `proven_no_effect` (see `M4aOrchestrationStore.resolve`). Under the locks of the
 * run, the key and the slot, the installation is held by its source through the commit, and only then is the session
 * checked (an owner with a fresh step-up, for a replay too) and the store's clock read once after it; the installation
 * must still be the plan's. A repeat of the key is a replay of the same person's resolution of this run. A new one needs
 * the run's own lost attempt, unresolved and still the holder of the guard of its slot, and evidence the store holds for
 * it on a reconcile look made with the access current now; the rules of `resolveNoEffect` then check the evidence at
 * this moment (unused, made after the claim of the send, within the window, no newer look of the slot, the slot as no
 * effect leaves it) and write the resolution, the release of the guard, its event, its strict audit and the key in one
 * write. The attempt keeps its `lost` outcome and the run stays where it waits; the ID of the resolution is the store's.
 */
export async function m4aResolve(
  u: M4aRunUnit,
  given: M4aResolveInput,
): Promise<M4aWrite<M4aAttemptRecord>> {
  const input = m4aSnapshot(given);
  m4aAssertId(input.runId, 'The run ID');
  const asked: unknown = input.request;
  if (
    typeof asked !== 'object' ||
    asked === null ||
    (asked as { readonly decision?: unknown }).decision !== 'resolve_no_effect'
  ) {
    return invalid('This is not a resolution.');
  }
  const { idempotencyKey: key, attemptId, evidenceId } = input.request;
  m4aAssertId(key, 'The idempotency key');
  m4aAssertId(attemptId, 'The attempt ID');
  m4aAssertId(evidenceId, 'The evidence ID');
  // The run, the key, the slot: the order of every M4a write, before the installation, the session and the clock.
  await u.lockRun(input.runId);
  await u.lockKey(key);
  const request = await requestOf(u, input.runId);
  await u.lockSlot(request.targetEpoch, request.slot);
  const run = await requireRun(u, input.runId);
  directionOfRun(run);
  // The installation is held before the session (its step-up) and the clock are read, for a replay too.
  const held = await u.installation();
  const { actor, stepUp, now } = await authorize(
    u,
    input.authority,
    'resolve',
    run.id,
    'required',
    {
      request: input.request,
    },
  );
  const installation = boundHeld(held, request);
  if ((await u.keyOwner(key)) === null) {
    const attempt = await lostAttemptOf(u, run, request, attemptId);
    const evidence = await u.evidence(evidenceId);
    const seen = evidence === null ? null : await u.observation(evidence.observationId);
    if (evidence?.attemptId !== attempt.attemptId || seen?.purpose !== 'reconcile') {
      throw resolutionRefused('evidence_insufficient', attempt.attemptId);
    }
    if (
      seen.accessRevision !== installation.accessRevision ||
      seen.destinationRevision !== installation.destinationRevision
    ) {
      throw resolutionRefused('evidence_stale', attempt.attemptId);
    }
  }
  const write = await resolveNoEffect(u, {
    runId: run.id,
    resolutionId: uuidv7(now),
    request: { decision: 'resolve_no_effect', idempotencyKey: key, attemptId, evidenceId },
    actor,
    stepUp,
  });
  if (write.replayed) {
    // The key of this resolution with this content was used before: a repeat only of the same person, for this run.
    if (write.record.runId !== run.id) {
      throw new StateConflictError('The resolution of the key is of another run.');
    }
    if (write.record.resolution?.resolvedBy.id !== actor.id) {
      throw new M4aRefusedError('m4a_idempotency_mismatch');
    }
  }
  return write;
}
