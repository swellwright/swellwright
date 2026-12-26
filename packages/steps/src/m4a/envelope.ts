// The canonical admission envelope of M4a and its hash (ADR 0054, "Action admission"; ADR 0057).
//
// `M4aBinding.envelopeHash` is the SHA-256 of this text: the binding without its own hash, under a fixed kind and the
// envelope version, written as the strict canonical JSON of the engine (keys sorted, no white space). A decision names the
// hash, so an approval holds for this envelope and no other; the receiver computes it again from what it was given and
// refuses a binding whose hash does not match. A golden test pins the text: a change of format is a new envelope version.

import { M4A_ENVELOPE_VERSION, type M4aBinding } from '@swellwright/contracts';
import { canonicalJson, sha256Hex } from '@swellwright/engine';

export const M4A_ENVELOPE_KIND = 'swellwright.m4a.admission-envelope';

/** Every field of the binding that the envelope covers: all of them except the hash itself. */
export const M4A_ENVELOPE_FIELDS = [
  'envelopeVersion',
  'planHash',
  'direction',
  'action',
  'runId',
  'attemptId',
  'rollbackOfAttemptId',
  'targetEpoch',
  'admissionGeneration',
  'labSetRevision',
  'evidenceId',
  'evidenceExpiresAt',
  'hostPin',
  'accessRevision',
  'destinationRevision',
  'helperDigest',
  'slot',
  'policyVersion',
  'notBefore',
  'notAfter',
] as const satisfies readonly Exclude<keyof M4aBinding, 'envelopeHash'>[];

export type M4aEnvelopeFields = Omit<M4aBinding, 'envelopeHash'>;

/** The canonical text of the envelope that `envelopeHash` is the hash of. */
export function m4aEnvelopeText(binding: M4aEnvelopeFields): string {
  const fields = Object.fromEntries(M4A_ENVELOPE_FIELDS.map((key) => [key, binding[key]]));
  return canonicalJson({ kind: M4A_ENVELOPE_KIND, version: M4A_ENVELOPE_VERSION, binding: fields });
}

export function m4aEnvelopeHash(binding: M4aEnvelopeFields): string {
  return sha256Hex(m4aEnvelopeText(binding));
}

/** The binding with its hash filled in from the other fields. */
export function sealM4aBinding(binding: M4aEnvelopeFields): M4aBinding {
  return { ...binding, envelopeHash: m4aEnvelopeHash(binding) };
}
