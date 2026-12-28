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
// Times are milliseconds on the clock of the control plane. A store is given that clock (`M4aClock`, the port the engine
// takes a clock through) and reads it itself, inside each write after its locks are held: every decision on time (a lease,
// an approval's deadline, the freshness of an observation) and every time a record keeps is that reading, never a time
// the caller took before the write waited for its locks. The caller gives only what it observed: when an observation was
// made (`observedAt`), and the two times the receiver stamps on its own clock (`terminal.admission.admittedAt`, given as
// its port gives it, and `effect.effectiveAt`), which are kept and shown and never compared with a time of the control
// plane. The receiver order
// (`receiverSeq`) and the number of the event in the run (`eventSeq`) order across the two sides.

import {
  M4A_SENDER_REFUSAL_CAUSES,
  type AuditAction,
  type CreateM4aRunRequest,
  type M4A_POLICY_CHECKS,
  type M4A_RECEIVER_REFUSAL_CAUSES,
  type M4aDecisionRequest,
  type M4aDirection,
  type M4aErrorCode,
  type M4aKeptErrorCode,
  type M4aErrorDetails,
  type M4aErrorReason,
  type M4aFailureKind,
  type M4aOutcome,
  type M4aPlan,
  type M4aStaleReason,
  type M4aUncertainty,
  type M4aUnverified,
  type RequestM4aRollbackRequest,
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

/** The effect a terminal answer of the receiver names: the create's, or the remove's. */
export const M4A_TERMINAL_EFFECT_FOR_DIRECTION = {
  apply: 'created',
  rollback: 'removed',
} as const satisfies Record<M4aDirection, string>;
export type M4aTerminalEffect =
  (typeof M4A_TERMINAL_EFFECT_FOR_DIRECTION)[keyof typeof M4A_TERMINAL_EFFECT_FOR_DIRECTION];

/**
 * The receiver's answer that it admitted and ran a claimed attempt: exactly the `terminal` answer of the receiver port
 * (the steps' `M4aDispatchResult`), as it came, with nothing added. It names the attempt, the envelope and the effect it
 * is the final record of, and the receiver's record of the admission (its own clock, as an instant in UTC with `Z` to the
 * millisecond, and its place in the receiver order). The store takes it only for this attempt, the envelope of its
 * request and the effect of its direction (ADR 0057, "What a receiver answer proves"); the admission of another
 * operation, even of the create a remove undoes, proves nothing about this one.
 */
export interface M4aTerminalAnswer {
  readonly kind: 'terminal';
  readonly attemptId: string;
  readonly envelopeHash: string;
  readonly effect: M4aTerminalEffect;
  readonly admission: { readonly admittedAt: string; readonly receiverSeq: number };
  readonly replayed: boolean;
}

/** A terminal answer the store accepted and keeps: bound to its attempt, with the admission time read as an instant. */
export interface M4aRecordedTerminal {
  readonly kind: 'terminal';
  readonly attemptId: string;
  readonly envelopeHash: string;
  readonly effect: M4aTerminalEffect;
  readonly admission: M4aAdmissionRecord;
  readonly replayed: boolean;
}

export interface M4aOutcomeRecord {
  readonly outcome: M4aOutcome;
  readonly failure: M4aFailureKind | null;
  readonly uncertainty: M4aUncertainty | null;
  /** In the order of `M4A_UNVERIFIED`. */
  readonly unverified: readonly M4aUnverified[];
  readonly dispatchedAt: number | null;
  /**
   * The receiver's terminal answer for this attempt, its envelope and the effect of its direction, with its record of the
   * admission; set exactly for `succeeded`, `rolled_back` and `rollback_partial`.
   */
  readonly terminal: M4aRecordedTerminal | null;
  readonly verifiedByObservationId: string | null;
  /**
   * The receiver's recorded refusal of a claimed attempt, as its port gave it (its `receiverSeq` is never null here); set
   * exactly for a failure after a claim.
   */
  readonly confirmation: M4aRecordedRefusal | null;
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
  /** When the store made the transition, on its own clock (not the caller's `at`). */
  readonly at: number;
  /** The fence of the executor's claim on the run that made the transition (ADR 0048). */
  readonly fence: number;
  /** The run event of a claim; an abandonment has none (the contract has no event for it, the outcome follows). */
  readonly eventSeq: number | null;
  /**
   * For a claim, `v1:` and the SHA-256 of the send token (`m4aDispatchDigest`): a random value that the store made inside
   * the claim's own transaction and hands out only in its `claimed` answer, after the commit. A caller whose commit is
   * unknown, a caller that lost the claim and a reader of the attempt never see it, so only the winner, told so, can record
   * the send's result. Null for an abandonment.
   */
  readonly claimDigest: string | null;
}

/**
 * What the winner of the send's claim recorded about its send (ADR 0057, slice 4a): the receiver's answer to it, exactly
 * as the receiver port gave it, or null when no readable answer came back. Bound to the attempt and to the fence and the
 * send token of the claim that won: written once, only by that call under its live hold; a later holder may read it and
 * settle on it, and can never write one. Its absence after a claim means nobody can say what the send did.
 */
export interface M4aSendResultRecord {
  readonly fence: number;
  readonly answer: JsonValue;
  /** When the store recorded it, on its own clock. */
  readonly recordedAt: number;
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
  /** The result the winner of the claim recorded about its send (only after a claim); null until it did. */
  readonly sendResult: M4aSendResultRecord | null;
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
  /**
   * The place of the observation among every observation of its physical slot `(targetEpoch, slot of its run)`, in any
   * run and of any attempt or none, from 1 and without gaps: assigned by the store under the lock of the slot, so a
   * later look at the slot always has a higher number, whatever the clocks say. What a newer one refutes is decided by it.
   */
  readonly slotSeq: number;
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
// What a caller gives. No input carries a time of the control plane: the store reads its own clock after its locks.
// Every input is copied when the store is called, so what the caller changes afterwards, while the write waits, is not
// what the store decides on or records.

/** The clock of the control plane, in milliseconds (the same port as the engine's worker clock). */
export type M4aClock = () => number;

export interface NewM4aRequest {
  /** The client's request: a create, or a rollback that names the attempt to undo. */
  readonly request: CreateM4aRunRequest | RequestM4aRollbackRequest;
  /** Built by the server; it names the run, the attempt and the target. */
  readonly plan: M4aPlan;
  readonly approvalId: string;
  readonly requestedBy: M4aActorRef | null;
}

export interface NewM4aDecision {
  readonly runId: string;
  readonly request: Extract<M4aDecisionRequest, { decision: 'approve' | 'reject' }>;
  readonly actor: M4aActorRef;
  /** Whether a fresh step-up was verified on the session; an approval needs one. */
  readonly stepUp: boolean;
}

export interface NewM4aRevocation {
  readonly runId: string;
  readonly request: Extract<M4aDecisionRequest, { decision: 'revoke' }>;
  readonly actor: M4aActorRef;
}

export interface NewM4aRevocationEffect {
  readonly approvalId: string;
  readonly receiverSeq: number;
  /** The receiver's clock. */
  readonly effectiveAt: number;
}

export interface NewM4aReservation {
  readonly runId: string;
  readonly actor: M4aActorRef | null;
}

/**
 * What an executor gives to claim or abandon the send of an attempt. The identifiers are lower-case canonical UUIDs, the
 * envelope hash 64 lower-case hex digits, the fence that of its claim on the run, and `at` an instant in UTC with `Z`
 * (at most milliseconds): when the executor made the call. Anything else is refused (`InvalidDataError`) before anything
 * is read or written. `at` is checked for its form and nothing else: the lease, the approval's deadline and the time the
 * transition records are the store's own clock, read after the locks (the call may have waited for them past either).
 */
export interface M4aDispatchClaimRequest {
  readonly runId: string;
  readonly attemptId: string;
  readonly envelopeHash: string;
  readonly fence: number;
  readonly at: string;
}

/**
 * What the winner of a claim records about its send (`recordSendResult`): its claim on the run, the send token that the
 * committed `claimed` answer gave it, and the receiver's answer as it came (`null` when nothing readable came back).
 */
export interface NewM4aSendResult {
  readonly runId: string;
  readonly attemptId: string;
  readonly fence: number;
  readonly sendToken: string;
  readonly answer: JsonValue;
}

/**
 * The answer of `recordSendResult`: `recorded` (this call wrote it, or it had written exactly this before: `replayed`), or
 * `not_owner` (the attempt was not claimed with this send token under this fence, the run is not held live with it now, or
 * an outcome or another result is recorded already). Nothing is written on `not_owner`.
 */
export type M4aSendResultWrite =
  { readonly kind: 'recorded'; readonly replayed: boolean } | { readonly kind: 'not_owner' };

/**
 * The answer of `claimDispatch`, given only after the claim committed (there is no form of it inside a caller's
 * transaction: a claim that has not committed authorizes nothing):
 *   - `claimed`: this call made the transition from reserved to dispatched; the caller sends exactly once. Of any number
 *     of calls for one attempt, concurrent or later, exactly one ever gets it. It carries the send token, made by the store
 *     in the committed transaction and given to nobody else: the only key to `recordSendResult`. A call that throws never
 *     has it, so a caller that does not know whether it won can never record a result, even when its claim committed.
 *   - `not_owner`: the attempt was reserved for this run, but the transition was made already (claimed or abandoned), or
 *     the run is not held now (on the store's clock) by an executor of the attempt's direction with this fence and a
 *     lease that still runs, or the envelope or the holder of the guard is not this one. Nothing was written; the caller
 *     neither sends nor records an outcome: the attempt may be another executor's.
 *   - `approval_unusable`: everything above is this caller's (the attempt is still reserved, for this run, envelope,
 *     fence and guard), but the approval can no longer be used now, on the store's clock: its deadline passed or a
 *     revocation took effect. Nothing was written and nothing may be sent. The attempt was never sent, so its owner may
 *     close it, and only through `abandonDispatch` (which needs no usable approval); an outcome follows only an
 *     `abandoned` answer, never this one.
 *   - `not_reserved`: the store has, now, no reservation of this attempt for this run. It is not a tombstone and proves
 *     nothing about a send (the IDs may be wrong, or a reservation may still be unknown): treat it as unknown. Only an
 *     `abandoned` answer proves that nothing was or will be sent.
 * A call that throws has an unknown result: nothing is sent, and a later call can claim only if this one did not commit.
 *   - `cancel_pending`: everything is this caller's, but a person asked to cancel the run first: nothing was written and
 *     nothing may be sent. The caller closes the attempt through `abandonDispatch`; only an `abandoned` answer closes it.
 */
export type M4aDispatchClaim =
  | { readonly kind: 'claimed'; readonly sendToken: string }
  | { readonly kind: 'not_owner' }
  | { readonly kind: 'approval_unusable' }
  | { readonly kind: 'cancel_pending' }
  | { readonly kind: 'not_reserved' };

/**
 * The answer of `abandonDispatch`, under the same rules: `abandoned` means this call ended the attempt's chance to be
 * sent, for ever, and is the only proof of the store that nothing was sent; after a claim it is `not_owner`. The guard
 * stays held: ADR 0057 releases it only with an outcome (a `failed` one here, which the caller records next).
 */
export type M4aDispatchAbandon =
  | { readonly kind: 'abandoned' }
  | { readonly kind: 'not_owner' }
  | { readonly kind: 'not_reserved' };

/** An observation as it was made; `observedAt` is when it was asked for, never after the store records it. */
export type NewM4aObservation = Omit<M4aObservationRecord, 'eventSeq' | 'slotSeq'>;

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
}

/**
 * Why the receiver refused, as its port says it: the contract's `M4aReceiverRefusalSchema`, the one schema of the
 * receiver port, the steps and the store (a cause of the receiver, closed lists, each check and stale reason once, a
 * canonical attempt ID).
 */
export interface M4aReceiverRefusal {
  readonly cause: (typeof M4A_RECEIVER_REFUSAL_CAUSES)[number];
  /** One of the codes a kept refusal may carry, as the database checks it. */
  readonly code: M4aKeptErrorCode;
  readonly reason: M4aErrorReason | null;
  readonly staleReasons: readonly M4aStaleReason[];
  readonly checks: readonly (typeof M4A_POLICY_CHECKS)[number][];
  readonly attemptId: string | null;
}

/**
 * The receiver's answer that a claimed attempt was refused: exactly the `refused` answer of the receiver port (the
 * steps' `M4aDispatchResult`), as it came, with nothing added (no time, no order the receiver did not give). It names
 * this attempt and the envelope of its request. The store takes it as the confirmation of no effect only when the
 * receiver recorded the refusal (`receiverSeq` is its place in the receiver order): an unrecorded one (`null`) confirms
 * nothing to the store, so the attempt is `lost` and its guard stays held. The store stamps when it recorded the outcome
 * (`resolvedAt`) on its own clock. What a recorded refusal proves is that the attempt was not admitted (ADR 0057, "What
 * a receiver answer proves"): it confirms a `definite_rejection` after a claim and nothing else, never next to an
 * admission.
 */
export interface M4aFailureConfirmation {
  readonly kind: 'refused';
  readonly attemptId: string;
  readonly envelopeHash: string;
  readonly refusal: M4aReceiverRefusal;
  readonly replayed: boolean;
  readonly receiverSeq: number | null;
}

/** A confirmation the store accepted and keeps: the receiver recorded it, at this place of its order. */
export type M4aRecordedRefusal = M4aFailureConfirmation & { readonly receiverSeq: number };

/**
 * The causes that are the sender's, not the receiver's (the contract's list, the last three of `M4A_REFUSAL_CAUSES`): a
 * sender's refusal is never the receiver's word about a claimed attempt.
 */
export { M4A_SENDER_REFUSAL_CAUSES };

export interface NewM4aOutcome {
  readonly attemptId: string;
  readonly outcome: M4aOutcome;
  readonly failure: M4aFailureKind | null;
  readonly uncertainty: M4aUncertainty | null;
  readonly unverified: readonly M4aUnverified[];
  /**
   * The current observation that shows the outcome: required for `succeeded` and `rolled_back`; `rollback_partial` needs
   * a current proof among the attempt's observations instead. No other outcome names one.
   */
  readonly verifiedByObservationId: string | null;
  /**
   * The receiver's `terminal` answer, exactly as its port gave it: its word that this very operation was admitted, ran
   * and its writer ended. Exactly for `succeeded`, `rolled_back` and `rollback_partial`, and only for this attempt, the
   * envelope of its request and the effect of its direction (the store checks that binding, as the steps do); any other
   * answer leaves the attempt lost.
   */
  readonly terminal: M4aTerminalAnswer | null;
  /**
   * The receiver's recorded refusal, exactly for a `definite_rejection` after a claim (its `receiverSeq` is not null): the
   * proof that the attempt was not admitted. `terminal_accounted` has no answer of the current port that proves it, so
   * the store records none (the caller records `lost`, and the guard stays held).
   */
  readonly confirmation: M4aFailureConfirmation | null;
}

export interface NewM4aResolution {
  readonly runId: string;
  readonly request: Extract<M4aDecisionRequest, { decision: 'resolve_no_effect' }>;
  /** Of this resolution and no other: a second resolution under it is refused. */
  readonly resolutionId: string;
  readonly actor: M4aActorRef;
  readonly stepUp: boolean;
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
  /** A person asked to cancel an M4a run (slice 4): a request, which ends the run only when nothing was or can be sent. */
  'cancel',
] as const;
export type M4aAuditKind = (typeof M4A_AUDIT_KINDS)[number];

/**
 * What a record asks the strict audit to say. The auditor writes it in the transaction of the record and answers with the
 * number of the event, which the record keeps; a failure of the auditor fails the record. Which audit action a fact
 * becomes is the caller's (the API names its actions together with its routes), so the store knows only the facts.
 */
/**
 * The object the audit event of a record names: the database accepts a record only with an audit event of exactly this
 * object type and ID, with the outcome `success`, written by the same transaction (a trigger of the migration). An
 * approval and a rejection are objects of their own type, so a decision cannot be bound to the audit of the other kind;
 * which audit action each becomes is the API's to name (ADR 0057, Delivery), and must say the same kind.
 */
export const M4A_AUDIT_OBJECT_TYPES = {
  request: 'm4a_request',
  approve: 'm4a_approval',
  reject: 'm4a_rejection',
  revoke: 'm4a_revocation',
  revocation_effective: 'm4a_revocation_effect',
  reserve: 'm4a_attempt',
  outcome: 'm4a_outcome',
  resolve: 'm4a_resolution',
  // No record of the migration binds it: the cancel request is kept on the run row and in its events.
  cancel: 'm4a_run',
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
  /**
   * Where the request of the transaction came from (slice 4): set by the M4a orchestration on every fact of a transaction
   * a person started, absent on the record-only writes of PR 3 and on what the system does on its own.
   */
  readonly context?: M4aRequestContext | null;
}

/**
 * Where a person's request came from, for the strict audit of the transaction it starts (the API's request ID and the
 * client address it saw). Null for what the system does on its own (a reservation, an outcome).
 */
export interface M4aRequestContext {
  readonly ip: string | null;
  readonly requestId: string | null;
}

/**
 * The audit action of each kind of fact (ADR 0057, Delivery slice 4): one action per record, so a rejection is never a
 * failed approval and an outcome is never a reservation. An auditor writes exactly this action for the fact. Each is an
 * action of the public catalogue (`AuditActionSchema`, slice 4b.2, with the first product write: the executor's
 * reservation and outcome); the API document names them there and nowhere else until the routes of M4a exist.
 */
export const M4A_AUDIT_ACTIONS = {
  request: 'm4a.run.requested',
  approve: 'm4a.approval.granted',
  reject: 'm4a.approval.rejected',
  revoke: 'm4a.revocation.requested',
  revocation_effective: 'm4a.revocation.effective',
  reserve: 'm4a.attempt.reserved',
  outcome: 'm4a.attempt.resolved',
  resolve: 'm4a.resolution.recorded',
  cancel: 'm4a.run.cancel_requested',
} as const satisfies Record<M4aAuditKind, AuditAction & `m4a.${string}`>;
export type M4aAuditAction = (typeof M4A_AUDIT_ACTIONS)[M4aAuditKind];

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
 * with other content is refused. Nothing in it updates or deletes a record. A read takes an identifier in its lower-case
 * canonical form only, as a write does; another spelling is refused (`InvalidDataError`), never folded.
 */
export interface M4aStore extends M4aExecutionRecords {
  recordRequest(input: NewM4aRequest): Promise<M4aWrite<M4aRequestRecord>>;
  recordDecision(input: NewM4aDecision): Promise<M4aWrite<M4aDecisionRecord>>;
  requestRevocation(input: NewM4aRevocation): Promise<M4aWrite<M4aRevocationRecord>>;
  recordRevocationEffect(input: NewM4aRevocationEffect): Promise<M4aWrite<M4aRevocationRecord>>;
  /** `reserveOnce`: the approval, the intent and the guard. A repeat returns the original attempt. */
  reserve(input: NewM4aReservation): Promise<M4aWrite<M4aAttemptRecord>>;
  recordEvidence(input: NewM4aEvidence): Promise<M4aWrite<M4aEvidenceRecord>>;
  recordOutcome(input: NewM4aOutcome): Promise<M4aWrite<M4aAttemptRecord>>;
  resolveNoEffect(input: NewM4aResolution): Promise<M4aWrite<M4aAttemptRecord>>;
  /**
   * An observation with the findings the caller gives. Record-only (slice 4b): what an observation says about a late
   * writer and the ledger may come only from the trusted receiver adapter, so the product writes observations only
   * through the orchestration's `recordHeldObservation`, sealed by that adapter and under a live hold.
   */
  recordObservation(input: NewM4aObservation): Promise<M4aWrite<M4aObservationRecord>>;
}

/**
 * What a store that the product reaches gives besides the M4a transactions (slice 4a): the reads and the send's own
 * commits. None of them moves a run or its guard, so none of them is a way around the orchestration. The record writers
 * that would leave the run behind (`M4aStore`: a request, a decision, a reservation, an outcome, a resolution, the
 * revocation records, evidence) are the record-only stores' of the tests alone, and so is the writer of an observation
 * with findings the caller gives (slice 4b).
 */
export interface M4aExecutionRecords extends M4aRecordReads {
  /** The one compare-and-set from reserved to dispatched (see `M4aDispatchClaim`). */
  claimDispatch(input: M4aDispatchClaimRequest): Promise<M4aDispatchClaim>;
  /** The one compare-and-set from reserved to abandoned, exclusive with a claim (see `M4aDispatchAbandon`). */
  abandonDispatch(input: M4aDispatchClaimRequest): Promise<M4aDispatchAbandon>;
  /** The winner's record of its send, once (see `M4aSendResultRecord`, `M4aSendResultWrite`). */
  recordSendResult(input: NewM4aSendResult): Promise<M4aSendResultWrite>;
}

export interface M4aRecordReads {
  getRequest(runId: string): Promise<M4aRequestRecord | null>;
  findRequest(idempotencyKey: string): Promise<M4aRequestRecord | null>;
  getDecision(runId: string): Promise<M4aDecisionRecord | null>;
  getRevocation(approvalId: string): Promise<M4aRevocationRecord | null>;
  /** The lookup after an unknown acknowledgement: by the attempt ID the plan was bound to. Null authorizes nothing. */
  getAttempt(attemptId: string): Promise<M4aAttemptRecord | null>;
  listObservations(runId: string): Promise<readonly M4aObservationRecord[]>;
  /** The observation with this ID, of any run; null when there is none. */
  getObservation(observationId: string): Promise<M4aObservationRecord | null>;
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
