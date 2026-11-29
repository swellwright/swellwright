import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

import pg from 'pg';

import { coordinateMigration, migrationConfig } from './migrate-runtime.js';
import { MIGRATION_KEY, MIGRATION_NAMESPACE, migrationPorts } from './migration-driver.js';
import { shippedMigrations } from './migrations.js';
import { aclIdentifier } from './runtime-acl.js';

const ownerUrl = process.env['SW_TEST_MIGRATION_OWNER_URL'];
const runtimeUrl = process.env['SW_TEST_MIGRATION_RUNTIME_URL'];
const requiresPostgres =
  process.platform !== 'linux'
    ? 'requires Linux for the Prisma process group'
    : !ownerUrl || !runtimeUrl
      ? 'requires explicit disposable PostgreSQL 17 migration URLs'
      : false;

/** Test-only driver: exercise production SQL and pinned Prisma, not the production PID-1 CLI. */
async function runCoordinator(owner: URL, runtime: URL, forbidDeploy?: () => never): Promise<void> {
  const config = migrationConfig({
    SW_DB_MIGRATION_MODE: 'external',
    SW_DB_RUNTIME_STOPPED: '1',
    SW_DATABASE_OWNER_URL: owner.href,
    SW_DATABASE_URL: runtime.href,
  });
  const ports = migrationPorts(AbortSignal.timeout(320_000));
  await coordinateMigration(config, forbidDeploy ? { ...ports, deploy: forbidDeploy } : ports);
}

it(
  'coordinator ports migrate a fresh PostgreSQL schema, refuse contention and admit on reapply',
  {
    skip: requiresPostgres,
  },
  async () => {
    assert.ok(ownerUrl && runtimeUrl);
    const owner = new URL(ownerUrl);
    const runtime = new URL(runtimeUrl);
    const schema = `sw_test_migrate_${randomBytes(6).toString('hex')}`;
    owner.searchParams.set('schema', schema);
    runtime.searchParams.set('schema', schema);
    const client = new pg.Client({ connectionString: owner.href, connectionTimeoutMillis: 3_000 });
    const quoted = aclIdentifier(schema);
    let created = false;
    await client.connect();
    try {
      await client.query(`CREATE SCHEMA ${quoted}`);
      created = true;

      const historyAbsent = async () => {
        const { rows } = await client.query<{ absent: boolean }>(
          'SELECT pg_catalog.to_regclass($1) IS NULL AS absent',
          [`${quoted}."_prisma_migrations"`],
        );
        assert.equal(rows[0]?.absent, true);
      };
      const unsafe = new URL(owner);
      await assert.rejects(runCoordinator(owner, unsafe), { code: 'CONFIGURATION' });
      await historyAbsent();

      const unprovisioned = new URL(runtime);
      unprovisioned.username = `${schema}_missing`;
      await assert.rejects(runCoordinator(owner, unprovisioned), { code: 'PREFLIGHT' });
      await historyAbsent();

      await client.query('SELECT pg_catalog.pg_advisory_lock($1::int, $2::int)', [
        MIGRATION_NAMESPACE,
        MIGRATION_KEY,
      ]);
      try {
        await assert.rejects(runCoordinator(owner, runtime), { code: 'LOCK_BUSY' });
        await historyAbsent();
      } finally {
        await client.query('SELECT pg_catalog.pg_advisory_unlock($1::int, $2::int)', [
          MIGRATION_NAMESPACE,
          MIGRATION_KEY,
        ]);
      }

      for (let attempt = 0; attempt < 2; attempt++) {
        await runCoordinator(owner, runtime);
        const { rows } = await client.query<{ migration_name: string }>(
          `SELECT migration_name FROM ${quoted}."_prisma_migrations" ORDER BY migration_name`,
        );
        assert.deepEqual(
          rows.map(({ migration_name }) => migration_name),
          await shippedMigrations(),
        );
      }
    } finally {
      try {
        if (created) await client.query(`DROP SCHEMA ${quoted} CASCADE`);
      } finally {
        await client.end();
      }
    }
  },
);

/** Build the old catalog and checksum history with pinned Prisma and the unedited SQL prefix. */
async function deployPredecessor(owner: URL): Promise<string[]> {
  const names = await shippedMigrations();
  assert.equal(names.at(-1), '20261128140000_command_launch_attempts');
  assert.equal(names.at(-2), '20261126140000_secret_destinations');
  const prefix = names.slice(0, -1);
  const root = await mkdtemp(join(tmpdir(), 'sw-coordinator-predecessor-'));
  const prisma = new URL('../prisma/', import.meta.url);
  try {
    await mkdir(join(root, 'migrations'));
    await cp(new URL('schema.prisma', prisma), join(root, 'schema.prisma'));
    await cp(
      new URL('migrations/migration_lock.toml', prisma),
      join(root, 'migrations', 'migration_lock.toml'),
    );
    for (const name of prefix) {
      await cp(new URL(`migrations/${name}/`, prisma), join(root, 'migrations', name), {
        recursive: true,
      });
    }
    const config = join(root, 'prisma.config.mjs');
    await writeFile(
      config,
      `export default {schema: ${JSON.stringify(join(root, 'schema.prisma'))},
        migrations: {path: ${JSON.stringify(join(root, 'migrations'))}},
        datasource: {url: process.env.SW_DATABASE_URL}};\n`,
    );
    const wrapper = fileURLToPath(new URL('../scripts/prisma.mjs', import.meta.url));
    await new Promise<void>((resolve, reject) => {
      execFile(
        process.execPath,
        [wrapper, 'migrate', 'deploy', '--config', config],
        {
          timeout: 100_000,
          env: {
            PATH: process.env['PATH'],
            CI: 'true',
            CHECKPOINT_DISABLE: '1',
            DO_NOT_TRACK: '1',
            SW_PRISMA_ENGINE_PREINSTALLED: '1',
            SW_DATABASE_URL: owner.href,
          },
        },
        (error) => {
          if (error) reject(new Error('Pinned Prisma did not prepare the predecessor fixture.'));
          else resolve();
        },
      );
    });
    return prefix;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

it(
  'refuses an inert extra CHECK before deploy and backfills a populated Prisma predecessor',
  { skip: requiresPostgres },
  async () => {
    assert.ok(ownerUrl && runtimeUrl);
    const owner = new URL(ownerUrl);
    const runtime = new URL(runtimeUrl);
    const schema = `sw_test_upgrade_${randomBytes(6).toString('hex')}`;
    owner.searchParams.set('schema', schema);
    runtime.searchParams.set('schema', schema);
    const client = new pg.Client({ connectionString: owner.href, connectionTimeoutMillis: 3_000 });
    const quoted = aclIdentifier(schema);
    const targets = `${quoted}."command_run_targets"`;
    const runs = `${quoted}."command_runs"`;
    const history = `${quoted}."_prisma_migrations"`;
    let created = false;
    await client.connect();
    try {
      await client.query(`CREATE SCHEMA ${quoted}`);
      created = true;
      const prefix = await deployPredecessor(owner);
      const assertPredecessor = async () => {
        const { rows } = await client.query<{ present: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM pg_catalog.pg_attribute
              WHERE attrelid = pg_catalog.to_regclass($1) AND attname = 'launch_attempted_at'
                AND NOT attisdropped
           ) AS present`,
          [targets],
        );
        assert.equal(rows[0]?.present, false);
        const applied = await client.query<{ migration_name: string }>(
          `SELECT migration_name FROM ${history} ORDER BY migration_name`,
        );
        assert.deepEqual(
          applied.rows.map(({ migration_name }) => migration_name),
          prefix,
        );
      };
      await assertPredecessor();

      const run = randomUUID();
      const active = randomUUID();
      const queued = randomUUID();
      const started = new Date('2026-11-01T10:00:00.000Z');
      await client.query(
        `INSERT INTO ${runs}
           (id, mode, label, body, body_sha256, sudo, danger_level, timeout_seconds, created_by_name)
         VALUES ($1, 'inline', 'Fixture', 'true', $2, false, 'read', 10, 'fixture')`,
        [run, '0'.repeat(64)],
      );
      await client.query(
        `INSERT INTO ${targets}
           (id, run_id, ordinal, server_name, state, step_id, started_at, stdout_tail, stderr_tail)
         VALUES ($1, $3, 0, 'fixture', 'running', 'fixture-running', $4, $5, $5),
                ($2, $3, 1, 'fixture', 'pending', 'fixture-pending', NULL, $5, $5)`,
        [active, queued, run, started, Buffer.alloc(0)],
      );

      await client.query(`ALTER TABLE ${targets} ADD CONSTRAINT fixture_inert_check CHECK (true)`);
      try {
        await assert.rejects(
          runCoordinator(owner, runtime, () => {
            assert.fail('Unexpected deploy call from rejected preflight.');
          }),
          { code: 'PREFLIGHT' },
        );
        await assertPredecessor();
      } finally {
        await client.query(`ALTER TABLE ${targets} DROP CONSTRAINT fixture_inert_check`);
      }

      await runCoordinator(owner, runtime);
      const { rows } = await client.query<{ id: string; launch_attempted_at: Date | null }>(
        `SELECT id, launch_attempted_at FROM ${targets} WHERE run_id = $1 ORDER BY ordinal`,
        [run],
      );
      assert.deepEqual(rows, [
        { id: active, launch_attempted_at: started },
        { id: queued, launch_attempted_at: null },
      ]);
      assert.equal(
        (await client.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${history}`))
          .rows[0]?.count,
        prefix.length + 1,
      );
      const { rows: rights } = await client.query<{ readable: boolean }>(
        `SELECT pg_catalog.has_column_privilege($1::name, $2::text, 'checksum', 'SELECT')
            AS readable`,
        [runtime.username, history],
      );
      assert.equal(rights[0]?.readable, false);
    } finally {
      try {
        if (created) await client.query(`DROP SCHEMA ${quoted} CASCADE`);
      } finally {
        await client.end();
      }
    }
  },
);
