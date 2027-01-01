import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';

import {
  ENROLLMENT_STAGE_ATTESTATION,
  ENROLLMENT_STAGE_CTES,
  ENROLLMENT_STAGE_RELATION_NAMES,
  ENROLLMENT_STAGE_TABLES,
} from './enrollment-stage-catalog.js';
import { RUNTIME_TABLE_PRIVILEGES } from './runtime-acl.js';

const sql = readFileSync(
  new URL(
    '../prisma/migrations/20261231120000_enrollment_stage_guard/migration.sql',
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
  assert.deepEqual([...created].sort(), [...ENROLLMENT_STAGE_RELATION_NAMES].sort());
  assert.deepEqual(
    [...sql.matchAll(/^CREATE TABLE "([a-z_]+)"/gmu)].map((match) => match[1]),
    [...ENROLLMENT_STAGE_TABLES],
  );
});

it('changes nothing that exists, has no trigger or routine, and writes no row', () => {
  const statements = sql
    .split('\n')
    .filter((line) => !line.startsWith('--'))
    .join('\n')
    .replaceAll(/ON (?:DELETE|UPDATE) RESTRICT/gu, '');
  assert.ok(
    !/\bDROP\b|\bUPDATE\b|\bDELETE\b|\bINSERT\b|\bTRIGGER\b|\bFUNCTION\b|\bGRANT\b|\bTRUNCATE\b/u.test(
      statements,
    ),
  );
  for (const [, table] of statements.matchAll(/ALTER TABLE "([a-z_]+)"/gu)) {
    assert.ok(
      (ENROLLMENT_STAGE_TABLES as readonly string[]).includes(String(table)),
      String(table),
    );
  }
});

it('lets the runtime login add rows to the five tables and nothing more', () => {
  for (const table of ENROLLMENT_STAGE_TABLES) {
    assert.deepEqual(RUNTIME_TABLE_PRIVILEGES[table], ['SELECT', 'INSERT'], table);
  }
});

it('holds the guard, the one choice and the release to keys of the migration', () => {
  // The unique place of a guard has no generation or alias in it: whatever the generation, two attempts of one target meet.
  assert.ok(
    sql.includes(
      'CREATE UNIQUE INDEX "enrollment_stage_attempts_guard_key" ON "enrollment_stage_attempts"("slot", "epoch");',
    ),
  );
  // One choice and one READY per attempt are unique keys that equal the attempt's ID exactly for them.
  assert.ok(sql.includes('ON "enrollment_stage_events"("choice_key")'));
  assert.ok(sql.includes('ON "enrollment_stage_events"("ready_key")'));
  assert.ok(sql.includes('"choice_key" = "attempt_id"'));
  // A later epoch names the release of the epoch before it; a release names an abandon event of its own attempt.
  assert.ok(
    sql.includes('FOREIGN KEY ("slot", "prev_epoch") REFERENCES "enrollment_stage_releases"'),
  );
  assert.ok(
    sql.includes(
      'FOREIGN KEY ("event_id", "attempt_id", "kind") REFERENCES "enrollment_stage_events"("id", "attempt_id", "kind")',
    ),
  );
  assert.ok(sql.includes(`"kind" = 'abandon'`));
  for (const text of [ENROLLMENT_STAGE_CTES, ENROLLMENT_STAGE_ATTESTATION]) {
    assert.ok(text.includes('enrollment_stage_attempts_guard_key'));
    assert.ok(text.includes('enrollment_stage_releases_event_fkey'));
    assert.ok(text.includes('enrollment_stage_events_choice_key'));
  }
});
