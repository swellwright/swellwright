import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

import pg from 'pg';

import { M4A_TABLES } from './m4a-catalog.js';
import { coordinateMigration, migrationConfig } from './migrate-runtime.js';
import { MIGRATION_KEY, MIGRATION_NAMESPACE, migrationPorts } from './migration-driver.js';
import { shippedMigrations } from './migrations.js';
import {
  aclIdentifier,
  RUNTIME_MIGRATION_COLUMNS,
  RUNTIME_TABLE_PRIVILEGES,
} from './runtime-acl.js';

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
async function deployPredecessor(
  owner: URL,
  through: 'preflight' | 'reads' | 'send' | 'records' | 'copy' | 'snapshot' | 'launch' | 'secrets',
): Promise<string[]> {
  const names = await shippedMigrations();
  assert.equal(names.at(-1), '20261231120000_enrollment_stage_guard');
  assert.equal(names.at(-2), '20261231000000_enrollment_preflight');
  assert.equal(names.at(-3), '20261228120000_m4a_read_indexes');
  assert.equal(names.at(-4), '20261228000000_m4a_send_results');
  assert.equal(names.at(-5), '20261227000000_m4a_records');
  assert.equal(names.at(-6), '20261201000000_artifact_copy_attempts');
  assert.equal(names.at(-7), '20261129160000_panel_snapshot_equality');
  assert.equal(names.at(-8), '20261128140000_command_launch_attempts');
  assert.equal(names.at(-9), '20261126140000_secret_destinations');
  const prefix = names.slice(
    0,
    {
      preflight: -1,
      reads: -2,
      send: -3,
      records: -4,
      copy: -5,
      snapshot: -6,
      launch: -7,
      secrets: -8,
    }[through],
  );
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
      const applied = await client.query<{ migration_name: string }>(
        `SELECT migration_name FROM ${history} ORDER BY migration_name`,
      );
      assert.deepEqual(
        applied.rows.map(({ migration_name }) => migration_name),
        await shippedMigrations(),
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

it(
  'upgrades the populated predecessor to the immutable copy-intent tables without a backfill and with append-only runtime access',
  { skip: requiresPostgres },
  async () => {
    assert.ok(ownerUrl && runtimeUrl);
    const owner = new URL(ownerUrl);
    const runtime = new URL(runtimeUrl);
    const schema = `sw_test_copy_${randomBytes(6).toString('hex')}`;
    owner.searchParams.set('schema', schema);
    runtime.searchParams.set('schema', schema);
    const client = new pg.Client({ connectionString: owner.href, connectionTimeoutMillis: 3_000 });
    const quoted = aclIdentifier(schema);
    const history = `${quoted}."_prisma_migrations"`;
    const attempts = `${quoted}."artifact_copy_attempts"`;
    const holds = `${quoted}."artifact_copy_holds"`;
    const receipts = `${quoted}."artifact_copy_receipts"`;
    await client.connect();
    let created = false;
    try {
      await client.query(`CREATE SCHEMA ${quoted}`);
      created = true;
      const prefix = await deployPredecessor(owner, 'snapshot');
      const server = randomUUID();
      const artifact = randomUUID();
      await client.query(
        `INSERT INTO ${quoted}."servers" (id, name, address, updated_at)
              VALUES ($1, 'copy-fixture', 'node.example.invalid', now())`,
        [server],
      );
      await client.query(
        `INSERT INTO ${quoted}."server_artifacts"
           (id, server_id, name, version, sha256, size, destination, remote_path, pushed_at)
         VALUES ($1, $2, 'fixture-tool', '1.0.0', $3, 10, 'system', '/opt/swellwright/fixture-tool', now())`,
        [artifact, server, 'a'.repeat(64)],
      );
      const absent = async () => {
        const { rows } = await client.query<{ present: boolean }>(
          `SELECT pg_catalog.to_regclass($1) IS NOT NULL OR pg_catalog.to_regclass($2) IS NOT NULL
              OR pg_catalog.to_regclass($3) IS NOT NULL AS present`,
          [attempts, holds, receipts],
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
      await absent();
      const refusedBeforeDeploy = () =>
        assert.rejects(
          runCoordinator(owner, runtime, () => {
            assert.fail('Rejected preflight reached deploy.');
          }),
          { code: 'PREFLIGHT' },
        );
      // One of the pair created ahead of the migration is a layout nobody shipped.
      await client.query(`CREATE TABLE ${holds} (attempt_id uuid)`);
      try {
        await refusedBeforeDeploy();
      } finally {
        await client.query(`DROP TABLE ${holds}`);
      }
      await absent();
      // A checksum that does not match a shipped migration is refused, as for every other predecessor.
      const last = prefix.at(-1);
      const { rows: prior } = await client.query<{ checksum: string }>(
        `SELECT checksum FROM ${history} WHERE migration_name = $1`,
        [last],
      );
      assert.ok(prior[0]);
      await client.query(`UPDATE ${history} SET checksum = $2 WHERE migration_name = $1`, [
        last,
        '0'.repeat(64),
      ]);
      try {
        await refusedBeforeDeploy();
      } finally {
        await client.query(`UPDATE ${history} SET checksum = $2 WHERE migration_name = $1`, [
          last,
          prior[0].checksum,
        ]);
      }
      await absent();

      await runCoordinator(owner, runtime);
      const applied = await client.query<{ migration_name: string }>(
        `SELECT migration_name FROM ${history} ORDER BY migration_name`,
      );
      assert.deepEqual(
        applied.rows.map(({ migration_name }) => migration_name),
        await shippedMigrations(),
      );
      // Nothing is backfilled: the existing copy has no attempt and no held entry.
      const counts = await client.query<{ attempts: number; holds: number; artifacts: number }>(
        `SELECT (SELECT count(*)::int FROM ${attempts}) AS attempts,
                (SELECT count(*)::int FROM ${holds}) AS holds,
                (SELECT count(*)::int FROM ${quoted}."server_artifacts") AS artifacts`,
      );
      assert.deepEqual(counts.rows, [{ attempts: 0, holds: 0, artifacts: 1 }]);

      // The runtime login can read and append, and nothing else.
      const login = new pg.Client({
        connectionString: runtime.href,
        connectionTimeoutMillis: 3_000,
      });
      await login.connect();
      try {
        const attempt = randomUUID();
        const insertAttempt = (id: string, version: string, finalKey: string, witnessKey: string) =>
          login.query(
            `INSERT INTO ${attempts}
               (id, action_id, server_id, ssh_destination_revision, destination, expected_uid, name, version,
                file_name, mode, size, sha256, namespace, final_key, witness_key)
             VALUES ($1, $2, $3, 1, 'system', 0, 'fixture-tool', $4, 'fixture.sh', 493, 10, $5, '/ns/one', $6, $7)`,
            [id, randomUUID(), server, version, 'b'.repeat(64), finalKey, witnessKey],
          );
        const digest = `v1:${'d'.repeat(64)}`;
        const insertHolds = (id: string, finalRole: string, witnessRole: string) =>
          login.query(
            `INSERT INTO ${holds} (attempt_id, role, namespace, entry_key)
             VALUES ($1, $2, '/ns/one', 'final-key'), ($1, $3, '/ns/one', 'witness-key')`,
            [id, finalRole, witnessRole],
          );
        const insertReceipt = (id: string, seq: number) =>
          login.query(
            `INSERT INTO ${receipts} (attempt_id, audit_seq, binding_digest) VALUES ($1, $2, $3)`,
            [id, seq, digest],
          );
        // A CHECK passes on NULL, so the restricted login must be refused a user binding without its revision, a
        // version that is not one, and keys that are not two different ones, by the database itself.
        const refusedRow = (over: Record<string, string>) =>
          login.query(
            `INSERT INTO ${attempts}
               (id, action_id, server_id, ssh_destination_revision, destination, access_id, access_binding_revision,
                expected_uid, name, version, file_name, mode, size, sha256, namespace, final_key, witness_key)
             VALUES ($1, $2, $3, 1, 'user', $4, ${over['revision'] ?? '1'}, 1000, 'fixture-tool', $5, 'fixture.sh',
                     493, 10, $6, '/ns/two', 'two-final', ${over['witness'] ?? "'two-witness'"})`,
            [
              randomUUID(),
              randomUUID(),
              server,
              randomUUID(),
              over['version'] ?? '2.0.0',
              'c'.repeat(64),
            ],
          );
        for (const bad of [
          { revision: 'NULL' },
          { version: 'latest' },
          { witness: "'two-final'" },
        ]) {
          await assert.rejects(refusedRow(bad), { code: '23514' }, JSON.stringify(bad));
        }
        // The invariant under the restricted login: a parent cannot be committed without its exact entries and receipt.
        const refusedCommit = async (work: () => Promise<unknown>, label: string) => {
          await login.query('BEGIN');
          try {
            await work();
            await assert.rejects(login.query('COMMIT'), { code: '23503' }, label);
          } finally {
            await login.query('ROLLBACK');
          }
        };
        await refusedCommit(
          () => insertAttempt(randomUUID(), '1.0.8', 'alone-final', 'alone-witness'),
          'a parent alone',
        );
        const swapped = randomUUID();
        await refusedCommit(async () => {
          await insertAttempt(swapped, '1.0.7', 'final-key', 'witness-key');
          await insertHolds(swapped, 'witness', 'final');
          await insertReceipt(swapped, 7);
        }, 'entries in the wrong roles');
        const noReceipt = randomUUID();
        await refusedCommit(async () => {
          await insertAttempt(noReceipt, '1.0.6', 'final-key', 'witness-key');
          await insertHolds(noReceipt, 'final', 'witness');
        }, 'no receipt');
        assert.equal((await login.query(`SELECT 1 FROM ${attempts}`)).rowCount, 0);
        // The same login accepts the whole record in one transaction, parent first.
        await login.query('BEGIN');
        await insertAttempt(attempt, '1.0.1', 'final-key', 'witness-key');
        await insertHolds(attempt, 'final', 'witness');
        await insertReceipt(attempt, 1);
        await login.query('COMMIT');
        assert.equal((await login.query(`SELECT 1 FROM ${holds}`)).rowCount, 2);
        assert.equal((await login.query(`SELECT 1 FROM ${receipts}`)).rowCount, 1);
        for (const statement of [
          `UPDATE ${attempts} SET size = 11`,
          `DELETE FROM ${attempts}`,
          `TRUNCATE ${attempts}`,
          `UPDATE ${holds} SET entry_key = 'other'`,
          `DELETE FROM ${holds}`,
          `TRUNCATE ${holds}`,
          `UPDATE ${receipts} SET audit_seq = 2`,
          `DELETE FROM ${receipts}`,
          `TRUNCATE ${receipts}`,
        ]) {
          await assert.rejects(login.query(statement), { code: '42501' }, statement);
        }
        // Even the owner cannot free a held entry through the parent: the foreign key restricts it.
        await assert.rejects(client.query(`DELETE FROM ${attempts}`), { code: '23503' });
      } finally {
        await login.end();
      }
      await runCoordinator(owner, runtime);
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
  'upgrades the populated copy-intent predecessor to the append-only M4a records without a backfill',
  { skip: requiresPostgres },
  async () => {
    assert.ok(ownerUrl && runtimeUrl);
    const owner = new URL(ownerUrl);
    const runtime = new URL(runtimeUrl);
    const schema = `sw_test_m4a_${randomBytes(6).toString('hex')}`;
    owner.searchParams.set('schema', schema);
    runtime.searchParams.set('schema', schema);
    const client = new pg.Client({ connectionString: owner.href, connectionTimeoutMillis: 3_000 });
    const quoted = aclIdentifier(schema);
    const history = `${quoted}."_prisma_migrations"`;
    const table = (name: string) => `${quoted}.${aclIdentifier(name)}`;
    await client.connect();
    let created = false;
    try {
      await client.query(`CREATE SCHEMA ${quoted}`);
      created = true;
      const prefix = await deployPredecessor(owner, 'copy');
      // A run that existed before the records: nothing is invented for it.
      const run = randomUUID();
      await client.query(
        `INSERT INTO ${quoted}."runs" (id, workflow_key, params, plan, plan_hash, state, risk, created_at)
              VALUES ($1, 'lab.marker.apply.v1', '{}', '{}', $2, 'awaiting_approval', 'high', now())`,
        [run, '0'.repeat(64)],
      );
      const absent = async () => {
        const { rows } = await client.query<{ present: number }>(
          `SELECT count(*)::int AS present FROM unnest($1::text[]) AS name
            WHERE pg_catalog.to_regclass(name) IS NOT NULL`,
          [M4A_TABLES.map(table)],
        );
        assert.equal(rows[0]?.present, 0);
        const applied = await client.query<{ migration_name: string }>(
          `SELECT migration_name FROM ${history} ORDER BY migration_name`,
        );
        assert.deepEqual(
          applied.rows.map(({ migration_name }) => migration_name),
          prefix,
        );
      };
      await absent();
      // One table of the records created ahead of the migration is a layout nobody shipped.
      const early = table('m4a_guard_releases');
      await client.query(`CREATE TABLE ${early} (attempt_id uuid)`);
      try {
        await assert.rejects(
          runCoordinator(owner, runtime, () => {
            assert.fail('Rejected preflight reached deploy.');
          }),
          { code: 'PREFLIGHT' },
        );
      } finally {
        await client.query(`DROP TABLE ${early}`);
      }
      await absent();

      await runCoordinator(owner, runtime);
      const applied = await client.query<{ migration_name: string }>(
        `SELECT migration_name FROM ${history} ORDER BY migration_name`,
      );
      assert.deepEqual(
        applied.rows.map(({ migration_name }) => migration_name),
        await shippedMigrations(),
      );
      // Nothing is backfilled: the run that existed has no request, no decision and no attempt.
      for (const name of M4A_TABLES) {
        const { rows } = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ${table(name)}`,
        );
        assert.deepEqual(rows, [{ n: 0 }], name);
      }

      const login = new pg.Client({
        connectionString: runtime.href,
        connectionTimeoutMillis: 3_000,
      });
      await login.connect();
      try {
        for (const name of M4A_TABLES) {
          // The runtime reads and may append (a release of no attempt fails its key, not its privilege) …
          assert.equal((await login.query(`SELECT 1 FROM ${table(name)}`)).rowCount, 0);
          // … and nothing else.
          for (const statement of [
            `UPDATE ${table(name)} SET run_id = run_id`,
            `DELETE FROM ${table(name)}`,
            `TRUNCATE ${table(name)}`,
          ]) {
            if (name === 'm4a_guard_releases' && statement.startsWith('UPDATE')) continue;
            await assert.rejects(login.query(statement), { code: '42501' }, statement);
          }
          // Even the owner cannot empty a table of the records, with every table that refers to it: the statement
          // triggers refuse it.
          await assert.rejects(
            client.query(`TRUNCATE ${table(name)} CASCADE`),
            { code: 'P0001' },
            name,
          );
        }
        await assert.rejects(
          login.query(
            `INSERT INTO ${table('m4a_guard_releases')}
               (attempt_id, target_epoch, slot, generation, kind, outcome_guard, resolution_kind, released_at)
             VALUES ($1, 1, 'lab-marker', 1, 'outcome', 'released', NULL, now())`,
            [randomUUID()],
          ),
          { code: '23503' },
        );
        await assert.rejects(login.query(`UPDATE ${table('m4a_guard_releases')} SET slot = slot`), {
          code: '42501',
        });
      } finally {
        await login.end();
      }
      // A second run of the coordinator finds the records it made and changes nothing.
      await runCoordinator(owner, runtime);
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
  'upgrades the M4a records predecessor to the send results without a backfill, append-only for the runtime',
  { skip: requiresPostgres },
  async () => {
    assert.ok(ownerUrl && runtimeUrl);
    const owner = new URL(ownerUrl);
    const runtime = new URL(runtimeUrl);
    const schema = `sw_test_m4a_send_${randomBytes(6).toString('hex')}`;
    owner.searchParams.set('schema', schema);
    runtime.searchParams.set('schema', schema);
    const client = new pg.Client({ connectionString: owner.href, connectionTimeoutMillis: 3_000 });
    const quoted = aclIdentifier(schema);
    const history = `${quoted}."_prisma_migrations"`;
    const table = (name: string) => `${quoted}.${aclIdentifier(name)}`;
    const results = table('m4a_send_results');
    await client.connect();
    let created = false;
    try {
      await client.query(`CREATE SCHEMA ${quoted}`);
      created = true;
      const prefix = await deployPredecessor(owner, 'records');
      assert.equal(prefix.at(-1), '20261227000000_m4a_records');
      const before = async () => {
        const { rows } = await client.query<{ present: boolean; digest: boolean }>(
          `SELECT pg_catalog.to_regclass($1) IS NOT NULL AS present,
                  EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                           WHERE attrelid = pg_catalog.to_regclass($2) AND attname = 'claim_digest'
                             AND NOT attisdropped) AS digest`,
          [results, table('m4a_dispatches')],
        );
        assert.deepEqual(rows, [{ present: false, digest: false }]);
        const applied = await client.query<{ migration_name: string }>(
          `SELECT migration_name FROM ${history} ORDER BY migration_name`,
        );
        assert.deepEqual(
          applied.rows.map(({ migration_name }) => migration_name),
          prefix,
        );
      };
      await before();
      // The new table made ahead of its migration is a layout nobody shipped.
      await client.query(`CREATE TABLE ${results} (attempt_id uuid)`);
      try {
        await assert.rejects(
          runCoordinator(owner, runtime, () => {
            assert.fail('Rejected preflight reached deploy.');
          }),
          { code: 'PREFLIGHT' },
        );
      } finally {
        await client.query(`DROP TABLE ${results}`);
      }
      await before();

      // A claim as the records of PR 3 wrote it, put straight into their table: its parents are the business of the
      // store's tests, here only the row has to live through the upgrade. The owner of the CI database is a superuser,
      // which alone may leave out the keys of a fixture row.
      const dispatches = table('m4a_dispatches');
      await client.query('SET session_replication_role = replica');
      try {
        await client.query(
          `INSERT INTO ${dispatches}
             (attempt_id, run_id, reserved_at, kind, at, envelope_hash, fence, event_seq)
           VALUES ($1, $2, '2026-11-01T10:00:00Z', 'claimed', '2026-11-01T10:00:00.001Z', $3, 2, 1)`,
          [randomUUID(), randomUUID(), 'a'.repeat(64)],
        );
      } finally {
        await client.query('SET session_replication_role = origin');
      }
      const written = async () =>
        (
          await client.query<Record<string, unknown>>(
            `SELECT attempt_id, run_id, reserved_at, kind, at, envelope_hash, fence, event_seq FROM ${dispatches}`,
          )
        ).rows;
      const old = await written();
      assert.equal(old.length, 1);

      await runCoordinator(owner, runtime);
      assert.deepEqual(await written(), old);
      assert.deepEqual((await client.query(`SELECT claim_digest FROM ${dispatches}`)).rows, [
        { claim_digest: null },
      ]);
      // Without a digest no result binds to it, whatever digest a writer names.
      await assert.rejects(
        client.query(
          `INSERT INTO ${results}
             (attempt_id, run_id, fence, claim_digest, dispatched_at, answer, recorded_at)
           SELECT attempt_id, run_id, fence, $1, at, 'null'::jsonb, at FROM ${dispatches}`,
          [`v1:${'0'.repeat(64)}`],
        ),
        { code: '23503' },
      );
      const applied = await client.query<{ migration_name: string }>(
        `SELECT migration_name FROM ${history} ORDER BY migration_name`,
      );
      assert.deepEqual(
        applied.rows.map(({ migration_name }) => migration_name),
        await shippedMigrations(),
      );
      const counted = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${results}`,
      );
      assert.deepEqual(counted.rows, [{ n: 0 }]);
      // A claim written before keeps its row: the digest is a nullable column with no default, so the upgrade writes no
      // value into an existing row and invents no digest that a result could be attached by (the store test
      // `keep a claim written before the send results` shows such a claim taking none).
      const digest = await client.query<{ notnull: boolean; hasdef: boolean }>(
        `SELECT attnotnull AS notnull, atthasdef AS hasdef FROM pg_catalog.pg_attribute
          WHERE attrelid = pg_catalog.to_regclass($1) AND attname = 'claim_digest' AND NOT attisdropped`,
        [table('m4a_dispatches')],
      );
      assert.deepEqual(digest.rows, [{ notnull: false, hasdef: false }]);

      const login = new pg.Client({
        connectionString: runtime.href,
        connectionTimeoutMillis: 3_000,
      });
      await login.connect();
      try {
        assert.equal((await login.query(`SELECT 1 FROM ${results}`)).rowCount, 0);
        for (const statement of [
          `UPDATE ${results} SET run_id = run_id`,
          `DELETE FROM ${results}`,
          `TRUNCATE ${results}`,
        ]) {
          await assert.rejects(login.query(statement), { code: '42501' }, statement);
        }
        // The runtime may append, but a result binds to a claim with exactly its digest and fence: there is none.
        await assert.rejects(
          login.query(
            `INSERT INTO ${results}
               (attempt_id, run_id, fence, claim_digest, dispatched_at, answer, recorded_at)
             VALUES ($1, $2, 1, $3, now(), 'null'::jsonb, now())`,
            [randomUUID(), randomUUID(), `v1:${'0'.repeat(64)}`],
          ),
          { code: '23503' },
        );
        await assert.rejects(client.query(`TRUNCATE ${results} CASCADE`), { code: 'P0001' });
      } finally {
        await login.end();
      }
      await runCoordinator(owner, runtime);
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
  'upgrades the send-results predecessor with the two indexes of the reads, and nothing else',
  { skip: requiresPostgres },
  async () => {
    assert.ok(ownerUrl && runtimeUrl);
    const owner = new URL(ownerUrl);
    const runtime = new URL(runtimeUrl);
    const schema = `sw_test_m4a_reads_${randomBytes(6).toString('hex')}`;
    owner.searchParams.set('schema', schema);
    runtime.searchParams.set('schema', schema);
    const client = new pg.Client({ connectionString: owner.href, connectionTimeoutMillis: 3_000 });
    const quoted = aclIdentifier(schema);
    const history = `${quoted}."_prisma_migrations"`;
    const READ_INDEXES = ['m4a_observations_run_event_idx', 'm4a_requests_rollback_of_run_idx'];
    /** The indexes of the reads that the schema holds, with their columns and whether they are unique. */
    const readIndexes = async () =>
      (
        await client.query<{ name: string; unique: boolean; columns: string[] }>(
          `SELECT ic.relname::text AS name, i.indisunique AS unique,
                  ARRAY(SELECT a.attname::text
                          FROM pg_catalog.unnest(i.indkey::int2[]) WITH ORDINALITY k(attnum, ord)
                          JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
                         ORDER BY k.ord) AS columns
             FROM pg_catalog.pg_index i
             JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
            WHERE ic.relnamespace = $1::regnamespace AND ic.relname = ANY ($2::text[])
            ORDER BY ic.relname`,
          [schema, READ_INDEXES],
        )
      ).rows;
    await client.connect();
    let created = false;
    try {
      await client.query(`CREATE SCHEMA ${quoted}`);
      created = true;
      const prefix = await deployPredecessor(owner, 'send');
      assert.equal(prefix.at(-1), '20261228000000_m4a_send_results');
      assert.deepEqual(await readIndexes(), []);
      // One index of the reads made ahead of its migration is a layout nobody shipped (neither shape holds).
      await client.query(
        `CREATE INDEX m4a_requests_rollback_of_run_idx ON ${quoted}.m4a_requests (rollback_of_run_id, audit_seq)`,
      );
      try {
        await assert.rejects(
          runCoordinator(owner, runtime, () => {
            assert.fail('Rejected preflight reached deploy.');
          }),
          { code: 'PREFLIGHT' },
        );
      } finally {
        await client.query(`DROP INDEX ${quoted}.m4a_requests_rollback_of_run_idx`);
      }
      // A relation of that name on any other table would make the CREATE INDEX of the migration fail inside the deploy,
      // and its failed row would block every retry: refused in preflight, the deploy is never called and the history
      // stays exactly as it was.
      const historyRows = async () =>
        (
          await client.query<Record<string, unknown>>(
            `SELECT migration_name, checksum, finished_at, rolled_back_at, applied_steps_count
               FROM ${history} ORDER BY migration_name`,
          )
        ).rows;
      const kept = await historyRows();
      for (const name of READ_INDEXES) {
        await client.query(`CREATE INDEX ${aclIdentifier(name)} ON ${quoted}.runs (id)`);
        try {
          let deployed = false;
          await assert.rejects(
            runCoordinator(owner, runtime, () => {
              deployed = true;
              assert.fail('Rejected preflight reached deploy.');
            }),
            { code: 'PREFLIGHT' },
            name,
          );
          assert.equal(deployed, false, name);
          assert.deepEqual(await historyRows(), kept, name);
        } finally {
          await client.query(`DROP INDEX ${quoted}.${aclIdentifier(name)}`);
        }
      }
      await runCoordinator(owner, runtime);
      assert.deepEqual(await readIndexes(), [
        { name: 'm4a_observations_run_event_idx', unique: false, columns: ['run_id', 'event_seq'] },
        {
          name: 'm4a_requests_rollback_of_run_idx',
          unique: false,
          columns: ['rollback_of_run_id', 'audit_seq'],
        },
      ]);
      const applied = await client.query<{ migration_name: string }>(
        `SELECT migration_name FROM ${history} ORDER BY migration_name`,
      );
      assert.deepEqual(
        applied.rows.map(({ migration_name }) => migration_name),
        await shippedMigrations(),
      );
      // A second run finds the managed layout and changes nothing.
      await runCoordinator(owner, runtime);
      assert.equal((await readIndexes()).length, 2);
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
  'upgrades the read-indexes predecessor with the three enrollment tables, and nothing else',
  { skip: requiresPostgres },
  async () => {
    assert.ok(ownerUrl && runtimeUrl);
    const owner = new URL(ownerUrl);
    const runtime = new URL(runtimeUrl);
    const schema = `sw_test_enrollment_${randomBytes(6).toString('hex')}`;
    owner.searchParams.set('schema', schema);
    runtime.searchParams.set('schema', schema);
    const client = new pg.Client({ connectionString: owner.href, connectionTimeoutMillis: 3_000 });
    const quoted = aclIdentifier(schema);
    const history = `${quoted}."_prisma_migrations"`;
    const TABLES = [
      'enrollment_confirmations',
      'enrollment_preflight_attempts',
      'enrollment_preflight_results',
    ];
    const held = async (): Promise<string[]> =>
      (
        await client.query<{ name: string }>(
          `SELECT c.relname::text AS name FROM pg_catalog.pg_class c
            WHERE c.relnamespace = $1::regnamespace AND c.relname LIKE 'enrollment%'
              AND c.relname NOT LIKE 'enrollment\\_stage%' ORDER BY 1`,
          [schema],
        )
      ).rows.map(({ name }) => name);
    await client.connect();
    let created = false;
    try {
      await client.query(`CREATE SCHEMA ${quoted}`);
      created = true;
      const prefix = await deployPredecessor(owner, 'reads');
      assert.equal(prefix.at(-1), '20261228120000_m4a_read_indexes');
      assert.deepEqual(await held(), []);
      // A relation of the name of one of the new tables or indexes, of any kind, would make the migration fail inside
      // the deploy and leave a failed row that blocks every retry: refused in preflight, with the history untouched.
      const historyRows = async () =>
        (
          await client.query<Record<string, unknown>>(
            `SELECT migration_name, checksum, finished_at, rolled_back_at, applied_steps_count
               FROM ${history} ORDER BY migration_name`,
          )
        ).rows;
      const kept = await historyRows();
      for (const statement of [
        [
          'CREATE INDEX enrollment_confirmations_key ON {S}.runs (id)',
          'DROP INDEX {S}.enrollment_confirmations_key',
        ],
        [
          'CREATE SEQUENCE {S}.enrollment_preflight_results',
          'DROP SEQUENCE {S}.enrollment_preflight_results',
        ],
        [
          'CREATE TABLE {S}.enrollment_preflight_attempts_server_idx (a int)',
          'DROP TABLE {S}.enrollment_preflight_attempts_server_idx',
        ],
      ] as const) {
        await client.query(statement[0].replaceAll('{S}', quoted));
        try {
          let deployed = false;
          await assert.rejects(
            runCoordinator(owner, runtime, () => {
              deployed = true;
              assert.fail('Rejected preflight reached deploy.');
            }),
            { code: 'PREFLIGHT' },
            statement[0],
          );
          assert.equal(deployed, false, statement[0]);
          assert.deepEqual(await historyRows(), kept, statement[0]);
        } finally {
          await client.query(statement[1].replaceAll('{S}', quoted));
        }
      }
      // The predecessor holds real rows, and the rights of every table of it are as they were: the upgrade adds the three
      // tables and touches neither (rows by their content, rights by their text).
      const populated = {
        server: randomUUID(),
        artifact: randomUUID(),
      };
      await client.query(
        `INSERT INTO ${quoted}."servers" (id, name, address, updated_at)
              VALUES ($1, 'enrollment-fixture', 'node.example.invalid', now())`,
        [populated.server],
      );
      await client.query(
        `INSERT INTO ${quoted}."server_artifacts"
           (id, server_id, name, version, sha256, size, destination, remote_path, pushed_at)
         VALUES ($1, $2, 'fixture-tool', '1.0.0', $3, 10, 'system', '/opt/swellwright/fixture-tool', now())`,
        [populated.artifact, populated.server, 'a'.repeat(64)],
      );
      // A plain Prisma deploy leaves the predecessor with no right for the runtime login, as the real history is: the
      // coordinator of the release before this one had granted them. They are granted the way it does (the table rights
      // of the catalog, the schema, the columns of the history that the login reads), without the new tables.
      const runtimeRole = aclIdentifier(decodeURIComponent(runtime.username));
      const grants = [`GRANT USAGE ON SCHEMA ${quoted} TO ${runtimeRole}`];
      for (const [table, rights] of Object.entries(RUNTIME_TABLE_PRIVILEGES)) {
        if (TABLES.includes(table) || table.startsWith('enrollment_stage_')) continue;
        grants.push(
          `GRANT ${rights.join(', ')} ON TABLE ${quoted}.${aclIdentifier(table)} TO ${runtimeRole}`,
        );
      }
      // The history has no table right for the login, only its columns; the coordinator revoked the default ones first, so the
      // table has its own list (the owner's entry) and not the null of an untouched table.
      grants.push(
        `REVOKE ALL PRIVILEGES ON TABLE ${history} FROM PUBLIC, ${runtimeRole}`,
        `GRANT SELECT (${RUNTIME_MIGRATION_COLUMNS.map(aclIdentifier).join(', ')}) ON TABLE ${history} TO ${runtimeRole}`,
      );
      await client.query(grants.join(';\n'));
      const survives = async () => ({
        columns: (
          await client.query<{ name: string; acl: string }>(
            `SELECT a.attrelid::regclass::text || '.' || a.attname AS name, a.attacl::text AS acl
               FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
              WHERE c.relnamespace = $1::regnamespace AND a.attacl IS NOT NULL ORDER BY 1`,
            [schema],
          )
        ).rows,
        servers: (await client.query(`SELECT * FROM ${quoted}."servers" ORDER BY id`)).rows,
        artifacts: (await client.query(`SELECT * FROM ${quoted}."server_artifacts" ORDER BY id`))
          .rows,
        audit: (await client.query(`SELECT count(*)::int AS n FROM ${quoted}."audit_events"`)).rows,
        rights: (
          await client.query<{ name: string; acl: string | null }>(
            `SELECT c.relname::text AS name, c.relacl::text AS acl FROM pg_catalog.pg_class c
              WHERE c.relnamespace = $1::regnamespace AND c.relkind IN ('r', 'S', 'i')
                AND c.relname NOT LIKE 'enrollment%' ORDER BY 1`,
            [schema],
          )
        ).rows,
      });
      const before = await survives();
      assert.equal(before.servers.length, 1);
      assert.ok(before.rights.length > 10, 'the rights of the predecessor were read');
      assert.ok(
        before.rights.some(({ acl }) => acl !== null),
        'the runtime login holds rights on the predecessor',
      );
      await runCoordinator(owner, runtime);
      assert.deepEqual(
        await survives(),
        before,
        'rows and rights of the predecessor are as they were',
      );
      assert.deepEqual(await held(), [
        'enrollment_confirmations',
        'enrollment_confirmations_key',
        'enrollment_confirmations_pkey',
        'enrollment_preflight_attempts',
        'enrollment_preflight_attempts_pkey',
        'enrollment_preflight_attempts_request_key',
        'enrollment_preflight_attempts_server_idx',
        'enrollment_preflight_results',
        'enrollment_preflight_results_pkey',
      ]);
      const applied = await client.query<{ migration_name: string }>(
        `SELECT migration_name FROM ${history} ORDER BY migration_name`,
      );
      assert.deepEqual(
        applied.rows.map(({ migration_name }) => migration_name),
        await shippedMigrations(),
      );
      // Nothing was written, and no existing table changed its rights or its rows.
      for (const name of TABLES) {
        assert.deepEqual(
          (await client.query(`SELECT count(*)::int AS n FROM ${quoted}.${aclIdentifier(name)}`))
            .rows,
          [{ n: 0 }],
          name,
        );
      }
      const login = new pg.Client({
        connectionString: runtime.href,
        connectionTimeoutMillis: 3_000,
      });
      await login.connect();
      try {
        const attempts = `${quoted}.enrollment_preflight_attempts`;
        const results = `${quoted}.enrollment_preflight_results`;
        const id = randomUUID();
        const fingerprint = `SHA256:${'A'.repeat(43)}`;
        // The runtime login may add the intent and the result: history, never changed or removed.
        await login.query(
          `INSERT INTO ${attempts}
             (id, request_id, server_id, access_id, destination_revision, fingerprint_sha256, script_sha256,
              requested_by_id, audit_seq)
           VALUES ($1, $2, $3, $4, 1, $5, $6, $7, 1)`,
          [id, randomUUID(), randomUUID(), randomUUID(), fingerprint, 'a'.repeat(64), randomUUID()],
        );
        for (const statement of [
          `UPDATE ${attempts} SET audit_seq = 2`,
          `DELETE FROM ${attempts}`,
          `TRUNCATE ${attempts}`,
        ]) {
          await assert.rejects(login.query(statement), { code: '42501' }, statement);
        }
        // A result follows an intent that exists, and carries the fields of its outcome and no others.
        await assert.rejects(
          login.query(
            `INSERT INTO ${results} (attempt_id, duration_ms, outcome, error_code, audit_seq)
             VALUES ($1, 5, 'refused', 'secret_expired', 2)`,
            [randomUUID()],
          ),
          { code: '23503' },
        );
        await assert.rejects(
          login.query(
            `INSERT INTO ${results} (attempt_id, duration_ms, outcome, audit_seq) VALUES ($1, 5, 'refused', 2)`,
            [id],
          ),
          { code: '23514' },
        );
        await assert.rejects(
          login.query(
            `INSERT INTO ${results} (attempt_id, duration_ms, outcome, verdict, audit_seq)
             VALUES ($1, 5, 'login_failed', 'ready', 2)`,
            [id],
          ),
          { code: '23514' },
        );
        await login.query(
          `INSERT INTO ${results} (attempt_id, duration_ms, outcome, login_error, audit_seq)
           VALUES ($1, 5, 'login_failed', 'authentication_failed', 2)`,
          [id],
        );
        await assert.rejects(
          login.query(
            `INSERT INTO ${results} (attempt_id, duration_ms, outcome, login_error, audit_seq)
             VALUES ($1, 5, 'login_failed', 'authentication_failed', 3)`,
            [id],
          ),
          { code: '23505' },
        );
        // The same request ID twice is refused by the database, not by the application alone.
        const request = randomUUID();
        const again = (row: string) =>
          login.query(
            `INSERT INTO ${attempts}
               (id, request_id, server_id, access_id, destination_revision, fingerprint_sha256, script_sha256,
                requested_by_id, audit_seq)
             VALUES ($1, $2, $3, $4, 1, $5, $6, $7, 3)`,
            [row, request, randomUUID(), randomUUID(), fingerprint, 'b'.repeat(64), randomUUID()],
          );
        await again(randomUUID());
        await assert.rejects(again(randomUUID()), { code: '23505' });
      } finally {
        await login.end();
      }
      // A second run finds the managed layout and changes nothing.
      await runCoordinator(owner, runtime);
      assert.equal((await held()).length, 9);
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
  'upgrades the enrollment-preflight predecessor with the five tables of the right to one send, and nothing else',
  { skip: requiresPostgres },
  async () => {
    assert.ok(ownerUrl && runtimeUrl);
    const owner = new URL(ownerUrl);
    const runtime = new URL(runtimeUrl);
    const schema = `sw_test_stage_${randomBytes(6).toString('hex')}`;
    owner.searchParams.set('schema', schema);
    runtime.searchParams.set('schema', schema);
    const client = new pg.Client({ connectionString: owner.href, connectionTimeoutMillis: 3_000 });
    const quoted = aclIdentifier(schema);
    const history = `${quoted}."_prisma_migrations"`;
    const STAGE = [
      'enrollment_stage_attempts',
      'enrollment_stage_events',
      'enrollment_stage_plans',
      'enrollment_stage_releases',
      'enrollment_stage_targets',
    ];
    const held = async (): Promise<string[]> =>
      (
        await client.query<{ name: string }>(
          `SELECT c.relname::text AS name FROM pg_catalog.pg_class c
            WHERE c.relnamespace = $1::regnamespace AND c.relname LIKE 'enrollment\\_stage%'
              AND c.relkind = 'r' ORDER BY 1`,
          [schema],
        )
      ).rows.map(({ name }) => name);
    await client.connect();
    let created = false;
    try {
      await client.query(`CREATE SCHEMA ${quoted}`);
      created = true;
      const prefix = await deployPredecessor(owner, 'preflight');
      assert.equal(prefix.at(-1), '20261231000000_enrollment_preflight');
      assert.deepEqual(await held(), []);
      // A relation of the name of one of the new tables or their indexes, of any kind, would fail the migration inside the
      // deploy and leave a failed row that blocks every retry: refused in preflight, with the history untouched.
      const historyRows = async () =>
        (
          await client.query<Record<string, unknown>>(
            `SELECT migration_name, checksum, finished_at, rolled_back_at, applied_steps_count
               FROM ${history} ORDER BY migration_name`,
          )
        ).rows;
      const kept = await historyRows();
      for (const statement of [
        [
          'CREATE INDEX enrollment_stage_attempts_guard_key ON {S}.runs (id)',
          'DROP INDEX {S}.enrollment_stage_attempts_guard_key',
        ],
        [
          'CREATE SEQUENCE {S}.enrollment_stage_releases',
          'DROP SEQUENCE {S}.enrollment_stage_releases',
        ],
        [
          'CREATE TABLE {S}.enrollment_stage_plans_hash_key (a int)',
          'DROP TABLE {S}.enrollment_stage_plans_hash_key',
        ],
      ] as const) {
        await client.query(statement[0].replaceAll('{S}', quoted));
        try {
          let deployed = false;
          await assert.rejects(
            runCoordinator(owner, runtime, () => {
              deployed = true;
              assert.fail('Rejected preflight reached deploy.');
            }),
            { code: 'PREFLIGHT' },
            statement[0],
          );
          assert.equal(deployed, false, statement[0]);
          assert.deepEqual(await historyRows(), kept, statement[0]);
        } finally {
          await client.query(statement[1].replaceAll('{S}', quoted));
        }
      }
      // The predecessor holds real rows (a server, a preflight intent); the upgrade touches neither, nor any right.
      const populated = { server: randomUUID(), attempt: randomUUID() };
      await client.query(
        `INSERT INTO ${quoted}."servers" (id, name, address, updated_at)
              VALUES ($1, 'stage-fixture', 'node.example.invalid', now())`,
        [populated.server],
      );
      const fingerprint = `SHA256:${'A'.repeat(43)}`;
      await client.query(
        `INSERT INTO ${quoted}.enrollment_preflight_attempts
           (id, request_id, server_id, access_id, destination_revision, fingerprint_sha256, script_sha256,
            requested_by_id, audit_seq)
         VALUES ($1, $2, $3, $4, 1, $5, $6, $7, 1)`,
        [
          populated.attempt,
          randomUUID(),
          populated.server,
          randomUUID(),
          fingerprint,
          'a'.repeat(64),
          randomUUID(),
        ],
      );
      const runtimeRole = aclIdentifier(decodeURIComponent(runtime.username));
      const grants = [`GRANT USAGE ON SCHEMA ${quoted} TO ${runtimeRole}`];
      for (const [table, rights] of Object.entries(RUNTIME_TABLE_PRIVILEGES)) {
        if (STAGE.includes(table)) continue;
        grants.push(
          `GRANT ${rights.join(', ')} ON TABLE ${quoted}.${aclIdentifier(table)} TO ${runtimeRole}`,
        );
      }
      grants.push(
        `REVOKE ALL PRIVILEGES ON TABLE ${history} FROM PUBLIC, ${runtimeRole}`,
        `GRANT SELECT (${RUNTIME_MIGRATION_COLUMNS.map(aclIdentifier).join(', ')}) ON TABLE ${history} TO ${runtimeRole}`,
      );
      await client.query(grants.join(';\n'));
      const survives = async () => ({
        servers: (await client.query(`SELECT * FROM ${quoted}."servers" ORDER BY id`)).rows,
        attempts: (
          await client.query(`SELECT * FROM ${quoted}.enrollment_preflight_attempts ORDER BY id`)
        ).rows,
        rights: (
          await client.query<{ name: string; acl: string | null }>(
            `SELECT c.relname::text AS name, c.relacl::text AS acl FROM pg_catalog.pg_class c
              WHERE c.relnamespace = $1::regnamespace AND c.relkind IN ('r', 'S', 'i')
                AND c.relname NOT LIKE 'enrollment\\_stage%' ORDER BY 1`,
            [schema],
          )
        ).rows,
      });
      const before = await survives();
      assert.equal(before.attempts.length, 1);
      assert.ok(before.rights.some(({ acl }) => acl !== null));
      await runCoordinator(owner, runtime);
      assert.deepEqual(
        await survives(),
        before,
        'rows and rights of the predecessor are as they were',
      );
      assert.deepEqual(await held(), STAGE);
      const applied = await client.query<{ migration_name: string }>(
        `SELECT migration_name FROM ${history} ORDER BY migration_name`,
      );
      assert.deepEqual(
        applied.rows.map(({ migration_name }) => migration_name),
        await shippedMigrations(),
      );
      for (const name of STAGE) {
        assert.deepEqual(
          (await client.query(`SELECT count(*)::int AS n FROM ${quoted}.${aclIdentifier(name)}`))
            .rows,
          [{ n: 0 }],
          name,
        );
      }
      // The runtime login adds history and cannot change or remove it, whatever the table.
      const login = new pg.Client({
        connectionString: runtime.href,
        connectionTimeoutMillis: 3_000,
      });
      await login.connect();
      try {
        const plan = randomUUID();
        await login.query(
          `INSERT INTO ${quoted}.enrollment_stage_plans
             (id, plan_hash, server_id, access_id, destination_revision, fingerprint_sha256, secret_id,
              secret_revision, preflight_attempt_id, artifact_version, artifact_sha256, window_not_before,
              window_not_after, evidence, policy, host_facts, created_by_id, audit_seq)
           VALUES ($1, $2, $3, $4, 1, $5, $6, 1, $7, '1.3.0', $8, now(), now() + interval '15 minutes', '[]', '{}',
                   '{}', $9, 1)`,
          [
            plan,
            'b'.repeat(64),
            populated.server,
            randomUUID(),
            fingerprint,
            randomUUID(),
            populated.attempt,
            'c'.repeat(64),
            randomUUID(),
          ],
        );
        for (const table of STAGE) {
          for (const statement of [
            `UPDATE ${quoted}.${table} SET audit_seq = 2`,
            `DELETE FROM ${quoted}.${table}`,
            `TRUNCATE ${quoted}.${table}`,
          ]) {
            await assert.rejects(login.query(statement), { code: '42501' }, statement);
          }
        }
        // A plan names a preflight attempt that exists.
        await assert.rejects(
          login.query(
            `INSERT INTO ${quoted}.enrollment_stage_plans
               (id, plan_hash, server_id, access_id, destination_revision, fingerprint_sha256, secret_id,
                secret_revision, preflight_attempt_id, artifact_version, artifact_sha256, window_not_before,
                window_not_after, evidence, policy, host_facts, created_by_id, audit_seq)
             VALUES ($1, $2, $3, $4, 1, $5, $6, 1, $7, '1.3.0', $8, now(), now() + interval '15 minutes', '[]', '{}',
                     '{}', $9, 1)`,
            [
              randomUUID(),
              'd'.repeat(64),
              populated.server,
              randomUUID(),
              fingerprint,
              randomUUID(),
              randomUUID(),
              'c'.repeat(64),
              randomUUID(),
            ],
          ),
          { code: '23503' },
        );
      } finally {
        await login.end();
      }
      // A second run finds the managed layout and changes nothing.
      await runCoordinator(owner, runtime);
      assert.deepEqual(await held(), STAGE);
    } finally {
      try {
        if (created) await client.query(`DROP SCHEMA ${quoted} CASCADE`);
      } finally {
        await client.end();
      }
    }
  },
);
