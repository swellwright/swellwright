import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

// Each entry resolves only package.json from its real importer. Never import dependency code.
const packages = [
  [
    '@swellwright/ssh',
    'ssh2',
    '1.17.0',
    'd06b5d27bbbbe22c36b1fd88406b1208876e2d37d795f5b8eaed951a459a3111',
  ],
  ['ssh2', 'asn1', '0.2.6', 'f4b6bd1a9437d0f66ff46d8f4dca185c31a069ba11e437f3b8506ec4424be9cf'],
  [
    'asn1',
    'safer-buffer',
    '2.1.2',
    '4bc935e71be198c67ddf3c2b5fddb195f6edc182bfc155a96a6db61b44b494b9',
  ],
  [
    'ssh2',
    'bcrypt-pbkdf',
    '1.0.2',
    'b5f71fac3ae50115c65ee70551bdbaeed89b4f7a76ac36dc8c576e3036bcd604',
  ],
  [
    'bcrypt-pbkdf',
    'tweetnacl',
    '0.14.5',
    '88d9b4eb60579c191ec391ca04c16130572d7eedc4a86daa58bf28c6e14c9bcd',
  ],
];
const maxSize = 256 * 1024;

function readRegular(path) {
  const info = lstatSync(path);
  if (!info.isFile() || info.size === 0 || info.size > maxSize) throw new Error();
  // The image is read-only. Bound the actual read as well as the size check.
  const bytes = Buffer.alloc(info.size + 1);
  const fd = openSync(path, 'r');
  try {
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== info.size) throw new Error();
    return bytes.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

function metadata(path) {
  return JSON.parse(readRegular(path).toString('utf8'));
}

function failure(name, stage) {
  console.error(`image-ssh-notices: ${name}: ${stage}`);
  return 1;
}

function check(root) {
  if (process.argv.length !== 3 || !root || !isAbsolute(root)) {
    return failure('arguments', 'invalid');
  }
  const workspace = '@swellwright/ssh';
  const importers = new Map();
  try {
    root = realpathSync(root);
    const path = join(root, 'packages/ssh/package.json');
    const manifest = metadata(path);
    if (manifest?.name !== workspace) return failure(workspace, 'unexpected-package');
    importers.set(workspace, { path, manifest });
  } catch {
    return failure(workspace, 'metadata');
  }
  for (const [parent, name, version, digest] of packages) {
    let stage = 'resolution';
    try {
      const importer = importers.get(parent);
      const dependencies = importer.manifest.dependencies;
      if (
        !dependencies ||
        !Object.hasOwn(dependencies, name) ||
        typeof dependencies[name] !== 'string'
      ) {
        return failure(name, 'undeclared');
      }
      const path = createRequire(importer.path).resolve(`${name}/package.json`);
      const fromRoot = relative(root, path);
      if (isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith(`..${sep}`)) {
        return failure(name, 'resolution');
      }
      stage = 'metadata';
      const manifest = metadata(path);
      if (manifest?.name !== name || manifest.version !== version) {
        return failure(name, 'unexpected-package');
      }
      stage = 'license';
      const bytes = readRegular(join(dirname(path), 'LICENSE'));
      if (createHash('sha256').update(bytes).digest('hex') !== digest) {
        return failure(name, 'digest-mismatch');
      }
      importers.set(name, { path, manifest });
    } catch {
      return failure(name, stage);
    }
  }
  console.log(`image-ssh-notices: ${packages.length}/${packages.length}`);
  return 0;
}

process.exitCode = check(process.argv[2]);
