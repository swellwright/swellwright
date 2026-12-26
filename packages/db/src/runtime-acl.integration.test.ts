import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { it } from 'node:test';

import pg from 'pg';

import { applyRuntimeAcl } from './runtime-acl.js';
import { createIsolatedDatabase } from './testing.js';

// Opt in explicitly: this suite creates temporary roles as well as fresh, disposable schemas.
const url = process.env['SW_TEST_RUNTIME_ACL_DATABASE_URL'];

it('reconciles scoped runtime ACLs on PostgreSQL 17', { skip: !url }, async (t) => {
  assert.ok(url);
  const owner = new pg.Client({ connectionString: url });
  await owner.connect();
  t.after(() => owner.end());
  const version = await owner.query<{ server_version_num: string }>('SHOW server_version_num');
  assert.match(version.rows[0]?.server_version_num ?? '', /^17\d{4}$/u);
  const role = `SW ACL fixture ${randomBytes(8).toString('hex')}`;
  const runtime = `"${role}"`;
  const isolated = await createIsolatedDatabase(url);
  const schema = `"${isolated.schema}"`;
  const other = `"${isolated.schema}_other"`;
  const managed = { schema: isolated.schema, runtimeRole: role, mode: 'managed' } as const;
  try {
    // Even if the session disconnects, PostgreSQL rolls back the test role with the other changes.
    await owner.query('BEGIN');
    await owner.query(`CREATE ROLE ${runtime} LOGIN`);
    await owner.query(`
      CREATE SCHEMA ${other};
      CREATE TABLE ${other}."untouched" (id int);
      GRANT SELECT ON TABLE ${other}."untouched" TO ${runtime};
      GRANT CREATE ON SCHEMA ${schema} TO PUBLIC;
      GRANT UPDATE (details) ON ${schema}.audit_events TO PUBLIC;
      GRANT DELETE ON ${schema}.audit_events TO ${runtime} WITH GRANT OPTION;
    `);

    await t.test('fixture mode needs no Prisma history table', async () => {
      await applyRuntimeAcl(owner, { ...managed, mode: 'fixture' });
      const { rows } = await owner.query<{ exists: boolean }>(
        `SELECT to_regclass($1) IS NOT NULL AS exists`,
        [`${schema}."_prisma_migrations"`],
      );
      assert.equal(rows[0]?.exists, false);
      await assert.rejects(applyRuntimeAcl(owner, managed), { reason: 'unexpected_catalog' });
    });

    await owner.query(`
      CREATE TABLE ${schema}."_prisma_migrations" (
        id varchar(36) PRIMARY KEY, checksum varchar(64) NOT NULL,
        finished_at timestamptz, migration_name varchar(255) NOT NULL, logs text,
        rolled_back_at timestamptz, started_at timestamptz NOT NULL DEFAULT now(),
        applied_steps_count integer NOT NULL DEFAULT 0
      );
      INSERT INTO ${schema}."_prisma_migrations" (id, checksum, finished_at, migration_name, logs)
      VALUES ('fixture', 'sample', now(), 'fixture_migration', 'synthetic');
      GRANT SELECT ON ${schema}."_prisma_migrations" TO PUBLIC;
      GRANT UPDATE (logs) ON ${schema}."_prisma_migrations" TO PUBLIC;
      GRANT SELECT (logs) ON ${schema}."_prisma_migrations" TO ${runtime};
    `);

    await t.test(
      'refuses unknown catalog and unsafe defaults without partial ACL changes',
      async () => {
        for (const ddl of [
          `CREATE TABLE ${schema}.unknown_table (id int)`,
          `CREATE SEQUENCE ${schema}.unknown_sequence`,
          `CREATE FUNCTION ${schema}.unknown_function() RETURNS int LANGUAGE sql AS 'SELECT 1'`,
          `CREATE RULE inert_fixture AS ON UPDATE TO ${schema}.users DO ALSO NOTHING`,
          `GRANT CREATE ON SCHEMA ${schema} TO ${runtime}; ALTER TABLE ${schema}.audit_events OWNER TO ${runtime}`,
          `ALTER TABLE ${schema}.audit_events DISABLE TRIGGER audit_events_no_truncate`,
        ]) {
          await owner.query('SAVEPOINT unknown_catalog_fixture');
          try {
            await owner.query(ddl);
            await assert.rejects(applyRuntimeAcl(owner, managed), { reason: 'unexpected_catalog' });
          } finally {
            await owner.query('ROLLBACK TO SAVEPOINT unknown_catalog_fixture');
            await owner.query('RELEASE SAVEPOINT unknown_catalog_fixture');
          }
        }
        for (const scope of [`IN SCHEMA ${schema}`, '']) {
          await owner.query('SAVEPOINT unsafe_defaults_fixture');
          await owner.query(
            `ALTER DEFAULT PRIVILEGES ${scope} GRANT SELECT ON TABLES TO ${runtime}`,
          );
          await assert.rejects(applyRuntimeAcl(owner, managed), { reason: 'unsafe_defaults' });
          await owner.query('ROLLBACK TO SAVEPOINT unsafe_defaults_fixture');
          await owner.query('RELEASE SAVEPOINT unsafe_defaults_fixture');
        }
        const { rows } = await owner.query<{ retained: boolean }>(
          "SELECT has_table_privilege($1, $2, 'SELECT') AS retained",
          [role, `${schema}."_prisma_migrations"`],
        );
        assert.equal(rows[0]?.retained, true);
      },
    );

    await t.test(
      'reapplies without widening grants, preserves triggers and leaves other schemas untouched',
      async () => {
        await applyRuntimeAcl(owner, managed);
        await applyRuntimeAcl(owner, managed);
        const { rows } = await owner.query<{ retained: boolean }>(
          "SELECT has_table_privilege($1, $2, 'SELECT') AS retained",
          [role, `${other}."untouched"`],
        );
        assert.equal(rows[0]?.retained, true);
        await owner.query(`SET LOCAL ROLE ${runtime}`);
        const denied = async (sql: string) => {
          await owner.query('SAVEPOINT denied_operation');
          await assert.rejects(owner.query(sql), { code: '42501' });
          await owner.query('ROLLBACK TO SAVEPOINT denied_operation');
          await owner.query('RELEASE SAVEPOINT denied_operation');
        };

        await owner.query(`
        INSERT INTO ${schema}.users (id, username, email, display_name, role, updated_at)
        VALUES (gen_random_uuid(), 'sample', 'user@example.com', 'Sample', 'observer', now());
        UPDATE ${schema}.users SET display_name = 'Edited' WHERE email = 'user@example.com';
        DELETE FROM ${schema}.users WHERE email = 'user@example.com';
        INSERT INTO ${schema}.audit_events (seq, occurred_at, action, outcome, prev_hash, hash)
        VALUES (1, now(), 'sample', 'success', repeat('a',64), repeat('b',64));
      `);
        assert.equal((await owner.query(`SELECT seq FROM ${schema}.audit_events`)).rowCount, 1);
        assert.deepEqual(
          (
            await owner.query(`SELECT migration_name FROM ${schema}."_prisma_migrations"
                             WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`)
          ).rows,
          [{ migration_name: 'fixture_migration' }],
        );
        for (const sql of [
          `CREATE TABLE ${schema}.blocked (id int)`,
          `ALTER TABLE ${schema}.audit_events DISABLE TRIGGER ALL`,
          `UPDATE ${schema}.audit_events SET details = '{}'`,
          `DELETE FROM ${schema}.audit_events`,
          `TRUNCATE ${schema}.audit_events`,
          `SELECT * FROM ${schema}."_prisma_migrations"`,
          `SELECT logs FROM ${schema}."_prisma_migrations"`,
          `UPDATE ${schema}."_prisma_migrations" SET logs = ''`,
        ]) {
          await denied(sql);
        }
        await owner.query('RESET ROLE');
        // The M4a records reference audit events by foreign keys, so a plain TRUNCATE by the owner is refused by
        // them first (0A000); with CASCADE the append-only triggers refuse it.
        await owner.query('SAVEPOINT audit_fk_fixture');
        await assert.rejects(owner.query(`TRUNCATE ${schema}.audit_events`), { code: '0A000' });
        await owner.query('ROLLBACK TO SAVEPOINT audit_fk_fixture');
        await owner.query('RELEASE SAVEPOINT audit_fk_fixture');
        for (const sql of [
          `UPDATE ${schema}.audit_events SET details = '{}'`,
          `TRUNCATE ${schema}.audit_events CASCADE`,
        ]) {
          await owner.query('SAVEPOINT audit_trigger_fixture');
          await assert.rejects(owner.query(sql), { code: 'P0001' });
          await owner.query('ROLLBACK TO SAVEPOINT audit_trigger_fixture');
          await owner.query('RELEASE SAVEPOINT audit_trigger_fixture');
        }
      },
    );
  } finally {
    try {
      await owner.query('ROLLBACK');
      const { rows } = await owner.query<{ present: boolean }>(
        'SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1) AS present',
        [role],
      );
      assert.equal(rows[0]?.present, false, 'transaction rollback must remove the fixture role');
    } finally {
      await isolated.drop();
    }
  }
});
