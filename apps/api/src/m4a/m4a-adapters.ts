// The one composition of the M4a send and look (ADR 0057, Delivery slice 4b): `createM4aAdapters` binds the closed
// receiver port of the build, the execution facts, the store and the control plane's clock ONCE, and gives an executor
// two things only: a send scope per call (`openSendScope`, which runs the registered create or remove step with ports it
// builds itself) and the trusted look (`verifyAndRecord`). Both use the same receiver instance; no caller hands either
// of them a receiver, a sender port, facts, a clock, an answer or an observation.
//
// Only the allowlist of `m4a-trusted-sources.test.ts` may name this factory, the two it composes, or the issuer of the
// seal of an observation. Nothing in the product calls it yet (no executor, no route, slice 4b.2).

import type {
  Claim,
  M4aExecutionRecords,
  M4aOrchestrationStore,
  M4aRecordReads,
} from '@swellwright/engine';
import type { M4aReceiverPort } from '@swellwright/steps';

import {
  createM4aEmulatorAdapter,
  type M4aLookRun,
  type M4aVerification,
  type M4aVerifyRequest,
} from './m4a-emulator-adapter.js';
import type { M4aExecutionFacts } from './m4a-execution-facts.js';
import { openM4aSendScope, type M4aScopeAttempt, type M4aSendScope } from './m4a-sender-adapter.js';

export interface M4aAdaptersDeps {
  /** The closed receiver port of the build (`m4aReceiverFor`): the emulator's, or the disabled one. */
  readonly receiver: M4aReceiverPort;
  readonly facts: M4aExecutionFacts;
  /** The send's own commits of the store. */
  readonly records: Pick<
    M4aExecutionRecords,
    'claimDispatch' | 'abandonDispatch' | 'recordSendResult'
  >;
  readonly orchestration: Pick<M4aOrchestrationStore, 'settle' | 'recordHeldObservation'>;
  readonly reads: Pick<M4aRecordReads, 'getObservation'>;
  /** The control plane's trusted clock. */
  readonly clock: () => number;
  /** The local monotonic clock of the send's last proof of its hold (`M4aSendScopeDeps.monotonic`). */
  readonly monotonic?: () => number;
}

export interface M4aAdapters {
  /** A send scope for one call of an executor on `claim`, for the attempt reserved for its run. */
  openSendScope(claim: Claim, attempt: M4aScopeAttempt): M4aSendScope;
  /** The trusted look that verifies the attempt of the run of `claim`, recorded under its live hold. */
  verifyAndRecord(
    claim: Claim,
    request: M4aVerifyRequest,
    run?: M4aLookRun,
  ): Promise<M4aVerification>;
}

export function createM4aAdapters(deps: M4aAdaptersDeps): M4aAdapters {
  // Read once, here: the composition's object of dependencies is not consulted again.
  const { receiver, facts, records, orchestration, reads, clock, monotonic } = deps;
  const look = createM4aEmulatorAdapter({
    receiver,
    facts,
    store: {
      recordHeldObservation: (input) => orchestration.recordHeldObservation(input),
      getObservation: (observationId) => reads.getObservation(observationId),
    },
    clock,
  });
  return Object.freeze({
    openSendScope: (claim: Claim, attempt: M4aScopeAttempt): M4aSendScope =>
      openM4aSendScope(claim, attempt, {
        receiver,
        records,
        orchestration,
        facts,
        clock,
        ...(monotonic === undefined ? {} : { monotonic }),
      }),
    verifyAndRecord: (
      claim: Claim,
      request: M4aVerifyRequest,
      run?: M4aLookRun,
    ): Promise<M4aVerification> => look.verifyAndRecord(claim, request, run),
  });
}
