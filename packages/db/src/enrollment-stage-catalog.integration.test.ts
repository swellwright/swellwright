import assert from 'node:assert/strict';
import { it } from 'node:test';

import pg from 'pg';

import { assertEnrollmentStageCatalog, RuntimeAclError } from './runtime-acl.js';
import { createIsolatedDatabase } from './testing.js';

/**
 * The read-only attestation the runtime login makes before it uses the records of the right to one send (ADR 0061): the
 * same catalog rules the migration coordinator applies, with nothing but the catalog to go on. The shipped migrations are
 * applied to a schema of their own, one mutation per schema.
 */
const url = process.env['SW_TEST_DATABASE_URL'];
const skip = url ? false : 'requires a PostgreSQL test database';

async function attest(mutation: string | undefined): Promise<string> {
  assert.ok(url);
  const isolated = await createIsolatedDatabase(url);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    if (mutation !== undefined) {
      await client.query(mutation.replaceAll('{S}', `"${isolated.schema}"`));
    }
    const owner = (
      await client.query<{ oid: string }>(
        'SELECT oid::text FROM pg_catalog.pg_roles WHERE rolname = current_user',
      )
    ).rows[0]?.oid;
    assert.ok(owner);
    try {
      await assertEnrollmentStageCatalog(client, isolated.schema, owner);
      return 'attested';
    } catch (error) {
      assert.ok(error instanceof RuntimeAclError, String(error));
      return error.reason;
    }
  } finally {
    await client.end();
    await isolated.drop();
  }
}

it(
  'attests the exact tables of the right to one send from the catalog alone',
  { skip, timeout: 120_000 },
  async () => {
    assert.equal(await attest(undefined), 'attested');
  },
);

for (const [label, sql] of [
  [
    'a dropped CHECK',
    'ALTER TABLE {S}.enrollment_stage_attempts DROP CONSTRAINT enrollment_stage_attempts_check',
  ],
  [
    'a weakened CHECK of the events',
    `ALTER TABLE {S}.enrollment_stage_events DROP CONSTRAINT enrollment_stage_events_check;
     ALTER TABLE {S}.enrollment_stage_events ADD CONSTRAINT enrollment_stage_events_check CHECK (seq >= 1)`,
  ],
  ['a missing guard key', 'DROP INDEX {S}.enrollment_stage_attempts_guard_key'],
  ['a missing one-choice key', 'DROP INDEX {S}.enrollment_stage_events_choice_key'],
  ['a missing READY key', 'DROP INDEX {S}.enrollment_stage_events_ready_key'],
  ['a missing request ID key', 'DROP INDEX {S}.enrollment_stage_attempts_request_key'],
  [
    'a guard key that has the generation in it',
    `DROP INDEX {S}.enrollment_stage_attempts_guard_key;
     CREATE UNIQUE INDEX enrollment_stage_attempts_guard_key ON {S}.enrollment_stage_attempts (slot, epoch, generation)`,
  ],
  [
    'a partial one-choice key',
    `DROP INDEX {S}.enrollment_stage_events_choice_key;
     CREATE UNIQUE INDEX enrollment_stage_events_choice_key ON {S}.enrollment_stage_events (choice_key) WHERE kind = 'dispatch'`,
  ],
  [
    'an extra index',
    'CREATE INDEX enrollment_stage_extra_idx ON {S}.enrollment_stage_attempts (server_id)',
  ],
  [
    'a nullable column',
    'ALTER TABLE {S}.enrollment_stage_attempts ALTER COLUMN request_id DROP NOT NULL',
  ],
  ['an extra column', 'ALTER TABLE {S}.enrollment_stage_plans ADD COLUMN extra integer'],
  ['a changed size', 'ALTER TABLE {S}.enrollment_stage_targets ALTER COLUMN slot TYPE varchar(65)'],
  [
    'a dropped default',
    'ALTER TABLE {S}.enrollment_stage_events ALTER COLUMN occurred_at DROP DEFAULT',
  ],
  [
    'a dropped release foreign key',
    'ALTER TABLE {S}.enrollment_stage_releases DROP CONSTRAINT enrollment_stage_releases_event_fkey',
  ],
  [
    'a dropped previous-epoch foreign key',
    'ALTER TABLE {S}.enrollment_stage_attempts DROP CONSTRAINT enrollment_stage_attempts_prev_fkey',
  ],
  [
    'a cascading foreign key',
    `ALTER TABLE {S}.enrollment_stage_events DROP CONSTRAINT enrollment_stage_events_attempt_fkey;
     ALTER TABLE {S}.enrollment_stage_events ADD CONSTRAINT enrollment_stage_events_attempt_fkey FOREIGN KEY (attempt_id) REFERENCES {S}.enrollment_stage_attempts (id) ON DELETE CASCADE ON UPDATE RESTRICT`,
  ],
  [
    'a trigger',
    `CREATE FUNCTION {S}.enrollment_stage_noop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
     CREATE TRIGGER enrollment_stage_rewrite BEFORE UPDATE ON {S}.enrollment_stage_events FOR EACH ROW EXECUTE FUNCTION {S}.enrollment_stage_noop()`,
  ],
  ['row level security', 'ALTER TABLE {S}.enrollment_stage_plans ENABLE ROW LEVEL SECURITY'],
  ['a missing table', 'DROP TABLE {S}.enrollment_stage_releases CASCADE'],
] as const) {
  it(`refuses ${label}`, { skip, timeout: 120_000 }, async () => {
    assert.equal(await attest(sql), 'unexpected_catalog');
  });
}
