import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

const web = fileURLToPath(new URL('../../', import.meta.url));
const script = join(web, 'scripts/check-image-notices.mjs');
const notices = [
  'react-icons-mit.txt',
  'heroicons-v1-mit.txt',
  'phosphor-icons-mit.txt',
  'tabler-icons-react-mit.txt',
  'tanstack-query-mit.txt',
  'codicon-cc-by-4.0.txt',
  'codicon-attribution.txt',
  'i18next-mit.txt',
  'react-i18next-mit.txt',
  'react-router-mit.txt',
  'fira-mono.txt',
  'montserrat.txt',
  'unbounded.txt',
  'country-flag-emoji-polyfill.md',
  'twemoji-country-flags.txt',
  'react-runtime-mit.txt',
  'mantine-mit.txt',
  'motion-mit.txt',
  'framer-motion-mit.txt',
  'floating-ui-mit.txt',
  'monaco-editor-mit.txt',
  'monaco-editor-third-party-notices.txt',
  'react-transition-group-bsd-3-clause.txt',
  'dayjs-mit.txt',
  'dompurify-apache-2.0.txt',
  'dompurify-mpl-2.0.txt',
] as const;
// The 16 notices added to the verifier after the first ten.
const added = notices.slice(10);

function differences(actual: readonly string[], expected: readonly string[]) {
  return {
    missing: expected.filter((name) => !actual.includes(name)).sort(),
    extra: actual.filter((name) => !expected.includes(name)).sort(),
  };
}

function run(root: string) {
  return spawnSync(process.execPath, ['--input-type=module', '-', root], {
    input: readFileSync(script),
    encoding: 'utf8',
    timeout: 5000,
  });
}

function withNotices(check: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'sw-image-notices-'));
  try {
    for (const name of notices) {
      copyFileSync(join(web, 'dist/licenses', name), join(root, name));
    }
    check(root);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}

function rejects(root: string, name: string, category: string): void {
  const result = run(root);
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.trim(), `image-notices: ${name}: ${category}`);
}

it('verifies selected files without imposing a complete notice inventory', () => {
  withNotices((root) => {
    writeFileSync(join(root, 'unrelated.txt'), 'An unrelated notice.');
    const result = run(root);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'image-notices: 26/26');
    assert.equal(result.stderr, '');
  });
});

it('covers exactly the notices the fresh web build declares, in both directions', () => {
  // The build output is compared with this reviewed list, so a notice added to the build without
  // review fails here, and so does one that disappeared from the build.
  const built = readdirSync(join(web, 'dist/licenses'));
  assert.deepEqual(differences(built, notices), { missing: [], extra: [] });
  // The verifier must name the same set: a stale list in the script is as wrong as a stale list here.
  const listed = [...readFileSync(script, 'utf8').matchAll(/'([A-Za-z0-9.-]+\.(?:txt|md))'/gu)]
    .map((match) => match.slice(1, 2))
    .flat();
  assert.equal(new Set(listed).size, listed.length, 'the verifier names a notice twice');
  assert.deepEqual(differences(listed, notices), { missing: [], extra: [] });
  assert.equal(notices.length, 26);
});

it('reports a stale list or an unreviewed output in the inventory comparison', () => {
  assert.deepEqual(differences(notices.slice(1), notices), { missing: [notices[0]], extra: [] });
  assert.deepEqual(differences([...notices, 'new-notice.txt'], notices), {
    missing: [],
    extra: ['new-notice.txt'],
  });
});

it('keeps the largest notice within the verifier size limit', () => {
  const largest = Math.max(
    ...notices.map((name) => statSync(join(web, 'dist/licenses', name)).size),
  );
  assert.ok(largest <= 64 * 1024, `${String(largest)} bytes`);
  assert.equal(
    statSync(join(web, 'dist/licenses/monaco-editor-third-party-notices.txt')).size,
    63064,
  );
});

it('rejects a changed byte in each of the newly covered notices', () => {
  withNotices((root) => {
    for (const name of added) {
      const filename = join(root, name);
      const original = readFileSync(filename);
      const changed = Buffer.from(original);
      changed[0] = changed[0] === 0x58 ? 0x59 : 0x58;
      writeFileSync(filename, changed);
      rejects(root, name, 'digest-mismatch');
      writeFileSync(filename, original);
    }
  });
});

it('rejects an empty or non-regular newly covered notice', () => {
  withNotices((root) => {
    for (const name of added) {
      const filename = join(root, name);
      const original = readFileSync(filename);
      writeFileSync(filename, '');
      rejects(root, name, 'empty');
      unlinkSync(filename);
      mkdirSync(filename);
      rejects(root, name, 'not-regular');
      rmSync(filename, { recursive: true });
      writeFileSync(filename, original);
    }
  });
});

it('requires every selected notice', () => {
  withNotices((root) => {
    for (const name of notices) {
      unlinkSync(join(root, name));
      rejects(root, name, 'missing');
      copyFileSync(join(web, 'dist/licenses', name), join(root, name));
    }
  });
});

it('rejects empty, oversized or changed bytes, including another valid notice', () => {
  withNotices((root) => {
    writeFileSync(join(root, 'codicon-attribution.txt'), '');
    rejects(root, 'codicon-attribution.txt', 'empty');
    const filename = join(root, 'codicon-attribution.txt');
    writeFileSync(filename, Buffer.alloc(64 * 1024 + 1));
    rejects(root, 'codicon-attribution.txt', 'oversized');
    const changed = Buffer.from(readFileSync(join(web, 'dist/licenses/codicon-attribution.txt')));
    changed.write('X', 'utf8');
    writeFileSync(filename, changed);
    rejects(root, 'codicon-attribution.txt', 'digest-mismatch');
    copyFileSync(join(web, 'dist/licenses/codicon-attribution.txt'), filename);
    copyFileSync(join(root, 'heroicons-v1-mit.txt'), join(root, 'phosphor-icons-mit.txt'));
    rejects(root, 'phosphor-icons-mit.txt', 'digest-mismatch');
  });
});

it('rejects the two i18next licenses when their bytes are exchanged', () => {
  withNotices((root) => {
    const first = join(root, 'i18next-mit.txt');
    const second = join(root, 'react-i18next-mit.txt');
    const firstBytes = readFileSync(first);
    writeFileSync(first, readFileSync(second));
    writeFileSync(second, firstBytes);
    rejects(root, 'i18next-mit.txt', 'digest-mismatch');
    copyFileSync(join(web, 'dist/licenses/i18next-mit.txt'), first);
    rejects(root, 'react-i18next-mit.txt', 'digest-mismatch');
  });
});

it('rejects a changed React Router notice and its exchange with another valid notice', () => {
  withNotices((root) => {
    const name = 'react-router-mit.txt';
    const filename = join(root, name);
    const changed = Buffer.from(readFileSync(join(web, 'dist/licenses', name)));
    changed.write('X', 'utf8');
    writeFileSync(filename, changed);
    rejects(root, name, 'digest-mismatch');
    copyFileSync(join(root, 'tanstack-query-mit.txt'), filename);
    rejects(root, name, 'digest-mismatch');
  });
});

it('rejects the two DOMPurify license texts when their bytes are exchanged', () => {
  withNotices((root) => {
    const apache = join(root, 'dompurify-apache-2.0.txt');
    const mpl = join(root, 'dompurify-mpl-2.0.txt');
    const apacheBytes = readFileSync(apache);
    writeFileSync(apache, readFileSync(mpl));
    writeFileSync(mpl, apacheBytes);
    rejects(root, 'dompurify-apache-2.0.txt', 'digest-mismatch');
    copyFileSync(join(web, 'dist/licenses/dompurify-apache-2.0.txt'), apache);
    rejects(root, 'dompurify-mpl-2.0.txt', 'digest-mismatch');
  });
});

it('rejects a directory in place of a selected notice', () => {
  withNotices((root) => {
    const name = 'heroicons-v1-mit.txt';
    const filename = join(root, name);
    unlinkSync(filename);
    mkdirSync(filename);
    rejects(root, name, 'not-regular');
  });
});

it(
  'does not follow a notice symlink even if the target has the right bytes',
  { skip: process.platform === 'win32' && 'creating symlinks may require Windows privileges' },
  () => {
    withNotices((root) => {
      const name = 'heroicons-v1-mit.txt';
      const filename = join(root, name);
      copyFileSync(filename, join(root, 'actual.txt'));
      unlinkSync(filename);
      symlinkSync('actual.txt', filename);
      rejects(root, name, 'not-regular');
    });
  },
);
