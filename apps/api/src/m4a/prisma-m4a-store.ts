// The M4a records over PostgreSQL (ADR 0057): the rules of the engine's `M4aUnit` operations over one transaction, held
// to the same suite as the store in memory (`runM4aStoreContract`, through the tests' record-only store of
// `m4a-records.test.support.ts`). The product reaches only `PrismaM4aRecords` (reads, the send's own commits, observations) and
// the orchestration over it. What the database holds by itself, whoever writes, is in the migrations
// `20261227000000_m4a_records` and `20261228000000_m4a_send_results`: append-only tables (SELECT and INSERT for the
// runtime, triggers against UPDATE, DELETE and TRUNCATE), the chain of guards per `(target_epoch, slot)`, the deferred
// keys that make an outcome or a resolution that releases a guard commit only with its release, and the key of a send
// result to the exact claim (fence and token digest) that won.
//
// Every write is one READ COMMITTED transaction on a connection that says `fsync` is on, with a local
// `synchronous_commit` of `on`, so a commit that was acknowledged was flushed. It takes advisory locks before it reads:
// the lock of the run (the run store's own, so the records and the run's events are serialised with everything the
// engine writes about the run), then the idempotency key, then the slot. A wait for a lock ends with the latest committed
// rows, because READ COMMITTED takes a new snapshot for every statement. A failure whose outcome cannot be told is
// `M4aCommitUnknownError`; the caller looks the record up by the ID it already holds (the attempt ID of the plan).
//
// `prismaM4aUnit(tx, audit, clock)` gives the same rules inside a transaction a caller already has (one that also moves
// the run), without a nested transaction; the caller then owns the isolation, the durability settings and the commit,
// and must copy its inputs before its own first await (the store's methods do it for theirs). Over
// such a unit the engine's `m4aStageDispatch` answers only `staged`: `claimed` and `abandoned` come from this store's
// own `claimDispatch`/`abandonDispatch` after their own commit, because a claim that has not committed authorizes nothing.
//
// The database also binds each record to its own strict audit event (same transaction, its object, `success`), keeps
// one registry of the idempotency keys, binds a request to the workflow key and plan hash of its run row, and names the
// receiver's confirmation of a failure after a claim (see the migration).

import { randomUUID } from 'node:crypto';

import {
  NotFoundError,
  StateConflictError,
  StoreError,
  m4aAssertId,
  m4aGuardedWrite,
  m4aRecordSendResult,
  m4aSnapshot,
  m4aStageDispatch,
  type JsonValue,
  type M4aAttemptRecord,
  type M4aAuditFact,
  type M4aClock,
  type M4aDecisionRecord,
  type M4aDispatchAbandon,
  type M4aDispatchClaim,
  type M4aDispatchClaimRequest,
  type M4aEvidenceRecord,
  type M4aExecutionRecords,
  type M4aKeyOwner,
  type M4aObservationRecord,
  type M4aOutcomeRecord,
  type M4aReceiverRefusal,
  type M4aRecordedRefusal,
  type M4aRecordedTerminal,
  type M4aRequestRecord,
  type M4aRevocationRecord,
  type M4aRunRow,
  type M4aSendResultWrite,
  type M4aSlotHead,
  type M4aStoreHooks,
  type M4aUnit,
  type NewM4aSendResult,
} from '@swellwright/engine';
import {
  M4A_UNVERIFIED,
  M4aPlanSchema,
  M4aReceiverRefusalSchema,
  type M4aUnverified,
} from '@swellwright/contracts';
import { Prisma, type PrismaClient } from '@swellwright/db';

import { AUDIT_LOCK_KEY } from '../audit/audit.service.js';
import { RUN_LOCK_NAMESPACE } from '../engine/prisma-run-store.js';

type Tx = Prisma.TransactionClient;

/** The first of the two integers of the advisory lock of an idempotency key of M4a. */
export const M4A_KEY_LOCK_NAMESPACE = 0x53570003;
/** The first of the two integers of the advisory lock of a physical slot of M4a. */
export const M4A_SLOT_LOCK_NAMESPACE = 0x53570004;
export const m4aSlotLockName = (targetEpoch: number, slot: string): string =>
  `m4a-slot:${String(targetEpoch)}:${slot}`;

/**
 * Writes the strict audit of a record in its transaction and answers with the number of the event. The event names
 * `fact.object` as its object and has the outcome `success`: the database accepts the record only with such an event of
 * its own transaction.
 */
export type PrismaM4aAuditor = (fact: M4aAuditFact, tx: Tx) => Promise<bigint>;

/** The connection that was about to write could not say that its server flushes: nothing was written. */
export class M4aDurabilityError extends StoreError {
  constructor() {
    super(
      'The database connection does not say that fsync is on: the M4a records are not written.',
    );
  }
}

const at = (ms: number): Date => new Date(ms);
const ms = (date: Date): number => date.getTime();
const actor = (id: string | null, name: string | null) =>
  id === null || name === null ? null : { id, name };
const seq = (value: bigint): number => {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('An audit sequence number is too large.');
  }
  return Number(value);
};

const ATTEMPT_INCLUDE = {
  dispatches: { include: { sendResults: true } },
  outcomes: true,
  resolutions: true,
  releases: true,
} as const satisfies Prisma.M4aAttemptInclude;
type AttemptRow = Prisma.M4aAttemptGetPayload<{ include: typeof ATTEMPT_INCLUDE }>;
type RequestRow = Prisma.M4aRequestGetPayload<object>;
type DecisionRow = Prisma.M4aDecisionGetPayload<object>;
type ObservationRow = Prisma.M4aObservationGetPayload<object>;
type EvidenceRow = Prisma.M4aEvidenceGetPayload<object>;

const KEY_KINDS: readonly M4aKeyOwner['kind'][] = [
  'request',
  'decision',
  'revocation',
  'resolution',
];

function toEvidence(row: EvidenceRow): M4aEvidenceRecord {
  // The CHECK of the table holds every item true; a row that says otherwise is not evidence and is not read as such.
  if (
    !row.senderAccounted ||
    !row.queuedDeliveryAccounted ||
    !row.receiverAccounted ||
    !row.noEffectProven ||
    !row.noRemainingWriterProven ||
    !row.slotOwnershipConfirmed ||
    !row.slotRevisionConfirmed
  ) {
    throw new StoreError(`The evidence ${row.evidenceId} does not account for every item.`);
  }
  return {
    evidenceId: row.evidenceId,
    runId: row.runId,
    attemptId: row.attemptId,
    observationId: row.observationId,
    accounted: {
      sender: true,
      queuedDelivery: true,
      receiver: true,
      noEffect: true,
      noRemainingWriter: true,
      slotOwnership: true,
      slotRevision: true,
    },
    recordedAt: ms(row.recordedAt),
  };
}

function toRequest(row: RequestRow): M4aRequestRecord {
  const plan = M4aPlanSchema.safeParse(row.plan);
  if (!plan.success) {
    throw new StoreError(`The plan of the M4a run ${row.runId} does not match the contract.`);
  }
  return {
    runId: row.runId,
    idempotencyKey: row.idempotencyKey,
    requestDigest: row.requestDigest,
    direction: plan.data.direction,
    plan: plan.data,
    approvalId: row.approvalId,
    attemptId: row.attemptId,
    rollbackOfRunId: row.rollbackOfRunId,
    rollbackOfAttemptId: row.rollbackOfAttemptId,
    targetEpoch: row.targetEpoch,
    slot: row.slot,
    requestedBy: actor(row.requestedById, row.requestedByName),
    requestedAt: ms(row.requestedAt),
    auditSeq: seq(row.auditSeq),
  };
}

function toDecision(row: DecisionRow): M4aDecisionRecord {
  return {
    approvalId: row.approvalId,
    runId: row.runId,
    idempotencyKey: row.idempotencyKey,
    requestDigest: row.requestDigest,
    decision: row.decision === 'approved' ? 'approved' : 'rejected',
    planHash: row.planHash,
    envelopeHash: row.envelopeHash,
    decidedBy: { id: row.decidedById, name: row.decidedByName },
    selfApproval: row.selfApproval,
    stepUp: row.stepUp,
    decidedAt: ms(row.decidedAt),
    validUntil: row.validUntil === null ? null : ms(row.validUntil),
    eventSeq: row.eventSeq,
    auditSeq: seq(row.auditSeq),
  };
}

function toObservation(row: ObservationRow): M4aObservationRecord {
  return {
    observationId: row.observationId,
    runId: row.runId,
    attemptId: row.attemptId,
    purpose: row.purpose as M4aObservationRecord['purpose'],
    observedAt: ms(row.observedAt),
    targetAlias: row.targetAlias,
    targetEpoch: row.targetEpoch,
    accessRevision: row.accessRevision,
    destinationRevision: row.destinationRevision,
    slot: row.slotFinding as M4aObservationRecord['slot'],
    ownerAttemptId: row.ownerAttemptId,
    unrelatedEntries: row.unrelatedEntries as M4aObservationRecord['unrelatedEntries'],
    noLateWriter: row.noLateWriter as M4aObservationRecord['noLateWriter'],
    ledger: row.ledger as M4aObservationRecord['ledger'],
    eventSeq: row.eventSeq,
    slotSeq: row.slotSeq,
  };
}

/**
 * The refusal kept for a confirmation, read back as the CHECK of the table holds it: exactly its fields, a cause of the
 * receiver, a code and a reason of the contract, and stale reasons and checks from the closed lists. Anything else is
 * not a record this store wrote.
 */
function toRefusal(value: Prisma.JsonValue, attemptId: string): M4aReceiverRefusal {
  // The contract's one schema of a receiver's refusal, as the engine and the steps read it.
  const parsed = M4aReceiverRefusalSchema.safeParse(value);
  if (!parsed.success) {
    throw new StoreError(`The confirmation of the M4a attempt ${attemptId} is not a refusal.`);
  }
  return parsed.data;
}

function toAttempt(row: AttemptRow): M4aAttemptRecord {
  const dispatch = row.dispatches[0];
  const sendResult = dispatch?.sendResults[0];
  const outcome = row.outcomes[0];
  const resolution = row.resolutions[0];
  const release = row.releases[0];
  const unverified: M4aUnverified[] =
    outcome === undefined
      ? []
      : M4A_UNVERIFIED.filter(
          (item) =>
            (item === 'slot_absent' && outcome.openSlotAbsent) ||
            (item === 'unrelated_entries_unchanged' && outcome.openUnrelatedEntries) ||
            (item === 'guard_retained' && outcome.openGuardRetained),
        );
  const direction = row.direction === 'rollback' ? 'rollback' : 'apply';
  const confirmation: M4aRecordedRefusal | null =
    outcome === undefined ||
    outcome.confirmationEnvelopeHash === null ||
    outcome.confirmationReceiverSeq === null ||
    outcome.confirmationRefusal === null ||
    outcome.confirmationReplayed === null
      ? null
      : {
          kind: 'refused',
          attemptId: row.attemptId,
          envelopeHash: outcome.confirmationEnvelopeHash,
          refusal: toRefusal(outcome.confirmationRefusal, row.attemptId),
          replayed: outcome.confirmationReplayed,
          receiverSeq: outcome.confirmationReceiverSeq,
        };
  const terminal: M4aRecordedTerminal | null =
    outcome === undefined ||
    outcome.admittedAt === null ||
    outcome.admissionReceiverSeq === null ||
    outcome.terminalEnvelopeHash === null ||
    outcome.terminalReplayed === null ||
    (outcome.terminalEffect !== 'created' && outcome.terminalEffect !== 'removed')
      ? null
      : {
          kind: 'terminal',
          attemptId: row.attemptId,
          envelopeHash: outcome.terminalEnvelopeHash,
          effect: outcome.terminalEffect,
          admission: {
            admittedAt: ms(outcome.admittedAt),
            receiverSeq: outcome.admissionReceiverSeq,
          },
          replayed: outcome.terminalReplayed,
        };
  const outcomeRecord: M4aOutcomeRecord | null =
    outcome === undefined
      ? null
      : {
          outcome: outcome.outcome as M4aOutcomeRecord['outcome'],
          failure: outcome.failure as M4aOutcomeRecord['failure'],
          uncertainty: outcome.uncertainty as M4aOutcomeRecord['uncertainty'],
          unverified,
          dispatchedAt: outcome.dispatchKind === 'claimed' ? ms(outcome.dispatchAt) : null,
          terminal,
          verifiedByObservationId: outcome.verifiedByObservationId,
          confirmation,
          guard: outcome.guard === 'released' ? 'released' : 'retained',
          resolvedAt: ms(outcome.resolvedAt),
          eventSeq: outcome.eventSeq,
          auditSeq: seq(outcome.auditSeq),
        };
  return {
    attemptId: row.attemptId,
    runId: row.runId,
    approvalId: row.approvalId,
    direction,
    rollbackOfAttemptId: row.rollbackOfAttemptId,
    targetEpoch: row.targetEpoch,
    slot: row.slot,
    generation: row.generation,
    reservedAt: ms(row.reservedAt),
    reservedBy: actor(row.reservedById, row.reservedByName),
    eventSeq: row.eventSeq,
    auditSeq: seq(row.auditSeq),
    dispatch:
      dispatch === undefined
        ? null
        : {
            kind: dispatch.kind === 'claimed' ? 'claimed' : 'abandoned',
            at: ms(dispatch.at),
            fence: dispatch.fence,
            eventSeq: dispatch.eventSeq,
            claimDigest: dispatch.claimDigest,
          },
    sendResult:
      sendResult === undefined
        ? null
        : {
            fence: sendResult.fence,
            // A JSON `null` (no readable answer) reads back as `null`.
            answer: sendResult.answer as JsonValue,
            recordedAt: ms(sendResult.recordedAt),
          },
    outcome: outcomeRecord,
    resolution:
      resolution === undefined
        ? null
        : {
            resolutionId: resolution.resolutionId,
            kind: 'proven_no_effect',
            evidenceId: resolution.evidenceId,
            observationId: resolution.observationId,
            idempotencyKey: resolution.idempotencyKey,
            requestDigest: resolution.requestDigest,
            resolvedBy: { id: resolution.resolvedById, name: resolution.resolvedByName },
            resolvedAt: ms(resolution.resolvedAt),
            eventSeq: resolution.eventSeq,
            auditSeq: seq(resolution.auditSeq),
          },
    release:
      release === undefined
        ? null
        : {
            kind: release.kind === 'resolution' ? 'resolution' : 'outcome',
            releasedAt: ms(release.releasedAt),
          },
  };
}

async function readRevocation(
  db: Tx | PrismaClient,
  approvalId: string,
): Promise<M4aRevocationRecord | null> {
  const row = await db.m4aRevocation.findUnique({
    where: { approvalId },
    include: { effects: true },
  });
  if (row === null) {
    return null;
  }
  const effect = row.effects[0];
  return {
    approvalId: row.approvalId,
    runId: row.runId,
    idempotencyKey: row.idempotencyKey,
    requestDigest: row.requestDigest,
    requestedBy: { id: row.requestedById, name: row.requestedByName },
    requestedAt: ms(row.requestedAt),
    eventSeq: row.eventSeq,
    auditSeq: seq(row.auditSeq),
    effect:
      effect === undefined
        ? null
        : {
            receiverSeq: effect.receiverSeq,
            effectiveAt: ms(effect.effectiveAt),
            recordedAt: ms(effect.recordedAt),
            eventSeq: effect.eventSeq,
            auditSeq: seq(effect.auditSeq),
          },
  };
}

async function readAttempt(
  db: Tx | PrismaClient,
  attemptId: string,
): Promise<M4aAttemptRecord | null> {
  const row = await db.m4aAttempt.findUnique({ where: { attemptId }, include: ATTEMPT_INCLUDE });
  return row === null ? null : toAttempt(row);
}

async function readSlotHead(
  db: Tx | PrismaClient,
  targetEpoch: number,
  slot: string,
): Promise<M4aSlotHead | null> {
  const row = await db.m4aAttempt.findFirst({
    where: { targetEpoch, slot },
    orderBy: { generation: 'desc' },
    select: { attemptId: true, generation: true, releases: { select: { attemptId: true } } },
  });
  return row === null
    ? null
    : { attemptId: row.attemptId, generation: row.generation, released: row.releases.length > 0 };
}

/** The transition of the send that an outcome follows; the rules record no outcome without one. */
function dispatchOf(attempt: M4aAttemptRecord): NonNullable<M4aAttemptRecord['dispatch']> {
  if (attempt.dispatch === null) {
    throw new StoreError('An outcome follows the claim or the abandonment of the send.');
  }
  return attempt.dispatch;
}

/**
 * The rules of the M4a store inside a transaction the caller holds. `clock` is the control plane's trusted clock: the
 * rules read it after their locks, and every time they decide on or record is that reading.
 */
export function prismaM4aUnit(tx: Tx, audit: PrismaM4aAuditor, clock: M4aClock): M4aUnit {
  return {
    now: () => clock(),
    async lockKey(key) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${M4A_KEY_LOCK_NAMESPACE}::int, hashtext(${key}))`;
    },
    async lockRun(runId) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${RUN_LOCK_NAMESPACE}::int, hashtext(${runId}))`;
      const run = await tx.run.findUnique({ where: { id: runId }, select: { id: true } });
      if (run === null) {
        throw new NotFoundError(`There is no run ${runId}.`);
      }
    },
    async run(runId): Promise<M4aRunRow | null> {
      // Read under the advisory lock of the run (`lockRun`), which the run store takes in every transaction that changes
      // its holder, state, lease or fence (a claim, a renewal, a takeover, a finish): none of them can change between this
      // read and the commit of this write.
      const row = await tx.run.findUnique({
        where: { id: runId },
        select: {
          workflowKey: true,
          planHash: true,
          state: true,
          workerId: true,
          leaseExpiresAt: true,
          fence: true,
          cancelRequestedAt: true,
        },
      });
      return row === null
        ? null
        : {
            workflowKey: row.workflowKey,
            planHash: row.planHash,
            state: row.state,
            workerId: row.workerId,
            leaseExpiresAt: row.leaseExpiresAt === null ? null : ms(row.leaseExpiresAt),
            fence: row.fence,
            cancelRequestedAt: row.cancelRequestedAt === null ? null : ms(row.cancelRequestedAt),
          };
    },
    async lockSlot(targetEpoch, slot) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${M4A_SLOT_LOCK_NAMESPACE}::int, hashtext(${m4aSlotLockName(targetEpoch, slot)}))`;
    },
    async keyOwner(key): Promise<M4aKeyOwner | null> {
      const row = await tx.m4aIdempotencyKey.findUnique({ where: { idempotencyKey: key } });
      if (row === null) {
        return null;
      }
      const kind = KEY_KINDS.find((candidate) => candidate === row.kind);
      if (kind === undefined) {
        throw new StoreError(`The idempotency key ${key} has an owner of no known kind.`);
      }
      return { kind, digest: row.requestDigest, runId: row.runId };
    },
    async insertKey(key, owner) {
      await tx.m4aIdempotencyKey.create({
        data: {
          idempotencyKey: key,
          kind: owner.kind,
          runId: owner.runId,
          requestDigest: owner.digest,
        },
      });
    },
    async request(runId) {
      const row = await tx.m4aRequest.findUnique({ where: { runId } });
      return row === null ? null : toRequest(row);
    },
    async requestByAttempt(attemptId) {
      const row = await tx.m4aRequest.findUnique({ where: { attemptId } });
      return row === null ? null : toRequest(row);
    },
    async requestByApproval(approvalId) {
      const row = await tx.m4aRequest.findUnique({ where: { approvalId } });
      return row === null ? null : toRequest(row);
    },
    async rollbacksOf(sourceAttemptId) {
      const rows = await tx.m4aRequest.findMany({
        where: { rollbackOfAttemptId: sourceAttemptId },
        orderBy: { auditSeq: 'asc' },
      });
      return rows.map(toRequest);
    },
    async decision(runId) {
      const row = await tx.m4aDecision.findUnique({ where: { runId } });
      return row === null ? null : toDecision(row);
    },
    revocation: (approvalId) => readRevocation(tx, approvalId),
    attempt: (attemptId) => readAttempt(tx, attemptId),
    slotHead: (targetEpoch, slot) => readSlotHead(tx, targetEpoch, slot),
    async observation(observationId) {
      const row = await tx.m4aObservation.findUnique({ where: { observationId } });
      return row === null ? null : toObservation(row);
    },
    async observationsOf(attemptId) {
      const rows = await tx.m4aObservation.findMany({
        where: { attemptId },
        orderBy: { eventSeq: 'asc' },
      });
      return rows.map(toObservation);
    },
    async lastSlotSeq(targetEpoch, slot) {
      const last = await tx.m4aObservation.aggregate({
        where: { targetEpoch, slot },
        _max: { slotSeq: true },
      });
      return last._max.slotSeq ?? 0;
    },
    async observationAt(targetEpoch, slot, slotSeq) {
      const row = await tx.m4aObservation.findFirst({ where: { targetEpoch, slot, slotSeq } });
      return row === null ? null : toObservation(row);
    },
    async newerObservation(observation, slot) {
      // Any other look at the physical slot recorded after it (its place, numbered under the slot lock) or made no
      // earlier than it (a late record of an older look does not become the latest one).
      const newer = await tx.m4aObservation.findFirst({
        where: {
          targetEpoch: observation.targetEpoch,
          slot,
          observationId: { not: observation.observationId },
          OR: [
            { slotSeq: { gt: observation.slotSeq } },
            { observedAt: { gte: at(observation.observedAt) } },
          ],
        },
        select: { observationId: true },
      });
      return newer !== null;
    },
    async latestObservedAt(targetEpoch, slot) {
      const latest = await tx.m4aObservation.aggregate({
        where: { targetEpoch, slot },
        _max: { observedAt: true },
      });
      return latest._max.observedAt === null ? null : latest._max.observedAt.getTime();
    },
    async resolutionTaken(resolutionId) {
      return (
        (await tx.m4aResolution.findUnique({
          where: { resolutionId },
          select: { attemptId: true },
        })) !== null
      );
    },
    async evidence(evidenceId) {
      const row = await tx.m4aEvidence.findUnique({ where: { evidenceId } });
      return row === null ? null : toEvidence(row);
    },
    async evidenceUsed(evidenceId) {
      return (
        (await tx.m4aResolution.findUnique({
          where: { evidenceId },
          select: { attemptId: true },
        })) !== null
      );
    },
    async emit(runId, time, type, data) {
      const last = await tx.runEvent.aggregate({ where: { runId }, _max: { seq: true } });
      const next = (last._max.seq ?? 0) + 1;
      // The JSON `null` has to be said so, or Prisma would store nothing (the run's own events may carry it).
      const value = data === null ? Prisma.JsonNull : (data as Prisma.InputJsonValue);
      await tx.runEvent.create({ data: { runId, seq: next, at: at(time), type, data: value } });
      return next;
    },
    async audit(fact) {
      // The chain's own lock (the auditor takes it again): from here to the commit nobody else appends, so the event the
      // auditor answers with must be exactly the one new event, of this fact's object and a success. An auditor that wrote
      // nothing, or answers with an older number, fails the transaction: no record or event names an entry that is not it.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${AUDIT_LOCK_KEY})`;
      const before = (await tx.auditEvent.aggregate({ _max: { seq: true } }))._max.seq ?? 0n;
      const written = await audit(fact, tx);
      const last = await tx.auditEvent.findFirst({
        orderBy: { seq: 'desc' },
        select: { seq: true, outcome: true, objectType: true, objectId: true },
      });
      if (
        written !== before + 1n ||
        last?.seq !== written ||
        last.outcome !== 'success' ||
        last.objectType !== fact.object.type ||
        last.objectId !== fact.object.id
      ) {
        throw new StoreError('The strict audit of an M4a record names no event it wrote.');
      }
      return seq(written);
    },
    async insertRequest(record) {
      await tx.m4aRequest.create({
        data: {
          runId: record.runId,
          idempotencyKey: record.idempotencyKey,
          keyKind: 'request',
          requestDigest: record.requestDigest,
          direction: record.direction,
          action: record.plan.action,
          workflowKey: record.plan.workflowKey,
          mode: record.plan.mode,
          planHash: record.plan.planHash,
          envelopeHash: record.plan.binding.envelopeHash,
          approvalId: record.approvalId,
          attemptId: record.attemptId,
          rollbackOfRunId: record.rollbackOfRunId,
          rollbackOfAttemptId: record.rollbackOfAttemptId,
          sourceOutcome: record.rollbackOfAttemptId === null ? null : 'succeeded',
          targetAlias: record.plan.targetAlias,
          targetEpoch: record.targetEpoch,
          slot: record.slot,
          notBefore: new Date(record.plan.binding.notBefore),
          notAfter: new Date(record.plan.binding.notAfter),
          evidenceExpiresAt: new Date(record.plan.binding.evidenceExpiresAt),
          plan: record.plan,
          requestedById: record.requestedBy?.id ?? null,
          requestedByName: record.requestedBy?.name ?? null,
          requestedAt: at(record.requestedAt),
          auditSeq: BigInt(record.auditSeq),
        },
      });
    },
    async insertDecision(record) {
      const request = await tx.m4aRequest.findUniqueOrThrow({ where: { runId: record.runId } });
      await tx.m4aDecision.create({
        data: {
          approvalId: record.approvalId,
          runId: record.runId,
          idempotencyKey: record.idempotencyKey,
          keyKind: 'decision',
          requestDigest: record.requestDigest,
          decision: record.decision,
          planHash: record.planHash,
          envelopeHash: record.envelopeHash,
          notAfter: request.notAfter,
          evidenceExpiresAt: request.evidenceExpiresAt,
          decidedById: record.decidedBy.id,
          decidedByName: record.decidedBy.name,
          selfApproval: record.selfApproval,
          stepUp: record.stepUp,
          decidedAt: at(record.decidedAt),
          validUntil: record.validUntil === null ? null : at(record.validUntil),
          eventSeq: record.eventSeq,
          auditSeq: BigInt(record.auditSeq),
        },
      });
    },
    async insertRevocation(record) {
      const decision = await tx.m4aDecision.findUniqueOrThrow({
        where: { approvalId: record.approvalId },
      });
      await tx.m4aRevocation.create({
        data: {
          approvalId: record.approvalId,
          runId: record.runId,
          decision: decision.decision,
          decidedAt: decision.decidedAt,
          idempotencyKey: record.idempotencyKey,
          keyKind: 'revocation',
          requestDigest: record.requestDigest,
          requestedById: record.requestedBy.id,
          requestedByName: record.requestedBy.name,
          requestedAt: at(record.requestedAt),
          eventSeq: record.eventSeq,
          auditSeq: BigInt(record.auditSeq),
        },
      });
    },
    async insertRevocationEffect(revocation, effect) {
      await tx.m4aRevocationEffect.create({
        data: {
          approvalId: revocation.approvalId,
          runId: revocation.runId,
          receiverSeq: effect.receiverSeq,
          effectiveAt: at(effect.effectiveAt),
          recordedAt: at(effect.recordedAt),
          eventSeq: effect.eventSeq,
          auditSeq: BigInt(effect.auditSeq),
        },
      });
    },
    async insertAttempt(record, decision) {
      if (decision.validUntil === null) {
        throw new StoreError('Only a granted approval is reserved.');
      }
      await tx.m4aAttempt.create({
        data: {
          attemptId: record.attemptId,
          runId: record.runId,
          approvalId: record.approvalId,
          direction: record.direction,
          rollbackOfAttemptId: record.rollbackOfAttemptId,
          targetEpoch: record.targetEpoch,
          slot: record.slot,
          decision: decision.decision,
          decidedAt: at(decision.decidedAt),
          validUntil: at(decision.validUntil),
          generation: record.generation,
          previousGeneration: record.generation > 1 ? record.generation - 1 : null,
          reservedAt: at(record.reservedAt),
          reservedById: record.reservedBy?.id ?? null,
          reservedByName: record.reservedBy?.name ?? null,
          eventSeq: record.eventSeq,
          auditSeq: BigInt(record.auditSeq),
        },
      });
    },
    async insertDispatch(attempt, request, dispatch) {
      await tx.m4aDispatch.create({
        data: {
          attemptId: attempt.attemptId,
          runId: attempt.runId,
          reservedAt: at(attempt.reservedAt),
          kind: dispatch.kind,
          at: at(dispatch.at),
          envelopeHash: request.plan.binding.envelopeHash,
          fence: dispatch.fence,
          eventSeq: dispatch.eventSeq,
          claimDigest: dispatch.claimDigest,
        },
      });
    },
    async insertSendResult(attempt, result) {
      const dispatch = dispatchOf(attempt);
      if (dispatch.kind !== 'claimed' || dispatch.claimDigest === null) {
        throw new StoreError('A send result follows a claim with a digest.');
      }
      // Its key to the claim's row binds it to exactly that attempt, run, fence, digest and time.
      await tx.m4aSendResult.create({
        data: {
          attemptId: attempt.attemptId,
          runId: attempt.runId,
          fence: result.fence,
          claimDigest: dispatch.claimDigest,
          dispatchedAt: at(dispatch.at),
          answer:
            result.answer === null ? Prisma.JsonNull : (result.answer as Prisma.InputJsonValue),
          recordedAt: at(result.recordedAt),
        },
      });
    },
    async insertObservation(record, slot) {
      await tx.m4aObservation.create({
        data: {
          observationId: record.observationId,
          runId: record.runId,
          attemptId: record.attemptId,
          purpose: record.purpose,
          observedAt: at(record.observedAt),
          targetAlias: record.targetAlias,
          targetEpoch: record.targetEpoch,
          accessRevision: record.accessRevision,
          destinationRevision: record.destinationRevision,
          slotFinding: record.slot,
          ownerAttemptId: record.ownerAttemptId,
          unrelatedEntries: record.unrelatedEntries,
          noLateWriter: record.noLateWriter,
          ledger: record.ledger,
          eventSeq: record.eventSeq,
          slot,
          slotSeq: record.slotSeq,
          previousSlotSeq: record.slotSeq > 1 ? record.slotSeq - 1 : null,
        },
      });
    },
    async insertEvidence(record) {
      await tx.m4aEvidence.create({
        data: {
          evidenceId: record.evidenceId,
          runId: record.runId,
          attemptId: record.attemptId,
          observationId: record.observationId,
          // The values the rules checked, written as given: the CHECK of the table holds each one true.
          senderAccounted: record.accounted.sender,
          queuedDeliveryAccounted: record.accounted.queuedDelivery,
          receiverAccounted: record.accounted.receiver,
          noEffectProven: record.accounted.noEffect,
          noRemainingWriterProven: record.accounted.noRemainingWriter,
          slotOwnershipConfirmed: record.accounted.slotOwnership,
          slotRevisionConfirmed: record.accounted.slotRevision,
          recordedAt: at(record.recordedAt),
        },
      });
    },
    async insertOutcome(attempt, outcome, release) {
      // The outcome first: its key to the release is checked at the commit, the release's key to it at once.
      await tx.m4aOutcome.create({
        data: {
          attemptId: attempt.attemptId,
          runId: attempt.runId,
          direction: attempt.direction,
          outcome: outcome.outcome,
          failure: outcome.failure,
          uncertainty: outcome.uncertainty,
          openSlotAbsent: outcome.unverified.includes('slot_absent'),
          openUnrelatedEntries: outcome.unverified.includes('unrelated_entries_unchanged'),
          openGuardRetained: outcome.unverified.includes('guard_retained'),
          dispatchKind: dispatchOf(attempt).kind,
          dispatchAt: at(dispatchOf(attempt).at),
          // The receiver's terminal answer, bound to this attempt (its key), the envelope of its request (a key to it)
          // and the effect of its direction (a CHECK of the migration).
          admittedAt: outcome.terminal === null ? null : at(outcome.terminal.admission.admittedAt),
          admissionReceiverSeq: outcome.terminal?.admission.receiverSeq ?? null,
          terminalEnvelopeHash: outcome.terminal?.envelopeHash ?? null,
          terminalEffect: outcome.terminal?.effect ?? null,
          terminalReplayed: outcome.terminal?.replayed ?? null,
          verifiedByObservationId: outcome.verifiedByObservationId,
          confirmationEnvelopeHash: outcome.confirmation?.envelopeHash ?? null,
          confirmationReceiverSeq: outcome.confirmation?.receiverSeq ?? null,
          confirmationRefusal:
            outcome.confirmation === null
              ? Prisma.DbNull
              : {
                  cause: outcome.confirmation.refusal.cause,
                  code: outcome.confirmation.refusal.code,
                  reason: outcome.confirmation.refusal.reason,
                  staleReasons: [...outcome.confirmation.refusal.staleReasons],
                  checks: [...outcome.confirmation.refusal.checks],
                  attemptId: outcome.confirmation.refusal.attemptId,
                },
          confirmationReplayed: outcome.confirmation?.replayed ?? null,
          // The create that a performed (or partly performed) removal removed: at most one per create.
          removalOfAttemptId:
            outcome.outcome === 'rolled_back' || outcome.outcome === 'rollback_partial'
              ? attempt.rollbackOfAttemptId
              : null,
          guard: outcome.guard,
          releaseKind: release === null ? null : 'outcome',
          resolvedAt: at(outcome.resolvedAt),
          eventSeq: outcome.eventSeq,
          auditSeq: BigInt(outcome.auditSeq),
        },
      });
      if (release !== null) {
        await tx.m4aGuardRelease.create({
          data: {
            attemptId: attempt.attemptId,
            targetEpoch: attempt.targetEpoch,
            slot: attempt.slot,
            generation: attempt.generation,
            kind: 'outcome',
            outcomeGuard: 'released',
            resolutionKind: null,
            releasedAt: at(release.releasedAt),
          },
        });
      }
    },
    async insertResolution(attempt, resolution, release) {
      await tx.m4aResolution.create({
        data: {
          attemptId: attempt.attemptId,
          resolutionId: resolution.resolutionId,
          runId: attempt.runId,
          kind: resolution.kind,
          outcome: 'lost',
          evidenceId: resolution.evidenceId,
          observationId: resolution.observationId,
          idempotencyKey: resolution.idempotencyKey,
          keyKind: 'resolution',
          requestDigest: resolution.requestDigest,
          resolvedById: resolution.resolvedBy.id,
          resolvedByName: resolution.resolvedBy.name,
          stepUp: true,
          releaseKind: 'resolution',
          resolvedAt: at(resolution.resolvedAt),
          eventSeq: resolution.eventSeq,
          auditSeq: BigInt(resolution.auditSeq),
        },
      });
      await tx.m4aGuardRelease.create({
        data: {
          attemptId: attempt.attemptId,
          targetEpoch: attempt.targetEpoch,
          slot: attempt.slot,
          generation: attempt.generation,
          kind: 'resolution',
          outcomeGuard: null,
          resolutionKind: 'proven_no_effect',
          releasedAt: at(release.releasedAt),
        },
      });
    },
  };
}

const TRANSACTION = {
  maxWait: 10_000,
  timeout: 30_000,
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
} as const;

/**
 * How a transaction ended, as far as this process can tell (slice 4c.2): what a hold of the installation is let go on.
 * `unknown`: the client failed after it asked for the COMMIT, which the server may have applied, or may still apply.
 */
export type M4aTransactionEnd = 'committed' | 'rolled_back' | 'unknown';

/**
 * Runs a transaction whose callback calls `committing` as the last thing before it returns (the client asks for the
 * COMMIT only then), and tells `ended` how it ended: `committed` when it resolved; `rolled_back` when it failed before
 * `committing` (no COMMIT was asked for: the server rolls it back, or never began it); `unknown` when it failed after
 * (the client's error says nothing of the COMMIT). The value or the error is the transaction's own.
 */
export async function m4aTrackEnd<T>(
  run: (committing: () => void) => Promise<T>,
  ended?: (end: M4aTransactionEnd) => void,
): Promise<T> {
  const commit = { asked: false };
  let result: T;
  try {
    result = await run(() => {
      commit.asked = true;
    });
  } catch (error) {
    ended?.(commit.asked ? 'unknown' : 'rolled_back');
    throw error;
  }
  ended?.('committed');
  return result;
}

/** A unique key refused a row: the write did not commit (its statement failed inside the transaction). */
const isUniqueViolation = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

/**
 * The M4a records over PostgreSQL as the product may reach them (slice 4a): the reads and the send's own commits (the
 * claim, the abandonment, the winner's send result). None of them moves a run or its guard, so none is a way around the
 * orchestration (`PrismaM4aOrchestrationStore`). The record-only writers of PR 3 that would leave the run behind, and the
 * writer of an observation with findings the caller gives (slice 4b), are not here: they are only the tests'
 * (`m4a-records.test.support.ts`).
 */
export class PrismaM4aRecords implements M4aExecutionRecords {
  /**
   * `clock` is the control plane's trusted clock (the engine's worker clock port), read by the rules inside each write
   * after its locks: no time a caller took before the write waited is decided on or recorded.
   */
  constructor(
    protected readonly client: PrismaClient,
    protected readonly audit: PrismaM4aAuditor,
    protected readonly hooks: M4aStoreHooks = {},
    protected readonly clock: M4aClock = Date.now,
  ) {}

  /**
   * The connection that is about to write says whether the server it writes to flushes at all. There is no option to
   * skip it: a test stand whose embedded PostgreSQL runs with `fsync` off subclasses the store (test code only).
   */
  protected async assertDurable(tx: Tx): Promise<void> {
    const [setting] = await tx.$queryRaw<{ v: string }[]>`SELECT current_setting('fsync') AS v`;
    if (setting?.v !== 'on') {
      throw new M4aDurabilityError();
    }
  }

  protected write<T>(
    operation: string,
    ids: { readonly runId: string | null; readonly attemptId: string | null },
    body: (u: M4aUnit) => Promise<T>,
  ): Promise<T> {
    return this.transact(operation, ids, (tx) => body(prismaM4aUnit(tx, this.audit, this.clock)));
  }

  /**
   * One durable write: a READ COMMITTED transaction on a connection that says `fsync` is on, with a local
   * `synchronous_commit` of `on`, whose failure is a refusal of the store or `M4aCommitUnknownError`. The M4a
   * orchestration (slice 4) runs its transactions through it too.
   */
  protected transact<T>(
    operation: string,
    ids: { readonly runId: string | null; readonly attemptId: string | null },
    body: (tx: Tx) => Promise<T>,
    ended?: (end: M4aTransactionEnd) => void,
  ): Promise<T> {
    return m4aGuardedWrite(
      operation,
      ids,
      () =>
        m4aTrackEnd(
          (committing) =>
            this.client.$transaction(async (tx) => {
              await this.assertDurable(tx);
              await tx.$executeRaw`SET LOCAL synchronous_commit TO on`;
              let result: T;
              try {
                result = await body(tx);
              } catch (error) {
                // Two writers that checked at the same time meet at a unique key (an approval or a resolution ID used
                // by another run): the statement failed, so this transaction rolls back and nothing was written.
                if (isUniqueViolation(error)) {
                  throw new StateConflictError(
                    `The ${operation} conflicts with a record written meanwhile: nothing was written.`,
                  );
                }
                throw error;
              }
              await this.hooks.beforeCommit?.(operation);
              // The last moment before the client asks for the COMMIT.
              committing();
              return result;
            }, TRANSACTION),
          ended,
        ),
      this.hooks.afterCommit,
    );
  }

  // A claim or an abandonment is its own transaction, which has committed when `write` resolves; only then does the
  // staged transition become `claimed` or `abandoned` (an answer lost after the commit is `M4aCommitUnknownError`).
  async claimDispatch(given: M4aDispatchClaimRequest): Promise<M4aDispatchClaim> {
    const input = m4aSnapshot(given);
    const ids = { runId: input.runId, attemptId: input.attemptId };
    // The token is made here, for this one call: the claim keeps only its digest, and the token leaves the store only in
    // the answer after the commit. A call whose commit is unknown never has it.
    const sendToken = randomUUID();
    const stage = await this.write('claimDispatch', ids, (u) =>
      m4aStageDispatch(u, input, 'claimed', sendToken),
    );
    return stage === 'staged' ? { kind: 'claimed', sendToken } : { kind: stage };
  }

  async abandonDispatch(given: M4aDispatchClaimRequest): Promise<M4aDispatchAbandon> {
    const input = m4aSnapshot(given);
    const ids = { runId: input.runId, attemptId: input.attemptId };
    const stage = await this.write('abandonDispatch', ids, (u) =>
      m4aStageDispatch(u, input, 'abandoned', null),
    );
    if (stage === 'approval_unusable' || stage === 'cancel_pending') {
      // Never: giving a send up needs no usable approval, and a pending cancel is what it carries out.
      throw new StoreError('An abandonment does not depend on the approval or on a cancel.');
    }
    return { kind: stage === 'staged' ? 'abandoned' : stage };
  }

  async recordSendResult(given: NewM4aSendResult): Promise<M4aSendResultWrite> {
    const input = m4aSnapshot(given);
    const ids = { runId: input.runId, attemptId: input.attemptId };
    const stage = await this.write('recordSendResult', ids, (u) => m4aRecordSendResult(u, input));
    return stage === 'not_owner'
      ? { kind: 'not_owner' }
      : { kind: 'recorded', replayed: stage === 'replayed' };
  }

  // An observation is written only through the orchestration's `recordHeldObservation` (slice 4b): sealed by the trusted
  // receiver adapter, under a live hold. The writer with findings the caller gives is the tests' alone.

  // The reads take the canonical form of an identifier only, as the writes do: PostgreSQL compares UUIDs without case,
  // so another spelling would find the record and fold the identity.

  async getRequest(runId: string): Promise<M4aRequestRecord | null> {
    m4aAssertId(runId, 'The run ID');
    const row = await this.client.m4aRequest.findUnique({ where: { runId } });
    return row === null ? null : toRequest(row);
  }

  async findRequest(idempotencyKey: string): Promise<M4aRequestRecord | null> {
    m4aAssertId(idempotencyKey, 'The idempotency key');
    const row = await this.client.m4aRequest.findUnique({ where: { idempotencyKey } });
    return row === null ? null : toRequest(row);
  }

  async getDecision(runId: string): Promise<M4aDecisionRecord | null> {
    m4aAssertId(runId, 'The run ID');
    const row = await this.client.m4aDecision.findUnique({ where: { runId } });
    return row === null ? null : toDecision(row);
  }

  async getRevocation(approvalId: string): Promise<M4aRevocationRecord | null> {
    m4aAssertId(approvalId, 'The approval ID');
    return readRevocation(this.client, approvalId);
  }

  async getAttempt(attemptId: string): Promise<M4aAttemptRecord | null> {
    m4aAssertId(attemptId, 'The attempt ID');
    return readAttempt(this.client, attemptId);
  }

  async listObservations(runId: string): Promise<readonly M4aObservationRecord[]> {
    m4aAssertId(runId, 'The run ID');
    const rows = await this.client.m4aObservation.findMany({
      where: { runId },
      orderBy: { eventSeq: 'asc' },
    });
    return rows.map(toObservation);
  }

  async getObservation(observationId: string): Promise<M4aObservationRecord | null> {
    m4aAssertId(observationId, 'The observation ID');
    const row = await this.client.m4aObservation.findUnique({ where: { observationId } });
    return row === null ? null : toObservation(row);
  }

  async getEvidence(evidenceId: string): Promise<M4aEvidenceRecord | null> {
    m4aAssertId(evidenceId, 'The evidence ID');
    const row = await this.client.m4aEvidence.findUnique({ where: { evidenceId } });
    return row === null ? null : toEvidence(row);
  }

  slotHead(targetEpoch: number, slot: string): Promise<M4aSlotHead | null> {
    return readSlotHead(this.client, targetEpoch, slot);
  }
}
