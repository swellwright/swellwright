import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

import { monacoDompurify } from './vite.monaco-dompurify.js';

function readFontLicense(root: string, input: string): Buffer {
  let source: Buffer;
  try {
    source = readFileSync(join(root, input));
  } catch (cause) {
    throw new Error(`Cannot read required font license: ${input}`, { cause });
  }
  if (!source.toString('utf8').trim()) {
    throw new Error(`Required font license is empty: ${input}`);
  }
  return source;
}

function fontNotices(): Plugin {
  let root: string;
  return {
    name: 'swellwright-font-notices',
    apply: 'build',
    configResolved(config) {
      root = config.root;
    },
    buildStart() {
      const licenses = [
        ['@fontsource/fira-mono/LICENSE', 'fira-mono.txt'],
        ['@fontsource/montserrat/LICENSE', 'montserrat.txt'],
        ['@fontsource/unbounded/LICENSE', 'unbounded.txt'],
        ['country-flag-emoji-polyfill/LICENSE.md', 'country-flag-emoji-polyfill.md'],
      ] as const;
      for (const [input, name] of licenses) {
        this.emitFile({
          type: 'asset',
          fileName: `licenses/${name}`,
          source: readFontLicense(root, `node_modules/${input}`),
        });
      }
      this.emitFile({
        type: 'asset',
        fileName: 'licenses/twemoji-country-flags.txt',
        source: [
          'Twemoji Country Flags',
          'Emoji art copyright Twitter, Inc. and other contributors.',
          'Source: https://github.com/twitter/twemoji',
          'Creative Commons Attribution 4.0 International: https://creativecommons.org/licenses/by/4.0/legalcode',
          'TalkJS packaged a subset of Twemoji Mozilla (https://github.com/mozilla/twemoji-colr)',
          'as the Twemoji Country Flags font. Swellwright redistributes the packaged font',
          'without further modification.',
          '',
        ].join('\n'),
      });

      // Monaco 0.56.0 ships this exact font from @vscode/codicons 0.0.46-21.
      // Re-establish its license and attribution before accepting different bytes.
      const codicon = readFileSync(
        join(
          root,
          'node_modules/monaco-editor/esm/vs/base/browser/ui/codicons/codicon/codicon.ttf',
        ),
      );
      if (
        createHash('sha256').update(codicon).digest('hex') !==
        'cc2472e239e17062e7760af87f8f5997720cc0d94aa014a615c418baaf6333a8'
      ) {
        throw new Error('Codicon font SHA-256 changed; verify its license and attribution.');
      }
      this.emitFile({
        type: 'asset',
        fileName: 'licenses/codicon-cc-by-4.0.txt',
        source: readFontLicense(root, 'licenses/codicon-cc-by-4.0.txt'),
      });
      this.emitFile({
        type: 'asset',
        fileName: 'licenses/codicon-attribution.txt',
        source: [
          'Codicon — The icon font for Visual Studio Code',
          'Microsoft Corporation and Codicons contributors.',
          'Source: https://github.com/microsoft/vscode-codicons',
          'Font: @vscode/codicons 0.0.46-21, dist/codicon.ttf, from monaco-editor 0.56.0.',
          'Creative Commons Attribution 4.0 International: https://creativecommons.org/licenses/by/4.0/legalcode',
          'See codicon-cc-by-4.0.txt for the license, including the disclaimer of warranties.',
          'Swellwright redistributes the font without modification.',
          '',
        ].join('\n'),
      });
    },
  };
}

/**
 * Reads `file` from the installed package `name` that owns the resolved module `entry`.
 * Some of these packages do not export their package.json, so the manifest is found by
 * walking up from the entry, never by relying on the pnpm store layout.
 */
function readPackageLicense(entry: string | undefined, name: string | undefined, file: string) {
  if (!entry || !name) throw new Error('Missing package entry for a required browser notice');
  let directory = dirname(entry);
  for (let depth = 0; depth < 8; depth += 1) {
    let owner: string | undefined;
    try {
      owner = (
        JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as { name?: string }
      ).name;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
    }
    if (owner === name) return readFileSync(join(directory, file));
    directory = dirname(directory);
  }
  throw new Error(`Cannot find the ${name} package above ${entry}: ${file} is required`);
}

function browserNotices(): Plugin {
  let root: string;
  return {
    name: 'swellwright-browser-notices',
    apply: 'build',
    configResolved(config) {
      root = config.root;
    },
    generateBundle() {
      const require = createRequire(join(root, 'package.json'));
      // Resolve from the importer that brings in the transition library, not from
      // the workspace root or from pnpm's store layout.
      const notificationsRequire = createRequire(require.resolve('@mantine/notifications'));
      const transitions = dirname(
        notificationsRequire.resolve('react-transition-group/package.json'),
      );
      const monaco = join(root, 'node_modules', 'monaco-editor');
      const reactRuntime = readFileSync(join(root, 'node_modules/react/LICENSE'));
      const fromReactDom = createRequire(require.resolve('react-dom'));
      const scheduler = dirname(fromReactDom.resolve('scheduler/package.json'));
      const reactDomLicense = readFileSync(join(root, 'node_modules/react-dom/LICENSE'));
      const schedulerLicense = readFileSync(join(scheduler, 'LICENSE'));
      if (!reactRuntime.toString('utf8').trim()) {
        throw new Error('Required browser notice is empty: react-runtime-mit.txt');
      }
      if (!reactRuntime.equals(reactDomLicense) || !reactRuntime.equals(schedulerLicense)) {
        throw new Error('The React runtime license texts differ; review their notices separately.');
      }
      this.emitFile({
        type: 'asset',
        fileName: 'licenses/react-runtime-mit.txt',
        source: reactRuntime,
      });
      const reactQuery = require.resolve('@tanstack/react-query/package.json');
      const queryCore = createRequire(reactQuery).resolve('@tanstack/query-core/package.json');
      const queryLicense = readFileSync(join(dirname(reactQuery), 'LICENSE'));
      const coreLicense = readFileSync(join(dirname(queryCore), 'LICENSE'));
      if (!queryLicense.toString('utf8').trim()) {
        throw new Error('Required browser notice is empty: tanstack-query-mit.txt');
      }
      if (!queryLicense.equals(coreLicense)) {
        throw new Error(
          'The TanStack Query license texts differ; review their notices separately.',
        );
      }
      this.emitFile({
        type: 'asset',
        fileName: 'licenses/tanstack-query-mit.txt',
        source: queryLicense,
      });
      const mantineLicense = readFileSync(join(root, 'node_modules/@mantine/core/LICENSE'));
      const nprogressRequire = createRequire(require.resolve('@mantine/nprogress'));
      // The pinned store exports its cjs/index.cjs entry, not package.json.
      // Resolve it from both importers in case they get different installed copies.
      const mantineLicenses = [
        ...['code-highlight', 'dates', 'hooks', 'modals', 'notifications', 'nprogress'].map(
          (name) => join(root, 'node_modules', '@mantine', name, 'LICENSE'),
        ),
        ...[notificationsRequire, nprogressRequire].map((importer) =>
          join(dirname(importer.resolve('@mantine/store')), '..', 'LICENSE'),
        ),
      ];
      if (!mantineLicense.toString('utf8').trim()) {
        throw new Error('Required browser notice is empty: mantine-mit.txt');
      }
      if (mantineLicenses.some((input) => !mantineLicense.equals(readFileSync(input)))) {
        throw new Error('The Mantine license texts differ; review their notices separately.');
      }
      this.emitFile({
        type: 'asset',
        fileName: 'licenses/mantine-mit.txt',
        source: mantineLicense,
      });
      // motion imports framer-motion, which imports motion-dom and motion-utils; motion-dom
      // imports motion-utils as well. Follow that chain from the real importer and ship the
      // shared text only when all four copies (motion-utils by both paths) are identical.
      const motionEntry = require.resolve('motion/react');
      const frameEntry = createRequire(motionEntry).resolve('framer-motion');
      const domEntry = createRequire(frameEntry).resolve('motion-dom');
      const motionLicenses = [
        [motionEntry, 'motion'],
        [domEntry, 'motion-dom'],
        [createRequire(frameEntry).resolve('motion-utils'), 'motion-utils'],
        [createRequire(domEntry).resolve('motion-utils'), 'motion-utils'],
      ].map(([entry, name]) => readPackageLicense(entry, name, 'LICENSE.md'));
      const motionLicense = motionLicenses[0];
      if (!motionLicense?.toString('utf8').trim()) {
        throw new Error('Required browser notice is empty: motion-mit.txt');
      }
      if (motionLicenses.some((text) => !motionLicense.equals(text))) {
        throw new Error('The Motion license texts differ; review their notices separately.');
      }
      this.emitFile({
        type: 'asset',
        fileName: 'licenses/motion-mit.txt',
        source: motionLicense,
      });
      const frameLicense = readPackageLicense(frameEntry, 'framer-motion', 'LICENSE.md');
      if (!frameLicense.toString('utf8').trim()) {
        throw new Error('Required browser notice is empty: framer-motion-mit.txt');
      }
      this.emitFile({
        type: 'asset',
        fileName: 'licenses/framer-motion-mit.txt',
        source: frameLicense,
      });
      // @mantine/core imports @floating-ui/react, which imports react-dom and utils;
      // react-dom imports dom, dom imports core, and dom, core and react import utils.
      // Follow that chain from the real importer and ship the shared text only when all
      // seven resolved copies (utils by its three importers) are identical.
      const floatingReact = createRequire(require.resolve('@mantine/core')).resolve(
        '@floating-ui/react',
      );
      const fromFloatingReact = createRequire(floatingReact);
      const floatingReactDom = fromFloatingReact.resolve('@floating-ui/react-dom');
      const floatingDom = createRequire(floatingReactDom).resolve('@floating-ui/dom');
      const floatingCore = createRequire(floatingDom).resolve('@floating-ui/core');
      const floatingLicenses = [
        [floatingReact, '@floating-ui/react'],
        [floatingReactDom, '@floating-ui/react-dom'],
        [floatingDom, '@floating-ui/dom'],
        [floatingCore, '@floating-ui/core'],
        ...[fromFloatingReact, createRequire(floatingDom), createRequire(floatingCore)].map(
          (from) => [from.resolve('@floating-ui/utils'), '@floating-ui/utils'],
        ),
      ].map(([entry, name]) => readPackageLicense(entry, name, 'LICENSE'));
      const floatingLicense = floatingLicenses[0];
      if (!floatingLicense?.toString('utf8').trim()) {
        throw new Error('Required browser notice is empty: floating-ui-mit.txt');
      }
      if (floatingLicenses.some((text) => !floatingLicense.equals(text))) {
        throw new Error('The Floating UI license texts differ; review their notices separately.');
      }
      this.emitFile({
        type: 'asset',
        fileName: 'licenses/floating-ui-mit.txt',
        source: floatingLicense,
      });
      // monaco-editor declares dompurify (MPL-2.0 OR Apache-2.0), and the bundle holds that package's copy (the build
      // redirect and guard of vite.monaco-dompurify.ts, ADR 0038). The package ships a text for each license of the
      // choice: both are shipped as they are, without choosing between them.
      const dompurifyEntry = createRequire(realpathSync(join(monaco, 'package.json'))).resolve(
        'dompurify',
      );
      for (const [file, name] of [
        ['LICENSE', 'dompurify-apache-2.0.txt'],
        ['LICENSE-MPL', 'dompurify-mpl-2.0.txt'],
      ] as const) {
        const source = readPackageLicense(dompurifyEntry, 'dompurify', file);
        if (!source.toString('utf8').trim()) {
          throw new Error(`Required browser notice is empty: ${name}`);
        }
        this.emitFile({ type: 'asset', fileName: `licenses/${name}`, source });
      }
      const notices = [
        [join(monaco, 'LICENSE'), 'monaco-editor-mit.txt'],
        [join(monaco, 'ThirdPartyNotices.txt'), 'monaco-editor-third-party-notices.txt'],
        [join(transitions, 'LICENSE'), 'react-transition-group-bsd-3-clause.txt'],
        [join(root, 'node_modules/@tabler/icons-react/LICENSE'), 'tabler-icons-react-mit.txt'],
        [join(root, 'node_modules/dayjs/LICENSE'), 'dayjs-mit.txt'],
        [join(root, 'node_modules/react-icons/LICENSE'), 'react-icons-mit.txt'],
        [join(root, 'node_modules/react-router/LICENSE.md'), 'react-router-mit.txt'],
        // Both are direct dependencies of the application with their own MIT texts.
        [join(root, 'node_modules/i18next/LICENSE'), 'i18next-mit.txt'],
        [join(root, 'node_modules/react-i18next/LICENSE'), 'react-i18next-mit.txt'],
        // react-icons 5.7.0 bundles Heroicons v1 (hi) and Phosphor (pi) from the upstream commits named in
        // its generator; their license texts are not in the package. The Tabler set (tb) has the same text
        // as tabler-icons-react-mit.txt.
        [join(root, 'licenses/heroicons-v1-mit.txt'), 'heroicons-v1-mit.txt'],
        [join(root, 'licenses/phosphor-icons-mit.txt'), 'phosphor-icons-mit.txt'],
      ] as const;
      for (const [input, name] of notices) {
        const source = readFileSync(input);
        if (!source.toString('utf8').trim()) {
          throw new Error(`Required browser notice is empty: ${name}`);
        }
        this.emitFile({ type: 'asset', fileName: `licenses/${name}`, source });
      }
    },
  };
}

const dompurify = monacoDompurify();

export default defineConfig({
  plugins: [dompurify.redirect, dompurify.guard, react(), fontNotices(), browserNotices()],
  // The dev server pre-bundles Monaco with its own plugins, so the redirect is given to it as well.
  optimizeDeps: { rolldownOptions: { plugins: [dompurify.redirect] } },
  server: {
    host: '127.0.0.1',
    port: 5173,
    // In development the API runs on its own port; the browser only talks to this origin.
    proxy: {
      '/api': { target: process.env['SW_DEV_API'] ?? 'http://127.0.0.1:3000', changeOrigin: false },
    },
  },
  build: { sourcemap: true },
});
