// The trusted source of an M4a observation (ADR 0057, Delivery slice 4b): `verifyAndRecord` runs the observe step of the
// steps package once against the closed receiver port (the emulator's, or the disabled one) and records what the
// receiver answered THIS call, sealed for the orchestration's one product writer of an observation
// (`recordHeldObservation`, under the live hold of the run, in one transaction). The receiver, the facts and the clock
// are bound when the composition builds it (`m4a-adapters.ts`, the one factory that also opens the send scopes, with the
// same receiver).
//
// What an observation says about a late writer and the ledger (`noLateWriter`, `ledger`) comes only from here: from the
// live answer of the receiver, never from a step output read back from a checkpoint, a client or another caller. There
// is no entry that saves an observation a caller gives.
//
// The installation is read last before the receiver is asked, after every other await, and again after it answered:
// its identity (alias, epoch, host pin, helper) and the envelope hash computed again must be the binding's, and its
// access and destination revisions are the ones current now (ADR 0057: evidence uses the access that is current, not
// the admission's). They are what the look is made with and what is recorded; an installation that changed while the
// receiver was asked makes the look `not_current`, and nothing is written.
//
// Every call is one fresh look with an ID of its own, made here (random, never the caller's): every answered look is
// recorded as itself, with its own place among the looks at the slot, so a newer look can never be folded into an
// older one. It is written under the hold it was made under. After a write that fails, this call's own ID is read
// back: the record is the answer only when it is exactly this look (its answer was lost); otherwise the failure is
// passed on. Nothing is kept for a later call, so no answer is ever written later or under another fence. The store's
// own check of the envelope hash against the request under its lock refuses a look whose binding changed while the
// receiver was asked. `recorded` says only that this look is stored: it is no proof of a live hold or that the look is
// still the latest (the outcome decides that under its locks). The claim and the request are copied when a call comes
// in, before anything is awaited. Only the allowlist of `m4a-trusted-sources.test.ts` may name this factory or the
// issuer of the seal.

import { M4A_SLOT, type M4aObservationView } from '@swellwright/contracts';
import {
  InvalidDataError,
  canonicalJson,
  uuidv7,
  type Claim,
  type M4aObservationRecord,
  type M4aOrchestrationStore,
  type M4aRecordReads,
  type NewM4aObservation,
  type StepContext,
} from '@swellwright/engine';
import { m4aIssueObservation } from '@swellwright/engine/m4a-observation-issuer';
import {
  M4aIdSchema,
  m4aObserveStep,
  type M4aObserveResult,
  type M4aReceiverPort,
  type M4aSenderFacts,
  type M4aSenderPort,
  type M4aStepPorts,
} from '@swellwright/steps';

import {
  m4aLookIsCurrent,
  m4aSameLookInstallation,
  type M4aExecutionFacts,
} from './m4a-execution-facts.js';

export type M4aVerifyPurpose = 'verify_apply' | 'verify_rollback';

export interface M4aEmulatorAdapterDeps {
  /** The closed receiver port of the build (`m4aReceiverFor`): the emulator's three operations, or the disabled one. */
  readonly receiver: M4aReceiverPort;
  readonly facts: M4aExecutionFacts;
  readonly store: Pick<M4aOrchestrationStore, 'recordHeldObservation'> &
    Pick<M4aRecordReads, 'getObservation'>;
  /** The control plane's trusted clock, read once before the receiver is asked. */
  readonly clock: () => number;
}

/** What a verification is of: the attempt and the purpose. The ID of the look is the adapter's own. */
export interface M4aVerifyRequest {
  readonly attemptId: string;
  readonly purpose: M4aVerifyPurpose;
}

export type M4aVerification =
  /**
   * This call's look is recorded, under its own ID. Not a proof of a live hold or of freshness: only the outcome,
   * under its locks, decides whether it is still the latest look at the slot.
   */
  | { readonly kind: 'recorded'; readonly observation: M4aObservationRecord }
  /** The receiver gave no finding this call (refused, unknown, or about something else): nothing was written. */
  | { readonly kind: 'not_observed'; readonly result: M4aObserveResult }
  /**
   * Nothing was written. `identity`: the installation or the envelope is not the binding's (another alias, epoch, host
   * pin, helper, or a binding that changed), before the receiver was asked or after it answered: no look can verify the
   * attempt any more. `moved`: the identity is the binding's, but the access or destination revision changed while the
   * receiver was asked; a later look may verify it.
   */
  | { readonly kind: 'not_current'; readonly cause: 'identity' | 'moved' };

/** What the caller of a look gives besides its request: only its stop (slice 4b.2). */
export interface M4aLookRun {
  /**
   * Stops the look: once aborted, the receiver is not asked and nothing is written (`not_observed`, unknown). A look
   * whose write is already under way is not undone; the write stays under the hold it was made under.
   */
  readonly signal?: AbortSignal;
  /**
   * The worker's tracked way of making a store call (`WorkerExecutionScope.call`): every read and write of the look goes
   * through it, so none starts once the worker is halted. Without it the calls are made as they come.
   */
  readonly call?: <T>(work: () => Promise<T>) => Promise<T>;
}

export interface M4aEmulatorAdapter {
  verifyAndRecord(
    claim: Claim,
    request: M4aVerifyRequest,
    run?: M4aLookRun,
  ): Promise<M4aVerification>;
}

const DIRECTION_OF: Readonly<Record<M4aVerifyPurpose, 'apply' | 'rollback'>> = {
  verify_apply: 'apply',
  verify_rollback: 'rollback',
};

const iso = (ms: number): string => new Date(ms).toISOString();

/** The worker's tracked way of making a store call, or the call as it comes. */
type Track = <T>(work: () => Promise<T>) => Promise<T>;

const notObserved = (result: M4aObserveResult): M4aVerification => ({
  kind: 'not_observed',
  result,
});

/** A sender port that gives the observe step the facts already read once, and nothing else. */
function factsOnly(facts: M4aSenderFacts): M4aSenderPort {
  const none = (): Promise<never> =>
    Promise.reject(new Error('A look at the slot sends nothing and records nothing.'));
  return {
    reserved: () => Promise.resolve(structuredClone(facts)),
    claimDispatch: none,
    abandonDispatch: none,
    recordSendResult: none,
  };
}

/** The stored record is exactly this look, field for field (the store's places aside). */
const isThisLook = (look: NewM4aObservation, stored: M4aObservationRecord): boolean =>
  canonicalJson({ ...look, eventSeq: 0, slotSeq: 0 }) ===
  canonicalJson({ ...stored, eventSeq: 0, slotSeq: 0 });

export function createM4aEmulatorAdapter(deps: M4aEmulatorAdapterDeps): M4aEmulatorAdapter {
  // Bound once: what the caller does to its object of dependencies afterwards changes nothing here.
  const { receiver, facts: source, store, clock } = deps;

  /**
   * Writes the look of this call, under its own ID, under the hold it was made under. When the write fails, whatever
   * the failure, that ID is read back: only this call's own write can be stored under it, and the record is the answer
   * when it is exactly this look (its answer was lost). Otherwise the failure is passed on, and nothing is kept.
   */
  const record = async (
    claim: Claim,
    observation: NewM4aObservation,
    envelopeHash: string,
    track: Track,
    signal: AbortSignal,
  ): Promise<M4aVerification> => {
    try {
      const written = await track(() =>
        store.recordHeldObservation({
          claim,
          observation: m4aIssueObservation({ ...observation, envelopeHash }),
        }),
      );
      return { kind: 'recorded', observation: written.record };
    } catch (error) {
      if (signal.aborted) {
        // Stopped while the write was on its way: nothing is read back after a stop.
        throw error;
      }
      const found = await track(() => store.getObservation(observation.observationId)).catch(
        () => null,
      );
      if (found === null || !isThisLook(observation, found)) {
        throw error;
      }
      return { kind: 'recorded', observation: found };
    }
  };

  const verify = async (
    claim: Claim,
    request: M4aVerifyRequest,
    signal: AbortSignal,
    track: Track,
  ): Promise<M4aVerification> => {
    // Read through a function: the signal may be aborted at any await below.
    const stopped = (): boolean => signal.aborted;
    if (stopped()) {
      return notObserved({ kind: 'unknown' });
    }
    // The receiver behind the stop of the call, at the very boundary: a stopped look asks it nothing.
    const guarded: M4aReceiverPort = Object.freeze({
      mode: receiver.mode,
      dispatchCreate: () => Promise.reject(new Error('A look at the slot sends nothing.')),
      dispatchRemove: () => Promise.reject(new Error('A look at the slot sends nothing.')),
      observe: (asked: Parameters<M4aReceiverPort['observe']>[0]) =>
        signal.aborted
          ? Promise.reject(new Error('The look was stopped before the receiver was asked.'))
          : receiver.observe(asked),
    });
    const installed = await track(() => source.readInstalled(claim, claim.runId, signal));
    const facts = installed?.facts ?? null;
    if (installed === null || facts === null) {
      return notObserved({ kind: 'unknown' });
    }
    const { installation } = installed;
    const { plan, current } = facts;
    if (
      plan.binding.runId !== claim.runId ||
      plan.binding.attemptId !== request.attemptId ||
      plan.direction !== DIRECTION_OF[request.purpose]
    ) {
      throw new InvalidDataError('The verification is not of the attempt reserved for the run.');
    }
    if (!m4aLookIsCurrent(facts, installation)) {
      // The identity of the installation or the envelope is not the binding's now: nothing is asked.
      return { kind: 'not_current', cause: 'identity' };
    }
    // Dated when it was asked for, before the receiver is: the receiver read the slot at some time after it.
    const askedAt = clock();
    // The look's own ID, fresh and random for this call: no caller names it, so no two looks share one.
    const observationId = uuidv7(askedAt);
    const ctx: StepContext<M4aStepPorts> = {
      ports: { m4a: { receiver: guarded, sender: factsOnly(facts) } },
      signal,
      now: () => askedAt,
      runId: claim.runId,
      stepIndex: 1,
      attempt: 1,
      fence: claim.fence,
      remoteId: observationId,
    };
    // The step's own return value, as it came back from this call: never an output read from a checkpoint.
    const output = await m4aObserveStep.apply(ctx, {
      targetAlias: plan.targetAlias,
      slot: M4A_SLOT,
      purpose: request.purpose,
    });
    const { result, observation: view } = output;
    if (result.kind !== 'terminal' || view === null) {
      return notObserved(result);
    }
    const { finding } = result;
    if (!matches(view, request, askedAt, plan.targetAlias, current, finding)) {
      return notObserved({ kind: 'unknown' });
    }
    // Read again after the answer: an installation that changed meanwhile is not the one the look was made with.
    if (stopped()) {
      return notObserved({ kind: 'unknown' });
    }
    const after = await track(() => source.installation(signal));
    if (!m4aSameLookInstallation(installation, after)) {
      // Its identity left the binding's (no later look can verify the attempt), or only its revisions moved.
      return { kind: 'not_current', cause: m4aLookIsCurrent(facts, after) ? 'moved' : 'identity' };
    }
    if (stopped()) {
      // Stopped after the answer: nothing is written, and the look is no evidence of anything.
      return notObserved({ kind: 'unknown' });
    }
    return record(
      claim,
      {
        observationId,
        runId: claim.runId,
        attemptId: request.attemptId,
        purpose: request.purpose,
        observedAt: askedAt,
        targetAlias: plan.targetAlias,
        targetEpoch: finding.targetEpoch,
        // The revisions current now, that the look was made with.
        accessRevision: current.accessRevision,
        destinationRevision: current.destinationRevision,
        slot: finding.slot,
        ownerAttemptId: finding.ownerAttemptId,
        unrelatedEntries: finding.unrelatedEntries,
        // From the live answer of the receiver to this call, and from nowhere else.
        noLateWriter: finding.noLateWriter,
        ledger: finding.ledger,
      },
      // The envelope the look was made for, computed again and equal to the binding's: checked under the writer's lock.
      current.envelopeHash,
      track,
      signal,
    );
  };

  return Object.freeze({
    verifyAndRecord(
      given: Claim,
      asked: M4aVerifyRequest,
      run: M4aLookRun = {},
    ): Promise<M4aVerification> {
      // Copied before anything is awaited: what the caller does to its objects meanwhile is not this call.
      let claim: Claim;
      let request: M4aVerifyRequest;
      let signal: AbortSignal;
      let track: Track;
      try {
        signal = run.signal ?? new AbortController().signal;
        track = run.call ?? ((work) => work());
        claim = Object.freeze({ runId: given.runId, workerId: given.workerId, fence: given.fence });
        // Only the attempt and the purpose: whatever else the caller's object carries is not read.
        request = structuredClone({ attemptId: asked.attemptId, purpose: asked.purpose });
      } catch {
        return Promise.reject(new InvalidDataError('A verification names its claim and its look.'));
      }
      if (
        !M4aIdSchema.safeParse(request.attemptId).success ||
        !Object.hasOwn(DIRECTION_OF, request.purpose)
      ) {
        return Promise.reject(
          new InvalidDataError('A verification names its attempt and its purpose.'),
        );
      }
      return verify(claim, request, signal, track);
    },
  });
}

/** The view the step made is the one of this request, this time, this target and these revisions, and of this finding. */
function matches(
  view: M4aObservationView,
  request: M4aVerifyRequest,
  askedAt: number,
  targetAlias: string,
  current: M4aSenderFacts['current'],
  finding: Extract<M4aObserveResult, { kind: 'terminal' }>['finding'],
): boolean {
  return (
    view.attemptId === request.attemptId &&
    view.purpose === request.purpose &&
    view.observedAt === iso(askedAt) &&
    view.targetAlias === targetAlias &&
    view.targetEpoch === current.targetEpoch &&
    finding.targetEpoch === current.targetEpoch &&
    view.accessRevision === current.accessRevision &&
    view.destinationRevision === current.destinationRevision &&
    view.slot === finding.slot &&
    view.ownerAttemptId === finding.ownerAttemptId &&
    view.unrelatedEntries === finding.unrelatedEntries &&
    view.noLateWriter === finding.noLateWriter &&
    view.ledger === finding.ledger
  );
}
