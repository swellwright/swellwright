import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

// Inert local fixtures of the verifier only: synthetic bytes in a temporary directory. This does not
// inspect a Docker image; the image step in CI does that with this same script.
const web = fileURLToPath(new URL('../../', import.meta.url));
const script = join(web, 'scripts/check-image-root-notices.mjs');
const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');

const license = Buffer.from('Synthetic license text.\n');
const notices = Buffer.from('# Synthetic third-party notices\n');

function run(root: string, licenseHash = sha256(license), noticesHash = sha256(notices)) {
  return spawnSync(process.execPath, ['--input-type=module', '-', root, licenseHash, noticesHash], {
    input: readFileSync(script),
    encoding: 'utf8',
    timeout: 5000,
  });
}

function withRoot(check: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'sw-image-root-notices-'));
  try {
    writeFileSync(join(root, 'LICENSE'), license);
    writeFileSync(join(root, 'THIRD_PARTY_NOTICES.md'), notices);
    check(root);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}

function rejects(result: ReturnType<typeof run>, category: string): void {
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.trim(), `image-root-notices: ${category}`);
}

it('confirms exactly the two root documents against the reference hashes', () => {
  withRoot((root) => {
    writeFileSync(join(root, 'unrelated.txt'), 'An unrelated file.');
    const result = run(root);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'image-root-notices: 2/2');
    assert.equal(result.stderr, '');
  });
});

it('rejects a missing, empty, oversized or changed document without echoing content or the path', () => {
  withRoot((root) => {
    const secret = 'sw-secret-marker';
    writeFileSync(join(root, 'LICENSE'), `${secret}\n`);
    const changed = run(root);
    rejects(changed, 'LICENSE: digest-mismatch');
    assert.ok(!changed.stderr.includes(secret) && !changed.stderr.includes(root));

    writeFileSync(join(root, 'LICENSE'), '');
    rejects(run(root, sha256('')), 'LICENSE: empty');
    writeFileSync(join(root, 'LICENSE'), Buffer.alloc(256 * 1024 + 1));
    rejects(run(root), 'LICENSE: oversized');
    writeFileSync(join(root, 'LICENSE'), license);

    rmSync(join(root, 'THIRD_PARTY_NOTICES.md'));
    rejects(run(root), 'THIRD_PARTY_NOTICES.md: missing');
  });
});

it('compares each file with its own hash, not with the other one', () => {
  withRoot((root) => {
    rejects(run(root, sha256(notices), sha256(license)), 'LICENSE: digest-mismatch');
  });
});

it('rejects a directory in place of a document', () => {
  withRoot((root) => {
    rmSync(join(root, 'LICENSE'));
    mkdirSync(join(root, 'LICENSE'));
    rejects(run(root), 'LICENSE: not-regular');
  });
});

it('rejects malformed arguments before reading anything', () => {
  withRoot((root) => {
    rejects(run(root, 'not-a-hash'), 'arguments: invalid');
    rejects(run(root, sha256(license).toUpperCase()), 'arguments: invalid');
    const result = spawnSync(process.execPath, ['--input-type=module', '-', root], {
      input: readFileSync(script),
      encoding: 'utf8',
      timeout: 5000,
    });
    rejects(result, 'arguments: invalid');
  });
});

it(
  'does not follow a symlink even if the target has the right bytes',
  { skip: process.platform === 'win32' && 'creating symlinks may require Windows privileges' },
  () => {
    withRoot((root) => {
      writeFileSync(join(root, 'actual.txt'), license);
      rmSync(join(root, 'LICENSE'));
      symlinkSync('actual.txt', join(root, 'LICENSE'));
      rejects(run(root), 'LICENSE: not-regular');
    });
  },
);
