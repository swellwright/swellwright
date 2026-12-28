// What the files of the deployment (the image, the Compose file) must keep in step with the code. A container that cannot start
// is found by a person running it; these tests find it earlier, from the files themselves.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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
    // The M4a planner (`@swellwright/steps`) and the policy it asks are among them through the API's own dependency.
    for (const dir of [
      'packages/contracts',
      'packages/db',
      'packages/engine',
      'packages/policy',
      'packages/ssh',
      'packages/steps',
    ]) {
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

  it('ships neither the tests nor the M4a records’ writers that only the tests may use', () => {
    const build = dockerfile.slice(
      dockerfile.indexOf('FROM tooling AS build'),
      dockerfile.indexOf('FROM tooling AS server-deps'),
    );
    const removal =
      /pnpm run build \\\r?\n && find apps packages -path '\*\/dist\/\*' (.+?) -delete/u.exec(
        build,
      );
    assert.ok(removal, 'the build stage removes files from the built dist directories');
    const names = [...(removal[1] ?? '').matchAll(/-name '([^']+)'/gu)].map(
      (match) => match[1] ?? '',
    );
    const patterns = names.map(
      (glob) =>
        new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/gu, '\\$&').replaceAll('*', '.*')}$`, 'u'),
    );
    const removed = (file: string): boolean => patterns.some((pattern) => pattern.test(file));
    // The record-only writers exist, and every file the compiler makes of them is removed with the tests.
    assert.ok(existsSync(join(root, 'apps/api/src/m4a/m4a-records.test.support.ts')));
    // So does the composition of the commands for a test (PR 5b): the image has only the disabled port.
    assert.ok(existsSync(join(root, 'apps/api/src/m4a/m4a-commands.test.support.ts')));
    for (const file of [
      'm4a-records.test.support.js',
      'm4a-records.test.support.d.ts',
      'm4a-records.test.support.js.map',
      'm4a-commands.test.support.js',
      'm4a-commands.test.support.d.ts',
      'm4a-commands.test.support.js.map',
      'prisma-m4a-store.test.js',
    ]) {
      assert.equal(removed(file), true, `${file} is not in the image`);
    }
    // What the server runs stays.
    for (const file of [
      'prisma-m4a-store.js',
      'prisma-m4a-orchestration.js',
      'm4a-http-commands.js',
      'm4a-command.controller.js',
    ]) {
      assert.equal(removed(file), false, `${file} is in the image`);
    }
    // The server's code comes from that stage, after the removal.
    assert.match(dockerfile, /^COPY --from=build \/app\/apps\/api\/dist \.\/apps\/api\/dist$/mu);
  });
});

/** The text of the CI step of the image job that checks the notice bytes in the running image. */
function imageStepText(): string {
  const ci = read('.github/workflows/ci.yml');
  const start = ci.indexOf('- name: Verify selected web notice bytes in the running image');
  assert.notEqual(start, -1);
  const next = ci.indexOf('\n      - name:', start + 1);
  return ci.slice(start, next === -1 ? undefined : next);
}

/**
 * The policy of the build-context rules for the root legal documents, over the active lines of a `.dockerignore`
 * (text in, a list of violations out). It is a plain check of the written rules, not a simulation of Docker's matcher:
 * after the broad Markdown exclusion the only active line is the root-relative exception for the notices, and nothing
 * mentions `LICENSE` (no Markdown extension, so it is never excluded) or excludes everything.
 */
function dockerignoreViolations(text: string): string[] {
  const active = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
  const violations: string[] = [];
  const markdown = active.indexOf('**/*.md');
  if (markdown === -1) {
    violations.push('the broad Markdown exclusion is missing');
  } else if (active.slice(markdown + 1).join('\n') !== '!THIRD_PARTY_NOTICES.md') {
    violations.push(
      'after the Markdown exclusion the only active line must be !THIRD_PARTY_NOTICES.md',
    );
  }
  if (active.some((line) => /LICENSE/iu.test(line))) {
    violations.push('LICENSE needs no rule: it is not Markdown');
  }
  if (active.some((line) => ['*', '**', '**/*', '/*'].includes(line))) {
    violations.push('a catch-all exclusion would hide the root documents');
  }
  return violations;
}

describe('the legal documents of the repository root in the image', () => {
  const dockerfile = read('Dockerfile');
  const runtime = dockerfile.slice(dockerfile.indexOf('FROM base AS runtime'));
  const ignoreFile = read('.dockerignore');

  // Layer: the written build-context rules (text policy; the Docker build in CI is the only proof of a real context).
  it('has exactly the one narrow exception after the broad Markdown exclusion', () => {
    assert.deepEqual(dockerignoreViolations(ignoreFile), []);
  });

  // Layer: the same policy on inert inputs. Each variant is the real file with one change.
  it('rejects any other exception, a missing exception, a LICENSE rule or a catch-all', () => {
    for (const extra of [
      '!packages/engine/README.md',
      '!README.md',
      '!/README.md',
      '!docs/**',
      '!**/*.md',
      '!apps/web/THIRD_PARTY_NOTICES.md',
    ]) {
      assert.notDeepEqual(
        dockerignoreViolations(`${ignoreFile.trimEnd()}\n${extra}\n`),
        [],
        `${extra} must be refused`,
      );
    }
    assert.notDeepEqual(
      dockerignoreViolations(ignoreFile.replace('!THIRD_PARTY_NOTICES.md\n', '')),
      [],
    );
    assert.notDeepEqual(
      dockerignoreViolations(ignoreFile.replace('**/*.md\n', '').replace(/^!THIRD.*\n/mu, '')),
      [],
    );
    assert.notDeepEqual(dockerignoreViolations(`${ignoreFile.trimEnd()}\nLICENSE\n`), []);
    assert.notDeepEqual(dockerignoreViolations(`${ignoreFile.trimEnd()}\n!LICENSE\n`), []);
    assert.notDeepEqual(dockerignoreViolations(`${ignoreFile.trimEnd()}\n**\n`), []);
    // The exception placed before the exclusion would be overridden by it.
    assert.notDeepEqual(
      dockerignoreViolations(
        ignoreFile
          .replace(/^!THIRD.*\n/mu, '')
          .replace('**/*.md\n', '!THIRD_PARTY_NOTICES.md\n**/*.md\n'),
      ),
      [],
    );
  });

  // Layer: the Dockerfile recipe, read as text (not a built image).
  it('copies exactly those two files from the context into /app of the runtime stage', () => {
    const copies = [...runtime.matchAll(/^COPY (?!--from)(.+)$/gmu)].map((match) => match[1] ?? '');
    const legal = copies.filter((args) => /\b(?:LICENSE|THIRD_PARTY_NOTICES\.md)\b/u.test(args));
    assert.deepEqual(legal, ['--chmod=0444 LICENSE THIRD_PARTY_NOTICES.md ./']);
    assert.match(runtime, /^WORKDIR \/app$/mu);
    // Before the switch to the unprivileged user, so that the files are owned and readable like the rest of /app.
    assert.ok(
      runtime.indexOf('COPY --chmod=0444 LICENSE THIRD_PARTY_NOTICES.md ./') <
        runtime.indexOf('USER node'),
    );
  });

  // Layer: the CI step, read as text (it runs only in the image job).
  it('is checked by the existing image step with the hashes of the same checkout', () => {
    const step = imageStepText();
    // The selected web notice check is unchanged.
    assert.match(step, /apps\/web\/scripts\/check-image-notices\.mjs\)"/u);
    assert.match(step, /'image-notices: 26\/26'/u);
    // The new check: the hashes come from the checkout being built, not from a pinned expectation.
    assert.match(step, /sha256sum < LICENSE/u);
    assert.match(step, /sha256sum < THIRD_PARTY_NOTICES\.md/u);
    assert.match(
      step,
      /timeout 30s docker compose exec -T swellwright env -i \\\n\s+\/usr\/local\/bin\/node --input-type=module - \/app "\$license_sha" "\$notices_sha" < apps\/web\/scripts\/check-image-root-notices\.mjs\)"/u,
    );
    assert.match(step, /'image-root-notices: 2\/2'/u);
    // No pipeline after the hashing: its exit status would be masked (the shell fixture below proves the behavior).
    assert.doesNotMatch(step, /sha256sum[^\n]*\|/u);
    assert.doesNotMatch(step, /sha256sum[^\n]*\b[0-9a-f]{64}\b/u);
    assert.doesNotMatch(step, /[^\w][0-9a-f]{64}[^\w]/u);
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

// Layer: the real `run:` block of the image step, executed in a real shell. `sha256sum`, `docker` and `timeout` are
// stand-ins in a temporary directory: no container, no network, no Docker.
describe(
  'the image step for the root notices (real shell, stand-in commands)',
  {
    skip: shell === undefined,
  },
  () => {
    const licenseHash = 'a'.repeat(64);
    const noticesHash = 'b'.repeat(64);

    function runStep(failShaAt: number | undefined) {
      assert.ok(shell);
      const work = mkdtempSync(join(tmpdir(), 'sw-image-step-'));
      try {
        mkdirSync(join(work, 'records'));
        mkdirSync(join(work, 'apps/web/scripts'), { recursive: true });
        for (const file of [
          'LICENSE',
          'THIRD_PARTY_NOTICES.md',
          'apps/web/scripts/check-image-notices.mjs',
          'apps/web/scripts/check-image-root-notices.mjs',
        ]) {
          writeFileSync(join(work, file), 'inert\n');
        }
        // The k-th call prints a valid "<hash>  -" line; the call number `failShaAt` then exits 42 anyway.
        const stubs: Record<string, string> = {
          sha256sum: [
            'n=$(cat records/sha-calls 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > records/sha-calls',
            'cat > /dev/null',
            `if [ "$n" = 1 ]; then printf '%s  -\\n' ${licenseHash}; else printf '%s  -\\n' ${noticesHash}; fi`,
            'if [ "$n" = "${STUB_SHA_FAIL_AT:-0}" ]; then exit 42; fi',
          ].join('\n'),
          timeout: 'shift\nexec "$@"',
          docker: [
            'case " $* " in',
            "  *' /app/web/licenses '*) echo 'image-notices: 26/26' ;;",
            "  *) printf '%s\\n' \"$*\" >> records/root-calls; echo 'image-root-notices: 2/2' ;;",
            'esac',
          ].join('\n'),
        };
        for (const [name, body] of Object.entries(stubs)) {
          writeFileSync(join(work, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
        }
        const marker = '        run: |\n';
        const step = imageStepText();
        const script = step
          .slice(step.indexOf(marker) + marker.length)
          .split('\n')
          .map((line) => (line.startsWith('          ') ? line.slice(10) : line))
          .join('\n');
        writeFileSync(join(work, 'step.sh'), script);
        const result = spawnSync(shell.shell, ['-e', './step.sh'], {
          cwd: work,
          env: {
            PATH: [work, ...shell.extraPath, '/usr/bin', '/bin'].join(delimiter),
            ...(failShaAt === undefined ? {} : { STUB_SHA_FAIL_AT: String(failShaAt) }),
            ...(process.env['SystemRoot'] === undefined
              ? {}
              : { SystemRoot: process.env['SystemRoot'] }),
          },
          encoding: 'utf8',
          timeout: 10_000,
        });
        const rootCalls = join(work, 'records/root-calls');
        return {
          result,
          rootCalls: existsSync(rootCalls) ? readFileSync(rootCalls, 'utf8') : '',
        };
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    }

    it('passes the hashes of the checkout to the verifier and prints both markers', () => {
      const { result, rootCalls } = runStep(undefined);
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /^image-notices: 26\/26$/mu);
      assert.match(result.stdout, /^image-root-notices: 2\/2$/mu);
      assert.ok(rootCalls.includes(`- /app ${licenseHash} ${noticesHash}`), rootCalls);
    });

    for (const call of [1, 2]) {
      it(`fails closed when hashing call ${String(call)} prints a valid line but exits 42`, () => {
        const { result, rootCalls } = runStep(call);
        assert.ifError(result.error);
        assert.equal(result.status, 42, result.stderr);
        assert.doesNotMatch(result.stdout, /image-root-notices/u);
        assert.equal(rootCalls, '', 'the verifier is never run after a failed hashing');
      });
    }
  },
);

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
