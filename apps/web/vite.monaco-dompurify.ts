// Monaco's markdown and hover rendering sanitize HTML with DOMPurify. monaco-editor 0.56.0 does not import the
// `dompurify` package it declares: `esm/vs/base/browser/domSanitize.js` imports its own vendored copy
// (`./dompurify/dompurify.js`, DOMPurify 3.4.8), so the pnpm override of `dompurify` never reached the browser.
// This module sends exactly that one import to the package that the override pins, refuses to load any other DOMPurify
// of a dependency (in the dev server, its optimizer and the build), and fails the build when any other DOMPurify is
// still part of the final output (a Monaco upgrade, a renamed path, a dropped redirect). The exact version is pinned by
// the override and the frozen lockfile; the guard requires that the shipped copy is the resolved package's, at least
// MINIMUM_DOMPURIFY. ADR 0038.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { normalizePath, type Plugin } from 'vite';

/** The oldest DOMPurify the console accepts in the browser bundle (the first release with the advisories fixed). */
export const MINIMUM_DOMPURIFY = '3.5.0';

/** The only importer of the vendored copy in monaco-editor 0.56.0, and the import it is redirected from. */
const MONACO_IMPORTER = '/monaco-editor/esm/vs/base/browser/domSanitize.js';
const VENDORED_IMPORT = './dompurify/dompurify.js';

// DOMPurify keeps `DOMPurify.version = "x.y.z"` and `DOMPurify.removed = []` side by side, and the message below in its
// sanitize function. The minifier turns the names into short ones, the quotes into backticks and the semicolon into a
// comma, but not these.
const MARKER = 'dirty is not a string, aborting';
const VERSION_PATTERN =
  /\.version\s*=\s*(["'`])(\d+\.\d+\.\d+)\1\s*[,;]\s*[\w$]+\.removed\s*=\s*\[\]/g;

/** The versions of every DOMPurify copy recognised in `code` (a bundle chunk or an optimized dependency). */
export function dompurifyVersions(code: string): string[] {
  return [...code.matchAll(VERSION_PATTERN)].map((match) => match[2] ?? '');
}

function bare(id: string): string {
  return normalizePath(id.split(/[?#]/u, 1)[0] ?? id);
}

function isNewEnough(version: string, minimum: string): boolean {
  const [a, b] = [version, minimum].map((text) => text.split('.').map(Number));
  for (let index = 0; index < 3; index += 1) {
    const [x, y] = [a?.[index] ?? 0, b?.[index] ?? 0];
    if (x !== y) return x > y;
  }
  return true;
}

/** The package that owns `file`: the nearest manifest above it that has a name. */
function owner(file: string): { name: string; version: string } | undefined {
  let directory = dirname(file);
  for (let depth = 0; depth < 12; depth += 1) {
    try {
      const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as {
        name?: unknown;
        version?: unknown;
      };
      if (typeof manifest.name === 'string') {
        return {
          name: manifest.name,
          version: typeof manifest.version === 'string' ? manifest.version : '',
        };
      }
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
    }
    directory = dirname(directory);
  }
  return undefined;
}

/**
 * The version of the `dompurify` package that owns `file`. Throws when `file` belongs to another package (Monaco's
 * vendored copy is a file of monaco-editor) or the package is not a plain version of at least {@link MINIMUM_DOMPURIFY}.
 */
function packageVersion(file: string): string {
  const package_ = owner(file);
  if (package_?.name !== 'dompurify') {
    throw new Error(
      `A DOMPurify outside the dompurify package must not be part of the console: ${file} (owner: ${package_?.name ?? 'none'}). ` +
        "Monaco's vendored copy has to be redirected to the package (apps/web/vite.monaco-dompurify.ts, ADR 0038).",
    );
  }
  if (
    !/^\d+\.\d+\.\d+$/u.test(package_.version) ||
    !isNewEnough(package_.version, MINIMUM_DOMPURIFY)
  ) {
    throw new Error(`dompurify ${package_.version} is older than ${MINIMUM_DOMPURIFY}.`);
  }
  return package_.version;
}

// A module of a dependency in a directory (or a file) named dompurify, below the last node_modules of its path. The
// checkout's own path is not matched, whatever it is called.
const DOMPURIFY_MODULE = /(?:^|\/)dompurify(?:@[^/]*)?(?:\/|\.[cm]?js$)/iu;

/** The path of `id` below its last node_modules, or undefined for the checkout's own files. */
function dependencyPath(id: string): string | undefined {
  const path = bare(id);
  const at = path.lastIndexOf('/node_modules/');
  return at >= 0 ? path.slice(at + '/node_modules/'.length) : undefined;
}

// Of monaco-editor only the ES modules (`esm/`) are used. Its prebuilt bundles (`min/`, `dev/`) carry their own
// DOMPurify 3.4.8 in chunks whose names do not say so, and the redirect does not reach them.
const MONACO_PREBUILT = /^monaco-editor\/(?!esm\/)/u;

function checkModule(id: string): void {
  const below = dependencyPath(id);
  if (below === undefined) return;
  if (MONACO_PREBUILT.test(below)) {
    throw new Error(
      `Only the ES modules of monaco-editor may be loaded, not its prebuilt bundles: ${bare(id)}. ` +
        'They carry their own DOMPurify, which the redirect does not reach (apps/web/vite.monaco-dompurify.ts, ADR 0038).',
    );
  }
  if (DOMPURIFY_MODULE.test(below)) packageVersion(bare(id));
}

/** Counts the DOMPurify copies in `files` (chunks and assets by name; source maps hold sources, not code). */
function inspect(files: Iterable<[string, string]>, version: string, where: string): void {
  let copies = 0;
  const versions: string[] = [];
  for (const [name, code] of files) {
    if (name.endsWith('.map')) continue;
    copies += code.split(MARKER).length - 1;
    versions.push(...dompurifyVersions(code));
  }
  if (copies !== 1 || versions.length !== 1 || versions[0] !== version) {
    throw new Error(
      `Expected one DOMPurify ${version} in ${where}, found ${String(copies)} sanitizer(s) and versions [${versions.join(', ')}].`,
    );
  }
}

function* filesBelow(directory: string): Generator<[string, string]> {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* filesBelow(path);
    else if (entry.isFile()) yield [path, readFileSync(path).toString('latin1')];
  }
}

/**
 * `redirect` sends the one import of the vendored DOMPurify to the `dompurify` package that monaco-editor depends on
 * (the pnpm override). It belongs in `plugins` (build and dev server) and in `optimizeDeps.rolldownOptions.plugins`
 * (the dev dependency optimizer, which does not run the plugins of the config). The importer must be Monaco's own file,
 * so nothing else is rewritten. It also refuses to load any DOMPurify module of a dependency that is not a file of the
 * `dompurify` package at least {@link MINIMUM_DOMPURIFY}: another importer of the vendored file, or a renamed importer,
 * fails in the dev server and its optimizer as it does in the build, instead of bringing the old copy in silently.
 * Of monaco-editor only the ES modules (`esm/`) may be loaded; its prebuilt bundles (`min/`, `dev/`) carry their own
 * DOMPurify in chunks that do not say so.
 *
 * `guard` fails the build unless the final output holds exactly one DOMPurify, from that package, whose version is the
 * one of the resolved package and at least {@link MINIMUM_DOMPURIFY}. The exact version is pinned by the pnpm override
 * and the frozen lockfile, not here. The output is inspected as bundled (chunks and assets, whatever their names) and,
 * for a written build, as files on disk, which includes what Vite copies from `public/`. It also fails when the
 * redirect never found its import.
 */
export function monacoDompurify(): { redirect: Plugin; guard: Plugin } {
  let redirected: string | undefined;
  let shipped: string | undefined;

  const redirect: Plugin = {
    name: 'swellwright-monaco-dompurify-redirect',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (source !== VENDORED_IMPORT || !importer || !bare(importer).endsWith(MONACO_IMPORTER)) {
        return null;
      }
      const resolved = await this.resolve('dompurify', importer, { ...options, skipSelf: true });
      if (!resolved || resolved.external) {
        throw new Error('Cannot resolve the dompurify package from monaco-editor.');
      }
      redirected = bare(resolved.id);
      return resolved;
    },
    load(id) {
      checkModule(id);
      return null;
    },
  };

  const guard: Plugin = {
    name: 'swellwright-monaco-dompurify-guard',
    apply: 'build',
    buildStart() {
      redirected = undefined;
      shipped = undefined;
    },
    generateBundle(_options, bundle) {
      if (!redirected) {
        throw new Error(
          `The import ${VENDORED_IMPORT} of ${MONACO_IMPORTER} was not found, so Monaco's own copy of DOMPurify may be ` +
            'part of the bundle. Review the Monaco upgrade and the redirect in apps/web/vite.monaco-dompurify.ts.',
        );
      }
      const version = packageVersion(redirected);
      shipped = version;

      // By module: no file of a dependency directory named dompurify (or dompurify@version, the pnpm store) is part of
      // any chunk except the one the redirect resolved to.
      const modules = new Set<string>();
      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk') continue;
        for (const id of Object.keys(output.modules)) {
          const below = dependencyPath(id);
          if (
            below !== undefined &&
            (DOMPURIFY_MODULE.test(below) || MONACO_PREBUILT.test(below))
          ) {
            modules.add(bare(id));
          }
        }
      }
      if (modules.size !== 1 || !modules.has(redirected)) {
        throw new Error(
          `Expected only ${redirected} as DOMPurify in the bundle, found: ${[...modules].join(', ') || 'none'}.`,
        );
      }

      // By content, over every chunk and asset whatever its name or extension (.js, .mjs, workers, static files), so
      // that a copy under another name does not pass.
      inspect(
        Object.entries(bundle).map(([file, output]): [string, string] => [
          file,
          output.type === 'chunk'
            ? output.code
            : typeof output.source === 'string'
              ? output.source
              : Buffer.from(output.source).toString('latin1'),
        ]),
        version,
        'the bundle',
      );
    },
    // The files as written, which is the final output: Vite also copies `public/` there, outside the bundle above.
    writeBundle(options) {
      if (options.dir && shipped) {
        inspect(
          filesBelow(options.dir),
          shipped,
          `the output directory ${normalizePath(options.dir)}`,
        );
      }
    },
  };

  return { redirect, guard };
}
