// The rules of the M4a store (ADR 0057), written once over a unit of work that each store gives: the store in memory over
// staged maps, the one over PostgreSQL over a transaction. So the two cannot keep different rules; the suite in
// `testing/m4a-store-contract.ts` holds both to them, and the database holds the most important ones again by itself
// (see the migration `20261227000000_m4a_records`).
//
// Every operation takes its locks first (the run, then the idempotency key, then the slot), reads what it decides on
// after them, and writes the records, the run event and the strict audit together. The order of the locks is the same in
// every operation, and the lock of the run is the one the run store takes first too, so a caller that already holds it
// (a transaction that also moves the run) keeps the order, and two operations cannot wait for each other.
//
// Every identifier is a lower-case canonical UUID, refused otherwise before it is digested, locked or looked up: the
// database compares UUIDs without case, the locks and the digests do not.
//
// Time is the store's trusted clock (`M4aUnit.now`), read once per operation after every lock it takes: a write may wait
// for a lock past a lease, an approval's deadline or the freshness of an observation, so nothing the caller read before
// it decides on time, and every time a record keeps is that reading. Every operation copies its input before its first
// await: what it checks is what it writes, whatever the caller does to its object meanwhile.

import {
  CreateM4aRunRequestSchema,
  M4A_ACTION_FOR_DIRECTION,
  M4A_APPROVAL_MAX_AGE_SECONDS,
  M4A_EVIDENCE_MAX_AGE_SECONDS,
  M4A_OUTCOMES_FOR_DIRECTION,
  M4A_UNVERIFIED,
  M4aDecisionRequestSchema,
  M4aObservationViewSchema,
  M4aDispatchAnswerSchema,
  M4aPlanSchema,
  M4aReceiverRefusalSchema,
  RequestM4aRollbackRequestSchema,
  type CreateM4aRunRequest,
  type M4aDecisionRequest,
  type M4aOutcome,
  type M4aPlan,
  type M4aRunState,
  type RequestM4aRollbackRequest,
  type M4aStaleReason,
  type M4aUnverified,
} from '@swellwright/contracts';

import { canonicalJson, sha256Hex, type JsonValue } from '../plan.js';
import {
  InvalidDataError,
  NotFoundError,
  StateConflictError,
  type TimelineType,
} from '../store.js';
import {
  M4A_AUDIT_OBJECT_TYPES,
  M4A_SENDER_REFUSAL_CAUSES,
  M4A_TERMINAL_EFFECT_FOR_DIRECTION,
  M4aRefusedError,
  type M4aActorRef,
  type M4aAttemptRecord,
  type M4aAuditFact,
  type M4aDecisionRecord,
  type M4aDispatchClaimRequest,
  type M4aDispatchRecord,
  type M4aEvidenceAccounted,
  type M4aEvidenceRecord,
  type M4aObservationRecord,
  type M4aRecordedRefusal,
  type M4aRecordedTerminal,
  type M4aOutcomeRecord,
  type M4aReceiverRefusal,
  type M4aReleaseRecord,
  type M4aRequestRecord,
  type M4aResolutionRecord,
  type M4aRevocationEffectRecord,
  type M4aRevocationRecord,
  type M4aSendResultRecord,
  type M4aSlotHead,
  type M4aWrite,
  type NewM4aDecision,
  type NewM4aEvidence,
  type NewM4aObservation,
  type NewM4aOutcome,
  type NewM4aRequest,
  type NewM4aReservation,
  type NewM4aResolution,
  type NewM4aRevocation,
  type NewM4aRevocationEffect,
  type NewM4aSendResult,
} from './records.js';

/** Which record holds an idempotency key: one registry for every request a client can repeat, one owner per key. */
export interface M4aKeyOwner {
  readonly kind: 'request' | 'decision' | 'revocation' | 'resolution';
  readonly digest: string;
  readonly runId: string;
}

/** The row of the run store that the records belong to, as it is now (ADR 0048). */
export interface M4aRunRow {
  readonly workflowKey: string;
  readonly planHash: string;
  readonly state: string;
  /** The worker that holds the run, and until when; both null when nobody holds it. */
  readonly workerId: string | null;
  readonly leaseExpiresAt: number | null;
  readonly fence: number;
  /** A person asked to cancel the run and it was not carried out yet (a request once a send was possible). */
  readonly cancelRequestedAt: number | null;
}

/** What a store gives the rules: reads after the locks, and writes that stand or fall together. */
export interface M4aUnit {
  /**
   * The store's trusted clock, in milliseconds. The rules read it after every lock of the operation is held, and decide
   * on time and stamp their records with that reading only.
   */
  now(): number;
  /** Serialise everything that uses one idempotency key (across runs and kinds of request). */
  lockKey(key: string): Promise<void>;
  /** The lock of the run, the same one the run store takes; fails with `NotFoundError` when there is no such run. */
  lockRun(runId: string): Promise<void>;
  lockSlot(targetEpoch: number, slot: string): Promise<void>;
  /**
   * The run as it is now, read after `lockRun`: the run store changes its holder, state, lease and fence only under that
   * same lock, so none of them can change before this write ends. Null when there is no such run.
   */
  run(runId: string): Promise<M4aRunRow | null>;

  keyOwner(key: string): Promise<M4aKeyOwner | null>;
  request(runId: string): Promise<M4aRequestRecord | null>;
  requestByAttempt(attemptId: string): Promise<M4aRequestRecord | null>;
  requestByApproval(approvalId: string): Promise<M4aRequestRecord | null>;
  /** Every rollback request that undoes this attempt, oldest first (in the order of their audit events). */
  rollbacksOf(sourceAttemptId: string): Promise<readonly M4aRequestRecord[]>;
  decision(runId: string): Promise<M4aDecisionRecord | null>;
  revocation(approvalId: string): Promise<M4aRevocationRecord | null>;
  attempt(attemptId: string): Promise<M4aAttemptRecord | null>;
  slotHead(targetEpoch: number, slot: string): Promise<M4aSlotHead | null>;
  observation(observationId: string): Promise<M4aObservationRecord | null>;
  /** The observations of an attempt, in the order of their run events. */
  observationsOf(attemptId: string): Promise<readonly M4aObservationRecord[]>;
  /**
   * The highest `slotSeq` of the physical slot `(targetEpoch, slot)`, 0 when it was never observed. Read under
   * `lockSlot`, so the next observation of the slot takes the next number.
   */
  lastSlotSeq(targetEpoch: number, slot: string): Promise<number>;
  /** The observation at place `slotSeq` among the looks at the physical slot `(targetEpoch, slot)`; null when none. */
  observationAt(
    targetEpoch: number,
    slot: string,
    slotSeq: number,
  ): Promise<M4aObservationRecord | null>;
  /**
   * Whether this observation may not be the latest look at the physical slot `(observation.targetEpoch, slot)`: another
   * observation of it, in any run, of any attempt or none, that was recorded after it (a higher `slotSeq`) or that was
   * made no earlier than it (`observedAt` at or after its own, whatever order the records arrived in). Either one
   * refutes it: receipt order alone never turns a look that arrived late into the latest one, and a look of the same
   * millisecond cannot be ordered at all.
   */
  newerObservation(observation: M4aObservationRecord, slot: string): Promise<boolean>;
  /**
   * The latest time any look at the physical slot `(targetEpoch, slot)` was made (the greatest `observedAt`, whatever
   * order the records arrived in), in any run; null when it was never observed. Read under `lockSlot`.
   */
  latestObservedAt(targetEpoch: number, slot: string): Promise<number | null>;
  evidence(evidenceId: string): Promise<M4aEvidenceRecord | null>;
  /** Whether a resolution already rests on this evidence. */
  evidenceUsed(evidenceId: string): Promise<boolean>;
  /** Whether a resolution with this ID exists. */
  resolutionTaken(resolutionId: string): Promise<boolean>;

  /**
   * Appends the next event of the run, in the one timeline the run store writes too, and answers with its number. The
   * records write their M4a events; the M4a transactions of slice 4 also write the run's own (`run.created`, ...).
   */
  emit(runId: string, at: number, type: TimelineType, data: JsonValue): Promise<number>;
  /** Writes the strict audit of a record and answers with the number of its event in the chain. */
  audit(fact: M4aAuditFact): Promise<number>;

  /** Registers the key for its one owner, before the record that uses it. */
  insertKey(key: string, owner: M4aKeyOwner): Promise<void>;
  insertRequest(record: M4aRequestRecord): Promise<void>;
  insertDecision(record: M4aDecisionRecord): Promise<void>;
  insertRevocation(record: M4aRevocationRecord): Promise<void>;
  insertRevocationEffect(
    revocation: M4aRevocationRecord,
    effect: M4aRevocationEffectRecord,
  ): Promise<void>;
  insertAttempt(record: M4aAttemptRecord, decision: M4aDecisionRecord): Promise<void>;
  /** The claim or the abandonment of the send: one row per attempt, so one excludes the other. */
  insertDispatch(
    attempt: M4aAttemptRecord,
    request: M4aRequestRecord,
    dispatch: M4aDispatchRecord,
  ): Promise<void>;
  /** The winner's record of its send: one row per attempt, bound to the claim's row, its fence and its digest. */
  insertSendResult(attempt: M4aAttemptRecord, result: M4aSendResultRecord): Promise<void>;
  /** The observation of the physical slot `(record.targetEpoch, slot)`, at its place `record.slotSeq` among its looks. */
  insertObservation(record: M4aObservationRecord, slot: string): Promise<void>;
  insertEvidence(record: M4aEvidenceRecord): Promise<void>;
  /** The outcome and, when it releases the guard, the release: one write. */
  insertOutcome(
    attempt: M4aAttemptRecord,
    outcome: M4aOutcomeRecord,
    release: M4aReleaseRecord | null,
  ): Promise<void>;
  /** The resolution and the release of the guard: one write. */
  insertResolution(
    attempt: M4aAttemptRecord,
    resolution: M4aResolutionRecord,
    release: M4aReleaseRecord,
  ): Promise<void>;
}

const APPROVAL_MAX_AGE_MS = M4A_APPROVAL_MAX_AGE_SECONDS * 1000;
const EVIDENCE_MAX_AGE_MS = M4A_EVIDENCE_MAX_AGE_SECONDS * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
/** The state in which an executor of each direction holds its run (ADR 0048, `LEASED_RUN_STATES`). */
const EXECUTING_STATE = { apply: 'running', rollback: 'rolling_back' } as const;
/** The final states of a run (ADR 0048): a run in one of them never moves again, so it never reserves either. */
const FINAL_RUN_STATES: ReadonlySet<string> = new Set([
  'succeeded',
  'failed',
  'cancelled',
  'rolled_back',
  'rollback_partial',
]);

const invalid = (message: string): never => {
  throw new InvalidDataError(message);
};

/**
 * A deep copy of what the caller gave, taken before the first await of an operation (and by a store when it is called,
 * before it queues the write): the object the caller holds can change while the write waits; the copy cannot.
 */
export function m4aSnapshot<T>(value: T): T {
  return structuredClone(value);
}

function assertTime(value: number, what: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    invalid(`${what} is not a time in milliseconds.`);
  }
}

/** The store's clock, read after the locks: a time it can decide on and keep. */
function clock(u: M4aUnit): number {
  const now = u.now();
  assertTime(now, 'The clock of the store');
  return now;
}

/** A lower-case canonical UUID, the only form the store accepts (no upper case, no braces). */
function assertId(value: unknown, what: string): asserts value is string {
  if (typeof value !== 'string' || !UUID.test(value)) {
    invalid(`${what} is not a lower-case canonical UUID.`);
  }
}

/** For the reads of a store: the same canonical form as for its writes, refused otherwise (`InvalidDataError`). */
export function m4aAssertId(value: unknown, what: string): asserts value is string {
  assertId(value, what);
}

function assertOptionalId(value: string | null, what: string): void {
  if (value !== null) {
    assertId(value, what);
  }
}

function assertActor(actor: M4aActorRef | null, what: string): void {
  if (actor !== null) {
    assertId(actor.id, what);
  }
}

function assertSeq(value: number, what: string): void {
  if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
    invalid(`${what} is not a place in the receiver order.`);
  }
}

function parse<T>(
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  value: unknown,
  what: string,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    return invalid(`${what} does not match the contract.`);
  }
  return parsed.data;
}

/** `v1:` and the SHA-256 of the canonical form of what the client asked, with the run it asked it of. */
export function m4aRequestDigest(content: Readonly<Record<string, unknown>>): string {
  return `v1:${sha256Hex(canonicalJson(content))}`;
}

const iso = (ms: number): string => new Date(ms).toISOString();

const sameActor = (a: { readonly id: string } | null, b: { readonly id: string } | null): boolean =>
  a !== null && b !== null && a.id === b.id;

/** The fact of a strict audit, with the object its event must name (the database checks it). */
function fact(
  kind: M4aAuditFact['kind'],
  objectId: string,
  rest: Omit<M4aAuditFact, 'kind' | 'object'>,
): M4aAuditFact {
  return { kind, object: { type: M4A_AUDIT_OBJECT_TYPES[kind], id: objectId }, ...rest };
}

/**
 * The key is free, or it was used for exactly this: answers with the owner to replay, or null. A key used with other
 * content, or for another kind of request, is refused.
 */
async function claimKey(
  u: M4aUnit,
  key: string,
  kind: M4aKeyOwner['kind'],
  digest: string,
): Promise<M4aKeyOwner | null> {
  assertId(key, 'The idempotency key');
  await u.lockKey(key);
  const owner = await u.keyOwner(key);
  if (owner === null) {
    return null;
  }
  if (owner.kind !== kind || owner.digest !== digest) {
    throw new M4aRefusedError('m4a_idempotency_mismatch');
  }
  return owner;
}

async function requireRequest(u: M4aUnit, runId: string): Promise<M4aRequestRecord> {
  const request = await u.request(runId);
  if (request === null) {
    throw new NotFoundError(`There is no M4a request for the run ${runId}.`);
  }
  return request;
}

async function requireAttempt(u: M4aUnit, attemptId: string): Promise<M4aAttemptRecord> {
  const attempt = await u.attempt(attemptId);
  if (attempt === null) {
    throw new NotFoundError(`There is no M4a attempt ${attemptId}.`);
  }
  return attempt;
}

// ---------------------------------------------------------------------------------------------------------------
// The request.

/**
 * Where an earlier rollback of the same create stands: it `performed` the removal (or may have: a partial one), it is
 * `open` (it can still be decided, reserved, sent or resolved, or it is lost), or it `ended` without any effect.
 */
async function rollbackStanding(
  u: M4aUnit,
  rollback: M4aRequestRecord,
  now: number,
): Promise<'performed' | 'open' | 'ended'> {
  const attempt = await u.attempt(rollback.attemptId);
  if (attempt !== null) {
    const outcome = attempt.outcome;
    if (outcome === null) {
      return 'open';
    }
    if (outcome.outcome === 'rolled_back' || outcome.outcome === 'rollback_partial') {
      return 'performed';
    }
    if (outcome.outcome === 'lost') {
      return attempt.resolution === null ? 'open' : 'ended';
    }
    return 'ended';
  }
  // No attempt, and the run is final (cancelled or failed before anything was reserved): it never reserves (see
  // `reserve`), so it can never remove the marker. A final state is never left, so reading it without the run's lock
  // is safe; a state that is not final yet keeps the rollback open.
  const row = await u.run(rollback.runId);
  if (row !== null && FINAL_RUN_STATES.has(row.state)) {
    return 'ended';
  }
  const decision = await u.decision(rollback.runId);
  if (decision === null) {
    return 'open';
  }
  if (decision.decision === 'rejected') {
    return 'ended';
  }
  if ((await u.revocation(decision.approvalId))?.effect != null) {
    return 'ended';
  }
  // An approval that lapsed unreserved can no longer be used: a newer request supersedes it (see `reserve`).
  return now < (decision.validUntil ?? 0) ? 'open' : 'ended';
}

/** What a request is, checked before anything is locked: the plan, the client request, the key and its digest. */
interface CheckedRequest {
  readonly plan: M4aPlan;
  readonly idempotencyKey: string;
  readonly source: string | null;
  readonly digest: string;
}

function checkRequest(input: NewM4aRequest): CheckedRequest {
  assertId(input.approvalId, 'The approval ID');
  assertActor(input.requestedBy, 'The ID of the person who asked');
  const plan = parse<M4aPlan>(M4aPlanSchema, input.plan, 'The plan');
  assertId(plan.binding.runId, 'The run ID of the plan');
  assertId(plan.binding.attemptId, 'The attempt ID of the plan');
  assertOptionalId(plan.binding.rollbackOfAttemptId, 'The attempt the plan undoes');
  assertId(plan.binding.evidenceId, 'The evidence ID of the plan');
  const rollback = plan.direction === 'rollback';
  const request: { readonly idempotencyKey: string; readonly sourceAttemptId?: string } = rollback
    ? parse<RequestM4aRollbackRequest>(
        RequestM4aRollbackRequestSchema,
        input.request,
        'The rollback request',
      )
    : parse<CreateM4aRunRequest>(CreateM4aRunRequestSchema, input.request, 'The run request');
  assertId(request.idempotencyKey, 'The idempotency key');
  const source = request.sourceAttemptId ?? null;
  assertOptionalId(source, 'The attempt to undo');
  if (source !== plan.binding.rollbackOfAttemptId) {
    invalid('The plan does not undo the attempt the request names.');
  }
  if (input.approvalId === plan.binding.attemptId) {
    invalid('The approval and the attempt have IDs of their own.');
  }
  const digest = m4aRequestDigest(
    rollback
      ? { op: 'rollback', idempotencyKey: request.idempotencyKey, sourceAttemptId: source }
      : { op: 'create', idempotencyKey: request.idempotencyKey },
  );
  return { plan, idempotencyKey: request.idempotencyKey, source, digest };
}

/**
 * The idempotency key of a request and the request that already holds it, under the lock of the key: null when the key
 * is free, the owner's request when it was used for exactly this, `m4a_idempotency_mismatch` otherwise. For the M4a
 * transaction that creates the run of a request (slice 4): a repeat finds the run of the first and creates none.
 */
export async function m4aRequestReplay(
  u: M4aUnit,
  given: CreateM4aRunRequest | RequestM4aRollbackRequest,
): Promise<M4aRequestRecord | null> {
  const request = m4aClientRequest(m4aSnapshot(given));
  const digest = m4aRequestDigest(
    'sourceAttemptId' in request
      ? {
          op: 'rollback',
          idempotencyKey: request.idempotencyKey,
          sourceAttemptId: request.sourceAttemptId,
        }
      : { op: 'create', idempotencyKey: request.idempotencyKey },
  );
  const owner = await claimKey(u, request.idempotencyKey, 'request', digest);
  return owner === null ? null : requireRequest(u, owner.runId);
}

/**
 * A client's request for a run as the contract has it: a create names its key and nothing else, a rollback its key and
 * the attempt it undoes. Anything else is refused before a lock is taken.
 */
export function m4aClientRequest(given: unknown): CreateM4aRunRequest | RequestM4aRollbackRequest {
  const rollback =
    typeof given === 'object' && given !== null && Object.hasOwn(given, 'sourceAttemptId');
  const request = rollback
    ? parse<RequestM4aRollbackRequest>(
        RequestM4aRollbackRequestSchema,
        given,
        'The rollback request',
      )
    : parse<CreateM4aRunRequest>(CreateM4aRunRequestSchema, given, 'The run request');
  assertId(request.idempotencyKey, 'The idempotency key');
  if ('sourceAttemptId' in request) {
    assertId(request.sourceAttemptId, 'The attempt to undo');
  }
  return request;
}

/**
 * The key of a decision, an approval or a rejection, under its lock: null when it is free, the run it decided when it
 * was used for exactly this decision, `m4a_idempotency_mismatch` otherwise. The caller holds the lock of the run.
 */
export async function m4aDecisionReplay(
  u: M4aUnit,
  given: NewM4aDecision,
): Promise<M4aDecisionRecord | null> {
  const input = m4aSnapshot(given);
  assertId(input.runId, 'The run ID');
  const request = parse<M4aDecisionRequest>(
    M4aDecisionRequestSchema,
    input.request,
    'The decision',
  );
  assertId(request.idempotencyKey, 'The idempotency key');
  const digest = m4aRequestDigest({ op: 'decide', runId: input.runId, ...request });
  const owner = await claimKey(u, request.idempotencyKey, 'decision', digest);
  if (owner === null) {
    return null;
  }
  const decision = await u.decision(owner.runId);
  if (decision === null) {
    throw new StateConflictError('The decision of the key is missing.');
  }
  return decision;
}

export async function recordRequest(
  u: M4aUnit,
  given: NewM4aRequest,
): Promise<M4aWrite<M4aRequestRecord>> {
  const input = m4aSnapshot(given);
  const { plan, idempotencyKey, source, digest } = checkRequest(input);
  const request = { idempotencyKey };
  const runId = plan.binding.runId;
  await u.lockRun(runId);
  const owner = await claimKey(u, request.idempotencyKey, 'request', digest);
  if (owner !== null) {
    return { record: await requireRequest(u, owner.runId), replayed: true };
  }
  const run = await u.run(runId);
  if (run === null) {
    throw new NotFoundError(`There is no run ${runId}.`);
  }
  // The run row was planned for exactly this: the versioned workflow key and the plan hash (ADR 0057).
  if (run.workflowKey !== plan.workflowKey || run.planHash !== plan.planHash) {
    invalid('The run was planned for another workflow or another plan than this request.');
  }
  if ((await u.request(runId)) !== null) {
    throw new StateConflictError(`The run ${runId} has its M4a request already.`);
  }
  if ((await u.requestByAttempt(plan.binding.attemptId)) !== null) {
    throw new StateConflictError('The attempt ID is used by another run.');
  }
  if ((await u.requestByApproval(input.approvalId)) !== null) {
    throw new StateConflictError('The approval ID is used by another run.');
  }
  let rollbackOfRunId: string | null = null;
  if (source !== null) {
    // Two rollbacks of one create are requested by different runs with different keys: the slot is what they share, so
    // the second waits here and then sees the first (run, then key, then slot, as everywhere).
    await u.lockSlot(plan.binding.targetEpoch, plan.binding.slot);
  }
  const now = clock(u);
  if (source !== null) {
    const of = await u.requestByAttempt(source);
    const attempt = of === null ? null : await u.attempt(source);
    if (of?.direction !== 'apply' || attempt === null) {
      throw new M4aRefusedError('m4a_rollback_unavailable', { reason: 'source_not_succeeded' });
    }
    if (
      attempt.outcome === null ||
      (attempt.outcome.outcome === 'lost' && attempt.resolution === null)
    ) {
      throw new M4aRefusedError('m4a_rollback_unavailable', {
        reason: 'source_unresolved',
        attemptId: source,
      });
    }
    if (attempt.outcome.outcome !== 'succeeded') {
      throw new M4aRefusedError('m4a_rollback_unavailable', { reason: 'source_not_succeeded' });
    }
    // Earlier rollbacks stay in the history. A new one is refused only while one of them performed the removal, or can
    // still perform it; one that was rejected, revoked, lapsed unreserved or ended without effect leaves the marker,
    // and ADR 0057 continues with a new run.
    for (const earlier of await u.rollbacksOf(source)) {
      const standing = await rollbackStanding(u, earlier, now);
      if (standing === 'performed') {
        throw new M4aRefusedError('m4a_rollback_unavailable', { reason: 'already_rolled_back' });
      }
      if (standing === 'open') {
        throw new M4aRefusedError('m4a_rollback_unavailable', {
          reason: 'source_unresolved',
          runId: earlier.runId,
          attemptId: earlier.attemptId,
        });
      }
    }
    if (
      attempt.targetEpoch !== plan.binding.targetEpoch ||
      of.plan.targetAlias !== plan.targetAlias
    ) {
      invalid('A rollback is planned for the target and installation of the attempt it undoes.');
    }
    rollbackOfRunId = of.runId;
  }
  const auditSeq = await u.audit(
    fact('request', runId, {
      runId,
      attemptId: plan.binding.attemptId,
      approvalId: input.approvalId,
      actor: input.requestedBy,
      details: {
        direction: plan.direction,
        action: M4A_ACTION_FOR_DIRECTION[plan.direction],
        mode: plan.mode,
        plan_hash: plan.planHash,
        target: plan.targetAlias,
        rollback_of_attempt_id: source,
      },
    }),
  );
  const record: M4aRequestRecord = {
    runId,
    idempotencyKey: request.idempotencyKey,
    requestDigest: digest,
    direction: plan.direction,
    plan,
    approvalId: input.approvalId,
    attemptId: plan.binding.attemptId,
    rollbackOfRunId,
    rollbackOfAttemptId: source,
    targetEpoch: plan.binding.targetEpoch,
    slot: plan.binding.slot,
    requestedBy: input.requestedBy,
    requestedAt: now,
    auditSeq,
  };
  await u.insertKey(request.idempotencyKey, { kind: 'request', digest, runId });
  await u.insertRequest(record);
  return { record, replayed: false };
}

// ---------------------------------------------------------------------------------------------------------------
// Decisions.

export async function recordDecision(
  u: M4aUnit,
  given: NewM4aDecision,
): Promise<M4aWrite<M4aDecisionRecord>> {
  const input = m4aSnapshot(given);
  assertId(input.runId, 'The run ID');
  assertActor(input.actor, 'The ID of the person who decides');
  const request = parse<M4aDecisionRequest>(
    M4aDecisionRequestSchema,
    input.request,
    'The decision',
  );
  if (request.decision !== 'approve' && request.decision !== 'reject') {
    return invalid('This is not an approval or a rejection.');
  }
  assertId(request.idempotencyKey, 'The idempotency key');
  const digest = m4aRequestDigest({ op: 'decide', runId: input.runId, ...request });
  await u.lockRun(input.runId);
  const owner = await claimKey(u, request.idempotencyKey, 'decision', digest);
  if (owner !== null) {
    const decision = await u.decision(owner.runId);
    if (decision === null) {
      throw new StateConflictError('The decision of the key is missing.');
    }
    return { record: decision, replayed: true };
  }
  const run = await requireRequest(u, input.runId);
  if ((await u.decision(input.runId)) !== null) {
    throw new M4aRefusedError('m4a_decision_conflict', { runId: input.runId });
  }
  const now = clock(u);
  if (now < run.requestedAt) {
    invalid('A request is decided after it was made.');
  }
  const approve = request.decision === 'approve';
  const stale: M4aStaleReason[] = [];
  if (request.planHash !== run.plan.planHash) {
    stale.push('plan_changed');
  }
  if (approve && request.envelopeHash !== run.plan.binding.envelopeHash) {
    stale.push('envelope_changed');
  }
  const notAfter = Date.parse(run.plan.binding.notAfter);
  const evidenceExpiresAt = Date.parse(run.plan.binding.evidenceExpiresAt);
  let validUntil: number | null = null;
  if (approve) {
    if (!input.stepUp) {
      invalid('An approval of a high-risk action needs a fresh step-up.');
    }
    const self = sameActor(run.requestedBy, input.actor);
    if (self && request.confirmSelfApproval !== true) {
      // A refusal of the contract, not a malformed write: the owner is told to confirm it (400), and nothing is written.
      throw new M4aRefusedError('m4a_self_approval_unconfirmed');
    }
    if (now >= notAfter) {
      stale.push('window_closed');
    }
    if (now >= evidenceExpiresAt) {
      stale.push('evidence_expired');
    }
    validUntil = Math.min(now + APPROVAL_MAX_AGE_MS, notAfter, evidenceExpiresAt);
  }
  if (stale.length > 0) {
    throw new M4aRefusedError('m4a_approval_stale', { staleReasons: stale, runId: input.runId });
  }
  const eventSeq = approve
    ? await u.emit(input.runId, now, 'run.approve', { step_up: input.stepUp })
    : await u.emit(input.runId, now, 'run.reject', {});
  const selfApproval = sameActor(run.requestedBy, input.actor);
  const auditSeq = await u.audit(
    fact(approve ? 'approve' : 'reject', run.approvalId, {
      runId: input.runId,
      attemptId: run.attemptId,
      approvalId: run.approvalId,
      actor: input.actor,
      details: {
        plan_hash: run.plan.planHash,
        envelope_hash: run.plan.binding.envelopeHash,
        step_up: input.stepUp,
        self_approval: selfApproval,
        valid_until: validUntil === null ? null : iso(validUntil),
      },
    }),
  );
  const record: M4aDecisionRecord = {
    approvalId: run.approvalId,
    runId: input.runId,
    idempotencyKey: request.idempotencyKey,
    requestDigest: digest,
    decision: approve ? 'approved' : 'rejected',
    planHash: run.plan.planHash,
    envelopeHash: run.plan.binding.envelopeHash,
    decidedBy: input.actor,
    selfApproval,
    stepUp: input.stepUp,
    decidedAt: now,
    validUntil,
    eventSeq,
    auditSeq,
  };
  await u.insertKey(request.idempotencyKey, { kind: 'decision', digest, runId: input.runId });
  await u.insertDecision(record);
  return { record, replayed: false };
}

export async function requestRevocation(
  u: M4aUnit,
  given: NewM4aRevocation,
): Promise<M4aWrite<M4aRevocationRecord>> {
  const input = m4aSnapshot(given);
  assertId(input.runId, 'The run ID');
  assertActor(input.actor, 'The ID of the person who revokes');
  const request = parse<M4aDecisionRequest>(
    M4aDecisionRequestSchema,
    input.request,
    'The revocation',
  );
  if (request.decision !== 'revoke') {
    return invalid('This is not a revocation.');
  }
  assertId(request.idempotencyKey, 'The idempotency key');
  assertId(request.approvalId, 'The approval ID');
  const digest = m4aRequestDigest({ op: 'decide', runId: input.runId, ...request });
  await u.lockRun(input.runId);
  const owner = await claimKey(u, request.idempotencyKey, 'revocation', digest);
  if (owner !== null) {
    const revocation = await u.revocation((await requireRequest(u, owner.runId)).approvalId);
    if (revocation === null) {
      throw new StateConflictError('The revocation of the key is missing.');
    }
    return { record: revocation, replayed: true };
  }
  const asked = await requireRequest(u, input.runId);
  const decision = await u.decision(input.runId);
  if (decision === null && asked.approvalId === request.approvalId) {
    // The approval of this run, not granted yet: a run in another state than one that can be revoked (409), not an
    // unknown approval.
    throw new StateConflictError(`The approval of the run ${input.runId} is not granted yet.`);
  }
  if (decision?.approvalId !== request.approvalId) {
    throw new NotFoundError(`The run ${input.runId} has no approval ${request.approvalId}.`);
  }
  if (decision.decision !== 'approved' || (await u.revocation(request.approvalId)) !== null) {
    throw new M4aRefusedError('m4a_decision_conflict', { runId: input.runId });
  }
  const now = clock(u);
  if (now < decision.decidedAt) {
    invalid('An approval is revoked after it was granted.');
  }
  const eventSeq = await u.emit(input.runId, now, 'm4a.approval.revocation', {
    state: 'pending',
  });
  const auditSeq = await u.audit(
    fact('revoke', request.approvalId, {
      runId: input.runId,
      attemptId: null,
      approvalId: request.approvalId,
      actor: input.actor,
      details: { state: 'pending' },
    }),
  );
  const record: M4aRevocationRecord = {
    approvalId: request.approvalId,
    runId: input.runId,
    idempotencyKey: request.idempotencyKey,
    requestDigest: digest,
    requestedBy: input.actor,
    requestedAt: now,
    eventSeq,
    auditSeq,
    effect: null,
  };
  await u.insertKey(request.idempotencyKey, { kind: 'revocation', digest, runId: input.runId });
  await u.insertRevocation(record);
  return { record, replayed: false };
}

export async function recordRevocationEffect(
  u: M4aUnit,
  given: NewM4aRevocationEffect,
): Promise<M4aWrite<M4aRevocationRecord>> {
  const input = m4aSnapshot(given);
  assertTime(input.effectiveAt, 'The receiver time');
  assertSeq(input.receiverSeq, 'The receiver sequence number');
  assertId(input.approvalId, 'The approval ID');
  const found = await u.revocation(input.approvalId);
  if (found === null) {
    throw new NotFoundError(`No revocation of ${input.approvalId} was asked for.`);
  }
  await u.lockRun(found.runId);
  const revocation = await u.revocation(input.approvalId);
  if (revocation === null) {
    throw new NotFoundError(`No revocation of ${input.approvalId} was asked for.`);
  }
  if (revocation.effect !== null) {
    if (
      revocation.effect.receiverSeq === input.receiverSeq &&
      revocation.effect.effectiveAt === input.effectiveAt
    ) {
      return { record: revocation, replayed: true };
    }
    throw new StateConflictError(
      'The revocation took effect already, at another place in the receiver order.',
    );
  }
  const now = clock(u);
  if (now < revocation.requestedAt) {
    invalid('A revocation takes effect after it was asked for.');
  }
  const request = await requireRequest(u, revocation.runId);
  const attempt = await u.attempt(request.attemptId);
  const admitted = attempt?.outcome?.terminal?.admission ?? null;
  if (admitted !== null && input.receiverSeq <= admitted.receiverSeq) {
    // The receiver says the revocation came first, and also that it admitted the operation: one of the two is wrong.
    throw new StateConflictError(
      'The receiver order puts this revocation before an admission it recorded.',
    );
  }
  const eventSeq = await u.emit(revocation.runId, now, 'm4a.approval.revocation', {
    state: 'effective',
  });
  const auditSeq = await u.audit(
    fact('revocation_effective', revocation.approvalId, {
      runId: revocation.runId,
      attemptId: attempt?.attemptId ?? null,
      approvalId: revocation.approvalId,
      actor: null,
      details: { state: 'effective', receiver_seq: input.receiverSeq },
    }),
  );
  const effect: M4aRevocationEffectRecord = {
    receiverSeq: input.receiverSeq,
    effectiveAt: input.effectiveAt,
    recordedAt: now,
    eventSeq,
    auditSeq,
  };
  await u.insertRevocationEffect(revocation, effect);
  return { record: { ...revocation, effect }, replayed: false };
}

// ---------------------------------------------------------------------------------------------------------------
// The attempt.

/**
 * Why a granted approval cannot be used at `now`, or none: the one rule of the reservation and of the API's view of a run
 * (which shows such an approval as `stale` with these reasons). Pure.
 */
export function lapsed(
  decision: Pick<M4aDecisionRecord, 'decidedAt' | 'validUntil'>,
  request: {
    readonly plan: { readonly binding: Pick<M4aPlan['binding'], 'notAfter' | 'evidenceExpiresAt'> };
  },
  now: number,
): M4aStaleReason[] {
  const until = decision.validUntil ?? -1;
  if (now < until) {
    return [];
  }
  const reasons: M4aStaleReason[] = [];
  if (now >= decision.decidedAt + APPROVAL_MAX_AGE_MS) {
    reasons.push('approval_age_exceeded');
  }
  if (now >= Date.parse(request.plan.binding.notAfter)) {
    reasons.push('window_closed');
  }
  if (now >= Date.parse(request.plan.binding.evidenceExpiresAt)) {
    reasons.push('evidence_expired');
  }
  return reasons.length > 0 ? reasons : ['approval_age_exceeded'];
}

export async function reserve(
  u: M4aUnit,
  given: NewM4aReservation,
): Promise<M4aWrite<M4aAttemptRecord>> {
  const input = m4aSnapshot(given);
  assertId(input.runId, 'The run ID');
  assertActor(input.actor, 'The ID of the person who reserves');
  await u.lockRun(input.runId);
  const request = await requireRequest(u, input.runId);
  // The original, if it committed: a repeat never mints another attempt and never needs the approval to be current.
  const original = await u.attempt(request.attemptId);
  if (original !== null) {
    return { record: original, replayed: true };
  }
  const decision = await u.decision(input.runId);
  if (decision === null) {
    throw new StateConflictError('The approval of this run has not been decided.');
  }
  if (decision.decision !== 'approved') {
    throw new M4aRefusedError('m4a_decision_conflict', { runId: input.runId });
  }
  const revocation = await u.revocation(decision.approvalId);
  if (revocation !== null && revocation.effect !== null) {
    throw new M4aRefusedError('m4a_decision_conflict', { runId: input.runId });
  }
  // A run that ended before its attempt was reserved (a cancel, a failure) stays closed: nothing reserves for it.
  const row = await u.run(input.runId);
  if (row === null || FINAL_RUN_STATES.has(row.state)) {
    throw new M4aRefusedError('m4a_decision_conflict', { runId: input.runId });
  }
  await u.lockSlot(request.targetEpoch, request.slot);
  const now = clock(u);
  if (now < decision.decidedAt) {
    invalid('An approval is reserved after it was granted.');
  }
  const stale = lapsed(decision, request, now);
  if (stale.length > 0) {
    throw new M4aRefusedError('m4a_approval_stale', { staleReasons: stale, runId: input.runId });
  }
  if (request.rollbackOfAttemptId !== null) {
    // Under the slot lock that every rollback request of this create takes: a newer request was let in only because
    // this one could no longer be used, and a removal performed by another one is final.
    for (const other of await u.rollbacksOf(request.rollbackOfAttemptId)) {
      if (other.runId === request.runId) {
        continue;
      }
      const done = (await u.attempt(other.attemptId))?.outcome?.outcome;
      if (done === 'rolled_back' || done === 'rollback_partial') {
        throw new M4aRefusedError('m4a_rollback_unavailable', { reason: 'already_rolled_back' });
      }
      if (other.auditSeq > request.auditSeq) {
        throw new M4aRefusedError('m4a_decision_conflict', { runId: other.runId });
      }
    }
  }
  const head = await u.slotHead(request.targetEpoch, request.slot);
  if (head !== null && !head.released) {
    throw new M4aRefusedError('m4a_guard_held', { attemptId: head.attemptId, runId: input.runId });
  }
  const generation = head === null ? 1 : head.generation + 1;
  const eventSeq = await u.emit(input.runId, now, 'm4a.attempt.reserved', { guard: 'held' });
  const auditSeq = await u.audit(
    fact('reserve', request.attemptId, {
      runId: input.runId,
      attemptId: request.attemptId,
      approvalId: decision.approvalId,
      actor: input.actor,
      details: {
        direction: request.direction,
        target: request.plan.targetAlias,
        target_epoch: request.targetEpoch,
        slot: request.slot,
        generation,
        guard: 'held',
      },
    }),
  );
  const record: M4aAttemptRecord = {
    attemptId: request.attemptId,
    runId: input.runId,
    approvalId: decision.approvalId,
    direction: request.direction,
    rollbackOfAttemptId: request.rollbackOfAttemptId,
    targetEpoch: request.targetEpoch,
    slot: request.slot,
    generation,
    reservedAt: now,
    reservedBy: input.actor,
    eventSeq,
    auditSeq,
    dispatch: null,
    sendResult: null,
    outcome: null,
    resolution: null,
    release: null,
  };
  await u.insertAttempt(record, decision);
  return { record, replayed: false };
}

/** The attempt, read again under the lock of its run and then of its slot. */
async function lockedAttempt(u: M4aUnit, attemptId: string): Promise<M4aAttemptRecord> {
  assertId(attemptId, 'The attempt ID');
  const found = await requireAttempt(u, attemptId);
  await u.lockRun(found.runId);
  await u.lockSlot(found.targetEpoch, found.slot);
  return requireAttempt(u, attemptId);
}

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;
const HASH = /^[0-9a-f]{64}$/u;

/**
 * An instant in UTC written with `Z`, to the millisecond at most (what the database keeps), and a real one: the text must
 * be what the instant prints as, so `2026-02-30T…` or an offset is refused, not moved.
 */
export function m4aInstantMs(value: unknown, what: string): number {
  if (typeof value !== 'string' || !INSTANT.test(value)) {
    return invalid(`${what} is not an instant in UTC with Z.`);
  }
  const time = Date.parse(value);
  const [whole, fraction = ''] = value.slice(0, -1).split('.');
  if (
    !Number.isSafeInteger(time) ||
    time < 0 ||
    new Date(time).toISOString() !== `${whole ?? ''}.${fraction.padEnd(3, '0')}Z`
  ) {
    return invalid(`${what} is not an instant in UTC with Z.`);
  }
  return time;
}

/**
 * The form of a dispatch request. `at` is the caller's own time of the call: it must be an instant, and nothing is
 * decided on it (the call may have waited for the locks since).
 */
function parseDispatchRequest(input: M4aDispatchClaimRequest): void {
  assertId(input.runId, 'The run ID');
  assertId(input.attemptId, 'The attempt ID');
  if (typeof input.envelopeHash !== 'string' || !HASH.test(input.envelopeHash)) {
    invalid('The envelope hash is not 64 lower-case hex digits.');
  }
  if (!Number.isSafeInteger(input.fence) || input.fence < 0 || input.fence > 2_147_483_647) {
    invalid('The fence is not a fence of a run.');
  }
  m4aInstantMs(input.at, 'The time of the dispatch');
}

/**
 * What the store keeps of a send token: `v1:` and the SHA-256 of the token under a fixed kind. A reader of the attempt
 * sees the digest and cannot give the token back, so a read never turns a caller into the winner of the claim.
 */
export function m4aDispatchDigest(sendToken: string): string {
  return m4aRequestDigest({ op: 'dispatch', sendToken });
}

/**
 * The one transition of a reserved attempt: to `claimed` or to `abandoned`, once, for ever. Everything it decides on is
 * read inside the write, under the lock of the run (which the run store takes for every change of its holder, state,
 * lease and fence), then of the slot, and judged at the store's clock read after both: the reservation of this attempt
 * for this run, no earlier transition, the run held now by an executor of the attempt's direction with this fence and a
 * lease that still runs, the envelope, the attempt as the holder of the slot's guard, and for a claim an approval that
 * can still be used (its deadline not reached, no revocation in effect). A refusal writes nothing. The transition
 * records the store's clock, not the caller's `at`.
 *
 * It answers `staged`, never `claimed` or `abandoned`: the row is written into `u` and has not committed, so it
 * authorizes nothing and proves nothing. Only the store's `claimDispatch` and `abandonDispatch` turn `staged` into
 * their answer, after their own transaction has committed; there is deliberately no helper that does it over a unit of
 * the caller's, whose claim would let a send start before the commit.
 *
 * A claim keeps the digest of `sendToken`, which the store made for this transaction (a canonical UUID) and returns only
 * in its committed `claimed` answer; an abandonment has none (`null`).
 */
export async function stageDispatch(
  u: M4aUnit,
  given: M4aDispatchClaimRequest,
  kind: M4aDispatchRecord['kind'],
  sendToken: string | null,
): Promise<M4aDispatchStage> {
  const input = m4aSnapshot(given);
  parseDispatchRequest(input);
  if (kind === 'claimed') {
    assertId(sendToken, 'The send token');
  } else if (sendToken !== null) {
    invalid('An abandonment has no send token.');
  }
  try {
    await u.lockRun(input.runId);
  } catch (error) {
    if (error instanceof NotFoundError) {
      return 'not_reserved';
    }
    throw error;
  }
  const seen = await u.attempt(input.attemptId);
  if (seen?.runId !== input.runId) {
    return 'not_reserved';
  }
  await u.lockSlot(seen.targetEpoch, seen.slot);
  const now = clock(u);
  const attempt = await requireAttempt(u, input.attemptId);
  if (attempt.dispatch !== null || attempt.outcome !== null || attempt.release !== null) {
    return 'not_owner';
  }
  // An equal fence alone does not say the run is still held: a finish keeps the fence and clears the holder. The lease
  // must run at the store's clock now, after the locks, not at the time the executor asked.
  const run = await u.run(input.runId);
  if (
    run?.fence !== input.fence ||
    run.workerId === null ||
    run.state !== EXECUTING_STATE[attempt.direction] ||
    run.leaseExpiresAt === null ||
    run.leaseExpiresAt <= now
  ) {
    return 'not_owner';
  }
  const request = await requireRequest(u, input.runId);
  if (
    request.attemptId !== attempt.attemptId ||
    request.plan.binding.envelopeHash !== input.envelopeHash
  ) {
    return 'not_owner';
  }
  const head = await u.slotHead(attempt.targetEpoch, attempt.slot);
  if (head?.attemptId !== attempt.attemptId || head.released) {
    return 'not_owner';
  }
  if (kind === 'claimed' && run.cancelRequestedAt !== null) {
    // A cancel that came first is ordered before the send under this same lock of the run (ADR 0057, slice 4). The M4a
    // cancel closes a reserved attempt of a live hold itself, but one whose cancel came while nobody held the run live is
    // still reserved when its next holder reaches the send: nothing is sent and nothing is written, and the caller is told
    // why (the attempt is its own and was never sent), so it closes the attempt with `abandonDispatch`.
    return 'cancel_pending';
  }
  if (kind === 'claimed') {
    // A send may start only while the approval can still be used: before its deadline and with no revocation in
    // effect. Every check above says the attempt is this caller's, so it is told why (and not `not_owner`): it never
    // sent the attempt, and may close it through an abandonment, which needs no usable approval.
    const decision = await u.decision(attempt.runId);
    const until = decision?.decision === 'approved' ? decision.validUntil : null;
    if (
      until === null ||
      now >= until ||
      (await u.revocation(attempt.approvalId))?.effect != null
    ) {
      return 'approval_unusable';
    }
  }
  if (now < attempt.reservedAt) {
    invalid('A send cannot become possible, or be given up, before the reservation.');
  }
  const eventSeq =
    kind === 'claimed' ? await u.emit(attempt.runId, now, 'm4a.attempt.dispatched', {}) : null;
  await u.insertDispatch(attempt, request, {
    kind,
    at: now,
    fence: input.fence,
    eventSeq,
    claimDigest: sendToken === null ? null : m4aDispatchDigest(sendToken),
  });
  return 'staged';
}

/** The winner's record of what came back: one answer of the receiver port, field for field, or `null`. */
function sendAnswerOf(value: unknown): JsonValue {
  if (value === null) {
    return null;
  }
  const parsed = M4aDispatchAnswerSchema.safeParse(value);
  let given: string | null;
  try {
    given = canonicalJson(value);
  } catch {
    given = null;
  }
  // The schema strips what it does not know inside a nested object: the answer must be what it read, and nothing more.
  if (!parsed.success || given === null || canonicalJson(parsed.data) !== given) {
    return invalid(
      'The result of a send is an answer of the receiver port (refused, terminal, rejected or unknown), or null.',
    );
  }
  return JSON.parse(given) as JsonValue;
}

/**
 * The winner of the claim records what its send did (see `M4aSendResultRecord`). Under the lock of the run and of the
 * slot, at the store's clock read after both: the attempt of this run was claimed under this fence with this send token
 * (its digest), the run is held now by an executor of the attempt's direction with this fence and a lease that still
 * runs, and nothing was recorded since (no result of another content, no outcome). A repeat with the same content is a
 * replay. Anything else is `not_owner`, and nothing is written: a holder after a takeover, a call that lost the claim or
 * only read it back, and the winner after its lease ran out cannot write it.
 */
export async function recordSendResult(
  u: M4aUnit,
  given: NewM4aSendResult,
): Promise<'staged' | 'replayed' | 'not_owner'> {
  const input = m4aSnapshot(given);
  assertId(input.runId, 'The run ID');
  assertId(input.attemptId, 'The attempt ID');
  assertId(input.sendToken, 'The send token');
  if (!Number.isSafeInteger(input.fence) || input.fence < 0 || input.fence > 2_147_483_647) {
    invalid('The fence is not a fence of a run.');
  }
  // The answer is the receiver port's, in the contract's closed form (`M4aDispatchAnswerSchema`), exactly as it came, or
  // JSON `null` when nothing readable came back. Anything else, a field of its own included, is refused before a lock.
  const answer = sendAnswerOf(input.answer);
  try {
    await u.lockRun(input.runId);
  } catch (error) {
    if (error instanceof NotFoundError) {
      return 'not_owner';
    }
    throw error;
  }
  const seen = await u.attempt(input.attemptId);
  if (seen?.runId !== input.runId) {
    return 'not_owner';
  }
  await u.lockSlot(seen.targetEpoch, seen.slot);
  const now = clock(u);
  const attempt = await requireAttempt(u, input.attemptId);
  const dispatch = attempt.dispatch;
  if (
    dispatch?.kind !== 'claimed' ||
    dispatch.fence !== input.fence ||
    dispatch.claimDigest !== m4aDispatchDigest(input.sendToken)
  ) {
    return 'not_owner';
  }
  if (attempt.sendResult !== null) {
    return attempt.sendResult.fence === input.fence &&
      canonicalJson(attempt.sendResult.answer) === canonicalJson(answer)
      ? 'replayed'
      : 'not_owner';
  }
  if (attempt.outcome !== null) {
    return 'not_owner';
  }
  const run = await u.run(input.runId);
  if (
    run?.fence !== input.fence ||
    run.workerId === null ||
    run.state !== EXECUTING_STATE[attempt.direction] ||
    run.leaseExpiresAt === null ||
    run.leaseExpiresAt <= now
  ) {
    return 'not_owner';
  }
  if (now < dispatch.at) {
    invalid('A send has a result only after it was claimed.');
  }
  await u.insertSendResult(attempt, { fence: input.fence, answer, recordedAt: now });
  return 'staged';
}

/**
 * What `stageDispatch` did inside a write that has not committed yet: `staged` (the row is in the write, nothing is
 * authorized or proven by it) or a refusal that wrote nothing (`approval_unusable` only for a claim, see
 * `M4aDispatchClaim`).
 */
export type M4aDispatchStage =
  'staged' | 'not_owner' | 'approval_unusable' | 'cancel_pending' | 'not_reserved';

export async function recordObservation(
  u: M4aUnit,
  given: NewM4aObservation,
): Promise<M4aWrite<M4aObservationRecord>> {
  const input = m4aSnapshot(given);
  assertTime(input.observedAt, 'The time of the observation');
  assertId(input.observationId, 'The observation ID');
  assertId(input.runId, 'The run ID');
  assertOptionalId(input.attemptId, 'The attempt ID');
  assertOptionalId(input.ownerAttemptId, 'The ID of the attempt that owns the marker');
  parse<unknown>(
    M4aObservationViewSchema,
    {
      id: input.observationId,
      attemptId: input.attemptId,
      purpose: input.purpose,
      observedAt: iso(input.observedAt),
      targetAlias: input.targetAlias,
      targetEpoch: input.targetEpoch,
      accessRevision: input.accessRevision,
      destinationRevision: input.destinationRevision,
      slot: input.slot,
      ownerAttemptId: input.ownerAttemptId,
      unrelatedEntries: input.unrelatedEntries,
      noLateWriter: input.noLateWriter,
      ledger: input.ledger,
    },
    'The observation',
  );
  await u.lockRun(input.runId);
  const request = await requireRequest(u, input.runId);
  // The slot too: whatever decides on the currency of an observation holds this lock, so none appears meanwhile, and
  // the place of this one among the observations of the physical slot is taken under it.
  await u.lockSlot(input.targetEpoch, request.slot);
  const now = clock(u);
  const existing = await u.observation(input.observationId);
  const fields: Omit<M4aObservationRecord, 'eventSeq' | 'slotSeq'> = {
    observationId: input.observationId,
    runId: input.runId,
    attemptId: input.attemptId,
    purpose: input.purpose,
    observedAt: input.observedAt,
    targetAlias: input.targetAlias,
    targetEpoch: input.targetEpoch,
    accessRevision: input.accessRevision,
    destinationRevision: input.destinationRevision,
    slot: input.slot,
    ownerAttemptId: input.ownerAttemptId,
    unrelatedEntries: input.unrelatedEntries,
    noLateWriter: input.noLateWriter,
    ledger: input.ledger,
  };
  if (existing !== null) {
    if (
      canonicalJson({ ...existing, eventSeq: 0, slotSeq: 0 }) ===
      canonicalJson({ ...fields, eventSeq: 0, slotSeq: 0 })
    ) {
      return { record: existing, replayed: true };
    }
    throw new StateConflictError('The observation ID is used for another observation.');
  }
  if (input.observedAt > now) {
    invalid('An observation is recorded after it was made.');
  }
  if (input.attemptId !== null) {
    const attempt = await u.attempt(input.attemptId);
    if (attempt?.runId !== input.runId) {
      invalid('The observation names an attempt of another run.');
    }
  }
  const slotSeq = (await u.lastSlotSeq(input.targetEpoch, request.slot)) + 1;
  const eventSeq = await u.emit(input.runId, now, 'm4a.observation.recorded', {
    purpose: input.purpose,
    slot: input.slot,
    no_late_writer: input.noLateWriter,
    ledger: input.ledger,
  });
  const record: M4aObservationRecord = { ...fields, eventSeq, slotSeq };
  await u.insertObservation(record, request.slot);
  return { record, replayed: false };
}

/** The seven items of `M4aEvidenceAccounted`, in the order of the record. */
export const M4A_EVIDENCE_ITEMS = [
  'sender',
  'queuedDelivery',
  'receiver',
  'noEffect',
  'noRemainingWriter',
  'slotOwnership',
  'slotRevision',
] as const satisfies readonly (keyof M4aEvidenceAccounted)[];

/** Exactly the seven items, each `true`, in a plain object: anything else is refused. */
function parseAccounted(value: unknown): M4aEvidenceAccounted {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    return invalid('The evidence accounts for its items in a plain object.');
  }
  const keys = Object.keys(value).sort();
  if (canonicalJson(keys) !== canonicalJson([...M4A_EVIDENCE_ITEMS].sort())) {
    return invalid(`The evidence accounts for exactly: ${M4A_EVIDENCE_ITEMS.join(', ')}.`);
  }
  for (const item of M4A_EVIDENCE_ITEMS) {
    if ((value as Record<string, unknown>)[item] !== true) {
      invalid('Every item of the evidence must hold.');
    }
  }
  return {
    sender: true,
    queuedDelivery: true,
    receiver: true,
    noEffect: true,
    noRemainingWriter: true,
    slotOwnership: true,
    slotRevision: true,
  };
}

export async function recordEvidence(
  u: M4aUnit,
  given: NewM4aEvidence,
): Promise<M4aWrite<M4aEvidenceRecord>> {
  const input = m4aSnapshot(given);
  assertId(input.evidenceId, 'The evidence ID');
  assertId(input.observationId, 'The observation ID');
  const accounted = parseAccounted(input.accounted);
  const attempt = await lockedAttempt(u, input.attemptId);
  const now = clock(u);
  const existing = await u.evidence(input.evidenceId);
  if (existing !== null) {
    if (existing.attemptId === input.attemptId && existing.observationId === input.observationId) {
      return { record: existing, replayed: true };
    }
    throw new StateConflictError('The evidence ID is used for other evidence.');
  }
  const observation = await u.observation(input.observationId);
  if (observation?.attemptId !== input.attemptId) {
    return invalid('The evidence rests on an observation of another attempt.');
  }
  if (now < observation.observedAt) {
    invalid('Evidence is recorded after the observation it rests on.');
  }
  const record: M4aEvidenceRecord = {
    evidenceId: input.evidenceId,
    runId: attempt.runId,
    attemptId: attempt.attemptId,
    observationId: input.observationId,
    accounted,
    recordedAt: now,
  };
  await u.insertEvidence(record);
  return { record, replayed: false };
}

/** When a send first became possible: the time of the claim, or null when none was made (or the send was abandoned). */
export const sentAt = (attempt: M4aAttemptRecord): number | null =>
  attempt.dispatch?.kind === 'claimed' ? attempt.dispatch.at : null;

/**
 * Why an observation cannot be evidence for this attempt at `closedAt` (`stale`: the order or the time is wrong;
 * `insufficient`: the findings are), or null. The rule of the contract (`evidenceProblem` in `m4a.ts`) on the records of
 * the store, with the causal order: evidence follows a claim, by the event of the run (the claim's event comes first) and
 * strictly later on the control plane's clock (an observation of the same millisecond may have been made before it).
 * Whether something newer refutes it is `M4aUnit.newerObservation`, checked by the operations under the slot lock.
 */
export function m4aEvidenceProblem(
  request: M4aRequestRecord,
  attempt: M4aAttemptRecord,
  observation: M4aObservationRecord,
  closedAt: number,
): 'stale' | 'insufficient' | null {
  if (observation.attemptId !== attempt.attemptId || observation.runId !== attempt.runId) {
    return 'insufficient';
  }
  if (
    observation.targetAlias !== request.plan.targetAlias ||
    observation.targetEpoch !== attempt.targetEpoch
  ) {
    return 'insufficient';
  }
  const claim = attempt.dispatch;
  if (claim?.kind !== 'claimed' || claim.eventSeq === null) {
    return 'stale';
  }
  if (observation.eventSeq <= claim.eventSeq || observation.observedAt <= claim.at) {
    return 'stale';
  }
  if (
    observation.observedAt > closedAt ||
    closedAt - observation.observedAt > EVIDENCE_MAX_AGE_MS
  ) {
    return 'stale';
  }
  if (observation.noLateWriter !== 'proven' || observation.ledger !== 'consistent') {
    return 'insufficient';
  }
  return null;
}

/**
 * `m4aEvidenceProblem`, and `stale` when the physical slot was looked at again since (any later observation of it, in any
 * run, of any attempt or none, by its place among the slot's observations): evidence is the latest that was seen.
 */
async function currentEvidenceProblem(
  u: M4aUnit,
  request: M4aRequestRecord,
  attempt: M4aAttemptRecord,
  observation: M4aObservationRecord,
  closedAt: number,
): Promise<'stale' | 'insufficient' | null> {
  const problem = m4aEvidenceProblem(request, attempt, observation, closedAt);
  if (problem !== null) {
    return problem;
  }
  return (await u.newerObservation(observation, attempt.slot)) ? 'stale' : null;
}

/**
 * What a look after a terminal remove leaves open (the one rule of the executor and of the settlement): the slot not shown
 * empty (and so its guard kept), and unrelated entries not shown unchanged; in the order of `M4A_UNVERIFIED`. Empty when
 * the look shows the rollback complete. Pure.
 */
export function m4aPartialUnverified(
  seen: Pick<M4aObservationRecord, 'slot' | 'unrelatedEntries'>,
): M4aUnverified[] {
  const slotOpen = seen.slot !== 'absent';
  const open: readonly M4aUnverified[] = [
    ...(slotOpen ? (['slot_absent', 'guard_retained'] as const) : []),
    ...(seen.unrelatedEntries === 'unchanged' ? [] : (['unrelated_entries_unchanged'] as const)),
  ];
  return M4A_UNVERIFIED.filter((item) => open.includes(item));
}

/**
 * The settlement of a partial rollback names the look its open list was read from (`basisObservationId`, internal to the
 * settlement). Under the locks of the run and its slot, before anything is written, that look must be the newest look of
 * the attempt and current (no later look of the slot, fresh, made after the claim of the send, the writer ended), and
 * the list must be exactly what that look leaves open: a list read from an older look is refused.
 */
export async function m4aAssertPartialBasis(
  u: M4aUnit,
  request: M4aRequestRecord,
  attempt: M4aAttemptRecord,
  basisObservationId: string | undefined,
  unverified: readonly string[],
  now: number,
): Promise<void> {
  if (basisObservationId === undefined) {
    invalid('A partial rollback names the look its open postconditions were read from.');
  }
  assertId(basisObservationId, 'The basis observation ID');
  const latest = (await u.observationsOf(attempt.attemptId)).at(-1) ?? null;
  if (
    latest?.observationId !== basisObservationId ||
    (await currentEvidenceProblem(u, request, attempt, latest, now)) !== null
  ) {
    throw new StateConflictError(
      'The open postconditions of a partial rollback stand only on the newest current look of the attempt.',
    );
  }
  if (canonicalJson(m4aPartialUnverified(latest)) !== canonicalJson([...unverified])) {
    throw new StateConflictError(
      'The open postconditions of a partial rollback are exactly what its basis look leaves open.',
    );
  }
}

/** What an observation of no effect shows: a create left the slot empty, a remove left the marker of its create. */
const showsNoEffect = (attempt: M4aAttemptRecord, seen: M4aObservationRecord): boolean =>
  attempt.direction === 'apply'
    ? seen.slot === 'absent'
    : seen.slot === 'present_owned' && seen.ownerAttemptId === attempt.rollbackOfAttemptId;

const SEND_OUTCOMES: readonly M4aOutcome[] = [
  'succeeded',
  'rolled_back',
  'rollback_partial',
  'lost',
];
/**
 * What a receiver answer proves (ADR 0057), the one table the store keeps (the migration's CHECKs hold the same):
 *   - a recorded `refused` for this attempt and envelope: it was not admitted. It confirms `failed/definite_rejection`
 *     after a claim, with no admission and no observation, and nothing else.
 *   - a `terminal` answer for this attempt, the envelope of its request and the effect of its direction (`created` for
 *     an apply, `removed` for a rollback), with its admission record: this very operation ran and its writer ended. It
 *     is what `succeeded`, `rolled_back` and `rollback_partial` stand on, each with its observation. The admission of
 *     another operation (the create a remove undoes, say) proves nothing about this one.
 *   - nothing else (an unrecorded refusal, a sender's cause, a rejected delivery, an unknown or unreadable answer): no
 *     outcome but `lost`, and the guard stays held.
 * No answer of the current port proves an accounted end of an admitted operation, so `terminal_accounted` is not recorded.
 */
const ADMITTED_OUTCOMES: readonly M4aOutcome[] = ['succeeded', 'rolled_back', 'rollback_partial'];
/** The outcomes a fresh observation verifies, named by `verifiedByObservationId`. */
const VERIFIED_OUTCOMES: readonly M4aOutcome[] = ['succeeded', 'rolled_back'];

function runStateAfter(outcome: M4aOutcomeRecord): M4aRunState {
  if (outcome.outcome === 'failed') {
    return outcome.failure === 'cancelled_before_send' ? 'cancelled' : 'failed';
  }
  return outcome.outcome === 'lost' ? 'awaiting_input' : outcome.outcome;
}

const sameOutcome = (
  a: M4aOutcomeRecord,
  input: NewM4aOutcome,
  unverified: readonly string[],
  terminal: M4aRecordedTerminal | null,
): boolean =>
  a.outcome === input.outcome &&
  a.failure === input.failure &&
  a.uncertainty === input.uncertainty &&
  canonicalJson(a.unverified) === canonicalJson(unverified) &&
  a.verifiedByObservationId === input.verifiedByObservationId &&
  canonicalJson(a.terminal) === canonicalJson(terminal) &&
  canonicalJson(a.confirmation) === canonicalJson(input.confirmation);

const isPlain = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;

const sameKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  canonicalJson(Object.keys(value).sort()) === canonicalJson([...keys].sort());

/**
 * The refusal of the receiver port, read with the contract's one schema of it (`M4aReceiverRefusalSchema`, as the steps
 * and the readback of a store read it): a cause of the receiver, closed lists, each check and stale reason once, a
 * canonical attempt ID, no free text.
 */
function parseRefusal(value: unknown): M4aReceiverRefusal {
  if (
    isPlain(value) &&
    (M4A_SENDER_REFUSAL_CAUSES as readonly unknown[]).includes(value['cause'])
  ) {
    return invalid('A refusal of the sender is not the receiver’s word about a claimed attempt.');
  }
  return parse<M4aReceiverRefusal>(
    M4aReceiverRefusalSchema,
    value,
    'The refusal (a cause of the receiver, its code and reason, the stale reasons and checks, each once, and the attempt)',
  );
}

/**
 * The receiver's refused answer for this attempt, exactly as the port gave it, and a confirmation of no effect only when
 * the receiver recorded it: an unrecorded refusal (`receiverSeq` null) leaves the attempt lost and its guard held.
 */
function parseConfirmation(
  value: unknown,
  attempt: M4aAttemptRecord,
  request: M4aRequestRecord,
): M4aRecordedRefusal {
  if (
    !isPlain(value) ||
    !sameKeys(value, ['kind', 'attemptId', 'envelopeHash', 'refusal', 'replayed', 'receiverSeq']) ||
    value['kind'] !== 'refused'
  ) {
    return invalid(
      'A confirmation is the refused answer of the receiver: the attempt, the envelope, the refusal, whether it was replayed and its place in the receiver order.',
    );
  }
  if (
    value['attemptId'] !== attempt.attemptId ||
    value['envelopeHash'] !== request.plan.binding.envelopeHash
  ) {
    return invalid(
      'The refusal is not for this attempt and its envelope: without one the attempt is lost and its guard stays held.',
    );
  }
  if (typeof value['replayed'] !== 'boolean') {
    return invalid('Whether the refusal was replayed is a flag.');
  }
  const receiverSeq = value['receiverSeq'];
  if (receiverSeq === null) {
    return invalid(
      'The receiver did not record this refusal (it has no place in the receiver order): it confirms nothing to the store, so the attempt is lost and its guard stays held.',
    );
  }
  assertSeq(receiverSeq as number, 'The receiver sequence number of the refusal');
  return {
    kind: 'refused',
    attemptId: attempt.attemptId,
    envelopeHash: request.plan.binding.envelopeHash,
    refusal: parseRefusal(value['refusal']),
    replayed: value['replayed'],
    receiverSeq: receiverSeq as number,
  };
}

/**
 * The form of the receiver's `terminal` answer, exactly as its port gives it: these fields and no other, a canonical
 * attempt ID, an envelope hash, an effect, the admission (an instant in UTC with `Z`, to the millisecond, and a place in
 * the receiver order) and whether it was replayed. What it is bound to is checked under the locks (`recordOutcome`).
 */
function parseTerminal(value: unknown): M4aRecordedTerminal {
  if (
    !isPlain(value) ||
    !sameKeys(value, ['kind', 'attemptId', 'envelopeHash', 'effect', 'admission', 'replayed']) ||
    value['kind'] !== 'terminal'
  ) {
    return invalid(
      'A terminal answer is the one of the receiver port: the attempt, the envelope, the effect, the admission and whether it was replayed.',
    );
  }
  assertId(value['attemptId'], 'The attempt of the terminal answer');
  const envelopeHash = value['envelopeHash'];
  if (typeof envelopeHash !== 'string' || !HASH.test(envelopeHash)) {
    return invalid('The envelope of the terminal answer is not a SHA-256 in lower-case hex.');
  }
  const effect = value['effect'];
  if (effect !== 'created' && effect !== 'removed') {
    return invalid('The effect of the terminal answer is `created` or `removed`.');
  }
  if (typeof value['replayed'] !== 'boolean') {
    return invalid('Whether the terminal answer was replayed is a flag.');
  }
  const admission = value['admission'];
  if (!isPlain(admission) || !sameKeys(admission, ['admittedAt', 'receiverSeq'])) {
    return invalid('The admission is the receiver’s time and its place in the receiver order.');
  }
  const admittedAt = m4aInstantMs(admission['admittedAt'], 'The receiver time of the admission');
  assertSeq(admission['receiverSeq'] as number, 'The receiver sequence number of the admission');
  return {
    kind: 'terminal',
    attemptId: value['attemptId'],
    envelopeHash,
    effect,
    admission: { admittedAt, receiverSeq: admission['receiverSeq'] as number },
    replayed: value['replayed'],
  };
}

export async function recordOutcome(
  u: M4aUnit,
  given: NewM4aOutcome,
): Promise<M4aWrite<M4aAttemptRecord>> {
  const input = m4aSnapshot(given);
  assertOptionalId(input.verifiedByObservationId, 'The verifying observation ID');
  const unverified = M4A_UNVERIFIED.filter((item) => input.unverified.includes(item));
  if (unverified.length !== input.unverified.length) {
    invalid('An open postcondition is listed once, from the closed list.');
  }
  const terminal = input.terminal === null ? null : parseTerminal(input.terminal);
  const attempt = await lockedAttempt(u, input.attemptId);
  const now = clock(u);
  if (attempt.outcome !== null) {
    if (sameOutcome(attempt.outcome, input, unverified, terminal)) {
      return { record: attempt, replayed: true };
    }
    throw new StateConflictError(
      'The attempt has its outcome; an outcome is recorded once and never rewritten.',
    );
  }
  const outcome = input.outcome;
  if (!(M4A_OUTCOMES_FOR_DIRECTION[attempt.direction] as readonly M4aOutcome[]).includes(outcome)) {
    invalid(`A ${attempt.direction} attempt cannot end ${outcome}.`);
  }
  if ((outcome === 'failed') !== (input.failure !== null)) {
    invalid('A failure kind is given exactly for a failed outcome.');
  }
  if ((outcome === 'lost') !== (input.uncertainty !== null)) {
    invalid('What is uncertain is given exactly for a lost outcome.');
  }
  if ((outcome === 'rollback_partial') !== unverified.length > 0) {
    invalid('The open postconditions are given exactly for a partial rollback.');
  }
  // Every outcome follows the one transition of the send: a claim (something may have been sent) or an abandonment (the
  // only proof that nothing was). Without either, a claim could still come, so nothing about the attempt is settled.
  const dispatch = attempt.dispatch;
  if (dispatch === null) {
    throw new StateConflictError(
      'The send of the attempt was neither claimed nor abandoned: its outcome is not known yet.',
    );
  }
  const dispatchedAt = sentAt(attempt);
  if (SEND_OUTCOMES.includes(outcome) && dispatchedAt === null) {
    invalid('This outcome needs a send that was possible.');
  }
  if (input.failure === 'cancelled_before_send' && dispatchedAt !== null) {
    // Once a send was possible a cancel is only a request; it never ends the attempt as cancelled.
    throw new StateConflictError(
      'A send was possible: the attempt cannot end cancelled before send.',
    );
  }
  // What a receiver answer proves (`ADMITTED_OUTCOMES`): no answer of the current port proves the accounted end of an
  // admitted operation. A recorded refusal proves the attempt was not admitted, a terminal answer that it ran; neither is
  // an end without effect after an admission. So the store records none: the attempt is lost, its guard stays held.
  if (input.failure === 'terminal_accounted') {
    invalid(
      'No answer of the receiver port proves an accounted end of this attempt: it is lost, and its guard stays held.',
    );
  }
  if (now < dispatch.at) {
    invalid('An attempt is resolved after it was reserved and after any send.');
  }
  const request = await requireRequest(u, attempt.runId);
  const decision = await u.decision(attempt.runId);
  // A failure after a claim releases the guard only with the receiver's recorded refusal of this attempt and envelope:
  // its proof that the attempt was not admitted. Otherwise the attempt is lost.
  const confirms = outcome === 'failed' && dispatchedAt !== null;
  if (confirms !== (input.confirmation !== null)) {
    invalid(
      confirms
        ? 'A failure after a claim needs the receiver’s recorded refusal; without it the attempt is lost.'
        : 'Only a failure after a claim carries a confirmation.',
    );
  }
  const confirmation =
    input.confirmation === null ? null : parseConfirmation(input.confirmation, attempt, request);
  // The receiver's terminal answer for this very operation is exactly what a success, a rollback and a partial rollback
  // stand on. A refused attempt was not admitted, so a refusal never comes with one.
  if (ADMITTED_OUTCOMES.includes(outcome) !== (terminal !== null)) {
    invalid(
      terminal === null
        ? 'This outcome needs the receiver’s terminal answer for this operation (its record of the admission); without it the attempt is lost.'
        : 'This outcome has no admission: a refused, cancelled or lost attempt was not admitted as far as the store knows.',
    );
  }
  // Bound as a refusal is: the answer of another attempt, another envelope or the other direction's effect (the create's
  // own answer handed on for its remove, say) is not this operation's, and the attempt is lost.
  if (
    terminal !== null &&
    (terminal.attemptId !== attempt.attemptId ||
      terminal.envelopeHash !== request.plan.binding.envelopeHash ||
      terminal.effect !== M4A_TERMINAL_EFFECT_FOR_DIRECTION[attempt.direction])
  ) {
    invalid(
      'The terminal answer is not for this attempt, its envelope and the effect of its direction: without one the attempt is lost and its guard stays held.',
    );
  }
  const admission = terminal?.admission ?? null;
  if (admission !== null) {
    const until = decision?.validUntil ?? null;
    if (dispatchedAt !== null && until !== null && dispatchedAt >= until) {
      throw new StateConflictError(
        'A send that first became possible after the approval ended was not admitted in time.',
      );
    }
    const effect = (await u.revocation(attempt.approvalId))?.effect ?? null;
    if (effect !== null && effect.receiverSeq <= admission.receiverSeq) {
      throw new StateConflictError(
        'An effective revocation that came first in the receiver order admits nothing.',
      );
    }
  }
  if (VERIFIED_OUTCOMES.includes(outcome)) {
    const seen =
      input.verifiedByObservationId === null
        ? null
        : await u.observation(input.verifiedByObservationId);
    if (seen === null || (await currentEvidenceProblem(u, request, attempt, seen, now)) !== null) {
      return invalid(
        'The verifying observation must be the latest of this attempt, target and installation, made after the claim of the send and shortly before the outcome, with a consistent ledger and no late writer.',
      );
    }
    const shows =
      outcome === 'succeeded'
        ? seen.slot === 'present_owned' && seen.ownerAttemptId === attempt.attemptId
        : seen.slot === 'absent' && seen.unrelatedEntries === 'unchanged';
    if (!shows) {
      invalid('The observation does not show what this outcome claims.');
    }
  } else if (input.verifiedByObservationId !== null) {
    invalid('Only a verified outcome names an observation.');
  }
  if (outcome === 'rollback_partial') {
    // The latest observation of the attempt, current now: an older proof that a newer one refutes is no proof.
    const latest = (await u.observationsOf(attempt.attemptId)).at(-1) ?? null;
    if (
      latest === null ||
      (await currentEvidenceProblem(u, request, attempt, latest, now)) !== null
    ) {
      invalid(
        'A partial rollback still needs current proof that no late writer remains; without it the attempt is lost.',
      );
    }
  }
  const retained = outcome === 'lost' || unverified.includes('guard_retained');
  const draft: M4aOutcomeRecord = {
    outcome,
    failure: input.failure,
    uncertainty: input.uncertainty,
    unverified,
    dispatchedAt,
    terminal,
    verifiedByObservationId: input.verifiedByObservationId,
    confirmation,
    guard: retained ? 'retained' : 'released',
    resolvedAt: now,
    eventSeq: 0,
    auditSeq: 0,
  };
  const eventSeq = await u.emit(attempt.runId, now, 'm4a.attempt.resolved', {
    outcome,
    ...(input.uncertainty === null ? {} : { uncertainty: input.uncertainty }),
    ...(input.failure === null ? {} : { failure: input.failure }),
    guard: retained ? 'held' : 'released',
    run_state: runStateAfter(draft),
  });
  const auditSeq = await u.audit(
    fact('outcome', attempt.attemptId, {
      runId: attempt.runId,
      attemptId: attempt.attemptId,
      approvalId: attempt.approvalId,
      actor: null,
      details: {
        outcome,
        failure: input.failure,
        uncertainty: input.uncertainty,
        guard: draft.guard,
        admission_receiver_seq: admission?.receiverSeq ?? null,
        confirmation_receiver_seq: confirmation?.receiverSeq ?? null,
        verified_by_observation_id: input.verifiedByObservationId,
      },
    }),
  );
  const record: M4aOutcomeRecord = { ...draft, eventSeq, auditSeq };
  const release: M4aReleaseRecord | null = retained ? null : { kind: 'outcome', releasedAt: now };
  await u.insertOutcome(attempt, record, release);
  return { record: { ...attempt, outcome: record, release }, replayed: false };
}

// ---------------------------------------------------------------------------------------------------------------
// The one release of a lost guard.

export async function resolveNoEffect(
  u: M4aUnit,
  given: NewM4aResolution,
): Promise<M4aWrite<M4aAttemptRecord>> {
  const input = m4aSnapshot(given);
  assertId(input.runId, 'The run ID');
  assertId(input.resolutionId, 'The resolution ID');
  assertActor(input.actor, 'The ID of the person who resolves');
  const request = parse<M4aDecisionRequest>(
    M4aDecisionRequestSchema,
    input.request,
    'The resolution',
  );
  if (request.decision !== 'resolve_no_effect') {
    return invalid('This is not a resolution.');
  }
  assertId(request.idempotencyKey, 'The idempotency key');
  assertId(request.attemptId, 'The attempt ID');
  assertId(request.evidenceId, 'The evidence ID');
  const digest = m4aRequestDigest({ op: 'decide', runId: input.runId, ...request });
  await u.lockRun(input.runId);
  const owner = await claimKey(u, request.idempotencyKey, 'resolution', digest);
  if (owner !== null) {
    return {
      record: await requireAttempt(u, (await requireRequest(u, owner.runId)).attemptId),
      replayed: true,
    };
  }
  if (!input.stepUp) {
    invalid('A resolution needs an interactive owner with a fresh step-up.');
  }
  const run = await requireRequest(u, input.runId);
  const found = await u.attempt(request.attemptId);
  if (found?.runId !== input.runId) {
    throw new NotFoundError(`The run ${input.runId} has no attempt ${request.attemptId}.`);
  }
  await u.lockSlot(found.targetEpoch, found.slot);
  const now = clock(u);
  const attempt = await requireAttempt(u, request.attemptId);
  const refuse = (
    reason: 'attempt_not_lost' | 'already_resolved' | 'evidence_insufficient' | 'evidence_stale',
  ) => new M4aRefusedError('m4a_resolution_refused', { reason, attemptId: attempt.attemptId });
  if (attempt.outcome?.outcome !== 'lost') {
    throw refuse('attempt_not_lost');
  }
  if (attempt.resolution !== null || attempt.release !== null) {
    throw refuse('already_resolved');
  }
  // A resolution ID names one resolution: one already used (for another attempt or another key) is not reused.
  if (await u.resolutionTaken(input.resolutionId)) {
    throw new StateConflictError('The resolution ID is used by another resolution.');
  }
  if (now < attempt.outcome.resolvedAt) {
    invalid('A lost attempt is resolved after it was recorded lost.');
  }
  const evidence = await u.evidence(request.evidenceId);
  if (evidence?.attemptId !== attempt.attemptId || (await u.evidenceUsed(evidence.evidenceId))) {
    throw refuse('evidence_insufficient');
  }
  if (now < evidence.recordedAt) {
    invalid('A resolution rests on evidence recorded before it.');
  }
  const seen = await u.observation(evidence.observationId);
  if (seen === null) {
    throw refuse('evidence_insufficient');
  }
  const problem = await currentEvidenceProblem(u, run, attempt, seen, now);
  if (problem !== null) {
    throw refuse(problem === 'stale' ? 'evidence_stale' : 'evidence_insufficient');
  }
  // What "no effect" looks like depends on the attempt: a lost create leaves the slot empty, a lost remove leaves the
  // marker of the create it names. An empty slot after a remove is just as compatible with a removal that happened.
  if (!showsNoEffect(attempt, seen)) {
    throw refuse('evidence_insufficient');
  }
  const eventSeq = await u.emit(input.runId, now, 'm4a.resolution.recorded', {
    kind: 'proven_no_effect',
    guard: 'released',
    run_state: 'awaiting_input',
  });
  const auditSeq = await u.audit(
    fact('resolve', attempt.attemptId, {
      runId: input.runId,
      attemptId: attempt.attemptId,
      approvalId: attempt.approvalId,
      actor: input.actor,
      details: {
        kind: 'proven_no_effect',
        evidence_id: evidence.evidenceId,
        observation_id: seen.observationId,
        step_up: true,
        guard: 'released',
      },
    }),
  );
  const resolution: M4aResolutionRecord = {
    resolutionId: input.resolutionId,
    kind: 'proven_no_effect',
    evidenceId: evidence.evidenceId,
    observationId: seen.observationId,
    idempotencyKey: request.idempotencyKey,
    requestDigest: digest,
    resolvedBy: input.actor,
    resolvedAt: now,
    eventSeq,
    auditSeq,
  };
  const release: M4aReleaseRecord = { kind: 'resolution', releasedAt: now };
  await u.insertKey(request.idempotencyKey, { kind: 'resolution', digest, runId: input.runId });
  await u.insertResolution(attempt, resolution, release);
  return { record: { ...attempt, resolution, release }, replayed: false };
}
