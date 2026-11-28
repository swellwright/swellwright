import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

import pg from 'pg';

import { shippedMigrations } from './migrations.js';

const databaseUrl = process.env['SW_TEST_DATABASE_URL'];
const directory = new URL('../prisma/migrations/', import.meta.url);
const migration = '20261126140000_secret_destinations';
const launchMigration = '20261128140000_command_launch_attempts';

describe('the secret destination upgrade', { skip: !databaseUrl }, () => {
  it('keeps pre-upgrade records without approving their destinations', async () => {
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    const schema = `sw_test_${randomUUID().replaceAll('-', '')}`;
    const apply = async (name: string) => {
      await client.query(await readFile(new URL(`${name}/migration.sql`, directory), 'utf8'));
    };
    try {
      await client.query('BEGIN');
      await client.query(`CREATE SCHEMA "${schema}"`);
      await client.query(`SET LOCAL search_path TO "${schema}"`);
      const names = await shippedMigrations();
      const index = names.indexOf(migration);
      assert.ok(index > 0);
      for (const name of names.slice(0, index)) {
        await apply(name);
      }
      const [login, sudo, token, server, panel, snapshot, run] = Array.from({ length: 7 }, () =>
        randomUUID(),
      );
      await client.query(
        `INSERT INTO vault_meta (kdf_salt, kdf_memory_kib, kdf_passes, kdf_parallelism,
                                 passphrase_wrapped_kek, recovery_wrapped_kek)
         VALUES (decode('1011','hex'), 32, 1, 1, decode('1213','hex'), decode('1415','hex'))`,
      );
      await client.query(
        `INSERT INTO secrets (id, name, type, ciphertext, wrapped_dek, updated_at)
         VALUES ($1, 'login', 'ssh_password', decode('0102','hex'), decode('0304','hex'), now()),
                ($2, 'sudo', 'ssh_password', decode('0506','hex'), decode('0708','hex'), now()),
                ($3, 'panel', 'panel_token', decode('090a','hex'), decode('0b0c','hex'), now())`,
        [login, sudo, token],
      );
      await client.query(
        `INSERT INTO servers (id, name, address, updated_at)
         VALUES ($1, 'sample', '192.0.2.10', now())`,
        [server],
      );
      await client.query(
        `INSERT INTO server_host_keys (id, server_id, algorithm, fingerprint_sha256)
         VALUES (gen_random_uuid(), $1, 'ssh-ed25519', 'SHA256:' || repeat('A',43))`,
        [server],
      );
      await client.query(
        `INSERT INTO server_access (id, server_id, method, username, secret_id, sudo_secret_id, updated_at)
         VALUES (gen_random_uuid(), $1, 'password', 'runner', $2, $3, now())`,
        [server, login, sudo],
      );
      await client.query(
        `INSERT INTO panel_connections (id, base_url, token_secret_id, state, trusted_ca, updated_at)
         VALUES ($1, 'https://panel.example.com/panel', $2, 'connected', 'synthetic CA', now())`,
        [panel, token],
      );
      await client.query(
        `INSERT INTO panel_snapshots (id, connection_id, panel_url, kind, counts, coverage, object_count, overall_hash,
                                      kind_hashes, mask_key_id, raw_bytes, size_bytes)
         VALUES ($1, $2, 'https://panel.example.com/panel', 'manual', '{}', '{}', 0, repeat('a',64), '{}', 'fixture', 2, 2)`,
        [snapshot, panel],
      );
      await client.query(
        `INSERT INTO panel_snapshot_contents (snapshot_id, encoding, data, sha256)
         VALUES ($1, 'fixture', decode('0d0e','hex'), repeat('b',64))`,
        [snapshot],
      );
      await client.query(
        `INSERT INTO command_runs (id, mode, state, label, body, body_sha256, sudo, danger_level, timeout_seconds, created_by_name)
         VALUES ($1, 'inline', 'running', 'sample', 'sample', repeat('c',64), false, 'read', 30, 'owner')`,
        [run],
      );
      await client.query(
        `INSERT INTO command_run_targets (id, run_id, ordinal, server_id, server_name, state, step_id, launched, stdout_tail, stderr_tail)
         VALUES (gen_random_uuid(), $1, 0, $2, 'sample', 'running', 'sample-1', true, ''::bytea, ''::bytea),
                (gen_random_uuid(), $1, 1, $2, 'sample', 'pending', 'sample-2', false, ''::bytea, ''::bytea)`,
        [run, server],
      );
      await client.query(
        `INSERT INTO check_runs (id, server_id, server_name, baseline_name, baseline_version, baseline_sha256,
                                 trigger, state, pass_count)
         VALUES (gen_random_uuid(), $1, 'sample', 'sample baseline', 1, repeat('e',64), 'manual', 'completed', 2),
                (gen_random_uuid(), $1, 'sample', 'sample baseline', 1, repeat('e',64), 'scheduled', 'queued', 0)`,
        [server],
      );
      await client.query(
        `INSERT INTO server_artifacts (id, server_id, name, version, sha256, size, destination, remote_path, pushed_at)
         VALUES (gen_random_uuid(), $1, 'sample', '1.0.0', repeat('f',64), 20, 'user',
                 '/home/runner/.swellwright/artifacts/sample/1.0.0/run.sh', now())`,
        [server],
      );
      await client.query(
        `INSERT INTO audit_events (seq, occurred_at, action, outcome, prev_hash, hash)
         VALUES (1, now(), 'panel.connected', 'success', repeat('0',64), repeat('d',64))`,
      );

      const preserved = {
        vault: 'SELECT * FROM vault_meta',
        secrets: 'SELECT * FROM secrets ORDER BY id',
        servers: 'SELECT id, name, address, ssh_port, updated_at FROM servers',
        pins: 'SELECT * FROM server_host_keys',
        access:
          'SELECT id, server_id, method, username, secret_id, sudo_secret_id, priority, created_at, updated_at FROM server_access',
        panel:
          'SELECT id, base_url, token_secret_id, state, trusted_ca, updated_at FROM panel_connections',
        snapshots: 'SELECT * FROM panel_snapshots',
        snapshotContents: 'SELECT * FROM panel_snapshot_contents',
        targets:
          'SELECT id, state, launched, stdout_tail, stderr_tail FROM command_run_targets ORDER BY ordinal',
        checks:
          'SELECT id, state, trigger, pass_count, baseline_sha256 FROM check_runs ORDER BY state',
        artifacts:
          'SELECT id, server_id, name, version, sha256, size, destination, remote_path FROM server_artifacts',
        audit: 'SELECT * FROM audit_events',
      };
      const capture = async () => {
        const records = new Map<string, unknown>();
        for (const [name, sql] of Object.entries(preserved)) {
          records.set(name, (await client.query(sql)).rows);
        }
        return records;
      };
      const before = await capture();
      await apply(migration);
      assert.deepEqual((await client.query('SELECT * FROM server_secret_destinations')).rows, []);
      assert.deepEqual(
        (
          await client.query(
            'SELECT ssh_destination_revision, access_binding_revision FROM command_run_targets ORDER BY ordinal',
          )
        ).rows,
        [
          { ssh_destination_revision: null, access_binding_revision: null },
          { ssh_destination_revision: null, access_binding_revision: null },
        ],
      );
      assert.deepEqual((await client.query('SELECT binding_revision FROM server_access')).rows, [
        { binding_revision: 1 },
      ]);
      assert.deepEqual(
        (
          await client.query(
            'SELECT ssh_destination_revision, access_id, access_binding_revision FROM server_artifacts',
          )
        ).rows,
        [{ ssh_destination_revision: null, access_id: null, access_binding_revision: null }],
      );
      assert.deepEqual(
        (await client.query('SELECT ssh_destination_revision FROM check_runs')).rows,
        [{ ssh_destination_revision: null }, { ssh_destination_revision: null }],
      );
      assert.deepEqual((await client.query('SELECT binding_source FROM panel_connections')).rows, [
        { binding_source: 'migration' },
      ]);
      assert.deepEqual(await capture(), before);
      // The older runner could have sent work from a running row without persisting `launched`.
      // A pending row with evidence of a claim must not be treated as pristine either.
      await client.query(
        `INSERT INTO command_run_targets (id, run_id, ordinal, server_id, server_name, state, step_id, launched, started_at, stdout_tail, stderr_tail)
         VALUES (gen_random_uuid(), $1, 2, $2, 'sample', 'running', 'sample-3', false, NULL, ''::bytea, ''::bytea),
                (gen_random_uuid(), $1, 3, $2, 'sample', 'pending', 'sample-4', false, '2026-11-01T00:00:00Z', ''::bytea, ''::bytea),
                (gen_random_uuid(), $1, 4, $2, 'sample', 'failed', 'sample-5', true, '2026-11-01T00:00:00Z', ''::bytea, ''::bytea)`,
        [run, server],
      );
      const beforeLaunch = await capture();
      await apply(launchMigration);
      assert.deepEqual(await capture(), beforeLaunch);
      const attempted = await client.query<{ attempted: boolean; original_claim: boolean | null }>(
        `SELECT launch_attempted_at IS NOT NULL AS attempted, launch_attempted_at = started_at AS original_claim
         FROM command_run_targets ORDER BY ordinal`,
      );
      assert.deepEqual(
        attempted.rows.map((row) => row.attempted),
        [true, false, true, true, false],
      );
      assert.equal(attempted.rows[3]?.original_claim, true);
      await client.query('SAVEPOINT before_audit_update');
      await assert.rejects(
        client.query("UPDATE audit_events SET action = 'test.changed' WHERE seq = 1"),
        /append-only/u,
      );
      await client.query('ROLLBACK TO SAVEPOINT before_audit_update');
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end();
    }
  });
});
