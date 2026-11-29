import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

import pg from 'pg';

import { provisionBundled } from './bundled-provisioning.js';
import { coordinateMigration, migrationConfig } from './migrate-runtime.js';
import { MIGRATION_KEY, MIGRATION_NAMESPACE, migrationPorts } from './migration-driver.js';
import type { RuntimeAclClient } from './runtime-acl.js';

const ownerUrl = process.env['SW_TEST_BUNDLED_OWNER_URL'];
const runtimeUrl = process.env['SW_TEST_BUNDLED_RUNTIME_URL'];
const layout = process.env['SW_TEST_BUNDLED_LAYOUT'];
const wrapper = fileURLToPath(new URL('../scripts/prisma.mjs', import.meta.url));

/** A stock owner-only volume, produced by the existing native Prisma path before sw_app exists. */
async function populateOwnerVolume(client: pg.Client, owner: string): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    execFile(
      process.execPath,
      [wrapper, 'migrate', 'deploy'],
      {
        timeout: 100_000,
        env: {
          PATH: process.env['PATH'],
          CI: 'true',
          CHECKPOINT_DISABLE: '1',
          DO_NOT_TRACK: '1',
          SW_PRISMA_ENGINE_PREINSTALLED: '1',
          SW_DATABASE_URL: owner,
        },
      },
      (error) => {
        if (error) reject(new Error('Pinned Prisma did not prepare the owner volume.'));
        else resolve();
      },
    );
  });
  const id = randomUUID();
  await client.query(
    `INSERT INTO public.users (id, username, role, updated_at)
                      VALUES ($1, 'bundled_fixture', 'owner', now())`,
    [id],
  );
  return id;
}

it(
  'provisions only a dedicated bundled installation, preserves owner data and reuses the bound role',
  {
    skip:
      process.platform !== 'linux' || !ownerUrl || !runtimeUrl || !layout
        ? 'requires Linux and explicit disposable bundled-layout URLs'
        : false,
  },
  async () => {
    assert.ok(ownerUrl && runtimeUrl);
    assert.ok(layout === 'fresh' || layout === 'populated', 'declare the disposable layout');
    const installationId = randomUUID();
    const input = {
      SW_DB_MIGRATION_MODE: 'bundled',
      SW_DB_RUNTIME_STOPPED: '1',
      SW_DB_BUNDLED_INSTALLATION_ID: installationId,
      SW_DATABASE_OWNER_URL: ownerUrl,
      SW_DATABASE_URL: runtimeUrl,
    };
    const config = migrationConfig(input);
    const run = (configuration: typeof config = config) =>
      coordinateMigration(configuration, migrationPorts(AbortSignal.timeout(320_000)));
    const client = new pg.Client({
      connectionString: config.ownerUrl,
      connectionTimeoutMillis: 3_000,
    });
    await client.connect();
    try {
      await client.query('SET search_path TO pg_catalog, pg_temp');
      const state = async () => {
        const { rows } = await client.query<{
          database_owner: string;
          database_marker: string | null;
          role_marker: string | null;
          role_oid: string | null;
          user_table: string | null;
          public_privileges: string;
        }>(`SELECT pg_catalog.pg_get_userbyid(db.datdba)::text AS database_owner,
                   pg_catalog.shobj_description(db.oid, 'pg_database') AS database_marker,
                   pg_catalog.shobj_description(app.oid, 'pg_authid') AS role_marker,
                   app.oid::text AS role_oid,
                   pg_catalog.to_regclass('public.users')::oid::text AS user_table,
                   (SELECT string_agg(a.privilege_type, ',' ORDER BY a.privilege_type)
                      FROM pg_catalog.aclexplode(coalesce(db.datacl, pg_catalog.acldefault('d', db.datdba))) a
                     WHERE a.grantee = 0) AS public_privileges
              FROM pg_catalog.pg_database db
              LEFT JOIN pg_catalog.pg_roles app ON app.rolname = 'sw_app'
             WHERE db.datname = current_database()`);
        const row = rows[0];
        assert.ok(row);
        return row;
      };
      const initial = await state();
      assert.equal(initial.database_owner, 'sw');
      assert.equal(initial.role_oid, null);
      assert.equal(initial.database_marker, null);
      assert.equal(initial.user_table, null, 'requires a new disposable cluster');

      await assert.rejects(run(migrationConfig({ ...input, SW_DB_MIGRATION_MODE: 'external' })), {
        code: 'PREFLIGHT',
      });
      assert.deepEqual(await state(), initial);

      await client.query('CREATE ROLE "sw_app" NOLOGIN');
      try {
        await assert.rejects(run(), { code: 'PREFLIGHT' });
        assert.equal((await state()).database_marker, null);
        assert.equal((await state()).role_marker, null);
      } finally {
        await client.query('DROP ROLE "sw_app"');
      }

      const abort = new AbortController();
      let wroteBinding = false;
      const abortAfterBindingWrite = {
        async query(text: string) {
          const result = await client.query(text);
          if (text.startsWith('COMMENT ON ROLE ')) {
            wroteBinding = true;
            abort.abort();
          }
          return result;
        },
      } as unknown as RuntimeAclClient;
      await client.query('SELECT pg_catalog.pg_advisory_lock($1::int, $2::int)', [
        MIGRATION_NAMESPACE,
        MIGRATION_KEY,
      ]);
      try {
        await assert.rejects(
          provisionBundled(
            abortAfterBindingWrite,
            installationId,
            new URL(config.runtimeUrl).password,
            abort.signal,
          ),
        );
      } finally {
        await client.query('SELECT pg_catalog.pg_advisory_unlock($1::int, $2::int)', [
          MIGRATION_NAMESPACE,
          MIGRATION_KEY,
        ]);
      }
      assert.equal(wroteBinding, true, 'abort after creating the role, grant and both markers');
      assert.deepEqual(await state(), initial);

      const sentinel =
        layout === 'populated' ? await populateOwnerVolume(client, config.ownerUrl) : undefined;
      const before = await state();
      assert.equal(before.role_oid, null);
      await run();
      const bound = await state();
      assert.equal(bound.database_owner, 'sw');
      assert.equal(bound.public_privileges, initial.public_privileges);
      assert.ok(bound.role_oid && bound.role_marker && bound.database_marker === bound.role_marker);
      assert.notEqual(bound.user_table, null);
      if (sentinel !== undefined) {
        assert.equal(bound.user_table, before.user_table);
        const { rows } = await client.query<{ owner: string; username: string }>(
          `SELECT pg_catalog.pg_get_userbyid(c.relowner)::text AS owner, u.username
             FROM public.users u JOIN pg_catalog.pg_class c ON c.oid = u.tableoid
            WHERE u.id = $1`,
          [sentinel],
        );
        assert.deepEqual(rows, [{ owner: 'sw', username: 'bundled_fixture' }]);
      }
      const wrong = new URL(config.runtimeUrl);
      wrong.password = randomUUID() + randomUUID();
      await assert.rejects(run(migrationConfig({ ...input, SW_DATABASE_URL: wrong.href })), {
        code: 'PREFLIGHT',
      });
      await assert.rejects(
        run(migrationConfig({ ...input, SW_DB_BUNDLED_INSTALLATION_ID: randomUUID() })),
        { code: 'PREFLIGHT' },
      );
      await run();
      assert.deepEqual(await state(), bound);
    } finally {
      await client.end();
      // The driver leaves a valid bound role and schema. Dispose of this whole test cluster.
    }
  },
);
