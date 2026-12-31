import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';

import {
  ENROLLMENT_ATTESTATION,
  ENROLLMENT_CTES,
  ENROLLMENT_RELATION_NAMES,
  ENROLLMENT_TABLES,
} from './enrollment-catalog.js';
import { RUNTIME_TABLE_PRIVILEGES } from './runtime-acl.js';

const sql = readFileSync(
  new URL(
    '../prisma/migrations/20261231000000_enrollment_preflight/migration.sql',
    import.meta.url,
  ),
  'utf8',
);

it('names exactly the tables and indexes the migration creates', () => {
  const created = [
    ...[...sql.matchAll(/^CREATE TABLE "([a-z_]+)"/gmu)].map((match) => String(match[1])),
    ...[...sql.matchAll(/^CREATE (?:UNIQUE )?INDEX "([a-z_]+)"/gmu)].map((match) =>
      String(match[1]),
    ),
    ...[...sql.matchAll(/CONSTRAINT "([a-z_]+_pkey)" PRIMARY KEY/gu)].map((match) =>
      String(match[1]),
    ),
  ];
  assert.deepEqual([...created].sort(), [...ENROLLMENT_RELATION_NAMES].sort());
  assert.deepEqual(
    [...sql.matchAll(/^CREATE TABLE "([a-z_]+)"/gmu)].map((match) => match[1]),
    [...ENROLLMENT_TABLES],
  );
});

it('changes nothing that exists: no ALTER of an existing table but the three constraints on the new ones', () => {
  const statements = sql
    .split('\n')
    .filter((line) => !line.startsWith('--'))
    .join('\n')
    .replaceAll(/ON (?:DELETE|UPDATE) RESTRICT/gu, '');
  assert.ok(
    !/\bDROP\b|\bUPDATE\b|\bDELETE\b|\bINSERT\b|\bTRIGGER\b|\bFUNCTION\b|\bGRANT\b/u.test(
      statements,
    ),
  );
  for (const [, table] of statements.matchAll(/ALTER TABLE "([a-z_]+)"/gu)) {
    assert.ok((ENROLLMENT_TABLES as readonly string[]).includes(String(table)), String(table));
  }
});

it('lets the runtime login add rows to the three tables and nothing more', () => {
  for (const table of ENROLLMENT_TABLES) {
    assert.deepEqual(RUNTIME_TABLE_PRIVILEGES[table], ['SELECT', 'INSERT'], table);
  }
});

it('compares every check of the migration as written there', () => {
  // The CHECK expressions are compared as PostgreSQL 17 deparses them; the source forms must be the ones the catalog
  // was written from, so a changed source cannot silently pass.
  for (const fragment of [
    "'^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$'",
    "'^[0-9a-f]{64}$'",
    "\"outcome\" IN ('checked', 'login_failed', 'unreadable', 'refused')",
    "(\"verdict\" IS NULL OR \"verdict\" IN ('ready', 'blocked', 'incomplete'))",
  ]) {
    assert.ok(sql.includes(fragment), fragment);
  }
  for (const text of [ENROLLMENT_CTES, ENROLLMENT_ATTESTATION]) {
    assert.ok(text.includes("''checked''::character varying, ''login_failed''::character varying"));
    assert.ok(text.includes('enrollment_preflight_results_attempt_fkey'));
  }
});
