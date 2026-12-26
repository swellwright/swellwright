import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { build, createServer, normalizePath, optimizeDeps, resolveConfig, type Plugin } from 'vite';

import { dompurifyVersions, MINIMUM_DOMPURIFY, monacoDompurify } from '../vite.monaco-dompurify.js';

const web = fileURLToPath(new URL('../../', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'sw-dompurify-'));
after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const importerPath = 'node_modules/monaco-editor/esm/vs/base/browser/domSanitize.js';

/** A stand-in for one DOMPurify copy: the shapes the guard recognises, and a version. */
const copy = (version: string) =>
  [
    'const DOMPurify = () => DOMPurify;',
    `DOMPurify.version = '${version}';`,
    'DOMPurify.removed = [];',
    'DOMPurify.sanitize = (dirty) => {',
    "  if (typeof dirty !== 'string') throw new Error('dirty is not a string, aborting');",
    '  return dirty;',
    '};',
    'export default DOMPurify;',
    '',
  ].join('\n');

interface Fixture {
  /** Version of the `dompurify` package that monaco-editor declares (the pnpm override). */
  packageVersion?: string;
  /** Where Monaco's sanitizer module lives; the real path unless a test renames it. */
  importer?: string;
  /** Extra files, by path under the fixture root. */
  extra?: Record<string, string>;
  /** The entry module. */
  entry?: string;
}

let counter = 0;
function fixture(options: Fixture = {}): string {
  counter += 1;
  const root = join(scratch, `case-${String(counter)}`);
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  const importer = options.importer ?? importerPath;
  write(
    importer,
    "import purify from './dompurify/dompurify.js';\nexport const clean = (text) => purify.sanitize(text);\n",
  );
  write(join(dirname(importer), 'dompurify/dompurify.js').replaceAll('\\', '/'), copy('3.4.8'));
  write('node_modules/monaco-editor/package.json', '{"name":"monaco-editor","version":"0.56.0"}');
  write(
    'node_modules/dompurify/package.json',
    JSON.stringify({
      name: 'dompurify',
      version: options.packageVersion ?? '3.5.0',
      exports: { '.': { import: './dist/purify.es.mjs' } },
    }),
  );
  write('node_modules/dompurify/dist/purify.es.mjs', copy(options.packageVersion ?? '3.5.0'));
  write(
    'entry.js',
    options.entry ?? `import { clean } from './${importer}';\nconsole.log(clean('<b>x</b>'));\n`,
  );
  for (const [path, content] of Object.entries(options.extra ?? {})) write(path, content);
  return root;
}

interface BundleOptions {
  /** Write the build to `out/` below the root (and copy `public/`), as `vite build` does. */
  write?: boolean;
  /** Names of the chunks, to show that the extension of an output does not matter. */
  chunkNames?: string;
}

async function bundle(
  root: string,
  plugins: Plugin[],
  options: BundleOptions = {},
): Promise<string> {
  const result = await build({
    root,
    configFile: false,
    envDir: false,
    logLevel: 'silent',
    plugins,
    build: {
      write: options.write ?? false,
      outDir: join(root, 'out'),
      emptyOutDir: true,
      minify: false,
      rolldownOptions: {
        input: join(root, 'entry.js'),
        ...(options.chunkNames ? { output: { chunkFileNames: options.chunkNames } } : {}),
      },
    },
  });
  const outputs = (Array.isArray(result) ? result : [result]).flatMap((one) =>
    'output' in one ? one.output : [],
  );
  return outputs.map((output) => ('code' in output ? output.code : '')).join('\n');
}

describe('the DOMPurify of the browser bundle (synthetic Monaco)', () => {
  it('redirects the vendored import to the package and keeps only that copy', async () => {
    const { redirect, guard } = monacoDompurify();
    const code = await bundle(fixture(), [redirect, guard]);
    assert.deepEqual(dompurifyVersions(code), ['3.5.0']);
    assert.ok(!code.includes('3.4.8'));
  });

  it('fails when nothing redirects the vendored copy (the old configuration)', async () => {
    const { guard } = monacoDompurify();
    await assert.rejects(bundle(fixture(), [guard]), /was not found|Expected only/u);
  });

  it('fails closed when the expected import is gone: Monaco renamed the sanitizer module', async () => {
    const { redirect, guard } = monacoDompurify();
    const root = fixture({
      importer: 'node_modules/monaco-editor/esm/vs/base/browser/sanitizer.js',
    });
    // The renamed importer still imports the vendored file: loading it is refused (the guard alone says it was not found).
    await assert.rejects(bundle(root, [redirect, guard]), /outside the dompurify package/u);
    const { guard: alone } = monacoDompurify();
    await assert.rejects(bundle(root, [alone]), /was not found/u);
  });

  it('fails closed when the entry no longer reaches the sanitizer at all', async () => {
    const { redirect, guard } = monacoDompurify();
    const root = fixture({ entry: "console.log('no editor');\n" });
    await assert.rejects(bundle(root, [redirect, guard]), /was not found/u);
  });

  it('fails when the package is older than the minimum', async () => {
    const { redirect, guard } = monacoDompurify();
    const root = fixture({ packageVersion: '3.4.18' });
    await assert.rejects(
      bundle(root, [redirect, guard]),
      new RegExp(`older than ${MINIMUM_DOMPURIFY}`, 'u'),
    );
  });

  it('fails when another importer still pulls the vendored file in', async () => {
    const { redirect, guard } = monacoDompurify();
    const root = fixture({
      entry:
        `import { clean } from './${importerPath}';\n` +
        "import other from './node_modules/monaco-editor/esm/vs/base/browser/dompurify/dompurify.js';\n" +
        "console.log(clean('x'), other);\n",
    });
    await assert.rejects(
      bundle(root, [redirect, guard]),
      /DOMPurify outside the dompurify package must not be part of the console/u,
    );
  });

  it('fails when a second copy sits under another name', async () => {
    const { redirect, guard } = monacoDompurify();
    const root = fixture({
      entry:
        `import { clean } from './${importerPath}';\n` +
        "import hidden from './node_modules/other/sanitizer-copy.js';\n" +
        "console.log(clean('x'), hidden);\n",
      extra: { 'node_modules/other/sanitizer-copy.js': copy('3.4.8') },
    });
    await assert.rejects(bundle(root, [redirect, guard]), /Expected one DOMPurify 3\.5\.0/u);
  });

  it('inspects chunks whatever their extension: a copy in an .mjs chunk is found', async () => {
    const { redirect, guard } = monacoDompurify();
    const root = fixture({
      entry:
        `import { clean } from './${importerPath}';\n` +
        "const hidden = await import('./node_modules/other/sanitizer-copy.js');\n" +
        "console.log(clean('x'), hidden);\n",
      extra: { 'node_modules/other/sanitizer-copy.js': copy('3.4.8') },
    });
    await assert.rejects(
      bundle(root, [redirect, guard], { chunkNames: 'assets/[name]-[hash].mjs' }),
      /Expected one DOMPurify 3\.5\.0 in the bundle, found 2 sanitizer/u,
    );
  });

  it('inspects emitted assets whatever their extension: an untouched vendored copy as .mjs is found', async () => {
    const { redirect, guard } = monacoDompurify();
    const emitted: Plugin = {
      name: 'emits-the-old-copy',
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: 'assets/purify-old.mjs', source: copy('3.4.8') });
      },
    };
    await assert.rejects(
      bundle(fixture(), [redirect, emitted, guard]),
      /Expected one DOMPurify 3\.5\.0 in the bundle, found 2 sanitizer/u,
    );
  });

  it('inspects the written output, including files that Vite copies from public/', async () => {
    const { redirect, guard } = monacoDompurify();
    const clean = fixture({ extra: { 'public/favicon.svg': '<svg/>' } });
    await bundle(clean, [redirect, guard], { write: true });
    const { redirect: again, guard: guardAgain } = monacoDompurify();
    const root = fixture({ extra: { 'public/vendor/purify-old.mjs': copy('3.4.8') } });
    await assert.rejects(
      bundle(root, [again, guardAgain], { write: true }),
      /Expected one DOMPurify 3\.5\.0 in the output directory .*found 2 sanitizer/u,
    );
  });

  it('refuses to load a vendored DOMPurify even without the guard (dev server and optimizer)', async () => {
    const { redirect } = monacoDompurify();
    const root = fixture({
      entry:
        `import { clean } from './${importerPath}';\n` +
        "import other from './node_modules/monaco-editor/esm/vs/base/browser/dompurify/dompurify.js';\n" +
        "console.log(clean('x'), other);\n",
    });
    await assert.rejects(bundle(root, [redirect]), /outside the dompurify package/u);
  });

  it('rewrites no other import of the same relative path', async () => {
    const { redirect } = monacoDompurify();
    const root = fixture({
      entry: "import x from './elsewhere/main.js';\nconsole.log(x);\n",
      extra: {
        'elsewhere/main.js': "import p from './dompurify/dompurify.js';\nexport default p;\n",
        'elsewhere/dompurify/dompurify.js': copy('3.4.8'),
      },
    });
    const code = await bundle(root, [redirect]);
    assert.deepEqual(dompurifyVersions(code), ['3.4.8']);
  });
});

const monacoEntry = '\0swellwright:monaco-entry';
/** Monaco's vendored DOMPurify as another importer would name it, through the package export map. */
const vendoredSpecifier = 'monaco-editor/base/browser/dompurify/dompurify';

/** The part of the console that loads Monaco with hovers and markdown, without the application around it. */
function monacoOnly(extra = ''): Plugin {
  return {
    name: 'monaco-only-entry',
    resolveId: (source) => (source === monacoEntry ? monacoEntry : null),
    load: (id) =>
      id === monacoEntry
        ? `import 'monaco-editor/editor';\nimport 'monaco-editor/features/register.all';\n${extra}`
        : null,
  };
}

async function realBundle(plugins: Plugin[], extra = ''): Promise<string> {
  const result = await build({
    root: web,
    configFile: false,
    envDir: false,
    logLevel: 'silent',
    plugins: [monacoOnly(extra), ...plugins],
    build: { write: false, rolldownOptions: { input: monacoEntry } },
  });
  const outputs = (Array.isArray(result) ? result : [result]).flatMap((one) =>
    'output' in one ? one.output : [],
  );
  return outputs.map((output) => ('code' in output ? output.code : '')).join('\n');
}
/** The chunks of `min/vs` and `dev/vs` of the installed monaco-editor that hold a DOMPurify (named by hash). */
function prebuiltBundles(): string[] {
  const monaco = realpathSync(join(web, 'node_modules/monaco-editor'));
  const found = ['min', 'dev'].flatMap((tree) =>
    readdirSync(join(monaco, tree, 'vs'))
      .filter((name) => name.endsWith('.js'))
      .map((name) => join(monaco, tree, 'vs', name))
      .filter((file) => readFileSync(file, 'utf8').includes('dirty is not a string, aborting')),
  );
  assert.equal(found.length, 2, 'one chunk with DOMPurify in each of min/vs and dev/vs');
  return found;
}

/** The version of the `dompurify` package that monaco-editor resolves (the pnpm override), read from its manifest. */
function installedVersion(): string {
  const monaco = realpathSync(join(web, 'node_modules/monaco-editor'));
  const manifest = JSON.parse(
    readFileSync(join(monaco, '..', 'dompurify', 'package.json'), 'utf8'),
  ) as {
    version: string;
  };
  return manifest.version;
}

describe('the DOMPurify of the browser bundle (installed Monaco)', () => {
  it('is the reviewed 3.5.0 or newer', () => {
    const [major = 0, minor = 0] = installedVersion().split('.').map(Number);
    assert.ok(major > 3 || (major === 3 && minor >= 5), installedVersion());
  });

  it('is still imported by Monaco under the path that the redirect expects', () => {
    const monaco = realpathSync(join(web, 'node_modules/monaco-editor'));
    const source = readFileSync(join(monaco, 'esm/vs/base/browser/domSanitize.js'), 'utf8');
    // A Monaco upgrade that changes this import fails here and in the build guard: review it, do not just edit the test.
    assert.match(source, /from '\.\/dompurify\/dompurify\.js'/u);
  });

  it('ships exactly one DOMPurify, from the package, in the minified production bundle', async () => {
    const { redirect, guard } = monacoDompurify();
    const code = await realBundle([redirect, guard]);
    assert.deepEqual(dompurifyVersions(code), [installedVersion()]);
  });

  it('the same build without the redirect ships the vendored 3.4.8 and the guard refuses it', async () => {
    // The detector sees the vendored copy in the real minified output, so the guard above is not vacuous.
    assert.deepEqual(dompurifyVersions(await realBundle([])), ['3.4.8']);
    const { guard } = monacoDompurify();
    await assert.rejects(realBundle([guard]), /was not found|Expected only/u);
  });

  it('refuses the prebuilt bundles of Monaco, which carry their own DOMPurify under other names', async () => {
    const { redirect } = monacoDompurify();
    for (const file of prebuiltBundles()) {
      assert.match(readFileSync(file, 'utf8'), /DOMPurify 3\.4\.8|dirty is not a string/u, file);
      await assert.rejects(
        realBundle([redirect], `import '${normalizePath(file)}';\n`),
        /Only the ES modules of monaco-editor may be loaded/u,
        file,
      );
    }
  });

  it('refuses a second importer of the vendored copy, with the redirect alone as in the dev server', async () => {
    const { redirect } = monacoDompurify();
    // Monaco's own importer is redirected; this other one is not, and its load is refused.
    await assert.rejects(
      realBundle([redirect], `import '${vendoredSpecifier}';\n`),
      /DOMPurify outside the dompurify package must not be part of the console/u,
    );
  });
});

/** Runs the dependency optimizer of the dev server over Monaco and returns the DOMPurify versions in its output. */
async function optimizedVersions(
  name: string,
  configFile: string | false,
  extraInclude: string[] = [],
): Promise<string[]> {
  const cacheDir = join(scratch, name);
  const config = await resolveConfig(
    {
      root: web,
      configFile,
      envDir: false,
      cacheDir,
      logLevel: 'silent',
      optimizeDeps: {
        noDiscovery: true,
        include: ['monaco-editor/editor', 'monaco-editor/features/register.all', ...extraInclude],
      },
    },
    'serve',
  );
  // Deprecated for application code (the dev server runs the optimizer by itself), but it is the one way to run exactly
  // that optimizer to completion without a listening server. If Vite removes it, this test must be rewritten, not deleted.
  // eslint-disable-next-line @typescript-eslint/no-deprecated
  await optimizeDeps(config, true);
  const deps = join(cacheDir, 'deps');
  return readdirSync(deps)
    .filter((file) => file.endsWith('.js'))
    .flatMap((file) => dompurifyVersions(readFileSync(join(deps, file), 'utf8')));
}

describe('the DOMPurify of the development server', () => {
  it('pre-bundles the redirected package with the configuration of the console', async () => {
    assert.deepEqual(await optimizedVersions('dev-console', join(web, 'vite.config.ts')), [
      installedVersion(),
    ]);
  });

  it('would pre-bundle the vendored 3.4.8 without the redirect in optimizeDeps', async () => {
    assert.deepEqual(await optimizedVersions('dev-plain', false), ['3.4.8']);
  });

  it('refuses a second importer of the vendored copy in the optimizer', async () => {
    await assert.rejects(
      optimizedVersions('dev-second', join(web, 'vite.config.ts'), [vendoredSpecifier]),
      /outside the dompurify package/u,
    );
  });

  it('redirects Monaco\u2019s importer and refuses the vendored file for any other, when serving', async () => {
    const server = await createServer({
      root: web,
      configFile: join(web, 'vite.config.ts'),
      envDir: false,
      cacheDir: join(scratch, 'dev-serve'),
      logLevel: 'silent',
      optimizeDeps: { noDiscovery: true, include: [] },
      server: { middlewareMode: true, ws: false, watch: null },
    });
    try {
      const container = server.environments.client.pluginContainer;
      const monaco = realpathSync(join(web, 'node_modules/monaco-editor'));
      const edge = './dompurify/dompurify.js';
      const own = await container.resolveId(
        edge,
        join(monaco, 'esm/vs/base/browser/domSanitize.js'),
      );
      assert.match(normalizePath(own?.id ?? ''), /\/dompurify\/dist\/purify\.es\.mjs(\?.*)?$/u);
      // A renamed importer is not redirected, and the vendored file it then resolves to is not loaded.
      const renamed = await container.resolveId(
        edge,
        join(monaco, 'esm/vs/base/browser/sanitize.js'),
      );
      assert.match(
        normalizePath(renamed?.id ?? ''),
        /\/browser\/dompurify\/dompurify\.js(\?.*)?$/u,
      );
      await assert.rejects(container.load(renamed?.id ?? ''), /outside the dompurify package/u);
      // The prebuilt bundles are refused as well, wherever they are requested from.
      for (const file of prebuiltBundles()) {
        await assert.rejects(container.load(normalizePath(file)), /prebuilt bundles/u, file);
      }
    } finally {
      await server.close();
    }
  });
});
