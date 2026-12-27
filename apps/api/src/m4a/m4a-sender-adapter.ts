// The sender port of the M4a steps for ONE call of an executor (ADR 0057, Delivery slice 4b): `openM4aSendScope` binds a
// scope to the claim of that call and to the attempt and envelope it may send, and gives the step its sender port.
//
// What a scope keeps apart:
//   - the send token: the store makes it in the committed transaction of a won claim (`claimDispatch`) and gives it only
//     in that answer. The scope keeps it in its closure and gives the step a handle of its own instead, which is worth
//     nothing outside the scope; the token is in no step output, event, audit entry, error or shared map, and it is never
//     read back from an attempt (a reader of the store never sees it). A scope that did not win the claim, or does not
//     know whether it won it, has no token, so it can neither record what a send did nor settle the attempt on its fence;
//   - one transition: a scope makes at most one claim, and an abandonment only before any claim or after a claim that
//     the store refused for the approval or a pending cancel. A store call that throws is passed on as it came (its
//     outcome is unknown, it is never a refusal), and the scope makes no further transition;
//   - its own call: a request for another run, attempt, envelope or fence is refused without reaching the store.
// Two scopes on the same claim are two owners: only the one whose claim the store answered `claimed` holds a token.
// `settle` takes no claim and no token from its caller: they are the scope's. `close` ends the scope and drops the token.
// The scope's facts are the consistent read of `m4a-execution-facts.ts`. Nothing in the product opens a scope yet (no
// executor, slice 4b.2).

import { randomUUID } from 'node:crypto';

import type {
  Claim,
  M4aExecutionRecords,
  M4aOrchestrationStore,
  M4aSettleInput,
  M4aSettleWrite,
} from '@swellwright/engine';
import type {
  M4aDispatchAbandon,
  M4aDispatchClaim,
  M4aDispatchClaimRequest,
  M4aSendResultRequest,
  M4aSendResultWrite,
  M4aSenderPort,
} from '@swellwright/steps';

import type { M4aExecutionFacts } from './m4a-execution-facts.js';

/** The attempt a scope may send or close: the one reserved for the run of its claim, with the envelope it was sealed in. */
export interface M4aScopeAttempt {
  readonly attemptId: string;
  readonly envelopeHash: string;
}

export interface M4aSendScopeDeps {
  /** The send's own commits of the store. */
  readonly records: Pick<
    M4aExecutionRecords,
    'claimDispatch' | 'abandonDispatch' | 'recordSendResult'
  >;
  readonly orchestration: Pick<M4aOrchestrationStore, 'settle'>;
  readonly facts: M4aExecutionFacts;
}

/** What a scope settles: the outcome and the failed step, never a claim or a send token. */
export type M4aScopeSettleInput = Omit<M4aSettleInput, 'claim' | 'sendToken'>;

export interface M4aSendScope {
  /** The sender port of the step, for this one call. */
  readonly sender: M4aSenderPort;
  /** Settles the attempt on the claim of the scope, with the token of its won claim when it has one. */
  settle(input: M4aScopeSettleInput): Promise<M4aSettleWrite>;
  /** Ends the scope: its port refuses every transition, and its token is dropped. */
  close(): void;
}

/**
 * `fresh`: nothing was asked yet; `abandonable`: the claim was refused for the approval or a cancel, so only an
 * abandonment may follow; `claimed`: this scope won the claim; `done`: no further transition (refused, abandoned, or a
 * store call whose outcome is unknown).
 */
type Phase = 'fresh' | 'abandonable' | 'claimed' | 'done';

class ScopeClosedError extends Error {
  constructor() {
    super('The M4a send scope is closed.');
    this.name = 'ScopeClosedError';
  }
}

export function openM4aSendScope(
  claim: Claim,
  attempt: M4aScopeAttempt,
  deps: M4aSendScopeDeps,
): M4aSendScope {
  const bound = Object.freeze({
    runId: claim.runId,
    workerId: claim.workerId,
    fence: claim.fence,
    attemptId: attempt.attemptId,
    envelopeHash: attempt.envelopeHash,
  });
  const held: Claim = { runId: bound.runId, workerId: bound.workerId, fence: bound.fence };
  let phase: Phase = 'fresh';
  let open = true;
  /** Read again after a store call: `close` may have run while it was under way. */
  const isOpen = (): boolean => open;
  // The store's token of the won claim, and the handle the step is given for it: both only here.
  let token: string | null = null;
  let handle: string | null = null;

  const isOwn = (request: M4aDispatchClaimRequest): boolean =>
    request.runId === bound.runId &&
    request.attemptId === bound.attemptId &&
    request.envelopeHash === bound.envelopeHash &&
    request.fence === bound.fence;

  const own = (request: M4aDispatchClaimRequest): M4aDispatchClaimRequest => ({
    runId: bound.runId,
    attemptId: bound.attemptId,
    envelopeHash: bound.envelopeHash,
    fence: bound.fence,
    at: request.at,
  });

  const sender: M4aSenderPort = Object.freeze({
    reserved(runId: string) {
      if (!open) {
        return Promise.reject(new ScopeClosedError());
      }
      return deps.facts.readReserved(held, runId);
    },

    async claimDispatch(request: M4aDispatchClaimRequest): Promise<M4aDispatchClaim> {
      if (!open || phase !== 'fresh' || !isOwn(request)) {
        return { kind: 'not_owner' };
      }
      phase = 'done';
      // Passed on as it came: a claim that throws may have committed, and nothing here makes it a refusal.
      const answer = await deps.records.claimDispatch(own(request));
      if (answer.kind === 'claimed') {
        if (!isOpen()) {
          // Closed while the claim was under way: the token is not kept and no send follows. The claim committed, so
          // this is not a refusal: the step takes it as an unknown claim, and the attempt is read back by its ID.
          throw new ScopeClosedError();
        }
        token = answer.sendToken;
        handle = randomUUID();
        phase = 'claimed';
        return { kind: 'claimed', sendToken: handle };
      }
      if (answer.kind === 'approval_unusable' || answer.kind === 'cancel_pending') {
        phase = 'abandonable';
      }
      return answer;
    },

    async abandonDispatch(request: M4aDispatchClaimRequest): Promise<M4aDispatchAbandon> {
      if (!open || (phase !== 'fresh' && phase !== 'abandonable') || !isOwn(request)) {
        return { kind: 'not_owner' };
      }
      phase = 'done';
      return deps.records.abandonDispatch(own(request));
    },

    async recordSendResult(request: M4aSendResultRequest): Promise<M4aSendResultWrite> {
      if (
        !open ||
        phase !== 'claimed' ||
        token === null ||
        handle === null ||
        request.sendToken !== handle ||
        request.runId !== bound.runId ||
        request.attemptId !== bound.attemptId ||
        request.fence !== bound.fence
      ) {
        return { kind: 'not_owner' };
      }
      // The answer as the step read it, or null: the step writes it, the executor never does.
      return deps.records.recordSendResult({
        runId: bound.runId,
        attemptId: bound.attemptId,
        fence: bound.fence,
        sendToken: token,
        answer: request.answer ?? null,
      });
    },
  });

  return Object.freeze({
    sender,
    settle(input: M4aScopeSettleInput): Promise<M4aSettleWrite> {
      if (!open) {
        return Promise.reject(new ScopeClosedError());
      }
      const settled: M4aSettleInput = {
        outcome: input.outcome,
        ...(input.failedStep === undefined ? {} : { failedStep: input.failedStep }),
        claim: held,
        sendToken: token,
      };
      return deps.orchestration.settle(settled);
    },
    close(): void {
      open = false;
      token = null;
      handle = null;
    },
  });
}
