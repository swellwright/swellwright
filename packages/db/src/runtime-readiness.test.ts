import assert from 'node:assert/strict';
import { it } from 'node:test';

import pg from 'pg';

import { Database } from './database.js';
import { shippedMigrations } from './migrations.js';
import { ENROLLMENT_TABLES } from './enrollment-catalog.js';
import { ENROLLMENT_STAGE_TABLES } from './enrollment-stage-catalog.js';
import { M4A_AUDIT_ROUTINE, M4A_ROUTINE, M4A_TABLES, m4aTriggers } from './m4a-catalog.js';
import { RUNTIME_MIGRATION_COLUMNS, RUNTIME_TABLE_PRIVILEGES } from './runtime-acl.js';

const schema = 'probe "fixture"';
const login = new URL('postgresql://example.invalid/db');
login.username = 'fixture';
const url = login.href;

function fixture() {
  const sql: string[] = [];
  const releases: boolean[] = [];
  const role = {
    safe: true,
    can_connect: true,
    in_recovery: false,
    default_read_only: false,
    owner_oid: '410',
    runtime_role: 'fixture',
  };
  const objects = [
    ...[...Object.keys(RUNTIME_TABLE_PRIVILEGES), '_prisma_migrations'].map((name) => ({
      kind: 'table',
      name,
      valid: true,
    })),
    { kind: 'routine', name: 'audit_events_refuse_change', valid: true },
    { kind: 'trigger', name: 'audit_events_append_only', valid: true },
    { kind: 'trigger', name: 'audit_events_no_truncate', valid: true },
    { kind: 'routine', name: M4A_ROUTINE, valid: true },
    { kind: 'routine', name: M4A_AUDIT_ROUTINE, valid: true },
    ...M4A_TABLES.flatMap((table) =>
      m4aTriggers(table).map((name) => ({ kind: 'trigger', name, valid: true })),
    ),
  ];
  const grants = [
    { kind: 'schema', name: schema, privilege: 'USAGE', column_name: null },
    ...Object.entries(RUNTIME_TABLE_PRIVILEGES).flatMap(([name, rights]) =>
      rights.map((privilege) => ({ kind: 'table', name, privilege, column_name: null })),
    ),
    ...RUNTIME_MIGRATION_COLUMNS.map((column) => ({
      kind: 'column',
      name: '_prisma_migrations',
      privilege: 'SELECT',
      column_name: column,
    })),
  ].map((row) => ({ ...row, by_owner: true, runtime: true, grantable: false }));
  // What the catalog says about the two copy-intent tables, as the attestation reads it.
  const copy = { copy_tables: 3, copy_shape: true };
  // And about the eleven M4a record tables.
  const m4a = { m4a_tables: M4A_TABLES.length, m4a_shape: true };
  // And about the three enrollment record tables (ADR 0060).
  const enrollment = {
    enrollment_tables: ENROLLMENT_TABLES.length as number,
    enrollment_shape: true,
  };
  // And about the five records of the right to one send (ADR 0061).
  const stage = {
    enrollment_stage_tables: ENROLLMENT_STAGE_TABLES.length as number,
    enrollment_stage_shape: true,
  };
  const names: string[] = [];
  let hang = false;
  let fail = false;
  const listeners = new pg.Client();
  const client = {
    user: 'fixture',
    on: listeners.on.bind(listeners),
    removeListener: listeners.removeListener.bind(listeners),
    query(text: string, values?: unknown[]) {
      sql.push(text);
      if (hang) return new Promise(() => undefined);
      if (fail) return Promise.reject(new Error('synthetic private driver detail'));
      if (text.includes('/* acl: runtime */')) {
        assert.deepEqual(values, [schema, 'fixture']);
        return Promise.resolve({ rows: [role] });
      }
      if (text.includes('/* acl: inventory */')) return Promise.resolve({ rows: objects });
      if (text.includes('/* acl: grants */')) return Promise.resolve({ rows: grants });
      if (text.includes('/* acl: copy shape */')) {
        assert.deepEqual(values, [schema, '410']);
        return Promise.resolve({ rows: [copy] });
      }
      if (text.includes('/* acl: m4a shape */')) {
        assert.deepEqual(values, [schema, '410']);
        return Promise.resolve({ rows: [m4a] });
      }
      if (text.includes('/* acl: enrollment shape */')) {
        assert.deepEqual(values, [schema, '410']);
        return Promise.resolve({ rows: [enrollment] });
      }
      if (text.includes('/* acl: enrollment stage shape */')) {
        assert.deepEqual(values, [schema, '410']);
        return Promise.resolve({ rows: [stage] });
      }
      if (text.includes('/* acl: defaults */'))
        return Promise.resolve({ rows: [{ unsafe: false }] });
      if (text.includes('SELECT migration_name')) {
        return Promise.resolve({ rows: names.map((migration_name) => ({ migration_name })) });
      }
      return Promise.resolve({ rows: [{ present: true }] });
    },
    release(destroy = false) {
      releases.push(destroy);
    },
  } as unknown as pg.PoolClient;
  return {
    client,
    sql,
    releases,
    role,
    copy,
    m4a,
    enrollment,
    stage,
    objects,
    grants,
    names,
    hang: () => {
      hang = true;
    },
    fail: () => {
      fail = true;
    },
  };
}

it('probes in a bounded read-only transaction and reads only qualified migration history', async (t) => {
  t.mock.method(Database.prototype, 'assertReady', () => Promise.resolve());
  const f = fixture();
  f.names.push(...(await shippedMigrations()));
  t.mock.method(pg.Pool.prototype, 'connect', () => Promise.resolve(f.client));
  const database = new Database({ url, schema });
  try {
    await database.assertRuntimeReady();
    assert.match(f.sql[0] ?? '', /BEGIN .*READ ONLY/u);
    assert.ok(f.sql.some((text) => text.includes('SET LOCAL statement_timeout')));
    const history = f.sql.find((text) => text.includes('SELECT migration_name'));
    assert.equal(
      history,
      'SELECT migration_name FROM "probe ""fixture"""."_prisma_migrations"\nWHERE finished_at IS NOT NULL AND rolled_back_at IS NULL',
    );
    assert.ok(!f.sql.some((text) => /\b(GRANT|REVOKE|UPDATE|INSERT)\b/u.test(text)));
    assert.deepEqual(f.releases, [false]);
  } finally {
    await database.close();
  }
});

it('refuses unsafe login and excess ACLs and preserves migration reason codes', async (t) => {
  t.mock.method(Database.prototype, 'assertReady', () => Promise.resolve());
  const f = fixture();
  t.mock.method(pg.Pool.prototype, 'connect', () => Promise.resolve(f.client));
  const database = new Database({ url, schema });
  try {
    f.role.safe = false;
    await assert.rejects(database.assertRuntimeReady(), { code: 'UNSAFE_DATABASE_ROLE' });
    assert.ok(!f.sql.some((text) => text.includes('SELECT migration_name')));
    f.role.safe = true;
    const historyIndex = f.objects.findIndex(({ name }) => name === '_prisma_migrations');
    assert.notEqual(historyIndex, -1);
    const [history] = f.objects.splice(historyIndex, 1);
    await assert.rejects(database.assertRuntimeReady(), { code: 'MIGRATIONS_PENDING' });
    assert.ok(!f.sql.some((text) => text.includes('SELECT migration_name')));
    assert.ok(history);
    f.objects.push(history);
    await assert.rejects(database.assertRuntimeReady(), { code: 'MIGRATIONS_PENDING' });
    f.names.push(...(await shippedMigrations()), '20990101000000_fixture');
    await assert.rejects(database.assertRuntimeReady(), { code: 'SCHEMA_AHEAD' });
    f.names.pop();
    const audit = f.grants.find((row) => row.name === 'audit_events');
    assert.ok(audit);
    f.grants.push({ ...audit, privilege: 'UPDATE' });
    await assert.rejects(database.assertRuntimeReady(), { code: 'DATABASE_ACL_INVALID' });
  } finally {
    await database.close();
  }
});

it('attests the copy-intent catalog and refuses a missing or changed one even when history and grants are right', async (t) => {
  t.mock.method(Database.prototype, 'assertReady', () => Promise.resolve());
  const f = fixture();
  f.names.push(...(await shippedMigrations()));
  t.mock.method(pg.Pool.prototype, 'connect', () => Promise.resolve(f.client));
  const database = new Database({ url, schema });
  try {
    await database.assertRuntimeReady();
    assert.ok(f.sql.some((text) => text.includes('/* acl: copy shape */')));
    for (const bad of [
      { copy_shape: false },
      { copy_tables: 2 },
      { copy_tables: 0 },
      { copy_tables: 4 },
    ]) {
      Object.assign(f.copy, { copy_tables: 3, copy_shape: true }, bad);
      await assert.rejects(database.assertRuntimeReady(), { code: 'DATABASE_ACL_INVALID' });
    }
    // The attestation runs after the history check: a pending migration still says so first.
    Object.assign(f.copy, { copy_tables: 0, copy_shape: false });
    f.names.length = 0;
    await assert.rejects(database.assertRuntimeReady(), { code: 'MIGRATIONS_PENDING' });
  } finally {
    await database.close();
  }
});

it('attests the M4a record catalog and refuses a missing or changed one even when history and grants are right', async (t) => {
  t.mock.method(Database.prototype, 'assertReady', () => Promise.resolve());
  const f = fixture();
  f.names.push(...(await shippedMigrations()));
  t.mock.method(pg.Pool.prototype, 'connect', () => Promise.resolve(f.client));
  const database = new Database({ url, schema });
  try {
    await database.assertRuntimeReady();
    assert.ok(f.sql.some((text) => text.includes('/* acl: m4a shape */')));
    for (const bad of [
      { m4a_shape: false },
      { m4a_tables: M4A_TABLES.length - 1 },
      { m4a_tables: 0 },
      { m4a_tables: M4A_TABLES.length + 1 },
    ]) {
      Object.assign(f.m4a, { m4a_tables: M4A_TABLES.length, m4a_shape: true }, bad);
      await assert.rejects(database.assertRuntimeReady(), { code: 'DATABASE_ACL_INVALID' });
    }
    // An append-only trigger that the inventory does not find is refused before the attestation.
    Object.assign(f.m4a, { m4a_tables: M4A_TABLES.length, m4a_shape: true });
    const wall = f.objects.findIndex(({ name }) => name === 'm4a_outcomes_append_only');
    f.objects.splice(wall, 1);
    await assert.rejects(database.assertRuntimeReady(), { code: 'DATABASE_ACL_INVALID' });
  } finally {
    await database.close();
  }
});

it('attests the enrollment record catalog and refuses a missing or changed one even when history and grants are right', async (t) => {
  t.mock.method(Database.prototype, 'assertReady', () => Promise.resolve());
  const f = fixture();
  f.names.push(...(await shippedMigrations()));
  t.mock.method(pg.Pool.prototype, 'connect', () => Promise.resolve(f.client));
  const database = new Database({ url, schema });
  try {
    await database.assertRuntimeReady();
    assert.ok(f.sql.some((text) => text.includes('/* acl: enrollment shape */')));
    for (const bad of [
      { enrollment_shape: false },
      { enrollment_tables: ENROLLMENT_TABLES.length - 1 },
      { enrollment_tables: 0 },
      { enrollment_tables: ENROLLMENT_TABLES.length + 1 },
    ]) {
      Object.assign(
        f.enrollment,
        { enrollment_tables: ENROLLMENT_TABLES.length, enrollment_shape: true },
        bad,
      );
      await assert.rejects(database.assertRuntimeReady(), { code: 'DATABASE_ACL_INVALID' });
    }
  } finally {
    await database.close();
  }
});

it('attests the catalog of the right to one send and refuses a missing or changed one even when history and grants are right', async (t) => {
  t.mock.method(Database.prototype, 'assertReady', () => Promise.resolve());
  const f = fixture();
  f.names.push(...(await shippedMigrations()));
  t.mock.method(pg.Pool.prototype, 'connect', () => Promise.resolve(f.client));
  const database = new Database({ url, schema });
  try {
    await database.assertRuntimeReady();
    assert.ok(f.sql.some((text) => text.includes('/* acl: enrollment stage shape */')));
    for (const bad of [
      { enrollment_stage_shape: false },
      { enrollment_stage_tables: ENROLLMENT_STAGE_TABLES.length - 1 },
      { enrollment_stage_tables: 0 },
      { enrollment_stage_tables: ENROLLMENT_STAGE_TABLES.length + 1 },
    ]) {
      Object.assign(
        f.stage,
        { enrollment_stage_tables: ENROLLMENT_STAGE_TABLES.length, enrollment_stage_shape: true },
        bad,
      );
      await assert.rejects(database.assertRuntimeReady(), { code: 'DATABASE_ACL_INVALID' });
    }
  } finally {
    await database.close();
  }
});

it('destroys a timed-out checked-out client and does not retain driver diagnostics', async (t) => {
  t.mock.method(Database.prototype, 'assertReady', () => Promise.resolve());
  const f = fixture();
  t.mock.method(pg.Pool.prototype, 'connect', () => Promise.resolve(f.client));
  const database = new Database({ url, schema });
  try {
    f.fail();
    await assert.rejects(database.assertRuntimeReady(), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(String(error), /private driver detail/u);
      return true;
    });
    f.hang();
    await assert.rejects(database.assertRuntimeReady(), { code: 'DATABASE_TIMEOUT' });
    assert.deepEqual(f.releases, [true, true]);
  } finally {
    await database.close();
  }
});

it('rechecks effective CONNECT on a previously accepted pool client', async (t) => {
  const f = fixture();
  f.names.push(...(await shippedMigrations()));
  t.mock.method(pg.Pool.prototype, 'connect', () => Promise.resolve(f.client));
  const database = new Database({ url, schema });
  try {
    await database.assertRuntimeReady();
    f.role.can_connect = false;
    await assert.rejects(database.assertRuntimeReady(), { code: 'DATABASE_CONNECT_DENIED' });
    assert.deepEqual(f.releases, [false, true]);
    const probes = f.sql.filter((sql) => sql.includes('/* acl: runtime */'));
    assert.equal(probes.length, 2);
    assert.ok(
      probes.every((sql) =>
        sql.includes("pg_catalog.has_database_privilege(r.oid, db.oid, 'CONNECT')"),
      ),
    );
  } finally {
    await database.close();
  }
});

it('refuses a server in recovery or a read-only session default without probing writes', async (t) => {
  const f = fixture();
  f.names.push(...(await shippedMigrations()));
  t.mock.method(pg.Pool.prototype, 'connect', () => Promise.resolve(f.client));
  const database = new Database({ url, schema });
  try {
    for (const field of ['in_recovery', 'default_read_only'] as const) {
      f.role[field] = true;
      await assert.rejects(database.assertRuntimeReady(), { code: 'DATABASE_READ_ONLY' });
      f.role[field] = false;
    }
    assert.ok(!f.sql.some((sql) => sql.includes('SELECT migration_name')));
    assert.ok(
      f.sql.some((sql) => sql.includes("current_setting('default_transaction_read_only')")),
    );
    assert.ok(f.sql.some((sql) => sql.includes('pg_is_in_recovery()')));
    assert.ok(
      !f.sql.some((sql) => /\b(DELETE|UPDATE|INSERT|CREATE)\s+(FROM|INTO|TABLE)\b/u.test(sql)),
    );
  } finally {
    await database.close();
  }
});
