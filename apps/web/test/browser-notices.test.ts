import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
