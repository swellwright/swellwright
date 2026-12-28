// What the product's code may reach of M4a (ADR 0057, slice 4a), read from the built modules of the API: the record-only
// writers of PR 3 only in the tests, the orchestration only through its factory with the server's planner, the issuer of
// a person's authority only from the module that issues it for a principal of the authentication guard, the seal of an
// observation only from the trusted receiver adapter (slice 4b), and none of the engine's test helpers (they issue
// authorities for any session).

import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

import ts from 'typescript';

interface Import {
  readonly file: string;
  /** The names a static import or re-export takes, or null when it takes the module as a whole (or is dynamic). */
  readonly names: readonly string[] | null;
  readonly specifier: string;
}

/** The names of `{ a, b as c }`: what is taken (`a`, `b`), not what it is called here. */
const namesOf = (elements: ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier>): string[] =>
  elements.map((element) => (element.propertyName ?? element.name).text);

/** The imports of a built module as the compiler parses it, so that a comment or a string is never taken for one. */
function importsOf(file: string, text: string): Import[] {
  const found: Import[] = [];
  const add = (specifier: ts.Node, names: readonly string[] | null): void => {
    if (ts.isStringLiteralLike(specifier)) found.push({ file, names, specifier: specifier.text });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const bindings = node.importClause?.namedBindings;
      const named =
        node.importClause?.name === undefined &&
        bindings !== undefined &&
        ts.isNamedImports(bindings);
      add(node.moduleSpecifier, named ? namesOf(bindings.elements) : null);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      const clause = node.exportClause;
      add(
        node.moduleSpecifier,
        clause !== undefined && ts.isNamedExports(clause) ? namesOf(clause.elements) : null,
      );
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [specifier] = node.arguments;
      if (specifier !== undefined) add(specifier, null);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS));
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
        // What the image removes (`*.test.*`): the tests, their helpers and their child processes.
        !entry.name.includes('.test.') &&
        entry.name !== 'test-support.js'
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
/** The boundary of the three commands (PR 5b): the one product module that issues a person's authority. */
const COMMANDS = 'm4a/m4a-http-commands.js';
/**
 * A module only the tests have and the image removes (`*.test.*`): a test, or a helper of the tests such as the
 * composition of the commands for a test (`m4a-commands.test.support.ts`).
 */
const TEST_ONLY = /\.test(?:\.support)?(?:\.js)?$/u;
/** The seal of an observation: only the trusted receiver adapter makes one, from the live answer of the receiver. */
const OBSERVATION_ISSUER = '@swellwright/engine/m4a-observation-issuer';
const RECEIVER_ADAPTER = 'm4a/m4a-emulator-adapter.js';
/** The seal of a receiver's acknowledgement of a revocation: only the decisions of the executor's composition make one. */
const REVOCATION_ISSUER = '@swellwright/engine/m4a-revocation-issuer';
const DECISIONS = 'm4a/m4a-decisions.js';
/** The seal of the evidence of no effect of a lost attempt (slice 4c.2): only those decisions make one too. */
const NO_EFFECT_ISSUER = '@swellwright/engine/m4a-no-effect-issuer';
const RECORDS_UNIT = /(?:^|\/)prisma-m4a-store(?:\.js)?$/u;
/** The engine's operations that write one M4a record apart from the run it belongs to. */
const RECORD_WRITERS = new Set([
  'm4aRecordDecision',
  'm4aRecordEvidence',
  'm4aRecordObservation',
  'm4aRecordOutcome',
  'm4aRecordRequest',
  'm4aRecordRevocationEffect',
  'm4aRecordSendResult',
  'm4aRequestRevocation',
  'm4aReserve',
  'm4aResolveNoEffect',
  'm4aStageDispatch',
]);
/** The modules that build the store and the composite transactions out of those operations. */
const RECORDS_MODULE = 'm4a/prisma-m4a-store.js';
const ORCHESTRATION_MODULE = 'm4a/prisma-m4a-orchestration.js';

/** What is wrong with the product's imports of M4a, one line each. */
function violations(imports: readonly Import[]): string[] {
  const found: string[] = [];
  for (const { file, names, specifier } of imports) {
    if (/(?:^|\/)m4a-records\.test\.support(?:\.js)?$/u.test(specifier)) {
      found.push(`${file} imports the record-only writers`);
    } else if (TEST_ONLY.test(specifier)) {
      found.push(`${file} imports a module of the tests`);
    }
    if (
      specifier === '@swellwright/engine/testing' ||
      specifier.startsWith('@swellwright/engine/testing/')
    ) {
      found.push(`${file} imports the engine's test helpers`);
    }
    if ((specifier === ISSUER || specifier.startsWith(`${ISSUER}/`)) && file !== COMMANDS) {
      found.push(`${file} imports the issuer of an authority`);
    }
    if (
      (specifier === OBSERVATION_ISSUER || specifier.startsWith(`${OBSERVATION_ISSUER}/`)) &&
      file !== RECEIVER_ADAPTER
    ) {
      found.push(`${file} imports the issuer of an observation`);
    }
    if (
      (specifier === REVOCATION_ISSUER || specifier.startsWith(`${REVOCATION_ISSUER}/`)) &&
      file !== DECISIONS
    ) {
      found.push(`${file} imports the issuer of an acknowledgement of a revocation`);
    }
    if (
      (specifier === NO_EFFECT_ISSUER || specifier.startsWith(`${NO_EFFECT_ISSUER}/`)) &&
      file !== DECISIONS
    ) {
      found.push(`${file} imports the issuer of evidence of no effect`);
    }
    if (ORCHESTRATION.test(specifier)) {
      if (names?.some((name) => name !== 'createPrismaM4aOrchestration') ?? true) {
        found.push(`${file} reaches the orchestration past its factory`);
      }
    }
    if (
      specifier === '@swellwright/engine' &&
      file !== RECORDS_MODULE &&
      (names?.some((name) => RECORD_WRITERS.has(name)) ?? true)
    ) {
      found.push(`${file} takes the engine's record writers`);
    }
    if (
      RECORDS_UNIT.test(specifier) &&
      file !== ORCHESTRATION_MODULE &&
      (names?.includes('prismaM4aUnit') ?? true)
    ) {
      found.push(`${file} takes the records’ unit`);
    }
  }
  return found;
}

describe('what the product reaches of M4a', () => {
  it('reaches the orchestration only by its factory, the issuer only from its module, and no test helper', async () => {
    const { scanned, imports } = await productImports();
    assert.ok(scanned > 50, String(scanned));
    assert.deepEqual(violations(imports), []);
    // The one issuer of an authority is the boundary of the commands, and imports what it should; the general helper
    // that issued one for any operation a caller named is gone.
    assert.ok(imports.some((entry) => entry.file === COMMANDS && entry.specifier === ISSUER));
    assert.ok(!imports.some((entry) => entry.file === 'm4a/m4a-authority.js'));
    // And so is the one issuer of an observation.
    assert.ok(
      imports.some(
        (entry) => entry.file === RECEIVER_ADAPTER && entry.specifier === OBSERVATION_ISSUER,
      ),
    );
    // And the one issuer of an acknowledgement of a revocation.
    assert.ok(
      imports.some((entry) => entry.file === DECISIONS && entry.specifier === REVOCATION_ISSUER),
    );
    // And the one issuer of evidence of no effect (slice 4c.2).
    assert.ok(
      imports.some((entry) => entry.file === DECISIONS && entry.specifier === NO_EFFECT_ISSUER),
    );
  });

  it('keeps the read side of the runs (PR 5a) to the contract, the database and the rule of a stale approval', async () => {
    const { imports } = await productImports();
    const READ_SIDE = ['m4a/m4a-read-model.js', 'm4a/m4a-read.controller.js'];
    const allowed = new Map<string, readonly string[] | 'any'>([
      ['@nestjs/common', 'any'],
      ['@swellwright/contracts', 'any'],
      ['@swellwright/db', 'any'],
      // Of the engine only the pure rule of the reservation: no store, no orchestration, no writer, no receiver.
      ['@swellwright/engine', ['m4aApprovalLapsed']],
      ['../auth/context.js', ['requireDatabase']],
      ['../common/error-kind.js', ['errorKind']],
      ['../contract-route.js', ['ContractRoute']],
      ['./m4a-read-model.js', ['M4aReadModel']],
    ]);
    const found = imports.filter((entry) => READ_SIDE.includes(entry.file));
    assert.deepEqual([...new Set(found.map((entry) => entry.file))].sort(), READ_SIDE);
    for (const { file, names, specifier } of found) {
      const allow = allowed.get(specifier);
      assert.ok(allow !== undefined, `${file} imports ${specifier}`);
      if (allow !== 'any') {
        assert.ok(
          names?.every((name) => allow.includes(name)) === true,
          `${file} takes ${String(names)} of ${specifier}`,
        );
      }
    }
  });

  it('keeps the commands (PR 5b) to their boundary, its one issuer, the disabled port and the read side', async () => {
    const { imports } = await productImports();
    const COMMAND_SIDE = [COMMANDS, 'm4a/m4a-command-errors.js', 'm4a/m4a-command.controller.js'];
    const allowed = new Map<string, readonly string[] | 'any'>([
      ['@nestjs/common', 'any'],
      ['@swellwright/contracts', 'any'],
      // Of the engine: the refusal of the disabled port, the ID of a run, the errors a store throws, and types.
      [
        '@swellwright/engine',
        [
          'M4aRefusedError',
          'uuidv7',
          'M4aAuthorityError',
          'M4aCommitUnknownError',
          'NotFoundError',
          'StateConflictError',
          'M4aAuthority',
          'M4aAuthorityCommand',
          'M4aAuthorityOperation',
          'M4aRunIds',
        ],
      ],
      [ISSUER, ['m4aIssueAuthority']],
      ['express', 'any'],
      ['zod', ['ZodError']],
      ['../auth/guards.js', ['guardedRequestOf']],
      [
        '../http.js',
        [
          'validatedRequestOf',
          'KeepsValidatedRequest',
          'ApiExceptionFilter',
          'CodedHttpException',
          'requestId',
          'StepUpRequiredException',
        ],
      ],
      ['../contract-route.js', ['ContractRoute']],
      ['../tokens.js', ['CLOCK', 'M4A_COMMANDS']],
      ['../common/error-kind.js', ['errorKind']],
      [
        './m4a-command-errors.js',
        ['M4aCommandExceptionFilter', 'M4aCommandFailure', 'm4aErrorKind'],
      ],
      ['./m4a-http-commands.js', ['executeCurrentM4aCommand', 'M4aCommandPort']],
      ['./m4a-read-model.js', ['M4aReadModel']],
    ]);
    const found = imports.filter((entry) => COMMAND_SIDE.includes(entry.file));
    assert.deepEqual(
      [...new Set(found.map((entry) => entry.file))].sort(),
      [...COMMAND_SIDE].sort(),
    );
    for (const { file, names, specifier } of found) {
      const allow = allowed.get(specifier);
      assert.ok(allow !== undefined, `${file} imports ${specifier}`);
      if (allow !== 'any') {
        assert.ok(
          names?.every((name) => allow.includes(name)) === true,
          `${file} takes ${String(names)} of ${specifier}`,
        );
      }
    }
    // The module of the application takes the disabled port of the boundary and nothing else of it; no product module
    // reaches the boundary's function but the controller.
    for (const { file, names, specifier } of imports) {
      if (/(?:^|\/)m4a-http-commands(?:\.js)?$/u.test(specifier)) {
        const allowedNames =
          file === 'app.module.js'
            ? ['M4A_COMMANDS_DISABLED', 'M4aCommandPort']
            : file === 'm4a/m4a-command.controller.js'
              ? ['executeCurrentM4aCommand', 'M4aCommandPort']
              : [];
        assert.ok(
          names?.every((name) => allowedNames.includes(name)) === true,
          `${file} takes ${String(names)} of the boundary of the commands`,
        );
      }
    }
  });

  it('sees each way of reaching too far, and not a comment or an allowed import', () => {
    const of = (file: string, text: string) => violations(importsOf(file, text));
    for (const [file, text] of [
      ['runs/x.js', "import { PrismaM4aStore } from '../m4a/m4a-records.test.support.js';"],
      ['runs/x.js', "const m = await import('../m4a/m4a-records.test.support.js');"],
      ['runs/x.js', "import { m4aAuthorityFor } from '@swellwright/engine/testing';"],
      [
        'runs/x.js',
        "import { m4aIssueAuthority } from '@swellwright/engine/m4a-authority-issuer';",
      ],
      // The general helper of slice 4a is no longer an allowed caller of the issuer.
      [
        'm4a/m4a-authority.js',
        "import { m4aIssueAuthority } from '@swellwright/engine/m4a-authority-issuer';",
      ],
      // The composition of the commands for a test, from the product.
      ['app.module.js', "import { m4aTestCommands } from './m4a/m4a-commands.test.support.js';"],
      ['m4a/x.js', "const c = await import('./m4a-commands.test.support.js');"],
      ['m4a/x.js', "import { stand } from './m4a-reads.test.js';"],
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
      ['runs/x.js', "import { m4aRecordOutcome as write } from '@swellwright/engine';"],
      ['runs/x.js', "import * as engine from '@swellwright/engine';"],
      ['runs/x.js', "import { prismaM4aUnit } from '../m4a/prisma-m4a-store.js';"],
      // A comment inside the braces, with a quote in it, hides nothing that follows it.
      [
        'runs/x.js',
        "import {\n  m4aAssertId, // it's allowed\n  m4aRecordOutcome, // this one is not\n} from '@swellwright/engine';",
      ],
      ['runs/x.js', "export * from '@swellwright/engine';"],
      // The seal of an observation, anywhere but in the receiver adapter: findings a caller made up would pass as live.
      [
        'm4a/m4a-sender-adapter.js',
        "import { m4aIssueObservation } from '@swellwright/engine/m4a-observation-issuer';",
      ],
      [
        'm4a/m4a-execution-facts.js',
        "const i = await import('@swellwright/engine/m4a-observation-issuer');",
      ],
      [
        'runs/x.js',
        "export { m4aIssueObservation } from '@swellwright/engine/m4a-observation-issuer';",
      ],
      ['runs/x.js', "import * as seal from '@swellwright/engine/m4a-observation-issuer';"],
      // The seal of an acknowledgement of a revocation, anywhere but in the decisions of the composition.
      [
        RECEIVER_ADAPTER,
        "import { m4aIssueRevocationAck } from '@swellwright/engine/m4a-revocation-issuer';",
      ],
      ['runs/x.js', "const i = await import('@swellwright/engine/m4a-revocation-issuer');"],
      // The seal of evidence of no effect, anywhere but in the decisions of the composition.
      [
        RECEIVER_ADAPTER,
        "import { m4aIssueNoEffect } from '@swellwright/engine/m4a-no-effect-issuer';",
      ],
      ['runs/x.js', "const i = await import('@swellwright/engine/m4a-no-effect-issuer');"],
    ] as const) {
      assert.equal(of(file, text).length, 1, text);
    }
    for (const [file, text] of [
      [
        'runs/x.js',
        "import { createPrismaM4aOrchestration } from '../m4a/prisma-m4a-orchestration.js';",
      ],
      [COMMANDS, "import { m4aIssueAuthority } from '@swellwright/engine/m4a-authority-issuer';"],
      ['runs/x.js', '// only the tests (`m4a-records.test.support.ts`) have them'],
      ['runs/x.js', "import { findShell } from '../servers/ssh-test-support.js';"],
      [
        'runs/x.js',
        "/* import { m4aIssueAuthority } from '@swellwright/engine/m4a-authority-issuer'; */",
      ],
      ['runs/x.js', "import { M4aRefusedError } from '@swellwright/engine';"],
      [
        'm4a/prisma-m4a-store.js',
        "import { m4aRecordSendResult, m4aStageDispatch } from '@swellwright/engine';",
      ],
      ['m4a/prisma-m4a-orchestration.js', "import { prismaM4aUnit } from './prisma-m4a-store.js';"],
      ['runs/x.js', "import { PrismaM4aRecords } from '../m4a/prisma-m4a-store.js';"],
      [
        RECEIVER_ADAPTER,
        "import { m4aIssueObservation } from '@swellwright/engine/m4a-observation-issuer';",
      ],
      ['runs/x.js', "import type { M4aSealedObservation } from '@swellwright/engine';"],
      [
        DECISIONS,
        "import { m4aIssueRevocationAck } from '@swellwright/engine/m4a-revocation-issuer';",
      ],
      [DECISIONS, "import { m4aIssueNoEffect } from '@swellwright/engine/m4a-no-effect-issuer';"],
    ] as const) {
      assert.deepEqual(of(file, text), [], text);
    }
  });
});
