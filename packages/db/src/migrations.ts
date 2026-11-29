import { readdir } from 'node:fs/promises';

import { DatabaseNotReadyError } from './errors.js';
import type { PrismaClient } from './generated/client.js';
import { aclIdentifier, MIGRATION_HISTORY_TABLE, type RuntimeAclClient } from './runtime-acl.js';

const MIGRATIONS_DIR = new URL('../prisma/migrations/', import.meta.url);
const MIGRATION_NAME = /^\d{14}_[a-z0-9_]+$/u;

/** Names of the migrations shipped with this build, oldest first. */
export async function shippedMigrations(dir: URL = MIGRATIONS_DIR): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && MIGRATION_NAME.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

interface MigrationRow {
  migration_name: string;
}

function historyTable(schema: string): string {
  return `${aclIdentifier(schema)}.${aclIdentifier(MIGRATION_HISTORY_TABLE)}`;
}

function selectHistory(table: string): string {
  return `SELECT migration_name FROM ${table}\nWHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`;
}

/** Names of the migrations the named schema has finished applying. An unmigrated schema has none. */
export async function appliedMigrations(
  client: PrismaClient,
  schema = 'public',
): Promise<Set<string>> {
  const name = historyTable(schema);
  const table = await client.$queryRaw<{ present: boolean }[]>`
    SELECT pg_catalog.to_regclass(${name}) IS NOT NULL AS present`;
  if (table[0]?.present !== true) {
    return new Set();
  }
  const rows = await client.$queryRawUnsafe<MigrationRow[]>(selectHistory(name));
  return new Set(rows.map((row) => row.migration_name));
}

/** The managed probe already verified this relation and its column ACLs inside its transaction. */
export async function runtimeMigrations(
  client: RuntimeAclClient,
  schema: string,
): Promise<Set<string>> {
  const { rows } = await client.query<MigrationRow>(selectHistory(historyTable(schema)));
  return new Set(rows.map(({ migration_name }) => migration_name));
}

/**
 * Compares the migrations shipped with this build with those the database has applied.
 * Returns `undefined` when they match.
 */
export function schemaProblem(
  shipped: readonly string[],
  applied: ReadonlySet<string>,
): DatabaseNotReadyError | undefined {
  const pending = shipped.filter((name) => !applied.has(name));
  if (pending.length > 0) {
    return new DatabaseNotReadyError(
      'MIGRATIONS_PENDING',
      `${String(pending.length)} migration(s) not applied`,
    );
  }
  const known = new Set(shipped);
  if ([...applied].some((name) => !known.has(name))) {
    return new DatabaseNotReadyError(
      'SCHEMA_AHEAD',
      'the database has migrations this build lacks',
    );
  }
  return undefined;
}
