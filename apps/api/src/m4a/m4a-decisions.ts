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
// Every call of the store and of the installation source is made only while the composition is not stopped (closed), and
// the receiver is asked only then: after a stop nothing more is asked or written, a late answer included. The calls
// are counted with the composition's other calls, so a closing composition is not replaced while one is on its way.
//
// Only the allowlist of `m4a-trusted-sources.test.ts` may name this module, the issuer of the seal and the revoker.

import {
  M4aCommitUnknownError,
  NotFoundError,
  StoreError,
  m4aAssertId,
  type M4aOrchestrationStore,
  type M4aRecordReads,
  type M4aRevocationRecord,
} from '@swellwright/engine';
import { m4aIssueRevocationAck } from '@swellwright/engine/m4a-revocation-issuer';
import type { M4aReceiverPort } from '@swellwright/steps';
import { m4aRevokerOf, type M4aRevocationAck } from '@swellwright/steps/emulator';

import { m4aIsBindingInstallation, type M4aInstallationSource } from './m4a-execution-facts.js';

/** What the decisions reach of the store: the writer of an acknowledgement and two reads, nothing else. */
export type M4aDecisionsStore = Pick<M4aOrchestrationStore, 'recordRevocationAck'> &
  Pick<M4aRecordReads, 'getRequest' | 'getRevocation'>;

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

export interface M4aDecisions {
  advanceRevoke(runId: string): Promise<M4aRevokeAdvance>;
}

export interface M4aDecisionsDeps {
  /** The closed receiver port the composition was built with: its revoker, if any, is the one asked. */
  readonly receiver: M4aReceiverPort;
  readonly store: M4aDecisionsStore;
  readonly installation: M4aInstallationSource;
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
  const { store, installation, stopped } = deps;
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

  return Object.freeze({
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
