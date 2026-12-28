// Who may name the trusted M4a sources (ADR 0057, Delivery slices 4b and 4c.1): the composition of the send and the look
// (`createM4aAdapters`), the two factories it composes (`openM4aSendScope`, `createM4aEmulatorAdapter`), the seal of
// an observation (`observation-seal`, `m4a-observation-issuer`, `m4aIssueObservation`, `m4aUnsealObservation`), the
// decisions of the executor's composition (`m4a-decisions`, `createM4aDecisions`), the seal of a receiver's
// acknowledgement of a revocation (`revocation-seal`, `m4a-revocation-issuer`, `m4aIssueRevocationAck`,
// `m4aUnsealRevocationAck`), the seal of the evidence of no effect of a lost attempt (slice 4c.2: `no-effect-seal`,
// `m4a-no-effect-issuer`, `m4aIssueNoEffect`, `m4aUnsealNoEffect`) and the receiver authority behind the emulator's own
// port (`m4aRevokerOf`). Read
// from the SOURCES of every package under `apps/` and `packages/` but their tests, as the compiler parses them: an
// import, a re-export, a dynamic import or a require of one of those modules by any path (a package entry, a relative
// path, a built file), and any mention of one of those names. Only the allowlist below may, and only what it lists;
// nothing in the product composes the adapters yet.
//
// This is a static check of the repository. Code in the process that deliberately evades it (an import whose
// specifier is computed at run time, a name built from parts) is outside the trust model, as is a writer that holds
// the runtime credentials of the database (ADR 0057, "Trust boundary").

import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

import ts from 'typescript';

/** The modules that are the trusted sources, by their file name without extension. */
const MODULES = new Set([
  'observation-seal',
  'm4a-observation-issuer',
  'revocation-seal',
  'm4a-revocation-issuer',
  'no-effect-seal',
  'm4a-no-effect-issuer',
  'm4a-adapters',
  'm4a-sender-adapter',
  'm4a-emulator-adapter',
  'm4a-executor',
  'm4a-decisions',
]);

/** The names of the factories, of the seals and of the receiver authority behind a port. */
const NAMES = new Set([
  'createM4aExecution',
  // The tests' reset of the process's one composition and its receiver authority: never in a product source.
  'm4aResetExecutionForTests',
  'createM4aAdapters',
  'openM4aSendScope',
  'createM4aEmulatorAdapter',
  'm4aIssueObservation',
  'm4aUnsealObservation',
  // Slice 4c.1: the seal of a receiver's acknowledgement of a revocation, the decisions of the composition, and the
  // revoker of the emulator behind its own port.
  'm4aIssueRevocationAck',
  'm4aUnsealRevocationAck',
  'createM4aDecisions',
  'm4aRevokerOf',
  // Slice 4c.2: the seal of the evidence of no effect of a lost attempt.
  'm4aIssueNoEffect',
  'm4aUnsealNoEffect',
]);

/** Who may refer to what, and why. A path is relative to the root of the repository. */
const ALLOWED: Readonly<Record<string, readonly string[]>> = {
  // The seal itself, and its one entry outside the engine's index.
  'packages/engine/src/m4a/observation-seal.ts': [
    'name:m4aIssueObservation',
    'name:m4aUnsealObservation',
  ],
  'packages/engine/src/m4a-observation-issuer.ts': [
    'module:observation-seal',
    'name:m4aIssueObservation',
  ],
  // The seal of an acknowledgement of a revocation, and its one entry outside the engine's index.
  'packages/engine/src/m4a/revocation-seal.ts': [
    'name:m4aIssueRevocationAck',
    'name:m4aUnsealRevocationAck',
  ],
  'packages/engine/src/m4a-revocation-issuer.ts': [
    'module:revocation-seal',
    'name:m4aIssueRevocationAck',
  ],
  // The seal of the evidence of no effect, and its one entry outside the engine's index (slice 4c.2).
  'packages/engine/src/m4a/no-effect-seal.ts': ['name:m4aIssueNoEffect', 'name:m4aUnsealNoEffect'],
  'packages/engine/src/m4a-no-effect-issuer.ts': ['module:no-effect-seal', 'name:m4aIssueNoEffect'],
  // The one writer of each checks its seal; the index exports the types of the sealed values only.
  'packages/engine/src/m4a/orchestration.ts': [
    'module:observation-seal',
    'name:m4aUnsealObservation',
    'module:revocation-seal',
    'name:m4aUnsealRevocationAck',
    'module:no-effect-seal',
    'name:m4aUnsealNoEffect',
  ],
  'packages/engine/src/index.ts': [
    'module:observation-seal',
    'module:revocation-seal',
    'module:no-effect-seal',
  ],
  // The shared contract of the stores seals its synthetic looks, acknowledgements and evidence of no effect; the product
  // never imports the engine's test helpers (`m4a-product-entries.test.ts`).
  'packages/engine/src/testing/m4a-orchestration-contract.ts': [
    'module:observation-seal',
    'name:m4aIssueObservation',
    'module:revocation-seal',
    'name:m4aIssueRevocationAck',
    'module:no-effect-seal',
    'name:m4aIssueNoEffect',
  ],
  // The emulator keeps the revoker behind its own port, and its entry exports the lookup.
  'packages/steps/src/emulator/receiver.ts': ['name:m4aRevokerOf'],
  'packages/steps/src/emulator/index.ts': ['name:m4aRevokerOf'],
  // The two adapters, and the one composition of them.
  'apps/api/src/m4a/m4a-emulator-adapter.ts': [
    'module:m4a-observation-issuer',
    'name:m4aIssueObservation',
    'name:createM4aEmulatorAdapter',
  ],
  'apps/api/src/m4a/m4a-sender-adapter.ts': ['name:openM4aSendScope'],
  'apps/api/src/m4a/m4a-adapters.ts': [
    'module:m4a-emulator-adapter',
    'module:m4a-sender-adapter',
    'name:createM4aEmulatorAdapter',
    'name:openM4aSendScope',
    'name:createM4aAdapters',
  ],
  // The executor (slice 4b.2) is the one composition over the adapters; no product source composes it yet (the
  // engine runner takes the port it builds, and no configuration builds one).
  'apps/api/src/m4a/m4a-executor.ts': [
    'module:m4a-adapters',
    'module:m4a-sender-adapter',
    'module:m4a-decisions',
    'name:createM4aAdapters',
    'name:createM4aDecisions',
    'name:createM4aExecution',
    'name:m4aResetExecutionForTests',
  ],
  // The decisions of that composition (slice 4c.1): the one product source that seals an acknowledgement, from the
  // answer of the revoker behind the composition's own port.
  'apps/api/src/m4a/m4a-decisions.ts': [
    'module:m4a-revocation-issuer',
    'name:m4aIssueRevocationAck',
    'name:m4aRevokerOf',
    'name:createM4aDecisions',
    // Slice 4c.2: the one product source that seals evidence of no effect, from the same receiver authority.
    'module:m4a-no-effect-issuer',
    'name:m4aIssueNoEffect',
  ],
};

const SOURCE = /\.(?:[cm]?[jt]s|tsx|jsx)$/u;
/** A test, or what only the tests use. */
const TEST = /\.test(?:\.support)?\.[cm]?[jt]sx?$/u;

/** The file name of a specifier without its directories and extension, or of its last segment for a package path. */
function moduleOf(specifier: string): string {
  const path = specifier.split(/[?#]/u)[0] ?? '';
  const last = path.split('/').pop() ?? '';
  return last.replace(/\.d\.[cm]?ts$/u, '').replace(/\.[cm]?[jt]sx?$/u, '');
}

/** What a source refers to of the trusted sources: `module:<name>` for a module, `name:<name>` for a name. */
function referencesOf(file: string, text: string): Set<string> {
  const found = new Set<string>();
  const kind = file.endsWith('x')
    ? ts.ScriptKind.TSX
    : /\.[cm]?js$/u.test(file)
      ? ts.ScriptKind.JS
      : ts.ScriptKind.TS;
  const specifier = (node: ts.Node | undefined): void => {
    if (node !== undefined && ts.isStringLiteralLike(node) && MODULES.has(moduleOf(node.text))) {
      found.add(`module:${moduleOf(node.text)}`);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      specifier(node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node)) {
      const reference = node.moduleReference;
      if (ts.isExternalModuleReference(reference)) specifier(reference.expression);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (
        callee.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(callee) && callee.text === 'require')
      ) {
        specifier(node.arguments[0]);
      }
    } else if (ts.isImportTypeNode(node)) {
      const argument = node.argument;
      if (ts.isLiteralTypeNode(argument)) specifier(argument.literal);
    } else if (ts.isIdentifier(node) && NAMES.has(node.text)) {
      found.add(`name:${node.text}`);
    } else if (
      ts.isStringLiteralLike(node) &&
      NAMES.has(node.text) &&
      !ts.isImportDeclaration(node.parent) &&
      !ts.isExportDeclaration(node.parent)
    ) {
      // `object['m4aIssueObservation']`: a name, written as a string.
      found.add(`name:${node.text}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind));
  return found;
}

/** Every source of every package under `apps/` and `packages/`, but the tests, built output and dependencies. */
async function sources(): Promise<Map<string, string>> {
  const root = new URL('../../../../', import.meta.url);
  const files = new Map<string, string>();
  const walk = async (dir: URL, path: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (['node_modules', 'dist', 'coverage', '.turbo'].includes(entry.name)) continue;
        await walk(new URL(`${entry.name}/`, dir), `${path}${entry.name}/`);
      } else if (SOURCE.test(entry.name) && !TEST.test(entry.name)) {
        files.set(`${path}${entry.name}`, await readFile(new URL(entry.name, dir), 'utf8'));
      }
    }
  };
  for (const top of ['apps', 'packages']) {
    await walk(new URL(`${top}/`, root), `${top}/`);
  }
  return files;
}

/** What is wrong with these sources, one line each. */
function violations(files: ReadonlyMap<string, string>): string[] {
  const found: string[] = [];
  for (const [file, text] of files) {
    const allowed = new Set(ALLOWED[file] ?? []);
    for (const reference of referencesOf(file, text)) {
      if (!allowed.has(reference)) {
        found.push(`${file} refers to ${reference}`);
      }
    }
  }
  return found.sort();
}

describe('who may name the trusted M4a sources', () => {
  it('is the allowlist only, in every source of apps/ and packages/, and every entry of it is still needed', async () => {
    const files = await sources();
    assert.ok(files.size > 300, String(files.size));
    assert.deepEqual(violations(files), []);
    for (const [file, references] of Object.entries(ALLOWED)) {
      const text = files.get(file);
      assert.ok(text !== undefined, `${file} is missing`);
      assert.deepEqual([...referencesOf(file, text)].sort(), [...references].sort(), file);
    }
  });

  it('sees a reference by any path, a re-export from another package and a use by name, and not a comment', () => {
    const of = (file: string, text: string) => violations(new Map([[file, text]]));
    for (const [file, text] of [
      // By the entry of the engine, by a relative path into its sources, by a built file.
      [
        'apps/api/src/runs/x.ts',
        "import { m4aIssueObservation } from '@swellwright/engine/m4a-observation-issuer';",
      ],
      [
        'packages/steps/src/m4a/x.ts',
        "import { m4aIssueObservation as s } from '../../../engine/src/m4a/observation-seal.js';",
      ],
      [
        'apps/api/src/runs/x.ts',
        "import * as seal from '@swellwright/engine/dist/m4a-observation-issuer.js';",
      ],
      ['apps/api/src/runs/x.ts', "const s = await import('../m4a/m4a-adapters.js');"],
      ['apps/api/src/runs/x.cjs', "const s = require('../m4a/m4a-sender-adapter.js');"],
      ['apps/api/src/runs/x.ts', "type S = typeof import('../m4a/m4a-emulator-adapter.js');"],
      [
        'apps/api/src/runs/x.ts',
        "import type { M4aSendScope } from '../m4a/m4a-sender-adapter.js';",
      ],
      // A re-export from another package, and what takes it from there.
      [
        'packages/steps/src/index.ts',
        "export * from '@swellwright/engine/m4a-observation-issuer';",
      ],
      [
        'packages/steps/src/index.ts',
        "export { m4aIssueObservation as issue } from '@swellwright/engine/m4a-observation-issuer';",
      ],
      ['apps/api/src/runs/x.ts', "import { m4aIssueObservation } from '@swellwright/steps';"],
      ['apps/api/src/runs/x.ts', 'const s = engine.createM4aAdapters;'],
      ['apps/api/src/runs/x.ts', "const s = engine['openM4aSendScope'];"],
      [
        'apps/web/src/x.tsx',
        'export const S = () => <div>{String(createM4aEmulatorAdapter)}</div>;',
      ],
      // The composition of the executor, from anywhere but its own module.
      [
        'apps/api/src/engine/engine-runner.ts',
        "import { createM4aExecution } from '../m4a/m4a-executor.js';",
      ],
      [
        'apps/api/src/app.module.ts',
        "import type { M4aExecutionDeps } from './m4a/m4a-executor.js';",
      ],
      // The tests' reset, from a product source.
      ['apps/api/src/engine/engine-runner.ts', 'executor.m4aResetExecutionForTests();'],
      // An allowed file, beyond what it is allowed.
      [
        'apps/api/src/m4a/m4a-executor.ts',
        "import { m4aIssueObservation } from '@swellwright/engine/m4a-observation-issuer';",
      ],
      [
        'apps/api/src/m4a/m4a-sender-adapter.ts',
        "import { m4aIssueObservation } from '@swellwright/engine/m4a-observation-issuer';",
      ],
      [
        'packages/engine/src/index.ts',
        "export { m4aIssueObservation } from './m4a/observation-seal.js';",
      ],
      // The seal of an acknowledgement of a revocation, the decisions and the revoker (slice 4c.1).
      [
        'apps/api/src/runs/x.ts',
        "import { m4aIssueRevocationAck } from '@swellwright/engine/m4a-revocation-issuer';",
      ],
      [
        'apps/api/src/m4a/m4a-emulator-adapter.ts',
        "import { m4aIssueRevocationAck } from '@swellwright/engine/m4a-revocation-issuer';",
      ],
      [
        'packages/engine/src/index.ts',
        "export { m4aUnsealRevocationAck } from './m4a/revocation-seal.js';",
      ],
      ['apps/api/src/runs/x.ts', "import { m4aRevokerOf } from '@swellwright/steps/emulator';"],
      ['apps/api/src/m4a/m4a-adapters.ts', 'const r = emulator.m4aRevokerOf(port);'],
      ['apps/api/src/runs/x.ts', "import { createM4aDecisions } from '../m4a/m4a-decisions.js';"],
      [
        'apps/api/src/m4a/m4a-decisions.ts',
        "import { m4aIssueObservation } from '@swellwright/engine/m4a-observation-issuer';",
      ],
      // The seal of the evidence of no effect (slice 4c.2), from anywhere but its allowed users.
      [
        'apps/api/src/runs/x.ts',
        "import { m4aIssueNoEffect } from '@swellwright/engine/m4a-no-effect-issuer';",
      ],
      [
        'apps/api/src/m4a/m4a-emulator-adapter.ts',
        "import { m4aIssueNoEffect } from '@swellwright/engine/m4a-no-effect-issuer';",
      ],
      [
        'apps/api/src/m4a/m4a-executor.ts',
        "import { m4aIssueNoEffect } from '@swellwright/engine/m4a-no-effect-issuer';",
      ],
      [
        'packages/engine/src/index.ts',
        "export { m4aUnsealNoEffect } from './m4a/no-effect-seal.js';",
      ],
      ['apps/api/src/runs/x.ts', "const s = engine['m4aIssueNoEffect'];"],
    ] as const) {
      assert.ok(of(file, text).length > 0, `${file}: ${text}`);
    }
    for (const [file, text] of [
      [
        'apps/api/src/runs/x.ts',
        '// only `m4a-adapters.ts` builds them, with `m4aIssueObservation` inside',
      ],
      [
        'apps/api/src/runs/x.ts',
        "/* import { createM4aAdapters } from '../m4a/m4a-adapters.js'; */",
      ],
      ['apps/api/src/runs/x.ts', "import { m4aReceiverFor } from '@swellwright/steps';"],
      [
        'packages/engine/src/index.ts',
        "export type { M4aSealedObservation } from './m4a/observation-seal.js';",
      ],
      // Deliberate evasion with a specifier computed at run time is outside the trust model (see the head of the file).
      [
        'apps/api/src/runs/x.ts',
        "const s = await import(['../m4a/m4a', 'adapters.js'].join('-'));",
      ],
    ] as const) {
      assert.deepEqual(of(file, text), [], `${file}: ${text}`);
    }
  });
});
