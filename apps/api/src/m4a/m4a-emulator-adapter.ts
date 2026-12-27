// The trusted source of an M4a observation (ADR 0057, Delivery slice 4b): `verifyAndRecord` runs the observe step of the
// steps package once against the closed receiver port (the emulator's, or the disabled one) and records what the
// receiver answered THIS call, sealed for the orchestration's one product writer of an observation
// (`recordHeldObservation`, under the live hold of the run, in one transaction). The receiver, the facts and the clock
// are bound when the composition builds it (`m4a-adapters.ts`, the one factory that also opens the send scopes, with the
// same receiver).
//
// What an observation says about a late writer and the ledger (`noLateWriter`, `ledger`) comes only from here: from the
// live answer of the receiver, never from a step output read back from a checkpoint, a client or another caller. There
// is no entry that saves an observation a caller gives. Before the receiver is asked, the installation as the control
// plane holds it now (alias, epoch, host pin, access and destination revisions, helper) and the envelope hash computed
// again must be the binding's: a look under a pin that is no longer trusted is not asked for, and nothing is recorded.
// The time of the observation is read before the receiver is asked (a delayed answer does not look fresher than it is);
// the record is bound to the run of the claim, the attempt and envelope of its binding, the installation and revisions
// the look was made with, and its purpose; the seal carries the envelope hash, which the writer checks under its lock.
//
// One observation ID, one look: the caller names it. Before anything is asked the record of that ID is read, of any
// run: one of this run, attempt and purpose is the answer (a replay), any other is a conflict. Concurrent calls for one
// ID share one look. After an answer of the store that was lost the very same sealed observation is written again,
// never looked at and dated anew. The claim is copied when a call comes in, before anything is awaited. Only the
// allowlist of `m4a-trusted-sources.test.ts` may name this factory or the issuer of the seal.

import { M4A_SLOT, type M4aObservationView } from '@swellwright/contracts';
import {
  InvalidDataError,
  StateConflictError,
  canonicalJson,
  type Claim,
  type M4aObservationRecord,
  type M4aOrchestrationStore,
  type M4aRecordReads,
  type NewM4aObservation,
  type StepContext,
} from '@swellwright/engine';
import {
  m4aIssueObservation,
  type M4aSealedObservation,
} from '@swellwright/engine/m4a-observation-issuer';
import {
  M4aIdSchema,
  m4aObserveStep,
  type M4aObserveResult,
  type M4aReceiverPort,
  type M4aSenderFacts,
  type M4aSenderPort,
  type M4aStepPorts,
} from '@swellwright/steps';

import { m4aLookIsCurrent, type M4aExecutionFacts } from './m4a-execution-facts.js';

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
  /** The observation is recorded (`replayed`: it was already, exactly so). */
  | {
      readonly kind: 'recorded';
      readonly observation: M4aObservationRecord;
      readonly replayed: boolean;
    }
  /** The receiver gave no finding this call (refused, unknown, or about something else): nothing was written. */
  | { readonly kind: 'not_observed'; readonly result: M4aObserveResult }
  /**
   * The installation or the envelope is no longer the one of the binding (another alias, epoch, host pin, revision,
   * helper, or a binding that changed): the receiver was not asked, and nothing was written.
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

/** The recorded fields of a sealed observation: everything but the seal and the envelope it was made for. */
function recordFieldsOf(sealed: M4aSealedObservation): NewM4aObservation {
  return Object.fromEntries(
    Object.entries(sealed).filter(([key]) => key !== 'seal' && key !== 'envelopeHash'),
  ) as unknown as NewM4aObservation;
}

const same = (a: NewM4aObservation, b: M4aObservationRecord): boolean =>
  canonicalJson({ ...a, eventSeq: 0, slotSeq: 0 }) ===
  canonicalJson({ ...b, eventSeq: 0, slotSeq: 0 });

/** Whose observation an ID is: the run, the attempt and the purpose. */
interface Owner {
  readonly runId: string;
  readonly attemptId: string | null;
  readonly purpose: string;
}

const sameOwner = (a: Owner, b: Owner): boolean =>
  a.runId === b.runId && a.attemptId === b.attemptId && a.purpose === b.purpose;

const conflict = (): StateConflictError =>
  new StateConflictError('The observation ID is used for another observation.');

export function createM4aEmulatorAdapter(deps: M4aEmulatorAdapterDeps): M4aEmulatorAdapter {
  // Bound once: what the caller does to its object of dependencies afterwards changes nothing here.
  const { receiver, facts: source, store, clock } = deps;
  // The observations this process sealed and has not seen recorded yet, by their ID: after a lost answer the same one is
  // written again, never a new look.
  const unconfirmed = new Map<string, M4aSealedObservation>();
  // The call under way for each ID, with its owner and hold: a concurrent call of the same shares its one look.
  const inFlight = new Map<
    string,
    { readonly owner: Owner; readonly hold: string; readonly call: Promise<M4aVerification> }
  >();

  const record = async (claim: Claim, sealed: M4aSealedObservation): Promise<M4aVerification> => {
    unconfirmed.set(sealed.observationId, sealed);
    let written: Awaited<ReturnType<typeof store.recordHeldObservation>>;
    try {
      written = await store.recordHeldObservation({ claim, observation: sealed });
    } catch (error) {
      if (error instanceof InvalidDataError || error instanceof StateConflictError) {
        // A definite refusal of the store: nothing was written, and this observation will never be.
        unconfirmed.delete(sealed.observationId);
        throw error;
      }
      // The answer is lost or the hold is gone: the record is read back by its ID, never made again.
      const found = await store.getObservation(sealed.observationId);
      if (found === null) {
        // Kept: the next call for this ID writes exactly this sealed observation again.
        throw error;
      }
      unconfirmed.delete(sealed.observationId);
      if (!same(recordFieldsOf(sealed), found)) {
        throw conflict();
      }
      return { kind: 'recorded', observation: found, replayed: true };
    }
    unconfirmed.delete(sealed.observationId);
    return { kind: 'recorded', observation: written.record, replayed: written.replayed };
  };

  const verify = async (claim: Claim, request: M4aVerifyRequest): Promise<M4aVerification> => {
    const owner: Owner = {
      runId: claim.runId,
      attemptId: request.attemptId,
      purpose: request.purpose,
    };
    const pending = unconfirmed.get(request.observationId);
    if (pending !== undefined) {
      if (!sameOwner(pending, owner)) {
        throw conflict();
      }
      return record(claim, pending);
    }
    // The record of this ID, of any run, before anything is asked: one look per ID, whichever adapter made it.
    const stored = await store.getObservation(request.observationId);
    if (stored !== null) {
      if (!sameOwner(stored, owner)) {
        throw conflict();
      }
      return { kind: 'recorded', observation: stored, replayed: true };
    }
    const installed = await source.readInstalled(claim, claim.runId);
    if (installed === null) {
      return notObserved({ kind: 'unknown' });
    }
    const { facts } = installed;
    const { plan, current } = facts;
    if (
      plan.binding.runId !== claim.runId ||
      plan.binding.attemptId !== request.attemptId ||
      plan.direction !== DIRECTION_OF[request.purpose]
    ) {
      throw new InvalidDataError('The verification is not of the attempt reserved for the run.');
    }
    if (!m4aLookIsCurrent(installed)) {
      // The pin, a revision, the helper, the installation or the envelope is not the binding's now: nothing is asked.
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
    return record(
      claim,
      m4aIssueObservation({
        observationId: request.observationId,
        runId: claim.runId,
        attemptId: request.attemptId,
        purpose: request.purpose,
        observedAt: askedAt,
        targetAlias: plan.targetAlias,
        targetEpoch: finding.targetEpoch,
        accessRevision: current.accessRevision,
        destinationRevision: current.destinationRevision,
        slot: finding.slot,
        ownerAttemptId: finding.ownerAttemptId,
        unrelatedEntries: finding.unrelatedEntries,
        // From the live answer of the receiver to this call, and from nowhere else.
        noLateWriter: finding.noLateWriter,
        ledger: finding.ledger,
        // The envelope the look was made for, computed again and equal to the binding's: checked under the writer's lock.
        envelopeHash: current.envelopeHash,
      }),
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
      const owner: Owner = {
        runId: claim.runId,
        attemptId: request.attemptId,
        purpose: request.purpose,
      };
      const hold = canonicalJson(claim);
      const running = inFlight.get(request.observationId);
      if (running !== undefined) {
        if (!sameOwner(running.owner, owner)) {
          return Promise.reject(conflict());
        }
        if (running.hold === hold) {
          // The same look for the same hold is under way: this call shares it.
          return running.call;
        }
      }
      // Another hold of the same verification waits for the call under way, then reads what it left.
      const before = running?.call.catch(() => undefined) ?? Promise.resolve(undefined);
      const call = before.then(() => verify(claim, request));
      const entry = { owner, hold, call };
      inFlight.set(request.observationId, entry);
      const done = (): void => {
        if (inFlight.get(request.observationId) === entry) {
          inFlight.delete(request.observationId);
        }
      };
      void call.then(done, done);
      return call;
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
