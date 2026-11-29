import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { AUDIT_EXPORT_FORMAT, AUDIT_EXPORT_VERSION } from '@swellwright/contracts';

const marker = 'synthetic-invalid-config-marker';

function run(entry: 'main' | 'admin', args: readonly string[], env: Record<string, string>) {
  const child = spawnSync(
    process.execPath,
    [fileURLToPath(new URL(`./${entry}.js`, import.meta.url)), ...args],
    { encoding: 'utf8', env, timeout: 5000 },
  );
  assert.equal(child.error === undefined, true, 'expected the child process to finish');
  return child;
}

for (const entry of ['main', 'admin'] as const) {
  it(`${entry} reports invalid configuration fields without printing values or a stack`, () => {
    const args = entry === 'admin' ? ['users'] : [];
    for (const [env, diagnostic] of [
      [{ SW_TRUSTED_PROXIES: marker }, /SW_TRUSTED_PROXIES.*addresses/u],
      [{ SW_ALLOWED_ORIGINS: marker }, /SW_ALLOWED_ORIGINS.*origins/u],
      [{ SW_CHECKS_DNS_SERVERS: marker }, /SW_CHECKS_DNS_SERVERS.*IP/u],
      [{ SW_DATABASE_URL: marker }, /SW_DATABASE_URL.*format/u],
      [{ SW_AUTH_KEY: marker }, /SW_AUTH_KEY.*must be 32/u],
      [{ SW_LOG_LEVEL: marker }, /SW_LOG_LEVEL.*allowed value/u],
    ] as const) {
      const child = run(entry, args, env);
      assert.equal(child.status, 1);
      assert.equal(child.stdout.length, 0);
      // Report only the failed assertion, never the subprocess's captured diagnostic.
      assert.equal(child.stderr.includes(marker), false, 'rejected setting must not be echoed');
      assert.equal(/\n\s+at |Node\.js|file:\/\//u.test(child.stderr), false, 'no stack or dump');
      assert.equal(child.stderr.trim().split(/\r?\n/u).length, 1, 'one safe diagnostic line');
      assert.equal(diagnostic.test(child.stderr), true, 'expected a field and a safe reason');
    }
  });
}

it('keeps help available with invalid settings and can verify an audit file with no database', async () => {
  const help = run('admin', ['--help'], { SW_DATABASE_URL: marker });
  assert.equal(help.status, 0);
  assert.equal(help.stderr.length, 0);
  assert.equal(help.stdout.startsWith('Usage:'), true, 'expected the help text');

  const directory = await mkdtemp(join(tmpdir(), 'sw-config-test-'));
  try {
    const file = join(directory, 'audit.jsonl');
    await writeFile(
      file,
      JSON.stringify({ format: AUDIT_EXPORT_FORMAT, version: AUDIT_EXPORT_VERSION }),
      'utf8',
    );
    const audit = run('admin', ['audit-verify', file], {});
    assert.equal(audit.status, 0);
    assert.equal(audit.stderr.length, 0);
    assert.equal(
      audit.stdout.startsWith('The file is intact:'),
      true,
      'expected offline verification',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
