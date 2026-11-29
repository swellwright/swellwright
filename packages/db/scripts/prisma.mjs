// Runs the Prisma CLI for this package.
//
// The schema engine (the native binary behind `migrate`) is not installed by a lifecycle script: the CLI
// downloads it on first use, so `pnpm install --ignore-scripts` does not cover it. Before any command that
// can run the binary, this wrapper compares it with the checksum pinned in engine-checksums.json (ADR 0013).
// `generate`, `validate` and `format` do not execute the binary and run without the check.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { findEngineFile } from './prisma-engine.mjs';

const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const requireFromPackage = createRequire(join(packageDir, 'package.json'));
const cliPath = requireFromPackage.resolve('prisma/build/index.js');
const requireFromCli = createRequire(requireFromPackage.resolve('prisma/package.json'));
const enginesPackage = requireFromCli.resolve('@prisma/engines/package.json');
const enginesDir = dirname(enginesPackage);
const requireFromEngines = createRequire(enginesPackage);
const { getBinaryTargetForCurrentPlatform } = requireFromEngines('@prisma/get-platform');

const OFFLINE_COMMANDS = new Set(['generate', 'validate', 'format']);

function fail(message) {
  console.error(`prisma wrapper: ${message}`);
  process.exit(1);
}

function runCli(args, verifiedEngine) {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: packageDir,
    stdio: 'inherit',
    ...(verifiedEngine
      ? { env: { ...process.env, PRISMA_SCHEMA_ENGINE_BINARY: verifiedEngine } }
      : {}),
  });
  return result.status ?? 1;
}

/** The engine commit the installed Prisma packages were built against. */
function installedEngineHash() {
  const versionPackage = createRequire(enginesPackage).resolve(
    '@prisma/engines-version/package.json',
  );
  const version = JSON.parse(readFileSync(versionPackage, 'utf8')).version;
  return String(version).split('.').at(-1);
}

async function verifyEngine() {
  const pins = JSON.parse(readFileSync(join(packageDir, 'engine-checksums.json'), 'utf8'));
  const installed = installedEngineHash();
  if (installed !== pins.engine) {
    fail(
      `the installed Prisma uses engine ${installed} but engine-checksums.json pins ${pins.engine}. ` +
        'After upgrading Prisma, pin the new binaries (see packages/db/README.md).',
    );
  }

  const platform = await getBinaryTargetForCurrentPlatform();
  let file = findEngineFile(enginesDir, platform);
  if (!file && process.env.SW_PRISMA_ENGINE_PREINSTALLED === '1') {
    fail('the preinstalled schema engine is missing.');
  }
  if (!file) {
    // `generate` makes the CLI fetch the engine without running it.
    const code = runCli(['generate']);
    if (code !== 0) {
      process.exit(code);
    }
    file = findEngineFile(enginesDir, platform);
  }
  if (!file) {
    fail('the schema engine is missing after download.');
  }

  const actual = createHash('sha256').update(readFileSync(file)).digest('hex');
  const expected = pins.sha256[platform];
  if (expected === undefined) {
    if (process.env.CI || process.env.SW_ALLOW_UNPINNED_PRISMA_ENGINE !== '1') {
      fail(
        `no pinned checksum for the platform "${platform}" (sha256 ${actual}). Pin it after verifying it, ` +
          'or set SW_ALLOW_UNPINNED_PRISMA_ENGINE=1 for a local run outside CI.',
      );
    }
    console.warn(`prisma wrapper: platform "${platform}" is not pinned, continuing (local run).`);
    return file;
  }
  if (actual !== expected) {
    rmSync(file, { force: true });
    fail(
      `the schema engine for "${platform}" does not match the pinned checksum ` +
        `(expected ${expected}, got ${actual}). The file was removed.`,
    );
  }
  return file;
}

if (
  process.env.PRISMA_SCHEMA_ENGINE_BINARY !== undefined ||
  process.env.PRISMA_MIGRATION_ENGINE_BINARY !== undefined
) {
  fail('A schema engine override is set. Unset it to use the verified engine.');
}
const args = process.argv.slice(2);
if (args.length === 0) {
  fail('usage: node scripts/prisma.mjs <prisma command and arguments>');
}
if (args[0] === '--verify-engine') {
  // Fetches the engine if it is missing and checks it against the pinned checksum, without a database. The
  // migration image runs this while it is built, so that the container never downloads anything (ADR 0019).
  await verifyEngine();
  console.log('prisma wrapper: the schema engine matches the pinned checksum.');
  process.exit(0);
}
if (!OFFLINE_COMMANDS.has(args[0])) {
  // Without a datasource Prisma 7 prints nothing and exits 0 for some commands, which would pass a check
  // that did not run.
  if (!process.env.SW_DATABASE_URL) {
    fail('SW_DATABASE_URL is not set.');
  }
  process.exit(runCli(args, await verifyEngine()));
}
process.exit(runCli(args));
