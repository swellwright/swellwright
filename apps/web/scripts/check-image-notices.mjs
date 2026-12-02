import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Independently checked reference bytes, not a manifest produced by the web build.
// When updating a package, verify its original license and attribution before changing these.
const notices = [
  ['react-icons-mit.txt', 'a0c1e5484fb4c79e2a683834253864e640e1ca57cb57b807bd5bddb72bbbf74f'],
  ['heroicons-v1-mit.txt', '75523ddd65d9620bea09f84e89d0c373b4205a3708b8a1e9f9598a5438a3e641'],
  ['phosphor-icons-mit.txt', 'b5b1f1da112d18ea2147decfd48ddc1bf2b5aeb6c265381579340e95b15a2bb2'],
  [
    'tabler-icons-react-mit.txt',
    'b740a1d46122672da62833e97f7e7c8a13fa85cbc7445b584b297cc00dde93db',
  ],
  ['tanstack-query-mit.txt', 'a405ee70c632bb938acb7ac5f210e814409b3760ea9d2329d8ed8ffcfd11a0e7'],
  ['codicon-cc-by-4.0.txt', '365908f57123e0bef917eea24cef74e34756edcf532ca027091a7b2d4b74ac0d'],
  ['codicon-attribution.txt', '1e2460a617396aee3f0df1ee0f380f617e2284e078b00bc6b87f95310033afa8'],
  ['i18next-mit.txt', '1cd0a2b02a6cc40ef8ee16310d13eeffdd7b5de4a562fd3ee7c921d8eb54f60a'],
  ['react-i18next-mit.txt', '29b8ae456ef442e53a98df183ad088cf98c2ece73aa84c462330c43e665b8ab2'],
  ['react-router-mit.txt', '77c9ee6a9c5d5782fb0c50b50d101189116314c14f7df0a1b0d385fc96a7ba49'],
];

function failure(name, category) {
  console.error(`image-notices: ${name}: ${category}`);
  return 1;
}

function check(directory) {
  if (!directory || process.argv.length !== 3) return failure('directory', 'invalid-arguments');
  try {
    if (!lstatSync(directory).isDirectory()) return failure('directory', 'not-directory');
  } catch {
    return failure('directory', 'unreadable');
  }
  for (const [name, expected] of notices) {
    const path = join(directory, name);
    try {
      const info = lstatSync(path);
      if (!info.isFile()) return failure(name, 'not-regular');
      if (info.size === 0) return failure(name, 'empty');
      if (info.size > 64 * 1024) return failure(name, 'oversized');
      const actual = createHash('sha256').update(readFileSync(path)).digest('hex');
      if (actual !== expected) return failure(name, 'digest-mismatch');
    } catch (error) {
      return failure(name, error?.code === 'ENOENT' ? 'missing' : 'unreadable');
    }
  }
  console.log(`image-notices: ${notices.length}/${notices.length}`);
  return 0;
}

process.exitCode = check(process.argv[2]);
