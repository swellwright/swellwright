import { createRetainedStepIntake } from './retained-step-intake.js';

type Reader = ReturnType<typeof createRetainedStepIntake>;
type Diagnostic = ReturnType<Reader['ingest']>['diagnostic'];
type Refusal = Exclude<Diagnostic, 'accepted' | 'repeated' | 'replay-progress' | 'replay-complete'>;
type Facts = Reader['assessment'];

const MAX_PREFIX = 256;

/**
 * Why a fact is not known, or why evidence was not (fully) used. A reason never
 * authorizes anything; an empty list means only that the verified prefix left
 * nothing open, not that the hold may be released.
 */
export type UnresolvedReason =
  | 'invalid-input'
  | 'boundary-mismatch'
  | `refused:${Refusal}`
  | 'conflicting-evidence'
  | 'no-evidence'
  | 'prefix-incomplete'
  | 'continuity-gap'
  | 'outcome-unknown'
  | 'quiescence-unproved'
  | 'cleanup-unconfirmed';

/** Facts that the verified prefix proved in the past, not the state of the host now. */
export interface RecoveredHistory {
  readonly outcome: Facts['outcome'];
  readonly quiescenceProved: boolean;
  readonly cleanupConfirmed: boolean;
}

export interface RetainedStepRecovery {
  readonly historical: RecoveredHistory;
  /** Fixed order, each reason at most once. */
  readonly unresolved: readonly UnresolvedReason[];
  /** Records of the saved prefix that the intake accepted, never more than the verified length. */
  readonly acceptedLength: number;
  /**
   * The historical facts derive only from the first `factsThrough` records: the
   * longest run of accepted batches that the reducer found consistent. It is less than
   * `acceptedLength` when a later accepted batch contradicted them; that batch and
   * everything after it are not relied on and none of their facts is reported.
   */
  readonly factsThrough: number;
  /** The retained evidence and its hold are never released by a recovery. */
  readonly hold: 'retained';
  /** A recovery never asks for, schedules or authorizes another attempt. */
  readonly retry: 'never';
}

/**
 * `original` is the caller-known immutable `{ generation, context }` of the
 * attempt. `batches` is the saved prefix, in order, in the intake's own batch
 * format; each batch carries the origin it claims. `verified` is the caller's
 * separately established boundary: the prefix length and the positions at which
 * continuity is known to have been lost. The boundary always wins: evidence beyond
 * the length proves nothing, whatever follows it. A break inside the accepted
 * evidence must be the end of a saved batch, otherwise the input is invalid; a break
 * beyond the accepted evidence (a short prefix, a refused suffix) cannot affect the
 * facts of the accepted part and is ignored.
 */
export interface RetainedStepRecoveryInput {
  readonly original: unknown;
  readonly batches: readonly unknown[];
  readonly verified: { readonly length: number; readonly breaks: readonly number[] };
}

const ORDER: readonly UnresolvedReason[] = [
  'invalid-input',
  'boundary-mismatch',
  'conflicting-evidence',
  'no-evidence',
  'prefix-incomplete',
  'continuity-gap',
  'outcome-unknown',
  'quiescence-unproved',
  'cleanup-unconfirmed',
];

const NOTHING_KNOWN: RecoveredHistory = Object.freeze({
  outcome: Object.freeze({ kind: 'unknown' as const }),
  quiescenceProved: false,
  cleanupConfirmed: false,
});

function isRefusal(diagnostic: Diagnostic): diagnostic is Refusal {
  return (
    diagnostic !== 'accepted' &&
    diagnostic !== 'repeated' &&
    diagnostic !== 'replay-progress' &&
    diagnostic !== 'replay-complete'
  );
}

function isDiagnosticError(error: unknown): boolean {
  return error instanceof Error && 'diagnostic' in error;
}

function finish(
  history: RecoveredHistory,
  acceptedLength: number,
  factsThrough: number,
  reasons: ReadonlySet<UnresolvedReason>,
  refusal?: Refusal,
): RetainedStepRecovery {
  const open = new Set(reasons);
  if (history.outcome.kind === 'unknown') open.add('outcome-unknown');
  if (!history.quiescenceProved) open.add('quiescence-unproved');
  if (!history.cleanupConfirmed) open.add('cleanup-unconfirmed');
  const ordered: UnresolvedReason[] = [];
  for (const reason of ORDER) {
    if (reason === 'conflicting-evidence' && refusal !== undefined)
      ordered.push(`refused:${refusal}`);
    if (open.has(reason)) ordered.push(reason);
  }
  return Object.freeze({
    historical: Object.freeze({ ...history, outcome: Object.freeze({ ...history.outcome }) }),
    unresolved: Object.freeze(ordered),
    acceptedLength,
    factsThrough,
    hold: 'retained' as const,
    retry: 'never' as const,
  });
}

function refused(reason: 'invalid-input' | 'boundary-mismatch'): RetainedStepRecovery {
  return finish(NOTHING_KNOWN, 0, 0, new Set([reason]));
}

function parseBoundary(
  value: unknown,
): { length: number; breaks: ReadonlySet<number> } | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { length, breaks } = value as { length?: unknown; breaks?: unknown };
  if (typeof length !== 'number' || !Number.isSafeInteger(length)) return undefined;
  if (length < 0 || length > MAX_PREFIX || !Array.isArray(breaks)) return undefined;
  const set = new Set<number>();
  for (const position of breaks as unknown[]) {
    if (typeof position !== 'number' || !Number.isSafeInteger(position)) return undefined;
    if (position < 1 || position > length || set.has(position)) return undefined;
    set.add(position);
  }
  return { length, breaks: set };
}

/** Restore a reader's replay state after a known break by feeding it the saved prefix again. */
function replay(reader: Reader, accepted: readonly unknown[]): Reader | undefined {
  let current = reader.disconnect();
  for (const batch of accepted) {
    const result = current.ingest(batch);
    if (result.diagnostic !== 'replay-progress' && result.diagnostic !== 'replay-complete') {
      return undefined;
    }
    current = result.reader;
  }
  return current;
}

/**
 * Pure, offline evaluation of what an already verified prefix of one retained
 * fixed read proved. It replays the prefix through the S0 intake and reducer
 * (the only place evidence is parsed or reduced) and reports the sticky facts
 * separately from everything that stays unresolved.
 *
 * Trust boundary: the caller has already verified the source of the evidence and
 * the prefix boundary; nothing here authenticates, persists or restarts anything,
 * and it says nothing about the current state of any host. The hold is always
 * retained and no retry is ever requested, even with fully positive evidence.
 *
 * Fail closed, in this order for every accepted batch: evidence beyond the
 * verified length refuses everything (`boundary-mismatch`); a known break inside
 * the batch refuses everything (`invalid-input`); a batch the reducer finds
 * contradictory with what came before it ends the evaluation (`conflicting-evidence`).
 * A refused batch (another attempt, revision, boot or generation, a stale
 * recheck, a rewritten record) also ends it. In both of the last two cases the
 * facts of the earlier, consistent batches remain, reported alone and never next
 * to the contradicting fact; the ended batch and what follows are not relied on.
 */
export function recoverRetainedStep(input: RetainedStepRecoveryInput): RetainedStepRecovery {
  // Callers may be untyped; treat the argument as untrusted data.
  const raw: unknown = input;
  const args =
    typeof raw === 'object' && raw !== null
      ? (raw as Partial<RetainedStepRecoveryInput>)
      : undefined;
  const boundary = parseBoundary(args?.verified);
  const batches: unknown = args?.batches;
  if (boundary === undefined || !Array.isArray(batches) || batches.length > MAX_PREFIX) {
    return refused('invalid-input');
  }

  let reader: Reader;
  try {
    reader = createRetainedStepIntake(args?.original);
  } catch (error) {
    if (!isDiagnosticError(error)) throw error;
    return refused('invalid-input');
  }

  const accepted: unknown[] = [];
  let hits = 0;
  let refusal: Refusal | undefined;
  let conflict = false;
  // The last state the reducer found consistent; the only source of reported facts.
  let trusted = { facts: reader.assessment, length: 0 };
  for (const batch of batches as unknown[]) {
    const previous = reader.cursor;
    const result = reader.ingest(batch);
    if (result.diagnostic !== 'accepted') {
      // A repeat is not a refusal but also not an exact prefix.
      if (!isRefusal(result.diagnostic)) return refused('invalid-input');
      refusal = result.diagnostic;
      reader = result.reader;
      break;
    }
    reader = result.reader;
    accepted.push(batch);
    if (reader.cursor > boundary.length) return refused('boundary-mismatch');
    for (const position of boundary.breaks) {
      if (position > previous && position < reader.cursor) return refused('invalid-input');
    }
    if (reader.assessment.blocked) {
      conflict = true;
      break;
    }
    trusted = { facts: reader.assessment, length: reader.cursor };
    if (boundary.breaks.has(reader.cursor)) {
      hits += 1;
      const restored = replay(reader, accepted);
      if (restored === undefined) return refused('invalid-input');
      reader = restored;
    }
  }

  const reasons = new Set<UnresolvedReason>();
  if (hits > 0) reasons.add('continuity-gap');
  if (conflict) reasons.add('conflicting-evidence');
  if (trusted.length === 0 && refusal === undefined && !conflict) reasons.add('no-evidence');
  if (trusted.length < boundary.length) reasons.add('prefix-incomplete');
  return finish(
    {
      outcome: trusted.facts.outcome,
      quiescenceProved: trusted.facts.quiescenceProved,
      cleanupConfirmed: trusted.facts.cleanupConfirmed,
    },
    reader.cursor,
    trusted.length,
    reasons,
    refusal,
  );
}
