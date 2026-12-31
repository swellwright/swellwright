import assert from 'node:assert/strict';
import { it } from 'node:test';

import pg from 'pg';

import { assertEnrollmentCatalog, RuntimeAclError } from './runtime-acl.js';
import { createIsolatedDatabase } from './testing.js';

/**
 * The read-only attestation the runtime login makes before it uses the enrollment records (ADR 0060): the same catalog
 * rules the migration coordinator applies, with nothing but the catalog to go on. The shipped migrations are applied to
 * a schema of their own, one mutation per schema.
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
      await assertEnrollmentCatalog(client, isolated.schema, owner);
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
  'attests the exact enrollment tables from the catalog alone',
  { skip, timeout: 120_000 },
  async () => {
    assert.equal(await attest(undefined), 'attested');
  },
);

const ATTEMPT_FK = 'enrollment_preflight_results_attempt_fkey';

for (const [label, sql] of [
  [
    'a dropped CHECK',
    'ALTER TABLE {S}.enrollment_confirmations DROP CONSTRAINT enrollment_confirmations_check',
  ],
  [
    'a weakened CHECK of the results',
    `ALTER TABLE {S}.enrollment_preflight_results DROP CONSTRAINT enrollment_preflight_results_check;
     ALTER TABLE {S}.enrollment_preflight_results ADD CONSTRAINT enrollment_preflight_results_check CHECK (duration_ms >= 0)`,
  ],
  ['a missing request ID key', 'DROP INDEX {S}.enrollment_preflight_attempts_request_key'],
  ['a missing confirmation key', 'DROP INDEX {S}.enrollment_confirmations_key'],
  [
    'an extra index',
    'CREATE INDEX enrollment_extra_idx ON {S}.enrollment_confirmations (server_id)',
  ],
  [
    'a nullable column',
    'ALTER TABLE {S}.enrollment_preflight_attempts ALTER COLUMN request_id DROP NOT NULL',
  ],
  ['an extra column', 'ALTER TABLE {S}.enrollment_confirmations ADD COLUMN extra integer'],
  [
    'a changed size',
    'ALTER TABLE {S}.enrollment_confirmations ALTER COLUMN algorithm TYPE varchar(33)',
  ],
  [
    'a dropped default',
    'ALTER TABLE {S}.enrollment_preflight_attempts ALTER COLUMN requested_at DROP DEFAULT',
  ],
  [
    'a dropped foreign key',
    `ALTER TABLE {S}.enrollment_preflight_results DROP CONSTRAINT ${ATTEMPT_FK}`,
  ],
  [
    'a cascading foreign key',
    `ALTER TABLE {S}.enrollment_preflight_results DROP CONSTRAINT ${ATTEMPT_FK};
     ALTER TABLE {S}.enrollment_preflight_results ADD CONSTRAINT ${ATTEMPT_FK} FOREIGN KEY (attempt_id) REFERENCES {S}.enrollment_preflight_attempts (id) ON DELETE CASCADE ON UPDATE RESTRICT`,
  ],
  [
    'a trigger',
    `CREATE FUNCTION {S}.enrollment_noop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
     CREATE TRIGGER enrollment_rewrite BEFORE UPDATE ON {S}.enrollment_confirmations FOR EACH ROW EXECUTE FUNCTION {S}.enrollment_noop()`,
  ],
  ['row level security', 'ALTER TABLE {S}.enrollment_confirmations ENABLE ROW LEVEL SECURITY'],
  ['a missing table', 'DROP TABLE {S}.enrollment_preflight_results'],
] as const) {
  it(`refuses ${label}`, { skip, timeout: 120_000 }, async () => {
    assert.equal(await attest(sql), 'unexpected_catalog');
  });
}
