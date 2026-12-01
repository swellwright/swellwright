import { reduceRetainedStepEvidence } from './retained-step-evidence.js';
import type { RetainedStepContext, StepObservation } from './retained-step-evidence.js';

const MAX_BATCH = 64;
const MAX_PREFIX = 256;
const MAX_ID_BYTES = 128;

type Refusal =
  | 'invalid-batch'
  | 'identity-mismatch'
  | 'position'
  | 'limit'
  | 'record-conflict'
  | 'stale-recheck'
  | 'replay-required';

type Diagnostic = Refusal | 'accepted' | 'repeated' | 'replay-progress' | 'replay-complete';
type Assessment = ReturnType<typeof reduceRetainedStepEvidence>;

interface Reader {
  /** Accepted prefix length, not the greatest journal sequence. */
  readonly cursor: number;
  readonly assessment: Assessment;
  readonly ingest: (batch: unknown) => { readonly reader: Reader; readonly diagnostic: Diagnostic };
  readonly disconnect: () => Reader;
}

interface Origin {
  readonly context: RetainedStepContext;
  readonly generation: number;
}

interface JournalRecord {
  readonly sequence: number;
  readonly observation: StepObservation;
}

interface Batch {
  readonly from: number;
  readonly to: number;
  readonly records: readonly JournalRecord[];
}

class InvalidIntake extends Error {
  constructor(readonly diagnostic: Refusal) {
    super(diagnostic);
  }
}

function refuse(reason: Refusal): never {
  throw new InvalidIntake(reason);
}

/** Input is plain normalized data, not a wire format or an authentication boundary. */
function fields<const K extends string>(value: unknown, keys: readonly K[]): Record<K, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) refuse('invalid-batch');
  if (Reflect.ownKeys(value).length !== keys.length) refuse('invalid-batch');
  return Object.fromEntries(keys.map((key) => [key, ownValue(value, key)])) as Record<K, unknown>;
}

function ownValue(object: object, key: string): unknown {
  const field = Object.getOwnPropertyDescriptor(object, key);
  if (field === undefined || !Object.hasOwn(field, 'value')) refuse('invalid-batch');
  return field.value;
}

function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    refuse('invalid-batch');
  }
  return value;
}

function identifier(value: unknown): string {
  if (typeof value !== 'string') refuse('invalid-batch');
  if (value.length > MAX_ID_BYTES || Buffer.byteLength(value, 'utf8') > MAX_ID_BYTES)
    refuse('limit');
  if (value.trim() === '') refuse('invalid-batch');
  return value;
}

function parseOrigin(generation: unknown, value: unknown): Origin {
  const outer = fields(value, ['binding', 'host', 'inputId']);
  const b = fields(outer.binding, [
    'attemptId',
    'expectedSha256',
    'scope',
    'loginUid',
    'effectiveUid',
    'destinationId',
    'destinationRevision',
    'accessId',
    'accessRevision',
  ]);
  const h = fields(outer.host, ['bootId', 'invocationId', 'groupId']);
  const { scope } = b;
  if (scope !== 'root' && scope !== 'sudo') refuse('invalid-batch');
  const expectedSha256 = identifier(b.expectedSha256);
  if (!/^[0-9a-f]{64}$/u.test(expectedSha256)) refuse('invalid-batch');
  return {
    generation: integer(generation, 1),
    context: {
      binding: {
        attemptId: identifier(b.attemptId),
        expectedSha256,
        scope,
        loginUid: scope === 'root' ? integer(b.loginUid, 0, 0) : integer(b.loginUid, 1, 0xfffffffe),
        effectiveUid: integer(b.effectiveUid, 0, 0),
        destinationId: identifier(b.destinationId),
        destinationRevision: integer(b.destinationRevision, 1),
        accessId: identifier(b.accessId),
        accessRevision: integer(b.accessRevision, 1),
      },
      host: {
        bootId: identifier(h.bootId),
        invocationId: identifier(h.invocationId),
        groupId: identifier(h.groupId),
      },
      inputId: identifier(outer.inputId),
    },
  };
}

function sameFields<T extends object>(left: T, right: T): boolean {
  return (Object.keys(left) as (keyof T)[]).every((key) => left[key] === right[key]);
}

function parseObservation(value: unknown, sequence: number, inputId: string): StepObservation {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) refuse('invalid-batch');
  const kind = ownValue(value, 'kind');
  switch (kind) {
    case 'member-populated':
    case 'populated':
    case 'admission-closed':
    case 'recursive-empty':
    case 'group-unavailable':
    case 'group-signal-observed':
    case 'journal-disconnected':
    case 'stop-requested':
    case 'late-output':
    case 'kill-observed':
      fields(value, ['kind']);
      return { kind };
    case 'exit-observed':
      return { kind, code: integer(fields(value, ['kind', 'code']).code, 0, 255) };
    case 'cleanup-recheck':
    case 'cleanup-ack': {
      const observation = fields(
        value,
        kind === 'cleanup-recheck' ? ['kind', 'inputId'] : ['kind', 'inputId', 'recheckSequence'],
      );
      if (identifier(observation.inputId) !== inputId) refuse('identity-mismatch');
      return kind === 'cleanup-recheck'
        ? { kind, inputId }
        : { kind, inputId, recheckSequence: integer(observation.recheckSequence, 1, sequence - 1) };
    }
    default:
      return refuse('invalid-batch');
  }
}

function parseBatch(value: unknown, expected: Origin): Batch {
  const envelope = fields(value, ['generation', 'context', 'from', 'to', 'records']);
  const origin = parseOrigin(envelope.generation, envelope.context);
  const { context } = origin;
  if (
    origin.generation !== expected.generation ||
    context.inputId !== expected.context.inputId ||
    !sameFields(context.binding, expected.context.binding) ||
    !sameFields(context.host, expected.context.host)
  ) {
    refuse('identity-mismatch');
  }
  const from = integer(envelope.from);
  const to = integer(envelope.to);
  const entries = envelope.records;
  if (!Array.isArray(entries) || entries.length === 0) refuse('invalid-batch');
  if (entries.length > MAX_BATCH || to > MAX_PREFIX) refuse('limit');
  if (to - from !== entries.length) refuse('position');

  const records = Array.from({ length: entries.length }, (_, i) => {
    const raw = fields(ownValue(entries, String(i)), ['position', 'sequence', 'observation']);
    if (integer(raw.position) !== from + i) refuse('position');
    const sequence = integer(raw.sequence, 1);
    return { sequence, observation: parseObservation(raw.observation, sequence, context.inputId) };
  });
  return { from, to, records };
}

/** All references are to the fixed, validated input; compare the remaining varying fields. */
function sameObservation(a: StepObservation, b: StepObservation): boolean {
  if (a.kind === 'exit-observed') return b.kind === a.kind && b.code === a.code;
  if (a.kind === 'cleanup-ack') return b.kind === a.kind && b.recheckSequence === a.recheckSequence;
  return a.kind === b.kind;
}

function verifyRange(prefix: readonly JournalRecord[], batch: Batch): void {
  for (const [i, record] of batch.records.entries()) {
    const saved = prefix[batch.from + i];
    if (
      saved?.sequence !== record.sequence ||
      !sameObservation(saved.observation, record.observation)
    ) {
      refuse('record-conflict');
    }
  }
}

function verifyAppend(prefix: readonly JournalRecord[], batch: Batch, recoveryFence: number): void {
  const earlier = new Map(prefix.map((record) => [record.sequence, record.observation]));
  const oldRechecks = new Set(
    prefix
      .slice(0, recoveryFence)
      .filter(({ observation }) => observation.kind === 'cleanup-recheck')
      .map(({ sequence }) => sequence),
  );
  for (const { sequence, observation } of batch.records) {
    const existing = earlier.get(sequence);
    if (existing !== undefined) {
      if (!sameObservation(existing, observation)) refuse('record-conflict');
    } else {
      if (observation.kind === 'cleanup-ack' && oldRechecks.has(observation.recheckSequence)) {
        refuse('stale-recheck');
      }
      earlier.set(sequence, observation);
    }
  }
}

/**
 * Replay API over a fixed immutable origin, with no I/O or authorization.
 * The owner must use the returned reader (including on refusal). Position is
 * zero-based and ranges are half-open. Cursors never infer missing sequences.
 * Recovery verifies the entire retained prefix, in order, without advancing it.
 * Local breaks are retained by position, never as journal records. Replay
 * cannot restore pending proof from before a break.
 */
export function createRetainedStepIntake(value: unknown): Reader {
  const args = fields(value, ['generation', 'context']);
  const origin = parseOrigin(args.generation, args.context);
  return buildReader(origin, [], reduceRetainedStepEvidence(origin.context, []), []);
}

function buildReader(
  origin: Origin,
  prefix: readonly JournalRecord[],
  history: Assessment,
  localBreaks: readonly number[],
  replay?: number,
): Reader {
  const cursor = prefix.length;
  const fence = localBreaks.at(-1) ?? 0;
  const reader: Reader = Object.freeze<Reader>({
    cursor,
    assessment: Object.freeze({
      ...history,
      outcome: Object.freeze({ ...history.outcome }),
      cleanupEligible: history.cleanupEligible && fence !== cursor,
    }),
    // Nothing is authorized on a disconnected cold reader; its next batch must still start at zero.
    disconnect: () => {
      if (cursor === 0 || replay === 0) return reader;
      const breaks = fence === cursor ? localBreaks : [...localBreaks, cursor];
      return buildReader(origin, prefix, history, breaks, 0);
    },
    ingest(value: unknown) {
      try {
        const batch = parseBatch(value, origin);
        const { from, to } = batch;
        if (replay !== undefined) {
          if (to > cursor || (from !== replay && to > replay)) refuse('replay-required');
          verifyRange(prefix, batch);
          if (to <= replay) return { reader, diagnostic: 'repeated' };
          if (to === cursor) {
            return {
              reader: buildReader(origin, prefix, history, localBreaks),
              diagnostic: 'replay-complete',
            };
          }
          return {
            reader: buildReader(origin, prefix, history, localBreaks, to),
            diagnostic: 'replay-progress',
          };
        }
        if (to <= cursor) {
          verifyRange(prefix, batch);
          return { reader, diagnostic: 'repeated' };
        }
        if (from !== cursor) refuse('position');
        verifyAppend(prefix, batch, fence);
        const next = [...prefix, ...batch.records];
        const assessment = reduceRetainedStepEvidence(
          origin.context,
          next.map((record) => ({
            binding: origin.context.binding,
            host: origin.context.host,
            ...record,
          })),
          new Set(localBreaks),
        );
        return {
          reader: buildReader(origin, next, assessment, localBreaks),
          diagnostic: 'accepted',
        };
      } catch (error) {
        if (!(error instanceof InvalidIntake)) throw error;
        return { reader: reader.disconnect(), diagnostic: error.diagnostic };
      }
    },
  });
  return reader;
}
