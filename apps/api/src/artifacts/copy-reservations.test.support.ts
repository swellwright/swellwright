import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { type Database, Prisma } from '@swellwright/db';

import {
  type CopyBinding,
  ArtifactCopyReservations,
  CopyReservationRefusedError,
} from './copy-reservations.js';

/** Synthetic fixtures for the copy intent store tests. Nothing here is a real server, path or credential. */

export const actor = { id: randomUUID(), name: 'tester' } as const;
export const meta = { ip: '192.0.2.1', requestId: 'req-copy' } as const;
export const SHA = 'a'.repeat(64);

export interface Seed {
  readonly serverId: string;
  readonly accessId: string;
  readonly otherServerId: string;
  readonly otherAccessId: string;
}

export async function seed(db: Database['client']): Promise<Seed> {
  const secret = await db.secret.create({
    data: {
      name: `copy-secret-${randomUUID()}`,
      type: 'ssh_password',
      ciphertext: new Uint8Array(1),
      wrappedDek: new Uint8Array(1),
    },
  });
  const server = await db.server.create({
    data: { name: `copy-${randomUUID().slice(0, 8)}`, address: 'node.example.invalid' },
  });
  const other = await db.server.create({
    data: { name: `copy-${randomUUID().slice(0, 8)}`, address: 'other.example.invalid' },
  });
  const access = await db.serverAccess.create({
    data: { serverId: server.id, method: 'password', username: 'deploy', secretId: secret.id },
  });
  const otherAccess = await db.serverAccess.create({
    data: { serverId: other.id, method: 'password', username: 'deploy', secretId: secret.id },
  });
  return {
    serverId: server.id,
    accessId: access.id,
    otherServerId: other.id,
    otherAccessId: otherAccess.id,
  };
}

let counter = 0;

/** A distinct, valid request every time; the second argument overrides single fields. */
export function request(seeded: Seed, over: Partial<CopyBinding> = {}): CopyBinding {
  counter += 1;
  return {
    actionId: randomUUID(),
    attemptId: randomUUID(),
    serverId: seeded.serverId,
    sshDestinationRevision: 1,
    destination: 'user',
    access: { id: seeded.accessId, bindingRevision: 1 },
    expectedUid: 1000,
    name: 'fixture-tool',
    version: `1.0.${String(counter)}`,
    file: 'fixture.sh',
    mode: 0o755,
    size: 10,
    sha256: SHA,
    namespace: '/synthetic/namespace',
    finalKey: `final-${String(counter)}-${randomUUID().slice(0, 8)}`,
    witnessKey: `witness-${String(counter)}-${randomUUID().slice(0, 8)}`,
    ...over,
  };
}

/**
 * The store under test on the development stand. PGlite runs with `fsync` off, so the store's own check would refuse
 * every write; this subclass skips it only when the connection itself says `fsync` is off, and keeps the real check
 * when it says `on` (a real PostgreSQL). The production class has no option to skip the check.
 */
export class StandStore extends ArtifactCopyReservations {
  protected override async assertDurable(tx: Prisma.TransactionClient): Promise<void> {
    const [setting] = await tx.$queryRaw<{ v: string }[]>`SELECT current_setting('fsync') AS v`;
    if (setting?.v === 'on') await super.assertDurable(tx);
  }
}

export const counts = async (db: Database['client']) => ({
  attempts: await db.artifactCopyAttempt.count(),
  holds: await db.artifactCopyHold.count(),
  receipts: await db.artifactCopyReceipt.count(),
  events: await db.auditEvent.count({ where: { action: 'artifact.copy.reserved' } }),
});

export async function refused(work: Promise<unknown>, reason: string): Promise<void> {
  await assert.rejects(work, (error: unknown) => {
    assert.ok(error instanceof CopyReservationRefusedError, String(error));
    assert.equal(error.reason, reason);
    return true;
  });
}

/**
 * Everything a read-only operation must leave as it found it: row counts, the head of the audit chain and the
 * transaction that wrote each row (`xmin`), so an update that keeps the counts is seen too.
 */
export async function footprint(database: Database) {
  const db = database.client;
  const schema = database.schemaIdentifier;
  const [head] = await db.$queryRaw<{ seq: bigint | null; hash: string | null }[]>`
    SELECT (SELECT max(seq) FROM ${schema}."audit_events") AS seq,
           (SELECT hash FROM ${schema}."audit_events" ORDER BY seq DESC LIMIT 1) AS hash`;
  const attempts = await db.$queryRaw<{ id: string; xmin: string }[]>`
    SELECT id::text AS id, xmin::text AS xmin FROM ${schema}."artifact_copy_attempts" ORDER BY id`;
  const holds = await db.$queryRaw<{ id: string; xmin: string }[]>`
    SELECT (attempt_id::text || role) AS id, xmin::text AS xmin FROM ${schema}."artifact_copy_holds" ORDER BY 1`;
  const receipts = await db.$queryRaw<{ id: string; xmin: string }[]>`
    SELECT attempt_id::text AS id, xmin::text AS xmin FROM ${schema}."artifact_copy_receipts" ORDER BY 1`;
  return { counts: await counts(db), head, attempts, holds, receipts };
}

/** What `rawInsert` writes. A part left out is a part that is missing; a value given replaces the proper one. */
export interface RawParts {
  /** Replaces columns of the attempt row (a SQL literal each, so a defect can be written as one). */
  readonly attempt?: Readonly<Record<string, string>> | false;
  /** The held entries, by role and key; the proper two when not given. */
  readonly holds?: readonly { readonly role: string; readonly key: string }[] | undefined;
  /** The receipt; the proper shape (given sequence and digest) when given, none when left out. */
  readonly receipt?: { readonly seq: bigint | number; readonly digest: string } | undefined;
}

const literal = (value: string): Prisma.Sql => Prisma.raw(`'${value.replaceAll("'", "''")}'`);

/**
 * Writes an attempt, held entries and a receipt in ONE statement (data-modifying CTEs), so a deferred constraint is
 * judged exactly once, at the commit of that statement. That is what a writer that is not the store could do.
 */
export async function rawInsert(
  database: Database,
  binding: CopyBinding,
  parts: RawParts = {},
): Promise<void> {
  const s = database.schemaIdentifier;
  const over = parts.attempt === false ? {} : (parts.attempt ?? {});
  const value = (column: string, proper: Prisma.Sql): Prisma.Sql =>
    over[column] === undefined ? proper : Prisma.raw(over[column]);
  const access = binding.access;
  const attempt = Prisma.sql`a AS (
    INSERT INTO ${s}."artifact_copy_attempts"
      (id, action_id, server_id, ssh_destination_revision, destination, access_id, access_binding_revision,
       expected_uid, name, version, file_name, mode, size, sha256, namespace, final_key, witness_key, reserved_by_id)
    VALUES (${value('id', Prisma.sql`${binding.attemptId}::uuid`)}, ${binding.actionId}::uuid,
            ${binding.serverId}::uuid, ${value('revision', Prisma.sql`${binding.sshDestinationRevision}`)},
            ${value('destination', literal(binding.destination))}::text::${s}."artifact_destination",
            ${value('access_id', access === null ? Prisma.sql`NULL` : Prisma.sql`${access.id}::uuid`)},
            ${value('access_revision', access === null ? Prisma.sql`NULL` : Prisma.sql`${access.bindingRevision}`)},
            ${binding.expectedUid}, ${binding.name},
            ${value('version', Prisma.sql`${binding.version}`)}, ${binding.file}, ${binding.mode}, ${binding.size},
            ${binding.sha256}, ${binding.namespace},
            ${value('final_key', Prisma.sql`${binding.finalKey}`)},
            ${value('witness_key', Prisma.sql`${binding.witnessKey}`)}, ${actor.id}::uuid))`;
  const holds = parts.holds ?? [
    { role: 'final', key: binding.finalKey },
    { role: 'witness', key: binding.witnessKey },
  ];
  const heldValues = holds.map(
    ({ role, key }) =>
      Prisma.sql`(${binding.attemptId}::uuid, ${role}, ${binding.namespace}, ${key})`,
  );
  const held =
    heldValues.length === 0
      ? Prisma.empty
      : Prisma.sql`, h AS (INSERT INTO ${s}."artifact_copy_holds" (attempt_id, role, namespace, entry_key)
          VALUES ${Prisma.join(heldValues)})`;
  const receipt =
    parts.receipt === undefined
      ? Prisma.empty
      : Prisma.sql`, r AS (INSERT INTO ${s}."artifact_copy_receipts" (attempt_id, audit_seq, binding_digest)
          VALUES (${binding.attemptId}::uuid, ${BigInt(parts.receipt.seq)}, ${parts.receipt.digest}))`;
  await database.client.$executeRaw`WITH ${attempt}${held}${receipt} SELECT 1`;
}

let seqCounter = 1_000_000_000n;
/** A sequence number no audit event has: a receipt names one by number alone, with no key to the chain. */
export const freshSeq = (): bigint => ++seqCounter;

/** What a database refuses on a CHECK constraint, however the driver words it. */
export const isCheckViolation = (error: unknown): boolean =>
  /23514|check constraint/iu.test(
    `${(error as Error).message} ${JSON.stringify((error as { meta?: unknown }).meta ?? {})}`,
  );

/** What a database refuses on a foreign key or a unique index, however the driver words it. */
export const isForeignKeyViolation = (error: unknown): boolean =>
  /23503|P2003|foreign key/iu.test(
    `${(error as Error).message} ${(error as { code?: string }).code ?? ''} ${JSON.stringify((error as { meta?: unknown }).meta ?? {})}`,
  );

export const isUniqueViolation = (error: unknown): boolean =>
  /23505|P2002|unique constraint/iu.test(
    `${(error as Error).message} ${(error as { code?: string }).code ?? ''} ${JSON.stringify((error as { meta?: unknown }).meta ?? {})}`,
  );
