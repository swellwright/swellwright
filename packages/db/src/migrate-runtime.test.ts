import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  coordinateMigration,
  assertMigrationJob,
  MigrationError,
  migrationConfig,
  type MigrationConfig,
  type MigrationOwner,
  type MigrationPorts,
} from './migrate-runtime.js';

const login = (
  role: string,
  url = 'postgresql://example.invalid:5432/service?sslmode=disable',
): string => {
  const result = new URL(url);
  result.username = role;
  return result.href;
};

const env = {
  SW_DB_MIGRATION_MODE: 'external',
  SW_DB_RUNTIME_STOPPED: '1',
  SW_DATABASE_OWNER_URL: login('migrator'),
  SW_DATABASE_URL: login('application'),
};
const fixture: MigrationConfig = {
  ownerUrl: env.SW_DATABASE_OWNER_URL,
  runtimeUrl: env.SW_DATABASE_URL,
  ownerRole: 'migrator',
  runtimeRole: 'application',
  database: 'service',
  schema: 'public',
};

it('accepts an explicit maintenance request with separate matching login scopes', () => {
  assert.deepEqual(migrationConfig(env), fixture);
  const schema = new URL(env.SW_DATABASE_URL);
  schema.searchParams.set('schema', 'app_data');
  const owner = new URL(schema);
  owner.username = fixture.ownerRole;
  assert.equal(
    migrationConfig({ ...env, SW_DATABASE_URL: schema.href, SW_DATABASE_OWNER_URL: owner.href })
      .schema,
    'app_data',
  );
});

it('does not launch with TLS options whose native translation has not been verified', () => {
  const owner = new URL(fixture.ownerUrl);
  const runtime = new URL(fixture.runtimeUrl);
  owner.searchParams.set('sslmode', 'verify-full');
  runtime.searchParams.set('sslmode', 'verify-full');
  assert.throws(
    () =>
      migrationConfig({
        ...env,
        SW_DATABASE_OWNER_URL: owner.href,
        SW_DATABASE_URL: runtime.href,
      }),
    { code: 'CONFIGURATION' },
  );
});

it('refuses implicit mode, unconfirmed maintenance, unsupported provisioning and mismatched scopes', () => {
  for (const overrides of [
    { SW_DB_MIGRATION_MODE: undefined },
    { SW_DB_MIGRATION_MODE: 'bundled' },
    { SW_DB_RUNTIME_STOPPED: undefined },
    { SW_DATABASE_OWNER_URL: undefined },
    { SW_DATABASE_URL: fixture.ownerUrl },
    {
      SW_DATABASE_URL: login(
        'application',
        'postgresql://other.example.invalid/service?sslmode=disable',
      ),
    },
    {
      SW_DATABASE_URL: login('application', 'postgresql://example.invalid/another?sslmode=disable'),
    },
    { SW_DATABASE_URL: `${fixture.runtimeUrl}&schema=other` },
    { SW_DATABASE_URL: `${fixture.runtimeUrl}&schema=public&schema=other` },
    { SW_DATABASE_URL: `${fixture.runtimeUrl}&options=unexpected` },
    { SW_DATABASE_URL: `${fixture.runtimeUrl}&sslaccept=accept_invalid_certs` },
    { SW_DATABASE_URL: `${fixture.runtimeUrl}&sslmode=disable` },
    {
      SW_DATABASE_URL: login(
        'application',
        'postgresql://one.invalid,two.invalid/service?sslmode=disable',
      ),
    },
    { PGOPTIONS: 'unexpected' },
    { PRISMA_SCHEMA_ENGINE_BINARY: 'synthetic-override' },
    { PRISMA_MIGRATION_ENGINE_BINARY: 'synthetic-override' },
    { NODE_TLS_REJECT_UNAUTHORIZED: '0' },
    { SW_DATABASE_URL: 'invalid synthetic input' },
  ]) {
    assert.throws(() => migrationConfig({ ...env, ...overrides }), {
      code: 'CONFIGURATION',
      message: 'CONFIGURATION',
    });
  }
});

it('requires the explicit bundled identity and scoped runtime password without changing external', () => {
  const owner = new URL('postgresql://example.invalid:5432/swellwright?sslmode=disable');
  owner.username = 'sw';
  owner.password = 'synthetic_owner_password';
  const runtime = new URL(owner);
  runtime.username = 'sw_app';
  runtime.password = 'fixture_only_for_offline_unit_tests_12345';
  const installationId = '0fe5cfa8-281d-45b3-a5b0-e25a95e77601';
  const bundled = {
    ...env,
    SW_DB_MIGRATION_MODE: 'bundled',
    SW_DATABASE_OWNER_URL: owner.href,
    SW_DATABASE_URL: runtime.href,
    SW_DB_BUNDLED_INSTALLATION_ID: installationId,
  };
  assert.equal(migrationConfig(bundled).bundledInstallationId, installationId);
  assert.equal(
    migrationConfig({ ...bundled, SW_DB_MIGRATION_MODE: 'external' }).bundledInstallationId,
    undefined,
  );
  for (const override of [
    { SW_DB_BUNDLED_INSTALLATION_ID: undefined },
    { SW_DB_BUNDLED_INSTALLATION_ID: `${installationId}\n` },
    { SW_DATABASE_URL: login('sw_app', owner.href) },
    { SW_DATABASE_URL: login('application', runtime.href) },
    { SW_DATABASE_URL: `${runtime.href}&schema=other` },
  ]) {
    assert.throws(() => migrationConfig({ ...bundled, ...override }), { code: 'CONFIGURATION' });
  }
});

it('refuses missing, malformed or reused bundled passwords before connecting, even with URL escapes', () => {
  const owner = new URL('postgresql://example.invalid:5432/swellwright?sslmode=disable');
  owner.username = 'sw';
  const runtime = new URL(owner);
  const fixturePassword = 'fixture_runtime_only_for_unit_tests_123';
  runtime.username = 'sw_app';
  runtime.password = fixturePassword;
  const bundled = {
    ...env,
    SW_DB_MIGRATION_MODE: 'bundled',
    SW_DB_BUNDLED_INSTALLATION_ID: '0fe5cfa8-281d-45b3-a5b0-e25a95e77601',
    SW_DATABASE_URL: runtime.href,
  };
  for (const password of [
    '',
    '%',
    '%GG',
    '%C0%AF',
    '%00',
    fixturePassword,
    `%66${fixturePassword.slice(1)}`,
  ]) {
    owner.password = password;
    assert.throws(() => migrationConfig({ ...bundled, SW_DATABASE_OWNER_URL: owner.href }), {
      code: 'CONFIGURATION',
      message: 'CONFIGURATION',
    });
  }
  owner.password = 'fixture_owner%2Bpassword';
  assert.doesNotThrow(() => migrationConfig({ ...bundled, SW_DATABASE_OWNER_URL: owner.href }));
  owner.password = '%GG';
  assert.doesNotThrow(() =>
    migrationConfig({
      ...bundled,
      SW_DB_MIGRATION_MODE: 'external',
      SW_DATABASE_OWNER_URL: owner.href,
    }),
  );
});

it('rejects noncanonical identifiers even when owner and runtime supply matching scopes', () => {
  for (const [path, schema] of [
    ['/service+', 'public'],
    ['/serv%69ce', 'public'],
    ['/Service', 'public'],
    ['/service', 'app%5Fdata'],
    ['/service', 'app%20data'],
  ] as const) {
    const target = `postgresql://example.invalid:5432${path}?sslmode=disable&schema=${schema}`;
    assert.throws(
      () =>
        migrationConfig({
          ...env,
          SW_DATABASE_OWNER_URL: login('migrator', target),
          SW_DATABASE_URL: login('application', target),
        }),
      { code: 'CONFIGURATION' },
    );
  }
  assert.throws(() => migrationConfig({ ...env, SW_DATABASE_URL: login('app%6cication') }), {
    code: 'CONFIGURATION',
  });
});

it('accepts only direct Linux PID 1 invocations with no script arguments', () => {
  assert.doesNotThrow(() => {
    assertMigrationJob('linux', 1, 2);
  });
  for (const [platform, pid, argc] of [
    ['win32', 1, 2],
    ['linux', 2, 2],
    ['linux', 1, 3],
  ] as const) {
    assert.throws(
      () => {
        assertMigrationJob(platform, pid, argc);
      },
      { code: 'JOB_REQUIRED' },
    );
  }
});

it('the ordinary CLI child refuses outside the job before processing URL configuration', () => {
  const marker = 'synthetic-rejected-database-input';
  const result = spawnSync(
    process.execPath,
    [
      '--permission',
      '--allow-fs-read=*',
      fileURLToPath(new URL('./migrate-runtime-cli.js', import.meta.url)),
    ],
    {
      env: { ...env, SW_DATABASE_OWNER_URL: marker },
      timeout: 5_000,
      encoding: 'utf8',
    },
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'Database migration coordinator failed (JOB_REQUIRED).\n');
});

function harness(
  options: {
    fail?: string;
    busy?: boolean;
    rollbackFails?: boolean;
    loseDuringDeploy?: boolean;
    unclearDuringDeploy?: boolean;
  } = {},
) {
  const events: string[] = [];
  let held = false;
  const connection = new AbortController();
  const step = (name: string): Promise<void> => {
    events.push(name);
    if (name !== 'open' && name !== 'lock' && name !== 'close') assert.equal(held, true);
    return name === options.fail || (name === 'rollback' && options.rollbackFails)
      ? Promise.reject(new Error('synthetic untrusted diagnostic'))
      : Promise.resolve();
  };
  const owner: MigrationOwner = {
    lost: connection.signal,
    async acquire() {
      await step('lock');
      held = !options.busy;
      return held;
    },
    assertHeld: () => step('held'),
    preflight: () => step('preflight'),
    begin: () => step('begin'),
    reconcile: () => step('reconcile'),
    commit: () => step('commit'),
    rollback: () => step('rollback'),
    async close() {
      await step('close');
      held = false;
    },
  };
  const ports: MigrationPorts = {
    async openOwner() {
      await step('open');
      return owner;
    },
    async deploy() {
      await step('deploy');
      if (options.loseDuringDeploy) connection.abort();
      if (options.unclearDuringDeploy) throw new MigrationError('JOB_UNCLEAR');
    },
    admit: () => step('admit'),
  };
  return { events, ports };
}

const success = [
  'open',
  'lock',
  'preflight',
  'deploy',
  'held',
  'begin',
  'reconcile',
  'commit',
  'admit',
  'held',
  'close',
];

it('holds one owner lock across deploy, committed reconciliation and runtime admission on every run', async () => {
  const { events, ports } = harness();
  await coordinateMigration(fixture, ports);
  await coordinateMigration(fixture, ports);
  assert.deepEqual(events, [...success, ...success]);
});

it('fails fast when another coordinator holds the lock', async () => {
  const { events, ports } = harness({ busy: true });
  await assert.rejects(coordinateMigration(fixture, ports), { code: 'LOCK_BUSY' });
  assert.deepEqual(events, ['open', 'lock', 'close']);
});

it('does not reconcile after the migration session loses its lock', async () => {
  const { events, ports } = harness({ loseDuringDeploy: true });
  await assert.rejects(coordinateMigration(fixture, ports), { code: 'LOCK_LOST' });
  assert.deepEqual(events, ['open', 'lock', 'preflight', 'deploy', 'close']);
});

it('retains an uncertain process-group outcome even when the owner signal is aborted', async () => {
  const { events, ports } = harness({ loseDuringDeploy: true, unclearDuringDeploy: true });
  await assert.rejects(coordinateMigration(fixture, ports), { code: 'JOB_UNCLEAR' });
  assert.deepEqual(events, ['open', 'lock', 'preflight', 'deploy', 'close']);
});

for (const [fail, code, expected] of [
  ['open', 'OWNER_CONNECTION', ['open']],
  ['preflight', 'PREFLIGHT', ['open', 'lock', 'preflight', 'close']],
  ['deploy', 'MIGRATION', ['open', 'lock', 'preflight', 'deploy', 'close']],
  ['held', 'LOCK_LOST', [...success.slice(0, 5), 'close']],
  ['begin', 'RECONCILE', [...success.slice(0, 6), 'rollback', 'close']],
  ['reconcile', 'RECONCILE', [...success.slice(0, 7), 'rollback', 'close']],
  ['commit', 'RECONCILE', [...success.slice(0, 8), 'rollback', 'close']],
  ['admit', 'RUNTIME_ADMISSION', [...success.slice(0, 9), 'close']],
  ['close', 'CLEANUP', success],
] as const) {
  it(`reports only the failed stage and stops safely after ${fail} fails`, async () => {
    const { events, ports } = harness({ fail, rollbackFails: true });
    await assert.rejects(coordinateMigration(fixture, ports), { code, message: code });
    assert.deepEqual(events, expected);
  });
}
