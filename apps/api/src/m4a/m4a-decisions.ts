// What the composition of the M4a executor does about a person's decision beside the worker (ADR 0057, Delivery slice
// 4c.1): `advanceRevoke` carries a revocation that a person asked for (`M4aOrchestrationStore.requestRevoke`, committed
// `pending`) to the receiver of the composition, once, and records the receiver's acknowledgement that it took effect.
// It is an internal method of the composition (`createM4aExecution`), not a command of a person: it takes only the ID of
// a run, and everything it decides on comes from the store, the installation source and the receiver's live answer.
//
// One pass, never a loop:
//   - it reads the committed revocation of the run's approval; one that is effective already is returned and the
//     receiver is not asked; with no committed request (an unknown commit not read back yet) there is nothing to carry;
//   - the receiver is the one the composition was built with, and only the receiver authority behind that very port
//     (`m4aRevokerOf`): a revocation is ordered by the receiver that admits what the steps send, or by none. A port that
//     is not an emulator's own (a wrapper, the disabled one) has no revoker, and the revocation stays pending. It is
//     asked for the installation the request was bound to (epoch and host key), which the receiver checks when it
//     writes: one of another installation refuses, writing nothing;
//   - the installation is read last before the receiver is asked, after every other await, and again after it
//     answered: an identity that is not the one the run's plan was bound to asks nothing, and records nothing;
//   - the acknowledgement is sealed from the receiver's answer of THIS call, with the approval that answer names, for
//     this request (its run, its key and the installation of the request), and only the store's one writer of it
//     (`recordRevocationAck`) takes it, under the lock of the run, ordered after any admission the store holds. No
//     caller gives a place in the order or a time;
//   - an acknowledgement whose commit is unknown is read back by the approval ID before anything else, and never written
//     again in that pass; a receiver that is down, busy, lost the request or the answer leaves the revocation `pending`,
//     which is not "the revocation did not happen": the next pass asks the same receiver the same request again (its
//     revocation is idempotent in its order).
//
// `prepareNoEffect` (slice 4c.2) gathers the evidence that a person may resolve a lost attempt on. It too is an internal
// method of the composition, taking the ID of a run and the authority of the person who asked (an owner; PR 5 binds it
// to the HTTP request), and one pass:
//   - the person and the attempt first: the store's `readLost` checks, under its locks, that the authority is a live
//     owner's and that the run's attempt is `lost`, unresolved and the holder of its guard (the evidence's transaction
//     checks it all again), so nobody else has the receiver asked; the receiver is asked only through the authority
//     behind the composition's own port, and only to inspect:
//     `inspectRefusal` writes nothing and sends nothing; whenever it can answer at all it answers what its look finds of
//     the slot, at its installation (epoch and host key), which its answer names, and its final refusal of exactly this
//     attempt, envelope, operation, approval and source only when it recorded one. An attempt it never saw, one it
//     admitted (whatever the slot shows), one it refused without a record, or a revocation of the approval have no
//     refusal: the look is recorded all the same (so it makes earlier evidence stale), `not_proven`, and the guard
//     stays held. A receiver that cannot answer records nothing;
//   - the installation is read last before the receiver is asked and again after it answered; a change or a failed
//     read after the answer withholds the evidence but not the look, which is recorded whenever the receiver answered and
//     the composition is not stopped; the time of the look is the composition's clock read before the receiver was asked;
//     the look's and the evidence's IDs are made here;
//   - the look and the receiver's names are sealed from the answer of THIS call (`m4aIssueNoEffect`), and only the
//     store's one writer of the evidence (`recordNoEffectEvidence`) takes them, under the locks of the run and its slot,
//     with the installation held through its commit: it records the look whatever it shows, and evidence on it only
//     when it shows no effect of exactly that refusal. It releases nothing: the resolution is the person's own
//     transaction (`M4aOrchestrationStore.resolve`), which checks the evidence again when it uses it;
//   - a write whose commit is unknown is read back by its own IDs (the evidence, then the look) before anything else, and
//     never written again in that pass; no proof is kept for a later pass.
//
// Every call of the store and of the installation source is made only while the composition is not stopped (closed), and
// the receiver is asked only then: after a stop nothing more is asked or written, a late answer included. The calls
// are counted with the composition's other calls, so a closing composition is not replaced while one is on its way.
//
// Only the allowlist of `m4a-trusted-sources.test.ts` may name this module, the issuers of the seals and the revoker.

import {
  M4aCommitUnknownError,
  M4aRefusedError,
  NotFoundError,
  StoreError,
  m4aAssertId,
  uuidv7,
  type M4aAuthority,
  type M4aOrchestrationStore,
  type M4aRecordReads,
  type M4aRequestRecord,
  type M4aRevocationRecord,
} from '@swellwright/engine';
import { m4aIssueNoEffect } from '@swellwright/engine/m4a-no-effect-issuer';
import { m4aIssueRevocationAck } from '@swellwright/engine/m4a-revocation-issuer';
import type { M4aReceiverPort } from '@swellwright/steps';
import {
  m4aRevokerOf,
  type M4aRefusalProof,
  type M4aRevocationAck,
} from '@swellwright/steps/emulator';

import {
  m4aIsBindingInstallation,
  m4aSameLookInstallation,
  type M4aInstallation,
  type M4aInstallationSource,
} from './m4a-execution-facts.js';

/**
 * What the decisions reach of the store: the writers of an acknowledgement and of evidence, an owner's read of a lost
 * attempt, and reads, nothing else.
 */
export type M4aDecisionsStore = Pick<
  M4aOrchestrationStore,
  'recordRevocationAck' | 'readLost' | 'recordNoEffectEvidence'
> &
  Pick<M4aRecordReads, 'getRequest' | 'getRevocation' | 'getEvidence' | 'getObservation'>;

/** Why a pass left a revocation pending: the next pass asks again. */
export const M4A_REVOKE_PENDING = [
  /** The composition's receiver has no revoker: nobody is asked. */
  'receiver_unavailable',
  /** The receiver refused it without writing it: the installation of the request is not the receiver's. */
  'receiver_refused',
  /** The installation is not the one the run's plan was bound to: nobody is asked, nothing is recorded. */
  'installation_changed',
  /** The installation could not be read: nobody is asked, nothing is recorded. */
  'installation_unavailable',
  /** The receiver answered `pending` (down, busy, the request or the answer lost, its ledger refused the write). */
  'receiver_pending',
  /** The receiver failed, or answered something that is not an acknowledgement. */
  'receiver_failed',
  /** The record of the acknowledgement may have committed and was not found on the read back. */
  'ack_unknown',
] as const;
export type M4aRevokePending = (typeof M4A_REVOKE_PENDING)[number];

/** What one pass of `advanceRevoke` came to. */
export type M4aRevokeAdvance =
  | {
      readonly kind: 'effective';
      readonly revocation: M4aRevocationRecord;
      /** Whether this pass recorded it (false: it was recorded already, or read back after an unknown commit). */
      readonly recorded: boolean;
    }
  | {
      readonly kind: 'pending';
      readonly revocation: M4aRevocationRecord;
      readonly reason: M4aRevokePending;
    }
  /** The composition was stopped during the pass: nothing more was asked or written. */
  | { readonly kind: 'stopped' };

/**
 * Why a pass gathered no evidence of no effect: the guard stays held. Nothing was written, but for `not_refused` and
 * `evidence_refused`, whose look of the slot the store recorded (without evidence).
 */
export const M4A_NO_EFFECT_UNPROVEN = [
  /** The store holds no lost, unresolved attempt for the run: nobody is asked. */
  'attempt_not_lost',
  /** The composition's receiver has no authority beside its port: nobody is asked. */
  'receiver_unavailable',
  /**
   * The installation is not the one the run's plan was bound to (nobody is asked), or it changed while the receiver was
   * asked (its answer is recorded, with no evidence).
   */
  'installation_changed',
  /** The installation could not be read: before the receiver, nobody is asked; after its answer, as for a change. */
  'installation_unavailable',
  /** The receiver cannot answer (down, the look not answered), or answered with no final, recorded refusal of exactly this attempt. */
  'not_refused',
  /**
   * The receiver named a refusal, but the store recorded the look alone: it does not show no effect of it now, or what it
   * was made with is not the installation the store holds.
   */
  'evidence_refused',
  /** The receiver failed, or answered for something else than this attempt at this installation. */
  'receiver_failed',
  /** The record of the evidence may have committed and was not found on the read back. */
  'evidence_unknown',
] as const;
export type M4aNoEffectUnproven = (typeof M4A_NO_EFFECT_UNPROVEN)[number];

/** What one pass of `prepareNoEffect` came to. */
export type M4aNoEffectPrepare =
  | {
      readonly kind: 'prepared';
      /** The evidence the store holds now for the attempt: what a resolution names (`resolve_no_effect`). */
      readonly evidenceId: string;
      readonly attemptId: string;
      /** Whether this pass wrote it (false: read back after an unknown commit). */
      readonly recorded: boolean;
    }
  | { readonly kind: 'not_proven'; readonly reason: M4aNoEffectUnproven }
  /** The composition was stopped during the pass: nothing more was asked or written. */
  | { readonly kind: 'stopped' };

export interface M4aDecisions {
  advanceRevoke(runId: string): Promise<M4aRevokeAdvance>;
  /**
   * Gathers the evidence of no effect of the run's lost attempt (slice 4c.2, see the head of this file), on the authority
   * of an owner (`resolve`, for the run). Releases nothing. A refusal of the store is thrown.
   */
  prepareNoEffect(runId: string, authority: M4aAuthority): Promise<M4aNoEffectPrepare>;
}

export interface M4aDecisionsDeps {
  /** The closed receiver port the composition was built with: its revoker, if any, is the one asked. */
  readonly receiver: M4aReceiverPort;
  readonly store: M4aDecisionsStore;
  readonly installation: M4aInstallationSource;
  /** The control plane's trusted clock (the clock of the stores): the time of a look, read before the receiver. */
  readonly clock: () => number;
  /** Whether the composition was stopped: asked before every call that follows an await. */
  readonly stopped: () => boolean;
}

/** The pass was stopped: nothing more is asked or written. */
class Stopped extends Error {
  constructor() {
    super('The M4a composition was stopped.');
    this.name = 'Stopped';
  }
}

/** A store call whose outcome is unknown: it may have committed. A refusal of the store is definite. */
const commitUnknown = (error: unknown): boolean =>
  error instanceof M4aCommitUnknownError || !(error instanceof StoreError);

/**
 * The decisions of one composition (see the head of this file). Built once by `createM4aExecution` with the same
 * receiver, store and installation source as its executor; its dependencies are read here, once.
 */
export function createM4aDecisions(deps: M4aDecisionsDeps): M4aDecisions {
  const { store, installation, stopped, clock } = deps;
  // The receiver authority behind the composition's own port, fixed when the composition is built.
  const revoker = m4aRevokerOf(deps.receiver);
  const call = <T>(work: () => Promise<T>): Promise<T> => {
    if (stopped()) {
      return Promise.reject(new Stopped());
    }
    return work();
  };
  const pending = (
    revocation: M4aRevocationRecord,
    reason: M4aRevokePending,
  ): M4aRevokeAdvance => ({ kind: 'pending', revocation, reason });

  /** The installation is the one the plan was bound to now; a read that fails is no proof, a stop is a stop. */
  const bound = async (
    plan: Parameters<typeof m4aIsBindingInstallation>[0],
  ): Promise<'bound' | 'changed' | 'unavailable'> => {
    try {
      return m4aIsBindingInstallation(plan, await call(() => installation.current()))
        ? 'bound'
        : 'changed';
    } catch (error) {
      if (error instanceof Stopped || stopped()) {
        throw new Stopped();
      }
      return 'unavailable';
    }
  };

  const advance = async (runId: string): Promise<M4aRevokeAdvance> => {
    const request = await call(() => store.getRequest(runId));
    if (request === null) {
      throw new NotFoundError('There is no M4a request for the run.');
    }
    const approvalId = request.approvalId;
    const revocation = await call(() => store.getRevocation(approvalId));
    if (revocation?.runId !== runId) {
      // Nothing committed to carry: a request whose commit is unknown is read back by its caller first.
      throw new NotFoundError('No revocation of the approval of the run was asked for.');
    }
    if (revocation.effect !== null) {
      return { kind: 'effective', revocation, recorded: false };
    }
    if (revoker === null) {
      return pending(revocation, 'receiver_unavailable');
    }
    // Last before the receiver is asked, after every other await.
    const before = await bound(request.plan);
    if (before !== 'bound') {
      return pending(
        revocation,
        before === 'changed' ? 'installation_changed' : 'installation_unavailable',
      );
    }
    if (stopped()) {
      throw new Stopped();
    }
    let answer: M4aRevocationAck;
    try {
      // For the installation the request was bound to: the receiver writes it only if that is its own.
      answer = revoker.revoke({
        approvalId,
        targetEpoch: request.plan.binding.targetEpoch,
        hostPin: request.plan.binding.hostPin,
      });
    } catch {
      return pending(revocation, 'receiver_failed');
    }
    if (answer.state !== 'effective') {
      return pending(
        revocation,
        answer.state === 'refused' ? 'receiver_refused' : 'receiver_pending',
      );
    }
    if (stopped()) {
      // A late answer of a stopped composition is never recorded.
      throw new Stopped();
    }
    let ack: ReturnType<typeof m4aIssueRevocationAck>;
    try {
      // Read once, from the answer of this call: the approval is the one the receiver names, which the store's writer
      // checks against this request (never filled in from it).
      ack = m4aIssueRevocationAck({
        runId,
        approvalId: answer.approvalId,
        idempotencyKey: revocation.idempotencyKey,
        targetEpoch: request.targetEpoch,
        receiverSeq: answer.receiverSeq,
        effectiveAt: answer.effectiveAt,
      });
    } catch {
      return pending(revocation, 'receiver_failed');
    }
    // Again after the answer: an installation that changed meanwhile records nothing.
    const after = await bound(request.plan);
    if (after !== 'bound') {
      return pending(
        revocation,
        after === 'changed' ? 'installation_changed' : 'installation_unavailable',
      );
    }
    try {
      const write = await call(() => store.recordRevocationAck({ ack }));
      return { kind: 'effective', revocation: write.record, recorded: !write.replayed };
    } catch (error) {
      if (error instanceof Stopped || !commitUnknown(error)) {
        throw error;
      }
    }
    // An unknown commit: read back by the approval ID before anything else, and never written again in this pass.
    let back: M4aRevocationRecord | null;
    try {
      back = await call(() => store.getRevocation(approvalId));
    } catch (error) {
      if (error instanceof Stopped) {
        throw error;
      }
      return pending(revocation, 'ack_unknown');
    }
    return back?.effect != null
      ? { kind: 'effective', revocation: back, recorded: false }
      : pending(back ?? revocation, 'ack_unknown');
  };

  /** The installation now, when it is the plan's; a read that fails is no proof, a stop is a stop. */
  const installed = async (
    plan: Parameters<typeof m4aIsBindingInstallation>[0],
  ): Promise<M4aInstallation | 'changed' | 'unavailable'> => {
    try {
      const now = await call(() => installation.current());
      return m4aIsBindingInstallation(plan, now) ? structuredClone(now) : 'changed';
    } catch (error) {
      if (error instanceof Stopped || stopped()) {
        throw new Stopped();
      }
      return 'unavailable';
    }
  };
  const notProven = (reason: M4aNoEffectUnproven): M4aNoEffectPrepare => ({
    kind: 'not_proven',
    reason,
  });

  const prepare = async (runId: string, authority: M4aAuthority): Promise<M4aNoEffectPrepare> => {
    let request: M4aRequestRecord;
    try {
      // The person first, and under the store's locks: an owner whose session is live, and the run's lost attempt still
      // the holder of its guard. Nobody else has the receiver asked; the evidence's own transaction checks it all again.
      ({ request } = await call(() => store.readLost({ runId, authority })));
    } catch (error) {
      if (error instanceof M4aRefusedError && error.code === 'm4a_resolution_refused') {
        return notProven('attempt_not_lost');
      }
      throw error;
    }
    if (revoker === null) {
      return notProven('receiver_unavailable');
    }
    const binding = request.plan.binding;
    // Last before the receiver is asked, after every other await.
    const before = await installed(request.plan);
    if (typeof before === 'string') {
      return notProven(before === 'changed' ? 'installation_changed' : 'installation_unavailable');
    }
    if (stopped()) {
      throw new Stopped();
    }
    // The time of the look: the trusted clock read before the receiver is, which looks at some time after it.
    const askedAt = clock();
    let proof: M4aRefusalProof | null;
    try {
      // Read only, in one turn of the receiver: the look made with the access current now and the helper trusted now,
      // and its record of the attempt as it was sent (its operation, its approval).
      proof = revoker.inspectRefusal({
        look: {
          targetEpoch: binding.targetEpoch,
          attempt: { binding },
          accessRevision: before.accessRevision,
          destinationRevision: before.destinationRevision,
          helperDigest: before.helperDigest,
        },
        operation: binding.direction === 'apply' ? 'create' : 'remove',
        approvalId: request.approvalId,
      });
    } catch {
      return notProven('receiver_failed');
    }
    if (proof === null) {
      // The receiver could not answer at all: nothing is recorded.
      return notProven('not_refused');
    }
    if (stopped()) {
      // A late answer of a stopped composition is never recorded.
      throw new Stopped();
    }
    const { finding, receiver, refused } = proof;
    // The answer names the receiver's installation, and its own record when it holds one: of this attempt, at the
    // installation the plan was bound to.
    if (
      receiver.targetEpoch !== binding.targetEpoch ||
      receiver.hostPin !== binding.hostPin ||
      finding.targetEpoch !== receiver.targetEpoch ||
      (refused !== null &&
        (refused.attemptId !== request.attemptId ||
          refused.targetEpoch !== receiver.targetEpoch ||
          refused.hostPin !== receiver.hostPin ||
          refused.envelopeHash !== binding.envelopeHash))
    ) {
      return notProven('receiver_failed');
    }
    // Again after the answer: an installation that changed meanwhile, its revisions included, or that cannot be read,
    // withholds the evidence. The answer itself is recorded all the same (only a stop records nothing): a look that no
    // longer supports earlier evidence must not be lost.
    const after = await installed(request.plan);
    const withheld: M4aNoEffectUnproven | null =
      after === 'unavailable'
        ? 'installation_unavailable'
        : after === 'changed' || !m4aSameLookInstallation(before, after)
          ? 'installation_changed'
          : null;
    const kept = withheld === null ? refused : null;
    // Made here, for this pass: no caller names them, and no two looks or pieces of evidence share one.
    const observationId = uuidv7(askedAt);
    const evidenceId = uuidv7(askedAt);
    let sealed: ReturnType<typeof m4aIssueNoEffect>;
    try {
      sealed = m4aIssueNoEffect({
        evidenceId,
        observationId,
        runId,
        attemptId: request.attemptId,
        purpose: 'reconcile',
        observedAt: askedAt,
        targetAlias: request.plan.targetAlias,
        targetEpoch: receiver.targetEpoch,
        accessRevision: before.accessRevision,
        destinationRevision: before.destinationRevision,
        slot: finding.slot,
        ownerAttemptId: finding.ownerAttemptId,
        unrelatedEntries: finding.unrelatedEntries,
        // From the live answer of the receiver to this call, and from nowhere else.
        noLateWriter: finding.noLateWriter,
        ledger: finding.ledger,
        hostPin: receiver.hostPin,
        // The envelope the look was made for; the receiver's record of a refusal named the same one (checked above).
        envelopeHash: binding.envelopeHash,
        // A withheld refusal is sealed as none: the store records the look alone.
        operation: kept?.operation ?? null,
        approvalId: kept?.approvalId ?? null,
        sourceAttemptId: kept?.sourceAttemptId ?? null,
        refusalSeq: kept?.refusalSeq ?? null,
      });
    } catch {
      return notProven('receiver_failed');
    }
    /** The look alone: the evidence was withheld, or what the receiver answered shows no effect of no refusal of it. */
    const lookOnly = (): M4aNoEffectPrepare =>
      notProven(withheld ?? (refused === null ? 'not_refused' : 'evidence_refused'));
    try {
      const write = await call(() => store.recordNoEffectEvidence({ evidence: sealed, authority }));
      if (write.evidence === null) {
        return lookOnly();
      }
      return {
        kind: 'prepared',
        evidenceId: write.evidence.evidenceId,
        attemptId: write.evidence.attemptId,
        recorded: !write.replayed,
      };
    } catch (error) {
      if (error instanceof Stopped || !commitUnknown(error)) {
        throw error;
      }
    }
    // An unknown commit: read back by this pass's own IDs before anything else, and never written again in it. The look
    // and its evidence commit together, so the look is read first: once it is there, the evidence is too if it was
    // written (a commit between two reads cannot make a look look alone); no look yet is unknown.
    try {
      const seen = await call(() => store.getObservation(observationId));
      if (seen?.attemptId !== request.attemptId || seen.runId !== runId) {
        return notProven('evidence_unknown');
      }
      const back = await call(() => store.getEvidence(evidenceId));
      if (back === null) {
        return lookOnly();
      }
      return back.attemptId === request.attemptId && back.observationId === observationId
        ? { kind: 'prepared', evidenceId, attemptId: back.attemptId, recorded: false }
        : notProven('evidence_unknown');
    } catch (error) {
      if (error instanceof Stopped) {
        throw error;
      }
      return notProven('evidence_unknown');
    }
  };

  return Object.freeze({
    async prepareNoEffect(given: string, authority: M4aAuthority): Promise<M4aNoEffectPrepare> {
      // Copied before anything is awaited, and checked as a value: a caller outside the type system may pass anything.
      // The authority is the store's to check, inside its transaction.
      const runId: unknown = given;
      m4aAssertId(runId, 'The run ID');
      try {
        return await prepare(runId, authority);
      } catch (error) {
        if (error instanceof Stopped) {
          return { kind: 'stopped' };
        }
        throw error;
      }
    },
    async advanceRevoke(given: string): Promise<M4aRevokeAdvance> {
      // Copied before anything is awaited, and checked as a value: a caller outside the type system may pass anything.
      const runId: unknown = given;
      m4aAssertId(runId, 'The run ID');
      try {
        return await advance(runId);
      } catch (error) {
        if (error instanceof Stopped) {
          return { kind: 'stopped' };
        }
        throw error;
      }
    },
  });
}
