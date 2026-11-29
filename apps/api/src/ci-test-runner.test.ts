import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../scripts/test.mjs', import.meta.url));
const checkTap = fileURLToPath(
  new URL('../../../scripts/check-node-test-tap.mjs', import.meta.url),
);

function withRunnerFixture(
  check: (fixture: {
    cwd: string;
    spec: string;
    resultFile: string;
    osEnv: NodeJS.ProcessEnv;
    ci: NodeJS.ProcessEnv;
    fixture: NodeJS.ProcessEnv;
    run: (env: NodeJS.ProcessEnv, code: number, body: string) => void;
  }) => void,
) {
  const cwd = mkdtempSync(join(tmpdir(), 'sw-ci-runner-'));
  try {
    mkdirSync(join(cwd, 'dist'));
    mkdirSync(join(cwd, 'src'));
    writeFileSync(join(cwd, 'src', 'fixture.test.ts'), '');
    const spec = join(cwd, 'dist', 'fixture.test.js');
    const resultFile = join(cwd, 'result');
    const osEnv = {
      ...(process.env['SystemRoot'] ? { SystemRoot: process.env['SystemRoot'] } : {}),
      TEMP: cwd,
      TMP: cwd,
      TMPDIR: cwd,
    };
    const ci = { ...osEnv, SW_CI_REQUIRE_API_TESTS: '1', SW_CI_API_RESULT_FILE: resultFile };
    const fixture = {
      ...ci,
      SW_TEST_DATABASE_URL: 'postgresql://fixture_owner@example.com/database',
      SW_TEST_RUNTIME_ACL_DATABASE_URL: 'postgresql://fixture_owner@example.com/database',
      SW_TEST_RUNTIME_DATABASE_URL: 'postgresql://fixture_app@example.com/database',
      SW_TEST_CONNECT_RUNTIME_URL: 'postgresql://fixture_probe@example.com/database',
      SW_TEST_VALKEY_URL: 'redis://example.invalid',
    };
    const run = (env: NodeJS.ProcessEnv, code: number, body: string) => {
      writeFileSync(spec, `const { describe, it } = require('node:test');\n${body}`);
      const result = spawnSync(process.execPath, [runner], { cwd, env, timeout: 10_000 });
      assert.equal(result.error, undefined);
      assert.equal(result.status, code);
    };
    check({ cwd, spec, resultFile, osEnv, ci, fixture, run });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const passing = "it('passes', () => {});";

it('requires isolated fixtures and records completion only when the required run skips nothing', () => {
  withRunnerFixture(({ resultFile, osEnv, ci, fixture, run }) => {
    run(ci, 1, passing);
    run(
      { ...fixture, SW_TEST_CONNECT_RUNTIME_URL: 'postgresql://fixture_app@example.com/database' },
      1,
      passing,
    );
    const skipped = "describe('skipped suite', { skip: true }, () => it('case', () => {}));";
    run(fixture, 1, skipped);
    run(osEnv, 0, skipped);
    assert.equal(existsSync(resultFile), false);
    run(fixture, 0, passing);
    assert.equal(readFileSync(resultFile, 'utf8'), 'no-skips\n');
  });
});

it('refuses a missing compiled test even when another file passes', () => {
  withRunnerFixture(({ cwd, resultFile, fixture, run }) => {
    mkdirSync(join(cwd, 'src', 'nested'));
    writeFileSync(join(cwd, 'src', 'nested', 'missing.test.ts'), '');
    run(fixture, 1, passing);
    assert.equal(existsSync(resultFile), false);
  });
});

it('refuses a stale extra compiled test even when all executed tests pass', () => {
  withRunnerFixture(({ cwd, resultFile, fixture, run }) => {
    writeFileSync(
      join(cwd, 'dist', 'stale.test.js'),
      "require('node:test').it('stale', () => {});",
    );
    run(fixture, 1, passing);
    assert.equal(existsSync(resultFile), false);
  });
});

it('executes each path in the complete compiled set, including nested test files', () => {
  withRunnerFixture(({ cwd, resultFile, fixture, run }) => {
    for (const directory of ['src', 'dist']) mkdirSync(join(cwd, directory, 'nested'));
    writeFileSync(join(cwd, 'src', 'nested', 'other.test.ts'), '');
    writeFileSync(
      join(cwd, 'dist', 'nested', 'other.test.js'),
      "require('node:test').it('nested', () => require('node:fs').writeFileSync('visited', 'yes'));",
    );
    run(fixture, 0, passing);
    assert.equal(readFileSync(join(cwd, 'visited'), 'utf8'), 'yes');
    assert.equal(readFileSync(resultFile, 'utf8'), 'no-skips\n');
  });
});

it('refuses both successful and failing TODO tests that exit zero in Node', () => {
  withRunnerFixture(({ cwd, spec, resultFile, osEnv, fixture, run }) => {
    for (const body of ['{}', "{ throw Error('expected failure'); }"]) {
      const todo = `it('tracked work', { todo: true }, () => ${body});`;
      writeFileSync(spec, `require('node:test').${todo}`);
      const node = spawnSync(process.execPath, ['--test', '--test-reporter=tap', spec], {
        cwd,
        env: osEnv,
        encoding: 'utf8',
        timeout: 10_000,
      });
      assert.equal(node.error, undefined);
      assert.equal(node.status, 0);
      assert.match(node.stdout, /^(?:not )?ok \d+ - tracked work # TODO$/mu);
      run(fixture, 1, todo);
      assert.equal(existsSync(resultFile), false);
    }
  });
});

it('requires passing, nonempty TAP counters in the bundled report check', () => {
  const report = [
    'TAP version 13',
    'ok 1 - test',
    '1..1',
    '# tests 1',
    '# pass 1',
    '# fail 0',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '',
  ].join('\n');
  for (const [text, code] of [
    [report, 0],
    [report.replace('# tests 1', '# tests 0'), 1],
    [report.replace('# skipped 0', '# skipped 1'), 1],
    [report.replace('# todo 0', ''), 1],
    [report.replace('# todo 0', '# todo NaN'), 1],
    [report.replace('ok 1 - test', 'not ok 1 - test # TODO tracked'), 1],
  ] as const) {
    const result = spawnSync(process.execPath, [checkTap], { input: text, timeout: 10_000 });
    assert.equal(result.error, undefined);
    assert.equal(result.status, code);
  }
});
