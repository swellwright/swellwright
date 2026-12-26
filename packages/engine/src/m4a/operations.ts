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

import {
  CreateM4aRunRequestSchema,
  M4A_ACTION_FOR_DIRECTION,
  M4A_APPROVAL_MAX_AGE_SECONDS,
  M4A_EVIDENCE_MAX_AGE_SECONDS,
  M4A_OUTCOMES_FOR_DIRECTION,
  M4A_UNVERIFIED,
  M4aDecisionRequestSchema,
  M4aObservationViewSchema,
  M4aPlanSchema,
  RequestM4aRollbackRequestSchema,
  type CreateM4aRunRequest,
  type M4aDecisionRequest,
  type M4aOutcome,
  type M4aPlan,
  type M4aRunState,
  type RequestM4aRollbackRequest,
  type M4aStaleReason,
} from '@swellwright/contracts';

import { canonicalJson, sha256Hex } from '../plan.js';
import { InvalidDataError, NotFoundError, StateConflictError } from '../store.js';
import {
  M4A_AUDIT_OBJECT_TYPES,
  M4aRefusedError,
  type M4aActorRef,
  type M4aAttemptRecord,
  type M4aAuditFact,
  type M4aDecisionRecord,
  type M4aDispatchClaimRequest,
  type M4aDispatchRecord,
  type M4aEventData,
  type M4aEventType,
  type M4aEvidenceAccounted,
  type M4aEvidenceRecord,
  type M4aFailureConfirmation,
  type M4aObservationRecord,
  type M4aOutcomeRecord,
  type M4aReleaseRecord,
  type M4aRequestRecord,
  type M4aResolutionRecord,
  type M4aRevocationEffectRecord,
  type M4aRevocationRecord,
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
}

/** What a store gives the rules: reads after the locks, and writes that stand or fall together. */
export interface M4aUnit {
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
   * Whether something newer was seen than this observation: a later observation of its attempt (by run event), or an
   * observation of the same target and installation made later (by the control plane's clock), in any run.
   */
  newerObservation(observation: M4aObservationRecord): Promise<boolean>;
  evidence(evidenceId: string): Promise<M4aEvidenceRecord | null>;
  /** Whether a resolution already rests on this evidence. */
  evidenceUsed(evidenceId: string): Promise<boolean>;

  /** Appends the next event of the run and answers with its number. */
  emit(runId: string, at: number, type: M4aEventType, data: M4aEventData): Promise<number>;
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
  insertObservation(record: M4aObservationRecord): Promise<void>;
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

const invalid = (message: string): never => {
  throw new InvalidDataError(message);
};

function assertTime(value: number, what: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    invalid(`${what} is not a time in milliseconds.`);
  }
}

/** A lower-case canonical UUID, the only form the store accepts (no upper case, no braces). */
function assertId(value: unknown, what: string): asserts value is string {
  if (typeof value !== 'string' || !UUID.test(value)) {
    invalid(`${what} is not a lower-case canonical UUID.`);
  }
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

export async function recordRequest(
  u: M4aUnit,
  input: NewM4aRequest,
): Promise<M4aWrite<M4aRequestRecord>> {
  assertTime(input.now, 'now');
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
  const runId = plan.binding.runId;
  const digest = m4aRequestDigest(
    rollback
      ? { op: 'rollback', idempotencyKey: request.idempotencyKey, sourceAttemptId: source }
      : { op: 'create', idempotencyKey: request.idempotencyKey },
  );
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
  let rollbackOfRunId: string | null = null;
  if (source !== null) {
    // Two rollbacks of one create are requested by different runs with different keys: the slot is what they share, so
    // the second waits here and then sees the first (run, then key, then slot, as everywhere).
    await u.lockSlot(plan.binding.targetEpoch, plan.binding.slot);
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
      const standing = await rollbackStanding(u, earlier, input.now);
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
    requestedAt: input.now,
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
  input: NewM4aDecision,
): Promise<M4aWrite<M4aDecisionRecord>> {
  assertTime(input.now, 'now');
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
  if (input.now < run.requestedAt) {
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
      invalid('Approving one’s own request is a deliberate choice: confirm it.');
    }
    if (input.now >= notAfter) {
      stale.push('window_closed');
    }
    if (input.now >= evidenceExpiresAt) {
      stale.push('evidence_expired');
    }
    validUntil = Math.min(input.now + APPROVAL_MAX_AGE_MS, notAfter, evidenceExpiresAt);
  }
  if (stale.length > 0) {
    throw new M4aRefusedError('m4a_approval_stale', { staleReasons: stale, runId: input.runId });
  }
  const eventSeq = approve
    ? await u.emit(input.runId, input.now, 'run.approve', { step_up: input.stepUp })
    : await u.emit(input.runId, input.now, 'run.reject', {});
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
    decidedAt: input.now,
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
  input: NewM4aRevocation,
): Promise<M4aWrite<M4aRevocationRecord>> {
  assertTime(input.now, 'now');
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
  await requireRequest(u, input.runId);
  const decision = await u.decision(input.runId);
  if (decision?.approvalId !== request.approvalId) {
    throw new NotFoundError(`The run ${input.runId} has no approval ${request.approvalId}.`);
  }
  if (decision.decision !== 'approved' || (await u.revocation(request.approvalId)) !== null) {
    throw new M4aRefusedError('m4a_decision_conflict', { runId: input.runId });
  }
  if (input.now < decision.decidedAt) {
    invalid('An approval is revoked after it was granted.');
  }
  const eventSeq = await u.emit(input.runId, input.now, 'm4a.approval.revocation', {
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
    requestedAt: input.now,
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
  input: NewM4aRevocationEffect,
): Promise<M4aWrite<M4aRevocationRecord>> {
  assertTime(input.now, 'now');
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
  if (input.now < revocation.requestedAt) {
    invalid('A revocation takes effect after it was asked for.');
  }
  const request = await requireRequest(u, revocation.runId);
  const attempt = await u.attempt(request.attemptId);
  const admitted = attempt?.outcome?.admission ?? null;
  if (admitted !== null && input.receiverSeq <= admitted.receiverSeq) {
    // The receiver says the revocation came first, and also that it admitted the operation: one of the two is wrong.
    throw new StateConflictError(
      'The receiver order puts this revocation before an admission it recorded.',
    );
  }
  const eventSeq = await u.emit(revocation.runId, input.now, 'm4a.approval.revocation', {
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
    recordedAt: input.now,
    eventSeq,
    auditSeq,
  };
  await u.insertRevocationEffect(revocation, effect);
  return { record: { ...revocation, effect }, replayed: false };
}

// ---------------------------------------------------------------------------------------------------------------
// The attempt.

/** Why a granted approval cannot be used at `now`, or none. */
function lapsed(
  decision: M4aDecisionRecord,
  request: M4aRequestRecord,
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
  input: NewM4aReservation,
): Promise<M4aWrite<M4aAttemptRecord>> {
  assertTime(input.now, 'now');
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
  if (input.now < decision.decidedAt) {
    invalid('An approval is reserved after it was granted.');
  }
  const stale = lapsed(decision, request, input.now);
  if (stale.length > 0) {
    throw new M4aRefusedError('m4a_approval_stale', { staleReasons: stale, runId: input.runId });
  }
  await u.lockSlot(request.targetEpoch, request.slot);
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
  const eventSeq = await u.emit(input.runId, input.now, 'm4a.attempt.reserved', { guard: 'held' });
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
    reservedAt: input.now,
    reservedBy: input.actor,
    eventSeq,
    auditSeq,
    dispatch: null,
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

function parseDispatchRequest(input: M4aDispatchClaimRequest): number {
  assertId(input.runId, 'The run ID');
  assertId(input.attemptId, 'The attempt ID');
  if (typeof input.envelopeHash !== 'string' || !HASH.test(input.envelopeHash)) {
    invalid('The envelope hash is not 64 lower-case hex digits.');
  }
  if (!Number.isSafeInteger(input.fence) || input.fence < 0 || input.fence > 2_147_483_647) {
    invalid('The fence is not a fence of a run.');
  }
  return m4aInstantMs(input.at, 'The time of the dispatch');
}

/**
 * The one transition of a reserved attempt: to `claimed` or to `abandoned`, once, for ever. Everything it decides on is
 * read inside the write, under the lock of the run (which the run store takes for every change of its holder, state,
 * lease and fence), then of the slot: the reservation of this attempt for this run, no earlier transition, the run held
 * now by an executor of the attempt's direction with this fence and a lease that runs at `at`, the envelope, and the
 * attempt as the holder of the slot's guard. A refusal writes nothing.
 *
 * It answers `staged`, never `claimed` or `abandoned`: the row is written into `u` and has not committed, so it
 * authorizes nothing and proves nothing. Only the store's `claimDispatch` and `abandonDispatch` turn `staged` into
 * their answer, after their own transaction has committed; there is deliberately no helper that does it over a unit of
 * the caller's, whose claim would let a send start before the commit.
 */
export async function stageDispatch(
  u: M4aUnit,
  input: M4aDispatchClaimRequest,
  kind: M4aDispatchRecord['kind'],
): Promise<M4aDispatchStage> {
  const at = parseDispatchRequest(input);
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
  const attempt = await requireAttempt(u, input.attemptId);
  if (attempt.dispatch !== null || attempt.outcome !== null || attempt.release !== null) {
    return 'not_owner';
  }
  // An equal fence alone does not say the run is still held: a finish keeps the fence and clears the holder.
  const run = await u.run(input.runId);
  if (
    run?.fence !== input.fence ||
    run.workerId === null ||
    run.state !== EXECUTING_STATE[attempt.direction] ||
    run.leaseExpiresAt === null ||
    run.leaseExpiresAt <= at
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
  if (at < attempt.reservedAt) {
    invalid('A send cannot become possible, or be given up, before the reservation.');
  }
  const eventSeq =
    kind === 'claimed' ? await u.emit(attempt.runId, at, 'm4a.attempt.dispatched', {}) : null;
  await u.insertDispatch(attempt, request, { kind, at, fence: input.fence, eventSeq });
  return 'staged';
}

/**
 * What `stageDispatch` did inside a write that has not committed yet: `staged` (the row is in the write, nothing is
 * authorized or proven by it) or a refusal that wrote nothing.
 */
export type M4aDispatchStage = 'staged' | 'not_owner' | 'not_reserved';

export async function recordObservation(
  u: M4aUnit,
  input: NewM4aObservation,
): Promise<M4aWrite<M4aObservationRecord>> {
  assertTime(input.now, 'now');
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
  if (input.observedAt > input.now) {
    invalid('An observation is recorded after it was made.');
  }
  await u.lockRun(input.runId);
  const request = await requireRequest(u, input.runId);
  // The slot too: whatever decides on the currency of an observation holds this lock, so none appears meanwhile.
  await u.lockSlot(input.targetEpoch, request.slot);
  const existing = await u.observation(input.observationId);
  const fields: Omit<M4aObservationRecord, 'eventSeq'> = {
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
    if (canonicalJson({ ...existing, eventSeq: 0 }) === canonicalJson({ ...fields, eventSeq: 0 })) {
      return { record: existing, replayed: true };
    }
    throw new StateConflictError('The observation ID is used for another observation.');
  }
  if (input.attemptId !== null) {
    const attempt = await u.attempt(input.attemptId);
    if (attempt?.runId !== input.runId) {
      invalid('The observation names an attempt of another run.');
    }
  }
  const eventSeq = await u.emit(input.runId, input.now, 'm4a.observation.recorded', {
    purpose: input.purpose,
    slot: input.slot,
    no_late_writer: input.noLateWriter,
    ledger: input.ledger,
  });
  const record: M4aObservationRecord = { ...fields, eventSeq };
  await u.insertObservation(record);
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
  input: NewM4aEvidence,
): Promise<M4aWrite<M4aEvidenceRecord>> {
  assertTime(input.now, 'now');
  assertId(input.evidenceId, 'The evidence ID');
  assertId(input.observationId, 'The observation ID');
  const accounted = parseAccounted(input.accounted);
  const attempt = await lockedAttempt(u, input.attemptId);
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
  if (input.now < observation.observedAt) {
    invalid('Evidence is recorded after the observation it rests on.');
  }
  const record: M4aEvidenceRecord = {
    evidenceId: input.evidenceId,
    runId: attempt.runId,
    attemptId: attempt.attemptId,
    observationId: input.observationId,
    accounted,
    recordedAt: input.now,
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

/** `m4aEvidenceProblem`, and `stale` when a newer observation exists: evidence is the latest that was seen. */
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
  return (await u.newerObservation(observation)) ? 'stale' : null;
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
const ADMITTED_OUTCOMES: readonly M4aOutcome[] = ['succeeded', 'rolled_back'];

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
): boolean =>
  a.outcome === input.outcome &&
  a.failure === input.failure &&
  a.uncertainty === input.uncertainty &&
  canonicalJson(a.unverified) === canonicalJson(unverified) &&
  a.verifiedByObservationId === input.verifiedByObservationId &&
  canonicalJson(a.admission) === canonicalJson(input.admission) &&
  canonicalJson(a.confirmation) === canonicalJson(input.confirmation);

/** The confirmation exactly as the receiver gave it: its own fields, checked against this attempt. */
function parseConfirmation(
  value: M4aFailureConfirmation,
  attempt: M4aAttemptRecord,
  request: M4aRequestRecord,
): M4aFailureConfirmation {
  const keys = Object.keys(value).sort();
  if (
    canonicalJson(keys) !==
    canonicalJson(['action', 'attemptId', 'effect', 'envelopeHash', 'receiverSeq', 'reportedAt'])
  ) {
    return invalid(
      'A confirmation names the attempt, the envelope, the action, the effect and the receiver order.',
    );
  }
  assertSeq(value.receiverSeq, 'The receiver sequence number of the confirmation');
  assertTime(value.reportedAt, 'The receiver time of the confirmation');
  if (
    value.attemptId !== attempt.attemptId ||
    value.envelopeHash !== request.plan.binding.envelopeHash ||
    value.action !== M4A_ACTION_FOR_DIRECTION[attempt.direction] ||
    // The type says `none`; the value comes from the receiver's report, so it is checked all the same.
    (value.effect as string) !== 'none'
  ) {
    invalid(
      'The confirmation is not for this attempt, its envelope and its action with no effect: without one the attempt is lost and its guard stays held.',
    );
  }
  return {
    attemptId: value.attemptId,
    envelopeHash: value.envelopeHash,
    action: value.action,
    effect: 'none',
    receiverSeq: value.receiverSeq,
    reportedAt: value.reportedAt,
  };
}

export async function recordOutcome(
  u: M4aUnit,
  input: NewM4aOutcome,
): Promise<M4aWrite<M4aAttemptRecord>> {
  assertTime(input.now, 'now');
  assertOptionalId(input.verifiedByObservationId, 'The verifying observation ID');
  const unverified = M4A_UNVERIFIED.filter((item) => input.unverified.includes(item));
  if (unverified.length !== input.unverified.length) {
    invalid('An open postcondition is listed once, from the closed list.');
  }
  if (input.admission !== null) {
    assertTime(input.admission.admittedAt, 'The receiver time');
    assertSeq(input.admission.receiverSeq, 'The receiver sequence number');
  }
  const attempt = await lockedAttempt(u, input.attemptId);
  if (attempt.outcome !== null) {
    if (sameOutcome(attempt.outcome, input, unverified)) {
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
  if (input.failure === 'terminal_accounted' && dispatchedAt === null) {
    invalid('Nothing was sent: there is no writer whose end could be accounted for.');
  }
  if (input.now < dispatch.at) {
    invalid('An attempt is resolved after it was reserved and after any send.');
  }
  const request = await requireRequest(u, attempt.runId);
  const decision = await u.decision(attempt.runId);
  // A failure after a claim releases the guard only with the receiver's word for this attempt, envelope and action that
  // nothing was done; otherwise the attempt is lost.
  const confirms = outcome === 'failed' && dispatchedAt !== null;
  if (confirms !== (input.confirmation !== null)) {
    invalid(
      confirms
        ? 'A failure after a claim needs the receiver’s confirmation of no effect; without it the attempt is lost.'
        : 'Only a failure after a claim carries a confirmation.',
    );
  }
  const confirmation =
    input.confirmation === null ? null : parseConfirmation(input.confirmation, attempt, request);
  const admission = input.admission;
  if (ADMITTED_OUTCOMES.includes(outcome) && admission === null) {
    invalid('A successful result needs the receiver record of the admission.');
  }
  if (admission !== null) {
    if (
      dispatchedAt === null ||
      outcome === 'lost' ||
      input.failure === 'cancelled_before_send' ||
      input.failure === 'definite_rejection'
    ) {
      invalid('This outcome has no admission.');
    }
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
    if (confirmation !== null && confirmation.receiverSeq <= admission.receiverSeq) {
      invalid('The receiver confirms the end of an admitted operation after its admission.');
    }
  }
  const verified = ADMITTED_OUTCOMES.includes(outcome) || input.failure === 'terminal_accounted';
  if (verified) {
    const seen =
      input.verifiedByObservationId === null
        ? null
        : await u.observation(input.verifiedByObservationId);
    if (
      seen === null ||
      (await currentEvidenceProblem(u, request, attempt, seen, input.now)) !== null
    ) {
      return invalid(
        'The verifying observation must be the latest of this attempt, target and installation, made after the claim of the send and shortly before the outcome, with a consistent ledger and no late writer.',
      );
    }
    const shows =
      outcome === 'succeeded'
        ? seen.slot === 'present_owned' && seen.ownerAttemptId === attempt.attemptId
        : outcome === 'rolled_back'
          ? seen.slot === 'absent' && seen.unrelatedEntries === 'unchanged'
          : showsNoEffect(attempt, seen);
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
      (await currentEvidenceProblem(u, request, attempt, latest, input.now)) !== null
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
    admission,
    verifiedByObservationId: input.verifiedByObservationId,
    confirmation,
    guard: retained ? 'retained' : 'released',
    resolvedAt: input.now,
    eventSeq: 0,
    auditSeq: 0,
  };
  const eventSeq = await u.emit(attempt.runId, input.now, 'm4a.attempt.resolved', {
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
  const release: M4aReleaseRecord | null = retained
    ? null
    : { kind: 'outcome', releasedAt: input.now };
  await u.insertOutcome(attempt, record, release);
  return { record: { ...attempt, outcome: record, release }, replayed: false };
}

// ---------------------------------------------------------------------------------------------------------------
// The one release of a lost guard.

export async function resolveNoEffect(
  u: M4aUnit,
  input: NewM4aResolution,
): Promise<M4aWrite<M4aAttemptRecord>> {
  assertTime(input.now, 'now');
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
  if (input.now < attempt.outcome.resolvedAt) {
    invalid('A lost attempt is resolved after it was recorded lost.');
  }
  const evidence = await u.evidence(request.evidenceId);
  if (evidence?.attemptId !== attempt.attemptId || (await u.evidenceUsed(evidence.evidenceId))) {
    throw refuse('evidence_insufficient');
  }
  if (input.now < evidence.recordedAt) {
    invalid('A resolution rests on evidence recorded before it.');
  }
  const seen = await u.observation(evidence.observationId);
  if (seen === null) {
    throw refuse('evidence_insufficient');
  }
  const problem = await currentEvidenceProblem(u, run, attempt, seen, input.now);
  if (problem !== null) {
    throw refuse(problem === 'stale' ? 'evidence_stale' : 'evidence_insufficient');
  }
  // What "no effect" looks like depends on the attempt: a lost create leaves the slot empty, a lost remove leaves the
  // marker of the create it names. An empty slot after a remove is just as compatible with a removal that happened.
  if (!showsNoEffect(attempt, seen)) {
    throw refuse('evidence_insufficient');
  }
  const eventSeq = await u.emit(input.runId, input.now, 'm4a.resolution.recorded', {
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
    resolvedAt: input.now,
    eventSeq,
    auditSeq,
  };
  const release: M4aReleaseRecord = { kind: 'resolution', releasedAt: input.now };
  await u.insertKey(request.idempotencyKey, { kind: 'resolution', digest, runId: input.runId });
  await u.insertResolution(attempt, resolution, release);
  return { record: { ...attempt, resolution, release }, replayed: false };
}
