// The seal of a receiver's acknowledgement that a revocation took effect (ADR 0057, Delivery slice 4c.1).
//
// A revocation is effective only at its place in the receiver order, and only the receiver says which place that is and
// at what time of its own clock (`receiverSeq`, `effectiveAt`). The orchestration's one writer of that fact
// (`M4aOrchestrationStore.recordRevocationAck`) takes it only with the seal of this process, which the composition of the
// executor puts on the live answer of the receiver it is composed with (`apps/api/src/m4a/m4a-decisions.ts`), for one
// revocation request: its run, its approval, its idempotency key and the installation of the request. No caller hands the
// writer a place in the order or a time. The issuer is kept out of the public index of the engine
// (`./m4a-revocation-issuer`), and a static test over the sources of the repository holds every module but an allowlist
// away from it.
//
// Like the seal of an observation, it separates the callers in this process from one another; it does not stand against
// code that holds the runtime credentials of the database, nor against code in the process that deliberately evades the
// static test (ADR 0057, "Trust boundary").

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { canonicalJson } from '../plan.js';
import { InvalidDataError } from '../store.js';
import { m4aSnapshot } from './operations.js';

/** What the receiver acknowledged, for which revocation request, as the composition read it from its live answer. */
export interface M4aRevocationAckToSeal {
  readonly runId: string;
  readonly approvalId: string;
  /** The idempotency key of the revocation request the acknowledgement answers. */
  readonly idempotencyKey: string;
  /** The installation of the request the receiver that answered belongs to. */
  readonly targetEpoch: number;
  /** The place of the revocation in the receiver order. */
  readonly receiverSeq: number;
  /** The receiver's own time of it, as its answer gave it (an instant in UTC with `Z`). */
  readonly effectiveAt: string;
}

/** An acknowledgement with the seal of this process over every field. */
export interface M4aSealedRevocationAck extends M4aRevocationAckToSeal {
  readonly seal: string;
}

const FIELDS = [
  'runId',
  'approvalId',
  'idempotencyKey',
  'targetEpoch',
  'receiverSeq',
  'effectiveAt',
] as const satisfies readonly (keyof M4aRevocationAckToSeal)[];

/** Made when the process loads this module and never leaves it: a stored or forwarded seal is worthless elsewhere. */
const SEAL_KEY = randomBytes(32);

const pick = (
  value: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): Record<string, unknown> => Object.fromEntries(keys.map((key) => [key, value[key]]));

const sealOf = (fields: Readonly<Record<string, unknown>>): string =>
  createHmac('sha256', SEAL_KEY)
    .update(canonicalJson({ kind: 'swellwright.m4a.revocation_ack', fields: pick(fields, FIELDS) }))
    .digest('hex');

/** Every field is there with its type: text for the identifiers and the time, a number for the epoch and the place. */
const complete = (fields: Readonly<Record<string, unknown>>): boolean =>
  FIELDS.every((key) =>
    key === 'targetEpoch' || key === 'receiverSeq'
      ? typeof fields[key] === 'number'
      : typeof fields[key] === 'string',
  );

/**
 * Seals an acknowledgement the composition read from the live answer of its receiver. A copy is sealed and frozen, so
 * what the caller does to its object afterwards is not what was sealed. The store still checks every field against the
 * run, its request, its decision and its revocation inside its transaction. A field that is missing, or of another type,
 * is refused (`InvalidDataError`).
 */
export function m4aIssueRevocationAck(given: M4aRevocationAckToSeal): M4aSealedRevocationAck {
  let fields: Record<string, unknown>;
  let seal: string;
  try {
    fields = pick(m4aSnapshot(given) as unknown as Readonly<Record<string, unknown>>, FIELDS);
    if (!complete(fields)) {
      throw new Error('incomplete');
    }
    seal = sealOf(fields);
  } catch {
    throw new InvalidDataError('An acknowledgement is sealed with every one of its fields.');
  }
  return Object.freeze({ ...(fields as unknown as M4aRevocationAckToSeal), seal });
}

/**
 * The acknowledgement, when the value is one this process sealed with exactly these fields and nothing else; otherwise
 * an `InvalidDataError` with a fixed text (nothing is written).
 */
export function m4aUnsealRevocationAck(value: unknown): M4aRevocationAckToSeal {
  const refuse = (): never => {
    throw new InvalidDataError(
      'The acknowledgement was not read from the receiver of the composition.',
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
  return pick(record, FIELDS) as unknown as M4aRevocationAckToSeal;
}
