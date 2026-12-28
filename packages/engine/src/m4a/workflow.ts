// Which runs are M4a runs (ADR 0057), and the refusal every generic entry point gives them.
//
// An M4a run is a run of one of the two immutable workflow keys of the contract. Its run row moves only together with the
// M4a records that justify the move (the request, the decision, the reservation, the outcome), in one transaction of the
// M4a orchestration (`orchestration.ts`). The generic port of the engine cannot keep that rule, so both stores refuse an
// M4a run at every entry point that would move it on its own: creating it, a person's event, a cancel or pause flag, the
// generic claim and the generic finish. A generic worker never takes one, and could never complete one as succeeded.

import {
  M4A_ERROR_MESSAGES,
  M4A_WORKFLOW_KEYS,
  M4aKeptErrorCodeSchema,
  M4aErrorReasonSchema,
  type M4aDirection,
  type M4aKeptErrorCode,
  type M4aErrorReason,
} from '@swellwright/contracts';

import { FenceLostError, InvalidDataError, StateConflictError } from '../store.js';

/** The workflow keys of M4a, each with its direction. */
export const M4A_WORKFLOW_DIRECTIONS: Readonly<Record<string, M4aDirection>> = Object.freeze({
  [M4A_WORKFLOW_KEYS.apply]: 'apply',
  [M4A_WORKFLOW_KEYS.rollback]: 'rollback',
});

/** The workflow keys of M4a, as a list (for the selection of a store). */
export const M4A_WORKFLOW_KEY_LIST: readonly string[] = Object.freeze([
  M4A_WORKFLOW_KEYS.apply,
  M4A_WORKFLOW_KEYS.rollback,
]);

/** The direction of an M4a workflow key, or null for any other key. */
export function m4aDirectionOf(workflowKey: string): M4aDirection | null {
  return Object.hasOwn(M4A_WORKFLOW_DIRECTIONS, workflowKey)
    ? (M4A_WORKFLOW_DIRECTIONS[workflowKey] ?? null)
    : null;
}

export function isM4aWorkflow(workflowKey: string): boolean {
  return m4aDirectionOf(workflowKey) !== null;
}

/**
 * Whether the generic `appendEvent` of a claim holder may write this type into the timeline of a run of this workflow: an
 * M4a record's event (`m4a.*`) is written only with its record, for any run, and nothing at all is appended to the
 * timeline of an M4a run through it (not a move, not a step, not a lock event): every event of an M4a run is written by
 * the store of what it reports, so a holder cannot forge one in a timeline the console shows.
 */
export function isGenericEventAllowed(workflowKey: string, type: string): boolean {
  return !type.startsWith('m4a.') && !isM4aWorkflow(workflowKey);
}

/** The generic entry points that refuse an M4a run: a closed list, so a refusal never carries a caller's text. */
export const M4A_GENERIC_ENTRIES = [
  'createRun',
  'applyEvent',
  'requestCancel',
  'requestPause',
  'finishRun',
  'appendEvent',
  'recordRequest',
  'recordDecision',
  'requestRevocation',
  'recordRevocationEffect',
  'reserve',
  'recordEvidence',
  'recordOutcome',
  'resolveNoEffect',
  'recordObservation',
  'registerRun',
  'setRun',
] as const;
export type M4aGenericEntry = (typeof M4A_GENERIC_ENTRIES)[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/**
 * A generic entry point of a store was asked to create, move, claim or finish an M4a run. It writes nothing: an M4a run
 * moves only in the M4a transactions, together with its records and their strict audit. Its text is fixed: the entry of a
 * closed list, and the run only when its ID is a canonical UUID.
 */
export class M4aGenericEntryError extends StateConflictError {
  readonly runId: string | null;
  readonly entry: M4aGenericEntry;

  constructor(entry: M4aGenericEntry, runId: string | null) {
    const id = runId !== null && UUID.test(runId) ? runId : null;
    super(
      `${entry} refuses an M4a run${id === null ? '' : ` (${id})`}: it moves only in the M4a transactions.`,
    );
    this.entry = entry;
    this.runId = id;
  }
}

/**
 * A holder write of an M4a run (a renewal, a lock, a step) was refused: the claim is not the run's now, or its lease ran
 * out by the store's clock. Its text is fixed, as every M4a refusal is: no worker name, fence or state from the caller.
 */
export function m4aHoldLost(runId: string): FenceLostError {
  const id = UUID.test(runId) ? runId : null;
  return new FenceLostError(
    runId,
    `The M4a run${id === null ? '' : ` ${id}`} is not held with this claim, or its lease ran out.`,
  );
}

/**
 * The failure of a step of an M4a run, as the run store writes it: a code of the contract's closed list, and its text from
 * the contract (`M4A_ERROR_MESSAGES`), never the caller's. Nothing a receiver, a helper or a library printed reaches the
 * step or its event. Anything else is refused with a fixed text, before anything is written. Ordinary runs keep their own
 * codes and cleaned messages.
 */
export function m4aStepFailure(code: string): {
  readonly code: M4aKeptErrorCode;
  readonly message: string;
} {
  // Only a code a refusal is kept with: one that only a command answers with (`m4a_self_approval_unconfirmed`) is no
  // failure of a step.
  const parsed = M4aKeptErrorCodeSchema.safeParse(code);
  if (!parsed.success) {
    throw new InvalidDataError('A step of an M4a run fails only with a code of the contract.');
  }
  return { code: parsed.data, message: M4A_ERROR_MESSAGES[parsed.data] };
}

/**
 * Why a step of an M4a run went back to `pending`: a reason of the contract's closed list (`M4aErrorReason`), written as
 * it is. A free text is refused with a fixed text, before anything is written.
 */
export function m4aDeferReason(reason: string): M4aErrorReason {
  const parsed = M4aErrorReasonSchema.safeParse(reason);
  if (!parsed.success) {
    throw new InvalidDataError(
      'A step of an M4a run is put back only with a reason of the contract.',
    );
  }
  return parsed.data;
}
