// The send of ONE call of an M4a executor (ADR 0057, Delivery slice 4b): `openM4aSendScope` binds a scope to the claim
// of that call, the attempt and envelope it may send, and the receiver, facts and clock the composition gave it
// (`m4a-adapters.ts`, the one factory that also builds the look). The scope runs the send step of the run itself: the
// registered create or remove of the request's direction, at its place and on its input as the stored plan of the run
// has them, with ports it builds inside. No caller holds the sender port of the step or chooses which step runs.
//
// A stopped call (the scope closed, or the call's signal aborted) makes no transition, and the scope's own check at the
// receiver boundary means a stop after a committed claim asks the receiver nothing: that attempt stays claimed, its
// answer unknown (then lost), and it is never abandoned for the stop.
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
  FenceLostError,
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

import type { M4aExecutionFacts, M4aInstalledFacts } from './m4a-execution-facts.js';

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
  /**
   * A local monotonic clock in milliseconds (default `performance.now`): measures how long the last proof of the hold
   * took to come back, from before it was asked, against the lease time it read.
   */
  readonly monotonic?: () => number;
}

/**
 * What the caller of a scope gives its one step: only what cannot change which attempt is sent. The step itself (the
 * registered create or remove of the run's direction), its place and its input come from the stored plan of the run.
 */
export interface M4aDispatchRun {
  /** Stops the call: once aborted, the scope claims nothing and asks the receiver nothing. */
  readonly signal?: AbortSignal;
  /**
   * The worker's tracked way of making a store call (`WorkerExecutionScope.call`): every store call of the step goes
   * through it, so none starts once the worker is halted, and `stop` waits for the ones on their way. Without it the calls
   * are made as they come (tests of the scope alone).
   */
  readonly call?: <T>(work: () => Promise<T>) => Promise<T>;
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
  /**
   * Runs the send step of the run once, as its stored plan has it, with the ports of this scope; its output is the
   * caller's to keep. A call stopped before it began throws, and nothing is read, claimed or asked.
   */
  dispatch(run?: M4aDispatchRun): Promise<M4aDispatchStepOutput>;
  /**
   * Closes the attempt without a send, instead of running the step (slice 4b.2): the one transition of this scope, for a
   * send step that an earlier holder began and never claimed, which is never begun again. Only `abandoned` proves that
   * nothing was or will be sent; a call that throws has an unknown outcome. Refused (`not_owner`, nothing asked) once the
   * scope ran its step or made its transition.
   */
  abandon(): Promise<M4aDispatchAbandon>;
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

/** The registered step of a direction, and its key. */
const STEP_OF = {
  apply: { key: M4A_STEP_KEYS.create, run: 'create' },
  rollback: { key: M4A_STEP_KEYS.remove, run: 'remove' },
} as const;

const notOurStep = (): InvalidDataError =>
  new InvalidDataError('The stored plan of the run has no one send step of its direction.');

/**
 * Runs the registered send step of the reserved plan's direction, at the one place the stored plan of the run has it,
 * on the input stored there; a plan that does not have exactly one is refused before anything runs.
 */
function runPlanned(
  ctx: Omit<StepContext<M4aStepPorts>, 'stepIndex' | 'remoteId'>,
  direction: M4aPlan['direction'],
  runPlan: M4aInstalledFacts['runPlan'],
): Promise<M4aDispatchStepOutput> {
  const wanted = STEP_OF[direction];
  const found = runPlan.steps.filter((step) => step.key === wanted.key);
  const [step] = found;
  if (found.length !== 1 || step === undefined) {
    return Promise.reject(notOurStep());
  }
  const at: StepContext<M4aStepPorts> = {
    ...ctx,
    stepIndex: step.index,
    remoteId: remoteId(ctx.runId, step.index),
  };
  if (wanted.run === 'create') {
    const parsed = M4aMarkerStepInputSchema.safeParse(step.input);
    return parsed.success ? m4aCreateStep.apply(at, parsed.data) : Promise.reject(notOurStep());
  }
  const parsed = M4aRemoveStepInputSchema.safeParse(step.input);
  return parsed.success ? m4aRemoveStep.apply(at, parsed.data) : Promise.reject(notOurStep());
}

/** Raised at the receiver boundary of a stopped call: nothing was asked of the receiver. */
class StoppedError extends Error {
  constructor() {
    super('The M4a send was stopped before the receiver was asked.');
    this.name = 'StoppedError';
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
  const { receiver, records, orchestration, facts, clock } = deps;
  const monotonic = deps.monotonic ?? (() => performance.now());
  const held: Claim = { runId: bound.runId, workerId: bound.workerId, fence: bound.fence };
  let phase: Phase = 'fresh';
  let ran = false;
  let open = true;
  /** Read again after a store call: `close` may have run while it was under way. */
  const isOpen = (): boolean => open;
  // The signal of the one call, once it runs: a stopped call (closed, or aborted) makes no transition and asks the
  // receiver nothing.
  let signal: AbortSignal | null = null;
  const stopped = (): boolean => !open || signal?.aborted === true;
  // The worker's tracked call, once the step runs: every store call of the scope goes through it.
  let track: <T>(work: () => Promise<T>) => Promise<T> = (work) => work();
  // Whether this scope asked the receiver to act: only then is there an answer to record.
  let asked = false;
  /**
   * The scope's own check at the very boundary, immediately before the receiver: the call is not stopped, its hold is
   * proved live by a fresh read under it (which throws `FenceLostError` once the lease ran out or another holder took the
   * run: a claim whose acknowledgement came late is no hold), the answer of that read came back, on the local monotonic
   * clock measured from before it was asked, before the lease time it read ran out (a proof that came back late proves
   * nothing), the control plane's clock is still before the end of the lease it read, and the call is still not
   * stopped. Otherwise the receiver is not asked. The attempt it claimed stays
   * claimed (unknown, then lost), never abandoned for the stop. This check narrows the window; the receiver's own
   * admission checks remain the last line.
   */
  const boundary = async <T>(send: () => Promise<T>): Promise<T> => {
    if (stopped()) {
      throw new StoppedError();
    }
    const started = monotonic();
    const hold = await track(() => facts.holds(held, signal ?? undefined));
    if (stopped()) {
      throw new StoppedError();
    }
    // Both: the time the answer took on the local monotonic clock, and the control plane's clock against the end of
    // the lease it read (the store's clock can pass that end while the answer is still on its way).
    if (monotonic() - started >= hold.leftMs || clock() >= hold.until) {
      throw new FenceLostError(
        bound.runId,
        'The proof of the hold came back after its lease ran out.',
      );
    }
    asked = true;
    return send();
  };
  const guarded: M4aReceiverPort = Object.freeze({
    mode: receiver.mode,
    dispatchCreate: (request: Parameters<M4aReceiverPort['dispatchCreate']>[0]) =>
      boundary(() => receiver.dispatchCreate(request)),
    dispatchRemove: (request: Parameters<M4aReceiverPort['dispatchRemove']>[0]) =>
      boundary(() => receiver.dispatchRemove(request)),
    observe: () => Promise.reject(new Error('A send scope does not look at the slot.')),
  });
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
    const sendToken = token;
    // Through the worker's barrier: refused once it is halted. The store refuses it without the live fence.
    const written = await track(() =>
      records.recordSendResult({
        runId: bound.runId,
        attemptId: bound.attemptId,
        fence: bound.fence,
        sendToken,
        answer: structuredClone(answer),
      }),
    );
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
      if (stopped()) {
        throw new StoppedError();
      }
      const read = await track(() => facts.readReserved(held, runId, signal ?? undefined));
      reservedPlan = read === null ? null : structuredClone(read.plan);
      return read;
    },

    async claimDispatch(request: M4aDispatchClaimRequest): Promise<M4aDispatchClaim> {
      // A stopped call claims nothing: answered as a refused transition (nothing changed, nothing is sent).
      if (stopped() || phase !== 'fresh' || !isOwn(request)) {
        return { kind: 'not_owner' };
      }
      phase = 'done';
      // Passed on as it came: a claim that throws may have committed, and nothing here makes it a refusal.
      const answer = await track(() => records.claimDispatch(own(request)));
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
      if (stopped() || (phase !== 'fresh' && phase !== 'abandonable') || !isOwn(request)) {
        return { kind: 'not_owner' };
      }
      phase = 'done';
      return track(() => records.abandonDispatch(own(request)));
    },

    async recordSendResult(request: M4aSendResultRequest): Promise<M4aSendResultWrite> {
      // A receiver this scope never asked gave no answer: nothing is recorded, not even "no answer" (a stop or a hold
      // that could not be proved refused the send, and the attempt stays claimed without a result).
      if (
        !open ||
        !asked ||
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
    async dispatch(run: M4aDispatchRun = {}): Promise<M4aDispatchStepOutput> {
      if (!open) {
        throw new ScopeClosedError();
      }
      if (ran) {
        throw new StateConflictError('A send scope runs its step once.');
      }
      ran = true;
      // Taken once, at the call: only the signal and the worker's tracked call come from the caller.
      signal = run.signal ?? new AbortController().signal;
      if (run.call !== undefined) {
        track = run.call;
      }
      if (stopped()) {
        // Stopped before it began: nothing is read, claimed or asked.
        throw new StoppedError();
      }
      // Which step, where and on what input: the stored plan of the run, in the direction of its request.
      const installed = await track(() =>
        facts.readInstalled(held, bound.runId, signal ?? undefined),
      );
      if (installed === null) {
        throw notOurStep();
      }
      return runPlanned(
        {
          ports: { m4a: { receiver: guarded, sender } },
          signal,
          now: clock,
          runId: bound.runId,
          // The send step reads no attempt number of the engine; its place and remote ID come from the plan.
          attempt: 1,
          fence: bound.fence,
        },
        installed.direction,
        installed.runPlan,
      );
    },

    async abandon(): Promise<M4aDispatchAbandon> {
      if (!open) {
        throw new ScopeClosedError();
      }
      if (ran || phase !== 'fresh') {
        return { kind: 'not_owner' };
      }
      // The scope's one transition: its step can no longer run, and nothing else may be claimed or abandoned.
      ran = true;
      phase = 'done';
      return records.abandonDispatch({
        runId: bound.runId,
        attemptId: bound.attemptId,
        envelopeHash: bound.envelopeHash,
        fence: bound.fence,
        at: new Date(clock()).toISOString(),
      });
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
      if (stopped()) {
        // After a stop only the step's one first record of the answer may be written: no retry starts.
        throw new StoppedError();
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
        ...(input.basisObservationId === undefined
          ? {}
          : { basisObservationId: input.basisObservationId }),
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
