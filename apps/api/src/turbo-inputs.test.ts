import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
  FIXTURE_MODULE_BASENAME,
  FIXTURE_ROOT_PREFIX,
  materializeTelegramFixture,
  OFFICIAL_PLUGINS_SOURCE,
  TELEGRAM_FIXTURE_FILES,
  TELEGRAM_PLUGIN_ID,
  telegramFixtureTurboInputs,
} from './plugins/official-fixture.test.support.js';

/**
 * Issue 132: the API test task is cached by Turbo, so every file outside `apps/api` that a test reads has to be an
 * explicit input of `apps/api/turbo.json`. The integration test of the official Telegram plugin reads three public
 * files, through a private copy (see `plugins/official-fixture.test.support.ts`). This guard keeps the boundaries
 * equal: the files the test copies, the inputs Turbo hashes, and the one known call site.
 *
 * It needs no database. It is an explicit contract, not a detector: it does not find a future test that reads other
 * files of `plugins/official` some other way. A future fixture (another file of this plugin, another official plugin)
 * is added to the contract module AND to the inputs of `turbo.json`; this guard fails until both say the same.
 */
const turboFile = new URL('../turbo.json', import.meta.url);
/** The one test that points the application at an official plugins directory: a tracked file, read by name. */
const callSite = new URL('../src/plugins/drivers.test.ts', import.meta.url);
const dockerfile = new URL('../../../Dockerfile', import.meta.url);

interface TurboFile {
  readonly extends?: string[];
  readonly tasks?: { readonly test?: { readonly inputs?: string[] } };
}

async function testInputs(): Promise<string[]> {
  const parsed = JSON.parse(await readFile(turboFile, 'utf8')) as TurboFile;
  assert.deepEqual(parsed.extends, ['//'], 'the package inherits the root configuration');
  return parsed.tasks?.test?.inputs ?? [];
}

/** What the image build removes from every `dist`: the `-name` of the `find ... -delete` of the Dockerfile. */
async function imageTestPattern(): Promise<string> {
  const text = await readFile(dockerfile, 'utf8');
  const match = /find apps packages -path '\*\/dist\/\*' -name '([^']+)' -delete/u.exec(text);
  assert.ok(match?.[1], 'the Dockerfile removes the test files of every dist by a -name pattern');
  return match[1];
}

/** `find -name`: the pattern must match the whole base name; `*` is any run of characters (`.` is a plain dot). */
function findMatches(pattern: string, name: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\?]/gu, '\\$&').replaceAll('*', '.*');
  return new RegExp(`^${escaped}$`, 'u').test(name);
}

/** Every file `tsc` writes for a module (`declaration` and `sourceMap` are on). */
const compiledFiles = (stem: string): string[] =>
  ['.js', '.js.map', '.d.ts', '.d.ts.map'].map((suffix) => `${stem}${suffix}`);

describe('the cache inputs of the API test task and the official plugin fixture', () => {
  it('names exactly the files of the fixture contract for the official plugins, and no pattern', async () => {
    const inputs = await testInputs();
    assert.equal(inputs[0], '$TURBO_DEFAULT$', 'the files of the package stay inputs');
    const official = inputs.filter((input) => input.includes('plugins/official'));
    assert.deepEqual([...official].sort(), [...telegramFixtureTurboInputs()].sort());
    // Not one pattern, and no optional file of a plugin (package.json, README, data) is named as an input.
    for (const input of official) {
      assert.doesNotMatch(input, /[*?{}[\]!]/u, input);
      assert.match(input, /\/(swellwright\.plugin\.json|driver\.yaml|config\.schema\.json)$/u);
    }
    assert.deepEqual(
      official.map((input) => input.split('/').at(-1)).sort(),
      [...TELEGRAM_FIXTURE_FILES].sort(),
    );
  });

  it('has a checked-in file for every file of the contract', async () => {
    for (const file of TELEGRAM_FIXTURE_FILES) {
      const bytes = await readFile(join(OFFICIAL_PLUGINS_SOURCE, TELEGRAM_PLUGIN_ID, file));
      assert.ok(bytes.length > 0, file);
    }
  });

  it('is used by the one test that points the application at official plugins, through the contract', async () => {
    const text = await readFile(callSite, 'utf8');
    assert.match(text, /materializeTelegramFixture\(\)/u);
    assert.match(text, /SW_PLUGINS_OFFICIAL_DIR: fixture\.root/u);
    assert.equal(
      text.includes('plugins/official'),
      false,
      'drivers.test.ts must not read the plugins/official directory of the checkout',
    );
  });
});

describe('the helper of the fixture and the image', () => {
  it('is built into files that the image build removes from dist, all four of them', async () => {
    const pattern = await imageTestPattern();
    assert.equal(pattern, '*.test.*');
    const stem = FIXTURE_MODULE_BASENAME.replace(/\.js$/u, '');
    assert.equal(FIXTURE_MODULE_BASENAME, 'official-fixture.test.support.js');
    for (const name of compiledFiles(stem)) {
      assert.ok(findMatches(pattern, name), `${name} would stay in the image`);
    }
  });

  it('would not have been, under the name that the product convention does not use', async () => {
    const pattern = await imageTestPattern();
    for (const name of compiledFiles('official-fixture.test-support')) {
      assert.equal(findMatches(pattern, name), false, name);
    }
    // The name the product uses for such helpers does match.
    for (const name of compiledFiles('fixture.test.support')) {
      assert.ok(findMatches(pattern, name), name);
    }
  });
});

describe('the private copy of the Telegram plugin', () => {
  let parent: string;
  before(async () => {
    parent = await mkdtemp(join(tmpdir(), 'sw-fixture-guard-'));
  });
  after(async () => {
    await rm(parent, { recursive: true, force: true });
  });

  const listing = async (directory: string): Promise<string[]> =>
    (await readdir(directory, { recursive: true }))
      .map((name) => name.replaceAll('\\', '/'))
      .sort();
  const contract = [
    TELEGRAM_PLUGIN_ID,
    ...TELEGRAM_FIXTURE_FILES.map((f) => `${TELEGRAM_PLUGIN_ID}/${f}`),
  ].sort();

  it('holds the real public bytes of the three files and nothing else of the checkout', async () => {
    const copy = await materializeTelegramFixture(OFFICIAL_PLUGINS_SOURCE, parent);
    assert.ok(copy.root.startsWith(join(parent, FIXTURE_ROOT_PREFIX)));
    assert.deepEqual(await listing(copy.root), contract);
    for (const file of TELEGRAM_FIXTURE_FILES) {
      assert.deepEqual(
        await readFile(join(copy.root, TELEGRAM_PLUGIN_ID, file)),
        await readFile(join(OFFICIAL_PLUGINS_SOURCE, TELEGRAM_PLUGIN_ID, file)),
        file,
      );
    }
    await copy.remove();
    assert.deepEqual(await readdir(parent), []);
  });

  it('does not look at optional, extra or unrelated files of the source plugin directory', async () => {
    const source = join(parent, 'source');
    const plugin = join(source, TELEGRAM_PLUGIN_ID);
    await mkdir(join(plugin, 'data'), { recursive: true });
    await mkdir(join(source, 'other-plugin'));
    for (const file of TELEGRAM_FIXTURE_FILES) {
      await writeFile(join(plugin, file), `synthetic ${file}\n`);
    }
    // What the old behaviour (the whole directory of the checkout as the plugins root) would have taken in.
    await writeFile(join(plugin, 'package.json'), '{}');
    await writeFile(join(plugin, 'README.md'), '# synthetic');
    await writeFile(join(plugin, 'extra.pfx'), 'synthetic');
    await writeFile(join(plugin, 'data', 'marker.bin'), 'synthetic');
    await writeFile(join(source, 'other-plugin', 'swellwright.plugin.json'), '{}');
    const sourceBefore = await listing(source);

    const copy = await materializeTelegramFixture(source, parent);
    assert.deepEqual(await listing(copy.root), contract);
    for (const file of TELEGRAM_FIXTURE_FILES) {
      assert.equal(
        await readFile(join(copy.root, TELEGRAM_PLUGIN_ID, file), 'utf8'),
        `synthetic ${file}\n`,
      );
    }
    // The source is read only, and removing the copy touches nothing but the copy.
    await copy.remove();
    assert.deepEqual(await listing(source), sourceBefore);
    assert.deepEqual((await readdir(parent)).sort(), ['source']);
    await rm(source, { recursive: true, force: true });
  });

  it('removes the directory it made when a file is missing or is not an ordinary file, and says so', async () => {
    const source = join(parent, 'broken');
    const plugin = join(source, TELEGRAM_PLUGIN_ID);
    await mkdir(plugin, { recursive: true });
    await writeFile(join(plugin, 'swellwright.plugin.json'), '{}');
    await assert.rejects(materializeTelegramFixture(source, parent));
    await mkdir(join(plugin, 'driver.yaml'));
    await writeFile(join(plugin, 'config.schema.json'), '{}');
    await assert.rejects(materializeTelegramFixture(source, parent), /not an ordinary small file/u);
    assert.deepEqual(await readdir(parent), ['broken']);
    await rm(source, { recursive: true, force: true });
  });

  it('removes only the directory it made: a sibling with the same prefix stays, and removing twice is safe', async () => {
    const sibling = await mkdtemp(join(parent, FIXTURE_ROOT_PREFIX));
    await writeFile(join(sibling, 'keep.txt'), 'not made by this copy');
    const copy = await materializeTelegramFixture(OFFICIAL_PLUGINS_SOURCE, parent);
    assert.notEqual(copy.root, sibling);
    assert.equal((await readdir(parent)).length, 2);

    await copy.remove();
    assert.deepEqual(await readdir(parent), [sibling.slice(parent.length + 1)]);
    assert.equal(await readFile(join(sibling, 'keep.txt'), 'utf8'), 'not made by this copy');
    await copy.remove();
    assert.deepEqual(await readdir(parent), [sibling.slice(parent.length + 1)]);
    await rm(sibling, { recursive: true, force: true });
  });
});
