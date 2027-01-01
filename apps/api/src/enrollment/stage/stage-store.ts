import { createHash, randomUUID } from 'node:crypto';

import {
  type EnrollmentStageApproveRequest,
  type EnrollmentStageDeadline,
  EnrollmentStageEvidenceSchema,
  type EnrollmentStageEventKind,
  EnrollmentStageHostFactsSchema,
  type EnrollmentStagePlanBody,
  EnrollmentStagePlanBodySchema,
  EnrollmentStagePolicySchema,
  EnrollmentStageReadyBodySchema,
  EnrollmentStageReadyInputSchema,
  type EnrollmentStageReadyInput,
  type EnrollmentStageState,
  type EnrollmentStageRefusal,
} from '@swellwright/contracts';
import { canonicalJson } from '@swellwright/conventions';
import {
  assertDurableCommit,
  type Database,
  DatabaseSessionError,
  Prisma,
  takeIssueLock,
} from '@swellwright/db';
import {
  checkEnrollmentDispatchTime,
  computeEnrollmentDeadline,
  enrollmentDeadlineInputOf,
  toEnrollmentDeadline,
} from '@swellwright/policy';
import { z } from 'zod';

import { type AuditService } from '../../audit/audit.service.js';
import { type RequestMeta } from '../../auth/context.js';
import {
  type DispatchBinding,
  type DispatchReaders,
  dispatchKey,
  StageRefusalError,
  type StageInterlock,
} from './interlock.js';

/**
 * The right to ONE send of the first enrollment of a clean server (ADR 0061, block 2, package 2A).
 *
 * This store only decides and records. It opens no channel, sends nothing and has no route: the right it grants is a row,
 * and nothing in this build is able to use it. What it guarantees, each in the database and each with a test:
 *  - a plan is immutable and named by the hash of its canonical body; a changed fact is a new plan;
 *  - one request ID is one reservation: the same ID with the same body replays, with another body it is refused;
 *  - one guard per physical target whatever the generation, the alias or the row of the inventory; the next epoch needs the
 *    release of the one before it, and only an attempt that abandoned its choice has a release;
 *  - one choice per attempt (`dispatch` or `abandon`), made once, under a lock of the attempt and a key of the database;
 *  - every transition and its audit event are one transaction, with the audit error propagating: no audit, no transition;
 *  - the possible send is written to the ledger of the host before the transaction that grants it commits, and a COMMIT
 *    whose answer is lost is read, never repeated and never taken as permission;
 *  - the transaction that issues the right runs on the dedicated session to PostgreSQL, the one the permission lives and
 *    dies with and that holds the lock of the one writer: a lost session is a commit that fails. It takes the issue lock
 *    first (what the operator's `disarm` waits on), makes its own commit durable and checks that, reads both clocks only
 *    after its locks are held, and after the commit acknowledged checks the permission and the session once more: if
 *    either is gone, the right is withheld (the record and the guard stay).
 */

export interface StageActor {
  readonly id: string;
  readonly name: string;
}

type StageMeta = Pick<RequestMeta, 'ip' | 'requestId'>;

export interface StageClock {
  readonly now: () => number;
  /** The declared bound on the error of this clock in whole milliseconds; `null` is unknown, and unknown refuses. */
  readonly uncertaintyMs: number | null;
}

const UUID_LOCK = (prefix: string, id: string) => `${prefix}:${id}`;

const hash = (text: string): string => createHash('sha256').update(text).digest('hex');

/** A refusal that carries the closed reasons of the arithmetic that produced it. */
export class StageStoreRefusal extends StageRefusalError {
  constructor(
    refusal: EnrollmentStageRefusal,
    readonly detail: readonly string[] = [],
  ) {
    super(refusal);
    // The reasons are closed lists of the contract, never text a server or a person sent: safe to put in the message.
    if (detail.length > 0) this.message = `${this.message} (${detail.join(', ')})`;
    this.name = 'StageStoreRefusal';
  }
}

export interface ReservedAttempt {
  readonly attemptId: string;
  readonly epoch: number;
  readonly replay: boolean;
}

type Tx = Prisma.TransactionClient;

/** The attempt as the transitions read it, with its plan and the kinds of events it has. */
async function load(tx: Tx, attemptId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${UUID_LOCK('enrollment-stage-attempt', attemptId)}::text, 0))`;
  const attempt = await tx.enrollmentStageAttempt.findUnique({
    where: { id: attemptId },
    include: { plan: true, events: { orderBy: { seq: 'asc' } } },
  });
  if (attempt === null) throw new StageStoreRefusal('attempt_unknown');
  return attempt;
}
type LoadedAttempt = Awaited<ReturnType<typeof load>>;

const hasKind = (attempt: LoadedAttempt, kind: EnrollmentStageEventKind): boolean =>
  attempt.events.some((event) => event.kind === kind);

export function stateOf(kinds: readonly string[]): EnrollmentStageState {
  if (kinds.includes('lost')) return 'lost';
  if (kinds.includes('dispatch')) return 'dispatch_committed';
  if (kinds.includes('abandon')) return 'refused_before_send';
  if (kinds.includes('ready')) return 'ready';
  return 'reserved';
}

const ReadyBodySchema = EnrollmentStageReadyBodySchema;

/** What the `decision` event holds: the designation the approval was made under, as a digest of the whole of it. */
const DecisionBodySchema = z
  .object({ designationDigest: z.string().regex(/^[0-9a-f]{64}$/u) })
  .strict();

/**
 * What the plan rests on, read now: the access of that server names that secret at that revision, the destination is still
 * the one the preflight read, and the key is still pinned. `undefined` when all of it holds.
 */
async function bindingProblem(
  tx: Tx,
  plan: {
    readonly serverId: string;
    readonly accessId: string;
    readonly destinationRevision: number;
    readonly fingerprintSha256: string;
    readonly secretId: string;
    readonly secretRevision: number;
  },
  /**
   * When given (at the writing of a plan): the start of the preflight the plan rests on. The preflight stored no revision of
   * the secret it logged in with, so the binding is derived from stored instants, written by the clock of the application
   * process (a clock that steps backwards between them defeats it, ADR 0061): the access entry and the value
   * of the secret must not have changed since that preflight began, or what it looked at is not what the plan names.
   */
  since?: Date,
): Promise<string | undefined> {
  const access = await tx.serverAccess.findUnique({
    where: { id: plan.accessId },
    select: {
      serverId: true,
      secretId: true,
      updatedAt: true,
      secret: { select: { version: true, valueChangedAt: true } },
      server: { select: { sshDestinationRevision: true } },
    },
  });
  if (access?.serverId !== plan.serverId) return 'access_unknown';
  if (access.secretId !== plan.secretId || access.secret.version !== plan.secretRevision) {
    return 'secret_changed';
  }
  if (
    since !== undefined &&
    (access.secret.valueChangedAt.getTime() > since.getTime() ||
      access.updatedAt.getTime() > since.getTime())
  ) {
    return 'secret_changed';
  }
  if (access.server.sshDestinationRevision !== plan.destinationRevision) {
    return 'destination_changed';
  }
  const key = await tx.serverHostKey.findFirst({
    where: { serverId: plan.serverId, fingerprintSha256: plan.fingerprintSha256 },
    select: { id: true },
  });
  return key === null ? 'pin_changed' : undefined;
}

/** The plan as the arithmetic reads it, from the row; a row that does not parse refuses (nothing guesses a number). */
function planOfRow(
  row: LoadedAttempt['plan'],
): Pick<EnrollmentStagePlanBody, 'window' | 'evidence' | 'policy'> {
  const evidence = z.array(EnrollmentStageEvidenceSchema).min(1).max(8).safeParse(row.evidence);
  const policy = EnrollmentStagePolicySchema.safeParse(row.policy);
  if (!evidence.success || !policy.success)
    throw new StageStoreRefusal('deadline_refused', ['plan_unreadable']);
  return {
    window: {
      notBefore: row.windowNotBefore.toISOString(),
      notAfter: row.windowNotAfter.toISOString(),
    },
    evidence: evidence.data,
    policy: policy.data,
  };
}

export class EnrollmentStageStore {
  constructor(
    private readonly database: Database,
    private readonly audit: AuditService,
    private readonly interlock: StageInterlock,
    private readonly clock: StageClock,
  ) {}

  private get db(): Database['client'] {
    return this.database.client;
  }

  /** Writes a plan, once: the same body is the same plan and the same answer. No effect on any server. */
  async createPlan(
    actor: StageActor,
    rawBody: unknown,
    meta: StageMeta,
  ): Promise<{ planId: string; planHash: string; created: boolean }> {
    const parsed = EnrollmentStagePlanBodySchema.safeParse(rawBody);
    if (!parsed.success) throw new StageStoreRefusal('plan_unknown', ['plan_invalid']);
    const body = parsed.data;
    const planHash = hash(canonicalJson(body));
    return this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${UUID_LOCK('enrollment-stage-plan', planHash)}::text, 0))`;
      const existing = await tx.enrollmentStagePlan.findUnique({
        where: { planHash },
        select: { id: true },
      });
      if (existing !== null) return { planId: existing.id, planHash, created: false };
      // The plan rests on a preflight that finished, found the machine ready, and read exactly this machine, access, destination
      // and pinned key. Anything else is a plan about a server nobody looked at.
      const preflight = await tx.enrollmentPreflightAttempt.findUnique({
        where: { id: body.preflightAttemptId },
        include: { result: { select: { outcome: true, verdict: true, finishedAt: true } } },
      });
      if (preflight === null) throw new StageStoreRefusal('plan_unknown', ['preflight_unknown']);
      if (preflight.result?.outcome !== 'checked' || preflight.result.verdict !== 'ready') {
        throw new StageStoreRefusal('plan_unknown', ['preflight_not_ready']);
      }
      if (
        preflight.serverId !== body.serverId ||
        preflight.accessId !== body.accessId ||
        preflight.destinationRevision !== body.destinationRevision ||
        preflight.fingerprintSha256 !== body.fingerprintSha256
      ) {
        throw new StageStoreRefusal('plan_unknown', ['preflight_mismatch']);
      }
      // The freshness of the evidence is the stored time of the preflight, never a time the caller wrote down: an evidence
      // that is not that preflight, or names another instant, or claims a better clock than this one has, is refused.
      const observedAt = preflight.result.finishedAt.toISOString();
      const bound = this.clock.uncertaintyMs;
      for (const evidence of body.evidence) {
        if (evidence.id !== preflight.id || evidence.observedAt !== observedAt) {
          throw new StageStoreRefusal('plan_unknown', ['evidence_not_stored']);
        }
        if (bound === null || evidence.clockUncertaintyMs < bound) {
          throw new StageStoreRefusal('plan_unknown', ['evidence_clock_bound']);
        }
      }
      if (this.clock.now() - preflight.result.finishedAt.getTime() > body.policy.evidenceMaxAgeMs) {
        throw new StageStoreRefusal('plan_unknown', ['preflight_stale']);
      }
      const problem = await bindingProblem(tx, body, preflight.requestedAt);
      if (problem !== undefined) throw new StageStoreRefusal('plan_unknown', [problem]);
      const planId = randomUUID();
      const seq = await this.audit.recordSequenced(
        {
          action: 'enrollment.stage.planned',
          outcome: 'success',
          actor,
          object: { type: 'server', id: body.serverId },
          details: { plan_id: planId, plan_hash: planHash, preflight_id: body.preflightAttemptId },
          meta,
        },
        tx,
      );
      await tx.enrollmentStagePlan.create({
        data: {
          id: planId,
          planHash,
          serverId: body.serverId,
          accessId: body.accessId,
          destinationRevision: body.destinationRevision,
          fingerprintSha256: body.fingerprintSha256,
          secretId: body.secretId,
          secretRevision: body.secretRevision,
          preflightAttemptId: body.preflightAttemptId,
          artifactVersion: body.artifactVersion,
          artifactSha256: body.artifactSha256,
          windowNotBefore: new Date(body.window.notBefore),
          windowNotAfter: new Date(body.window.notAfter),
          evidence: body.evidence,
          policy: body.policy,
          hostFacts: body.hostFacts,
          createdById: actor.id,
          createdByName: actor.name.slice(0, 64),
          auditSeq: seq,
        },
      });
      return { planId, planHash, created: true };
    });
  }

  /**
   * The approval and the reservation, in one transaction under the lock of the physical target: the guard, the decision
   * and the strict audit event are all there or none is. The self-approval is spelled out in the request and in the row.
   */
  async reserve(
    actor: StageActor,
    request: EnrollmentStageApproveRequest & { readonly address: string },
    meta: StageMeta,
  ): Promise<ReservedAttempt> {
    const designation = await this.interlock.designation();
    if (!designation.ok) throw new StageStoreRefusal('target_not_designated', [designation.reason]);
    const { slot, generation } = designation.value;
    // The ledger is initialised and pins the one slot of this installation: a designation of any other slot, however it got
    // there, is a second right for a machine that already has one.
    const ledger = await this.interlock.ledger();
    if (!ledger.ok) throw new StageStoreRefusal('ledger_not_ready', [ledger.reason]);
    if (ledger.header.slot !== slot) {
      throw new StageStoreRefusal('target_not_designated', ['slot_pin_mismatch']);
    }
    // A send of this target that the connected database does not know (a restore) keeps it out of every reservation.
    if (await this.interlock.quarantined()) throw new StageStoreRefusal('target_quarantined');
    const requestDigest = hash(
      canonicalJson({
        planId: request.planId,
        planHash: request.planHash,
        requestId: request.requestId,
        confirmSelfApproval: request.confirmSelfApproval,
        address: request.address,
        actorId: actor.id,
      }),
    );
    const clusterId = this.interlock.clusterId;
    return this.db.$transaction(async (tx) => {
      // One lock for the whole target, whatever the generation or alias: two reservations of it are one after the other.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${UUID_LOCK('enrollment-stage-slot', slot)}::text, 0))`;
      // Both clocks are read only now that the lock is held: what waited for it is not what was read before.
      const uncertainty = this.clock.uncertaintyMs;
      if (uncertainty === null || !Number.isSafeInteger(uncertainty) || uncertainty < 0) {
        throw new StageStoreRefusal('deadline_refused', ['clock_bound_unknown']);
      }
      const decidedAt = new Date(this.clock.now());
      const same = await tx.enrollmentStageAttempt.findUnique({
        where: { requestId: request.requestId },
      });
      if (same !== null) {
        if (same.requestDigest !== requestDigest) throw new StageStoreRefusal('request_mismatch');
        return { attemptId: same.id, epoch: same.epoch, replay: true };
      }
      const plan = await tx.enrollmentStagePlan.findUnique({ where: { id: request.planId } });
      if (plan === null) throw new StageStoreRefusal('plan_unknown');
      if (plan.planHash !== request.planHash) throw new StageStoreRefusal('plan_hash_mismatch');
      if (plan.windowNotAfter.getTime() <= decidedAt.getTime())
        throw new StageStoreRefusal('plan_expired');
      if (
        !designation.value.serverIds.includes(plan.serverId) ||
        !designation.value.addresses.includes(request.address)
      ) {
        throw new StageStoreRefusal('target_not_designated');
      }
      // The installation has one slot, for good: an attempt under another slot, or a machine of this address known under
      // another slot, means a name was changed to get a second guard for one machine.
      const elsewhere = await tx.enrollmentStageAttempt.findFirst({
        where: { NOT: { slot } },
        select: { id: true },
      });
      if (elsewhere !== null) throw new StageStoreRefusal('target_alias_conflict');
      const problem = await bindingProblem(tx, plan);
      if (problem !== undefined) throw new StageStoreRefusal('plan_unknown', [problem]);
      const last = await tx.enrollmentStageAttempt.findFirst({
        where: { slot },
        orderBy: { epoch: 'desc' },
        include: { events: { select: { kind: true } }, releases: { select: { epoch: true } } },
      });
      if (last !== null && last.releases.length === 0) {
        // Not released: either under way, or a send may have happened. Only the second is kept for a decision of a person.
        const kinds = last.events.map(({ kind }) => kind);
        throw new StageStoreRefusal(
          kinds.includes('dispatch') || kinds.includes('lost')
            ? 'target_quarantined'
            : 'guard_held',
        );
      }
      const target =
        (await tx.enrollmentStageTarget.findUnique({
          where: { slot_generation_clusterId: { slot, generation, clusterId } },
        })) ?? (await this.createTarget(tx, actor, slot, generation, clusterId, meta));
      const attemptId = randomUUID();
      const epoch = (last?.epoch ?? 0) + 1;
      const seq = await this.audit.recordSequenced(
        {
          action: 'enrollment.stage.reserved',
          outcome: 'success',
          actor,
          object: { type: 'server', id: plan.serverId },
          details: {
            attempt_id: attemptId,
            plan_id: plan.id,
            plan_hash: plan.planHash,
            request_id: request.requestId,
            slot,
            generation,
            epoch,
            self_approved: true,
          },
          meta,
        },
        tx,
      );
      await tx.enrollmentStageAttempt.create({
        data: {
          id: attemptId,
          requestId: request.requestId,
          requestDigest,
          planId: plan.id,
          targetId: target.id,
          slot,
          generation,
          epoch,
          prevEpoch: last === null ? null : last.epoch,
          serverId: plan.serverId,
          address: request.address.slice(0, 255),
          fingerprintSha256: plan.fingerprintSha256,
          requestedById: actor.id,
          approvedById: actor.id,
          approvedByName: actor.name.slice(0, 64),
          selfApproved: true,
          decidedAt,
          clockUncertaintyMs: uncertainty,
          auditSeq: seq,
        },
      });
      await this.addEvent(
        tx,
        attemptId,
        1,
        'decision',
        { designationDigest: designation.value.digest },
        seq,
      );
      return { attemptId, epoch, replay: false };
    });
  }

  private async createTarget(
    tx: Tx,
    actor: StageActor,
    slot: string,
    generation: number,
    clusterId: string,
    meta: StageMeta,
  ) {
    const id = randomUUID();
    const seq = await this.audit.recordSequenced(
      {
        action: 'enrollment.stage.planned',
        outcome: 'success',
        actor,
        object: { type: 'enrollment_stage_target', id },
        details: { target_id: id, slot, generation, cluster_id: clusterId },
        meta,
      },
      tx,
    );
    return tx.enrollmentStageTarget.create({
      data: { id, slot, generation, clusterId, auditSeq: seq },
    });
  }

  private addEvent(
    tx: Tx,
    attemptId: string,
    seq: number,
    kind: EnrollmentStageEventKind,
    body: Prisma.InputJsonObject,
    auditSeq: bigint,
  ) {
    return tx.enrollmentStageEvent.create({
      data: {
        id: randomUUID(),
        attemptId,
        seq,
        kind,
        // The keys that make one choice and one READY per attempt are the attempt's ID, and only for those kinds.
        choiceKey: kind === 'dispatch' || kind === 'abandon' ? attemptId : null,
        readyKey: kind === 'ready' ? attemptId : null,
        body,
        auditSeq,
      },
    });
  }

  /** The deadline is fixed once, at `READY`; a second `READY` is the same answer or a refusal, never a new deadline. */
  async recordReady(
    actor: StageActor,
    attemptId: string,
    rawInput: unknown,
    meta: StageMeta,
  ): Promise<{ deadline: EnrollmentStageDeadline; replay: boolean }> {
    const parsed = EnrollmentStageReadyInputSchema.safeParse(rawInput);
    if (!parsed.success) throw new StageStoreRefusal('deadline_refused', ['ready_invalid']);
    const input: EnrollmentStageReadyInput = parsed.data;
    return this.db.$transaction(async (tx) => {
      const attempt = await load(tx, attemptId);
      const ready = attempt.events.find((event) => event.kind === 'ready');
      if (ready !== undefined) {
        const body = ReadyBodySchema.safeParse(ready.body);
        if (
          body.success &&
          body.data.installId === input.installId &&
          body.data.bootId === input.bootId &&
          body.data.uptimeMs === input.uptimeMs &&
          body.data.receivedAt === input.receivedAt &&
          body.data.clockUncertaintyMs === input.clockUncertaintyMs
        ) {
          return { deadline: body.data.deadline, replay: true };
        }
        throw new StageStoreRefusal('ready_recorded');
      }
      if (hasKind(attempt, 'dispatch') || hasKind(attempt, 'abandon'))
        throw new StageStoreRefusal('attempt_has_choice');
      // The program that answered READY must be the one of the boot the plan read: another boot is another machine state.
      const facts = EnrollmentStageHostFactsSchema.safeParse(attempt.plan.hostFacts);
      if (!facts.success || facts.data.bootId !== input.bootId) {
        throw new StageStoreRefusal('deadline_refused', ['boot_id_mismatch']);
      }
      if (facts.data.installId !== input.installId) {
        throw new StageStoreRefusal('deadline_refused', ['install_id_mismatch']);
      }
      const result = computeEnrollmentDeadline(
        enrollmentDeadlineInputOf(
          planOfRow(attempt.plan),
          {
            decidedAt: attempt.decidedAt.toISOString(),
            clockUncertaintyMs: attempt.clockUncertaintyMs,
          },
          { bootId: input.bootId, uptimeMs: input.uptimeMs },
          { atMs: Date.parse(input.receivedAt), uncertaintyMs: input.clockUncertaintyMs },
        ),
      );
      if (!result.ok) throw new StageStoreRefusal('deadline_refused', result.reasons);
      const deadline = toEnrollmentDeadline(result.deadline);
      const seq = await this.audit.recordSequenced(
        {
          action: 'enrollment.stage.ready',
          outcome: 'success',
          actor,
          object: { type: 'server', id: attempt.serverId },
          details: {
            attempt_id: attemptId,
            expires_at: deadline.expiresAt,
            boot_deadline_ms: deadline.bootDeadlineMs,
          },
          meta,
        },
        tx,
      );
      await this.addEvent(
        tx,
        attemptId,
        attempt.events.length + 1,
        'ready',
        // Bound to this launch: after a restart and a new permission the same READY is not a right to send.
        { ...input, launchId: this.interlock.launchId, deadline },
        seq,
      );
      return { deadline, replay: false };
    });
  }

  /**
   * The one choice to send, on the dedicated session of the interlock and nowhere else. In one transaction: the issue lock
   * (what `disarm` waits on), a durable commit checked here, both clocks read after the locks are held, the designation
   * and the evidence as they are now, the audit event, the `dispatch` event, and last the possible send in the ledger of
   * the host. When the answer of the COMMIT is lost the outcome is `outcome_unknown`: the row may exist, and nobody sends
   * on it. After the commit is acknowledged the permission and the session are read once more: if either is gone, the
   * right is withheld (`interlock_disarmed`) while the record and the guard stay.
   * Resolves only for the single winner whose COMMIT was acknowledged to this call and whose permission still stood.
   */
  async chooseDispatch(
    actor: StageActor,
    attemptId: string,
    context: {
      /** The monotonic clock of the channel since READY, sampled by this call after its locks are held, not before. */
      readonly elapsedSinceReadyMs: () => number;
      readonly channelBootId: string;
    },
    meta: StageMeta,
  ): Promise<{ attemptId: string; epoch: number; expiresAt: string }> {
    // Set the moment the possible send is on the disk of the host: from then on, a failure of the transaction does not
    // tell whether it committed.
    const sendRecord = { written: false };
    let granted: {
      attemptId: string;
      epoch: number;
      expiresAt: string;
      designationDigest: string;
    };
    try {
      granted = await this.interlock.session.client.$transaction(
        async (tx) => {
          await takeIssueLock(tx, this.interlock.session.schema);
          try {
            await assertDurableCommit(tx);
          } catch (error) {
            if (error instanceof DatabaseSessionError) {
              throw new StageRefusalError('interlock_disarmed', ['database_not_durable']);
            }
            throw error;
          }
          const attempt = await load(tx, attemptId);
          // Both clocks are read only now that the locks are held.
          const now = this.clock.now();
          const uncertaintyMs = this.clock.uncertaintyMs;
          const elapsedSinceReadyMs = context.elapsedSinceReadyMs();
          if (
            hasKind(attempt, 'dispatch') ||
            hasKind(attempt, 'abandon') ||
            hasKind(attempt, 'lost')
          ) {
            throw new StageStoreRefusal('attempt_has_choice');
          }
          const readyEvent = attempt.events.find((event) => event.kind === 'ready');
          const ready = ReadyBodySchema.safeParse(readyEvent?.body);
          if (readyEvent === undefined || !ready.success)
            throw new StageStoreRefusal('attempt_not_ready');
          if (ready.data.launchId !== this.interlock.launchId) {
            throw new StageStoreRefusal('ready_other_launch');
          }
          // The designation as it is now must be the one this attempt was approved under, whole: an address or a server ID
          // taken away (or anything else changed) since is a different consent, even after a new `arm`.
          const designation = await this.interlock.designation();
          const decision = DecisionBodySchema.safeParse(
            attempt.events.find((event) => event.kind === 'decision')?.body,
          );
          if (
            !designation.ok ||
            !decision.success ||
            decision.data.designationDigest !== designation.value.digest ||
            designation.value.slot !== attempt.slot ||
            designation.value.generation !== attempt.generation ||
            !designation.value.serverIds.includes(attempt.serverId) ||
            !designation.value.addresses.includes(attempt.address)
          ) {
            throw new StageStoreRefusal('designation_changed');
          }
          const problem = await bindingProblem(tx, attempt.plan);
          if (problem !== undefined) throw new StageStoreRefusal('plan_unknown', [problem]);
          const { deadline, ...message } = ready.data;
          const inputs = enrollmentDeadlineInputOf(
            planOfRow(attempt.plan),
            {
              decidedAt: attempt.decidedAt.toISOString(),
              clockUncertaintyMs: attempt.clockUncertaintyMs,
            },
            { bootId: message.bootId, uptimeMs: message.uptimeMs },
            { atMs: Date.parse(message.receivedAt), uncertaintyMs: message.clockUncertaintyMs },
          );
          const time = checkEnrollmentDispatchTime({
            inputs,
            recorded: deadline,
            now: { atMs: now, uncertaintyMs },
            elapsedSinceReadyMs,
            channelBootId: context.channelBootId,
          });
          if (!time.ok) throw new StageStoreRefusal('deadline_refused', time.reasons);
          const seq = await this.audit.recordSequenced(
            {
              action: 'enrollment.stage.dispatch_committed',
              outcome: 'success',
              actor,
              object: { type: 'server', id: attempt.serverId },
              details: {
                attempt_id: attemptId,
                slot: attempt.slot,
                generation: attempt.generation,
                epoch: attempt.epoch,
              },
              meta,
            },
            tx,
          );
          try {
            await this.addEvent(tx, attemptId, attempt.events.length + 1, 'dispatch', {}, seq);
          } catch (error) {
            // The key of the one choice said no: someone chose before, and nothing was written to the ledger for this call.
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
              throw new StageStoreRefusal('attempt_has_choice');
            }
            throw error;
          }
          // The last thing before the commit: the record that a send may happen, durable on the host. If it fails, nothing
          // is granted; if the commit then fails or its answer is lost, the record stays and says "possible", which is true.
          await this.interlock.recordPossibleSend(
            {
              attemptId,
              planHash: attempt.plan.planHash,
              slot: attempt.slot,
              generation: attempt.generation,
              designationDigest: designation.value.digest,
            },
            dispatchReadersOf(tx),
          );
          sendRecord.written = true;
          return {
            attemptId,
            epoch: attempt.epoch,
            expiresAt: deadline.expiresAt,
            designationDigest: designation.value.digest,
          };
        },
        { maxWait: 10_000, timeout: 60_000 },
      );
    } catch (error) {
      if (error instanceof StageRefusalError) throw error;
      // Before the record of the possible send nothing can have been committed, so the error is what it says. After it, the
      // COMMIT may have happened or not: read, do not send, do not repeat.
      if (!sendRecord.written) throw error;
      throw new StageStoreRefusal('outcome_unknown');
    }
    // The commit is acknowledged. The permission may have been withdrawn, or the session lost, while it was on its way:
    // `disarm` is a barrier on the issue lock, so that whatever it did before it reported, it is visible here.
    const after = await this.interlock.status();
    if (
      !after.armed ||
      after.launchId !== this.interlock.launchId ||
      after.designationDigest !== granted.designationDigest ||
      this.interlock.session.isLost()
    ) {
      throw new StageRefusalError('interlock_disarmed', after.armed ? [] : after.reasons);
    }
    return { attemptId: granted.attemptId, epoch: granted.epoch, expiresAt: granted.expiresAt };
  }

  /** The choice not to send, with the release of the guard, in one transaction: only before any `dispatch`. */
  async abandon(
    actor: StageActor,
    attemptId: string,
    reason: string,
    meta: StageMeta,
  ): Promise<{ replay: boolean }> {
    return this.db.$transaction(async (tx) => {
      const attempt = await load(tx, attemptId);
      if (hasKind(attempt, 'abandon')) return { replay: true };
      if (hasKind(attempt, 'dispatch') || hasKind(attempt, 'lost'))
        throw new StageStoreRefusal('attempt_has_choice');
      // A possible send that the ledger of the host holds (a dispatch whose COMMIT answer was lost, a database that went back)
      // is not an attempt that sent nothing: it is never released here, and a ledger that cannot be read says the same.
      const ledger = await this.interlock.ledger();
      if (!ledger.ok) throw new StageStoreRefusal('ledger_not_ready', [ledger.reason]);
      if (ledger.entries.some((entry) => entry.attemptId === attemptId)) {
        throw new StageStoreRefusal('outcome_unknown');
      }
      const seq = await this.audit.recordSequenced(
        {
          action: 'enrollment.stage.abandoned',
          outcome: 'success',
          actor,
          object: { type: 'server', id: attempt.serverId },
          details: {
            attempt_id: attemptId,
            slot: attempt.slot,
            epoch: attempt.epoch,
            reason: reason.slice(0, 200),
          },
          meta,
        },
        tx,
      );
      const event = await this.addEvent(
        tx,
        attemptId,
        attempt.events.length + 1,
        'abandon',
        { reason: reason.slice(0, 200) },
        seq,
      );
      await tx.enrollmentStageRelease.create({
        data: {
          slot: attempt.slot,
          epoch: attempt.epoch,
          attemptId,
          eventId: event.id,
          kind: 'abandon',
          auditSeq: seq,
        },
      });
      return { replay: false };
    });
  }

  /** After a possible send whose outcome is not known: recorded, never released, never repeated. */
  async markLost(
    actor: StageActor,
    attemptId: string,
    reason: string,
    meta: StageMeta,
  ): Promise<{ replay: boolean }> {
    return this.db.$transaction(async (tx) => {
      const attempt = await load(tx, attemptId);
      if (hasKind(attempt, 'lost')) return { replay: true };
      if (!hasKind(attempt, 'dispatch')) throw new StageStoreRefusal('attempt_not_ready');
      const seq = await this.audit.recordSequenced(
        {
          action: 'enrollment.stage.lost',
          outcome: 'success',
          actor,
          object: { type: 'server', id: attempt.serverId },
          details: {
            attempt_id: attemptId,
            slot: attempt.slot,
            epoch: attempt.epoch,
            reason: reason.slice(0, 200),
          },
          meta,
        },
        tx,
      );
      await this.addEvent(
        tx,
        attemptId,
        attempt.events.length + 1,
        'lost',
        { reason: reason.slice(0, 200) },
        seq,
      );
      return { replay: false };
    });
  }

  /** Where an attempt is, read from its events; `undefined` when there is no such attempt. */
  async state(attemptId: string): Promise<EnrollmentStageState | undefined> {
    const events = await this.db.enrollmentStageEvent.findMany({
      where: { attemptId },
      select: { kind: true },
    });
    if (events.length === 0) return undefined;
    return stateOf(events.map(({ kind }) => kind));
  }
}

type EventSource = Pick<Tx, 'enrollmentStageEvent'>;

/** The two reads of the interlock over whichever connection the caller is on (a transaction of the session, or the pool). */
export function dispatchReadersOf(source: EventSource): DispatchReaders {
  return {
    known: async (entries) => {
      const rows = await source.enrollmentStageEvent.findMany({
        where: { attemptId: { in: entries.map(({ attemptId }) => attemptId) }, kind: 'dispatch' },
        select: bindingSelect,
      });
      return new Set(rows.map(bindingOfEvent));
    },
    all: async () => {
      const rows = await source.enrollmentStageEvent.findMany({
        where: { kind: 'dispatch' },
        select: bindingSelect,
      });
      return new Set(rows.map(bindingOfEvent));
    },
  };
}

/** For the interlock: which of these attempts have their `dispatch` event in the connected database. */
export function knownDispatchesOf(
  database: Database,
): (entries: readonly DispatchBinding[]) => Promise<ReadonlySet<string>> {
  return dispatchReadersOf(database.client).known;
}

/** For the interlock: every `dispatch` the connected database holds, as a complete binding. */
export function dispatchedInDatabaseOf(database: Database): () => Promise<ReadonlySet<string>> {
  return dispatchReadersOf(database.client).all;
}

const bindingSelect = {
  attemptId: true,
  attempt: { select: { slot: true, generation: true, plan: { select: { planHash: true } } } },
} as const;

function bindingOfEvent(row: {
  attemptId: string;
  attempt: { slot: string; generation: number; plan: { planHash: string } };
}): string {
  return dispatchKey({
    attemptId: row.attemptId,
    planHash: row.attempt.plan.planHash,
    slot: row.attempt.slot,
    generation: row.attempt.generation,
  });
}
