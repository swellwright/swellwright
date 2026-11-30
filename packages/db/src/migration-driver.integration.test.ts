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
async function deployPredecessor(owner: URL, through: 'launch' | 'secrets'): Promise<string[]> {
  const names = await shippedMigrations();
  assert.equal(names.at(-1), '20261129160000_panel_snapshot_equality');
  assert.equal(names.at(-2), '20261128140000_command_launch_attempts');
  assert.equal(names.at(-3), '20261126140000_secret_destinations');
  const prefix = names.slice(0, through === 'launch' ? -1 : -2);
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

async function seedPanel(client: pg.Client, quoted: string, checkedAt: Date) {
  const connections = `${quoted}."panel_connections"`;
  const secret = randomUUID();
  const connection = randomUUID();
  await client.query(
    `INSERT INTO ${quoted}."secrets" (id, name, type, ciphertext, wrapped_dek, updated_at)
          VALUES ($1, 'Synthetic reference', 'panel_token', $2, $2, $3)`,
    [secret, Buffer.alloc(0), checkedAt],
  );
  await client.query(
    `INSERT INTO ${connections} (id, base_url, token_secret_id, state, updated_at, binding_source)
          VALUES ($1, 'https://panel.example.invalid', $2, 'connected', $3, 'confirmed')`,
    [connection, secret, checkedAt],
  );
  return { connections, connection, secret, checkedAt };
}

async function expectPanelDriftRefused(
  owner: URL,
  runtime: URL,
  client: pg.Client,
  connections: string,
): Promise<void> {
  const known = 'panel_connections_binding_source_check';
  const binding = `ALTER TABLE ${connections} ADD CONSTRAINT ${known} CHECK (binding_source IN ('confirmed', 'migration'))`;
  for (const [change, restore] of [
    [
      `ALTER TABLE ${connections} ADD CONSTRAINT fixture_inert_check CHECK (true)`,
      `ALTER TABLE ${connections} DROP CONSTRAINT fixture_inert_check`,
    ],
    [`ALTER TABLE ${connections} SET UNLOGGED`, `ALTER TABLE ${connections} SET LOGGED`],
    [
      `ALTER TABLE ${connections} DROP CONSTRAINT ${known};
       ALTER TABLE ${connections} ADD CONSTRAINT ${known} CHECK (binding_source IN ('confirmed', 'migration', 'fixture'))`,
      `ALTER TABLE ${connections} DROP CONSTRAINT ${known}; ${binding}`,
    ],
  ] as const) {
    await client.query(change);
    try {
      await assert.rejects(
        runCoordinator(owner, runtime, () => {
          assert.fail('Rejected panel layout reached deploy.');
        }),
        { code: 'PREFLIGHT' },
      );
    } finally {
      await client.query(restore);
    }
  }
}

async function expectRuntimePanel(
  runtime: URL,
  { connections, connection, secret, checkedAt }: Awaited<ReturnType<typeof seedPanel>>,
): Promise<void> {
  const client = new pg.Client({ connectionString: runtime.href, connectionTimeoutMillis: 3_000 });
  await client.connect();
  try {
    const { rows } = await client.query(
      `SELECT CURRENT_USER::text AS login, snapshot_read_revision::text AS issued,
              snapshot_applied_revision::text AS applied, snapshot_published_revision::text AS published,
              token_secret_id, updated_at, binding_source
         FROM ${connections} WHERE id = $1`,
      [connection],
    );
    assert.deepEqual(rows, [
      {
        login: runtime.username,
        issued: '0',
        applied: '0',
        published: '0',
        token_secret_id: secret,
        updated_at: checkedAt,
        binding_source: 'confirmed',
      },
    ]);
  } finally {
    await client.end();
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
      const prefix = await deployPredecessor(owner, 'secrets');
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
      const panel = await seedPanel(client, quoted, started);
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

      await expectPanelDriftRefused(owner, runtime, client, panel.connections);
      await assertPredecessor();
      await runCoordinator(owner, runtime);
      await expectRuntimePanel(runtime, panel);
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
        prefix.length + 2,
      );
      const { rows: rights } = await client.query<{ readable: boolean }>(
        `SELECT pg_catalog.has_column_privilege($1::name, $2::text, 'checksum', 'SELECT')
            AS readable`,
        [runtime.username, history],
      );
      assert.equal(rights[0]?.readable, false);
      await runCoordinator(owner, runtime);
      await expectRuntimePanel(runtime, panel);
    } finally {
      try {
        if (created) await client.query(`DROP SCHEMA ${quoted} CASCADE`);
      } finally {
        await client.end();
      }
    }
  },
);

it(
  'admits the populated snapshot predecessor only with its exact layout and completed checksums',
  { skip: requiresPostgres },
  async () => {
    assert.ok(ownerUrl && runtimeUrl);
    const owner = new URL(ownerUrl);
    const runtime = new URL(runtimeUrl);
    const schema = `sw_test_snapshot_${randomBytes(6).toString('hex')}`;
    owner.searchParams.set('schema', schema);
    runtime.searchParams.set('schema', schema);
    const client = new pg.Client({ connectionString: owner.href, connectionTimeoutMillis: 3_000 });
    const quoted = aclIdentifier(schema);
    const snapshots = `${quoted}."panel_snapshots"`;
    const history = `${quoted}."_prisma_migrations"`;
    await client.connect();
    let created = false;
    try {
      await client.query(`CREATE SCHEMA ${quoted}`);
      created = true;
      const prefix = await deployPredecessor(owner, 'launch');
      const id = randomUUID();
      const checkedAt = new Date('2026-11-03T10:00:00.000Z');
      const panel = await seedPanel(client, quoted, checkedAt);
      await client.query(
        `INSERT INTO ${snapshots}
           (id, connection_id, panel_url, kind, counts, coverage, object_count, overall_hash, kind_hashes,
            mask_key_id, raw_bytes, size_bytes, checked_at, changes_since)
         VALUES ($1, $2, 'https://panel.example.invalid', 'manual', '{}', '{}', 0, $3, '{}',
                 '000000000000', 20, 15, $4, 0)`,
        [id, panel.connection, '0'.repeat(64), checkedAt],
      );
      const refusedBeforeDeploy = () =>
        assert.rejects(
          runCoordinator(owner, runtime, () => {
            assert.fail('Rejected preflight reached deploy.');
          }),
          { code: 'PREFLIGHT' },
        );
      await expectPanelDriftRefused(owner, runtime, client, panel.connections);
      await client.query(
        `ALTER TABLE ${snapshots} ADD CONSTRAINT fixture_inert_check CHECK (true)`,
      );
      try {
        await refusedBeforeDeploy();
      } finally {
        await client.query(`ALTER TABLE ${snapshots} DROP CONSTRAINT fixture_inert_check`);
      }
      // Even a correctly typed but unrecorded new column is an unsupported history/layout pair.
      await client.query(`ALTER TABLE ${snapshots} ADD COLUMN equal_observed_at TIMESTAMPTZ(3)`);
      try {
        await refusedBeforeDeploy();
      } finally {
        await client.query(`ALTER TABLE ${snapshots} DROP COLUMN equal_observed_at`);
      }
      const last = prefix.at(-1);
      const { rows: prior } = await client.query<{ checksum: string }>(
        `SELECT checksum FROM ${history} WHERE migration_name = $1`,
        [last],
      );
      assert.ok(prior[0]);
      const setChecksum = (checksum: string) =>
        client.query(`UPDATE ${history} SET checksum = $2 WHERE migration_name = $1`, [
          last,
          checksum,
        ]);
      await setChecksum('0'.repeat(64));
      try {
        await refusedBeforeDeploy();
      } finally {
        await setChecksum(prior[0].checksum);
      }
      await runCoordinator(owner, runtime);
      const { rows } = await client.query<{
        id: string;
        checked_at: Date;
        changes_since: number;
        equal_observed_at: Date | null;
      }>(`SELECT id, checked_at, changes_since, equal_observed_at FROM ${snapshots}`);
      assert.deepEqual(rows, [
        { id, checked_at: checkedAt, changes_since: 0, equal_observed_at: null },
      ]);
      await expectRuntimePanel(runtime, panel);
      const applied = await client.query<{ migration_name: string }>(
        `SELECT migration_name FROM ${history} ORDER BY migration_name`,
      );
      assert.deepEqual(
        applied.rows.map(({ migration_name }) => migration_name),
        await shippedMigrations(),
      );
      await runCoordinator(owner, runtime);
      await expectRuntimePanel(runtime, panel);
      await client.query(`ALTER TABLE ${panel.connections} DROP COLUMN snapshot_published_revision;
        ALTER TABLE ${panel.connections} ADD COLUMN snapshot_published_revision BIGINT NOT NULL DEFAULT 0`);
      try {
        const { rows: fastDefault } = await client.query<{ missing: boolean }>(
          `SELECT atthasmissing AS missing FROM pg_catalog.pg_attribute
            WHERE attrelid = pg_catalog.to_regclass($1)
              AND attname = 'snapshot_published_revision' AND NOT attisdropped`,
          [panel.connections],
        );
        assert.deepEqual(fastDefault, [{ missing: true }]);
        await refusedBeforeDeploy();
      } finally {
        await client.query(`ALTER TABLE ${panel.connections} DROP COLUMN snapshot_published_revision;
          ALTER TABLE ${panel.connections} ADD COLUMN snapshot_published_revision BIGINT;
          UPDATE ${panel.connections} SET snapshot_published_revision = 0;
          ALTER TABLE ${panel.connections} ALTER COLUMN snapshot_published_revision SET DEFAULT 0,
                                             ALTER COLUMN snapshot_published_revision SET NOT NULL`);
      }
      await client.query(`ALTER TABLE ${snapshots} DROP COLUMN equal_observed_at`);
      await client.query(
        `ALTER TABLE ${snapshots} ADD COLUMN equal_observed_at TIMESTAMPTZ(3)
            DEFAULT '2026-10-01 00:00:00+00'`,
      );
      await client.query(`ALTER TABLE ${snapshots} ALTER COLUMN equal_observed_at DROP DEFAULT`);
      const { rows: drift } = await client.query<{ missing: boolean; defaulted: boolean }>(
        `SELECT atthasmissing AS missing, atthasdef AS defaulted
           FROM pg_catalog.pg_attribute
          WHERE attrelid = pg_catalog.to_regclass($1) AND attname = 'equal_observed_at'
            AND NOT attisdropped`,
        [snapshots],
      );
      assert.deepEqual(drift, [{ missing: true, defaulted: false }]);
      await refusedBeforeDeploy();
    } finally {
      try {
        if (created) await client.query(`DROP SCHEMA ${quoted} CASCADE`);
      } finally {
        await client.end();
      }
    }
  },
);
