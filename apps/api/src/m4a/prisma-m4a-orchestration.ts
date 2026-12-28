// The M4a orchestration over PostgreSQL (ADR 0057, Delivery slice 4a): the engine's transactions (`m4aRequestRun`,
// `m4aDecide`, `m4aClaimNext`, `m4aReserveForExecution`, `m4aSettle`, `m4aCancel`, and of slice 4b the holder's read
// `m4aReadExecution` and its writer of a sealed observation `m4aRecordHeldObservation`, of slice 4c.1 the revocation
// `m4aRequestRevoke` and `m4aRecordRevocationAck`, of slice 4c.2 the owner's read of a lost attempt `m4aReadLost`,
// the evidence of no effect `m4aRecordNoEffectEvidence` and the resolution `m4aResolve`) over one durable transaction
// each, in which the rows of the run store (`runs`, `run_steps`, `run_events`, `resource_locks`) and the M4a records
// with their strict audit change together or not at all. The locks are the run store's and the records' own advisory locks, in their
// order: the run, the idempotency key, the slot, the resources of the plan, each before the first audit entry; a person's
// transaction then reads the rows of its session and its user `FOR SHARE` (a sign-out, a revocation, a change of role or
// credential epoch waits for it, and it for them) and the store's clock after that.
//
// It is built on `PrismaM4aRecords`: the product reaches no record-only writer that would leave the run behind. The
// auditor is fixed (`m4aStrictAuditor` over the API's audit service), and the plan of a request is the server's planner's
// (`M4aRunPlanner`, from `@swellwright/steps`), never a caller's. The one product entry is `createPrismaM4aOrchestration`:
// the class has a protected constructor, so only a subclass passes another planner (the tests' own), and the unit of a
// transaction is not exported. Whatever the auditor, the records' unit accepts an audit number only for the event it
// has just seen appended for the fact's object (`prismaM4aUnit`): a number that wrote nothing commits nothing. Nothing
// in the product constructs it yet: there is no M4a executor, no route and no UI (slices 4b, 4c).

import {
  LockLostError,
  M4A_AUDIT_ACTIONS,
  m4aAuthorityContext,
  m4aCancel,
  m4aClaimNext,
  m4aDecide,
  m4aOneTime,
  m4aReadExecution,
  m4aReadLost,
  m4aRecordHeldObservation,
  m4aRecordNoEffectEvidence,
  m4aRecordRevocationAck,
  m4aRequestRevoke,
  m4aRequestRun,
  m4aReserveForExecution,
  m4aResolve,
  m4aSettle,
  m4aSnapshot,
  type JsonValue,
  type M4aAttemptRecord,
  type M4aInstallationHold,
  type M4aLostRead,
  type M4aLostReadInput,
  type M4aNoEffectEvidenceInput,
  type M4aNoEffectEvidenceWrite,
  type M4aResolveInput,
  type M4aRevocationAckInput,
  type M4aRevocationRecord,
  type M4aRevokeInput,
  type M4aCancelInput,
  type M4aCancelResult,
  type M4aClaimInput,
  type M4aClaimResult,
  type M4aClock,
  type M4aDecideInput,
  type M4aDecideWrite,
  type M4aExecutionRead,
  type M4aExecutionReadInput,
  type M4aHeldObservationInput,
  type M4aObservationRecord,
  type M4aOrchestrationStore,
  type M4aWrite,
  type M4aRequestContext,
  type M4aReservation,
  type M4aReserveInput,
  type M4aRunPatch,
  type M4aRunPlanner,
  type M4aRunRequestInput,
  type M4aRunUnit,
  type M4aRunWrite,
  type M4aSessionRow,
  type M4aSettleInput,
  type M4aSettleWrite,
  type M4aStepPatch,
  type M4aStoreHooks,
} from '@swellwright/engine';
import { M4A_WORKFLOW_KEYS } from '@swellwright/contracts';
import { Prisma, type Database } from '@swellwright/db';
import {
  m4aRunPlanner,
  type M4aPlannerConfig,
  type M4aPlanningFactsSource,
} from '@swellwright/steps';

import type { AuditService } from '../audit/audit.service.js';
import { RUN_LOCK_NAMESPACE, lockResourceKeys, toRun, toStep } from '../engine/prisma-run-store.js';
import { PrismaM4aRecords, prismaM4aUnit, type PrismaM4aAuditor } from './prisma-m4a-store.js';

type Tx = Prisma.TransactionClient;

const at = (ms: number): Date => new Date(ms);
const orNull = (ms: number | null | undefined): Date | null | undefined =>
  ms === undefined ? undefined : ms === null ? null : at(ms);
const toInput = (value: JsonValue): Prisma.InputJsonValue | typeof Prisma.JsonNull =>
  value ?? Prisma.JsonNull;

/**
 * The strict auditor of the M4a records and transactions: each fact becomes the audit action of its kind
 * (`M4A_AUDIT_ACTIONS`), with the object the database binds the record to, the outcome `success`, and the request ID and
 * address of the person's request when the transaction names them (absent for what the system does on its own). A
 * failure of the audit fails the transaction: nothing of it commits.
 */
function m4aStrictAuditor(audit: AuditService): PrismaM4aAuditor {
  return (fact, tx) =>
    audit.recordSequenced(
      {
        // An action of the public catalogue, one per kind of fact (`M4A_AUDIT_ACTIONS`).
        action: M4A_AUDIT_ACTIONS[fact.kind],
        outcome: 'success',
        actor: fact.actor,
        object: fact.object,
        details: {
          ...fact.details,
          run_id: fact.runId,
          attempt_id: fact.attemptId,
          approval_id: fact.approvalId,
        },
        meta: {
          ip: fact.context?.ip ?? undefined,
          requestId: fact.context?.requestId ?? undefined,
        },
      },
      tx,
    );
}

function runData(patch: M4aRunPatch): Prisma.RunUpdateInput {
  const data: Prisma.RunUpdateInput = {};
  if (patch.state !== undefined) {
    data.state = patch.state;
  }
  if (patch.workerId !== undefined) {
    data.workerId = patch.workerId;
  }
  if (patch.fence !== undefined) {
    data.fence = patch.fence;
  }
  if (patch.waiting !== undefined) {
    data.waiting = patch.waiting;
  }
  const times = {
    startedAt: orNull(patch.startedAt),
    finishedAt: orNull(patch.finishedAt),
    cancelRequestedAt: orNull(patch.cancelRequestedAt),
    pauseRequestedAt: orNull(patch.pauseRequestedAt),
    leaseExpiresAt: orNull(patch.leaseExpiresAt),
    retryAfter: orNull(patch.retryAfter),
  };
  for (const [key, value] of Object.entries(times)) {
    if (value !== undefined) {
      Object.assign(data, { [key]: value });
    }
  }
  return data;
}

function stepData(patch: M4aStepPatch): Prisma.RunStepUpdateInput {
  return {
    ...(patch.state === undefined ? {} : { state: patch.state }),
    ...(patch.errorCode === undefined ? {} : { errorCode: patch.errorCode }),
    ...(patch.errorMessage === undefined ? {} : { errorMessage: patch.errorMessage }),
    ...(patch.finishedAt === undefined ? {} : { finishedAt: orNull(patch.finishedAt) ?? null }),
  };
}

interface SessionRow {
  readonly session_id: string;
  readonly user_id: string;
  readonly username: string;
  readonly role: string;
  readonly status: string;
  readonly stage: string;
  readonly expires_at: Date;
  readonly absolute_expires_at: Date;
  readonly elevated_until: Date | null;
  readonly session_epoch: string;
  readonly user_epoch: string;
}

/**
 * The session and its user as they are now. `FOR SHARE` on both rows: a sign-out or a revocation (a DELETE of the
 * session), a change of the user's role, status or credential epoch (an UPDATE of the user) waits for this transaction,
 * and this read waits for one that is under way, so what the transaction decides on holds until it commits.
 */
async function readSession(
  tx: Tx,
  schema: Prisma.Sql,
  sessionId: string,
): Promise<M4aSessionRow | null> {
  const rows = await tx.$queryRaw<SessionRow[]>`
    SELECT s.id::text AS session_id, u.id::text AS user_id, u.username, u.role::text AS role,
           u.status::text AS status, s.stage::text AS stage, s.expires_at, s.absolute_expires_at,
           s.elevated_until, s.credential_epoch::text AS session_epoch, u.credential_epoch::text AS user_epoch
      FROM ${schema}."sessions" s JOIN ${schema}."users" u ON u.id = s.user_id
     WHERE s.id = ${sessionId}::uuid
       FOR SHARE OF s, u`;
  const row = rows[0];
  if (row === undefined) {
    return null;
  }
  return {
    sessionId: row.session_id,
    userId: row.user_id,
    actor: { id: row.user_id, name: row.username },
    role: row.role,
    userActive: row.status === 'active',
    stage: row.stage,
    expiresAt: row.expires_at.getTime(),
    absoluteExpiresAt: row.absolute_expires_at.getTime(),
    elevatedUntil: row.elevated_until === null ? null : row.elevated_until.getTime(),
    sameEpoch: row.session_epoch === row.user_epoch,
    credentialEpoch: row.session_epoch,
  };
}

/** The records' unit and the run store's tables in one transaction the caller holds (see `prismaM4aUnit`). */
function prismaM4aRunUnit(
  tx: Tx,
  schema: Prisma.Sql,
  audit: PrismaM4aAuditor,
  clock: M4aClock,
  installation: M4aInstallationHold | null,
  held: (() => void)[],
): M4aRunUnit {
  return {
    ...prismaM4aUnit(tx, audit, clock),
    readClock: () => clock(),
    async installation() {
      if (installation === null) {
        return null;
      }
      let hold: Awaited<ReturnType<M4aInstallationHold['hold']>>;
      try {
        // Held until it is known how the transaction ended (`orchestrate`); for good when that is not known.
        hold = await installation.hold();
      } catch {
        // A source that cannot hold it now holds nothing: the transaction writes nothing on evidence.
        return null;
      }
      held.push(() => {
        hold.release();
      });
      const given = hold.installation;
      return {
        targetAlias: given.targetAlias,
        targetEpoch: given.targetEpoch,
        hostPin: given.hostPin,
        helperDigest: given.helperDigest,
        accessRevision: given.accessRevision,
        destinationRevision: given.destinationRevision,
      };
    },
    async lockRunId(runId) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${RUN_LOCK_NAMESPACE}::int, hashtext(${runId}))`;
    },
    async tryLockRun(runId) {
      const got = await tx.$queryRaw<{ locked: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(${RUN_LOCK_NAMESPACE}::int, hashtext(${runId})) AS locked`;
      return got[0]?.locked === true;
    },
    session: (sessionId) => readSession(tx, schema, sessionId),
    async runRecord(runId) {
      const row = await tx.run.findUnique({ where: { id: runId } });
      return row === null ? null : toRun(row);
    },
    async steps(runId) {
      return (await tx.runStep.findMany({ where: { runId }, orderBy: { index: 'asc' } })).map(
        toStep,
      );
    },
    async insertRun(run, steps) {
      await tx.run.create({
        data: {
          id: run.id,
          workflowKey: run.workflowKey,
          params: toInput(run.params),
          plan: run.plan as unknown as Prisma.InputJsonValue,
          planHash: run.planHash,
          state: run.state,
          risk: run.risk,
          requestedBy: run.requestedBy,
          createdAt: at(run.createdAt),
          steps: {
            create: steps.map((step) => ({
              index: step.index,
              key: step.key,
              remoteId: step.remoteId,
              input: toInput(step.input),
            })),
          },
        },
      });
    },
    async updateRun(runId, patch) {
      await tx.run.update({ where: { id: runId }, data: runData(patch) });
    },
    async updateStep(runId, index, patch) {
      await tx.runStep.update({
        where: { runId_index: { runId, index } },
        data: stepData(patch),
      });
    },
    async lockResources(run) {
      await lockResourceKeys(tx, run.plan.locks);
    },
    async verifyLocks(run, claim) {
      const keys = run.plan.locks;
      if (keys.length === 0) {
        return;
      }
      const rows = await tx.resourceLock.findMany({ where: { key: { in: [...keys] } } });
      const byKey = new Map(rows.map((row) => [row.key, row]));
      for (const key of keys) {
        const lock = byKey.get(key);
        if (lock?.runId !== claim.runId || lock.fence !== claim.fence) {
          throw new LockLostError(claim.runId, key);
        }
      }
    },
    async releaseLocks(run) {
      await tx.resourceLock.deleteMany({ where: { runId: run.id } });
    },
    async claimCandidates(now, limit) {
      const expired = { OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: at(now) } }] };
      const rows = await tx.run.findMany({
        where: {
          OR: [
            { workflowKey: M4A_WORKFLOW_KEYS.apply, state: 'queued' },
            { workflowKey: M4A_WORKFLOW_KEYS.rollback, state: 'rollback_requested' },
            { workflowKey: M4A_WORKFLOW_KEYS.apply, state: 'running', ...expired },
            { workflowKey: M4A_WORKFLOW_KEYS.rollback, state: 'rolling_back', ...expired },
          ],
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: limit,
        select: { id: true },
      });
      return rows.map((row) => row.id);
    },
  };
}

export interface PrismaM4aOrchestrationOptions {
  readonly hooks?: M4aStoreHooks;
  /** The control plane's trusted clock (the engine's worker clock port). */
  readonly clock?: M4aClock;
  /**
   * The source that holds the installation through a transaction (slice 4c.2): without one, the evidence of no effect and
   * its resolution write nothing. The product has none (`createPrismaM4aOrchestration` gives none): a durable installation
   * the transaction can lock is a prerequisite of ADR 0057, Delivery. Only a test stand passes its controlled source.
   */
  readonly installation?: M4aInstallationHold;
}

/**
 * The M4a orchestration over PostgreSQL, with the records' reads and the send's own commits of `PrismaM4aRecords`. Its
 * audit is the strict auditor over the given audit service, always; its plans are the given planner's. Not constructed
 * directly: the product builds it with `createPrismaM4aOrchestration` (the server's planner), a test with a subclass.
 */
export class PrismaM4aOrchestrationStore extends PrismaM4aRecords implements M4aOrchestrationStore {
  private readonly schema: Prisma.Sql;
  private readonly installationSource: M4aInstallationHold | null;

  protected constructor(
    database: Database,
    audit: AuditService,
    private readonly planner: M4aRunPlanner,
    options: PrismaM4aOrchestrationOptions = {},
  ) {
    super(database.client, m4aStrictAuditor(audit), options.hooks ?? {}, options.clock ?? Date.now);
    this.schema = database.schemaIdentifier;
    this.installationSource = options.installation ?? null;
  }

  private async orchestrate<T>(
    operation: string,
    ids: { readonly runId: string | null; readonly attemptId: string | null },
    context: M4aRequestContext | null,
    body: (u: M4aRunUnit) => Promise<T>,
  ): Promise<T> {
    // What the unit held of the installation is let go only once it is known how the transaction ended: after its
    // COMMIT, or after it failed before the COMMIT was asked for. When the client failed after asking for it, the COMMIT
    // may have been applied or may still be: the hold is kept for good (fail closed; a durable installation that the
    // transaction itself locks is a prerequisite of ADR 0057, Delivery).
    const held: (() => void)[] = [];
    return this.transact(
      operation,
      ids,
      (tx) =>
        body(
          m4aOneTime(
            prismaM4aRunUnit(
              tx,
              this.schema,
              this.audit,
              this.clock,
              this.installationSource,
              held,
            ),
            context,
          ),
        ),
      (end) => {
        if (end === 'unknown') {
          return;
        }
        for (const release of held.splice(0)) {
          release();
        }
      },
    );
  }

  /** The attempt ID planned for a run, for the lookup after an unknown outcome (read before the transaction). */
  private async attemptOf(runId: string): Promise<string | null> {
    const planned = await this.client.m4aRequest.findUnique({
      where: { runId },
      select: { attemptId: true },
    });
    return planned?.attemptId ?? null;
  }

  // Every transaction copies its input here, when it is called, before it waits for a connection or a lock.

  requestRun(given: M4aRunRequestInput): Promise<M4aRunWrite> {
    const input = m4aSnapshot(given);
    return this.orchestrate(
      'requestRun',
      { runId: input.ids.runId, attemptId: input.ids.attemptId },
      m4aAuthorityContext(input.authority),
      (u) => m4aRequestRun(u, input, this.planner),
    );
  }

  decide(given: M4aDecideInput): Promise<M4aDecideWrite> {
    const input = m4aSnapshot(given);
    return this.orchestrate(
      'decide',
      { runId: input.runId, attemptId: null },
      m4aAuthorityContext(input.authority),
      (u) => m4aDecide(u, input),
    );
  }

  claimNextM4a(given: M4aClaimInput): Promise<M4aClaimResult | null> {
    const input = m4aSnapshot(given);
    return this.orchestrate('claimNextM4a', { runId: null, attemptId: null }, null, (u) =>
      m4aClaimNext(u, input),
    );
  }

  async reserveForExecution(given: M4aReserveInput): Promise<M4aReservation> {
    const input = m4aSnapshot(given);
    const attemptId = await this.attemptOf(input.claim.runId);
    return this.orchestrate(
      'reserveForExecution',
      { runId: input.claim.runId, attemptId },
      null,
      (u) => m4aReserveForExecution(u, input),
    );
  }

  settle(given: M4aSettleInput): Promise<M4aSettleWrite> {
    const input = m4aSnapshot(given);
    return this.orchestrate(
      'settle',
      { runId: input.claim.runId, attemptId: input.outcome.attemptId },
      null,
      (u) => m4aSettle(u, input),
    );
  }

  async cancel(given: M4aCancelInput): Promise<M4aCancelResult> {
    const input = m4aSnapshot(given);
    const attemptId = await this.attemptOf(input.runId);
    return this.orchestrate(
      'cancel',
      { runId: input.runId, attemptId },
      m4aAuthorityContext(input.authority),
      (u) => m4aCancel(u, input),
    );
  }

  async readExecution(given: M4aExecutionReadInput): Promise<M4aExecutionRead> {
    const input = m4aSnapshot(given);
    const attemptId = await this.attemptOf(input.claim.runId);
    return this.orchestrate('readExecution', { runId: input.claim.runId, attemptId }, null, (u) =>
      m4aReadExecution(u, input),
    );
  }

  async recordHeldObservation(
    given: M4aHeldObservationInput,
  ): Promise<M4aWrite<M4aObservationRecord>> {
    const input = m4aSnapshot(given);
    const attemptId = await this.attemptOf(input.claim.runId);
    return this.orchestrate(
      'recordHeldObservation',
      { runId: input.claim.runId, attemptId },
      null,
      (u) => m4aRecordHeldObservation(u, input),
    );
  }

  async requestRevoke(given: M4aRevokeInput): Promise<M4aWrite<M4aRevocationRecord>> {
    const input = m4aSnapshot(given);
    const attemptId = await this.attemptOf(input.runId);
    return this.orchestrate(
      'requestRevoke',
      { runId: input.runId, attemptId },
      m4aAuthorityContext(input.authority),
      (u) => m4aRequestRevoke(u, input),
    );
  }

  async recordRevocationAck(given: M4aRevocationAckInput): Promise<M4aWrite<M4aRevocationRecord>> {
    const input = m4aSnapshot(given);
    // The run the acknowledgement names, for the lookup after an unknown outcome: the transaction checks it under its
    // lock, after the seal (a value that is not an identifier is refused there, before a lock is taken).
    const named: unknown = (input.ack as { readonly runId?: unknown } | null | undefined)?.runId;
    const runId = typeof named === 'string' && M4A_ID.test(named) ? named : null;
    const attemptId = runId === null ? null : await this.attemptOf(runId);
    return this.orchestrate('recordRevocationAck', { runId, attemptId }, null, (u) =>
      m4aRecordRevocationAck(u, input),
    );
  }

  async recordNoEffectEvidence(given: M4aNoEffectEvidenceInput): Promise<M4aNoEffectEvidenceWrite> {
    const input = m4aSnapshot(given);
    // The run the evidence names, for the lookup after an unknown outcome: the transaction checks it under its lock,
    // after the seal.
    const named: unknown = (input.evidence as { readonly runId?: unknown } | null | undefined)
      ?.runId;
    const runId = typeof named === 'string' && M4A_ID.test(named) ? named : null;
    const attemptId = runId === null ? null : await this.attemptOf(runId);
    return this.orchestrate(
      'recordNoEffectEvidence',
      { runId, attemptId },
      m4aAuthorityContext(input.authority),
      (u) => m4aRecordNoEffectEvidence(u, input),
    );
  }

  async readLost(given: M4aLostReadInput): Promise<M4aLostRead> {
    const input = m4aSnapshot(given);
    // Checked as a value: a caller outside the type system may pass anything; the transaction refuses it then.
    const attemptId = m4aIdOrNull(input.runId) === null ? null : await this.attemptOf(input.runId);
    return this.orchestrate(
      'readLost',
      { runId: input.runId, attemptId },
      m4aAuthorityContext(input.authority),
      (u) => m4aReadLost(u, input),
    );
  }

  async resolve(given: M4aResolveInput): Promise<M4aWrite<M4aAttemptRecord>> {
    const input = m4aSnapshot(given);
    // Checked as a value: a caller outside the type system may pass anything; the transaction refuses it then.
    const attemptId = m4aIdOrNull(input.runId) === null ? null : await this.attemptOf(input.runId);
    return this.orchestrate(
      'resolve',
      { runId: input.runId, attemptId },
      m4aAuthorityContext(input.authority),
      (u) => m4aResolve(u, input),
    );
  }
}

/** A lower-case canonical UUID, as every M4a identifier is. */
const M4A_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** The value when it is an M4a identifier, otherwise null. */
const m4aIdOrNull = (value: unknown): string | null =>
  typeof value === 'string' && M4A_ID.test(value) ? value : null;

/** The product's orchestration: the planner is the steps package's, over the configuration and the stored facts. */
class ProductM4aOrchestration extends PrismaM4aOrchestrationStore {
  constructor(input: Parameters<typeof createPrismaM4aOrchestration>[0]) {
    super(
      input.database,
      input.audit,
      m4aRunPlanner(input.config, input.facts),
      input.clock === undefined ? {} : { clock: input.clock },
    );
  }
}

/**
 * The orchestration as the product will build it (slices 4b and 4c; nothing calls it yet): over the API's database
 * and audit service, with the planner of the steps package over the server's configuration of the lab target and
 * its stored facts. In the disabled build the planner refuses every request before anything is written.
 */
export function createPrismaM4aOrchestration(input: {
  readonly database: Database;
  readonly audit: AuditService;
  readonly config: M4aPlannerConfig;
  readonly facts: M4aPlanningFactsSource;
  readonly clock?: M4aClock;
}): PrismaM4aOrchestrationStore {
  return new ProductM4aOrchestration(input);
}
