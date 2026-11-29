import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

import { assertCompleteTap } from '../../../scripts/check-node-test-tap.mjs';

const required = [
  'SW_CI_API_RESULT_FILE',
  'SW_TEST_DATABASE_URL',
  'SW_TEST_VALKEY_URL',
  'SW_TEST_RUNTIME_ACL_DATABASE_URL',
  'SW_TEST_RUNTIME_DATABASE_URL',
  'SW_TEST_CONNECT_RUNTIME_URL',
];

if (process.env.SW_CI_REQUIRE_API_TESTS !== '1') {
  process.exit(
    spawnSync(process.execPath, ['--test', 'dist/**/*.test.js'], { stdio: 'inherit' }).status ?? 1,
  );
}
if (required.some((key) => !process.env[key])) {
  console.error('The required API integration fixtures did not reach the test task.');
  process.exit(1);
}
try {
  const owner = new URL(process.env.SW_TEST_RUNTIME_ACL_DATABASE_URL);
  const runtime = new URL(process.env.SW_TEST_RUNTIME_DATABASE_URL);
  const connectProbe = new URL(process.env.SW_TEST_CONNECT_RUNTIME_URL);
  if (
    [owner, runtime, connectProbe].some(({ username }) => !username) ||
    new Set([owner.username, runtime.username, connectProbe.username]).size !== 3
  ) {
    throw new Error();
  }
} catch {
  console.error('The API fixture owner, runtime, and CONNECT probe must use separate logins.');
  process.exit(1);
}
function discover(root, suffix) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
    .map((entry) => relative(root, join(entry.parentPath, entry.name)));
}

function compiledTests() {
  const expected = new Set(
    discover('src', '.test.ts').map((file) => file.replace(/\.ts$/u, '.js')),
  );
  const actual = new Set(discover('dist', '.test.js'));
  if (
    expected.size === 0 ||
    actual.size !== expected.size ||
    [...expected].some((file) => !actual.has(file))
  ) {
    throw new Error('The source and compiled test file sets do not match.');
  }
  return [...expected].sort().map((file) => resolve('dist', file));
}

let files;
try {
  files = compiledTests();
} catch {
  console.error('The required API source and compiled test file sets do not match.');
  process.exit(1);
}
const directory = mkdtempSync(join(tmpdir(), 'sw-api-test-'));
try {
  const tap = join(directory, 'tests.tap');
  const run = spawnSync(
    process.execPath,
    [
      '--test',
      '--test-reporter=spec',
      '--test-reporter-destination=stdout',
      '--test-reporter=tap',
      `--test-reporter-destination=${tap}`,
      ...files,
    ],
    { stdio: 'inherit' },
  );
  process.exitCode = run.status ?? 1;
  if (process.exitCode === 0) {
    try {
      assertCompleteTap(readFileSync(tap, 'utf8'));
      writeFileSync(process.env.SW_CI_API_RESULT_FILE, 'no-skips\n', { flag: 'wx', mode: 0o600 });
    } catch {
      console.error('The required API test run did not complete with all tests passing.');
      process.exitCode = 1;
    }
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
