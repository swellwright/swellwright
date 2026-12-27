// The trusted source of an M4a observation (ADR 0057, Delivery slice 4b): `verifyAndRecord` runs the observe step of the
// steps package once against the closed receiver port (the emulator's, or the disabled one) and records what the
// receiver answered THIS call, sealed for the orchestration's one product writer of an observation
// (`recordHeldObservation`, under the live hold of the run, in one transaction).
//
// What an observation says about a late writer and the ledger (`noLateWriter`, `ledger`) comes only from here: from the
// live answer of the receiver, never from a step output read back from a checkpoint, a client or another caller. There
// is no entry that saves an observation a caller gives. The time of the observation is read before the receiver is
// asked (a delayed answer does not look fresher than it is); the record is bound to the run of the claim, the attempt
// and envelope of its binding, the installation and revisions the look was made with, and its purpose.
//
// One observation, one ID: the caller names it, and after an answer of the store that was lost the record is read back
// by that ID, or the very same sealed observation is written again (a replay), never looked at and dated anew. Only
// this module may take the issuer of the seal (`m4a-product-entries.test.ts`). Nothing in the product constructs it yet
// (no executor, slice 4b.2).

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

import type { M4aExecutionFacts } from './m4a-execution-facts.js';

export type M4aVerifyPurpose = 'verify_apply' | 'verify_rollback';

export interface M4aEmulatorAdapterDeps {
  /** The closed receiver port of the build (`m4aReceiverFor`): the emulator's three operations, or the disabled one. */
  readonly receiver: M4aReceiverPort;
  readonly facts: M4aExecutionFacts;
  readonly store: Pick<M4aOrchestrationStore, 'recordHeldObservation'> &
    Pick<M4aRecordReads, 'listObservations'>;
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
  | { readonly kind: 'not_observed'; readonly result: M4aObserveResult };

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

const same = (a: NewM4aObservation, b: M4aObservationRecord): boolean =>
  canonicalJson({ ...a, eventSeq: 0, slotSeq: 0 }) ===
  canonicalJson({ ...b, eventSeq: 0, slotSeq: 0 });

export function createM4aEmulatorAdapter(deps: M4aEmulatorAdapterDeps): M4aEmulatorAdapter {
  // The observations this process sealed and has not seen recorded yet, by their ID: after a lost answer the same one is
  // written again, never a new look.
  const unconfirmed = new Map<string, M4aSealedObservation>();

  const record = async (claim: Claim, sealed: M4aSealedObservation): Promise<M4aVerification> => {
    unconfirmed.set(sealed.observationId, sealed);
    let written: Awaited<ReturnType<typeof deps.store.recordHeldObservation>>;
    try {
      written = await deps.store.recordHeldObservation({ claim, observation: sealed });
    } catch (error) {
      if (error instanceof InvalidDataError || error instanceof StateConflictError) {
        // A definite refusal of the store: nothing was written, and this observation will never be.
        unconfirmed.delete(sealed.observationId);
        throw error;
      }
      // The answer is lost or the hold is gone: the record is read back by its ID, never made again.
      const found = (await deps.store.listObservations(sealed.runId)).find(
        (item) => item.observationId === sealed.observationId,
      );
      if (found === undefined) {
        throw error;
      }
      unconfirmed.delete(sealed.observationId);
      const fields = Object.fromEntries(
        Object.entries(sealed).filter(([key]) => key !== 'seal'),
      ) as unknown as NewM4aObservation;
      if (!same(fields, found)) {
        throw new StateConflictError('The observation ID is used for another observation.');
      }
      return { kind: 'recorded', observation: found, replayed: true };
    }
    unconfirmed.delete(sealed.observationId);
    return { kind: 'recorded', observation: written.record, replayed: written.replayed };
  };

  return {
    async verifyAndRecord(claim, given) {
      const request = structuredClone(given);
      if (
        !M4aIdSchema.safeParse(request.observationId).success ||
        !M4aIdSchema.safeParse(request.attemptId).success ||
        !(request.purpose in DIRECTION_OF)
      ) {
        throw new InvalidDataError('A verification names its attempt, its purpose and its own ID.');
      }
      const pending = unconfirmed.get(request.observationId);
      if (pending !== undefined) {
        if (
          pending.runId !== claim.runId ||
          pending.attemptId !== request.attemptId ||
          pending.purpose !== request.purpose
        ) {
          throw new StateConflictError('The observation ID is used for another observation.');
        }
        return record(claim, pending);
      }
      const facts = await deps.facts.readReserved(claim, claim.runId);
      if (facts === null) {
        return notObserved({ kind: 'unknown' });
      }
      const { plan, current } = facts;
      if (
        plan.binding.runId !== claim.runId ||
        plan.binding.attemptId !== request.attemptId ||
        plan.direction !== DIRECTION_OF[request.purpose]
      ) {
        throw new InvalidDataError('The verification is not of the attempt reserved for the run.');
      }
      // Dated when it was asked for, before the receiver is: the receiver read the slot at some time after it.
      const askedAt = deps.clock();
      const ctx: StepContext<M4aStepPorts> = {
        ports: { m4a: { receiver: deps.receiver, sender: factsOnly(facts) } },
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
      const observation: NewM4aObservation = {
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
      };
      return record(claim, m4aIssueObservation(observation));
    },
  };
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
