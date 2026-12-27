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
// One observation ID names at most one stored record (the store enforces it). Before anything is asked the record of
// that ID is read, of any run: one of this run, attempt and purpose is the answer (a replay), any other is a conflict.
// Otherwise a fresh look is made, dated at its own ask time, and written under the hold it was made under. After a
// write that fails (its answer lost, the hold gone, or a look made at the same time written first) the record is read
// back by its ID the same way, or the failure is passed on: nothing sealed is kept for a later call, so no earlier
// answer is ever written later or under another fence. The store's own check of the envelope hash against the request
// under its lock refuses a look whose binding changed while the receiver was asked. A later call with the same ID makes
// a new honest look of its own (a new look is not a re-dating). The claim and the request are copied when a call comes
// in, before anything is awaited. Only the allowlist of `m4a-trusted-sources.test.ts` may name this factory or the
// issuer of the seal.

import { M4A_SLOT, type M4aObservationView } from '@swellwright/contracts';
import {
  InvalidDataError,
  StateConflictError,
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

export interface M4aVerifyRequest {
  readonly attemptId: string;
  readonly purpose: M4aVerifyPurpose;
  /** The one ID of this observation, chosen by the caller before it asks, and used again after a lost answer. */
  readonly observationId: string;
}

export type M4aVerification =
  /** The observation is recorded (`replayed`: it was already, under this ID). */
  | {
      readonly kind: 'recorded';
      readonly observation: M4aObservationRecord;
      readonly replayed: boolean;
    }
  /** The receiver gave no finding this call (refused, unknown, or about something else): nothing was written. */
  | { readonly kind: 'not_observed'; readonly result: M4aObserveResult }
  /**
   * The installation or the envelope is not the binding's (another alias, epoch, host pin, helper, or a binding that
   * changed), or the installation changed while the receiver was asked: nothing was written.
   */
  | { readonly kind: 'not_current' };

export interface M4aEmulatorAdapter {
  verifyAndRecord(claim: Claim, request: M4aVerifyRequest): Promise<M4aVerification>;
}

const DIRECTION_OF: Readonly<Record<M4aVerifyPurpose, 'apply' | 'rollback'>> = {
  verify_apply: 'apply',
  verify_rollback: 'rollback',
};

const iso = (ms: number): string => new Date(ms).toISOString();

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

const conflict = (): StateConflictError =>
  new StateConflictError('The observation ID is used for another observation.');

export function createM4aEmulatorAdapter(deps: M4aEmulatorAdapterDeps): M4aEmulatorAdapter {
  // Bound once: what the caller does to its object of dependencies afterwards changes nothing here.
  const { receiver, facts: source, store, clock } = deps;

  /**
   * What is stored under the ID of the request, of any run: one of this run, attempt and purpose is the answer (a
   * replay), any other is a conflict; `null` when nothing is.
   */
  const storedFor = async (
    claim: Claim,
    request: M4aVerifyRequest,
  ): Promise<M4aVerification | null> => {
    const stored = await store.getObservation(request.observationId);
    if (stored === null) {
      return null;
    }
    if (
      stored.runId !== claim.runId ||
      stored.attemptId !== request.attemptId ||
      stored.purpose !== request.purpose
    ) {
      throw conflict();
    }
    return { kind: 'recorded', observation: stored, replayed: true };
  };

  /**
   * Writes one fresh look under the hold it was made under. When the write fails, whatever the failure, the record of
   * the ID is read back: a stored one of this run, attempt and purpose is the answer (a lost answer, or a look made at
   * the same time that was written first), and otherwise the failure is passed on. Nothing is kept for a later call.
   */
  const record = async (
    claim: Claim,
    request: M4aVerifyRequest,
    observation: NewM4aObservation,
    envelopeHash: string,
  ): Promise<M4aVerification> => {
    let written: Awaited<ReturnType<typeof store.recordHeldObservation>>;
    try {
      written = await store.recordHeldObservation({
        claim,
        observation: m4aIssueObservation({ ...observation, envelopeHash }),
      });
    } catch (error) {
      const found = await storedFor(claim, request);
      if (found === null) {
        throw error;
      }
      return found;
    }
    return { kind: 'recorded', observation: written.record, replayed: written.replayed };
  };

  const verify = async (claim: Claim, request: M4aVerifyRequest): Promise<M4aVerification> => {
    // The record of this ID, of any run, before anything is asked.
    const stored = await storedFor(claim, request);
    if (stored !== null) {
      return stored;
    }
    const installed = await source.readInstalled(claim, claim.runId);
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
      return { kind: 'not_current' };
    }
    // Dated when it was asked for, before the receiver is: the receiver read the slot at some time after it.
    const askedAt = clock();
    const ctx: StepContext<M4aStepPorts> = {
      ports: { m4a: { receiver, sender: factsOnly(facts) } },
      signal: new AbortController().signal,
      now: () => askedAt,
      runId: claim.runId,
      stepIndex: 1,
      attempt: 1,
      fence: claim.fence,
      remoteId: request.observationId,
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
    if (!m4aSameLookInstallation(installation, await source.installation())) {
      return { kind: 'not_current' };
    }
    return record(
      claim,
      request,
      {
        observationId: request.observationId,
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
    );
  };

  return Object.freeze({
    verifyAndRecord(given: Claim, asked: M4aVerifyRequest): Promise<M4aVerification> {
      // Copied before anything is awaited: what the caller does to its objects meanwhile is not this call.
      let claim: Claim;
      let request: M4aVerifyRequest;
      try {
        claim = Object.freeze({ runId: given.runId, workerId: given.workerId, fence: given.fence });
        request = structuredClone({
          attemptId: asked.attemptId,
          purpose: asked.purpose,
          observationId: asked.observationId,
        });
      } catch {
        return Promise.reject(new InvalidDataError('A verification names its claim and its look.'));
      }
      if (
        !M4aIdSchema.safeParse(request.observationId).success ||
        !M4aIdSchema.safeParse(request.attemptId).success ||
        !Object.hasOwn(DIRECTION_OF, request.purpose)
      ) {
        return Promise.reject(
          new InvalidDataError('A verification names its attempt, its purpose and its own ID.'),
        );
      }
      return verify(claim, request);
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
