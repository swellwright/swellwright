import assert from 'node:assert/strict';
import { it } from 'node:test';

import pg from 'pg';

import { assertM4aCatalog, RuntimeAclError } from './runtime-acl.js';
import { createIsolatedDatabase } from './testing.js';

/**
 * The read-only attestation the runtime login makes before it uses the M4a records (ADR 0057): the same catalog rules the
 * migration coordinator applies, with nothing but the catalog to go on. The shipped migrations are applied to a schema of
 * their own, one mutation per schema.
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
      await assertM4aCatalog(client, isolated.schema, owner);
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
  'attests the exact M4a record tables from the catalog alone',
  { skip, timeout: 120_000 },
  async () => {
    assert.equal(await attest(undefined), 'attested');
  },
);

const RELEASE_REF =
  'FOREIGN KEY (attempt_id, release_kind) REFERENCES {S}.m4a_guard_releases (attempt_id, kind) ON DELETE RESTRICT ON UPDATE RESTRICT';
const reAdd = (table: string, name: string, sql: string) =>
  `ALTER TABLE {S}.${table} DROP CONSTRAINT ${name}; ALTER TABLE {S}.${table} ADD CONSTRAINT ${name} ${sql}`;
/**
 * Disables one internal trigger of the foreign key `constraint` (declared on `owner`) that sits on `table`, and nothing
 * else. Fails when there is no such trigger, so the case cannot pass vacuously.
 */
const disableInternal = (table: string, owner: string, constraint: string) =>
  `DO $$
   DECLARE name text;
   BEGIN
     SELECT t.tgname INTO STRICT name
       FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_constraint c ON c.oid = t.tgconstraint
      WHERE t.tgisinternal AND c.contype = 'f' AND c.conname = '${constraint}'
        AND c.conrelid = '{S}.${owner}'::regclass AND t.tgrelid = '{S}.${table}'::regclass
      ORDER BY t.tgname LIMIT 1;
     EXECUTE pg_catalog.format('ALTER TABLE {S}.${table} DISABLE TRIGGER %I', name);
   END $$`;

for (const [label, sql] of [
  ['a missing slot generation unique index', 'DROP INDEX {S}.m4a_attempts_slot_generation_key'],
  ['a missing reserve-once unique index', 'DROP INDEX {S}.m4a_attempts_approval_id_key'],
  ['a missing one-decision-per-run unique index', 'DROP INDEX {S}.m4a_decisions_run_id_key'],
  [
    // Two first holders of one slot would both pass a unique index that leaves generation 1 out.
    'a partial slot generation index in place of the real one',
    `DROP INDEX {S}.m4a_attempts_slot_generation_key;
     CREATE UNIQUE INDEX m4a_attempts_slot_generation_key ON {S}.m4a_attempts (target_epoch, slot, generation) WHERE generation > 1`,
  ],
  ['an extra index', 'CREATE INDEX x_extra ON {S}.m4a_attempts (slot)'],
  [
    // A claim and an abandonment of one attempt would both fit a key that includes the kind.
    'a dispatch key that lets an attempt be claimed and abandoned',
    `ALTER TABLE {S}.m4a_dispatches DROP CONSTRAINT m4a_dispatches_pkey;
     ALTER TABLE {S}.m4a_dispatches ADD CONSTRAINT m4a_dispatches_pkey PRIMARY KEY (attempt_id, kind)`,
  ],
  [
    'a dropped envelope key of a dispatch',
    'ALTER TABLE {S}.m4a_dispatches DROP CONSTRAINT m4a_dispatches_request_fkey',
  ],
  [
    'a dropped chain key (a next generation without a released one)',
    'ALTER TABLE {S}.m4a_attempts DROP CONSTRAINT m4a_attempts_previous_fkey',
  ],
  [
    'a dropped release-to-outcome key',
    'ALTER TABLE {S}.m4a_guard_releases DROP CONSTRAINT m4a_guard_releases_outcome_fkey',
  ],
  [
    'an outcome-to-release key that is not deferrable',
    reAdd('m4a_outcomes', 'm4a_outcomes_release_fkey', RELEASE_REF),
  ],
  [
    'a resolution-to-release key that is deferrable but checked at once',
    reAdd(
      'm4a_resolutions',
      'm4a_resolutions_release_fkey',
      `${RELEASE_REF} DEFERRABLE INITIALLY IMMEDIATE`,
    ),
  ],
  [
    'a cascading attempt-to-request key',
    reAdd(
      'm4a_attempts',
      'm4a_attempts_request_fkey',
      `FOREIGN KEY (attempt_id, run_id, approval_id, direction, target_epoch, slot) REFERENCES {S}.m4a_requests (attempt_id, run_id, approval_id, direction, target_epoch, slot) ON DELETE CASCADE ON UPDATE RESTRICT`,
    ),
  ],
  [
    'a dropped audit key',
    'ALTER TABLE {S}.m4a_attempts DROP CONSTRAINT m4a_attempts_audit_seq_fkey',
  ],
  [
    'a dropped CHECK on the guard of an outcome',
    'ALTER TABLE {S}.m4a_outcomes DROP CONSTRAINT m4a_outcomes_guard_check',
  ],
  [
    'a guard CHECK that lets a lost outcome release',
    `ALTER TABLE {S}.m4a_outcomes DROP CONSTRAINT m4a_outcomes_guard_check;
     ALTER TABLE {S}.m4a_outcomes ADD CONSTRAINT m4a_outcomes_guard_check CHECK (guard IN ('released', 'retained'))`,
  ],
  [
    'a decision CHECK that lets an approval last longer',
    `ALTER TABLE {S}.m4a_decisions DROP CONSTRAINT m4a_decisions_decision_check;
     ALTER TABLE {S}.m4a_decisions ADD CONSTRAINT m4a_decisions_decision_check CHECK (step_up OR decision = 'rejected')`,
  ],
  [
    // `=` instead of `IS NOT DISTINCT FROM`: a NULL source outcome would pass it.
    'a direction CHECK that a NULL source outcome passes',
    `ALTER TABLE {S}.m4a_requests DROP CONSTRAINT m4a_requests_direction_check;
     ALTER TABLE {S}.m4a_requests ADD CONSTRAINT m4a_requests_direction_check CHECK (
       (direction = 'apply' AND action = 'lab.marker.create.v1' AND workflow_key = 'lab.marker.apply.v1'
         AND rollback_of_run_id IS NULL AND rollback_of_attempt_id IS NULL AND source_outcome IS NULL)
       OR (direction = 'rollback' AND action = 'lab.marker.remove.v1' AND workflow_key = 'lab.marker.rollback.v1'
         AND rollback_of_run_id IS NOT NULL AND rollback_of_attempt_id IS NOT NULL AND source_outcome = 'succeeded'
         AND rollback_of_run_id <> run_id AND rollback_of_attempt_id <> attempt_id))`,
  ],
  ['an extra CHECK', 'ALTER TABLE {S}.m4a_requests ADD CONSTRAINT x_inert CHECK (true)'],
  ['a nullable column', 'ALTER TABLE {S}.m4a_attempts ALTER COLUMN target_epoch DROP NOT NULL'],
  ['a column default', "ALTER TABLE {S}.m4a_attempts ALTER COLUMN slot SET DEFAULT 'lab-marker'"],
  ['an extra column', 'ALTER TABLE {S}.m4a_outcomes ADD COLUMN extra int'],
  ['row level security', 'ALTER TABLE {S}.m4a_guard_releases ENABLE ROW LEVEL SECURITY'],
  ['a dropped append-only trigger', 'DROP TRIGGER m4a_attempts_append_only ON {S}.m4a_attempts'],
  [
    'a disabled truncate trigger',
    'ALTER TABLE {S}.m4a_guard_releases DISABLE TRIGGER m4a_guard_releases_no_truncate',
  ],
  [
    'an append-only trigger for DELETE only',
    `DROP TRIGGER m4a_outcomes_append_only ON {S}.m4a_outcomes;
     CREATE TRIGGER m4a_outcomes_append_only BEFORE DELETE ON {S}.m4a_outcomes FOR EACH ROW EXECUTE FUNCTION {S}.m4a_records_refuse_change()`,
  ],
  [
    'a routine that lets every change through',
    `CREATE OR REPLACE FUNCTION {S}.m4a_records_refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END; $$`,
  ],
  ['a missing table', 'DROP TABLE {S}.m4a_evidence CASCADE'],
  // The binding of a record to its own audit event.
  ['a dropped audit binding', 'DROP TRIGGER m4a_attempts_audit_bound ON {S}.m4a_attempts'],
  [
    'a disabled audit binding',
    'ALTER TABLE {S}.m4a_outcomes DISABLE TRIGGER m4a_outcomes_audit_bound',
  ],
  [
    'an audit binding that accepts any event',
    `CREATE OR REPLACE FUNCTION {S}.m4a_records_audit_bound() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END; $$`,
  ],
  [
    'an audit binding that reads the audit table through the search path',
    `ALTER FUNCTION {S}.m4a_records_audit_bound() SET search_path = pg_temp`,
  ],
  // A foreign key whose internal triggers are disabled checks nothing, though the constraint is still there.
  // Exactly one internal trigger is disabled, every other trigger stays as migrated: the check side of the chain key on
  // the referencing table, then the action side of the release key on the referenced one.
  [
    'a disabled check trigger of a foreign key',
    disableInternal('m4a_attempts', 'm4a_attempts', 'm4a_attempts_previous_fkey'),
  ],
  [
    'a disabled action trigger of a referenced key',
    disableInternal('m4a_guard_releases', 'm4a_outcomes', 'm4a_outcomes_release_fkey'),
  ],
  // The registry of keys, the binding of a request to its run row, the confirmation and the one removal per create.
  [
    'a dropped key of a request to its owner in the registry',
    'ALTER TABLE {S}.m4a_requests DROP CONSTRAINT m4a_requests_key_fkey',
  ],
  [
    'a dropped kind of a key',
    'ALTER TABLE {S}.m4a_decisions DROP CONSTRAINT m4a_decisions_key_kind_check',
  ],
  [
    'a request bound to its run by the ID alone',
    `ALTER TABLE {S}.m4a_requests DROP CONSTRAINT m4a_requests_run_fkey;
     ALTER TABLE {S}.m4a_requests ADD CONSTRAINT m4a_requests_run_fkey FOREIGN KEY (run_id) REFERENCES {S}.runs (id) ON DELETE RESTRICT ON UPDATE RESTRICT`,
  ],
  [
    'a dropped CHECK of the confirmation of a failure',
    'ALTER TABLE {S}.m4a_outcomes DROP CONSTRAINT m4a_outcomes_confirmation_check',
  ],
  [
    'a missing one-removal-per-create index',
    'DROP INDEX {S}.m4a_outcomes_removal_of_attempt_id_key',
  ],
  // The send result of the winner of a claim (`20261228000000_m4a_send_results`).
  [
    'a dropped key of a send result to its claim',
    'ALTER TABLE {S}.m4a_send_results DROP CONSTRAINT m4a_send_results_claim_fkey',
  ],
  [
    // Another fence or another digest would then be accepted: a holder after a takeover could write one.
    'a send result bound to its attempt alone',
    `ALTER TABLE {S}.m4a_send_results DROP CONSTRAINT m4a_send_results_claim_fkey;
     ALTER TABLE {S}.m4a_send_results ADD CONSTRAINT m4a_send_results_claim_fkey FOREIGN KEY (attempt_id) REFERENCES {S}.m4a_dispatches (attempt_id) ON DELETE RESTRICT ON UPDATE RESTRICT`,
  ],
  [
    'a dropped digest CHECK of a claim',
    'ALTER TABLE {S}.m4a_dispatches DROP CONSTRAINT m4a_dispatches_claim_digest_check',
  ],
  [
    'a dropped CHECK of a send result',
    'ALTER TABLE {S}.m4a_send_results DROP CONSTRAINT m4a_send_results_check',
  ],
  [
    'a dropped append-only trigger of the send results',
    'DROP TRIGGER m4a_send_results_append_only ON {S}.m4a_send_results',
  ],
  ['a missing send-result table', 'DROP TABLE {S}.m4a_send_results'],
  [
    'a claim digest of another length',
    'ALTER TABLE {S}.m4a_dispatches ALTER COLUMN claim_digest TYPE varchar(80)',
  ],
  // The indexes of the reads (`20261228120000_m4a_read_indexes`).
  ['a missing index of the observations of a run', 'DROP INDEX {S}.m4a_observations_run_event_idx'],
  ['a missing index of the rollbacks of a run', 'DROP INDEX {S}.m4a_requests_rollback_of_run_idx'],
  [
    // The catalog says what the migration made: a plain index, not a unique one in its place.
    'an index of the rollbacks that is unique',
    `DROP INDEX {S}.m4a_requests_rollback_of_run_idx;
     CREATE UNIQUE INDEX m4a_requests_rollback_of_run_idx ON {S}.m4a_requests (rollback_of_run_id, audit_seq)`,
  ],
  [
    // Without the order of the audit entries the latest rollback would be sorted, not read off the index.
    'an index of the rollbacks without their order',
    `DROP INDEX {S}.m4a_requests_rollback_of_run_idx;
     CREATE INDEX m4a_requests_rollback_of_run_idx ON {S}.m4a_requests (rollback_of_run_id)`,
  ],
  [
    'an index of the observations on its columns in another order',
    `DROP INDEX {S}.m4a_observations_run_event_idx;
     CREATE INDEX m4a_observations_run_event_idx ON {S}.m4a_observations (event_seq, run_id)`,
  ],
  [
    'a partial index of the observations',
    `DROP INDEX {S}.m4a_observations_run_event_idx;
     CREATE INDEX m4a_observations_run_event_idx ON {S}.m4a_observations (run_id, event_seq) WHERE attempt_id IS NOT NULL`,
  ],
] as const) {
  it(`refuses ${label}`, { skip, timeout: 120_000 }, async () => {
    assert.equal(await attest(sql), 'unexpected_catalog');
  });
}
