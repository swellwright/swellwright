import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

const web = fileURLToPath(new URL('../../', import.meta.url));
const notices = join(web, 'dist', 'licenses');
const require = createRequire(join(web, 'package.json'));

it('ships the Monaco license and upstream package notices without altering their bytes', () => {
  const monaco = join(web, 'node_modules', 'monaco-editor');
  for (const [source, output] of [
    ['LICENSE', 'monaco-editor-mit.txt'],
    ['ThirdPartyNotices.txt', 'monaco-editor-third-party-notices.txt'],
  ] as const) {
    assert.deepEqual(readFileSync(join(notices, output)), readFileSync(join(monaco, source)));
  }
});

it('ships the complete BSD notice for the transition library used by notifications', () => {
  const dependency = createRequire(require.resolve('@mantine/notifications'));
  const root = dirname(dependency.resolve('react-transition-group/package.json'));
  const source = readFileSync(join(root, 'LICENSE'));
  assert.match(source.toString('utf8'), /^BSD 3-Clause License/u);
  assert.deepEqual(readFileSync(join(notices, 'react-transition-group-bsd-3-clause.txt')), source);
});

it('ships the complete MIT license for the Tabler React icons', () => {
  const source = readFileSync(join(web, 'node_modules/@tabler/icons-react/LICENSE'));
  assert.match(source.toString('utf8'), /^MIT License/u);
  assert.deepEqual(readFileSync(join(notices, 'tabler-icons-react-mit.txt')), source);
});

it('ships the full shared MIT text for React, React DOM and its Scheduler dependency', () => {
  const fromReactDom = createRequire(require.resolve('react-dom'));
  const scheduler = dirname(fromReactDom.resolve('scheduler/package.json'));
  const output = readFileSync(join(notices, 'react-runtime-mit.txt'));
  for (const input of [
    join(web, 'node_modules/react/LICENSE'),
    join(web, 'node_modules/react-dom/LICENSE'),
    join(scheduler, 'LICENSE'),
  ]) {
    assert.deepEqual(output, readFileSync(input), input);
  }
});

it('ships the full MIT text for React Query and its Query Core dependency', () => {
  const reactQuery = require.resolve('@tanstack/react-query/package.json');
  const queryCore = createRequire(reactQuery).resolve('@tanstack/query-core/package.json');
  const output = readFileSync(join(notices, 'tanstack-query-mit.txt'));
  for (const manifest of [reactQuery, queryCore]) {
    assert.deepEqual(output, readFileSync(join(dirname(manifest), 'LICENSE')));
  }
});

it('ships the original MIT license for the bundled Day.js runtime', () => {
  const source = readFileSync(join(web, 'node_modules/dayjs/LICENSE'));
  assert.match(source.toString('utf8'), /^MIT License\r?\n/u);
  assert.match(source.toString('utf8'), /^Copyright \(c\) 2018-present, iamkun\r?$/mu);
  assert.deepEqual(readFileSync(join(notices, 'dayjs-mit.txt')), source);
});

/** Directory of the installed package `name` that owns the module `entry` resolves to. */
function packageRoot(entry: string, name: string): string {
  let directory = dirname(entry);
  for (let depth = 0; depth < 8; depth += 1) {
    try {
      const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as {
        name?: string;
      };
      if (manifest.name === name) return directory;
    } catch {
      // No manifest in this directory: keep walking up.
    }
    directory = dirname(directory);
  }
  throw new Error(`No ${name} package manifest above ${entry}`);
}

it('ships the Motion MIT texts: one shared text for motion, motion-dom and motion-utils, one for framer-motion', () => {
  const motion = packageRoot(require.resolve('motion/react'), 'motion');
  const framerEntry = createRequire(require.resolve('motion/react')).resolve('framer-motion');
  const framer = packageRoot(framerEntry, 'framer-motion');
  const domEntry = createRequire(framerEntry).resolve('motion-dom');
  const dom = packageRoot(domEntry, 'motion-dom');
  // motion-utils is imported by framer-motion and by motion-dom; check both paths.
  const utils = [framerEntry, domEntry].map((entry) =>
    packageRoot(createRequire(entry).resolve('motion-utils'), 'motion-utils'),
  );
  const shared = readFileSync(join(notices, 'motion-mit.txt'));
  const framerText = readFileSync(join(notices, 'framer-motion-mit.txt'));
  assert.match(shared.toString('utf8'), /^The MIT License \(MIT\)/u);
  assert.notDeepEqual(shared, framerText);
  assert.equal(
    createHash('sha256').update(shared).digest('hex'),
    '1bf0dc3f7727723e5a032ed12164a47cf92c05204cb1a3485f123c24e2833ed1',
  );
  assert.equal(
    createHash('sha256').update(framerText).digest('hex'),
    '5ff46083b88563822b0560dd6221ab89d2f74bc97a52d4c97a75020fd62c6f32',
  );
  for (const directory of [motion, dom, ...utils]) {
    assert.deepEqual(shared, readFileSync(join(directory, 'LICENSE.md')), directory);
  }
  assert.deepEqual(framerText, readFileSync(join(framer, 'LICENSE.md')));
});

it('ships the shared original MIT text for the eight bundled Mantine packages', () => {
  const shipped = readFileSync(join(notices, 'mantine-mit.txt'));
  const direct = [
    '@mantine/code-highlight',
    '@mantine/core',
    '@mantine/dates',
    '@mantine/hooks',
    '@mantine/modals',
    '@mantine/notifications',
    '@mantine/nprogress',
  ];
  assert.match(shipped.toString('utf8'), /^MIT License/u);
  for (const name of direct) {
    assert.deepEqual(shipped, readFileSync(join(web, 'node_modules', name, 'LICENSE')), name);
  }
  for (const owner of ['@mantine/notifications', '@mantine/nprogress']) {
    const dependency = createRequire(require.resolve(owner));
    const store = dirname(dirname(dependency.resolve('@mantine/store')));
    assert.deepEqual(shipped, readFileSync(join(store, 'LICENSE')), `${owner} -> @mantine/store`);
  }
});

it('ships the shared MIT text for the five bundled Floating UI packages', () => {
  // @mantine/core is the only importer: react -> react-dom -> dom -> core, with utils below
  // react, dom and core. Follow that chain from the real importer.
  const reactEntry = createRequire(require.resolve('@mantine/core')).resolve('@floating-ui/react');
  const react = packageRoot(reactEntry, '@floating-ui/react');
  const fromReact = createRequire(reactEntry);
  const reactDomEntry = fromReact.resolve('@floating-ui/react-dom');
  const reactDom = packageRoot(reactDomEntry, '@floating-ui/react-dom');
  const domEntry = createRequire(reactDomEntry).resolve('@floating-ui/dom');
  const dom = packageRoot(domEntry, '@floating-ui/dom');
  const coreEntry = createRequire(domEntry).resolve('@floating-ui/core');
  const core = packageRoot(coreEntry, '@floating-ui/core');
  const utils = [fromReact, createRequire(domEntry), createRequire(coreEntry)].map((from) =>
    packageRoot(from.resolve('@floating-ui/utils'), '@floating-ui/utils'),
  );
  const shipped = readFileSync(join(notices, 'floating-ui-mit.txt'));
  assert.match(shipped.toString('utf8'), /^MIT License/u);
  assert.equal(shipped.length, 1089);
  assert.equal(
    createHash('sha256').update(shipped).digest('hex'),
    '0e4c9a9b6c71019cbbea3bdc20b01223110a9035700f9c960c8fcbf78c2325ce',
  );
  for (const directory of [react, reactDom, dom, core, ...utils]) {
    assert.deepEqual(shipped, readFileSync(join(directory, 'LICENSE')), directory);
  }
});

it('ships the original MIT texts of i18next and react-i18next, which differ from each other', () => {
  const i18next = readFileSync(join(web, 'node_modules/i18next/LICENSE'));
  const reactI18next = readFileSync(join(web, 'node_modules/react-i18next/LICENSE'));
  const shippedI18next = readFileSync(join(notices, 'i18next-mit.txt'));
  const shippedReact = readFileSync(join(notices, 'react-i18next-mit.txt'));
  assert.match(shippedI18next.toString('utf8'), /^The MIT License \(MIT\)/u);
  assert.match(shippedReact.toString('utf8'), /^The MIT License \(MIT\)/u);
  assert.notDeepEqual(shippedI18next, shippedReact);
  assert.equal(shippedI18next.length, 1082);
  assert.equal(shippedReact.length, 1083);
  assert.equal(
    createHash('sha256').update(shippedI18next).digest('hex'),
    '1cd0a2b02a6cc40ef8ee16310d13eeffdd7b5de4a562fd3ee7c921d8eb54f60a',
  );
  assert.equal(
    createHash('sha256').update(shippedReact).digest('hex'),
    '29b8ae456ef442e53a98df183ad088cf98c2ece73aa84c462330c43e665b8ab2',
  );
  assert.deepEqual(shippedI18next, i18next);
  assert.deepEqual(shippedReact, reactI18next);
});

it('ships the original React Router MIT license without altering its bytes', () => {
  const source = readFileSync(join(web, 'node_modules/react-router/LICENSE.md'));
  const shipped = readFileSync(join(notices, 'react-router-mit.txt'));
  assert.equal(
    createHash('sha256').update(source).digest('hex'),
    '77c9ee6a9c5d5782fb0c50b50d101189116314c14f7df0a1b0d385fc96a7ba49',
  );
  assert.deepEqual(shipped, source);
});

it('ships both DOMPurify license texts of the installed package without altering their bytes', () => {
  // The package is MPL-2.0 OR Apache-2.0 and ships a text for each; the one the bundle holds is the one monaco-editor
  // resolves (the build redirect of ADR 0038), not a copy found elsewhere in the store.
  const monaco = realpathSync(join(web, 'node_modules/monaco-editor'));
  const root = realpathSync(join(monaco, '..', 'dompurify'));
  assert.equal(
    (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { license: string }).license,
    '(MPL-2.0 OR Apache-2.0)',
  );
  for (const [file, name, digest, start] of [
    [
      'LICENSE',
      'dompurify-apache-2.0.txt',
      'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30',
      /^\s*Apache License\r?\n\s*Version 2\.0, January 2004/u,
    ],
    [
      'LICENSE-MPL',
      'dompurify-mpl-2.0.txt',
      'fab3dd6bdab226f1c08630b1dd917e11fcb4ec5e1e020e2c16f83a0a13863e85',
      /^Mozilla Public License Version 2\.0\r?\n/u,
    ],
  ] as const) {
    const source = readFileSync(join(root, file));
    assert.match(source.toString('utf8'), start, name);
    assert.equal(createHash('sha256').update(source).digest('hex'), digest, name);
    assert.deepEqual(readFileSync(join(notices, name)), source, name);
  }
});

it('ships the react-icons package license without altering its bytes', () => {
  const source = readFileSync(join(web, 'node_modules/react-icons/LICENSE'));
  assert.match(source.toString('utf8'), /^Copyright 2018 kamijin_fanta/u);
  assert.deepEqual(readFileSync(join(notices, 'react-icons-mit.txt')), source);
});

it('ships the upstream MIT texts of the Heroicons and Phosphor sets pinned by react-icons 5.7.0', () => {
  for (const [name, digest] of [
    ['heroicons-v1-mit.txt', '75523ddd65d9620bea09f84e89d0c373b4205a3708b8a1e9f9598a5438a3e641'],
    ['phosphor-icons-mit.txt', 'b5b1f1da112d18ea2147decfd48ddc1bf2b5aeb6c265381579340e95b15a2bb2'],
  ] as const) {
    const shipped = readFileSync(join(notices, name));
    assert.equal(createHash('sha256').update(shipped).digest('hex'), digest, name);
    assert.deepEqual(shipped, readFileSync(join(web, 'licenses', name)), name);
  }
});

it('keeps the application on the react-icons sets whose licenses are shipped', () => {
  // A new set needs its own upstream license and attribution before it may be bundled.
  const found = new Set<string>();
  for (const root of [join(web, 'src'), join(web, '../../packages/ui/src')]) {
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.[cm]?[jt]sx?$/u.test(entry.name)) continue;
      const text = readFileSync(join(entry.parentPath, entry.name), 'utf8');
      for (const [, iconSet] of text.matchAll(/['"]react-icons\/([a-z0-9]+)['"]/gu)) {
        assert.ok(iconSet);
        found.add(iconSet);
      }
    }
  }
  assert.deepEqual([...found].sort(), ['hi', 'pi', 'tb']);
});
