import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The one contract between the test that runs the official Telegram plugin and the cache inputs of `turbo.json`
 * (issue 132).
 *
 * The test does not point the application at `plugins/official` of the checkout: discovery of a plugin directory reads
 * optional files (`package.json`) and hashes the whole directory, so every file that happens to be there would become
 * an input of the test. It points at a private copy that holds exactly the files named here, copied one by one from
 * the checked-in plugin. The same list, as `$TURBO_ROOT$` paths, is what `apps/api/turbo.json` names for the plugin
 * (the guard `turbo-inputs.test.ts` keeps both equal).
 *
 * A future test that needs another file of this plugin, or another official plugin, adds it HERE and to the inputs of
 * `turbo.json`; nothing else of `plugins/official` is an input of the API tests.
 */
export const TELEGRAM_PLUGIN_ID = 'notify-telegram';

/** The public files of the plugin that the integration test reads: the manifest and the two files it names. */
export const TELEGRAM_FIXTURE_FILES = [
  'swellwright.plugin.json',
  'driver.yaml',
  'config.schema.json',
] as const;

/** The directory of the checked-in official plugins. Only `materializeTelegramFixture` reads from it. */
export const OFFICIAL_PLUGINS_SOURCE = fileURLToPath(
  new URL('../../../../plugins/official', import.meta.url),
);

export const FIXTURE_ROOT_PREFIX = 'sw-official-telegram-';

/**
 * The file name of this module as it is built (`official-fixture.test.support.js`). The image removes `*.test.*`
 * files from every `dist` (Dockerfile): a helper of the tests must carry that infix in all the files `tsc` writes for
 * it (`.js`, `.js.map`, `.d.ts`, `.d.ts.map`), which `.test-support.ts` does not.
 */
export const FIXTURE_MODULE_BASENAME = basename(fileURLToPath(import.meta.url));

/** The plugin files as Turbo cache inputs, relative to the root of the repository. */
export function telegramFixtureTurboInputs(): string[] {
  return TELEGRAM_FIXTURE_FILES.map(
    (file) => `$TURBO_ROOT$/plugins/official/${TELEGRAM_PLUGIN_ID}/${file}`,
  );
}

/** A plugin file is a few kilobytes; anything near this is not one of them. */
const MAX_FIXTURE_FILE_BYTES = 256 * 1024;

/** The private copy: its path, and the only way to remove it, bound to the directory that `mkdtemp` made. */
export interface TelegramFixture {
  readonly root: string;
  /** Removes exactly `root`; safe to call again, and after a failure. Never touches a sibling of `root`. */
  readonly remove: () => Promise<void>;
}

/**
 * Makes a private directory of official plugins that holds only `notify-telegram`, with exactly the files of
 * `TELEGRAM_FIXTURE_FILES`, each read from `source` by its name (no directory listing, no link followed, no other
 * file looked at) and written as an independent file. Call `remove` of the result when the test is done.
 * When anything fails the directory made here is removed before the error leaves.
 */
export async function materializeTelegramFixture(
  source: string = OFFICIAL_PLUGINS_SOURCE,
  parent: string = tmpdir(),
): Promise<TelegramFixture> {
  const root = await mkdtemp(join(parent, FIXTURE_ROOT_PREFIX));
  // The path is the one `mkdtemp` returned for this call: the closure removes that path and no other.
  const remove = () => rm(root, { recursive: true, force: true });
  try {
    const target = join(root, TELEGRAM_PLUGIN_ID);
    await mkdir(target);
    for (const file of TELEGRAM_FIXTURE_FILES) {
      const from = join(source, TELEGRAM_PLUGIN_ID, file);
      const info = await lstat(from);
      if (!info.isFile() || info.size > MAX_FIXTURE_FILE_BYTES) {
        throw new Error(`${file} of the official Telegram plugin is not an ordinary small file`);
      }
      await writeFile(join(target, file), await readFile(from), { flag: 'wx' });
    }
    return { root, remove };
  } catch (error) {
    await remove();
    throw error;
  }
}
