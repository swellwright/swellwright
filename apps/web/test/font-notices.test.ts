import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { build } from 'vite';

const web = fileURLToPath(new URL('../../', import.meta.url));
const codiconFont = 'monaco-editor/esm/vs/base/browser/ui/codicons/codicon/codicon.ttf';
const licenses = [
  ['@fontsource/fira-mono/LICENSE', 'fira-mono.txt', 'fira-mono'],
  ['@fontsource/montserrat/LICENSE', 'montserrat.txt', 'montserrat'],
  ['@fontsource/unbounded/LICENSE', 'unbounded.txt', 'unbounded'],
  [
    'country-flag-emoji-polyfill/LICENSE.md',
    'country-flag-emoji-polyfill.md',
    'TwemojiCountryFlags',
  ],
] as const;

it('ships the complete upstream license bytes with each bundled font family', () => {
  const assets = readdirSync(join(web, 'dist', 'assets'));
  for (const [input, name, font] of licenses) {
    const bundledFont = assets.find(
      (asset) => asset.startsWith(`${font}-`) && /\.woff2?$/u.test(asset),
    );
    assert.ok(bundledFont, `expected the production bundle to contain ${font}`);
    if (font === 'TwemojiCountryFlags') {
      assert.deepEqual(
        readFileSync(join(web, 'dist', 'assets', bundledFont)),
        readFileSync(
          join(web, 'node_modules', 'country-flag-emoji-polyfill', 'dist', `${font}.woff2`),
        ),
      );
    }
    const output = join(web, 'dist', 'licenses', name);
    assert.ok(existsSync(output), `production bundle is missing licenses/${name}`);
    assert.deepEqual(readFileSync(output), readFileSync(join(web, 'node_modules', input)), name);
  }
});

it('ships Twemoji credit, source, license and modification disclosure with the flag font', () => {
  const output = join(web, 'dist', 'licenses', 'twemoji-country-flags.txt');
  assert.ok(existsSync(output), 'production bundle is missing the Twemoji attribution');
  const text = readFileSync(output, 'utf8');
  assert.match(text, /Twitter, Inc\. and other contributors/u);
  assert.match(text, /https:\/\/github\.com\/twitter\/twemoji/u);
  assert.match(text, /https:\/\/creativecommons\.org\/licenses\/by\/4\.0\/legalcode/u);
  assert.match(text, /subset of Twemoji Mozilla/u);
  assert.match(text, /without further modification/u);
});

it('ships the verified Codicon font with its complete upstream license and attribution', () => {
  const assets = readdirSync(join(web, 'dist', 'assets'));
  const bundled = assets.find((asset) => /^codicon-.+\.ttf$/u.test(asset));
  assert.ok(bundled, 'expected the production bundle to contain Codicon');
  const font = readFileSync(join(web, 'dist', 'assets', bundled));
  assert.deepEqual(font, readFileSync(join(web, 'node_modules', codiconFont)));
  assert.equal(
    createHash('sha256').update(font).digest('hex'),
    'cc2472e239e17062e7760af87f8f5997720cc0d94aa014a615c418baaf6333a8',
  );

  const dir = join(web, 'dist', 'licenses');
  const legalCode = join(dir, 'codicon-cc-by-4.0.txt');
  assert.ok(existsSync(legalCode), 'production bundle is missing the Codicon license');
  assert.equal(
    createHash('sha256').update(readFileSync(legalCode)).digest('hex'),
    '365908f57123e0bef917eea24cef74e34756edcf532ca027091a7b2d4b74ac0d',
  );
  const credit = readFileSync(join(dir, 'codicon-attribution.txt'), 'utf8');
  assert.match(credit, /Microsoft Corporation and Codicons contributors/u);
  assert.match(credit, /https:\/\/github\.com\/microsoft\/vscode-codicons/u);
  assert.match(credit, /@vscode\/codicons 0\.0\.46-21/u);
  assert.match(credit, /https:\/\/creativecommons\.org\/licenses\/by\/4\.0\/legalcode/u);
  assert.match(credit, /without modification/u);
});

for (const problem of ['missing', 'empty'] as const) {
  it(`refuses to build when the flag package license is ${problem}`, async (t) => {
    const root = mkdtempSync(join(web, 'test-dist', 'font-notices-'));
    t.after(() => {
      rmSync(root, { recursive: true, force: true });
    });
    writeFileSync(join(root, 'index.html'), '<!doctype html><title>Build fixture</title>');
    for (const [input, , font] of licenses) {
      const target = join(root, 'node_modules', input);
      mkdirSync(dirname(target), { recursive: true });
      if (font !== 'TwemojiCountryFlags') {
        copyFileSync(join(web, 'node_modules', input), target);
      } else if (problem === 'empty') {
        writeFileSync(target, '\n');
      }
    }

    await assert.rejects(
      build({ root, configFile: join(web, 'vite.config.ts'), logLevel: 'silent' }),
      /country-flag-emoji-polyfill\/LICENSE\.md/u,
    );
    assert.ok(!existsSync(join(root, 'dist', 'index.html')), 'the failed build wrote a bundle');
  });
}

for (const problem of ['different font', 'missing license'] as const) {
  it(`refuses to bundle Codicon with a ${problem}`, async (t) => {
    const root = mkdtempSync(join(web, 'test-dist', 'font-notices-'));
    t.after(() => {
      rmSync(root, { recursive: true, force: true });
    });
    writeFileSync(join(root, 'index.html'), '<!doctype html><title>Build fixture</title>');
    for (const [input] of licenses) {
      const target = join(root, 'node_modules', input);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(web, 'node_modules', input), target);
    }
    const target = join(root, 'node_modules', codiconFont);
    mkdirSync(dirname(target), { recursive: true });
    if (problem === 'different font') {
      writeFileSync(target, 'Different font bytes');
    } else {
      copyFileSync(join(web, 'node_modules', codiconFont), target);
    }

    await assert.rejects(
      build({ root, configFile: join(web, 'vite.config.ts'), logLevel: 'silent' }),
      problem === 'different font' ? /Codicon font.*SHA-256/u : /codicon-cc-by-4\.0\.txt/u,
    );
    assert.ok(!existsSync(join(root, 'dist', 'index.html')), 'the failed build wrote a bundle');
  });
}
