// The seal of an observation that the trusted receiver adapter made (ADR 0057, Delivery slice 4b).
//
// What an observation says about a late writer and the ledger (`noLateWriter`, `ledger`) may come only from the live answer
// of the receiver to one look, read by the receiver adapter of the API (`apps/api/src/m4a/m4a-emulator-adapter.ts`), never
// from a client, a step checkpoint or any other caller. The orchestration's one product path that writes an observation
// under a live hold (`M4aOrchestrationStore.recordHeldObservation`) takes only an observation that carries the seal of this
// process over exactly its fields and the envelope hash of the binding the look was made for (which is checked against
// the run's request under its lock and is not stored). The issuer is kept out of the public index of the engine
// (`./m4a-observation-issuer`), and a static test over the sources of the repository holds every module but an
// allowlist away from it.
//
// The seal separates the callers in this process from one another. It does not stand against code that holds the runtime
// credentials of the database, nor against code in the process that deliberately evades the static test (a computed
// import): both are outside the trust model (ADR 0057, "Trust boundary").

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { canonicalJson } from '../plan.js';
import { InvalidDataError } from '../store.js';
import { m4aSnapshot } from './operations.js';
import type { NewM4aObservation } from './records.js';

/** An observation as the receiver adapter made it, and the envelope of the binding it was made for. */
export interface M4aObservationToSeal extends NewM4aObservation {
  readonly envelopeHash: string;
}

/** An observation as the receiver adapter made it, with the seal of this process over every field. */
export interface M4aSealedObservation extends M4aObservationToSeal {
  readonly seal: string;
}

/** An observation the seal was checked for, and the envelope it was made for. */
export interface M4aUnsealedObservation {
  readonly observation: NewM4aObservation;
  readonly envelopeHash: string;
}

/** The fields of an observation as it is recorded, in a fixed order. */
const RECORD_FIELDS = [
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

/** Every field the seal covers. */
const FIELDS = [
  ...RECORD_FIELDS,
  'envelopeHash',
] as const satisfies readonly (keyof M4aObservationToSeal)[];

/** Made when the process loads this module and never leaves it: a stored or forwarded seal is worthless elsewhere. */
const SEAL_KEY = randomBytes(32);

const pick = (
  value: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): Record<string, unknown> => Object.fromEntries(keys.map((key) => [key, value[key]]));

const sealOf = (fields: Readonly<Record<string, unknown>>): string =>
  createHmac('sha256', SEAL_KEY)
    .update(canonicalJson({ kind: 'swellwright.m4a.observation', fields: pick(fields, FIELDS) }))
    .digest('hex');

/** Every field is there, and none is an object. */
const complete = (fields: Readonly<Record<string, unknown>>): boolean =>
  FIELDS.every((key) => {
    const field = fields[key];
    return field !== undefined && (typeof field !== 'object' || field === null);
  });

/**
 * Seals an observation the receiver adapter built from the live answer of one look, with the envelope hash of the
 * binding it looked for. A copy is sealed and frozen, so what the caller does to its object afterwards is not what was
 * sealed. The store still checks every field against the run, its request and the contract inside its transaction. A
 * field that is missing is refused (`InvalidDataError`).
 */
export function m4aIssueObservation(given: M4aObservationToSeal): M4aSealedObservation {
  const copy = m4aSnapshot(given) as unknown as Readonly<Record<string, unknown>>;
  const fields = pick(copy, FIELDS);
  let seal: string;
  try {
    if (!complete(fields) || typeof fields['envelopeHash'] !== 'string') {
      throw new Error('incomplete');
    }
    seal = sealOf(fields);
  } catch {
    throw new InvalidDataError('An observation is sealed with every one of its fields.');
  }
  return Object.freeze({ ...(fields as unknown as M4aObservationToSeal), seal });
}

/**
 * The observation and its envelope, when the value is one this process sealed with exactly these fields and nothing
 * else; otherwise an `InvalidDataError` with a fixed text (nothing is written).
 */
export function m4aUnsealObservation(value: unknown): M4aUnsealedObservation {
  const refuse = (): never => {
    throw new InvalidDataError('The observation was not made by the trusted receiver adapter.');
  };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return refuse();
  }
  const given = value as Readonly<Record<string, unknown>>;
  const keys = Object.keys(given).sort();
  if (canonicalJson(keys) !== canonicalJson([...FIELDS, 'seal'].sort())) {
    return refuse();
  }
  // Every field is read once, into a plain copy: what is checked is what is returned.
  const record = pick(given, [...FIELDS, 'seal']);
  if (!complete(record) || typeof record['envelopeHash'] !== 'string') {
    return refuse();
  }
  const seal = record['seal'];
  if (typeof seal !== 'string' || !/^[0-9a-f]{64}$/u.test(seal)) {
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
    observation: pick(record, RECORD_FIELDS) as unknown as NewM4aObservation,
    envelopeHash: record['envelopeHash'],
  };
}
