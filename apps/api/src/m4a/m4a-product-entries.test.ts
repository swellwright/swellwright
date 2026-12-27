// What the product's code may reach of M4a (ADR 0057, slice 4a), read from the built modules of the API: the record-only
// writers of PR 3 only in the tests, the orchestration only through its factory with the server's planner, the issuer of
// a person's authority only from the module that issues it for a principal of the authentication guard, and none of the
// engine's test helpers (they issue authorities for any session).

import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

interface Import {
  readonly file: string;
  /** What a static import names (`{ a, b }`, `* as x`, a default), or null for a dynamic or bare import. */
  readonly clause: string | null;
  readonly specifier: string;
}

/** The comments of a built module, removed so that a comment naming a module is not an import of it. */
const uncommented = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '');

function importsOf(file: string, text: string): Import[] {
  const code = uncommented(text);
  const found: Import[] = [];
  for (const match of code.matchAll(
    /\b(?:import|export)\s+([^'";]*?)\s*from\s*['"]([^'"]+)['"]/gu,
  )) {
    found.push({ file, clause: match[1] ?? '', specifier: match[2] ?? '' });
  }
  for (const match of code.matchAll(/\bimport\s*(?:\(\s*)?['"]([^'"]+)['"]/gu)) {
    found.push({ file, clause: null, specifier: match[1] ?? '' });
  }
  return found;
}

/** The modules of the product: every built module of the API but the tests and what only the tests use. */
async function productImports(): Promise<{ readonly scanned: number; readonly imports: Import[] }> {
  const root = new URL('../', import.meta.url);
  const imports: Import[] = [];
  let scanned = 0;
  const walk = async (dir: URL, path: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const child = new URL(`${entry.name}${entry.isDirectory() ? '/' : ''}`, dir);
      if (entry.isDirectory()) {
        await walk(child, `${path}${entry.name}/`);
      } else if (
        entry.name.endsWith('.js') &&
        !entry.name.endsWith('.test.js') &&
        entry.name !== 'test-support.js' &&
        entry.name !== 'm4a-test-support.js'
      ) {
        scanned += 1;
        imports.push(...importsOf(`${path}${entry.name}`, await readFile(child, 'utf8')));
      }
    }
  };
  await walk(root, '');
  return { scanned, imports };
}

const ORCHESTRATION = /(?:^|\/)prisma-m4a-orchestration(?:\.js)?$/u;
const ISSUER = '@swellwright/engine/m4a-authority-issuer';

/** What is wrong with the product's imports of M4a, one line each. */
function violations(imports: readonly Import[]): string[] {
  const found: string[] = [];
  for (const { file, clause, specifier } of imports) {
    if (/(?:^|\/)m4a-test-support(?:\.js)?$/u.test(specifier)) {
      found.push(`${file} imports the record-only writers`);
    }
    if (
      specifier === '@swellwright/engine/testing' ||
      specifier.startsWith('@swellwright/engine/testing/')
    ) {
      found.push(`${file} imports the engine's test helpers`);
    }
    if (specifier === ISSUER && file !== 'm4a/m4a-authority.js') {
      found.push(`${file} imports the issuer of an authority`);
    }
    if (ORCHESTRATION.test(specifier)) {
      const names = /^\{([^}]*)\}$/u
        .exec(clause?.trim() ?? '')?.[1]
        ?.split(',')
        .map((name) => name.trim())
        .filter((name) => name !== '');
      if (names === undefined || names.some((name) => name !== 'createPrismaM4aOrchestration')) {
        found.push(`${file} reaches the orchestration past its factory`);
      }
    }
  }
  return found;
}

describe('what the product reaches of M4a', () => {
  it('reaches the orchestration only by its factory, the issuer only from its module, and no test helper', async () => {
    const { scanned, imports } = await productImports();
    assert.ok(scanned > 50, String(scanned));
    assert.deepEqual(violations(imports), []);
    // The one issuer of an authority is there, and imports what it should.
    assert.ok(
      imports.some((entry) => entry.file === 'm4a/m4a-authority.js' && entry.specifier === ISSUER),
    );
  });

  it('sees each way of reaching too far, and not a comment or an allowed import', () => {
    const of = (file: string, text: string) => violations(importsOf(file, text));
    for (const [file, text] of [
      ['runs/x.js', "import { PrismaM4aStore } from '../m4a/m4a-test-support.js';"],
      ['runs/x.js', "const m = await import('../m4a/m4a-test-support.js');"],
      ['runs/x.js', "import { m4aAuthorityFor } from '@swellwright/engine/testing';"],
      [
        'runs/x.js',
        "import { m4aIssueAuthority } from '@swellwright/engine/m4a-authority-issuer';",
      ],
      [
        'runs/x.js',
        "import { PrismaM4aOrchestrationStore } from '../m4a/prisma-m4a-orchestration.js';",
      ],
      [
        'runs/x.js',
        "import {\n  createPrismaM4aOrchestration,\n  PrismaM4aOrchestrationStore,\n} from '../m4a/prisma-m4a-orchestration.js';",
      ],
      ['runs/x.js', "import * as o from '../m4a/prisma-m4a-orchestration.js';"],
      [
        'runs/x.js',
        "export { PrismaM4aOrchestrationStore } from './m4a/prisma-m4a-orchestration.js';",
      ],
      ['runs/x.js', "const o = await import('../m4a/prisma-m4a-orchestration.js');"],
    ] as const) {
      assert.equal(of(file, text).length, 1, text);
    }
    for (const [file, text] of [
      [
        'runs/x.js',
        "import { createPrismaM4aOrchestration } from '../m4a/prisma-m4a-orchestration.js';",
      ],
      [
        'm4a/m4a-authority.js',
        "import { m4aIssueAuthority } from '@swellwright/engine/m4a-authority-issuer';",
      ],
      ['runs/x.js', '// only the tests (`m4a-test-support.ts`) have them'],
      [
        'runs/x.js',
        "/* import { m4aIssueAuthority } from '@swellwright/engine/m4a-authority-issuer'; */",
      ],
      ['runs/x.js', "import { M4aRefusedError } from '@swellwright/engine';"],
    ] as const) {
      assert.deepEqual(of(file, text), [], text);
    }
  });
});
