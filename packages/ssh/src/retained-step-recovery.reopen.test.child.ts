import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

import { recoverRetainedStep } from './retained-step-recovery.js';
import type { RetainedStepRecoveryInput } from './retained-step-recovery.js';

/*
 * Synthetic child fixture for retained-step-recovery.reopen.test.ts. It is started as
 * its own Node process by that test and is not part of the package API. The persisted
 * layout is a test-local model (one JSON line per batch, write-then-rename), not the
 * product's durable format. It reads its whole input from SW_REOPEN_SPEC.
 */

interface Named {
  readonly directory: string;
  readonly attemptId: string;
}

interface WriteSpec extends Named {
  readonly role: 'write';
  readonly sample: readonly unknown[];
  readonly commit: boolean;
}

/** `verified` is untrusted input here: it may be absent and is never defaulted. */
interface ReadSpec extends Named {
  readonly role: 'read';
  readonly original: unknown;
  readonly verified?: unknown;
}

interface ProbeSpec extends Named {
  readonly role: 'probe-write';
}

type Spec = WriteSpec | ReadSpec | ProbeSpec;

function committedPath(spec: Named): string {
  // The caller-known id is the only way to name the saved bytes; no scan, no search.
  if (!/^[a-z0-9-]{1,64}$/u.test(spec.attemptId)) throw new Error('unsafe attempt id');
  return join(spec.directory, `${spec.attemptId}.batches.ndjson`);
}

function write(spec: WriteSpec): void {
  const path = committedPath(spec);
  const bytes = spec.sample.map((batch) => `${JSON.stringify(batch)}\n`).join('');
  const partial = `${path}.partial`;
  const fd = openSync(partial, 'wx');
  try {
    writeSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
  // Model of a writer interrupted before its commit step: only the partial file remains.
  if (!spec.commit) process.exit(7);
  renameSync(partial, path);
}

function read(spec: ReadSpec): void {
  const path = committedPath(spec);
  let bytes: Buffer;
  try {
    const fd = openSync(path, 'r');
    try {
      bytes = readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // No committed file for this id: no fallback to any other file, nothing is claimed.
    process.stdout.write(`${JSON.stringify({ status: 'no-committed-file' })}\n`);
    return;
  }
  const text = bytes.toString('utf8');
  let batches: unknown[];
  try {
    if (text !== '' && !text.endsWith('\n')) throw new Error('unterminated line');
    batches =
      text === ''
        ? []
        : text
            .slice(0, -1)
            .split('\n')
            .map((line) => JSON.parse(line) as unknown);
  } catch {
    process.stdout.write(`${JSON.stringify({ status: 'unreadable-framing' })}\n`);
    return;
  }
  // The unchanged function over the saved batches, in their saved layout. The boundary is
  // passed exactly as received: a missing one is refused by the reducer, never defaulted.
  const input: unknown = { original: spec.original, batches, verified: spec.verified };
  const result = recoverRetainedStep(input as RetainedStepRecoveryInput);
  process.stdout.write(
    `${JSON.stringify({
      status: 'recovered',
      sha256: createHash('sha256').update(bytes).digest('hex'),
      byteLength: bytes.length,
      lines: batches.length,
      result,
    })}\n`,
  );
}

function probeWrite(spec: Named): void {
  try {
    writeFileSync(join(spec.directory, 'must-not-exist'), 'x');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_ACCESS_DENIED') {
      process.stdout.write('write-denied\n');
      return;
    }
    throw error;
  }
  process.stdout.write('write-allowed\n');
}

const spec = JSON.parse(process.env['SW_REOPEN_SPEC'] ?? 'null') as Spec | null;
if (spec === null) throw new Error('missing spec');
if (spec.role === 'write') write(spec);
else if (spec.role === 'read') read(spec);
else probeWrite(spec);
