import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

const sshWorkspace = fileURLToPath(new URL('../', import.meta.url));
const script = join(sshWorkspace, 'scripts/check-image-ssh-notices.mjs');
const workspaceManifest = 'packages/ssh/package.json';

function manifest(
  path: string,
  name: string,
  version: string,
  dependencies: Record<string, string>,
): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ name, version, dependencies, main: './not-installed.cjs' }));
}

interface FixturePackages {
  asn1: string;
  bcrypt: string;
  safer: string;
  nacl: string;
}

function withImage(check: (root: string, packages: FixturePackages) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'sw-image-ssh-notices-'));
  try {
    const workspace = join(root, workspaceManifest);
    manifest(workspace, '@swellwright/ssh', '0.0.0', { ssh2: '1.17.0' });
    const installed = createRequire(join(sshWorkspace, 'package.json'));
    const ssh2 = installed.resolve('ssh2/package.json');
    const asn1 = createRequire(ssh2).resolve('asn1/package.json');
    const bcrypt = createRequire(ssh2).resolve('bcrypt-pbkdf/package.json');
    // Read the public installed texts without touching those files or loading a dependency.
    // The local fixture has importer-private children and no executable entries.
    function install(
      importer: string,
      source: string,
      name: string,
      version: string,
      dependencies: Record<string, string> = {},
    ): string {
      const directory = join(dirname(importer), 'node_modules', name);
      const path = join(directory, 'package.json');
      manifest(path, name, version, dependencies);
      copyFileSync(join(dirname(source), 'LICENSE'), join(directory, 'LICENSE'));
      return path;
    }

    const fixtureSsh = install(workspace, ssh2, 'ssh2', '1.17.0', {
      asn1: '0.2.6',
      'bcrypt-pbkdf': '1.0.2',
    });
    const fixtureAsn1 = install(fixtureSsh, asn1, 'asn1', '0.2.6', { 'safer-buffer': '2.1.2' });
    const fixtureBcrypt = install(fixtureSsh, bcrypt, 'bcrypt-pbkdf', '1.0.2', {
      tweetnacl: '0.14.5',
    });
    const fixtureSafer = install(
      fixtureAsn1,
      createRequire(asn1).resolve('safer-buffer/package.json'),
      'safer-buffer',
      '2.1.2',
    );
    const fixtureNacl = install(
      fixtureBcrypt,
      createRequire(bcrypt).resolve('tweetnacl/package.json'),
      'tweetnacl',
      '0.14.5',
    );
    check(root, {
      asn1: fixtureAsn1,
      bcrypt: fixtureBcrypt,
      safer: fixtureSafer,
      nacl: fixtureNacl,
    });
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}

function run(root: string) {
  return spawnSync(process.execPath, ['--input-type=module', '-', root], {
    input: readFileSync(script),
    cwd: root,
    encoding: 'utf8',
    env: {},
    timeout: 5000,
  });
}

function rejects(root: string, reason: string): void {
  const result = run(root);
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, `image-ssh-notices: ${reason}\n`);
}

it('confirms all five LICENSE files by their importers without loading package code', () => {
  withImage((root) => {
    const result = run(root);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'image-ssh-notices: 5/5\n');
    assert.equal(result.stderr, '');
  });
});

it('rejects missing, empty, oversized and non-regular license files', () => {
  withImage((root, { safer }) => {
    const path = join(dirname(safer), 'LICENSE');
    rmSync(path);
    rejects(root, 'safer-buffer: license');
    writeFileSync(path, '');
    rejects(root, 'safer-buffer: license');
    writeFileSync(path, Buffer.alloc(256 * 1024 + 1));
    rejects(root, 'safer-buffer: license');
    rmSync(path);
    mkdirSync(path);
    rejects(root, 'safer-buffer: license');
  });
});

it('rejects changed license bytes without echoing them or an exception path', () => {
  withImage((root, { nacl }) => {
    const path = join(dirname(nacl), 'LICENSE');
    const content = readFileSync(path);
    content[0] = (content[0] ?? 0) ^ 1;
    writeFileSync(path, content);
    rejects(root, 'tweetnacl: digest-mismatch');
  });
});

it('rejects the wrong version even when its LICENSE is correct', () => {
  withImage((root, { safer }) => {
    manifest(safer, 'safer-buffer', '2.1.3', {});
    rejects(root, 'safer-buffer: unexpected-package');
  });
});

it('does not count the correct metadata and LICENSE installed only under the wrong importer', () => {
  withImage((root, { bcrypt, safer }) => {
    const wrong = join(dirname(bcrypt), 'node_modules', 'safer-buffer', 'package.json');
    manifest(wrong, 'safer-buffer', '2.1.2', {});
    copyFileSync(join(dirname(safer), 'LICENSE'), join(dirname(wrong), 'LICENSE'));
    rmSync(dirname(safer), { recursive: true });
    rejects(root, 'safer-buffer: resolution');
  });
});

it('requires the importer to declare the relationship even if Node can resolve the package', () => {
  withImage((root, { asn1 }) => {
    manifest(asn1, 'asn1', '0.2.6', {});
    rejects(root, 'safer-buffer: undeclared');
  });
});
