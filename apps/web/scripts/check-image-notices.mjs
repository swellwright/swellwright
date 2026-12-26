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
  // The fonts, runtime and remaining browser notices. Each hash is that of the original text: the
  // installed package license (or tracked Vite attribution for Twemoji), not of the dist copy.
  ['fira-mono.txt', '18aabf190848725e2576eefb5c29ba06aac1029d02132252a7f312eac2e50cf3'],
  ['montserrat.txt', 'f429f739351287574c0c3175a9222bb3e49c7cad3f568a04f2c08d74c107724e'],
  ['unbounded.txt', '48a780bc857729859e54d1e691b05792894a26634edc1c4b5dbeabffe6941758'],
  [
    'country-flag-emoji-polyfill.md',
    'c0faf8bdf2c30202efbfbaa38ab2f903c2f1c3650fd41a659df5fc73bd2938c5',
  ],
  ['twemoji-country-flags.txt', 'ad3d23f815fff4a6ae8f834ffa63e5cd1c86e661fb7097a07dc369a0fff1da79'],
  ['react-runtime-mit.txt', 'da6d3703ed11cbe42bd212c725957c98da23cbff1998c05fa4b3d976d1a58e93'],
  ['mantine-mit.txt', '61c765e625bc25d55143f14de7554685c52f21d9e671d3d204304691a163d06a'],
  ['motion-mit.txt', '1bf0dc3f7727723e5a032ed12164a47cf92c05204cb1a3485f123c24e2833ed1'],
  ['framer-motion-mit.txt', '5ff46083b88563822b0560dd6221ab89d2f74bc97a52d4c97a75020fd62c6f32'],
  ['floating-ui-mit.txt', '0e4c9a9b6c71019cbbea3bdc20b01223110a9035700f9c960c8fcbf78c2325ce'],
  ['monaco-editor-mit.txt', '33e4ff1a06ef62ba21788ea162564ee8165269a24a9ce6ef301837447eab0ac6'],
  [
    'monaco-editor-third-party-notices.txt',
    '790537262fc78a764e121e6b92b959bcd3f5c310b47d9d9b9e92e17fe0af5336',
  ],
  [
    'react-transition-group-bsd-3-clause.txt',
    'b9adc17ad75a847d8743be2843935f0842a0ea4f45e7b0c7e17ed0be98614b9b',
  ],
  ['dayjs-mit.txt', '5faab7526d055651be3aab769d58897be6bd91f3d39d137f25f12dba1b31d5dc'],
  // DOMPurify is MPL-2.0 OR Apache-2.0; the package ships a text for each, and both are shipped as they are.
  ['dompurify-apache-2.0.txt', 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30'],
  ['dompurify-mpl-2.0.txt', 'fab3dd6bdab226f1c08630b1dd917e11fcb4ec5e1e020e2c16f83a0a13863e85'],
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
