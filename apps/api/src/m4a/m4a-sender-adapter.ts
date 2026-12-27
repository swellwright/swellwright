// The send of ONE call of an M4a executor (ADR 0057, Delivery slice 4b): `openM4aSendScope` binds a scope to the claim
// of that call, the attempt and envelope it may send, and the receiver, facts and clock the composition gave it
// (`m4a-adapters.ts`, the one factory that also builds the look). The scope runs the registered create or remove step
// itself, with ports it builds inside: no caller ever holds the sender port of the step.
//
// What a scope keeps apart:
//   - what the receiver answered: only the step, reading the receiver's live answer this call, says what to record. The
//     scope captures a copy of that answer when the step records it; a retry of the record (`retryRecord`, bounded, no
//     argument) writes that same copy again, never an answer a caller gives;
//   - the send token: the store makes it in the committed transaction of a won claim (`claimDispatch`) and gives it only
//     in that answer. The scope keeps it in its closure and gives the step a handle of its own instead, which is worth
//     nothing outside the scope; the token is in no step output, event, audit entry, error or shared map, and it is never
//     read back from an attempt (a reader of the store never sees it). A scope that did not win the claim, or does not
//     know whether it won it, has no token, so it can neither record what a send did nor settle the attempt on its fence;
//   - one step, one transition: a scope runs its step once and makes at most one claim, and an abandonment only before
//     any claim or after a claim that the store refused for the approval or a pending cancel. A store call that throws is
//     passed on as it came (its outcome is unknown, it is never a refusal), and the scope makes no further transition;
//   - its own call: a request for another run, attempt, envelope or fence is refused without reaching the store.
// Two scopes on the same claim are two owners: only the one whose claim the store answered `claimed` holds a token.
// `settle` takes no claim and no token from its caller: they are the scope's. `close` ends the scope and drops the token.
// Nothing in the product opens a scope yet (no executor, slice 4b.2).

import { randomUUID } from 'node:crypto';

import type { M4aPlan } from '@swellwright/contracts';
import {
  InvalidDataError,
  StateConflictError,
  remoteId,
  type Claim,
  type M4aExecutionRecords,
  type M4aOrchestrationStore,
  type M4aSettleInput,
  type M4aSettleWrite,
  type StepContext,
} from '@swellwright/engine';
import {
  M4A_STEP_KEYS,
  M4aMarkerStepInputSchema,
  M4aRemoveStepInputSchema,
  classifyM4aAnswer,
  m4aCreateStep,
  m4aRemoveStep,
  type M4aAttemptResult,
  type M4aDispatchAbandon,
  type M4aDispatchClaim,
  type M4aDispatchClaimRequest,
  type M4aDispatchResult,
  type M4aDispatchStepOutput,
  type M4aReceiverPort,
  type M4aSendResultRequest,
  type M4aSendResultWrite,
  type M4aSenderPort,
  type M4aStepPorts,
} from '@swellwright/steps';

import type { M4aExecutionFacts } from './m4a-execution-facts.js';

/** The attempt a scope may send or close: the one reserved for the run of its claim, with the envelope it was sealed in. */
export interface M4aScopeAttempt {
  readonly attemptId: string;
  readonly envelopeHash: string;
}

export interface M4aSendScopeDeps {
  /** The closed receiver port of the build, the same one the look of the composition uses. */
  readonly receiver: M4aReceiverPort;
  /** The send's own commits of the store. */
  readonly records: Pick<
    M4aExecutionRecords,
    'claimDispatch' | 'abandonDispatch' | 'recordSendResult'
  >;
  readonly orchestration: Pick<M4aOrchestrationStore, 'settle'>;
  readonly facts: M4aExecutionFacts;
  /** The control plane's trusted clock. */
  readonly clock: () => number;
}

/** The run step a scope runs: the registered create or remove, as the run's plan names it, at its place. */
export interface M4aDispatchRun {
  readonly stepKey: string;
  readonly input: unknown;
  readonly stepIndex: number;
  /** The engine's attempt number of the step. */
  readonly attempt: number;
  readonly signal?: AbortSignal;
}

/** What a scope settles: the outcome and the failed step, never a claim or a send token. */
export type M4aScopeSettleInput = Omit<M4aSettleInput, 'claim' | 'sendToken'>;

/**
 * The answer of a retry of the record of the send:
 *   - `recorded`: the captured answer is recorded (`replayed`: it already was), and `result` is what it says about the
 *     attempt by the one rule (`classifyM4aAnswer`);
 *   - `not_owner`: the store refused the write, and nothing was written;
 *   - `nothing_to_record`: the scope has no answer of its own to record (its step did not win a claim and send);
 *   - `exhausted`: the bound of retries is spent; the attempt is read back by its ID, never sent again.
 * A retry that throws has an unknown outcome, as every store call.
 */
export type M4aRecordRetry =
  | {
      readonly kind: 'recorded';
      readonly replayed: boolean;
      readonly result: M4aAttemptResult;
    }
  | { readonly kind: 'not_owner' }
  | { readonly kind: 'nothing_to_record' }
  | { readonly kind: 'exhausted' };

export interface M4aSendScope {
  /** Runs the registered create or remove step once, with the ports of this scope; its output is the caller's to keep. */
  dispatch(run: M4aDispatchRun): Promise<M4aDispatchStepOutput>;
  /** Writes the answer the step captured once more, when its record was not confirmed. Takes nothing from the caller. */
  retryRecord(): Promise<M4aRecordRetry>;
  /** Settles the attempt on the claim of the scope, with the token of its won claim when it has one. */
  settle(input: M4aScopeSettleInput): Promise<M4aSettleWrite>;
  /** Ends the scope: it runs and records nothing more, and its token is dropped. */
  close(): void;
}

/** How often a scope may write its captured answer again after the step's own try. */
export const M4A_RECORD_RETRIES = 3;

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

/** The answer the step recorded, as this scope captured it, with the binding and direction it is classified by. */
interface Captured {
  readonly answer: M4aDispatchResult | null;
  readonly binding: M4aPlan['binding'];
  readonly direction: M4aPlan['direction'];
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Runs the registered step of `key` on its own parsed input; any other key, or input, is refused before it runs. */
function runRegistered(
  ctx: StepContext<M4aStepPorts>,
  key: string,
  input: unknown,
): Promise<M4aDispatchStepOutput> {
  if (key === M4A_STEP_KEYS.create) {
    const parsed = M4aMarkerStepInputSchema.safeParse(input);
    if (parsed.success) {
      return m4aCreateStep.apply(ctx, parsed.data);
    }
  } else if (key === M4A_STEP_KEYS.remove) {
    const parsed = M4aRemoveStepInputSchema.safeParse(input);
    if (parsed.success) {
      return m4aRemoveStep.apply(ctx, parsed.data);
    }
  }
  return Promise.reject(
    new InvalidDataError('A send scope runs only the registered create or remove of its run.'),
  );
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
  const { receiver, records, orchestration, facts, clock } = deps;
  const held: Claim = { runId: bound.runId, workerId: bound.workerId, fence: bound.fence };
  let phase: Phase = 'fresh';
  let ran = false;
  let open = true;
  /** Read again after a store call: `close` may have run while it was under way. */
  const isOpen = (): boolean => open;
  // The store's token of the won claim, and the handle the step is given for it: both only here.
  let token: string | null = null;
  let handle: string | null = null;
  // The plan of the reserved attempt as the step read it, and the answer the step recorded.
  let reservedPlan: M4aPlan | null = null;
  let captured: Captured | null = null;
  let confirmed: M4aSendResultWrite | null = null;
  let retries = 0;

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

  const write = async (answer: M4aDispatchResult | null): Promise<M4aSendResultWrite> => {
    if (token === null) {
      return { kind: 'not_owner' };
    }
    const written = await records.recordSendResult({
      runId: bound.runId,
      attemptId: bound.attemptId,
      fence: bound.fence,
      sendToken: token,
      answer: structuredClone(answer),
    });
    if (written.kind === 'recorded') {
      confirmed = written;
    }
    return written;
  };

  // The sender port of the step: built here, given only to the step this scope runs, never returned.
  const sender: M4aSenderPort = Object.freeze({
    async reserved(runId: string) {
      if (!open) {
        throw new ScopeClosedError();
      }
      const read = await facts.readReserved(held, runId);
      reservedPlan = read === null ? null : structuredClone(read.plan);
      return read;
    },

    async claimDispatch(request: M4aDispatchClaimRequest): Promise<M4aDispatchClaim> {
      if (!open || phase !== 'fresh' || !isOwn(request)) {
        return { kind: 'not_owner' };
      }
      phase = 'done';
      // Passed on as it came: a claim that throws may have committed, and nothing here makes it a refusal.
      const answer = await records.claimDispatch(own(request));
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
      return records.abandonDispatch(own(request));
    },

    async recordSendResult(request: M4aSendResultRequest): Promise<M4aSendResultWrite> {
      if (
        !open ||
        phase !== 'claimed' ||
        captured !== null ||
        reservedPlan === null ||
        handle === null ||
        request.sendToken !== handle ||
        request.runId !== bound.runId ||
        request.attemptId !== bound.attemptId ||
        request.fence !== bound.fence
      ) {
        return { kind: 'not_owner' };
      }
      // The answer as the step read it from the receiver this call, or null: captured once, as a copy, before the write.
      captured = Object.freeze({
        answer: structuredClone(request.answer),
        binding: reservedPlan.binding,
        direction: reservedPlan.direction,
      });
      return write(captured.answer);
    },
  });

  return Object.freeze({
    async dispatch(run: M4aDispatchRun): Promise<M4aDispatchStepOutput> {
      if (!open) {
        throw new ScopeClosedError();
      }
      if (ran) {
        throw new StateConflictError('A send scope runs its step once.');
      }
      const { stepKey, stepIndex, attempt: stepAttempt, signal } = run;
      const input = structuredClone(run.input);
      if (!isCount(stepIndex) || !isCount(stepAttempt) || stepAttempt < 1) {
        throw new InvalidDataError('A send scope runs a step of the run at its place.');
      }
      ran = true;
      const ctx: StepContext<M4aStepPorts> = {
        ports: { m4a: { receiver, sender } },
        signal: signal ?? new AbortController().signal,
        now: clock,
        runId: bound.runId,
        stepIndex,
        attempt: stepAttempt,
        fence: bound.fence,
        remoteId: remoteId(bound.runId, stepIndex),
      };
      return runRegistered(ctx, stepKey, input);
    },

    async retryRecord(): Promise<M4aRecordRetry> {
      if (!open) {
        throw new ScopeClosedError();
      }
      const answer = captured;
      if (answer === null || token === null) {
        return { kind: 'nothing_to_record' };
      }
      const result = (): M4aAttemptResult =>
        classifyM4aAnswer(answer.answer, answer.binding, answer.direction);
      if (confirmed !== null) {
        return { kind: 'recorded', replayed: true, result: result() };
      }
      if (retries >= M4A_RECORD_RETRIES) {
        return { kind: 'exhausted' };
      }
      retries += 1;
      const written = await write(answer.answer);
      return written.kind === 'recorded'
        ? { kind: 'recorded', replayed: written.replayed, result: result() }
        : written;
    },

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
      return orchestration.settle(settled);
    },

    close(): void {
      open = false;
      token = null;
      handle = null;
    },
  });
}
