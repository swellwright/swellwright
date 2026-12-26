// The port between the M4a steps and the receiver of the one lab action (ADR 0057, "Receiver contract").
//
// Three operations and nothing else: `dispatchCreate`, `dispatchRemove` and `observe`. A request carries the binding the
// approval was given for and the claim of that approval, never a host, an address, a path, a command, a credential, a
// payload or an executable; the receiver knows its own slot and helper. An answer to a dispatch is one of four kinds, and
// only the first two speak for the attempt; they name the attempt and the envelope they are the final record of:
//   - `refused`: the receiver did not admit this attempt and never will. It is a definite rejection with no possible effect:
//     a receiver that refuses burns the attempt in its ledger (or, when it cannot write its ledger, will never admit anything
//     under this installation again), so a later delivery of the same attempt cannot be admitted either.
//   - `terminal`: the receiver admitted the operation (its record of the admission, with its place in the receiver order, is
//     part of the answer), did it, and its writer has ended. A repeated delivery gets the recorded answer (`replayed`), and
//     nothing is done twice.
//   - `rejected`: the receiver did not take this delivery (it is not a request it reads, it is not for this operation, or it
//     is addressed to another installation) and recorded nothing. That is what happened to one delivery, not to the attempt:
//     another delivery of the same attempt may still be admitted.
//   - `unknown`: anything else. A lost reply, a crash, a delivery still queued: send, admission or effect is uncertain.
// A sender takes a `refused` or `terminal` answer as the outcome of its attempt only when it names that attempt, its envelope
// and, for `terminal`, the effect the attempt was for; any other answer is unknown.
// Nothing the receiver says is free text: every field is a number, a flag, a time, an identifier or a member of a closed list.

import { z } from 'zod';

import {
  DestinationRevisionSchema,
  M4A_LEDGER_FINDINGS,
  M4A_SLOT_FINDINGS,
  M4A_STALE_REASONS,
  M4aAdmissionSchema,
  M4aBindingSchema,
  M4aErrorCodeSchema,
  M4aErrorReasonSchema,
  M4aModeSchema,
  M4aStaleReasonSchema,
  M4aUncertaintySchema,
  Sha256Schema,
  type M4aErrorCode,
  type M4aErrorReason,
  type M4aMode,
  type M4aStaleReason,
} from '@swellwright/contracts';
import {
  M4A_POLICY_CHECKS,
  type M4aPolicyCheck,
  type M4aPolicyDecision,
} from '@swellwright/policy';

const PositiveInt = z.number().int().min(1).max(2_147_483_647);

/**
 * An identifier in its canonical form: a UUID in lower case. Identifiers are keys of the ledger (attempts, approvals,
 * revocations) and are compared and hashed as strings, so the same UUID in other letters would be another key: it is
 * refused at the port, never folded.
 */
export const M4aIdSchema = z
  .uuid()
  .refine((value) => value === value.toLowerCase(), 'Use the canonical lower-case form.');

const BINDING_IDS = ['runId', 'attemptId', 'rollbackOfAttemptId', 'evidenceId'] as const;

/**
 * What the sender says about the approval it holds for the attempt. The receiver takes the decision from it (the control
 * plane is trusted, ADR 0057 "Restore and trust"), but checks the time against it on its own clock and the revocation in
 * its own order: neither the age of the approval nor whether it was revoked is the sender's to say.
 */
export const M4aApprovalClaimSchema = z.strictObject({
  id: M4aIdSchema,
  planHash: Sha256Schema,
  envelopeHash: Sha256Schema,
  decidedAt: z.iso.datetime(),
  decidedBy: z.literal('interactive_owner'),
  stepUp: z.literal(true),
  selfApproval: z.boolean(),
  selfApprovalConfirmed: z.boolean(),
});
export type M4aApprovalClaim = z.infer<typeof M4aApprovalClaimSchema>;

/**
 * The binding with no key that the contract does not name (an unknown key is refused, never dropped), with the rules of
 * the binding (the action follows the direction, the window ends after it starts, ...) and its identifiers in their
 * canonical form.
 */
const StrictBindingSchema = z.strictObject(M4aBindingSchema.shape).superRefine((binding, ctx) => {
  const checked = M4aBindingSchema.safeParse(binding);
  if (!checked.success) {
    for (const issue of checked.error.issues) {
      ctx.addIssue({ code: 'custom', path: issue.path.map(String), message: issue.message });
    }
  }
  for (const key of BINDING_IDS) {
    const value = binding[key];
    if (value !== null && !M4aIdSchema.safeParse(value).success) {
      ctx.addIssue({ code: 'custom', path: [key], message: 'Use the canonical lower-case form.' });
    }
  }
});

export const M4aDispatchRequestSchema = z.strictObject({
  binding: StrictBindingSchema,
  approval: M4aApprovalClaimSchema,
});
export type M4aDispatchRequest = z.infer<typeof M4aDispatchRequestSchema>;

export const M4aObserveRequestSchema = z.strictObject({
  /** The installation the caller expects; the answer says which one was looked at. */
  targetEpoch: PositiveInt,
  /**
   * The sealed binding of the attempt to look at. The receiver checks that it hashes to its own `envelopeHash` and that it is
   * the envelope it saw this attempt with. It takes no time from it, and none from the caller: for an attempt it never saw it
   * proves no absence of a late writer (another envelope of the same attempt may still be queued).
   */
  attempt: z.strictObject({ binding: StrictBindingSchema }).nullable(),
  /** The access that is current now; an observation does not use the revisions of the original admission. */
  accessRevision: DestinationRevisionSchema,
  destinationRevision: DestinationRevisionSchema,
  /** The helper the control plane trusts now: what another helper reports is not evidence. */
  helperDigest: Sha256Schema,
});
export type M4aObserveRequest = z.infer<typeof M4aObserveRequestSchema>;

/**
 * Why an attempt (or, for an observation, a look) was refused, by the side that refused it. The receiver's causes come
 * first; the last three are the sender's. A sender's refusal is the outcome of an attempt only when the store closed the
 * attempt without dispatch (`M4aSenderPort.abandonDispatch`); a sender that lost the claim, or does not know whether it won
 * it, has no refusal: its answer is unknown.
 */
export const M4A_REFUSAL_CAUSES = [
  'disabled',
  'request_invalid',
  'other_installation',
  'ledger_unusable',
  'disarmed',
  'helper_unverified',
  'authority_unavailable',
  'approval_consumed',
  'slot_quarantined',
  'source_unknown',
  'source_unresolved',
  'source_removed',
  'access_not_current',
  'policy',
  'not_reserved',
  'binding_mismatch',
  'sender_policy',
] as const;
export type M4aRefusalCause = (typeof M4A_REFUSAL_CAUSES)[number];

export const M4aRefusalSchema = z.strictObject({
  cause: z.enum(M4A_REFUSAL_CAUSES),
  /** The error of the contract a client is shown for it, with the reason its code may carry. */
  code: M4aErrorCodeSchema,
  reason: M4aErrorReasonSchema.nullable(),
  staleReasons: z.array(M4aStaleReasonSchema).max(M4A_STALE_REASONS.length),
  /** For a refusal of the policy, the checks that refused. */
  checks: z.array(z.enum(M4A_POLICY_CHECKS)).max(M4A_POLICY_CHECKS.length),
  /** The attempt to look up, for a code that names one (an unresolved attempt that holds the slot). */
  attemptId: z.uuid().nullable(),
});
export type M4aRefusal = z.infer<typeof M4aRefusalSchema>;

/**
 * Why the receiver did not take a delivery. None of them is about the attempt: `request_invalid`, a request it does not read
 * (or a binding that does not hash to its own name); `wrong_operation`, a create sent as a remove or the reverse;
 * `other_installation`, an envelope for another host pin or installation epoch; `disabled`, a disabled build, which has no
 * ledger to make a refusal final.
 */
export const M4A_REJECTIONS = [
  'request_invalid',
  'wrong_operation',
  'other_installation',
  'disabled',
] as const;
export type M4aRejection = (typeof M4A_REJECTIONS)[number];

export const M4A_EFFECTS = ['created', 'removed'] as const;
export type M4aEffect = (typeof M4A_EFFECTS)[number];

export const M4aDispatchResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('refused'),
    /** The attempt and the envelope this refusal is the final record of. */
    attemptId: M4aIdSchema,
    envelopeHash: Sha256Schema,
    refusal: M4aRefusalSchema,
    /** The answer is the one recorded for an earlier delivery of the same attempt. */
    replayed: z.boolean(),
    /** The place of the recorded refusal in the receiver order; `null` when nothing could be recorded. */
    receiverSeq: PositiveInt.nullable(),
  }),
  z.strictObject({
    kind: z.literal('terminal'),
    /** The attempt and the envelope that were admitted. */
    attemptId: M4aIdSchema,
    envelopeHash: Sha256Schema,
    effect: z.enum(M4A_EFFECTS),
    admission: M4aAdmissionSchema,
    replayed: z.boolean(),
  }),
  z.strictObject({ kind: z.literal('rejected'), rejection: z.enum(M4A_REJECTIONS) }),
  z.strictObject({ kind: z.literal('unknown'), uncertainty: M4aUncertaintySchema }),
]);
export type M4aDispatchResult = z.infer<typeof M4aDispatchResultSchema>;

export const M4aObservationFindingSchema = z
  .strictObject({
    /** The installation that was looked at. */
    targetEpoch: PositiveInt,
    /**
     * The envelope the finding speaks for: the one the receiver saw the attempt with, `null` when it never saw it. A proof
     * holds for that envelope and no other.
     */
    envelopeHash: Sha256Schema.nullable(),
    slot: z.enum(M4A_SLOT_FINDINGS),
    ownerAttemptId: M4aIdSchema.nullable(),
    unrelatedEntries: z.enum(['unchanged', 'changed', 'unknown']),
    noLateWriter: z.enum(['proven', 'not_proven']),
    ledger: z.enum(M4A_LEDGER_FINDINGS),
  })
  .superRefine((finding, ctx) => {
    if (finding.noLateWriter === 'proven' && finding.envelopeHash === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['envelopeHash'],
        message: 'A proof names the envelope it holds for.',
      });
    }
  });
export type M4aObservationFinding = z.infer<typeof M4aObservationFindingSchema>;

export const M4aObserveResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('refused'), refusal: M4aRefusalSchema }),
  z.strictObject({ kind: z.literal('terminal'), finding: M4aObservationFindingSchema }),
  z.strictObject({ kind: z.literal('unknown') }),
]);
export type M4aObserveResult = z.infer<typeof M4aObserveResultSchema>;

/** The receiver of the one M4a action. There is no mode that reaches a real host (ADR 0057). */
export interface M4aReceiverPort {
  readonly mode: M4aMode;
  dispatchCreate(request: M4aDispatchRequest): Promise<M4aDispatchResult>;
  dispatchRemove(request: M4aDispatchRequest): Promise<M4aDispatchResult>;
  observe(request: M4aObserveRequest): Promise<M4aObserveResult>;
}

export function m4aRefusal(
  cause: M4aRefusalCause,
  code: M4aErrorCode,
  fields: {
    readonly reason?: M4aErrorReason;
    readonly staleReasons?: readonly M4aStaleReason[];
    readonly checks?: readonly M4aPolicyCheck[];
    readonly attemptId?: string;
  } = {},
): M4aRefusal {
  return {
    cause,
    code,
    reason: fields.reason ?? null,
    staleReasons: [...(fields.staleReasons ?? [])],
    checks: [...(fields.checks ?? [])],
    attemptId: fields.attemptId ?? null,
  };
}

/** The refusal that a blocking decision of the policy gives. */
export function m4aPolicyRefusal(
  cause: 'policy' | 'sender_policy',
  decision: M4aPolicyDecision,
): M4aRefusal {
  const error = decision.error;
  if (error === null) {
    throw new Error('Only a blocking decision is a refusal.');
  }
  const fields: {
    reason?: M4aErrorReason;
    attemptId?: string;
    staleReasons: readonly M4aStaleReason[];
    checks: readonly M4aPolicyCheck[];
  } = {
    staleReasons: decision.staleReasons,
    checks: decision.findings.filter((item) => item.verdict === 'block').map((item) => item.check),
  };
  if (error.details.reason !== undefined) {
    fields.reason = error.details.reason;
  }
  if (error.details.attemptId !== undefined) {
    fields.attemptId = error.details.attemptId;
  }
  return m4aRefusal(cause, error.code, fields);
}

/** The mode of a build that has not chosen one. Nothing is sent and nothing changes. */
export const M4A_DEFAULT_MODE: M4aMode = 'disabled';

const disabledRefusal = (): M4aRefusal =>
  m4aRefusal('disabled', 'm4a_disabled', { reason: 'build_disabled' });

/**
 * The receiver of a disabled build: it takes no delivery, refuses every observation and touches nothing. It has no ledger
 * that could make a refusal of an attempt final, so a delivery is `rejected`, never `refused`.
 */
export const DISABLED_M4A_RECEIVER: M4aReceiverPort = Object.freeze({
  mode: 'disabled',
  dispatchCreate: () => Promise.resolve({ kind: 'rejected', rejection: 'disabled' } as const),
  dispatchRemove: () => Promise.resolve({ kind: 'rejected', rejection: 'disabled' } as const),
  observe: () => Promise.resolve({ kind: 'refused', refusal: disabledRefusal() } as const),
});

/**
 * The receiver for a mode. `disabled` gives the receiver that refuses everything; `emulator` needs the emulator, which the
 * caller builds (`@swellwright/steps/emulator`), and refuses anything that does not say it is one. There is no third mode.
 */
export function m4aReceiverFor(mode: unknown, emulator: M4aReceiverPort | null): M4aReceiverPort {
  const parsed = M4aModeSchema.safeParse(mode);
  if (!parsed.success) {
    throw new Error('That is not a mode of M4a: use disabled or emulator.');
  }
  if (parsed.data === 'disabled') {
    return DISABLED_M4A_RECEIVER;
  }
  if (emulator?.mode !== 'emulator') {
    throw new Error('The emulator mode needs the emulator of the receiver.');
  }
  return emulator;
}
