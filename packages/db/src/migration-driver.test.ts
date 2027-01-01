import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { it } from 'node:test';

import pg from 'pg';

import { type MigrationConfig } from './migrate-runtime.js';
import { assertMigrationHistory, migrationPorts } from './migration-driver.js';
import { shippedMigrations } from './migrations.js';
import { type RuntimeAclClient } from './runtime-acl.js';

function url(role: string): string {
  const parsed = new URL('postgresql://example.invalid:5432/service?sslmode=disable');
  parsed.username = role;
  return parsed.href;
}

const config: MigrationConfig = {
  ownerUrl: url('migrator'),
  runtimeUrl: url('application'),
  ownerRole: 'migrator',
  runtimeRole: 'application',
  database: 'service',
  schema: 'app_data',
};

it('sets the service search paths before queries and stops on a mismatched database or catalog', async (t) => {
  const queries: { connection: string | undefined; text: string; values: unknown[] }[] = [];
  let mismatch: 'migrator' | 'application' | undefined;
  let malformedCatalog = false;
  t.mock.method(pg.Client.prototype, 'connect', () => Promise.resolve());
  t.mock.method(pg.Client.prototype, 'end', () => Promise.resolve());
  t.mock.method(
    pg.Client.prototype,
    'query',
    function (this: pg.Client, text: string, values: unknown[] = []) {
      queries.push({ connection: this.user, text, values });
      if (text.includes('current_user::text = $1')) {
        assert.match(text, /current_database\(\)::text = \$3/u);
        assert.deepEqual(values, [this.user, this.user === 'application', config.database]);
        return Promise.resolve({ rows: [{ valid: this.user !== mismatch }] });
      }
      if (text.includes('pg_try_advisory_lock')) {
        return Promise.resolve({ rows: [{ locked: true, pid: 10 }] });
      }
      if (text.includes('/* acl: admission */')) {
        return Promise.resolve({ rows: [{ owner: true, runtime_safe: true }] });
      }
      if (text.includes('/* acl: defaults */'))
        return Promise.resolve({ rows: [{ unsafe: false }] });
      if (text.includes('/* acl: coordinator */')) {
        return Promise.resolve({ rows: [{ extra: malformedCatalog, enums: [] }] });
      }
      return Promise.resolve({ rows: [] });
    },
  );
  for (const role of ['migrator', 'application'] as const) {
    queries.length = 0;
    mismatch = role;
    const owner = await migrationPorts(new AbortController().signal).openOwner(config);
    try {
      assert.equal(await owner.acquire(), true);
      await assert.rejects(owner.preflight(config));
      for (const connection of role === 'migrator' ? ['migrator'] : ['migrator', 'application']) {
        assert.equal(
          queries.find((query) => query.connection === connection)?.text,
          'SET search_path TO pg_catalog, pg_temp',
        );
      }
      assert.equal(
        queries.some(({ text }) => text.includes('AS held')),
        false,
      );
      assert.equal(
        queries.some(({ text }) => text.includes('migration_name AS')),
        false,
      );
    } finally {
      await owner.close();
    }
  }
  queries.length = 0;
  mismatch = undefined;
  malformedCatalog = true;
  const owner = await migrationPorts(new AbortController().signal).openOwner(config);
  try {
    assert.equal(await owner.acquire(), true);
    await assert.rejects(owner.preflight(config), { reason: 'unexpected_catalog' });
    await owner.begin();
    try {
      await assert.rejects(owner.reconcile(config), { reason: 'unexpected_catalog' });
    } finally {
      await owner.rollback();
    }
    assert.equal(queries.filter(({ text }) => text.includes('/* acl: coordinator */')).length, 2);
    assert.equal(
      queries.some(({ text }) => text.includes('migration_name AS')),
      false,
    );
    assert.equal(
      queries.some(({ text }) => /\b(?:GRANT|REVOKE)\b/u.test(text)),
      false,
    );
  } finally {
    await owner.close();
  }
});

it('admits only the history matching the known structural layout', async () => {
  const current = await Promise.all(
    (await shippedMigrations()).map(async (name) => ({
      name,
      applied: true,
      checksum: createHash('sha256')
        .update(
          await readFile(new URL(`../prisma/migrations/${name}/migration.sql`, import.meta.url)),
        )
        .digest('hex'),
    })),
  );
  // Newest first: each predecessor layout is the shipped history without its newest migrations.
  const layouts = [
    ['managed', current],
    ['pre_enrollment_stage_guard', current.slice(0, -1)],
    ['pre_enrollment_preflight', current.slice(0, -2)],
    ['pre_m4a_read_indexes', current.slice(0, -3)],
    ['pre_m4a_send_results', current.slice(0, -4)],
    ['pre_m4a_records', current.slice(0, -5)],
    ['pre_artifact_copy_attempts', current.slice(0, -6)],
    ['pre_snapshot_equality', current.slice(0, -7)],
    ['pre_launch_attempts', current.slice(0, -8)],
  ] as const;
  assert.equal(current.at(-1)?.name, '20261231120000_enrollment_stage_guard');
  assert.equal(current.at(-2)?.name, '20261231000000_enrollment_preflight');
  const fake = (rows: readonly (typeof current)[number][]): RuntimeAclClient =>
    ({
      query(text: string) {
        assert.match(text, /FROM "app_data"\."_prisma_migrations"/u);
        return Promise.resolve({ rows });
      },
    }) as unknown as RuntimeAclClient;
  for (const [layout, rows] of layouts) {
    await assertMigrationHistory(fake(rows), config.schema, layout);
    for (const [other] of layouts) {
      if (other !== layout) {
        await assert.rejects(assertMigrationHistory(fake(rows), config.schema, other));
      }
    }
  }
  await assert.rejects(
    assertMigrationHistory(
      fake([...current, { name: 'unexpected_migration', applied: true, checksum: '0'.repeat(64) }]),
      config.schema,
      'managed',
    ),
  );
  await assert.rejects(
    assertMigrationHistory(
      fake(current.map((row, i) => ({ ...row, applied: i > 0 }))),
      config.schema,
      'managed',
    ),
  );
  for (const [layout, rows] of layouts) {
    await assert.rejects(
      assertMigrationHistory(
        fake(rows.map((row, i) => (i === 0 ? { ...row, checksum: '0'.repeat(64) } : row))),
        config.schema,
        layout,
      ),
    );
  }
});
