import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { RetainedStepContext, StepObservation } from './retained-step-evidence.js';
import { recoverRetainedStep } from './retained-step-recovery.js';

/*
 * Two explicitly separate, sequential Node processes over one synthetic fixture.
 *
 * Model and setup (what this is and is not):
 * - The "persisted batches" are a test-defined fixture: one JSON line per batch in one
 *   file named after the caller-known attempt id, committed by write-then-rename. It is
 *   NOT the product's durable format, NOT PostgreSQL durability and NOT an attacker
 *   simulation. Trust in the bytes (and in the boundary passed to the reader) is
 *   supplied by this test; the product has no persisted provenance here.
 * - The parent fixes the attempt id, the trusted origin and the trusted boundary
 *   before the writer starts. Nothing is forwarded from the writer to the reader: the
 *   reader finds the bytes by that fixed id, and only the parent compares results.
 * - The reader runs under the Node permission model (read-only on the fixture
 *   directory and the package, no child processes, no network) and runs the unchanged
 *   `recoverRetainedStep`. It never dispatches, cleans up or authorizes anything.
 */

const childPath = fileURLToPath(
  new URL('./retained-step-recovery.reopen.test.child.js', import.meta.url),
);
const packageRoot = fileURLToPath(new URL('../', import.meta.url));

const attemptId = 'attempt-reopen-a';
const context: RetainedStepContext = {
  binding: {
    attemptId,
    expectedSha256: 'a'.repeat(64),
    scope: 'root',
    loginUid: 0,
    effectiveUid: 0,
    destinationId: 'destination-a',
    destinationRevision: 2,
    accessId: 'access-a',
    accessRevision: 3,
  },
  host: { bootId: 'boot-a', invocationId: 'invocation-a', groupId: 'group-a' },
  inputId: 'synthetic-input-a',
};
const origin = { generation: 1, context };
const inputId = context.inputId;

function fact(position: number, sequence: number, observation: StepObservation) {
  return { position, sequence, observation };
}

function batch(from: number, records: readonly unknown[], overrides: Record<string, unknown> = {}) {
  return { ...origin, from, to: from + records.length, records, ...overrides };
}

const member = fact(0, 1, { kind: 'member-populated' });
const closed = fact(1, 3, { kind: 'admission-closed' });
const empty = fact(2, 8, { kind: 'recursive-empty' });
const exit0 = fact(3, 9, { kind: 'exit-observed', code: 0 });
const recheck = fact(4, 10, { kind: 'cleanup-recheck', inputId });
const ack = fact(5, 20, { kind: 'cleanup-ack', inputId, recheckSequence: 10 });
const full = [member, closed, empty, exit0, recheck, ack];
const exitZero = fact(0, 1, { kind: 'exit-observed', code: 0 });
const exitOne = fact(1, 2, { kind: 'exit-observed', code: 1 });

const nothingKnown = {
  outcome: { kind: 'unknown' },
  quiescenceProved: false,
  cleanupConfirmed: false,
};

type Recovered = ReturnType<typeof recoverRetainedStep>;

interface Boundary {
  readonly length: number;
  readonly breaks: readonly number[];
}

interface Report {
  readonly status: 'recovered' | 'no-committed-file' | 'unreadable-framing';
  readonly sha256?: string;
  readonly byteLength?: number;
  readonly lines?: number;
  readonly result?: Recovered;
}

const directories: string[] = [];

afterEach(() => {
  // Remove exactly the directories this test created, nothing else.
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function fixtureDirectory(): string {
  const directory = mkdtempSync(join(realpathSync.native(tmpdir()), 'sw-reopen-'));
  directories.push(directory);
  return directory;
}

function persistedName(id: string): string {
  return `${id}.batches.ndjson`;
}

function expectedBytes(batches: readonly unknown[]): string {
  return batches.map((entry) => `${JSON.stringify(entry)}\n`).join('');
}

function child(spec: object, permissions: readonly string[]) {
  const env: Record<string, string> = { SW_REOPEN_SPEC: JSON.stringify(spec) };
  const root = process.env['SystemRoot'];
  if (root !== undefined) env['SystemRoot'] = root;
  const result = spawnSync(process.execPath, ['--permission', ...permissions, childPath], {
    env,
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
    maxBuffer: 1 << 20,
  });
  assert.equal(result.error, undefined, `child failed to run: ${String(result.error)}`);
  return result;
}

/** Process one: it may only write into the fixture directory and read the package. */
function writer(directory: string, id: string, sample: readonly unknown[], commit = true) {
  const result = child({ role: 'write', directory, attemptId: id, sample, commit }, [
    `--allow-fs-read=${packageRoot}*`,
    `--allow-fs-read=${directory}`,
    `--allow-fs-read=${join(directory, '*')}`,
    `--allow-fs-write=${directory}`,
    `--allow-fs-write=${join(directory, '*')}`,
  ]);
  // Nothing is forwarded from the writer to the reader or to the parent.
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  assert.equal(result.status, commit ? 0 : 7);
  return result;
}

/** The one definition of the reader's permissions, shared by the reader and its write probe. */
function readerPermissions(directory: string): readonly string[] {
  return [
    `--allow-fs-read=${packageRoot}*`,
    `--allow-fs-read=${directory}`,
    `--allow-fs-read=${join(directory, '*')}`,
  ];
}

/**
 * Process two: read-only on the fixture and the package; it learns nothing from process one.
 * `verified` is passed as given: a missing boundary reaches the reducer as missing.
 */
function reader(
  directory: string,
  original: unknown,
  verified: Boundary | undefined,
  id = attemptId,
): Report {
  const result = child(
    { role: 'read', directory, attemptId: id, original, verified },
    readerPermissions(directory),
  );
  assert.equal(result.stderr, '');
  assert.equal(result.status, 0);
  return JSON.parse(result.stdout) as Report;
}

function snapshot(directory: string) {
  return readdirSync(directory)
    .sort()
    .map((name) => {
      const path = join(directory, name);
      const stat = statSync(path, { bigint: true });
      return {
        name,
        size: stat.size,
        mtimeNs: stat.mtimeNs,
        sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
      };
    });
}

/** The same input evaluated in one process with no persistence and no restart. */
function uninterrupted(batches: readonly unknown[], verified: Boundary): Recovered {
  const result = recoverRetainedStep({ original: origin, batches, verified });
  return JSON.parse(JSON.stringify(result)) as Recovered;
}

/** Persist with process one, then reopen with process two; assert the bytes were left alone. */
function reopen(sample: readonly unknown[], verified: Boundary, original: unknown = origin) {
  const directory = fixtureDirectory();
  writer(directory, attemptId, sample);
  const bytes = expectedBytes(sample);
  const before = snapshot(directory);
  assert.deepEqual(
    before.map((entry) => entry.name),
    [persistedName(attemptId)],
  );
  assert.equal(readFileSync(join(directory, persistedName(attemptId)), 'utf8'), bytes);

  const report = reader(directory, original, verified);

  assert.deepEqual(snapshot(directory), before, 'the reader changed the saved bytes or the layout');
  assert.equal(report.status, 'recovered');
  assert.equal(report.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(report.byteLength, Buffer.byteLength(bytes));
  assert.equal(report.lines, sample.length);
  const result = report.result;
  assert.ok(result !== undefined);
  assert.equal(result.hold, 'retained');
  assert.equal(result.retry, 'never');
  return { result, directory };
}

describe('reopening one persisted attempt in a second process', () => {
  const positives: [string, unknown[], Boundary, Recovered['historical']][] = [
    [
      'a complete chain saved as two batches',
      [batch(0, full.slice(0, 3)), batch(3, full.slice(3))],
      { length: 6, breaks: [] },
      {
        outcome: { kind: 'exit', code: 0 },
        quiescenceProved: true,
        cleanupConfirmed: true,
      },
    ],
    [
      'a chain with a known gap that does not cross the proof',
      [batch(0, [member, closed, empty]), batch(3, [exit0])],
      { length: 4, breaks: [3] },
      {
        outcome: { kind: 'exit', code: 0 },
        quiescenceProved: true,
        cleanupConfirmed: false,
      },
    ],
    [
      'two originally separate contradictory batches',
      [batch(0, [exitZero]), batch(1, [exitOne])],
      { length: 2, breaks: [] },
      { outcome: { kind: 'exit', code: 0 }, quiescenceProved: false, cleanupConfirmed: false },
    ],
  ];

  for (const [name, sample, verified, historical] of positives) {
    it(`gives the complete result of an uninterrupted evaluation for ${name}`, () => {
      const { result } = reopen(sample, verified);
      const expected = uninterrupted(sample, verified);
      // The whole result, not only the outcome: facts, reasons, lengths, hold and retry.
      assert.deepEqual(result, expected);
      assert.deepEqual(result.historical, historical);
      assert.equal(result.hold, 'retained');
      assert.equal(result.retry, 'never');
    });
  }

  it('keeps the saved batch layout: separate contradictory batches are not merged', () => {
    const separate = [batch(0, [exitZero]), batch(1, [exitOne])];
    const verified = { length: 2, breaks: [] };
    const { result, directory } = reopen(separate, verified);

    assert.equal(result.factsThrough, 1);
    assert.equal(result.acceptedLength, 2);
    assert.deepEqual(result.historical, {
      outcome: { kind: 'exit', code: 0 },
      quiescenceProved: false,
      cleanupConfirmed: false,
    });
    assert.ok(result.unresolved.includes('conflicting-evidence'));
    const lines = readFileSync(join(directory, persistedName(attemptId)), 'utf8').split('\n');
    assert.deepEqual(
      lines.slice(0, 2).map((line) => (JSON.parse(line) as { from: number }).from),
      [0, 1],
    );

    // Control: the same records saved as one batch would change what is proved.
    const merged = uninterrupted([batch(0, [exitZero, exitOne])], verified);
    assert.equal(merged.factsThrough, 0);
    assert.deepEqual(merged.historical, nothingKnown);
    assert.notDeepEqual(result, merged);
    assert.notEqual(result.factsThrough, merged.factsThrough);
  });

  it('only reads: the directory holds the same single file after reopening twice', () => {
    const sample = [batch(0, full)];
    const verified = { length: 6, breaks: [] };
    const directory = fixtureDirectory();
    writer(directory, attemptId, sample);
    const before = snapshot(directory);
    const first = reader(directory, origin, verified);
    const second = reader(directory, origin, verified);
    assert.deepEqual(second, first);
    assert.deepEqual(snapshot(directory), before);
  });

  it('proves the reader itself is denied writes by its process permissions', () => {
    const directory = fixtureDirectory();
    writer(directory, attemptId, [batch(0, full)]);
    const result = child(
      { role: 'probe-write', directory, attemptId },
      readerPermissions(directory),
    );
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout.trim(), 'write-denied');
    assert.deepEqual(readdirSync(directory), [persistedName(attemptId)]);
  });
});

describe('a missing verified boundary', () => {
  it('is refused as invalid input, never read as a zero boundary, even for an empty file', () => {
    const directory = fixtureDirectory();
    writer(directory, attemptId, []);
    const before = snapshot(directory);
    assert.equal(before.length, 1);
    assert.equal(before[0]?.size, 0n);

    const report = reader(directory, origin, undefined);

    assert.deepEqual(snapshot(directory), before);
    assert.equal(report.status, 'recovered');
    const result = report.result;
    assert.ok(result !== undefined);
    assert.deepEqual(result.historical, nothingKnown);
    assert.deepEqual(result.unresolved, [
      'invalid-input',
      'outcome-unknown',
      'quiescence-unproved',
      'cleanup-unconfirmed',
    ]);
    assert.equal(result.acceptedLength, 0);
    assert.equal(result.factsThrough, 0);
    assert.equal(result.hold, 'retained');
    assert.equal(result.retry, 'never');
    // Not the same as a trusted zero boundary, which only knows there is no evidence.
    assert.ok(!uninterrupted([], { length: 0, breaks: [] }).unresolved.includes('invalid-input'));
  });

  it('is refused as invalid input for saved evidence as well', () => {
    const directory = fixtureDirectory();
    writer(directory, attemptId, [batch(0, full)]);
    const result = reader(directory, origin, undefined).result;
    assert.ok(result !== undefined);
    assert.deepEqual(result.historical, nothingKnown);
    assert.ok(result.unresolved.includes('invalid-input'));
    assert.equal(result.acceptedLength, 0);
  });
});

describe('what the reopened prefix does not prove', () => {
  it('keeps only the short saved prefix and flags the shortfall against the verified length', () => {
    const sample = [batch(0, [member, closed])];
    const verified = { length: 6, breaks: [] };
    const { result } = reopen(sample, verified);
    assert.deepEqual(result, uninterrupted(sample, verified));
    assert.deepEqual(result.historical, nothingKnown);
    assert.equal(result.acceptedLength, 2);
    assert.ok(result.unresolved.includes('prefix-incomplete'));
  });

  it('keeps nothing when the saved bytes are longer than the verified length', () => {
    const sample = [batch(0, full.slice(0, 3)), batch(3, full.slice(3))];
    const verified = { length: 4, breaks: [] };
    const { result } = reopen(sample, verified);
    assert.deepEqual(result, uninterrupted(sample, verified));
    assert.deepEqual(result.historical, nothingKnown);
    assert.equal(result.acceptedLength, 0);
    assert.equal(result.factsThrough, 0);
    assert.ok(result.unresolved.includes('boundary-mismatch'));
  });

  it('refuses a known gap that lies inside one saved batch', () => {
    const sample = [batch(0, [member, closed, empty])];
    const verified = { length: 3, breaks: [2] };
    const { result } = reopen(sample, verified);
    assert.deepEqual(result, uninterrupted(sample, verified));
    assert.deepEqual(result.historical, nothingKnown);
    assert.equal(result.acceptedLength, 0);
    assert.ok(result.unresolved.includes('invalid-input'));
  });

  it('proves nothing from bytes saved under this id that belong to another attempt', () => {
    const foreign = {
      context: { ...context, binding: { ...context.binding, attemptId: 'attempt-reopen-b' } },
    };
    const sample = [batch(0, full, foreign)];
    const verified = { length: 6, breaks: [] };
    const { result } = reopen(sample, verified);
    assert.deepEqual(result, uninterrupted(sample, verified));
    assert.deepEqual(result.historical, nothingKnown);
    assert.equal(result.acceptedLength, 0);
    assert.ok(result.unresolved.includes('refused:identity-mismatch'));
  });

  it('refuses inconsistent framing: a range that does not match its records', () => {
    const sample = [batch(0, [member, closed], { to: 3 })];
    const verified = { length: 3, breaks: [] };
    const { result } = reopen(sample, verified);
    assert.deepEqual(result, uninterrupted(sample, verified));
    assert.deepEqual(result.historical, nothingKnown);
    assert.equal(result.acceptedLength, 0);
    assert.ok(result.unresolved.includes('refused:position'));
  });

  it('refuses inconsistent framing: a hole between saved batches, keeping the earlier facts', () => {
    const sample = [batch(0, [exitZero]), batch(2, [fact(2, 3, { kind: 'member-populated' })])];
    const verified = { length: 3, breaks: [] };
    const { result } = reopen(sample, verified);
    assert.deepEqual(result, uninterrupted(sample, verified));
    assert.deepEqual(result.historical, {
      outcome: { kind: 'exit', code: 0 },
      quiescenceProved: false,
      cleanupConfirmed: false,
    });
    assert.equal(result.acceptedLength, 1);
    assert.equal(result.factsThrough, 1);
    assert.ok(result.unresolved.includes('refused:position'));
  });

  it('makes no recovery claim from a torn line and leaves the bytes alone', () => {
    const directory = fixtureDirectory();
    const torn = `${JSON.stringify(batch(0, [exitZero]))}\n{"generation":1,"context":`;
    writeFileSync(join(directory, persistedName(attemptId)), torn);
    const before = snapshot(directory);
    const report = reader(directory, origin, { length: 1, breaks: [] });
    assert.equal(report.status, 'unreadable-framing');
    assert.equal(report.result, undefined);
    assert.deepEqual(snapshot(directory), before);
  });
});

describe('no committed file', () => {
  it('claims nothing after a writer that stopped before its commit step (test-local model)', () => {
    const directory = fixtureDirectory();
    writer(directory, attemptId, [batch(0, full)], false);
    const before = snapshot(directory);
    // The model leaves only an uncommitted partial file; it is not a persisted attempt.
    assert.deepEqual(
      before.map((entry) => entry.name),
      [`${persistedName(attemptId)}.partial`],
    );

    const report = reader(directory, origin, { length: 6, breaks: [] });

    assert.equal(report.status, 'no-committed-file');
    assert.equal(report.result, undefined);
    assert.deepEqual(snapshot(directory), before);
  });

  it('does not fall back to another attempt saved in the same directory', () => {
    const directory = fixtureDirectory();
    const other = 'attempt-reopen-b';
    const foreignOrigin = {
      generation: 1,
      context: { ...context, binding: { ...context.binding, attemptId: other } },
    };
    writer(directory, other, [{ ...foreignOrigin, from: 0, to: 6, records: full }]);
    const before = snapshot(directory);

    const report = reader(directory, origin, { length: 6, breaks: [] });

    assert.equal(report.status, 'no-committed-file');
    assert.equal(report.result, undefined);
    assert.deepEqual(snapshot(directory), before);
  });
});
