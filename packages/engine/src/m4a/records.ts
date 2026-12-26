// The records of M4a (ADR 0057): what is kept of one reversible action on one disposable lab target, and the port of the
// store that keeps it. Every record is appended once and never changed. The store holds:
//   - the request of a run (its server-built plan, the approval and attempt ID chosen up front, and for a rollback the
//     one successful create attempt it undoes);
//   - the one decision on it (approved or rejected), a revocation that was asked for and the receiver's word that it took
//     effect;
//   - the attempt: the approval reserved once, the durable intent and the guard of the physical slot `(targetEpoch, slot)`;
//   - the first moment a send was possible, the observations, the evidence the server holds, the outcome (with the
//     receiver's admission when it is known), and the one release of a lost guard (`proven_no_effect`).
// The guard is released only by an outcome that may release it, or by that resolution, in the same transaction and with
// strict audit. A retry, a takeover, a cancel, a restart or a time never releases it: there is no operation that could.
//
// Times are milliseconds on the clock of the control plane, given by the caller like everywhere in the engine, except the
// two that the receiver stamps on its own clock (`admission.admittedAt`, `effect.effectiveAt`): those are kept and shown,
// and never compared with a time of the control plane. The receiver order (`receiverSeq`) and the number of the event in
// the run (`eventSeq`) order across the two sides.

import type {
  CreateM4aRunRequest,
  M4aAction,
  M4aDecisionRequest,
  M4aDirection,
  M4aErrorCode,
  M4aErrorDetails,
  M4aFailureKind,
  M4aOutcome,
  M4aPlan,
  M4aUncertainty,
  M4aUnverified,
  RequestM4aRollbackRequest,
} from '@swellwright/contracts';

import type { JsonValue } from '../plan.js';
import { StoreError } from '../store.js';

/** Who did it, as the audit log names them. */
export interface M4aActorRef {
  readonly id: string;
  readonly name: string;
}

export interface M4aRequestRecord {
  readonly runId: string;
  readonly idempotencyKey: string;
  /** `v1:` and the SHA-256 of the canonical client request: a replay with the same key must match it. */
  readonly requestDigest: string;
  readonly direction: M4aDirection;
  readonly plan: M4aPlan;
  readonly approvalId: string;
  /** Chosen before anything could be sent and never replaced. */
  readonly attemptId: string;
  readonly rollbackOfRunId: string | null;
  readonly rollbackOfAttemptId: string | null;
  readonly targetEpoch: number;
  readonly slot: string;
  readonly requestedBy: M4aActorRef | null;
  readonly requestedAt: number;
  readonly auditSeq: number;
}

export interface M4aDecisionRecord {
  readonly approvalId: string;
  readonly runId: string;
  readonly idempotencyKey: string;
  readonly requestDigest: string;
  readonly decision: 'approved' | 'rejected';
  readonly planHash: string;
  readonly envelopeHash: string;
  readonly decidedBy: M4aActorRef;
  readonly selfApproval: boolean;
  readonly stepUp: boolean;
  readonly decidedAt: number;
  /** The earliest of the decision plus 15 minutes, the end of the window and the expiry of the evidence; null when rejected. */
  readonly validUntil: number | null;
  readonly eventSeq: number;
  readonly auditSeq: number;
}

export interface M4aRevocationEffectRecord {
  readonly receiverSeq: number;
  /** The receiver's clock. */
  readonly effectiveAt: number;
  readonly recordedAt: number;
  readonly eventSeq: number;
  readonly auditSeq: number;
}

export interface M4aRevocationRecord {
  readonly approvalId: string;
  readonly runId: string;
  readonly idempotencyKey: string;
  readonly requestDigest: string;
  readonly requestedBy: M4aActorRef;
  readonly requestedAt: number;
  readonly eventSeq: number;
  readonly auditSeq: number;
  /** Null while only asked for: a pending revocation changes nothing. */
  readonly effect: M4aRevocationEffectRecord | null;
}

export interface M4aAdmissionRecord {
  /** The receiver's clock. */
  readonly admittedAt: number;
  readonly receiverSeq: number;
}

export interface M4aOutcomeRecord {
  readonly outcome: M4aOutcome;
  readonly failure: M4aFailureKind | null;
  readonly uncertainty: M4aUncertainty | null;
  /** In the order of `M4A_UNVERIFIED`. */
  readonly unverified: readonly M4aUnverified[];
  readonly dispatchedAt: number | null;
  readonly admission: M4aAdmissionRecord | null;
  readonly verifiedByObservationId: string | null;
  /** The receiver's word that a claimed attempt ended without effect; set exactly for a failure after a claim. */
  readonly confirmation: M4aFailureConfirmation | null;
  readonly guard: 'released' | 'retained';
  readonly resolvedAt: number;
  readonly eventSeq: number;
  readonly auditSeq: number;
}

export interface M4aResolutionRecord {
  readonly resolutionId: string;
  readonly kind: 'proven_no_effect';
  readonly evidenceId: string;
  readonly observationId: string;
  readonly idempotencyKey: string;
  readonly requestDigest: string;
  readonly resolvedBy: M4aActorRef;
  readonly resolvedAt: number;
  readonly eventSeq: number;
  readonly auditSeq: number;
}

export interface M4aReleaseRecord {
  readonly kind: 'outcome' | 'resolution';
  readonly releasedAt: number;
}

/**
 * The transition of a reserved attempt that happens once: `claimed` (a send became possible; the claimer sends exactly
 * once) or `abandoned` (the only proof of the store that nothing was or will be sent). One excludes the other for ever.
 */
export interface M4aDispatchRecord {
  readonly kind: 'claimed' | 'abandoned';
  /** The control plane's clock. */
  readonly at: number;
  /** The fence of the executor's claim on the run that made the transition (ADR 0048). */
  readonly fence: number;
  /** The run event of a claim; an abandonment has none (the contract has no event for it, the outcome follows). */
  readonly eventSeq: number | null;
}

export interface M4aAttemptRecord {
  readonly attemptId: string;
  readonly runId: string;
  readonly approvalId: string;
  readonly direction: M4aDirection;
  readonly rollbackOfAttemptId: string | null;
  readonly targetEpoch: number;
  readonly slot: string;
  /** The place of the attempt in the chain of guards of its slot, from 1. */
  readonly generation: number;
  readonly reservedAt: number;
  readonly reservedBy: M4aActorRef | null;
  readonly eventSeq: number;
  readonly auditSeq: number;
  /** The one decision about sending: claimed (a send may follow) or abandoned (nothing was or will be sent). */
  readonly dispatch: M4aDispatchRecord | null;
  readonly outcome: M4aOutcomeRecord | null;
  readonly resolution: M4aResolutionRecord | null;
  /** Null exactly while the attempt holds the guard of its slot. */
  readonly release: M4aReleaseRecord | null;
}

export const M4A_OBSERVATION_SLOTS = [
  'absent',
  'present_owned',
  'present_foreign',
  'unknown',
] as const;

export interface M4aObservationRecord {
  readonly observationId: string;
  readonly runId: string;
  readonly attemptId: string | null;
  readonly purpose: 'verify_apply' | 'verify_rollback' | 'reconcile' | 'inspect';
  readonly observedAt: number;
  readonly targetAlias: string;
  readonly targetEpoch: number;
  readonly accessRevision: number;
  readonly destinationRevision: number;
  readonly slot: (typeof M4A_OBSERVATION_SLOTS)[number];
  readonly ownerAttemptId: string | null;
  readonly unrelatedEntries: 'unchanged' | 'changed' | 'unknown';
  readonly noLateWriter: 'proven' | 'not_proven';
  readonly ledger: 'consistent' | 'missing' | 'restored' | 'inconsistent' | 'unreadable';
  readonly eventSeq: number;
}

export interface M4aEvidenceRecord {
  readonly evidenceId: string;
  readonly runId: string;
  readonly attemptId: string;
  readonly observationId: string;
  readonly accounted: M4aEvidenceAccounted;
  readonly recordedAt: number;
}

/** Who holds the slot now: the newest attempt of its chain, and whether its guard is released. */
export interface M4aSlotHead {
  readonly attemptId: string;
  readonly generation: number;
  readonly released: boolean;
}

/** A write and whether it only returned what was already recorded (an exact replay). */
export interface M4aWrite<T> {
  readonly record: T;
  readonly replayed: boolean;
}

// ---------------------------------------------------------------------------------------------------------------
// What a caller gives.

export interface NewM4aRequest {
  /** The client's request: a create, or a rollback that names the attempt to undo. */
  readonly request: CreateM4aRunRequest | RequestM4aRollbackRequest;
  /** Built by the server; it names the run, the attempt and the target. */
  readonly plan: M4aPlan;
  readonly approvalId: string;
  readonly requestedBy: M4aActorRef | null;
  readonly now: number;
}

export interface NewM4aDecision {
  readonly runId: string;
  readonly request: Extract<M4aDecisionRequest, { decision: 'approve' | 'reject' }>;
  readonly actor: M4aActorRef;
  /** Whether a fresh step-up was verified on the session; an approval needs one. */
  readonly stepUp: boolean;
  readonly now: number;
}

export interface NewM4aRevocation {
  readonly runId: string;
  readonly request: Extract<M4aDecisionRequest, { decision: 'revoke' }>;
  readonly actor: M4aActorRef;
  readonly now: number;
}

export interface NewM4aRevocationEffect {
  readonly approvalId: string;
  readonly receiverSeq: number;
  readonly effectiveAt: number;
  readonly now: number;
}

export interface NewM4aReservation {
  readonly runId: string;
  readonly actor: M4aActorRef | null;
  readonly now: number;
}

/**
 * What an executor gives to claim or abandon the send of an attempt. The identifiers are lower-case canonical UUIDs, the
 * envelope hash 64 lower-case hex digits, the fence that of its claim on the run, and `at` an instant in UTC with `Z`
 * (at most milliseconds) on the clock of the control plane. Anything else is refused (`InvalidDataError`) before anything
 * is read or written.
 */
export interface M4aDispatchClaimRequest {
  readonly runId: string;
  readonly attemptId: string;
  readonly envelopeHash: string;
  readonly fence: number;
  readonly at: string;
}

/**
 * The answer of `claimDispatch`, given only after the claim committed (there is no form of it inside a caller's
 * transaction: a claim that has not committed authorizes nothing):
 *   - `claimed`: this call made the transition from reserved to dispatched; the caller sends exactly once. Of any number
 *     of calls for one attempt, concurrent or later, exactly one ever gets it.
 *   - `not_owner`: the attempt was reserved for this run, but the transition was made already (claimed or abandoned), or
 *     the run is not held now by an executor of the attempt's direction with this fence and a lease that runs at `at`,
 *     or the envelope or the holder of the guard is not this one. Nothing was written; the caller neither sends nor
 *     records an outcome.
 *   - `not_reserved`: the store has, now, no reservation of this attempt for this run. It is not a tombstone and proves
 *     nothing about a send (the IDs may be wrong, or a reservation may still be unknown): treat it as unknown. Only an
 *     `abandoned` answer proves that nothing was or will be sent.
 * A call that throws has an unknown result: nothing is sent, and a later call can claim only if this one did not commit.
 */
export type M4aDispatchClaim =
  { readonly kind: 'claimed' } | { readonly kind: 'not_owner' } | { readonly kind: 'not_reserved' };

/**
 * The answer of `abandonDispatch`, under the same rules: `abandoned` means this call ended the attempt's chance to be
 * sent, for ever, and is the only proof of the store that nothing was sent; after a claim it is `not_owner`. The guard
 * stays held: ADR 0057 releases it only with an outcome (a `failed` one here, which the caller records next).
 */
export type M4aDispatchAbandon =
  | { readonly kind: 'abandoned' }
  | { readonly kind: 'not_owner' }
  | { readonly kind: 'not_reserved' };

export type NewM4aObservation = Omit<M4aObservationRecord, 'eventSeq'> & { readonly now: number };

/**
 * What the evidence of no effect accounts for: exactly these seven items, each `true` (ADR 0057). Any other key, a
 * missing one or another value is refused, and the store writes the values it was given.
 */
export interface M4aEvidenceAccounted {
  readonly sender: true;
  readonly queuedDelivery: true;
  readonly receiver: true;
  readonly noEffect: true;
  readonly noRemainingWriter: true;
  readonly slotOwnership: true;
  readonly slotRevision: true;
}

export interface NewM4aEvidence {
  readonly evidenceId: string;
  readonly attemptId: string;
  readonly observationId: string;
  /** Every item must hold for the record to exist: an absent marker alone is not evidence. */
  readonly accounted: M4aEvidenceAccounted;
  readonly now: number;
}

/**
 * The receiver's terminal answer for a claimed attempt that failed: it names this attempt, the envelope of its request
 * and the action of its direction, and says the action left no effect. A failure after a claim releases the guard only
 * with it (and `terminal_accounted` also only with a current observation that shows no effect); without it the attempt
 * is `lost` and the guard stays held.
 */
export interface M4aFailureConfirmation {
  readonly attemptId: string;
  readonly envelopeHash: string;
  readonly action: M4aAction;
  readonly effect: 'none';
  /** The place of the answer in the receiver order: after the admission, when there was one. */
  readonly receiverSeq: number;
  /** The receiver's clock. */
  readonly reportedAt: number;
}

export interface NewM4aOutcome {
  readonly attemptId: string;
  readonly outcome: M4aOutcome;
  readonly failure: M4aFailureKind | null;
  readonly uncertainty: M4aUncertainty | null;
  readonly unverified: readonly M4aUnverified[];
  /**
   * The current observation that shows the outcome: required for `succeeded`, `rolled_back` and a `terminal_accounted`
   * failure after a claim; `rollback_partial` needs a current proof among the attempt's observations instead.
   */
  readonly verifiedByObservationId: string | null;
  readonly admission: M4aAdmissionRecord | null;
  /** Exactly for a `failed` outcome after a claim (`definite_rejection` or `terminal_accounted`). */
  readonly confirmation: M4aFailureConfirmation | null;
  readonly now: number;
}

export interface NewM4aResolution {
  readonly runId: string;
  readonly request: Extract<M4aDecisionRequest, { decision: 'resolve_no_effect' }>;
  readonly resolutionId: string;
  readonly actor: M4aActorRef;
  readonly stepUp: boolean;
  readonly now: number;
}

// ---------------------------------------------------------------------------------------------------------------
// Audit and the port.

export const M4A_AUDIT_KINDS = [
  'request',
  'approve',
  'reject',
  'revoke',
  'revocation_effective',
  'reserve',
  'outcome',
  'resolve',
] as const;
export type M4aAuditKind = (typeof M4A_AUDIT_KINDS)[number];

/**
 * What a record asks the strict audit to say. The auditor writes it in the transaction of the record and answers with the
 * number of the event, which the record keeps; a failure of the auditor fails the record. Which audit action a fact
 * becomes is the caller's (the API names its actions together with its routes), so the store knows only the facts.
 */
/**
 * The object the audit event of a record names: the database accepts a record only with an audit event of exactly this
 * object type and ID, with the outcome `success`, written by the same transaction (a trigger of the migration).
 */
export const M4A_AUDIT_OBJECT_TYPES = {
  request: 'm4a_request',
  approve: 'm4a_decision',
  reject: 'm4a_decision',
  revoke: 'm4a_revocation',
  revocation_effective: 'm4a_revocation_effect',
  reserve: 'm4a_attempt',
  outcome: 'm4a_outcome',
  resolve: 'm4a_resolution',
} as const satisfies Record<M4aAuditKind, string>;
export type M4aAuditObjectType = (typeof M4A_AUDIT_OBJECT_TYPES)[M4aAuditKind];

export interface M4aAuditFact {
  readonly kind: M4aAuditKind;
  /**
   * What the audit event must name as its object: the run of a request, the approval of a decision, a revocation and its
   * effect, the attempt of a reservation, an outcome and a resolution. The auditor writes exactly this.
   */
  readonly object: { readonly type: M4aAuditObjectType; readonly id: string };
  readonly runId: string;
  readonly attemptId: string | null;
  readonly approvalId: string | null;
  readonly actor: M4aActorRef | null;
  readonly details: Readonly<Record<string, string | number | boolean | null>>;
}

/** The types of the run events the store writes; `run.approve` and `run.reject` are those of the contract. */
export type M4aEventType =
  | 'run.approve'
  | 'run.reject'
  | 'm4a.approval.revocation'
  | 'm4a.attempt.reserved'
  | 'm4a.attempt.dispatched'
  | 'm4a.attempt.resolved'
  | 'm4a.observation.recorded'
  | 'm4a.resolution.recorded';

/**
 * The store of the M4a records. Every write is one transaction that takes the lock of the run (and of the slot, where the
 * guard is concerned) before it reads, and either writes everything it says (the records, the run event, the strict
 * audit) or nothing. A repeat of a write with the same content returns the record (`replayed`); the same idempotency key
 * with other content is refused. Nothing in it updates or deletes a record.
 */
export interface M4aStore {
  recordRequest(input: NewM4aRequest): Promise<M4aWrite<M4aRequestRecord>>;
  recordDecision(input: NewM4aDecision): Promise<M4aWrite<M4aDecisionRecord>>;
  requestRevocation(input: NewM4aRevocation): Promise<M4aWrite<M4aRevocationRecord>>;
  recordRevocationEffect(input: NewM4aRevocationEffect): Promise<M4aWrite<M4aRevocationRecord>>;
  /** `reserveOnce`: the approval, the intent and the guard. A repeat returns the original attempt. */
  reserve(input: NewM4aReservation): Promise<M4aWrite<M4aAttemptRecord>>;
  /** The one compare-and-set from reserved to dispatched (see `M4aDispatchClaim`). */
  claimDispatch(input: M4aDispatchClaimRequest): Promise<M4aDispatchClaim>;
  /** The one compare-and-set from reserved to abandoned, exclusive with a claim (see `M4aDispatchAbandon`). */
  abandonDispatch(input: M4aDispatchClaimRequest): Promise<M4aDispatchAbandon>;
  recordObservation(input: NewM4aObservation): Promise<M4aWrite<M4aObservationRecord>>;
  recordEvidence(input: NewM4aEvidence): Promise<M4aWrite<M4aEvidenceRecord>>;
  recordOutcome(input: NewM4aOutcome): Promise<M4aWrite<M4aAttemptRecord>>;
  resolveNoEffect(input: NewM4aResolution): Promise<M4aWrite<M4aAttemptRecord>>;

  getRequest(runId: string): Promise<M4aRequestRecord | null>;
  findRequest(idempotencyKey: string): Promise<M4aRequestRecord | null>;
  getDecision(runId: string): Promise<M4aDecisionRecord | null>;
  getRevocation(approvalId: string): Promise<M4aRevocationRecord | null>;
  /** The lookup after an unknown acknowledgement: by the attempt ID the plan was bound to. Null authorizes nothing. */
  getAttempt(attemptId: string): Promise<M4aAttemptRecord | null>;
  listObservations(runId: string): Promise<readonly M4aObservationRecord[]>;
  getEvidence(evidenceId: string): Promise<M4aEvidenceRecord | null>;
  slotHead(targetEpoch: number, slot: string): Promise<M4aSlotHead | null>;
}

// ---------------------------------------------------------------------------------------------------------------
// Errors.

/** A refusal that the API answers with the code of the contract (`M4A_ERROR_CODES`) and its details. */
export class M4aRefusedError extends StoreError {
  constructor(
    readonly code: M4aErrorCode,
    readonly details: M4aErrorDetails = {},
  ) {
    super(
      `The M4a store refused: ${code}${details.reason === undefined ? '' : ` (${details.reason})`}.`,
    );
  }
}

/**
 * The write may or may not have committed (a transport error, an error at COMMIT, a lost reply). Nothing it would have
 * authorized is granted: look the record up by the ID that the caller already holds, never by a new one.
 */
export class M4aCommitUnknownError extends StoreError {
  constructor(
    readonly operation: string,
    readonly runId: string | null,
    readonly attemptId: string | null,
    options?: { readonly cause: unknown },
  ) {
    super(`The outcome of ${operation} is unknown: look up the original record.`);
    if (options !== undefined) {
      this.cause = options.cause;
    }
  }
}

/** A JSON value for a run event. */
export type M4aEventData = Readonly<Record<string, JsonValue>>;
