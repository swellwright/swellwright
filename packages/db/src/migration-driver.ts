import { spawn } from 'node:child_process';
import { createHash, randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import pg from 'pg';

import { provisionBundled } from './bundled-provisioning.js';
import { Database } from './database.js';
import {
  MigrationError,
  type MigrationConfig,
  type MigrationOwner,
  type MigrationPorts,
} from './migrate-runtime.js';
import { waitForMigrationJob } from './migration-job.js';
import { assertPredecessorChecks } from './migration-upgrade.js';
import { shippedMigrations } from './migrations.js';
import {
  aclIdentifier,
  applyRuntimeAcl,
  assertRuntimeMigrationScope,
  type ManagedMigrationLayout,
  MIGRATION_HISTORY_TABLE,
  type RuntimeAclClient,
} from './runtime-acl.js';

export const MIGRATION_NAMESPACE = 0x53574d47;
export const MIGRATION_KEY = 1;
const DEPLOY_TIMEOUT_MS = 300_000;
const DRAIN_TIMEOUT_MS = 3_000;
const WRAPPER = fileURLToPath(new URL('../scripts/prisma.mjs', import.meta.url));
const TRUSTED_PATH = 'SET search_path TO pg_catalog, pg_temp';
const LAUNCH_ATTEMPTS = '20261128140000_command_launch_attempts';
const PRE_LAUNCH_ATTEMPTS = '20261126140000_secret_destinations';
const SNAPSHOT_EQUALITY = '20261129160000_panel_snapshot_equality';
const COPY_ATTEMPTS = '20261201000000_artifact_copy_attempts';
const M4A_RECORDS = '20261227000000_m4a_records';
const M4A_SEND_RESULTS = '20261228000000_m4a_send_results';
const M4A_READ_INDEXES = '20261228120000_m4a_read_indexes';
const ENROLLMENT_PREFLIGHT = '20261231000000_enrollment_preflight';
const ENROLLMENT_STAGE_GUARD = '20261231120000_enrollment_stage_guard';
/** Migrations a predecessor layout lacks at the end of the shipped history, newest first. */
const PREDECESSOR_TAIL: Readonly<Record<Exclude<ManagedMigrationLayout, 'managed'>, number>> = {
  pre_enrollment_stage_guard: 1,
  pre_enrollment_preflight: 2,
  pre_m4a_read_indexes: 3,
  pre_m4a_send_results: 4,
  pre_m4a_records: 5,
  pre_artifact_copy_attempts: 6,
  pre_snapshot_equality: 7,
  pre_launch_attempts: 8,
};

function connection(url: string): pg.Client {
  return new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: 3_000,
    statement_timeout: 15_000,
    lock_timeout: 5_000,
    query_timeout: 17_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 5_000,
  });
}

async function closeSession(client: pg.Client): Promise<void> {
  const timer = setTimeout(() => {
    client.connection.stream.destroy();
  }, 2_000);
  try {
    await client.end();
  } finally {
    clearTimeout(timer);
  }
}

async function openOwner(config: MigrationConfig, stop: AbortSignal): Promise<MigrationOwner> {
  const client = connection(config.ownerUrl);
  const lost = new AbortController();
  const signal = AbortSignal.any([lost.signal, stop]);
  const lose = () => {
    lost.abort();
  };
  client.on('error', lose);
  client.on('end', lose);
  try {
    signal.throwIfAborted();
    await client.connect();
    await client.query(TRUSTED_PATH);
  } catch (error) {
    await closeSession(client).catch(() => undefined);
    throw error;
  }
  const witness = randomInt(2, 2 ** 31);
  let pid: number;
  const hasLock = async (via: pg.Client, key: number, sameSession: boolean) =>
    (
      await via.query<{ held: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM pg_catalog.pg_locks
            WHERE locktype = 'advisory' AND granted AND mode = 'ExclusiveLock'
              AND database = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())
              AND classid::bigint = $1 AND objid::bigint = $2 AND objsubid = 2 AND pid = $3
         ) AND (NOT $4::boolean OR pg_catalog.pg_backend_pid() = $3) AS held`,
        [MIGRATION_NAMESPACE, key, pid, sameSession],
      )
    ).rows[0]?.held === true;
  const assertHeld = async () => {
    try {
      signal.throwIfAborted();
      if (!(await hasLock(client, MIGRATION_KEY, true))) throw new Error();
    } catch {
      lose();
      throw new MigrationError('LOCK_LOST');
    }
  };
  return {
    lost: signal,
    async acquire() {
      signal.throwIfAborted();
      const { rows } = await client.query<{ locked: boolean; pid: number }>(
        `SELECT pg_catalog.pg_try_advisory_lock($1::int, $2::int) AS locked,
                pg_catalog.pg_backend_pid() AS pid`,
        [MIGRATION_NAMESPACE, MIGRATION_KEY],
      );
      if (rows[0]?.locked !== true) return false;
      pid = rows[0].pid;
      const proof = await client.query<{ locked: boolean }>(
        `SELECT pg_catalog.pg_try_advisory_lock($1::int, $2::int) AS locked`,
        [MIGRATION_NAMESPACE, witness],
      );
      if (proof.rows[0]?.locked !== true) throw new Error();
      return true;
    },
    assertHeld,
    async preflight() {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      try {
        await assertWritableLogin(client, config.database, config.ownerRole);
        const layout = await assertRuntimeMigrationScope(
          client,
          config.schema,
          config.runtimeRole,
          config.bundledInstallationId === undefined ? 'preflight' : 'bundled_preflight',
        );
        if (layout !== 'empty' && layout !== 'managed')
          await assertPredecessorChecks(client, config.schema);
        if (layout !== 'empty') await assertMigrationHistory(client, config.schema, layout);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      if (config.bundledInstallationId !== undefined) {
        await assertHeld();
        await provisionBundled(
          client,
          config.bundledInstallationId,
          new URL(config.runtimeUrl).password,
          signal,
        );
      }
      // No managed objects or schema USAGE are needed to prove the actual login and database.
      const runtime = connection(config.runtimeUrl);
      runtime.on('error', () => undefined);
      try {
        signal.throwIfAborted();
        await runtime.connect();
        await runtime.query(TRUSTED_PATH);
        await assertWritableLogin(runtime, config.database, config.runtimeRole, true);
        if (!(await hasLock(runtime, witness, false))) throw new Error();
      } finally {
        await closeSession(runtime);
      }
    },
    async begin() {
      await client.query('BEGIN');
    },
    async reconcile() {
      // Vet the catalog and history relation before any data query against it.
      const layout = await assertRuntimeMigrationScope(
        client,
        config.schema,
        config.runtimeRole,
        'reconcile',
      );
      if (layout !== 'managed') throw new Error();
      await assertMigrationHistory(client, config.schema, layout);
      signal.throwIfAborted();
      await applyRuntimeAcl(client, {
        schema: config.schema,
        runtimeRole: config.runtimeRole,
        mode: 'managed',
      });
    },
    async commit() {
      if ((await client.query('COMMIT')).command !== 'COMMIT') throw new Error();
    },
    async rollback() {
      await client.query('ROLLBACK');
    },
    async close() {
      // Closing this dedicated session releases both advisory locks, even on ambiguous failures.
      await closeSession(client);
    },
  };
}

export async function assertMigrationHistory(
  client: RuntimeAclClient,
  schema: string,
  layout: ManagedMigrationLayout,
): Promise<void> {
  let expected = await shippedMigrations();
  if (layout !== 'managed') {
    if (
      expected.at(-1) !== ENROLLMENT_STAGE_GUARD ||
      expected.at(-2) !== ENROLLMENT_PREFLIGHT ||
      expected.at(-3) !== M4A_READ_INDEXES ||
      expected.at(-4) !== M4A_SEND_RESULTS ||
      expected.at(-5) !== M4A_RECORDS ||
      expected.at(-6) !== COPY_ATTEMPTS ||
      expected.at(-7) !== SNAPSHOT_EQUALITY ||
      expected.at(-8) !== LAUNCH_ATTEMPTS ||
      expected.at(-9) !== PRE_LAUNCH_ATTEMPTS
    )
      throw new Error();
    expected = expected.slice(0, -PREDECESSOR_TAIL[layout]);
  }
  const relation = `${aclIdentifier(schema)}.${aclIdentifier(MIGRATION_HISTORY_TABLE)}`;
  const { rows } = await client.query<{ name: string; applied: boolean; checksum: string }>(
    `SELECT migration_name AS name, checksum,
            (finished_at IS NOT NULL AND rolled_back_at IS NULL) AS applied
       FROM ${relation}`,
  );
  const accepted = new Set(expected);
  for (const { name, applied, checksum } of rows) {
    if (!applied || !accepted.delete(name)) throw new Error();
    const sql = await readFile(
      new URL(`../prisma/migrations/${name}/migration.sql`, import.meta.url),
    );
    if (createHash('sha256').update(sql).digest('hex') !== checksum) throw new Error();
  }
  if (accepted.size !== 0) throw new Error();
}

async function assertWritableLogin(
  client: pg.Client,
  database: string,
  role: string,
  restricted = false,
): Promise<void> {
  const { rows } = await client.query<{ valid: boolean }>(
    `SELECT (current_user::text = $1 AND current_user = session_user
             AND current_database()::text = $3
             AND pg_catalog.has_database_privilege(current_user, current_database(), 'CONNECT')
             AND NOT pg_catalog.pg_is_in_recovery()
             AND NOT pg_catalog.current_setting('default_transaction_read_only')::boolean
             AND pg_catalog.current_setting('server_version_num')::int BETWEEN 170000 AND 179999
             AND (NOT $2::boolean OR NOT pg_catalog.has_parameter_privilege(current_user, 'session_replication_role', 'SET'))
             AND pg_catalog.current_setting('session_replication_role') = 'origin') AS valid`,
    [role, restricted, database],
  );
  if (rows[0]?.valid !== true) throw new Error();
}

async function deploy(config: MigrationConfig, owner: MigrationOwner): Promise<void> {
  await owner.assertHeld();
  owner.lost.throwIfAborted();
  const child = spawn(process.execPath, [WRAPPER, 'migrate', 'deploy'], {
    detached: true,
    stdio: 'ignore',
    // Prisma only gets the owner URL. In particular no runtime URL, inherited engine override,
    // Prisma lock bypass, NODE_OPTIONS, PG* overrides or provider debug options reach the child.
    env: {
      PATH: process.env['PATH'],
      CI: 'true',
      CHECKPOINT_DISABLE: '1',
      DO_NOT_TRACK: '1',
      SW_PRISMA_ENGINE_PREINSTALLED: '1',
      SW_DATABASE_URL: config.ownerUrl,
    },
  });
  const done = new Promise<boolean>((resolve) => {
    child.once('error', () => {
      resolve(false);
    });
    child.once('exit', (code, signal) => {
      resolve(code === 0 && signal === null);
    });
  });
  const group = child.pid;
  const verificationLost = new AbortController();
  const monitor = AbortSignal.any([owner.lost, verificationLost.signal]);
  let checking = false;
  const heartbeat = setInterval(() => {
    if (checking) return;
    checking = true;
    void owner
      .assertHeld()
      .catch(() => {
        verificationLost.abort();
      })
      .finally(() => {
        checking = false;
      });
  }, 2_000);
  try {
    await waitForMigrationJob(
      {
        exited: done,
        groupExists() {
          if (group === undefined) return false;
          try {
            return process.kill(-group, 0);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
            throw error;
          }
        },
        stopGroup() {
          if (group !== undefined) process.kill(-group, 'SIGKILL');
        },
        unref() {
          child.unref();
        },
      },
      monitor,
      DEPLOY_TIMEOUT_MS,
      DRAIN_TIMEOUT_MS,
    );
  } finally {
    clearInterval(heartbeat);
  }
}

export function migrationPorts(stop: AbortSignal): MigrationPorts {
  return {
    openOwner: (config) => openOwner(config, stop),
    deploy,
    async admit({ runtimeUrl, schema }) {
      const runtime = new Database({ url: runtimeUrl, schema, poolSize: 1 });
      try {
        await runtime.assertRuntimeReady();
      } finally {
        await runtime.close();
      }
    },
  };
}
