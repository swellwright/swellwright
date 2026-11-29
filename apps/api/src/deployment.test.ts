// What the files of the deployment (the image, the Compose file) must keep in step with the code. A container that cannot start
// is found by a person running it; these tests find it earlier, from the files themselves.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import { STOP_DRAIN_MS } from '@swellwright/engine';
import { parse } from 'yaml';

import { loadConfig } from './config.js';
import { findShell } from './servers/ssh-test-support.js';

/** `apps/api/src` and `apps/api/dist` are at the same depth: the root of the repository is three levels up. */
const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = (path: string): string => readFileSync(join(root, path), 'utf8');

interface Manifest {
  readonly name?: string;
  readonly dependencies?: Record<string, string>;
}

/** Every workspace package by name, with the directory it is in. */
function workspace(): Map<string, { readonly dir: string; readonly manifest: Manifest }> {
  const found = new Map<string, { readonly dir: string; readonly manifest: Manifest }>();
  for (const parent of ['apps', 'packages']) {
    for (const entry of readdirSync(join(root, parent), { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      try {
        const manifest = JSON.parse(read(`${parent}/${entry.name}/package.json`)) as Manifest;
        if (manifest.name !== undefined) {
          found.set(manifest.name, { dir: `${parent}/${entry.name}`, manifest });
        }
      } catch {
        // A directory without a manifest is not a package.
      }
    }
  }
  return found;
}

/** The workspace packages that the API needs at run time: its `dependencies`, and theirs, as far as they go. */
function runtimePackages(): string[] {
  const packages = workspace();
  const needed = new Set<string>();
  const queue = ['@swellwright/api'];
  while (queue.length > 0) {
    const name = queue.pop() ?? '';
    for (const [dependency, range] of Object.entries(
      packages.get(name)?.manifest.dependencies ?? {},
    )) {
      if (range.startsWith('workspace:') && !needed.has(dependency)) {
        needed.add(dependency);
        queue.push(dependency);
      }
    }
  }
  return [...needed]
    .map((name) => packages.get(name)?.dir ?? '')
    .filter((dir) => dir.startsWith('packages/'))
    .sort();
}

describe('the container image', () => {
  const dockerfile = read('Dockerfile');
  const copied = new Set(
    [
      ...dockerfile.matchAll(
        /^COPY --from=build \/app\/(packages\/[^/\s]+)\/dist \.\/\1\/dist$/gmu,
      ),
    ].map((match) => match[1] ?? ''),
  );

  it('carries the built code of every workspace package the server depends on, or the server does not start', () => {
    const needed = runtimePackages();
    // The check has something to hold: the packages that the server certainly needs are among them.
    for (const dir of ['packages/contracts', 'packages/db', 'packages/engine', 'packages/ssh']) {
      assert.ok(needed.includes(dir), `${dir} is a dependency of the API`);
    }
    const missing = needed.filter((dir) => !copied.has(dir));
    assert.deepEqual(missing, [], `the image does not copy the dist of: ${missing.join(', ')}`);
  });

  it('carries nothing that the server does not depend on', () => {
    const needed = new Set(runtimePackages());
    const extra = [...copied].filter((dir) => !needed.has(dir));
    assert.deepEqual(
      extra,
      [],
      `the image copies packages that the server does not use: ${extra.join(', ')}`,
    );
  });
});

/** A Compose duration (`30s`, `1m30s`) in milliseconds. */
function durationMs(text: string): number {
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/u.exec(text);
  assert.ok(match && text !== '', `"${text}" is a duration in the form 1m30s`);
  return (Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0)) * 1000;
}

interface ComposeService {
  readonly build?: { readonly args?: readonly string[] };
  readonly environment?: Record<string, string | null>;
  readonly env_file?: unknown;
  readonly entrypoint?: readonly string[];
  readonly command?: readonly string[];
  readonly profiles?: readonly string[];
  readonly init?: boolean;
  readonly restart?: string;
  readonly pid?: string;
  readonly healthcheck?: { readonly disable?: boolean; readonly test?: readonly string[] };
  readonly depends_on?: Record<string, { readonly condition: string }>;
  readonly networks?: readonly string[];
  readonly ports?: readonly string[];
  readonly volumes?: readonly string[];
  readonly secrets?: unknown;
  readonly configs?: unknown;
  readonly stop_grace_period?: string;
}

describe('the Compose file', () => {
  const compose = parse(read('deploy/compose/docker-compose.yml'), { merge: true }) as {
    name: string;
    services: Record<string, ComposeService>;
    networks: Record<string, { readonly internal?: boolean }>;
    volumes: Record<string, unknown>;
  };
  const api = compose.services['swellwright'];
  const migrate = compose.services['migrate'];
  const postgres = compose.services['postgres'];
  const valkey = compose.services['valkey'];
  assert.ok(api && migrate && postgres && valkey);

  it('keeps the PID 1 coordinator out of ordinary starts, without a reusable maintenance flag', () => {
    assert.deepEqual(migrate.profiles, ['migration']);
    for (const service of [api, postgres, valkey]) assert.equal(service.profiles, undefined);
    assert.deepEqual(migrate.entrypoint, ['node', 'packages/db/dist/migrate-runtime-cli.js']);
    assert.deepEqual(migrate.command, [], 'discard the API CMD inherited from the image');
    assert.equal(migrate.init, false);
    assert.equal(api.init, true);
    assert.equal(migrate.pid, undefined, 'use the default private PID namespace');
    assert.equal(migrate.restart, 'no');
    assert.equal(migrate.healthcheck?.disable, true, 'do not inherit the API probe');
    assert.deepEqual(migrate.depends_on, { postgres: { condition: 'service_healthy' } });
    assert.deepEqual(api.depends_on, {
      postgres: { condition: 'service_healthy' },
      valkey: { condition: 'service_healthy' },
    });
  });

  it('gives the API only the restricted database login and explicitly supported settings', () => {
    assert.equal(api.env_file, undefined);
    assert.equal(migrate.env_file, undefined);
    const configuration = api.environment ?? {};
    const runtimeUrl =
      'postgresql://sw_app:${SW_DATABASE_RUNTIME_PASSWORD:?Set SW_DATABASE_RUNTIME_PASSWORD in .env}@postgres:5432/swellwright?sslmode=disable';
    assert.equal(configuration['SW_DATABASE_URL'], runtimeUrl);
    assert.equal(configuration['SW_VALKEY_URL'], 'redis://valkey:6379');
    assert.deepEqual(migrate.environment, {
      SW_DATABASE_URL: runtimeUrl,
      SW_DATABASE_OWNER_URL:
        'postgresql://sw:${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD in .env}@postgres:5432/swellwright?sslmode=disable',
      SW_DB_BUNDLED_INSTALLATION_ID:
        '${SW_DB_BUNDLED_INSTALLATION_ID:?Set SW_DB_BUNDLED_INSTALLATION_ID in .env}',
      SW_DB_MIGRATION_MODE: 'bundled',
    });
    const imageMetadata = [
      'SW_VERSION',
      'SW_COMMIT',
      'SW_BUILD_TIME',
      'SW_BUILD_NUMBER',
      'SW_GIT_BRANCH',
      'SW_GIT_COMMIT',
    ];
    const schema = /const EnvSchema = z\.object\(\{([\s\S]+?)\n\}\);/u.exec(
      read('apps/api/src/config.ts'),
    )?.[1];
    assert.ok(schema);
    const keys = [...schema.matchAll(/^ {2}(SW_[A-Z0-9_]+|NODE_ENV):/gmu)].map(
      (match) => match[1] ?? '',
    );
    assert.ok(keys.includes('SW_SETUP_TOKEN'));
    assert.deepEqual(
      Object.keys(configuration).sort(),
      keys.filter((key) => !imageMetadata.includes(key)).sort(),
    );
    assert.deepEqual(api.build?.args, imageMetadata);
    for (const [key, value] of Object.entries(configuration)) {
      if (
        ![
          'SW_DATABASE_URL',
          'SW_VALKEY_URL',
          'SW_AUTH_KEY',
          'SW_TRUSTED_PROXIES',
          'NODE_ENV',
          'SW_HTTP_HOST',
          'SW_HTTP_PORT',
          'SW_WEB_DIR',
        ].includes(key)
      ) {
        assert.equal(
          value,
          null,
          `${key} must pass through without turning unset into an empty string`,
        );
      }
    }
    for (const name of ['SW_AUTH_KEY', 'SW_TRUSTED_PROXIES']) {
      assert.ok(configuration[name]?.startsWith(`\${${name}:?`), `${name} remains required`);
    }
    assert.equal(api.entrypoint, undefined);
    assert.equal(api.command, undefined);
    assert.equal(api.volumes, undefined);
    assert.equal(api.secrets, undefined);
    assert.equal(api.configs, undefined);
    assert.match(read('.dockerignore'), /^\*\*\/\.env$/mu);
  });

  it('pins production mode and the internal listener instead of interpolating host overrides', () => {
    const env = api.environment;
    assert.ok(env);
    assert.equal(env['NODE_ENV'], 'production');
    assert.equal(env['SW_HTTP_HOST'], '0.0.0.0');
    assert.equal(env['SW_HTTP_PORT'], '3000');
    assert.equal(env['SW_WEB_DIR'], '/app/web');
    assert.deepEqual(api.ports, ['${SW_LISTEN:-127.0.0.1:3100}:3000']);
  });

  it('keeps the existing volumes and enforces SCRAM on the dedicated PostgreSQL service', () => {
    assert.equal(compose.name, 'swellwright');
    assert.deepEqual(Object.keys(compose.services).sort(), [
      'migrate',
      'postgres',
      'swellwright',
      'valkey',
    ]);
    assert.deepEqual(compose.networks, { backend: { internal: true }, frontend: {} });
    assert.deepEqual(compose.volumes, { pgdata: {}, valkeydata: {} });
    assert.deepEqual(api.networks, ['backend', 'frontend']);
    assert.equal(api.ports?.length, 1);
    for (const backend of [migrate, postgres, valkey]) {
      assert.deepEqual(backend.networks, ['backend']);
      assert.equal(backend.ports, undefined);
    }
    assert.deepEqual(postgres.environment, {
      POSTGRES_USER: 'sw',
      POSTGRES_PASSWORD: '${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD in .env}',
      POSTGRES_DB: 'swellwright',
      POSTGRES_INITDB_ARGS: '--auth=scram-sha-256',
      POSTGRES_HOST_AUTH_METHOD: 'scram-sha-256',
    });
    assert.deepEqual(postgres.command, [
      'postgres',
      '-c',
      'hba_file=/etc/postgresql/swellwright-pg_hba.conf',
      '-c',
      'password_encryption=scram-sha-256',
    ]);
    assert.deepEqual(postgres.volumes, [
      'pgdata:/var/lib/postgresql/data',
      './pg_hba.conf:/etc/postgresql/swellwright-pg_hba.conf:ro',
    ]);
    assert.deepEqual(valkey.volumes, ['valkeydata:/data']);
    assert.deepEqual(postgres.healthcheck?.test, [
      'CMD',
      'pg_isready',
      '-h',
      '127.0.0.1',
      '-U',
      'sw',
      '-d',
      'swellwright',
    ]);
    const rules = read('deploy/compose/pg_hba.conf')
      .split(/\r?\n/u)
      .map((line) => line.trim().replace(/\s+/gu, ' '))
      .filter((line) => line && !line.startsWith('#'));
    assert.deepEqual(rules, [
      'local all all scram-sha-256',
      'host all all 0.0.0.0/0 scram-sha-256',
      'host all all ::/0 scram-sha-256',
    ]);
  });

  it('gives the server time to stop its run engine before the container is killed', () => {
    const grace = api.stop_grace_period;
    assert.ok(
      grace,
      'the server has a stop_grace_period (Docker gives 10 seconds when there is none)',
    );
    // The loop waits for the step in hand for the timeout, then for the writes on their way for a few seconds more; the rest
    // of the server closes after it (the database, the vault, the connections), and needs some seconds too.
    const { stopTimeoutMs } = loadConfig({}, 'v').engine;
    const needed = stopTimeoutMs + STOP_DRAIN_MS + 10_000;
    assert.ok(
      durationMs(grace) >= needed,
      `stop_grace_period ${grace} is shorter than ${String(needed / 1000)} s: the default stop timeout, the drain and ten seconds for the rest`,
    );
  });
});

const shell = findShell();

/** The real operator scripts call a command stand-in; no Compose binary, daemon or credentials. */
function operatorFixture(stub: string) {
  assert.ok(shell);
  const work = mkdtempSync(join(tmpdir(), 'sw-compose-test-'));
  const records = join(work, 'records');
  mkdirSync(records);
  writeFileSync(join(work, 'docker'), `#!/bin/sh\nset -eu\n${stub}\n`, { mode: 0o755 });
  const run = (script: string, ...args: string[]) => {
    writeFileSync(join(work, script), read(`deploy/compose/${script}`));
    return spawnSync(shell.shell, [`./${script}`, ...args], {
      cwd: work,
      env: {
        PATH: [work, ...shell.extraPath, '/usr/bin', '/bin'].join(delimiter),
        ...(process.env['SystemRoot'] === undefined
          ? {}
          : { SystemRoot: process.env['SystemRoot'] }),
      },
      encoding: 'utf8',
      timeout: 10_000,
    });
  };
  const cleanup = () => {
    rmSync(work, { recursive: true, force: true });
  };
  return { records, run, cleanup };
}

describe('Compose operator scripts', { skip: shell === undefined }, () => {
  for (const scenario of [
    { name: 'refused', code: 1, message: 'Database migration coordinator failed (PREFLIGHT).' },
    { name: 'ambiguous', code: 0, message: 'Unrelated output.' },
    { name: 'nonzero', code: 125, message: 'Database migration and runtime admission complete.' },
    { name: 'confirmed', code: 0, message: 'Database migration and runtime admission complete.' },
  ]) {
    it(`starts the API only after confirmed migration success (${scenario.name})`, () => {
      const f = operatorFixture(`
case "$*" in
  'compose --profile migration run --rm -T --interactive=false --no-deps -e SW_DB_RUNTIME_STOPPED=1 --name sw-migrate.'*' migrate')
    printf '%s\\n' 'controllable output must not reach the record' '${scenario.message}'
    exit ${String(scenario.code)} ;;
  'compose up -d --no-build swellwright')
    grep -qx 'migration=confirmed' records/sw-migrate.*/outcome
    touch api-started ;;
  *) exit 99 ;;
esac`);
      try {
        const unconfirmed = f.run('migrate-and-start.sh', 'records');
        assert.equal(unconfirmed.status, 2);
        assert.deepEqual(readdirSync(f.records), []);
        const result = f.run('migrate-and-start.sh', '--clients-stopped', 'records');
        assert.equal(result.error, undefined);
        assert.equal(result.status, scenario.name === 'confirmed' ? 0 : 1, result.stderr);
        const [attempt] = readdirSync(f.records);
        assert.ok(attempt);
        assert.ok(attempt.startsWith('sw-migrate.'));
        const outcome = readFileSync(join(f.records, attempt, 'outcome'), 'utf8');
        assert.ok(outcome.includes(`job=${attempt}\n`));
        for (const text of [outcome, result.stdout, result.stderr]) {
          assert.equal(text.includes('controllable output'), false);
        }
        assert.ok(outcome.includes(`migration_exit=${String(scenario.code)}\n`));
        assert.equal(outcome.includes('api_start=0'), scenario.name === 'confirmed');
        assert.equal(
          readdirSync(join(f.records, '..')).includes('api-started'),
          scenario.name === 'confirmed',
        );
        if (scenario.name === 'refused') assert.match(outcome, /^failure=PREFLIGHT$/mu);
        if (scenario.name !== 'confirmed') assert.match(outcome, /^migration=unconfirmed$/mu);
      } finally {
        f.cleanup();
      }
    });
  }

  it('keeps earlier backups byte-for-byte and publishes only a completed dump and transfer', () => {
    const f = operatorFixture(`
test "$1 $2 $3 $4" = 'compose exec -T postgres'
if [ -f empty-dump ]; then exit 0; fi
printf '%s\\n' 'synthetic dump'
printf '%s\\n' 'private diagnostic' >&2
test ! -f fail-dump`);
    try {
      const first = f.run('backup-db.sh', 'records');
      assert.equal(first.error, undefined);
      assert.equal(first.status, 0, first.stderr);
      const [prior] = readdirSync(f.records);
      assert.ok(prior);
      assert.ok(prior.startsWith('swellwright-backup.'));
      const file = join(f.records, prior, 'swellwright.sql');
      assert.equal(readFileSync(file, 'utf8'), 'synthetic dump\n');
      const checksum = join(f.records, prior, 'SHA256SUMS');
      const digest = createHash('sha256').update(readFileSync(file)).digest('hex');
      const checksumLine = `${digest} *swellwright.sql`;
      assert.equal(readFileSync(checksum, 'utf8').trim(), checksumLine);
      assert.deepEqual(readdirSync(join(f.records, prior)).sort(), [
        'COMPLETE',
        'SHA256SUMS',
        'swellwright.sql',
      ]);
      for (const failure of ['fail-dump', 'empty-dump']) {
        const flag = join(f.records, '..', failure);
        writeFileSync(flag, '');
        const failed = f.run('backup-db.sh', 'records');
        assert.equal(failed.status, 1, failed.stderr);
        assert.equal(failed.stderr.includes('private diagnostic'), false);
        assert.deepEqual(readdirSync(f.records), [prior]);
        assert.equal(readFileSync(file, 'utf8'), 'synthetic dump\n');
        assert.equal(readFileSync(checksum, 'utf8').trim(), checksumLine);
        rmSync(flag);
      }
      assert.equal(f.run('backup-db.sh', 'records').status, 0);
      assert.equal(readdirSync(f.records).length, 2);
      assert.equal(readFileSync(file, 'utf8'), 'synthetic dump\n');
    } finally {
      f.cleanup();
    }
  });
});
