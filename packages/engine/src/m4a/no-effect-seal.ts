// The seal of the evidence that a lost attempt had no effect (ADR 0057, Delivery slice 4c.2).
//
// A lost attempt is released only on a final refusal of exactly that attempt that the receiver recorded in its order, and
// only the receiver says it did: the composition of the executor asks the receiver authority behind its own port
// (`apps/api/src/m4a/m4a-decisions.ts`, `inspectRefusal`), and puts this seal on what that one answer showed: the look at
// the slot made in the same turn of the receiver (the observation, `purpose: 'reconcile'`, sealed whatever it shows, so a
// look that no longer supports earlier evidence is recorded too), the receiver's installation and the envelope the look
// was made for, and, when it holds one, what the receiver's record of the refusal names (the operation, the approval, the
// source and the place of the refusal in its order; all null when it holds none). The orchestration's one writer of that evidence
// (`M4aOrchestrationStore.recordNoEffectEvidence`) takes nothing else, and compares every name with the run's own records
// under its locks. The seal attests that this process read the answer; it is no proof of anything the store does not
// check again.
//
// The issuer is kept out of the public index of the engine (`./m4a-no-effect-issuer`), and a static test over the
// sources of the repository holds every module but an allowlist away from it. Like the other seals, it separates the
// callers in this process from one another; it does not stand against code that holds the runtime credentials of the
// database, nor against code in the process that deliberately evades the static test (ADR 0057, "Trust boundary").

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { canonicalJson } from '../plan.js';
import { InvalidDataError } from '../store.js';
import { m4aSnapshot } from './operations.js';
import type { NewM4aObservation } from './records.js';

/** What the receiver's record of a refusal names, as its answer gave it. */
export interface M4aNoEffectRefusal {
  readonly operation: 'create' | 'remove';
  readonly approvalId: string;
  /** For a remove, the create it was to undo; null for a create. */
  readonly sourceAttemptId: string | null;
  /** The place of the refusal in the receiver order. */
  readonly refusalSeq: number;
}

/** The evidence as the composition read it from one answer of its receiver, with the IDs it made for it. */
export interface M4aNoEffectToSeal extends NewM4aObservation {
  readonly evidenceId: string;
  /** The host key of the receiver that answered. */
  readonly hostPin: string;
  /** The envelope of the binding the look was made for. */
  readonly envelopeHash: string;
  /** The receiver's record of a refusal of the attempt; every one of these null when it holds none. */
  readonly operation: M4aNoEffectRefusal['operation'] | null;
  readonly approvalId: string | null;
  readonly sourceAttemptId: string | null;
  readonly refusalSeq: number | null;
}

/** The evidence with the seal of this process over every field. */
export interface M4aSealedNoEffect extends M4aNoEffectToSeal {
  readonly seal: string;
}

/** The evidence the seal was checked for. */
export interface M4aUnsealedNoEffect {
  readonly evidenceId: string;
  readonly observation: NewM4aObservation;
  readonly hostPin: string;
  readonly envelopeHash: string;
  /** Null when the receiver holds no refusal (no place in its order was given). */
  readonly refusal: M4aNoEffectRefusal | null;
}

const OBSERVATION_FIELDS = [
  'observationId',
  'runId',
  'attemptId',
  'purpose',
  'observedAt',
  'targetAlias',
  'targetEpoch',
  'accessRevision',
  'destinationRevision',
  'slot',
  'ownerAttemptId',
  'unrelatedEntries',
  'noLateWriter',
  'ledger',
] as const satisfies readonly (keyof NewM4aObservation)[];

const REFUSAL_FIELDS = [
  'operation',
  'approvalId',
  'sourceAttemptId',
  'refusalSeq',
] as const satisfies readonly (keyof M4aNoEffectRefusal)[];

/** Every field the seal covers. */
const FIELDS = [
  'evidenceId',
  ...OBSERVATION_FIELDS,
  'hostPin',
  'envelopeHash',
  ...REFUSAL_FIELDS,
] as const satisfies readonly (keyof M4aNoEffectToSeal)[];

/** Made when the process loads this module and never leaves it: a stored or forwarded seal is worthless elsewhere. */
const SEAL_KEY = randomBytes(32);

const pick = (
  value: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): Record<string, unknown> => Object.fromEntries(keys.map((key) => [key, value[key]]));

const sealOf = (fields: Readonly<Record<string, unknown>>): string =>
  createHmac('sha256', SEAL_KEY)
    .update(canonicalJson({ kind: 'swellwright.m4a.no_effect', fields: pick(fields, FIELDS) }))
    .digest('hex');

/** Every field is there and none is an object (the store checks each value against the contract). */
const complete = (fields: Readonly<Record<string, unknown>>): boolean =>
  FIELDS.every((key) => {
    const field = fields[key];
    return field !== undefined && (typeof field !== 'object' || field === null);
  });

/**
 * Seals the evidence the composition read from one answer of its receiver. A copy is sealed and frozen, so what the
 * caller does to its object afterwards is not what was sealed. A field that is missing is refused (`InvalidDataError`).
 */
export function m4aIssueNoEffect(given: M4aNoEffectToSeal): M4aSealedNoEffect {
  let fields: Record<string, unknown>;
  let seal: string;
  try {
    fields = pick(m4aSnapshot(given) as unknown as Readonly<Record<string, unknown>>, FIELDS);
    if (!complete(fields)) {
      throw new Error('incomplete');
    }
    seal = sealOf(fields);
  } catch {
    throw new InvalidDataError('The evidence of no effect is sealed with every one of its fields.');
  }
  return Object.freeze({ ...(fields as unknown as M4aNoEffectToSeal), seal });
}

/**
 * The evidence, when the value is one this process sealed with exactly these fields and nothing else; otherwise an
 * `InvalidDataError` with a fixed text (nothing is written).
 */
export function m4aUnsealNoEffect(value: unknown): M4aUnsealedNoEffect {
  const refuse = (): never => {
    throw new InvalidDataError(
      'The evidence of no effect was not read from the receiver of the composition.',
    );
  };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return refuse();
  }
  const given = value as Readonly<Record<string, unknown>>;
  if (canonicalJson(Object.keys(given).sort()) !== canonicalJson([...FIELDS, 'seal'].sort())) {
    return refuse();
  }
  // Every field is read once, into a plain copy: what is checked is what is returned.
  const record = pick(given, [...FIELDS, 'seal']);
  const seal = record['seal'];
  if (!complete(record) || typeof seal !== 'string' || !/^[0-9a-f]{64}$/u.test(seal)) {
    return refuse();
  }
  let expected: string;
  try {
    expected = sealOf(record);
  } catch {
    return refuse();
  }
  if (!timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(seal, 'hex'))) {
    return refuse();
  }
  return {
    evidenceId: record['evidenceId'] as string,
    observation: pick(record, OBSERVATION_FIELDS) as unknown as NewM4aObservation,
    hostPin: record['hostPin'] as string,
    envelopeHash: record['envelopeHash'] as string,
    // A refusal is one with a place in the order; what else it names the store compares with the run's records.
    refusal:
      record['refusalSeq'] === null
        ? null
        : (pick(record, REFUSAL_FIELDS) as unknown as M4aNoEffectRefusal),
  };
}
