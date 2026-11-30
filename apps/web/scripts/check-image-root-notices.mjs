import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Checks the two legal documents at the root of the image (the directory is given as the first argument)
// against reference SHA-256 hashes given as the second and third argument. The caller computes them from the
// checkout that was built, because these documents change with the project: nothing is pinned here.
// Only categories are printed, never file content, hashes, the environment or a path from an exception.
const documents = ['LICENSE', 'THIRD_PARTY_NOTICES.md'];
const maxSize = 256 * 1024;
const hashPattern = /^[0-9a-f]{64}$/;

function failure(category) {
  console.error(`image-root-notices: ${category}`);
  return 1;
}

function check(argv) {
  const [directory, ...expected] = argv.slice(2);
  if (
    argv.length !== 5 ||
    !directory ||
    expected.length !== documents.length ||
    !expected.every((hash) => hashPattern.test(hash))
  ) {
    return failure('arguments: invalid');
  }
  try {
    if (!lstatSync(directory).isDirectory()) return failure('directory: not-directory');
  } catch {
    return failure('directory: unreadable');
  }
  for (const [index, name] of documents.entries()) {
    const path = join(directory, name);
    try {
      const info = lstatSync(path);
      if (!info.isFile()) return failure(`${name}: not-regular`);
      if (info.size === 0) return failure(`${name}: empty`);
      if (info.size > maxSize) return failure(`${name}: oversized`);
      const actual = createHash('sha256').update(readFileSync(path)).digest('hex');
      if (actual !== expected[index]) return failure(`${name}: digest-mismatch`);
    } catch (error) {
      return failure(`${name}: ${error?.code === 'ENOENT' ? 'missing' : 'unreadable'}`);
    }
  }
  console.log(`image-root-notices: ${documents.length}/${documents.length}`);
  return 0;
}

process.exitCode = check(process.argv);
