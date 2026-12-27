// The seal of an observation that the trusted receiver adapter made (ADR 0057, Delivery slice 4b).
//
// What an observation says about a late writer and the ledger (`noLateWriter`, `ledger`) may come only from the live answer
// of the receiver to one look, read by the receiver adapter of the API (`apps/api/src/m4a/m4a-emulator-adapter.ts`), never
// from a client, a step checkpoint or any other caller. The orchestration's one product path that writes an observation
// under a live hold (`M4aOrchestrationStore.recordHeldObservation`) takes only an observation that carries the seal of this
// process over exactly its fields: the issuer is kept out of the public index of the engine (`./m4a-observation-issuer`),
// and a test of the API holds every product module but the adapter away from it.
//
// The seal separates the callers in this process from one another. It does not stand against code that holds the runtime
// credentials of the database (the same limit as the send token, ADR 0057 "Trust boundary").

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { canonicalJson } from '../plan.js';
import { InvalidDataError } from '../store.js';
import { m4aSnapshot } from './operations.js';
import type { NewM4aObservation } from './records.js';

/** An observation as the receiver adapter made it, with the seal of this process over every field. */
export interface M4aSealedObservation extends NewM4aObservation {
  readonly seal: string;
}

/** Every field the seal covers: all of an observation as it was made, in a fixed order. */
const FIELDS = [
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

/** Made when the process loads this module and never leaves it: a stored or forwarded seal is worthless elsewhere. */
const SEAL_KEY = randomBytes(32);

const fieldsOf = (value: Readonly<Record<string, unknown>>): Record<string, unknown> =>
  Object.fromEntries(FIELDS.map((key) => [key, value[key]]));

const sealOf = (fields: Readonly<Record<string, unknown>>): string =>
  createHmac('sha256', SEAL_KEY)
    .update(canonicalJson({ kind: 'swellwright.m4a.observation', fields: fieldsOf(fields) }))
    .digest('hex');

/**
 * Seals an observation the receiver adapter built from the live answer of one look. A copy is sealed and frozen, so what
 * the caller does to its object afterwards is not what was sealed. The store still checks every field against the run,
 * its request and the contract inside its transaction. A field that is missing is refused (`InvalidDataError`).
 */
export function m4aIssueObservation(given: NewM4aObservation): M4aSealedObservation {
  const copy = m4aSnapshot(given) as unknown as Readonly<Record<string, unknown>>;
  const fields = fieldsOf(copy);
  let seal: string;
  try {
    if (FIELDS.some((key) => fields[key] === undefined)) {
      throw new Error('missing');
    }
    seal = sealOf(fields);
  } catch {
    throw new InvalidDataError('An observation is sealed with every one of its fields.');
  }
  return Object.freeze({ ...(fields as unknown as NewM4aObservation), seal });
}

/**
 * The observation, when the value is one this process sealed with exactly these fields and nothing else; otherwise an
 * `InvalidDataError` with a fixed text (nothing is written).
 */
export function m4aUnsealObservation(value: unknown): NewM4aObservation {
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
  const record: Readonly<Record<string, unknown>> = Object.fromEntries(
    [...FIELDS, 'seal'].map((key) => [key, given[key]]),
  );
  if (
    FIELDS.some((key) => {
      const field = record[key];
      return field === undefined || (typeof field === 'object' && field !== null);
    })
  ) {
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
  return fieldsOf(record) as unknown as NewM4aObservation;
}
