import { z } from 'zod';

import { Sha256Schema } from './artifacts.js';
import { DestinationRevisionSchema, FingerprintSchema } from './servers.js';

// The contract of M4a: one reversible action on one disposable lab target (ADR 0057).
//
// What is decided here is only the shape of the data. The route registry has the two read routes of a run and its
// events (`getM4aRun`, `listM4aRunEvents`, Delivery PR 5a) and the three commands (`createM4aRun`,
// `requestM4aRollback`, `decideM4aRun`, PR 5b), which answer `m4a_disabled` in every build; the policy, the steps and
// the store live in their own packages. Three rules shape every schema:
//   - The caller never names a host, a path, a command, a credential, a payload or an executable. A request carries an
//     idempotency key and, where a decision or a rollback needs one, the identity of what it refers to. The target is one
//     configured disposable host that the server knows by an alias; the marker slot is fixed.
//   - Nothing the receiver says reaches a view as free text. Every field is a number, a flag, a time, an identifier or a
//     member of a closed list, so a path, a command or raw SSH output cannot be carried by accident.
//   - A schema refuses the combinations that ADR 0057 declares impossible (a `lost` outcome that was cancelled, a rollback
//     that is "complete" without a fresh observation, a stale approval without its reasons). It cannot prove the rest;
//     the policy, the store and the receiver do.

/** The only action that changes the target, and its only inverse. */
export const M4A_ACTIONS = ['lab.marker.create.v1', 'lab.marker.remove.v1'] as const;
export const M4aActionSchema = z.enum(M4A_ACTIONS).meta({ id: 'M4aAction' });
export type M4aAction = z.infer<typeof M4aActionSchema>;

/** `apply` creates the marker; `rollback` removes exactly the marker that a successful `apply` attempt created. */
export const M4A_DIRECTIONS = ['apply', 'rollback'] as const;
export const M4aDirectionSchema = z.enum(M4A_DIRECTIONS).meta({ id: 'M4aDirection' });
export type M4aDirection = z.infer<typeof M4aDirectionSchema>;

export const M4A_ACTION_FOR_DIRECTION = {
  apply: 'lab.marker.create.v1',
  rollback: 'lab.marker.remove.v1',
} as const satisfies Record<M4aDirection, M4aAction>;

/**
 * Where the writes go. `disabled` is the default of a build; `emulator` contacts no host. A mode that reaches a real host
 * is a later decision and is deliberately not in the list.
 */
export const M4A_MODES = ['disabled', 'emulator'] as const;
export const M4aModeSchema = z.enum(M4A_MODES).meta({ id: 'M4aMode' });
export type M4aMode = z.infer<typeof M4aModeSchema>;

/** The one physical slot, by the name the server gives it. Never a path. */
export const M4A_SLOT = 'lab-marker' as const;
/** The first dispatch must be admitted strictly before the approval is this old (ADR 0054). */
export const M4A_APPROVAL_MAX_AGE_SECONDS = 900;
/**
 * How old an observation may be, at the moment it is used as evidence (to verify an outcome or to release a lost guard).
 * Evidence is made after the send was possible, for this target and installation, and not long before it is used.
 */
export const M4A_EVIDENCE_MAX_AGE_SECONDS = 300;
/** The version of the canonical admission envelope that a decision is bound to. */
export const M4A_ENVELOPE_VERSION = 1;
export const M4A_EVENTS_PAGE_DEFAULT = 100;
export const M4A_EVENTS_PAGE_MAX = 200;

/** The run states of ADR 0048 (`packages/engine/src/run-state.ts`); a test in the engine package holds the two lists equal. */
export const M4A_RUN_STATES = [
  'planned',
  'awaiting_approval',
  'queued',
  'running',
  'paused',
  'awaiting_input',
  'succeeded',
  'failed',
  'cancelled',
  'rollback_requested',
  'rolling_back',
  'rolled_back',
  'rollback_partial',
] as const;
export const M4aRunStateSchema = z.enum(M4A_RUN_STATES).meta({ id: 'M4aRunState' });
export type M4aRunState = z.infer<typeof M4aRunStateSchema>;

const Uuid = z.uuid();
/**
 * An instant on the UTC scale, but not on one clock. Every `Instant` of the contract is the clock of the control plane
 * (the server that holds the plan, the approval and the run: decisions, reservation, dispatch, outcome, release, events,
 * the window and the deadlines it computed, and the time an observation was taken) except two, which are the clock of the
 * receiver: `M4aAdmission.admittedAt` and `M4aRevocation.effectiveAt`. A schema compares two instants only when they are
 * of the same clock. Order across the two sides comes from a sequence number (`receiverSeq`, in the order of the receiver
 * authority) or from the record of the store (`...EventSeq`, the number of the event in the run), never from a timestamp,
 * and equal timestamps order nothing.
 */
// Not finer than a millisecond: the store keeps instants in milliseconds, so the port refuses what the store would refuse.
const Instant = z.iso.datetime().regex(/^[^.]*(\.\d{1,3})?Z$/);
const Revision = DestinationRevisionSchema;
const PositiveInt = z.number().int().min(1).max(2_147_483_647);
const Seq = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

const instantMs = (value: string): number => Date.parse(value);

/** The name of the configured target: lower-case words, no dots, so a host name or an address cannot be one. */
export const M4A_TARGET_ALIAS_PATTERN = /^[a-z][a-z0-9-]{0,31}$/u;
export const M4aTargetAliasSchema = z.string().regex(M4A_TARGET_ALIAS_PATTERN, {
  message: 'Use a short lower-case alias without dots.',
});

/**
 * The immutable keys of the two workflows, in the form of the engine's keys. The version is part of the key and of the
 * `PlanHash`; an incompatible definition gets a new key, and a run resolves the exact planned definition or refuses.
 */
export const M4A_WORKFLOW_KEYS = {
  apply: 'lab.marker.apply.v1',
  rollback: 'lab.marker.rollback.v1',
} as const satisfies Record<M4aDirection, string>;
export const M4A_WORKFLOW_VERSION = 1;

export const M4aActorSchema = z
  .object({ id: Uuid, name: z.string().max(100) })
  .meta({ id: 'M4aActor', description: 'A person, as the audit log names them.' });
export type M4aActor = z.infer<typeof M4aActorSchema>;

export const M4A_EXCLUSIONS = ['receiver_ledger', 'tombstones', 'audit_history'] as const;
export const M4aExclusionSchema = z.enum(M4A_EXCLUSIONS).meta({
  id: 'M4aExclusion',
  description:
    'What a rollback deliberately leaves behind: the receiver ledger, the tombstones of consumed attempts and the audit history are not debris.',
});
export type M4aExclusion = z.infer<typeof M4aExclusionSchema>;

export const M4A_EXPECTATIONS = ['marker_absent', 'marker_owned_by_attempt'] as const;
export const M4aExpectationSchema = z.enum(M4A_EXPECTATIONS).meta({
  id: 'M4aExpectation',
  description:
    'The preimage the action requires. `marker_absent`: a create needs the slot empty, and any entry blocks it. `marker_owned_by_attempt`: a remove needs the entry that the named create attempt made.',
});
export type M4aExpectation = z.infer<typeof M4aExpectationSchema>;

export const M4A_VERIFICATIONS = [
  'fresh_observation_marker_owned',
  'fresh_observation_marker_absent',
] as const;
export const M4aVerificationSchema = z.enum(M4A_VERIFICATIONS).meta({
  id: 'M4aVerification',
  description: 'The check that closes the action: a fresh, separate, read-only observation.',
});
export type M4aVerification = z.infer<typeof M4aVerificationSchema>;

// ---------------------------------------------------------------------------------------------------------------
// The plan and its admission envelope.

export const M4aBindingSchema = z
  .object({
    envelopeVersion: z.literal(M4A_ENVELOPE_VERSION),
    envelopeHash: Sha256Schema.describe(
      'SHA-256 of the canonical admission envelope. A decision names it, so an approval holds for this envelope and no other.',
    ),
    planHash: Sha256Schema.describe('The plan identity of ADR 0048.'),
    direction: M4aDirectionSchema,
    action: M4aActionSchema,
    runId: Uuid,
    attemptId: Uuid.describe(
      'Chosen before anything could be sent and never replaced: a lookup after an unknown outcome uses this one.',
    ),
    rollbackOfAttemptId: Uuid.nullable().describe(
      'For a rollback, the exact successful create attempt that it undoes; null for an apply.',
    ),
    targetEpoch: PositiveInt.describe(
      'The installation epoch of the target that the receiver holds.',
    ),
    admissionGeneration: PositiveInt.describe(
      'The generation of the receiver admission authority. It is separate from the epoch: a re-arm after a restore starts a new one, and an admission bound to an older generation is refused.',
    ),
    labSetRevision: Revision.describe(
      'The revision of the authorized lab set that holds the exact target and its whole effect scope (P-016).',
    ),
    evidenceId: Uuid.describe(
      'The mandatory evidence the plan was admitted on (the scoped preimage and the lab-set membership). A reference, never its content.',
    ),
    evidenceExpiresAt: Instant.describe(
      'When that evidence stops being enough; an admission must come strictly before it.',
    ),
    hostPin: FingerprintSchema.describe('The pinned host key the plan was admitted against.'),
    accessRevision: Revision,
    destinationRevision: Revision,
    helperDigest: Sha256Schema.describe(
      'The digest of the reviewed, provisioned helper. M4a never delivers it; it only names which one the plan trusts.',
    ),
    slot: z.literal(M4A_SLOT),
    policyVersion: PositiveInt,
    notBefore: Instant,
    notAfter: Instant,
  })
  .superRefine((binding, ctx) => {
    if (binding.action !== M4A_ACTION_FOR_DIRECTION[binding.direction]) {
      ctx.addIssue({
        code: 'custom',
        path: ['action'],
        message: 'The action does not match the direction.',
      });
    }
    if (binding.direction === 'rollback' && binding.rollbackOfAttemptId === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['rollbackOfAttemptId'],
        message: 'A rollback names the create attempt that it undoes.',
      });
    }
    if (binding.direction === 'apply' && binding.rollbackOfAttemptId !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['rollbackOfAttemptId'],
        message: 'An apply does not undo anything.',
      });
    }
    if (binding.rollbackOfAttemptId !== null && binding.rollbackOfAttemptId === binding.attemptId) {
      ctx.addIssue({
        code: 'custom',
        path: ['rollbackOfAttemptId'],
        message: 'A rollback is a new attempt, not the attempt it undoes.',
      });
    }
    if (instantMs(binding.notAfter) <= instantMs(binding.notBefore)) {
      ctx.addIssue({
        code: 'custom',
        path: ['notAfter'],
        message: 'The window must end after it starts.',
      });
    }
    if (instantMs(binding.evidenceExpiresAt) <= instantMs(binding.notBefore)) {
      ctx.addIssue({
        code: 'custom',
        path: ['evidenceExpiresAt'],
        message: 'The evidence must outlast the start of the window.',
      });
    }
  })
  .meta({
    id: 'M4aBinding',
    description:
      'What a decision is bound to (ADR 0054, "Action admission"): identities, the revisions the plan was admitted against and the validity window. Nothing here is an address, a path or a secret.',
  });
export type M4aBinding = z.infer<typeof M4aBindingSchema>;

const PLAN_SHAPE_FOR_DIRECTION = {
  apply: {
    expectation: 'marker_absent',
    verification: 'fresh_observation_marker_owned',
    inverse: 'lab.marker.remove.v1',
  },
  rollback: {
    expectation: 'marker_owned_by_attempt',
    verification: 'fresh_observation_marker_absent',
    inverse: null,
  },
} as const;

export const M4aPlanSchema = z
  .object({
    workflowKey: z.enum([M4A_WORKFLOW_KEYS.apply, M4A_WORKFLOW_KEYS.rollback]),
    workflowVersion: z.literal(M4A_WORKFLOW_VERSION),
    planHash: Sha256Schema,
    direction: M4aDirectionSchema,
    action: M4aActionSchema,
    mode: M4aModeSchema,
    risk: z
      .literal('high')
      .describe(
        'Both actions are high risk in M4a v1, in emulator mode too: each needs a separate interactive owner approval and a fresh step-up.',
      ),
    targetAlias: M4aTargetAliasSchema,
    expectation: M4aExpectationSchema,
    verification: M4aVerificationSchema,
    inverse: M4aActionSchema.nullable().describe(
      'What undoes this action; null for the inverse itself, which has none.',
    ),
    exclusions: z.array(M4aExclusionSchema).max(M4A_EXCLUSIONS.length),
    approvalMaxAgeSeconds: z.literal(M4A_APPROVAL_MAX_AGE_SECONDS),
    binding: M4aBindingSchema,
  })
  .superRefine((plan, ctx) => {
    if (plan.binding.planHash !== plan.planHash) {
      ctx.addIssue({
        code: 'custom',
        path: ['binding', 'planHash'],
        message: 'The binding names another plan.',
      });
    }
    if (plan.binding.direction !== plan.direction) {
      ctx.addIssue({
        code: 'custom',
        path: ['binding', 'direction'],
        message: 'The binding names another direction.',
      });
    }
    if (plan.binding.action !== plan.action) {
      ctx.addIssue({
        code: 'custom',
        path: ['binding', 'action'],
        message: 'The binding names another action.',
      });
    }
    if (plan.workflowKey !== M4A_WORKFLOW_KEYS[plan.direction]) {
      ctx.addIssue({
        code: 'custom',
        path: ['workflowKey'],
        message: 'The workflow does not match the direction.',
      });
    }
    const expected = PLAN_SHAPE_FOR_DIRECTION[plan.direction];
    if (plan.action !== M4A_ACTION_FOR_DIRECTION[plan.direction]) {
      ctx.addIssue({
        code: 'custom',
        path: ['action'],
        message: 'The action does not match the direction.',
      });
    }
    for (const field of ['expectation', 'verification', 'inverse'] as const) {
      if (plan[field] !== expected[field]) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: `A ${plan.direction} plan has ${String(expected[field])} here.`,
        });
      }
    }
    for (const exclusion of M4A_EXCLUSIONS) {
      if (!plan.exclusions.includes(exclusion)) {
        ctx.addIssue({
          code: 'custom',
          path: ['exclusions'],
          message: `The plan must declare ${exclusion} as an exclusion before it is approved.`,
        });
      }
    }
    if (new Set(plan.exclusions).size !== plan.exclusions.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['exclusions'],
        message: 'An exclusion is listed once.',
      });
    }
  })
  .meta({
    id: 'M4aPlan',
    description:
      'What the server will do and what a person approves: the target by alias, the action, the expected preimage, the verification, the inverse and the exclusions. Built on the server from a registered workflow; no client-supplied plan is ever executed.',
  });
export type M4aPlan = z.infer<typeof M4aPlanSchema>;

// ---------------------------------------------------------------------------------------------------------------
// Approval.

export const M4A_STALE_REASONS = [
  'plan_changed',
  'envelope_changed',
  'target_epoch_changed',
  'admission_generation_changed',
  'lab_set_changed',
  'host_pin_changed',
  'access_revision_changed',
  'destination_revision_changed',
  'helper_digest_changed',
  'policy_version_changed',
  'approval_age_exceeded',
  'window_closed',
  'evidence_expired',
] as const;
export const M4aStaleReasonSchema = z.enum(M4A_STALE_REASONS).meta({
  id: 'M4aStaleReason',
  description:
    'Why an approval can no longer be used. A stale or expired approval is never replayed against a new revision, attempt or action; a new request needs a new decision.',
});
export type M4aStaleReason = z.infer<typeof M4aStaleReasonSchema>;

export const M4A_APPROVAL_STATES = ['pending', 'approved', 'rejected', 'revoked', 'stale'] as const;
export const M4aApprovalStateSchema = z.enum(M4A_APPROVAL_STATES).meta({
  id: 'M4aApprovalState',
  description:
    "`pending`: waiting for a person. `approved`: granted and in force. `rejected`: refused by a person. `revoked`: a revocation took effect (a revocation that is only asked for changes nothing: the approval stays `approved` or `stale`). `stale`: granted, but it no longer matches the revisions or the time it was given for; a granted approval whose time ran out is `stale` until an admission is proven (the receiver's record of one on the outcome of its attempt), also while a revocation is pending. Reserving it for an attempt and the claim of a send are separate facts (`reservedAt`, `dispatchedAt`), not states and not an admission.",
});
export type M4aApprovalState = z.infer<typeof M4aApprovalStateSchema>;

export const M4A_REVOCATION_STATES = ['pending', 'effective'] as const;
export const M4aRevocationSchema = z
  .object({
    state: z.enum(M4A_REVOCATION_STATES),
    requestedAt: Instant,
    effectiveAt: Instant.nullable().describe(
      "The receiver's clock when its authority acknowledged the revocation; null while pending. It is shown, and not compared with a time of the control plane.",
    ),
    receiverSeq: PositiveInt.nullable().describe(
      'The place of the revocation in the serialized order of the receiver authority, which is the order that decides between it and an admission; null while pending.',
    ),
    recordedEventSeq: Seq.min(1)
      .nullable()
      .describe(
        'The number of the run event in which the store recorded the revocation as effective; null while pending. It, and not a time, orders the revocation against the reservation.',
      ),
  })
  .meta({
    id: 'M4aRevocation',
    description:
      'A revocation. `pending` is only a request and is never reported as effective: an admission that comes first stays admitted.',
  });
export type M4aRevocation = z.infer<typeof M4aRevocationSchema>;

export const M4aApprovalViewSchema = z
  .object({
    id: Uuid,
    state: M4aApprovalStateSchema,
    planHash: Sha256Schema,
    envelopeHash: Sha256Schema,
    requestedBy: M4aActorSchema.nullable(),
    requestedAt: Instant,
    decidedBy: M4aActorSchema.nullable().describe('Null while pending.'),
    decidedAt: Instant.nullable(),
    selfApproval: z
      .boolean()
      .describe(
        'True when the person who decided is the one who asked: allowed for an interactive owner, and recorded.',
      ),
    stepUp: z.boolean().describe('Whether a fresh step-up was verified for this decision.'),
    validUntil: Instant.nullable().describe(
      'The earliest of the decision plus 15 minutes, the end of the window and the expiry of the mandatory evidence. The receiver must admit the operation strictly before it.',
    ),
    staleReasons: z.array(M4aStaleReasonSchema).max(M4A_STALE_REASONS.length),
    reservedAt: Instant.nullable().describe(
      'When its attempt consumed it, once, before anything could be sent; null before that. The reservation is not evidence of use, and it does not end the approval: a reserved approval can still be revoked or go stale before admission.',
    ),
    reservedEventSeq: Seq.min(1)
      .nullable()
      .describe(
        'The number of the run event in which the store recorded the reservation; null exactly when `reservedAt` is. It, and not a time, orders the reservation against an effective revocation.',
      ),
    revocation: M4aRevocationSchema.nullable().describe('Null unless a person asked to revoke it.'),
  })
  .superRefine((approval, ctx) => {
    const decided = approval.decidedBy !== null;
    const granted = approval.state === 'approved' || approval.reservedAt !== null;
    if (decided !== (approval.decidedAt !== null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['decidedAt'],
        message: 'Who decided and when come together.',
      });
    }
    if (
      approval.state === 'pending' &&
      (decided || approval.validUntil !== null || approval.stepUp)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['state'],
        message: 'A pending approval has no decision.',
      });
    }
    if (['approved', 'rejected', 'revoked'].includes(approval.state) && !decided) {
      ctx.addIssue({
        code: 'custom',
        path: ['decidedBy'],
        message: 'This state follows a decision.',
      });
    }
    if (granted && approval.validUntil === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['validUntil'],
        message: 'A granted approval has a deadline.',
      });
    }
    const reservedAt = approval.reservedAt;
    if (reservedAt !== null) {
      if (!['approved', 'revoked', 'stale'].includes(approval.state) || !decided) {
        ctx.addIssue({
          code: 'custom',
          path: ['reservedAt'],
          message: 'Only a granted approval is reserved.',
        });
      } else if (
        approval.decidedAt !== null &&
        (instantMs(reservedAt) < instantMs(approval.decidedAt) ||
          (approval.validUntil !== null && instantMs(reservedAt) >= instantMs(approval.validUntil)))
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['reservedAt'],
          message: 'The reservation comes after the decision and strictly before the deadline.',
        });
      }
    }
    const revocation = approval.revocation;
    if (revocation !== null) {
      if (!decided || approval.state === 'rejected' || approval.state === 'pending') {
        ctx.addIssue({
          code: 'custom',
          path: ['revocation'],
          message: 'Only a granted approval is revoked.',
        });
      }
      if ((revocation.state === 'effective') !== (revocation.receiverSeq !== null)) {
        ctx.addIssue({
          code: 'custom',
          path: ['revocation', 'receiverSeq'],
          message:
            'An effective revocation has its place in the receiver order, a pending one has none.',
        });
      }
      if ((revocation.state === 'effective') !== (revocation.effectiveAt !== null)) {
        ctx.addIssue({
          code: 'custom',
          path: ['revocation', 'effectiveAt'],
          message: 'An effective revocation has its time, a pending one has none.',
        });
      }
      if ((revocation.state === 'effective') !== (revocation.recordedEventSeq !== null)) {
        ctx.addIssue({
          code: 'custom',
          path: ['revocation', 'recordedEventSeq'],
          message:
            'An effective revocation is recorded in an event of the run, a pending one is not.',
        });
      }
      if (
        approval.decidedAt !== null &&
        instantMs(revocation.requestedAt) < instantMs(approval.decidedAt)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['revocation', 'requestedAt'],
          message: 'An approval is revoked after it was granted.',
        });
      }
    }
    if ((approval.state === 'revoked') !== (revocation?.state === 'effective')) {
      ctx.addIssue({
        code: 'custom',
        path: ['state'],
        message:
          'The state is `revoked` exactly when a revocation is effective; a pending one changes nothing yet.',
      });
    }
    if (
      revocation?.state === 'pending' &&
      approval.state !== 'approved' &&
      approval.state !== 'stale'
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['state'],
        message:
          'An approval whose revocation is pending is still granted: `approved`, or `stale` if it went stale meanwhile. A request does not change the state.',
      });
    }
    if ((reservedAt !== null) !== (approval.reservedEventSeq !== null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['reservedEventSeq'],
        message: 'A reservation is recorded in an event of the run, and only a reservation is.',
      });
    }
    // The order of a reservation and a revocation is the order of the store's record, not of a clock: the revocation
    // is stamped by the receiver and the reservation by the control plane, and equal times order nothing.
    const revokedSeq = revocation?.recordedEventSeq ?? null;
    if (
      approval.reservedEventSeq !== null &&
      revokedSeq !== null &&
      approval.reservedEventSeq >= revokedSeq
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['reservedEventSeq'],
        message: 'An approval is not reserved once a revocation was recorded as effective.',
      });
    }
    if (approval.validUntil !== null && approval.decidedAt !== null) {
      const limit = instantMs(approval.decidedAt) + M4A_APPROVAL_MAX_AGE_SECONDS * 1000;
      if (instantMs(approval.validUntil) > limit) {
        ctx.addIssue({
          code: 'custom',
          path: ['validUntil'],
          message: 'An approval is valid for 15 minutes at most.',
        });
      }
    }
    const same =
      approval.requestedBy !== null &&
      approval.decidedBy !== null &&
      approval.requestedBy.id === approval.decidedBy.id;
    if (approval.selfApproval !== same) {
      ctx.addIssue({
        code: 'custom',
        path: ['selfApproval'],
        message: 'Self-approval is true exactly when the person who decided is the one who asked.',
      });
    }
    if ((approval.state === 'stale') !== approval.staleReasons.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['staleReasons'],
        message: 'A stale approval lists its reasons, and only a stale one does.',
      });
    }
    if (new Set(approval.staleReasons).size !== approval.staleReasons.length) {
      ctx.addIssue({ code: 'custom', path: ['staleReasons'], message: 'A reason is listed once.' });
    }
  })
  .meta({ id: 'M4aApprovalView' });
export type M4aApprovalView = z.infer<typeof M4aApprovalViewSchema>;

// ---------------------------------------------------------------------------------------------------------------
// The attempt and what it left.

export const M4A_ATTEMPT_PHASES = ['reserved', 'dispatched', 'resolved'] as const;
export const M4aAttemptPhaseSchema = z.enum(M4A_ATTEMPT_PHASES).meta({
  id: 'M4aAttemptPhase',
  description:
    '`reserved`: the approval is used, and the intent and the guard are durable; nothing is known to have been sent. `dispatched`: a send was possible. `resolved`: the attempt has an outcome.',
});
export type M4aAttemptPhase = z.infer<typeof M4aAttemptPhaseSchema>;

export const M4A_OUTCOMES = [
  'succeeded',
  'failed',
  'lost',
  'rolled_back',
  'rollback_partial',
] as const;
export const M4aOutcomeSchema = z.enum(M4A_OUTCOMES).meta({
  id: 'M4aOutcome',
  description:
    'The recorded outcome of an attempt, never rewritten. `succeeded`: the create is terminal, no late writer remains and a fresh observation verified ownership. `failed`: see `failure`. `lost`: send, admission, effect or writer termination is uncertain; the guard stays. `rolled_back`: the linked rollback completed and a fresh, independent observation confirmed it. `rollback_partial`: the inverse is terminal but cannot be verified; `unverified` lists what is open.',
});
export type M4aOutcome = z.infer<typeof M4aOutcomeSchema>;

/** The outcomes an attempt may have, by direction. A create is never "rolled back", a remove never "succeeded". */
export const M4A_OUTCOMES_FOR_DIRECTION = {
  apply: ['succeeded', 'failed', 'lost'],
  rollback: ['rolled_back', 'rollback_partial', 'failed', 'lost'],
} as const satisfies Record<M4aDirection, readonly M4aOutcome[]>;

export const M4A_FAILURE_KINDS = [
  'definite_rejection',
  'terminal_accounted',
  'cancelled_before_send',
] as const;
export const M4aFailureKindSchema = z.enum(M4A_FAILURE_KINDS).meta({
  id: 'M4aFailureKind',
  description:
    '`definite_rejection`: refused before any possible effect. `terminal_accounted`: the writer ended and everything it did is accounted for. `cancelled_before_send`: a cancel took effect before any send was possible; the attempt record stays and the run is `cancelled`. After a send was possible a cancel is only a request.',
});
export type M4aFailureKind = z.infer<typeof M4aFailureKindSchema>;

export const M4A_UNCERTAINTIES = ['send', 'admission', 'effect', 'writer_termination'] as const;
export const M4aUncertaintySchema = z.enum(M4A_UNCERTAINTIES).meta({
  id: 'M4aUncertainty',
  description: 'What is not known about a `lost` attempt.',
});
export type M4aUncertainty = z.infer<typeof M4aUncertaintySchema>;

export const M4A_UNVERIFIED = [
  'slot_absent',
  'unrelated_entries_unchanged',
  'guard_retained',
] as const;
export const M4aUnverifiedSchema = z.enum(M4A_UNVERIFIED).meta({
  id: 'M4aUnverified',
  description:
    'The postconditions and obligations that a `rollback_partial` leaves open. That a create can reappear is never one of them: a rollback that cannot show the writer has ended is `lost`.',
});
export type M4aUnverified = z.infer<typeof M4aUnverifiedSchema>;

export const M4A_GUARD_STATES = ['held', 'released'] as const;
export const M4aGuardSchema = z
  .object({
    state: z.enum(M4A_GUARD_STATES),
    since: Instant,
    releasedAt: Instant.nullable(),
  })
  .superRefine((guard, ctx) => {
    if ((guard.state === 'released') !== (guard.releasedAt !== null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['releasedAt'],
        message: 'A released guard has a release time, a held one has none.',
      });
    }
  })
  .meta({
    id: 'M4aGuard',
    description:
      'The guard of the physical slot. A lease, a wait, a cancel, an expiry or a restart never releases it while the outcome is unresolved.',
  });
export type M4aGuard = z.infer<typeof M4aGuardSchema>;

export const M4aAdmissionSchema = z
  .object({
    admittedAt: Instant.describe(
      "The receiver's own clock when it admitted the operation. It is shown, and not compared with a time of the control plane: the receiver checked the window and the deadline on this clock, and only its record is evidence of that.",
    ),
    receiverSeq: PositiveInt.describe(
      'The place of the admission in the serialized order of the receiver authority, the same order that revocations are given in.',
    ),
  })
  .meta({
    id: 'M4aAdmission',
    description:
      "The receiver's record that it admitted the one bounded operation (ADR 0057, late dispatch), from its terminal answer for this attempt, envelope and effect. A send that was merely possible is not an admission, and a result that ran (a success, a rollback, a partial rollback) needs one.",
  });
export type M4aAdmission = z.infer<typeof M4aAdmissionSchema>;

/**
 * The results that stand on the receiver's terminal answer for this very operation, its record of the admission (ADR
 * 0057, "What a receiver answer proves"): the operation ran, so the receiver let it. A partial rollback is one of them:
 * a remove with no such answer may never have run, and is `lost`.
 */
const ADMITTED_OUTCOMES: readonly M4aOutcome[] = ['succeeded', 'rolled_back', 'rollback_partial'];
/** The outcomes that can only follow a send that was possible. */
const SEND_OUTCOMES: readonly M4aOutcome[] = [
  'succeeded',
  'rolled_back',
  'rollback_partial',
  'lost',
];

export const M4aAttemptViewSchema = z
  .object({
    id: Uuid,
    direction: M4aDirectionSchema,
    action: M4aActionSchema,
    approvalId: Uuid,
    rollbackOfAttemptId: Uuid.nullable(),
    phase: M4aAttemptPhaseSchema,
    outcome: M4aOutcomeSchema.nullable().describe('Null until the attempt is resolved.'),
    failure: M4aFailureKindSchema.nullable().describe('Set exactly when the outcome is `failed`.'),
    uncertainty: M4aUncertaintySchema.nullable().describe(
      'Set exactly when the outcome is `lost`.',
    ),
    unverified: z
      .array(M4aUnverifiedSchema)
      .max(M4A_UNVERIFIED.length)
      .describe('Not empty exactly when the outcome is `rollback_partial`.'),
    verifiedByObservationId: Uuid.nullable().describe(
      'The fresh observation that verified a `succeeded` or `rolled_back` outcome, or that showed no effect for a `terminal_accounted` failure.',
    ),
    guard: M4aGuardSchema,
    reservedAt: Instant,
    dispatchedAt: Instant.nullable().describe(
      'When a send first became possible; null if it never did.',
    ),
    admission: M4aAdmissionSchema.nullable().describe(
      'The receiver record of the admission, from its terminal answer for this attempt, envelope and effect: set for `succeeded`, `rolled_back` and `rollback_partial`, and null for a refused, cancelled, lost or unresolved attempt.',
    ),
    resolvedAt: Instant.nullable(),
  })
  .superRefine((attempt, ctx) => {
    const issue = (path: string, message: string): void => {
      ctx.addIssue({ code: 'custom', path: [path], message });
    };
    if (attempt.action !== M4A_ACTION_FOR_DIRECTION[attempt.direction]) {
      issue('action', 'The action does not match the direction.');
    }
    if ((attempt.direction === 'rollback') !== (attempt.rollbackOfAttemptId !== null)) {
      issue(
        'rollbackOfAttemptId',
        'A rollback names the attempt it undoes, and an apply does not.',
      );
    }
    const resolved = attempt.phase === 'resolved';
    if (resolved !== (attempt.outcome !== null) || resolved !== (attempt.resolvedAt !== null)) {
      issue(
        'outcome',
        'An outcome and a resolution time exist exactly when the phase is `resolved`.',
      );
    }
    if (attempt.phase === 'reserved' && attempt.dispatchedAt !== null) {
      issue('dispatchedAt', 'Nothing has been dispatched in the `reserved` phase.');
    }
    if (attempt.phase === 'dispatched' && attempt.dispatchedAt === null) {
      issue('dispatchedAt', 'A dispatched attempt records when a send became possible.');
    }
    const outcome = attempt.outcome;
    if (outcome !== null) {
      if (
        !(M4A_OUTCOMES_FOR_DIRECTION[attempt.direction] as readonly M4aOutcome[]).includes(outcome)
      ) {
        issue('outcome', `A ${attempt.direction} attempt cannot end ${outcome}.`);
      }
      if (SEND_OUTCOMES.includes(outcome) && attempt.dispatchedAt === null) {
        issue('dispatchedAt', 'This outcome means a send was possible.');
      }
      if (attempt.failure === 'cancelled_before_send' && attempt.dispatchedAt !== null) {
        issue('dispatchedAt', 'A cancel before a send ends an attempt that never could send.');
      }
    }
    if (
      attempt.dispatchedAt !== null &&
      instantMs(attempt.dispatchedAt) < instantMs(attempt.reservedAt)
    ) {
      issue('dispatchedAt', 'A send cannot be possible before the reservation.');
    }
    if (
      attempt.resolvedAt !== null &&
      instantMs(attempt.resolvedAt) < instantMs(attempt.dispatchedAt ?? attempt.reservedAt)
    ) {
      issue('resolvedAt', 'An attempt is resolved after it was reserved and after any send.');
    }
    // The receiver's admission time is its own clock: it is not compared with `dispatchedAt` or any other time here.
    if (attempt.admission !== null && attempt.dispatchedAt === null) {
      issue('admission', 'Nothing was admitted that could not be sent.');
    }
    if (outcome !== null && ADMITTED_OUTCOMES.includes(outcome) && attempt.admission === null) {
      issue(
        'admission',
        'A result that ran needs the receiver record of its admission, from its terminal answer.',
      );
    }
    // A refused, cancelled, lost or unresolved attempt was not admitted as far as anyone knows: a refusal proves that it
    // was not, and an uncertain outcome has no answer to show. (An accounted end, which the current port cannot prove,
    // would stand on a terminal answer too.)
    if (
      attempt.admission !== null &&
      !(outcome !== null && ADMITTED_OUTCOMES.includes(outcome)) &&
      attempt.failure !== 'terminal_accounted'
    ) {
      issue('admission', 'Only a result that ran shows an admission.');
    }
    // The guard is released with, or after, the outcome; a later release is a separate record, and the view only dates it.
    if (
      attempt.guard.releasedAt !== null &&
      attempt.resolvedAt !== null &&
      instantMs(attempt.guard.releasedAt) < instantMs(attempt.resolvedAt)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['guard', 'releasedAt'],
        message:
          'The guard is not released before the outcome, and the proof that the writer stopped, were recorded.',
      });
    }
    if ((outcome === 'failed') !== (attempt.failure !== null)) {
      issue('failure', 'A failure kind is recorded exactly for a `failed` outcome.');
    }
    if ((outcome === 'lost') !== (attempt.uncertainty !== null)) {
      issue('uncertainty', 'What is uncertain is recorded exactly for a `lost` outcome.');
    }
    if ((outcome === 'rollback_partial') !== attempt.unverified.length > 0) {
      issue('unverified', 'The open postconditions are listed exactly for `rollback_partial`.');
    }
    if (new Set(attempt.unverified).size !== attempt.unverified.length) {
      issue('unverified', 'An open postcondition is listed once.');
    }
    if (
      (outcome === 'succeeded' || outcome === 'rolled_back') &&
      attempt.verifiedByObservationId === null
    ) {
      issue(
        'verifiedByObservationId',
        'This outcome needs the fresh observation that verified it.',
      );
    }
    // A failure accounted for at its end names the observation that showed no effect (the store needs one for it).
    if (
      outcome !== 'succeeded' &&
      outcome !== 'rolled_back' &&
      attempt.failure !== 'terminal_accounted' &&
      attempt.verifiedByObservationId !== null
    ) {
      issue('verifiedByObservationId', 'Only a verified outcome names an observation.');
    }
    if (outcome === null && attempt.guard.state !== 'held') {
      issue('guard', 'An unresolved attempt keeps its guard.');
    }
  })
  .meta({
    id: 'M4aAttemptView',
    description:
      'The one attempt of a run (an approval is used once, for one attempt). Its outcome is recorded once and never overwritten; a later resolution is a separate, linked record.',
  });
export type M4aAttemptView = z.infer<typeof M4aAttemptViewSchema>;

export const M4A_OBSERVATION_PURPOSES = [
  'verify_apply',
  'verify_rollback',
  'reconcile',
  'inspect',
] as const;
export const M4A_SLOT_FINDINGS = ['absent', 'present_owned', 'present_foreign', 'unknown'] as const;
export const M4A_LEDGER_FINDINGS = [
  'consistent',
  'missing',
  'restored',
  'inconsistent',
  'unreadable',
] as const;

export const M4aObservationViewSchema = z
  .object({
    id: Uuid,
    attemptId: Uuid.nullable().describe(
      'The attempt it looked at; null for a look at the slot in general.',
    ),
    purpose: z.enum(M4A_OBSERVATION_PURPOSES),
    // The clock of the control plane, when the observation was taken: so it is comparable with the times of the attempt.
    observedAt: Instant,
    // The target and the installation it looked at. The revisions are those current when it was made: an observation uses
    // the access that is current now, so they need not equal the revisions the plan was admitted on.
    targetAlias: M4aTargetAliasSchema,
    targetEpoch: PositiveInt,
    accessRevision: Revision,
    destinationRevision: Revision,
    slot: z.enum(M4A_SLOT_FINDINGS),
    ownerAttemptId: Uuid.nullable().describe(
      'The attempt that made the entry; set exactly when the slot is `present_owned`.',
    ),
    unrelatedEntries: z.enum(['unchanged', 'changed', 'unknown']),
    noLateWriter: z.enum(['proven', 'not_proven']),
    ledger: z.enum(M4A_LEDGER_FINDINGS),
  })
  .superRefine((observation, ctx) => {
    if ((observation.slot === 'present_owned') !== (observation.ownerAttemptId !== null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['ownerAttemptId'],
        message: 'An owner is named exactly when the entry is owned.',
      });
    }
    if (observation.ledger !== 'consistent') {
      if (observation.slot !== 'unknown') {
        ctx.addIssue({
          code: 'custom',
          path: ['slot'],
          message: 'A ledger that is not consistent proves nothing about the slot.',
        });
      }
      if (observation.noLateWriter !== 'not_proven') {
        ctx.addIssue({
          code: 'custom',
          path: ['noLateWriter'],
          message: 'No late writer can be proven without a consistent ledger.',
        });
      }
    }
  })
  .meta({
    id: 'M4aObservationView',
    description:
      'The result of a separate, read-only observation, made with currently authorized access. It carries findings from closed lists, never the text the receiver printed.',
  });
export type M4aObservationView = z.infer<typeof M4aObservationViewSchema>;

// ---------------------------------------------------------------------------------------------------------------
// The one release of a lost guard.

export const M4aResolutionViewSchema = z
  .object({
    id: Uuid,
    kind: z.literal('proven_no_effect'),
    attemptId: Uuid.describe('The original `lost` attempt. Its outcome is not rewritten.'),
    evidenceId: Uuid.describe(
      "The evidence record that the server holds and bound to the attempt. The client points at it; the client's own statement is never evidence.",
    ),
    observationId: Uuid.describe('The fresh observation that the evidence rests on.'),
    resolvedBy: M4aActorSchema,
    resolvedAt: Instant,
    stepUp: z.literal(true).describe('An interactive owner with a fresh step-up.'),
    evidence: z
      .object({
        sender: z.literal('accounted'),
        queuedDelivery: z.literal('accounted'),
        receiver: z.literal('accounted'),
        noEffect: z.literal('proven'),
        noRemainingWriter: z.literal('proven'),
        slotOwnership: z.literal('confirmed'),
        slotRevision: z.literal('confirmed'),
      })
      .describe(
        'Every item must hold for the record to exist. An absent marker alone is not enough: the sender, a queued delivery and the receiver must all be accounted for.',
      ),
  })
  .meta({
    id: 'M4aResolutionView',
    description:
      'A separate record that releases the guard of a lost attempt, appended with its evidence reference and a strict audit entry in one transaction. This decision sends nothing, and there is no other way to release a lost guard.',
  });
export type M4aResolutionView = z.infer<typeof M4aResolutionViewSchema>;

// ---------------------------------------------------------------------------------------------------------------
// The run as the API shows it.

const TERMINAL_RUN_STATES: readonly M4aRunState[] = [
  'succeeded',
  'failed',
  'cancelled',
  'rolled_back',
  'rollback_partial',
];
/** An apply is claimed from `queued`; a linked rollback is admitted as `rollback_requested` and never queued. */
const ROLLBACK_ONLY_STATES: readonly M4aRunState[] = [
  'rollback_requested',
  'rolling_back',
  'rolled_back',
  'rollback_partial',
];
const APPLY_ONLY_STATES: readonly M4aRunState[] = ['queued', 'running', 'paused', 'succeeded'];
/** What each outcome that is not `lost` requires of the run, by direction. A cancel before any send is a `failed` outcome of its own kind. */
const STATES_FOR_OUTCOME: Record<
  M4aDirection,
  Partial<Record<M4aOutcome, readonly M4aRunState[]>>
> = {
  apply: { succeeded: ['succeeded'], failed: ['failed'] },
  rollback: {
    rolled_back: ['rolled_back'],
    rollback_partial: ['rollback_partial'],
    failed: ['failed'],
  },
};
/**
 * A `lost` attempt whose guard was released by a recorded resolution leaves the run where it was: waiting for a person.
 * The resolution does not make it executable, and it is not a way to finish it as `failed` or `cancelled`.
 */
const STATES_AFTER_RESOLUTION: readonly M4aRunState[] = ['awaiting_input'];
/** A run that has no attempt yet: nothing was reserved, so nothing can be queued or sent. */
const STATES_WITHOUT_ATTEMPT: readonly M4aRunState[] = ['planned', 'awaiting_approval'];
/** Once a send was possible, a run is no longer waiting to be claimed. */
const STATES_BEFORE_SEND: readonly M4aRunState[] = ['queued', 'rollback_requested'];

/**
 * Why an observation cannot serve as evidence for an attempt that was closed (resolved, or its guard released) at
 * `closedAt`, or `null` if it can. It must be of this attempt, of this target and installation, made after a send became
 * possible (so after the reservation) and not after the evidence was used, and not long before.
 */
function evidenceProblem(
  run: { readonly plan: M4aPlan },
  attempt: M4aAttemptView,
  observation: M4aObservationView,
  closedAt: string,
): string | null {
  if (observation.attemptId !== attempt.id) {
    return 'It looked at another attempt.';
  }
  if (
    observation.targetAlias !== run.plan.targetAlias ||
    observation.targetEpoch !== run.plan.binding.targetEpoch
  ) {
    return 'It looked at another target or another installation of it.';
  }
  const at = instantMs(observation.observedAt);
  if (at < instantMs(attempt.dispatchedAt ?? attempt.reservedAt)) {
    return 'It was made before a send was possible, so it cannot show what a send did.';
  }
  if (at > instantMs(closedAt)) {
    return 'It was made after it was used.';
  }
  if (instantMs(closedAt) - at > M4A_EVIDENCE_MAX_AGE_SECONDS * 1000) {
    return 'It was made too long before it was used.';
  }
  if (observation.noLateWriter !== 'proven' || observation.ledger !== 'consistent') {
    return 'It does not prove that no late writer remains on a consistent ledger.';
  }
  return null;
}

export const M4aRunViewSchema = z
  .object({
    id: Uuid,
    direction: M4aDirectionSchema,
    mode: M4aModeSchema,
    state: M4aRunStateSchema,
    plan: M4aPlanSchema,
    approval: M4aApprovalViewSchema.nullable().describe('Null until the approval is requested.'),
    attempt: M4aAttemptViewSchema.nullable().describe(
      'Null until the approval is reserved for it.',
    ),
    observations: z.array(M4aObservationViewSchema).max(50).describe('Oldest first.'),
    resolution: M4aResolutionViewSchema.nullable().describe(
      'Set only for a `lost` attempt whose guard was released by an owner on bound evidence.',
    ),
    cancelRequestedAt: Instant.nullable().describe(
      'A cancel was asked for. It stays visible: it is a request, not evidence that anything stopped, and it never turns a `lost` attempt into `cancelled`.',
    ),
    rollbackOfRunId: Uuid.nullable().describe('For a rollback run, the successful run it undoes.'),
    rollbackRunId: Uuid.nullable().describe(
      'For an apply run, the rollback run linked to it, if one was requested.',
    ),
    requestedBy: M4aActorSchema.nullable(),
    createdAt: Instant,
    finishedAt: Instant.nullable(),
    latestEventSeq: Seq.describe(
      'The last event number of the run: poll `events?after=` from the last one you saw.',
    ),
  })
  .superRefine((run, ctx) => {
    const issue = (path: (string | number)[], message: string): void => {
      ctx.addIssue({ code: 'custom', path, message });
    };
    if (run.plan.direction !== run.direction) {
      issue(['plan', 'direction'], 'The plan is for another direction.');
    }
    if (run.plan.mode !== run.mode) {
      issue(['plan', 'mode'], 'The plan was made for another mode.');
    }
    if (run.plan.binding.runId !== run.id) {
      issue(['plan', 'binding', 'runId'], 'The binding names another run.');
    }
    if ((run.direction === 'rollback') !== (run.rollbackOfRunId !== null)) {
      issue(
        ['rollbackOfRunId'],
        'A rollback run names the run it undoes, and an apply run does not.',
      );
    }
    if (run.direction === 'rollback' && run.rollbackRunId !== null) {
      issue(['rollbackRunId'], 'A rollback is not itself rolled back.');
    }
    if (run.rollbackOfRunId === run.id) {
      issue(['rollbackOfRunId'], 'A run does not undo itself.');
    }
    if (run.rollbackRunId === run.id) {
      issue(['rollbackRunId'], 'A run is not its own rollback.');
    }
    const forbidden = run.direction === 'apply' ? ROLLBACK_ONLY_STATES : APPLY_ONLY_STATES;
    if (forbidden.includes(run.state)) {
      issue(['state'], `A ${run.direction} run is never ${run.state}.`);
    }
    if (TERMINAL_RUN_STATES.includes(run.state) !== (run.finishedAt !== null)) {
      issue(['finishedAt'], 'A run has a finish time exactly when its state is final.');
    }
    if (run.state === 'planned' && run.approval !== null) {
      issue(['state'], 'A planned run has no approval yet: the request moves it on.');
    }
    if (run.approval !== null) {
      if (run.approval.planHash !== run.plan.planHash) {
        issue(['approval', 'planHash'], 'The approval is for another plan.');
      }
      if (run.approval.envelopeHash !== run.plan.binding.envelopeHash) {
        issue(['approval', 'envelopeHash'], 'The approval is for another envelope.');
      }
      if (
        (run.approval.state === 'approved' ||
          run.approval.reservedAt !== null ||
          run.approval.revocation !== null) &&
        !run.approval.stepUp
      ) {
        issue(['approval', 'stepUp'], 'A high-risk approval needs a fresh step-up.');
      }
      if (run.approval.validUntil !== null) {
        const until = instantMs(run.approval.validUntil);
        if (
          until > instantMs(run.plan.binding.notAfter) ||
          until > instantMs(run.plan.binding.evidenceExpiresAt)
        ) {
          issue(
            ['approval', 'validUntil'],
            'An approval ends no later than the window and the mandatory evidence.',
          );
        }
      }
    }
    if (run.attempt !== null) {
      if (run.attempt.id !== run.plan.binding.attemptId) {
        issue(['attempt', 'id'], 'The attempt is not the one the plan was bound to.');
      }
      if (run.attempt.direction !== run.direction) {
        issue(['attempt', 'direction'], 'The attempt is for another direction.');
      }
      if (run.attempt.rollbackOfAttemptId !== run.plan.binding.rollbackOfAttemptId) {
        issue(
          ['attempt', 'rollbackOfAttemptId'],
          'The attempt undoes another attempt than the plan says.',
        );
      }
      if (run.approval?.id !== run.attempt.approvalId) {
        issue(['attempt', 'approvalId'], 'The attempt used another approval.');
      } else {
        // Reservation is its own fact, apart from the decision: it can be followed by a revocation or by staleness.
        if (run.approval.reservedAt !== run.attempt.reservedAt) {
          issue(
            ['approval', 'reservedAt'],
            'The approval was reserved exactly when its attempt was.',
          );
        }
        // What was admitted was admitted before any revocation in the receiver order (`receiverSeq`). The deadline is the
        // receiver's to enforce on its own clock; here the one comparison that is on one clock is between two times of the
        // control plane: a send that first became possible at or after the deadline was not admitted in time.
        const admission = run.attempt.admission;
        if (admission !== null) {
          if (
            run.approval.validUntil !== null &&
            run.attempt.dispatchedAt !== null &&
            instantMs(run.attempt.dispatchedAt) >= instantMs(run.approval.validUntil)
          ) {
            issue(
              ['attempt', 'dispatchedAt'],
              'An admitted send first became possible strictly before the approval ended.',
            );
          }
          const revokedSeq = run.approval.revocation?.receiverSeq ?? null;
          if (revokedSeq !== null && revokedSeq <= admission.receiverSeq) {
            issue(
              ['attempt', 'admission', 'receiverSeq'],
              'An effective revocation that came first in the receiver order admits nothing.',
            );
          }
        }
      }
      const attempt = run.attempt;
      if (STATES_WITHOUT_ATTEMPT.includes(run.state)) {
        issue(['state'], 'A run that has an attempt is past approval.');
      }
      if (attempt.phase !== 'reserved' && STATES_BEFORE_SEND.includes(run.state)) {
        issue(['state'], 'A run is not waiting to be claimed once a send was possible.');
      }
      const proving = (
        observationId: string | null,
        closedAt: string,
      ): M4aObservationView | undefined =>
        run.observations.find(
          (observation) =>
            observation.id === observationId &&
            evidenceProblem(run, attempt, observation, closedAt) === null,
        );
      const finishedAttemptAt = attempt.resolvedAt ?? attempt.reservedAt;
      if (attempt.outcome === null) {
        if (TERMINAL_RUN_STATES.includes(run.state)) {
          issue(['state'], 'An attempt without an outcome is not a final run.');
        }
      } else if (attempt.outcome === 'lost') {
        // Cancellation is a request. Neither it nor anything else moves a lost run anywhere but where a person decides.
        if (run.resolution === null && run.state !== 'awaiting_input') {
          issue(['state'], 'An unresolved lost attempt parks the run at `awaiting_input`.');
        }
        if (run.resolution !== null && !STATES_AFTER_RESOLUTION.includes(run.state)) {
          issue(['state'], 'A resolved lost attempt does not make the run executable again.');
        }
      } else if (attempt.failure === 'cancelled_before_send') {
        // A cancel that took effect before a send was possible: the run is `cancelled`, the record of the attempt stays.
        if (run.state !== 'cancelled') {
          issue(['state'], 'An attempt cancelled before a send ends a run that is cancelled.');
        }
        if (run.cancelRequestedAt === null) {
          issue(
            ['cancelRequestedAt'],
            'A cancel before a send needs the cancel that was asked for.',
          );
        }
      } else if (!STATES_FOR_OUTCOME[run.direction][attempt.outcome]?.includes(run.state)) {
        issue(
          ['state'],
          `A ${run.direction} attempt that ${attempt.outcome} does not match this state.`,
        );
      }
      if (attempt.outcome === 'succeeded' || attempt.outcome === 'rolled_back') {
        const seen = proving(attempt.verifiedByObservationId, finishedAttemptAt);
        if (seen === undefined) {
          issue(
            ['attempt', 'verifiedByObservationId'],
            'The verifying observation must be of this attempt, this target and installation, made after the send was possible and shortly before the outcome, with a consistent ledger and no late writer.',
          );
        } else if (
          attempt.outcome === 'succeeded'
            ? seen.slot !== 'present_owned' || seen.ownerAttemptId !== attempt.id
            : seen.slot !== 'absent' || seen.unrelatedEntries !== 'unchanged'
        ) {
          issue(
            ['attempt', 'verifiedByObservationId'],
            'The observation does not show what this outcome claims.',
          );
        }
      }
      if (
        attempt.outcome === 'rollback_partial' &&
        !run.observations.some(
          (observation) => proving(observation.id, finishedAttemptAt) !== undefined,
        )
      ) {
        issue(
          ['observations'],
          'A partial rollback still needs proof that no late writer remains; without it the attempt is lost.',
        );
      }
      if (run.resolution !== null) {
        if (attempt.outcome !== 'lost') {
          issue(['resolution'], 'Only a lost attempt is resolved this way.');
        } else {
          if (run.resolution.attemptId !== attempt.id) {
            issue(['resolution', 'attemptId'], 'The resolution is for another attempt.');
          }
          if (
            attempt.guard.state !== 'released' ||
            attempt.guard.releasedAt !== run.resolution.resolvedAt
          ) {
            issue(
              ['resolution', 'resolvedAt'],
              'The guard is released with the resolution, in one transaction.',
            );
          }
          if (
            attempt.resolvedAt !== null &&
            instantMs(run.resolution.resolvedAt) < instantMs(attempt.resolvedAt)
          ) {
            issue(['resolution', 'resolvedAt'], 'A loss is released after it was recorded.');
          }
          const seen = run.observations.find(
            (observation) => observation.id === run.resolution?.observationId,
          );
          // What "no effect" looks like depends on what the attempt was to do. A create that had no effect leaves the
          // slot empty. A remove that had no effect leaves the marker it was to remove, owned by the create attempt it
          // names: an empty slot is just as compatible with a removal that was performed.
          const showsNoEffect =
            seen !== undefined &&
            (attempt.direction === 'apply'
              ? seen.slot === 'absent'
              : seen.slot === 'present_owned' &&
                seen.ownerAttemptId === attempt.rollbackOfAttemptId);
          if (
            seen === undefined ||
            !showsNoEffect ||
            evidenceProblem(run, attempt, seen, run.resolution.resolvedAt) !== null
          ) {
            issue(
              ['resolution', 'observationId'],
              "The evidence rests on a fresh observation of this attempt, target and installation, made after a send was possible, that shows no effect (an empty slot for a create, the create's own marker for a remove), no late writer and a consistent ledger.",
            );
          }
        }
      } else if (attempt.outcome === 'lost' && attempt.guard.state !== 'held') {
        issue(['attempt', 'guard'], 'A lost guard is released only by a recorded resolution.');
      }
    } else {
      if (run.approval !== null && run.approval.reservedAt !== null) {
        issue(['approval', 'reservedAt'], 'A reserved approval has its attempt.');
      }
      if (['succeeded', 'rolled_back', 'rollback_partial'].includes(run.state)) {
        issue(['state'], 'No attempt, no result.');
      }
      if (run.resolution !== null) {
        issue(['resolution'], 'Only a lost attempt is resolved this way.');
      }
    }
    if (run.finishedAt !== null && instantMs(run.finishedAt) < instantMs(run.createdAt)) {
      issue(['finishedAt'], 'A run cannot finish before it was made.');
    }
  })
  .meta({
    id: 'M4aRunView',
    description:
      'A run of the one M4a action. The retained guard is shown on the attempt even while the engine waits for a decision: `lost` is an outcome of an attempt, not a state of the run.',
  });
export type M4aRunView = z.infer<typeof M4aRunViewSchema>;

// ---------------------------------------------------------------------------------------------------------------
// Requests. None of them carries a host, a path, a command, a credential, a payload or an executable, and an unknown
// key is an error, so a client cannot add one.

/**
 * An identifier a command names (PR 5b): a UUID in the one lower-case form the store and the database keep. Another
 * spelling is refused by the contract (400 `validation_failed`), never folded and never passed on to a store.
 */
const CommandUuid = Uuid.regex(/^[0-9a-f-]{36}$/u, 'Use the canonical lower-case UUID.');

const IdempotencyKey = CommandUuid.describe(
  'Chosen by the client. A repeat with the same key and the same content returns the recorded outcome; the same key with other content is refused.',
);

export const CreateM4aRunRequestSchema = z.strictObject({ idempotencyKey: IdempotencyKey }).meta({
  id: 'CreateM4aRunRequest',
  description:
    'Asks for a run of `lab.marker.create.v1` on the configured disposable target. There is nothing else to say: the server builds the plan.',
});
export type CreateM4aRunRequest = z.infer<typeof CreateM4aRunRequestSchema>;

export const RequestM4aRollbackRequestSchema = z
  .strictObject({
    idempotencyKey: IdempotencyKey,
    sourceAttemptId: CommandUuid.describe('The exact successful create attempt to undo.'),
  })
  .meta({
    id: 'RequestM4aRollbackRequest',
    description:
      'Asks for a new, linked run of `lab.marker.remove.v1` that undoes one successful create attempt. It needs its own approval.',
  });
export type RequestM4aRollbackRequest = z.infer<typeof RequestM4aRollbackRequestSchema>;

export const M4aDecisionRequestSchema = z
  .discriminatedUnion('decision', [
    z.strictObject({
      decision: z.literal('approve'),
      idempotencyKey: IdempotencyKey,
      planHash: Sha256Schema,
      envelopeHash: Sha256Schema,
      confirmSelfApproval: z
        .boolean()
        .optional()
        .describe(
          'Required when the person who approves is the one who asked: a deliberate choice, recorded.',
        ),
    }),
    z.strictObject({
      decision: z.literal('reject'),
      idempotencyKey: IdempotencyKey,
      planHash: Sha256Schema,
    }),
    z.strictObject({
      decision: z.literal('revoke'),
      idempotencyKey: IdempotencyKey,
      approvalId: CommandUuid,
    }),
    z.strictObject({
      decision: z.literal('resolve_no_effect'),
      idempotencyKey: IdempotencyKey,
      attemptId: CommandUuid.describe('The original `lost` attempt.'),
      evidenceId: CommandUuid.describe(
        'The evidence record the server holds for that attempt. It points at a record; it carries no claim of the client.',
      ),
    }),
  ])
  .meta({
    id: 'M4aDecisionRequest',
    description:
      'A person approves a specific plan and envelope, rejects a plan, revokes an approval, or, for a `lost` attempt, resolves it as `proven_no_effect` on evidence the server holds. An approval names the hashes it saw: if either changed meanwhile the answer is `m4a_approval_stale`. Every approval and every resolution also needs a fresh step-up on the session.',
  });
export type M4aDecisionRequest = z.infer<typeof M4aDecisionRequestSchema>;

export const M4aRunIdParamsSchema = z.object({ id: Uuid });

/** The run of the path of a command: only the canonical lower-case form (400 otherwise), unlike a read (404). */
export const M4aCommandRunIdParamsSchema = z.object({ id: CommandUuid });

export const M4aEventsQuerySchema = z.object({
  after: z.coerce
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Return events with a number above this one; 0 (the default) starts at the first.'),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(M4A_EVENTS_PAGE_MAX)
    .optional()
    .describe(`Events per page, ${String(M4A_EVENTS_PAGE_DEFAULT)} by default.`),
});
export type M4aEventsQuery = z.infer<typeof M4aEventsQuerySchema>;

// ---------------------------------------------------------------------------------------------------------------
// The events of a run, polled by `after=<seq>`.

/**
 * Every kind of event declares its own facts, and each fact is a flag or a member of a closed list: no free string, so
 * an address, a path, a command or a line a receiver printed cannot be carried by accident, whatever its form. A fact
 * that is not declared for the kind, and a kind that is not listed, are refused; a new kind is a change of the contract.
 */
const eventSeq = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const eventKind = <Type extends string, Shape extends z.ZodRawShape>(
  type: Type,
  data: Shape,
): z.ZodObject<
  {
    seq: typeof eventSeq;
    at: typeof Instant;
    type: z.ZodLiteral<Type>;
    data: z.ZodObject<Shape, z.core.$strict>;
  },
  z.core.$strict
> =>
  z.strictObject({ seq: eventSeq, at: Instant, type: z.literal(type), data: z.strictObject(data) });

export const M4aEventSchema = z
  .discriminatedUnion('type', [
    eventKind('run.created', { risk: z.literal('high') }),
    eventKind('run.request_approval', {}),
    eventKind('run.approve', { step_up: z.boolean() }),
    eventKind('run.reject', {}),
    eventKind('run.cancel_requested', {}),
    eventKind('m4a.approval.revocation', { state: z.enum(M4A_REVOCATION_STATES) }),
    eventKind('m4a.attempt.reserved', { guard: z.literal('held') }),
    eventKind('m4a.attempt.dispatched', {}),
    eventKind('m4a.attempt.resolved', {
      outcome: M4aOutcomeSchema,
      uncertainty: M4aUncertaintySchema.optional(),
      failure: M4aFailureKindSchema.optional(),
      guard: z.enum(M4A_GUARD_STATES),
      run_state: M4aRunStateSchema,
    }).superRefine((event, ctx) => {
      const { outcome, uncertainty, failure, guard, run_state: runState } = event.data;
      const issue = (key: string, message: string): void => {
        ctx.addIssue({ code: 'custom', path: ['data', key], message });
      };
      // The run state that each outcome leaves; a cancel before any send is a failure of its own kind.
      const states: readonly M4aRunState[] =
        outcome === 'failed'
          ? [failure === 'cancelled_before_send' ? 'cancelled' : 'failed']
          : outcome === 'lost'
            ? ['awaiting_input']
            : [outcome];
      if (!states.includes(runState)) {
        issue('run_state', `An attempt that ${outcome} leaves the run ${states.join(' or ')}.`);
      }
      if (outcome === 'lost' && guard !== 'held') {
        issue('guard', 'A lost attempt keeps its guard.');
      }
      if ((outcome === 'lost') !== (uncertainty !== undefined)) {
        issue('uncertainty', 'What is uncertain is given exactly for a lost attempt.');
      }
      if ((outcome === 'failed') !== (failure !== undefined)) {
        issue('failure', 'The kind of failure is given exactly for a failed attempt.');
      }
    }),
    eventKind('m4a.observation.recorded', {
      purpose: z.enum(M4A_OBSERVATION_PURPOSES),
      slot: z.enum(M4A_SLOT_FINDINGS),
      no_late_writer: z.enum(['proven', 'not_proven']),
      ledger: z.enum(M4A_LEDGER_FINDINGS),
    }),
    eventKind('m4a.resolution.recorded', {
      kind: z.literal('proven_no_effect'),
      guard: z.literal('released'),
      run_state: z.literal('awaiting_input'),
    }),
  ])
  .meta({ id: 'M4aEvent' });
export type M4aEvent = z.infer<typeof M4aEventSchema>;

export const M4aEventPageSchema = z
  .object({
    events: z
      .array(M4aEventSchema)
      .max(M4A_EVENTS_PAGE_MAX)
      .describe('Oldest first, without gaps.'),
    nextAfter: Seq.describe(
      "Pass this as `after` next time. It is the number of the last event returned, or the request's `after` when there was none.",
    ),
    hasMore: z.boolean(),
  })
  .superRefine((page, ctx) => {
    page.events.forEach((event, index) => {
      const previous = page.events[index - 1];
      if (previous !== undefined && event.seq !== previous.seq + 1) {
        ctx.addIssue({
          code: 'custom',
          path: ['events', index, 'seq'],
          message: 'Event numbers follow each other without a gap.',
        });
      }
    });
    const last = page.events[page.events.length - 1];
    if (last !== undefined && page.nextAfter !== last.seq) {
      ctx.addIssue({
        code: 'custom',
        path: ['nextAfter'],
        message: 'The next page starts after the last event returned.',
      });
    }
    if (page.events.length === 0 && page.hasMore) {
      ctx.addIssue({
        code: 'custom',
        path: ['hasMore'],
        message: 'An empty page has nothing more.',
      });
    }
  })
  .meta({ id: 'M4aEventPage' });
export type M4aEventPage = z.infer<typeof M4aEventPageSchema>;

// ---------------------------------------------------------------------------------------------------------------
// Errors. The envelope is the one of `ApiError`; the codes are listed here and are part of `ERROR_CODES` since the
// commands are registered (PR 5b), each with the one HTTP status it is answered with (`M4A_ERROR_STATUS`).

/**
 * The codes a kept refusal may carry (`M4aSenderRefusal`, a receiver's or the sender's refusal of a delivery): the check
 * of the database lists exactly these (migration `20261227000000_m4a_records`). A code that only a command answers with,
 * before anything is written, is not one of them (`M4A_ERROR_CODES` adds it).
 */
export const M4A_KEPT_ERROR_CODES = [
  // The build is `disabled`. Or the receiver is disarmed: `disarm_confirmed` is a lock the receiver acknowledged,
  // `disarm_unconfirmed` is a state nobody could confirm (a restore does not proceed on it, and nothing is admitted).
  'm4a_disabled',
  'm4a_disarmed',
  'm4a_unsupported_action',
  // The decision names a plan or envelope that is no longer current, or the approval ran out of time or revisions.
  'm4a_approval_stale',
  // Another decision was recorded first (two approvals, an approval against a revocation).
  'm4a_decision_conflict',
  // The idempotency key was used with other content.
  'm4a_idempotency_mismatch',
  // The slot is not as the action requires: any pre-existing entry blocks a create.
  'm4a_slot_blocked',
  // An unresolved attempt holds the slot, in this run or another; `details.attemptId` names it.
  'm4a_guard_held',
  // The reservation did not commit or its outcome is unknown: nothing was sent; `details.attemptId` is the one to look up.
  'm4a_commit_unknown',
  // The receiver or the sender refused a new admission: late, no current authority, no usable ledger or epoch.
  'm4a_admission_refused',
  'm4a_rollback_unavailable',
  // `resolve_no_effect` was refused: the attempt is not lost, is already resolved, or the evidence is missing or stale.
  'm4a_resolution_refused',
] as const;
/** The code of a kept refusal; the error of a command may carry any of `M4A_ERROR_CODES`. */
export const M4aKeptErrorCodeSchema = z.enum(M4A_KEPT_ERROR_CODES);
export type M4aKeptErrorCode = z.infer<typeof M4aKeptErrorCodeSchema>;

/** Every code an M4a error carries. */
export const M4A_ERROR_CODES = [
  ...M4A_KEPT_ERROR_CODES,
  // The owner approved their own request without `confirmSelfApproval: true`: refused before anything was recorded.
  'm4a_self_approval_unconfirmed',
] as const;
export const M4aErrorCodeSchema = z.enum(M4A_ERROR_CODES).meta({ id: 'M4aErrorCode' });
export type M4aErrorCode = z.infer<typeof M4aErrorCodeSchema>;

/**
 * The text of each code, written here and nowhere else. A response says exactly this: nothing that a receiver, a helper
 * or a library printed (an address, a path, a command, a refusal text) can reach a client through `message`. A client
 * does not branch on it; it branches on the code and on `details`.
 */
export const M4A_ERROR_MESSAGES = {
  m4a_disabled: 'M4a is disabled in this build.',
  m4a_disarmed: 'The receiver is not admitting new operations.',
  m4a_unsupported_action: 'This action is not supported.',
  m4a_approval_stale: 'The approval no longer matches the plan. Ask for a new approval.',
  m4a_decision_conflict: 'Another decision was recorded first.',
  m4a_self_approval_unconfirmed:
    'Approving your own request needs confirmSelfApproval: true. Nothing was recorded.',
  m4a_idempotency_mismatch: 'The idempotency key was used with other content.',
  m4a_slot_blocked: 'The slot is not as the action requires.',
  m4a_guard_held: 'An earlier attempt on this slot has no known outcome.',
  m4a_commit_unknown:
    'The reservation may or may not have been recorded. Nothing was sent. Look up the attempt.',
  m4a_admission_refused: 'The operation was not admitted.',
  m4a_rollback_unavailable: 'The rollback is not available.',
  m4a_resolution_refused: 'The resolution was refused.',
} as const satisfies Record<M4aErrorCode, string>;

/**
 * The HTTP status each code is answered with: 400 for an action that does not exist or a body that must say more (a
 * self-approval without confirmSelfApproval: true), 409 for a refusal on the state of
 * the run, its approval, its slot or its key, 503 for what the server cannot do now (a disabled build, a disarmed
 * receiver, a reservation whose commit is unknown).
 */
export const M4A_ERROR_STATUS = {
  m4a_disabled: 503,
  m4a_disarmed: 503,
  m4a_unsupported_action: 400,
  m4a_approval_stale: 409,
  m4a_decision_conflict: 409,
  m4a_self_approval_unconfirmed: 400,
  m4a_idempotency_mismatch: 409,
  m4a_slot_blocked: 409,
  m4a_guard_held: 409,
  m4a_commit_unknown: 503,
  m4a_admission_refused: 409,
  m4a_rollback_unavailable: 409,
  m4a_resolution_refused: 409,
} as const satisfies Record<M4aErrorCode, 400 | 409 | 503>;

/**
 * The text of `write_unknown` (an error code of `ERROR_CODES`, not of M4a): a command whose commit is not known to have
 * happened or not. It says nothing about a send, which no command makes.
 */
export const M4A_WRITE_UNKNOWN_MESSAGE =
  'The request may or may not have been recorded. Repeat it with the same idempotency key, then read the run.';

export const M4A_ERROR_REASON_LIST = [
  'build_disabled',
  'disarm_confirmed',
  'disarm_unconfirmed',
  'entry_present',
  'entry_unexpected',
  'window_closed',
  'approval_too_old',
  'evidence_expired',
  'authority_unavailable',
  'ledger_unavailable',
  'epoch_unknown',
  'generation_stale',
  'source_not_succeeded',
  'already_rolled_back',
  'source_unresolved',
  'attempt_not_lost',
  'already_resolved',
  'evidence_insufficient',
  'evidence_stale',
] as const;
export const M4aErrorReasonSchema = z.enum(M4A_ERROR_REASON_LIST).meta({ id: 'M4aErrorReason' });
export type M4aErrorReason = z.infer<typeof M4aErrorReasonSchema>;

/** The reasons each code may carry, from the closed list. A code that is not in the table carries none. */
export const M4A_ERROR_REASONS = {
  m4a_disabled: ['build_disabled'],
  m4a_disarmed: ['disarm_confirmed', 'disarm_unconfirmed'],
  m4a_slot_blocked: ['entry_present', 'entry_unexpected'],
  m4a_admission_refused: [
    'window_closed',
    'approval_too_old',
    'evidence_expired',
    'authority_unavailable',
    'ledger_unavailable',
    'epoch_unknown',
    'generation_stale',
  ],
  m4a_rollback_unavailable: ['source_not_succeeded', 'already_rolled_back', 'source_unresolved'],
  m4a_resolution_refused: [
    'attempt_not_lost',
    'already_resolved',
    'evidence_insufficient',
    'evidence_stale',
  ],
} as const satisfies Partial<Record<M4aErrorCode, readonly M4aErrorReason[]>>;

export const M4aErrorDetailsSchema = z
  .strictObject({
    reason: M4aErrorReasonSchema.optional(),
    staleReasons: z.array(M4aStaleReasonSchema).min(1).max(M4A_STALE_REASONS.length).optional(),
    attemptId: Uuid.optional(),
    runId: Uuid.optional(),
  })
  .meta({ id: 'M4aErrorDetails' });
export type M4aErrorDetails = z.infer<typeof M4aErrorDetailsSchema>;

export const M4aErrorSchema = z
  .object({
    error: z.object({
      code: M4aErrorCodeSchema,
      message: z
        .string()
        .max(200)
        .describe(
          'The text of the server catalogue for the code (`M4A_ERROR_MESSAGES`), for logs and developers; not for branching. Never text that a receiver, a helper or a library printed.',
        ),
      requestId: z
        .string()
        .regex(/^[A-Za-z0-9._-]{1,64}$/u)
        .describe(
          'Made by the server, or the `x-request-id` of the request when it has this form; also sent in the x-request-id response header.',
        ),
      details: M4aErrorDetailsSchema,
    }),
  })
  .superRefine(({ error }, ctx) => {
    if (error.message !== (M4A_ERROR_MESSAGES as Partial<Record<string, string>>)[error.code]) {
      ctx.addIssue({
        code: 'custom',
        path: ['error', 'message'],
        message: 'The message is the one of the catalogue for the code.',
      });
    }
    const issue = (path: string, message: string): void => {
      ctx.addIssue({ code: 'custom', path: ['error', 'details', path], message });
    };
    const allowed: readonly string[] | undefined = (
      M4A_ERROR_REASONS as Partial<Record<M4aErrorCode, readonly string[]>>
    )[error.code];
    if (allowed === undefined) {
      if (error.details.reason !== undefined) {
        issue('reason', `${error.code} carries no reason.`);
      }
    } else if (error.details.reason === undefined || !allowed.includes(error.details.reason)) {
      issue('reason', `${error.code} needs one of: ${allowed.join(', ')}.`);
    }
    if (error.code === 'm4a_approval_stale' && error.details.staleReasons === undefined) {
      issue('staleReasons', 'A stale approval says why.');
    }
    if (error.code !== 'm4a_approval_stale' && error.details.staleReasons !== undefined) {
      issue('staleReasons', 'Only a stale approval lists stale reasons.');
    }
    if (
      ['m4a_guard_held', 'm4a_commit_unknown', 'm4a_resolution_refused'].includes(error.code) &&
      error.details.attemptId === undefined
    ) {
      issue('attemptId', 'The answer names the attempt to look up.');
    }
  })
  .meta({
    id: 'M4aError',
    description: 'The `ApiError` envelope with an M4a code and its closed details.',
  });
export type M4aError = z.infer<typeof M4aErrorSchema>;

// ---------------------------------------------------------------------------------------------------------------
// The closed lists of a refusal (ADR 0057, "Receiver contract"). They live here, with the error codes they come with,
// because a refusal is more than the receiver's answer: the store keeps it as the confirmation of no effect, so the
// policy, the receiver port and the store must check one and the same list.

/** Every check the admission policy of M4a makes, by name, so a test, an audit entry or a refusal can say which refused. */
export const M4A_POLICY_CHECKS = [
  'build_disabled',
  'mode_mismatch',
  'plan_invalid',
  'binding_invalid',
  'action_not_in_catalogue',
  'risk_not_high',
  'inverse_missing',
  'post_check_missing',
  'exclusions_missing',
  'lab_set_changed',
  'lab_member_missing',
  'lab_member_mismatch',
  'lab_identity_unverified',
  'lab_tag_missing',
  'lab_scope_incomplete',
  'approval_required',
  'approval_missing',
  'approval_rejected',
  'approval_for_other_plan',
  'approval_for_other_envelope',
  'approver_not_interactive_owner',
  'step_up_missing',
  'self_approval_unconfirmed',
  'approval_revoked',
  'approval_not_yet_decided',
  'revision_changed',
  'generation_stale',
  'clock_unbounded',
  'window_not_open',
  'window_closed',
  'approval_too_old',
  'evidence_expired',
  'preimage_missing',
  'preimage_unknown',
  'entry_present',
  'expected_entry_missing',
  'entry_not_owned',
  'guard_held',
  'guard_not_reserved',
  'guard_unknown',
] as const;

/** The causes for which the receiver refuses an attempt (or, for an observation, a look). */
export const M4A_RECEIVER_REFUSAL_CAUSES = [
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
] as const;

/** The causes that are the sender's: a sender's refusal is never the receiver's word about a claimed attempt. */
export const M4A_SENDER_REFUSAL_CAUSES = [
  'not_reserved',
  'binding_mismatch',
  'sender_policy',
] as const;

/** Every cause of a refusal: the receiver's first, then the sender's. */
export const M4A_REFUSAL_CAUSES = [
  ...M4A_RECEIVER_REFUSAL_CAUSES,
  ...M4A_SENDER_REFUSAL_CAUSES,
] as const;

/** An identifier in its one canonical form: a UUID in lower case, as the store and the database keep it. */
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const distinct = (items: readonly unknown[]): boolean => new Set(items).size === items.length;

const refusalOf = <const C extends readonly [string, ...string[]]>(causes: C) =>
  z.strictObject({
    cause: z.enum(causes),
    /**
     * The error of the contract a client is shown for it, with the reason its code may carry: one of the codes a kept
     * refusal may carry, as the database checks it.
     */
    code: M4aKeptErrorCodeSchema,
    reason: M4aErrorReasonSchema.nullable(),
    staleReasons: z
      .array(M4aStaleReasonSchema)
      .max(M4A_STALE_REASONS.length)
      .refine(distinct, 'Each stale reason is named once.'),
    /** For a refusal of the policy, the checks that refused, each named once. */
    checks: z
      .array(z.enum(M4A_POLICY_CHECKS))
      .max(M4A_POLICY_CHECKS.length)
      .refine(distinct, 'Each check is named once.'),
    /** The attempt to look up, for a code that names one (an unresolved attempt that holds the slot). */
    attemptId: z.string().regex(CANONICAL_UUID, 'Use the canonical lower-case UUID.').nullable(),
  });

/**
 * A refusal, by the side that refused: every field a number, a flag, an identifier or a member of a closed list. The one
 * schema of the policy, the receiver port, the steps and the store (ADR 0057, "What a receiver answer proves").
 */
export const M4aRefusalSchema = refusalOf(M4A_REFUSAL_CAUSES);
export type M4aRefusal = z.infer<typeof M4aRefusalSchema>;

/**
 * A refusal the receiver gives for an attempt: one of its own causes, never the sender's. Only such a refusal, recorded
 * in the receiver order, proves that the attempt was not admitted.
 */
export const M4aReceiverRefusalSchema = refusalOf(M4A_RECEIVER_REFUSAL_CAUSES);
export type M4aReceiverRefusal = z.infer<typeof M4aReceiverRefusalSchema>;

/**
 * The answer of the receiver port to a dispatch (ADR 0057, "Receiver contract"), one of four kinds and nothing else:
 * `refused` and `terminal` speak for an attempt and name it and its envelope; `rejected` is what happened to one delivery;
 * `unknown` is anything else. Every field is a number, a flag, a time, an identifier or a member of a closed list. The
 * steps read the receiver with it (`M4aDispatchResultSchema` of `@swellwright/steps`), and the store keeps the winner's
 * record of a send only in this form (`recordSendResult`).
 */
export const M4A_DISPATCH_REJECTIONS = [
  'request_invalid',
  'wrong_operation',
  'other_installation',
  'disabled',
] as const;
export const M4A_DISPATCH_EFFECTS = ['created', 'removed'] as const;

/** An identifier as the receiver port names it: a UUID in its canonical lower-case form, never folded. */
const CanonicalId = z
  .uuid()
  .refine((value) => value === value.toLowerCase(), 'Use the canonical lower-case form.');

export const M4aDispatchAnswerSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('refused'),
    attemptId: CanonicalId,
    envelopeHash: Sha256Schema,
    refusal: M4aReceiverRefusalSchema,
    replayed: z.boolean(),
    receiverSeq: PositiveInt.nullable(),
  }),
  z.strictObject({
    kind: z.literal('terminal'),
    attemptId: CanonicalId,
    envelopeHash: Sha256Schema,
    effect: z.enum(M4A_DISPATCH_EFFECTS),
    admission: M4aAdmissionSchema,
    replayed: z.boolean(),
  }),
  z.strictObject({ kind: z.literal('rejected'), rejection: z.enum(M4A_DISPATCH_REJECTIONS) }),
  z.strictObject({ kind: z.literal('unknown'), uncertainty: M4aUncertaintySchema }),
]);
export type M4aDispatchAnswer = z.infer<typeof M4aDispatchAnswerSchema>;
