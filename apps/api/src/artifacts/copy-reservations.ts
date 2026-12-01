import { createHash } from 'node:crypto';

import {
  ArtifactFileSchema,
  ArtifactNameSchema,
  ArtifactVersionSchema,
  type ArtifactDestination,
  type AuditDetails,
  Sha256Schema,
} from '@swellwright/contracts';
import { type Database, Prisma } from '@swellwright/db';

import { type AuditService } from '../audit/audit.service.js';
import { canonicalDetails } from '../audit/chain.js';
import { type RequestMeta, requireDatabase } from '../auth/context.js';
import { SERVERS_LOCK_KEY } from '../servers/locks.js';

/**
 * The durable record of the intent to place one copy of an artifact version on a server (ADR 0054, ADR 0055).
 *
 * This store is an internal building block and is deliberately not wired into `DistributionService`, a job, a route
 * or an E4 step: nothing in the product calls it yet. It holds no credentials and gives out no authority. What it
 * returns is a description of a past intent (the original binding), never a permission to send, to clean up or to
 * remove anything, and a missing record is never proof that nothing happened on a server.
 *
 * - The caller names both the action (`actionId`) and the attempt (`attemptId`) before the first call and keeps them
 *   together: the ID is how another process, which knows nothing the first one said, reads the original back.
 * - `reserve` writes the attempt (with the two entry keys it was made with), its two held entries, a strict audit
 *   event and a receipt that names that event by its sequence number, in one transaction, after checking that the
 *   server and the access entry are still the revisions the intent was admitted against and that no copy is recorded
 *   yet. The transaction runs under READ COMMITTED (so a wait for a lock ends with the latest committed revision, not
 *   an inherited snapshot) and only on a connection that says `fsync` is on. Nothing is ever released: there is no
 *   expiry, no state change and no delete, and the runtime database login cannot update or delete these rows.
 * - The database, not this class, enforces the shape of a record: an attempt cannot commit unless its exact final
 *   entry, its exact witness entry (each in the one registry of physical keys) and its receipt exist. This class only
 *   writes them in an order that satisfies that, and says so plainly when the database refuses.
 * - A retry with the same action and the same binding does not write: it reads the original back (`recover`), also when
 *   the destination has moved on since. The same action with another binding, another action over a used attempt ID,
 *   a held logical slot or a held physical entry is refused. The keys are kept on the attempt, so a held entry whose
 *   row went missing is still held.
 * - A record counts as the original only if, in one snapshot, its entries are exactly the keys the attempt names, its
 *   binding has the shape the store writes, its receipt names an audit event by sequence number, and that event (the
 *   one written for this reservation) carries exactly the digest of the full binding the receipt and the record agree
 *   on. Rows appended some other way are held, but never returned as an original. This is evidence of origin against
 *   mistakes and other writers, not proof against code that can write as the runtime SQL principal or an
 *   administrator: such a writer can append a matching event and receipt too.
 * - Anything that cannot be told apart from "it may have happened" (a database error, a half-present or unprovable
 *   record) is reported as unknown and changes nothing.
 *
 * Durability: the write transaction requires `fsync` to be `on` on the connection it uses (otherwise it refuses before
 * writing) and runs with a local `synchronous_commit` of `on`, whatever the session inherited, so a successful commit
 * means the commit record reached this server's own WAL on stable storage. Nothing here says anything about a standby:
 * a failover to an asynchronous replica can still lose it, and that is not promised away.
 *
 * A failure whose outcome cannot be told (a transport error, an error at COMMIT, a lost reply) is `outcome_unknown`
 * and is never retried or reread by this class. The caller recovers by the attempt ID it kept: a fresh process reads
 * the committed original or finds nothing, and writes nothing either way.
 */

export type CopyRefusal =
  | 'invalid_request'
  | 'server_missing'
  | 'destination_changed'
  | 'access_changed'
  | 'copy_exists'
  | 'action_reused'
  | 'attempt_id_reused'
  | 'durability_unproven'
  | 'logical_slot_held'
  | 'entry_held';

/** Refusals that describe the present rather than the request: an exact replay of a written intent outranks them. */
const BASELINE: readonly CopyRefusal[] = [
  'server_missing',
  'destination_changed',
  'access_changed',
  'copy_exists',
];

/** The request was refused. Nothing was written (or, for the `action_*` reasons, the original is untouched). */
export class CopyReservationRefusedError extends Error {
  constructor(readonly reason: CopyRefusal) {
    super(`The copy intent was refused: ${reason}.`);
    this.name = 'CopyReservationRefusedError';
  }
}

export type CopyUnknownReason = 'incoherent' | 'outcome_unknown';

/**
 * The state of the record cannot be established: a database failure whose outcome is not known, or rows that do not
 * form a complete original (a half-present, mismatched or unprovable record). It authorizes no effect and no cleanup.
 */
export class CopyReservationUnknownError extends Error {
  constructor(
    readonly reason: CopyUnknownReason,
    options?: { readonly cause: unknown },
  ) {
    super(`The state of the copy intent is unknown: ${reason}.`, options);
    this.name = 'CopyReservationUnknownError';
  }
}

/** Everything the intent was admitted against and what it is to place, exactly as it was first written. */
export interface CopyBinding {
  /** The caller's stable name of the action. */
  readonly actionId: string;
  /** The caller's stable name of the attempt, chosen before the first call and kept with the action. */
  readonly attemptId: string;
  readonly serverId: string;
  /** The SSH destination revision of the server the intent was admitted against. */
  readonly sshDestinationRevision: number;
  /** The scope: the user's home or the root-owned system directory. */
  readonly destination: ArtifactDestination;
  /** The access entry and its binding revision of a user copy; null for a system copy. */
  readonly access: { readonly id: string; readonly bindingRevision: number } | null;
  /** The numeric user id the copy is expected to be placed by (0 for the system directory). */
  readonly expectedUid: number;
  readonly name: string;
  readonly version: string;
  readonly file: string;
  readonly mode: number;
  readonly size: number;
  readonly sha256: string;
  /** The canonical physical namespace both entries live in. */
  readonly namespace: string;
  readonly finalKey: string;
  readonly witnessKey: string;
}

/** What a caller gets back: data about the original intent, never a capability. */
export interface CopyReservation {
  /** The original attempt ID: the one the caller chose. */
  readonly id: string;
  readonly reservedAt: string;
  readonly binding: CopyBinding;
}

/**
 * Inert seams for tests; the product passes none. A hook runs inside the named step and may stop the process or wait
 * on a barrier, which is how a crash before and after the commit is made to happen without any guessed delay. None of
 * them is told the attempt ID: no test learns it from the writer.
 */
export interface CopyReservationHooks {
  /** After the first look found nothing, before the write transaction starts. */
  readonly beforeWrite?: () => void | Promise<void>;
  /** After the first of the two held entries was inserted, inside the transaction. */
  readonly afterFirstHold?: () => void | Promise<void>;
  /** After the audit event, still inside the transaction: the commit is all that is left. */
  readonly beforeCommit?: (tx: Prisma.TransactionClient) => void | Promise<void>;
  /** After the commit returned, before the caller sees the result. */
  readonly afterCommit?: () => void | Promise<void>;
}

const INT_MAX = 2_147_483_647;
const CONTROL = /\p{Cc}/u;
/** A transaction may wait for another to finish over a held entry; keep that wait bounded but not the default 5 s. */
const TRANSACTION_MS = 15_000;

const isInt = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

const isUuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value);

function isPath(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= max && !CONTROL.test(value)
  );
}

/** Shape-check a binding. The database repeats these rules in CHECK constraints. */
function validate(binding: CopyBinding): void {
  const system = binding.destination === 'system';
  const ok =
    isUuid(binding.actionId) &&
    isUuid(binding.attemptId) &&
    isUuid(binding.serverId) &&
    isInt(binding.sshDestinationRevision, 1, INT_MAX) &&
    (binding.destination === 'user' || system) &&
    isInt(binding.expectedUid, 0, INT_MAX) &&
    (system
      ? binding.access === null && binding.expectedUid === 0
      : binding.access !== null &&
        isUuid(binding.access.id) &&
        isInt(binding.access.bindingRevision, 1, INT_MAX)) &&
    ArtifactNameSchema.safeParse(binding.name).success &&
    ArtifactVersionSchema.safeParse(binding.version).success &&
    ArtifactFileSchema.safeParse(binding.file).success &&
    isInt(binding.mode, 1, 0o777) &&
    (binding.mode & 0o002) === 0 &&
    isInt(binding.size, 1, 1_073_741_824) &&
    Sha256Schema.safeParse(binding.sha256).success &&
    isPath(binding.namespace, 255) &&
    binding.namespace.startsWith('/') &&
    isPath(binding.finalKey, 512) &&
    isPath(binding.witnessKey, 512) &&
    binding.finalKey !== binding.witnessKey;
  if (!ok) {
    throw new CopyReservationRefusedError('invalid_request');
  }
}

/** One canonical form before anything is compared or sent to SQL: a UUID is stored and returned in lower case. */
function normalize(binding: CopyBinding): CopyBinding {
  return copyOf({
    ...binding,
    actionId: binding.actionId.toLowerCase(),
    attemptId: binding.attemptId.toLowerCase(),
    serverId: binding.serverId.toLowerCase(),
    access:
      binding.access === null
        ? null
        : { id: binding.access.id.toLowerCase(), bindingRevision: binding.access.bindingRevision },
  });
}

/** A frozen copy: what a caller gets is a description, and changing it changes nothing stored. */
function copyOf(binding: CopyBinding): CopyBinding {
  return Object.freeze({
    ...binding,
    access: binding.access === null ? null : Object.freeze({ ...binding.access }),
  });
}

/** Two bindings are the same only if every field is. */
function sameBinding(a: CopyBinding, b: CopyBinding): boolean {
  return (
    a.actionId === b.actionId &&
    a.attemptId === b.attemptId &&
    a.serverId === b.serverId &&
    a.sshDestinationRevision === b.sshDestinationRevision &&
    a.destination === b.destination &&
    a.access?.id === b.access?.id &&
    a.access?.bindingRevision === b.access?.bindingRevision &&
    a.expectedUid === b.expectedUid &&
    a.name === b.name &&
    a.version === b.version &&
    a.file === b.file &&
    a.mode === b.mode &&
    a.size === b.size &&
    a.sha256 === b.sha256 &&
    a.namespace === b.namespace &&
    a.finalKey === b.finalKey &&
    a.witnessKey === b.witnessKey
  );
}

/**
 * The digest of the FULL original binding, canonical and versioned: both IDs, the server, the revisions, the scope, the
 * expected user, the access entry, the artifact, version, file, mode, size and whole SHA-256, the namespace and both
 * keys, in one fixed order and one spelling of the UUIDs. A change of any one field is another digest. The audit event
 * of the reservation and the receipt both carry it, so none of them can describe another binding.
 */
export function reservationBindingDigest(binding: CopyBinding): string {
  const canonical = JSON.stringify([
    'swellwright.artifact-copy-binding',
    1,
    binding.actionId.toLowerCase(),
    binding.attemptId.toLowerCase(),
    binding.serverId.toLowerCase(),
    binding.sshDestinationRevision,
    binding.destination,
    binding.access === null
      ? null
      : [binding.access.id.toLowerCase(), binding.access.bindingRevision],
    binding.expectedUid,
    binding.name,
    binding.version,
    binding.file,
    binding.mode,
    binding.size,
    binding.sha256,
    binding.namespace,
    binding.finalKey,
    binding.witnessKey,
  ]);
  return `v1:${createHash('sha256').update(canonical, 'utf8').digest('hex')}`;
}

/**
 * What the reservation says about itself in the audit chain. No path, key or credential: the attempt and action IDs
 * tie the event to its attempt, the digest ties it to the whole binding, and recovery compares the stored event with exactly this.
 */
export function reservationAuditDetails(binding: CopyBinding): AuditDetails {
  return {
    attempt_id: binding.attemptId,
    action_id: binding.actionId,
    artifact: binding.name,
    version: binding.version,
    sha256_prefix: binding.sha256.slice(0, 12),
    destination: binding.destination,
    binding_digest: reservationBindingDigest(binding),
  };
}

/** The write found the action, the attempt ID, the logical slot or an entry already taken: classify it by reading. */
class Collision extends Error {}

const isCollision = (error: unknown): boolean =>
  error instanceof Collision ||
  (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002');

export class ArtifactCopyReservations {
  constructor(
    private readonly database: Database | undefined,
    private readonly audit: Pick<AuditService, 'recordSequenced'>,
    private readonly hooks: CopyReservationHooks = {},
  ) {}

  /**
   * The connection that is about to write says whether the server it writes to flushes at all. There is no option to
   * skip it: a test stand whose embedded PostgreSQL runs with `fsync` off subclasses the store (test code only).
   */
  protected async assertDurable(tx: Prisma.TransactionClient): Promise<void> {
    const [setting] = await tx.$queryRaw<{ v: string }[]>`SELECT current_setting('fsync') AS v`;
    if (setting?.v !== 'on') {
      throw new CopyReservationRefusedError('durability_unproven');
    }
  }

  private get db(): Database['client'] {
    return requireDatabase(this.database).client;
  }

  /**
   * Writes the intent, or reads the original back when the same intent was already written. Resolves with a
   * description of the original and no authority; see the class description for what it refuses.
   */
  async reserve(
    actor: { readonly id: string; readonly name: string },
    request: CopyBinding,
    meta: Pick<RequestMeta, 'ip' | 'requestId'>,
  ): Promise<CopyReservation> {
    validate(request);
    const binding = normalize(request);
    // A retry never needs the current state of the server: it only reads what was written.
    const original = await this.readBy({ actionId: binding.actionId });
    if (original !== null) {
      return this.matching(original, binding);
    }
    try {
      await this.hooks.beforeWrite?.();
      const reserved = await this.write(actor, binding, meta);
      await this.hooks.afterCommit?.();
      return reserved;
    } catch (error) {
      if (error instanceof CopyReservationRefusedError) {
        if (BASELINE.includes(error.reason)) {
          // The present moved on, or a writer of this very action committed meanwhile: the written intent wins.
          const raced = await this.readBy({ actionId: binding.actionId });
          if (raced !== null) {
            return this.matching(raced, binding);
          }
        }
        throw error;
      }
      if (isCollision(error)) {
        return this.afterCollision(binding);
      }
      if (error instanceof CopyReservationUnknownError) {
        throw error;
      }
      throw new CopyReservationUnknownError('outcome_unknown', { cause: error });
    }
  }

  /**
   * Reads an original back by its attempt ID and returns it, or null when no such record is visible. Nothing is
   * written, ever. Null is not a proof that nothing happened or that nothing is still in flight: it authorizes
   * nothing. Pass what the caller believes the binding to be to have it checked; a record of another binding is refused.
   */
  async recover(attemptId: string, expected?: CopyBinding): Promise<CopyReservation | null> {
    if (!isUuid(attemptId)) {
      throw new CopyReservationRefusedError('invalid_request');
    }
    if (expected !== undefined) {
      validate(expected);
    }
    const found = await this.readBy({ id: attemptId.toLowerCase() });
    if (found === null || expected === undefined) {
      return found;
    }
    return this.matching(found, normalize(expected));
  }

  private matching(found: CopyReservation, binding: CopyBinding): CopyReservation {
    if (!sameBinding(found.binding, binding)) {
      throw new CopyReservationRefusedError('action_reused');
    }
    return found;
  }

  /** A unique wall refused the write: say which kind of conflict it was by reading, never by parsing an error. */
  private async afterCollision(binding: CopyBinding): Promise<CopyReservation> {
    const original = await this.readBy({ actionId: binding.actionId });
    if (original !== null) {
      return this.matching(original, binding);
    }
    // These two ask only whether the row is there: a record that is not a clean original still holds its place.
    if (await this.exists({ id: binding.attemptId })) {
      throw new CopyReservationRefusedError('attempt_id_reused');
    }
    const slot = await this.exists({
      serverId: binding.serverId,
      name: binding.name,
      version: binding.version,
    });
    throw new CopyReservationRefusedError(slot ? 'logical_slot_held' : 'entry_held');
  }

  private async exists(where: Prisma.ArtifactCopyAttemptWhereInput): Promise<boolean> {
    try {
      return (
        (await this.db.artifactCopyAttempt.findFirst({ where, select: { id: true } })) !== null
      );
    } catch (error) {
      throw new CopyReservationUnknownError('outcome_unknown', { cause: error });
    }
  }

  /**
   * One coherent snapshot of the attempt, both held entries, the receipt and the audit event the receipt names.
   * Refuses anything that is not a complete original: entries other than the keys the attempt names, a binding the
   * store could not have written, a receipt whose digest is not the digest of the record, or an audit event that is
   * missing or is not exactly this reservation's.
   */
  private async readBy(
    where: { readonly id: string } | { readonly actionId: string },
  ): Promise<CopyReservation | null> {
    try {
      return await this.db.$transaction(
        async (tx) => {
          const attempt = await tx.artifactCopyAttempt.findUnique({ where });
          if (attempt === null) {
            return null;
          }
          const holds = await tx.artifactCopyHold.findMany({ where: { attemptId: attempt.id } });
          const final = holds.find(({ role }) => role === 'final');
          const witness = holds.find(({ role }) => role === 'witness');
          if (
            holds.length !== 2 ||
            final === undefined ||
            witness === undefined ||
            final.attemptId !== attempt.id ||
            witness.attemptId !== attempt.id ||
            final.namespace !== attempt.namespace ||
            witness.namespace !== attempt.namespace ||
            final.entryKey !== attempt.finalKey ||
            witness.entryKey !== attempt.witnessKey
          ) {
            throw new CopyReservationUnknownError('incoherent');
          }
          const binding = copyOf({
            actionId: attempt.actionId,
            attemptId: attempt.id,
            serverId: attempt.serverId,
            sshDestinationRevision: attempt.sshDestinationRevision,
            destination: attempt.destination,
            access:
              attempt.accessId === null || attempt.accessBindingRevision === null
                ? null
                : { id: attempt.accessId, bindingRevision: attempt.accessBindingRevision },
            expectedUid: attempt.expectedUid,
            name: attempt.name,
            version: attempt.version,
            file: attempt.file,
            mode: attempt.mode,
            size: attempt.size,
            sha256: attempt.sha256,
            namespace: attempt.namespace,
            finalKey: attempt.finalKey,
            witnessKey: attempt.witnessKey,
          });
          try {
            validate(binding);
          } catch {
            throw new CopyReservationUnknownError('incoherent');
          }
          // The reservation is the attempt, its receipt and the audit event the receipt names (by its exact sequence
          // number, a primary-key read), written together. The event must carry the digest of THIS record.
          const digest = reservationBindingDigest(binding);
          const receipt = await tx.artifactCopyReceipt.findUnique({
            where: { attemptId: attempt.id },
          });
          const event =
            receipt === null
              ? null
              : await tx.auditEvent.findUnique({ where: { seq: receipt.auditSeq } });
          if (
            receipt === null ||
            event === null ||
            receipt.bindingDigest !== digest ||
            event.action !== 'artifact.copy.reserved' ||
            event.outcome !== 'success' ||
            event.objectType !== 'server' ||
            event.objectId !== attempt.serverId ||
            attempt.reservedById === null ||
            event.actorId !== attempt.reservedById ||
            event.details !== canonicalDetails(reservationAuditDetails(binding))
          ) {
            throw new CopyReservationUnknownError('incoherent');
          }
          return Object.freeze({
            id: attempt.id,
            reservedAt: attempt.reservedAt.toISOString(),
            binding,
          }) satisfies CopyReservation;
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
          timeout: TRANSACTION_MS,
        },
      );
    } catch (error) {
      if (error instanceof CopyReservationUnknownError) {
        throw error;
      }
      throw new CopyReservationUnknownError('outcome_unknown', { cause: error });
    }
  }

  /**
   * The one transaction, under READ COMMITTED: settings, a look for anything taken, the original bindings, then the
   * attempt, both entries, the strict audit event and the receipt. The database refuses the commit of an attempt
   * without its exact entries and its receipt; this order only satisfies that.
   */
  private async write(
    actor: { readonly id: string; readonly name: string },
    request: CopyBinding,
    meta: Pick<RequestMeta, 'ip' | 'requestId'>,
  ): Promise<CopyReservation> {
    return this.db.$transaction(
      async (tx) => {
        // Local to this transaction: the commit of a reservation is flushed to this server's own WAL whatever the
        // session inherited. Nothing is claimed about a standby.
        await tx.$executeRaw`SET LOCAL synchronous_commit TO on`;
        await this.assertDurable(tx);
        // Look before writing, and before anything about the present: the action, the attempt ID, the logical slot
        // and both entry keys as held. The usual conflict is then a plain refusal, and an exact replay is found
        // before a moved destination can refuse it. This is courtesy and a clearer error, not the guarantee: the
        // unique indexes are the wall for two writers that look at the same time (the loser fails on the index and
        // ends in the same classification), and the one registry of physical keys is the wall for the keys.
        const keys = [request.finalKey, request.witnessKey];
        const taken =
          (await tx.artifactCopyAttempt.findFirst({
            where: {
              OR: [
                { actionId: request.actionId },
                { id: request.attemptId },
                { serverId: request.serverId, name: request.name, version: request.version },
              ],
            },
            select: { id: true },
          })) ??
          (await tx.artifactCopyHold.findFirst({
            where: { namespace: request.namespace, entryKey: { in: keys } },
            select: { attemptId: true },
          }));
        if (taken !== null) {
          throw new Collision();
        }
        // A change of the destination or of an access entry takes this lock exclusively, so none can commit between
        // the check below and this commit. A writer that waits here reads the latest committed revision afterwards:
        // READ COMMITTED takes a new snapshot for every statement.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${SERVERS_LOCK_KEY})`;
        const server = await tx.server.findUnique({
          where: { id: request.serverId },
          select: { sshDestinationRevision: true },
        });
        if (server === null) {
          throw new CopyReservationRefusedError('server_missing');
        }
        if (server.sshDestinationRevision !== request.sshDestinationRevision) {
          throw new CopyReservationRefusedError('destination_changed');
        }
        if (request.access !== null) {
          const access = await tx.serverAccess.findUnique({
            where: { id: request.access.id },
            select: { serverId: true, bindingRevision: true },
          });
          if (
            access?.serverId !== request.serverId ||
            access.bindingRevision !== request.access.bindingRevision
          ) {
            throw new CopyReservationRefusedError('access_changed');
          }
        }
        // A copy that predates this record is never adopted: it conflicts with an absent baseline.
        const projected = await tx.serverArtifact.findUnique({
          where: {
            serverId_name_version: {
              serverId: request.serverId,
              name: request.name,
              version: request.version,
            },
          },
          select: { id: true },
        });
        if (projected !== null) {
          throw new CopyReservationRefusedError('copy_exists');
        }
        // The parent first: its three reverse foreign keys are deferred to the commit, where the database demands
        // its exact entries and its receipt.
        const attempt = await tx.artifactCopyAttempt.create({
          data: {
            id: request.attemptId,
            actionId: request.actionId,
            serverId: request.serverId,
            sshDestinationRevision: request.sshDestinationRevision,
            destination: request.destination,
            accessId: request.access?.id ?? null,
            accessBindingRevision: request.access?.bindingRevision ?? null,
            expectedUid: request.expectedUid,
            name: request.name,
            version: request.version,
            file: request.file,
            mode: request.mode,
            size: request.size,
            sha256: request.sha256,
            namespace: request.namespace,
            finalKey: request.finalKey,
            witnessKey: request.witnessKey,
            reservedById: actor.id,
          },
        });
        // One canonical order for every writer (by key), so two attempts that hold the same two entries in opposite
        // roles meet at the first of them and one waits for the other instead of both waiting for each other.
        const entries = [
          { role: 'final', entryKey: request.finalKey },
          { role: 'witness', entryKey: request.witnessKey },
        ].sort((a, b) => (a.entryKey < b.entryKey ? -1 : a.entryKey > b.entryKey ? 1 : 0));
        for (const [index, entry] of entries.entries()) {
          await tx.artifactCopyHold.create({
            data: {
              attemptId: attempt.id,
              role: entry.role,
              namespace: request.namespace,
              entryKey: entry.entryKey,
            },
          });
          if (index === 0) {
            await this.hooks.afterFirstHold?.();
          }
        }
        // Strict: the audit event is part of this transaction, so there is no intent without its record. Its
        // sequence number comes from the same trusted append path every other event takes.
        const auditSeq = await this.audit.recordSequenced(
          {
            action: 'artifact.copy.reserved',
            outcome: 'success',
            actor,
            object: { type: 'server', id: request.serverId },
            details: reservationAuditDetails(request),
            meta,
          },
          tx,
        );
        await tx.artifactCopyReceipt.create({
          data: {
            attemptId: attempt.id,
            auditSeq,
            bindingDigest: reservationBindingDigest(request),
          },
        });
        await this.hooks.beforeCommit?.(tx);
        return Object.freeze({
          id: attempt.id,
          reservedAt: attempt.reservedAt.toISOString(),
          binding: copyOf(request),
        }) satisfies CopyReservation;
      },
      { timeout: TRANSACTION_MS, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
  }
}
