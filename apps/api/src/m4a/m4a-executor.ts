// The M4a executor inside the engine's worker loop (ADR 0057, Delivery slice 4b.2): `createM4aExecution` composes it
// ONCE over the orchestration, the run store, the execution facts and the closed receiver port of the build, and gives
// the worker one port (`M4aExecutionPort`). A turn of a worker claims one M4a run (`claimNextM4a`), takes its resource
// locks, reserves the approval once, and then goes on from what the store holds for the run: it sends a fresh attempt
// once, closes an interrupted one without a send, or settles an attempt that an earlier holder claimed from the result
// that holder recorded, and verifies a terminal answer with a NEW look before any positive settlement.
//
// What it never does:
//   - choose: the run, its step, its attempt and the facts it sends on come from the store and the stored plan, never
//     from a caller; the worker gives only its name, the length of a lease, its stop signal and its way of calling;
//   - keep anything beyond one call: every call has its claim (copied before the first await), its own send scope and its
//     own heartbeat, and nothing it learnt is written later or under another fence;
//   - hold a writer of the send: it gets narrow ports (`m4aExecutionPorts`), the claim, reservation and read of the
//     orchestration and the holder writes of the run store; the send, its result and every settlement go through the
//     scope of the call (`m4a-sender-adapter.ts`), which keeps the send token, and the look through the trusted adapter;
//   - take `dispatch: 'sent'` or a step output for what the receiver did: only the send result the store holds counts;
//   - settle on a stored observation: `recorded` proves neither a live hold nor freshness, so after a failed or lost
//     look nothing positive is settled in that call, and every positive settlement stands on a look this call made;
//   - replace a possible success by `lost`: an unknown acknowledgement is read back (or the run left to its lease), and
//     a lost hold (`FenceLostError`) is never a reason to write `lost`;
//   - write after a stop: the worker's stop and the loss of the call's fence abort one signal, and once it is aborted
//     the call makes no new store call and asks the receiver nothing (no hand-back, no requeue, no clean-up): the run is
//     left to its lease and the next holder goes on from the store. Every store call, the send's and the look's included,
//     goes through the worker's tracked call, so none starts once the worker is halted. The one write that may follow a
//     stop is the record of an answer the receiver already gave, before the halt and under the live fence;
//   - leave a verified-to-be-unverifiable run running: after a stored terminal answer, an installation whose identity
//     left the binding's, or a send older than the window of evidence that still gets no proof, is settled `lost` with
//     its guard held.
//
// One live composition per process: a second `createM4aExecution` is disabled (`null`) until the first is closed and
// none of its calls is left on its way, whatever it is given; and even then only with the same receiver object, the one
// receiver authority of the process (a delivery queued in it must see every revocation). The disabled build composes none, so a worker of a disabled build never asks for M4a work.
// Singleness across processes is not established here, and is a precondition of ever composing an execution in the
// product, which no configuration does (ADR 0057, Delivery, slice 4b.2).
//
// The composition also carries a person's revocation to the same receiver (`advanceRevoke`, slice 4c.1) and gathers the
// evidence of no effect of a lost attempt from it (`prepareNoEffect`, slice 4c.2, see `m4a-decisions.ts`): internal
// methods, counted with its calls and stopped by its close, never a second factory with a receiver of its own.
//
// Only the allowlist of `m4a-trusted-sources.test.ts` may name the composition.

import { M4A_EVIDENCE_MAX_AGE_SECONDS, type M4aPlan } from '@swellwright/contracts';
import {
  FenceLostError,
  M4A_LOST_WAITING,
  M4aCommitUnknownError,
  StoreError,
  m4aPartialUnverified,
  type Claim,
  type JsonValue,
  type M4aAuthority,
  type M4aExecutionPort,
  type M4aExecutionRead,
  type M4aExecutionRecords,
  type M4aObservationRecord,
  type M4aOrchestrationStore,
  type M4aRecordReads,
  type M4aSettleWrite,
  type M4aWorkerClaim,
  type NewM4aOutcome,
  type RunOutcome,
  type RunStore,
  type StepRecord,
  type WorkerExecutionScope,
} from '@swellwright/engine';
import {
  M4A_STEP_KEYS,
  M4aDispatchResultSchema,
  classifyM4aAnswer,
  type M4aAttemptResult,
  type M4aDispatchResult,
  type M4aDispatchStepOutput,
  type M4aPlanningFactsSource,
  type M4aReceiverPort,
} from '@swellwright/steps';

import { createM4aAdapters, type M4aAdapters } from './m4a-adapters.js';
import { createM4aDecisions, type M4aDecisions, type M4aDecisionsStore } from './m4a-decisions.js';
import {
  m4aExecutionFacts,
  m4aIsBindingInstallation,
  type M4aInstallationSource,
} from './m4a-execution-facts.js';
import type { M4aScopeSettleInput, M4aSendScope } from './m4a-sender-adapter.js';

/** The store an execution is composed over: the orchestration and the records' own commits of the send. */
export type M4aExecutionStore = Pick<
  M4aOrchestrationStore,
  | 'claimNextM4a'
  | 'reserveForExecution'
  | 'readExecution'
  | 'settle'
  | 'recordHeldObservation'
  | 'recordRevocationAck'
  | 'readLost'
  | 'recordNoEffectEvidence'
> &
  Pick<M4aExecutionRecords, 'claimDispatch' | 'abandonDispatch' | 'recordSendResult'> &
  Pick<
    M4aRecordReads,
    'getObservation' | 'getAttempt' | 'getRequest' | 'getRevocation' | 'getEvidence'
  >;

/** The holder writes of the run store the executor makes, and its read of the steps. */
export type M4aExecutionRuns = Pick<
  RunStore,
  'acquireLocks' | 'renewLease' | 'getSteps' | 'beginStep' | 'checkpointStep'
>;

export interface M4aExecutionDeps {
  /** The closed receiver port of the build (`m4aReceiverFor`): the disabled one composes nothing. */
  readonly receiver: M4aReceiverPort;
  readonly store: M4aExecutionStore;
  readonly runs: M4aExecutionRuns;
  /** The installation of the lab target as the control plane holds it now. */
  readonly installation: M4aInstallationSource;
  /** The stored planning snapshot, the source the planner reads. */
  readonly evidence: M4aPlanningFactsSource;
  /** The control plane's trusted clock (the clock of the stores). */
  readonly clock: () => number;
  /** How often a call renews the lease of its run. */
  readonly renewIntervalMs: number;
  /** Renew the lease on a timer while a call works. Default `true`. */
  readonly heartbeat?: boolean;
  /** A local monotonic clock in milliseconds for the send's last proof of its hold. Default `performance.now`. */
  readonly monotonic?: () => number;
}

/** What the executor reaches of the orchestration and the run store: no writer of the send, no settlement. */
export interface M4aExecutorPorts {
  readonly orchestration: Pick<
    M4aOrchestrationStore,
    'claimNextM4a' | 'reserveForExecution' | 'readExecution'
  >;
  /** The read of an attempt by its ID: a settlement whose commit is unknown is read back by it. */
  readonly reads: Pick<M4aRecordReads, 'getAttempt'>;
  readonly runs: M4aExecutionRuns;
}

/** The narrow ports of one composition: the executor's, the send scope's and the look's, each bound once. */
export interface M4aExecutionPorts {
  readonly executor: M4aExecutorPorts;
  readonly records: Pick<
    M4aExecutionRecords,
    'claimDispatch' | 'abandonDispatch' | 'recordSendResult'
  >;
  readonly orchestration: Pick<M4aOrchestrationStore, 'settle' | 'recordHeldObservation'>;
  readonly reads: Pick<M4aRecordReads, 'getObservation'>;
  readonly facts: Pick<M4aOrchestrationStore, 'readExecution'>;
  /**
   * The decisions' own: the writer of a receiver's acknowledgement of a revocation (slice 4c.1), an owner's read of a lost
   * attempt and the writer of the evidence of no effect of it (slice 4c.2), and their reads.
   */
  readonly decisions: M4aDecisionsStore;
}

/**
 * Splits the store into the narrow ports of one composition: functions bound here, so whoever holds one of them holds
 * nothing else of the store. The executor's ports have no `claimDispatch`, `abandonDispatch`, `recordSendResult`,
 * `settle` or observation writer: those reach only the send scope and the look.
 */
export function m4aExecutionPorts(
  store: M4aExecutionStore,
  runs: M4aExecutionRuns,
): M4aExecutionPorts {
  return Object.freeze({
    executor: Object.freeze({
      orchestration: Object.freeze({
        claimNextM4a: (input) => store.claimNextM4a(input),
        reserveForExecution: (input) => store.reserveForExecution(input),
        readExecution: (input) => store.readExecution(input),
      } satisfies M4aExecutorPorts['orchestration']),
      reads: Object.freeze({
        getAttempt: (attemptId) => store.getAttempt(attemptId),
      } satisfies M4aExecutorPorts['reads']),
      runs: Object.freeze({
        acquireLocks: (claim, input) => runs.acquireLocks(claim, input),
        renewLease: (claim, input) => runs.renewLease(claim, input),
        getSteps: (runId) => runs.getSteps(runId),
        beginStep: (claim, index, input) => runs.beginStep(claim, index, input),
        checkpointStep: (claim, index, input) => runs.checkpointStep(claim, index, input),
      } satisfies M4aExecutionRuns),
    }),
    records: Object.freeze({
      claimDispatch: (request) => store.claimDispatch(request),
      abandonDispatch: (request) => store.abandonDispatch(request),
      recordSendResult: (request) => store.recordSendResult(request),
    } satisfies M4aExecutionPorts['records']),
    orchestration: Object.freeze({
      settle: (input) => store.settle(input),
      recordHeldObservation: (input) => store.recordHeldObservation(input),
    } satisfies M4aExecutionPorts['orchestration']),
    reads: Object.freeze({
      getObservation: (observationId) => store.getObservation(observationId),
    } satisfies M4aExecutionPorts['reads']),
    facts: Object.freeze({
      readExecution: (input) => store.readExecution(input),
    } satisfies M4aExecutionPorts['facts']),
    decisions: Object.freeze({
      recordRevocationAck: (input) => store.recordRevocationAck(input),
      readLost: (input) => store.readLost(input),
      recordNoEffectEvidence: (input) => store.recordNoEffectEvidence(input),
      getRequest: (runId) => store.getRequest(runId),
      getRevocation: (approvalId) => store.getRevocation(approvalId),
      getEvidence: (evidenceId) => store.getEvidence(evidenceId),
      getObservation: (observationId) => store.getObservation(observationId),
    } satisfies M4aExecutionPorts['decisions']),
  });
}

/**
 * A live composition of the executor: its port, until it is closed, and the decisions it carries to its receiver
 * (slice 4c.1, `m4a-decisions.ts`). The worker is given the port; `advanceRevoke` is the composition's own.
 */
export interface M4aExecution extends M4aExecutionPort, M4aDecisions {
  /**
   * Ends the composition: it claims nothing more. A call on its way is not stopped (the worker's stop does that); the
   * returned promise settles once none is left, and only then may another composition of the process be made.
   */
  close(): Promise<void>;
}

/** The one live composition of the process, or null: there is one lab installation. */
let live: object | null = null;
/**
 * The receiver authority of the process, from its first composition on: kept after `close`, so that a delivery queued
 * in it is never left behind by revocations made at another one. Only the same receiver may be composed again.
 */
let authority: M4aReceiverPort | null = null;

/**
 * The one composition of the M4a executor (see the head of this file). `null` when execution stays disabled: the build
 * is disabled (its receiver is the disabled one), a composition of this process is live, whatever it was given, or the
 * receiver is not the one the process was first composed with.
 */
export function createM4aExecution(deps: M4aExecutionDeps): M4aExecution | null {
  // Read once, here: the caller's object of dependencies is not consulted again.
  const { receiver, store, runs, installation, evidence, clock, monotonic } = deps;
  const renewIntervalMs = deps.renewIntervalMs;
  const heartbeat = deps.heartbeat ?? true;
  if (
    receiver.mode !== 'emulator' ||
    live !== null ||
    (authority !== null && authority !== receiver)
  ) {
    return null;
  }
  const self = {};
  live = self;
  authority = receiver;
  const ports = m4aExecutionPorts(store, runs);
  const adapters = createM4aAdapters({
    receiver,
    facts: m4aExecutionFacts({ store: ports.facts, installation, evidence }),
    records: ports.records,
    orchestration: ports.orchestration,
    reads: ports.reads,
    clock,
    ...(monotonic === undefined ? {} : { monotonic }),
  });
  const executor = createM4aExecutor({
    ...ports.executor,
    adapters,
    installation,
    clock,
    renewIntervalMs,
    heartbeat,
  });
  let open = true;
  let active = 0;
  const idle: (() => void)[] = [];
  // The same receiver, store and installation as the executor's: a closed composition asks and writes nothing more.
  const decisions = createM4aDecisions({
    receiver,
    store: ports.decisions,
    installation,
    clock,
    stopped: () => !open,
  });
  // The process's one composition is given up only once it is closed AND none of its calls is on its way.
  const release = (): void => {
    if (open || active > 0) {
      return;
    }
    if (live === self) {
      live = null;
    }
    for (const done of idle.splice(0)) {
      done();
    }
  };
  return Object.freeze({
    async tryRunM4a(worker: M4aWorkerClaim, life: WorkerExecutionScope) {
      if (!open) {
        return null;
      }
      active += 1;
      try {
        return await executor.tryRunM4a(worker, life);
      } finally {
        active -= 1;
        release();
      }
    },
    async advanceRevoke(runId: string) {
      if (!open) {
        return { kind: 'stopped' } as const;
      }
      active += 1;
      try {
        return await decisions.advanceRevoke(runId);
      } finally {
        active -= 1;
        release();
      }
    },
    async prepareNoEffect(runId: string, authority: M4aAuthority) {
      if (!open) {
        return { kind: 'stopped' } as const;
      }
      active += 1;
      try {
        return await decisions.prepareNoEffect(runId, authority);
      } finally {
        active -= 1;
        release();
      }
    },
    close(): Promise<void> {
      open = false;
      const drained = new Promise<void>((resolve) => idle.push(resolve));
      release();
      return drained;
    },
  });
}

/**
 * TESTS ONLY: forgets the process's composition and its receiver authority, as a fresh process would start. A test that
 * composes with another receiver calls it after closing its compositions; `m4a-trusted-sources.test.ts` refuses it in
 * any source that is not a test.
 */
export function m4aResetExecutionForTests(): void {
  live = null;
  authority = null;
}

/** Why a call let go of its run without settling it: the run is left to its lease, and the next holder goes on. */
export const M4A_LET_GO = [
  'hold_lost',
  'reservation_unknown',
  'send_unknown',
  'send_result_unknown',
  'checkpoint_unknown',
  'verification_unavailable',
  'settlement_refused',
  'settlement_unknown',
  'state_unexpected',
] as const;
export type M4aLetGo = (typeof M4A_LET_GO)[number];

/** How often a call writes the same settlement again after an unknown acknowledgement (an identical replay). */
export const M4A_SETTLE_RETRIES = 2;

/**
 * How long after the claim of the send, on the store's clock, a run may still be left for a new look: past it an attempt
 * that gets no proof in a call is `lost` (the window of evidence of the contract).
 */
const EVIDENCE_WINDOW_MS = M4A_EVIDENCE_MAX_AGE_SECONDS * 1000;

/** How often a call waits (2 ms each) for the trusted clock to pass the claim of the send before its look. */
const M4A_CLOCK_WAITS = 5;

interface M4aExecutorDeps extends M4aExecutorPorts {
  readonly adapters: M4aAdapters;
  /** Read once more immediately before a positive or partial settlement: its identity must still be the binding's. */
  readonly installation: M4aInstallationSource;
  readonly clock: () => number;
  readonly renewIntervalMs: number;
  readonly heartbeat: boolean;
}

function createM4aExecutor(deps: M4aExecutorDeps): M4aExecutionPort {
  return Object.freeze({
    async tryRunM4a(
      worker: M4aWorkerClaim,
      life: WorkerExecutionScope,
    ): Promise<RunOutcome | null> {
      // Copied before anything is awaited: only the worker's name and the lease, nothing else of its object.
      const workerId = worker.workerId;
      const leaseMs = worker.leaseMs;
      if (life.signal.aborted) {
        return null;
      }
      const got = await life.call(() => deps.orchestration.claimNextM4a({ workerId, leaseMs }));
      if (got === null) {
        return null;
      }
      if (got.kind === 'cancelled') {
        return { kind: 'cancelled', runId: got.run.id };
      }
      const claim: Claim = Object.freeze({
        runId: got.claimed.claim.runId,
        workerId: got.claimed.claim.workerId,
        fence: got.claimed.claim.fence,
      });
      return new M4aCall(deps, claim, leaseMs, life).run();
    },
  });
}

/** A call's own error: the run is left to its lease for this reason, and nothing more is written. */
class LetGo extends Error {
  constructor(readonly reason: M4aLetGo) {
    super(`The M4a executor let go of its run: ${reason}.`);
    this.name = 'LetGo';
  }
}

/** The call was stopped (the worker's stop or the loss of its fence): nothing more is written. */
class Stopped extends Error {
  constructor() {
    super('The M4a executor was stopped.');
    this.name = 'Stopped';
  }
}

/** A store call whose outcome is unknown: it may have committed. A refusal of the store is definite. */
const commitUnknown = (error: unknown): boolean =>
  error instanceof M4aCommitUnknownError || !(error instanceof StoreError);

/** The direction of a run's request, with the keys of its send step and of its verification. */
const SEND_KEY = { apply: M4A_STEP_KEYS.create, rollback: M4A_STEP_KEYS.remove } as const;
const PURPOSE = { apply: 'verify_apply', rollback: 'verify_rollback' } as const;

/** What a look of a call answers. */
type M4aVerification = Awaited<ReturnType<M4aAdapters['verifyAndRecord']>>;

/** The places of the send step and of the verification in the stored plan of the run. */
interface Places {
  readonly send: number;
  readonly verify: number;
}

/** One call of the executor on one claim: everything it holds ends with it. */
class M4aCall {
  private readonly runId: string;
  /** Aborted when the hold of the call is lost (a renewal refused): tied to the worker's stop in `signal`. */
  private readonly fence = new AbortController();
  private readonly signal: AbortSignal;
  private timer: ReturnType<typeof setInterval> | null = null;
  private beat: Promise<void> = Promise.resolve();

  constructor(
    private readonly deps: M4aExecutorDeps,
    private readonly claim: Claim,
    private readonly leaseMs: number,
    private readonly life: WorkerExecutionScope,
  ) {
    this.runId = claim.runId;
    this.signal = AbortSignal.any([life.signal, this.fence.signal]);
  }

  async run(): Promise<RunOutcome> {
    this.startHeartbeat();
    try {
      return await this.execute();
    } catch (error) {
      // The loss of the hold first: a stop that the lost fence caused is that loss, not the worker's stop.
      if (error instanceof FenceLostError || this.fence.signal.aborted) {
        return { kind: 'lost', runId: this.runId, reason: 'hold_lost' };
      }
      if (error instanceof Stopped || this.life.signal.aborted) {
        return { kind: 'stopped', runId: this.runId };
      }
      if (error instanceof LetGo) {
        return { kind: 'lost', runId: this.runId, reason: error.reason };
      }
      // Anything else is the loop's to report: the run is not failed, its lease runs out.
      throw error;
    } finally {
      await this.stopHeartbeat();
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // The calls of the call.

  private stopped(): boolean {
    return this.signal.aborted;
  }

  /** One store call, made only while the call is not stopped, through the worker (refused once it is halted). */
  private async call<T>(work: () => Promise<T>): Promise<T> {
    if (this.stopped()) {
      throw new Stopped();
    }
    return this.life.call(work);
  }

  /** The worker's tracked call alone (refused once it is halted): for the send's and the look's own store calls. */
  private readonly track = <T>(work: () => Promise<T>): Promise<T> => this.life.call(work);

  private read(): Promise<M4aExecutionRead> {
    return this.call(() => this.deps.orchestration.readExecution({ claim: this.claim }));
  }

  private steps(): Promise<readonly StepRecord[]> {
    return this.call(() => this.deps.runs.getSteps(this.runId));
  }

  /**
   * Whether the trusted clock is past `at`, waiting a few milliseconds at most for it (a real clock moves within one; a
   * fake one that stands still is not waited on longer). A stop ends the wait.
   */
  private async clockPast(at: number): Promise<boolean> {
    for (let turn = 0; turn < M4A_CLOCK_WAITS; turn += 1) {
      if (this.stopped()) {
        throw new Stopped();
      }
      if (this.deps.clock() > at) {
        return true;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    }
    return this.deps.clock() > at;
  }

  /** Renews the lease while the call works; a refused renewal is the loss of the hold, and stops the call. */
  private startHeartbeat(): void {
    if (!this.deps.heartbeat) {
      return;
    }
    const tick = (): void => {
      this.beat = this.beat.then(async () => {
        // After a stop the lease is left to run out: renewing it would keep the next holder from the run.
        if (this.stopped()) {
          return;
        }
        try {
          await this.life.call(() =>
            this.deps.runs.renewLease(this.claim, {
              now: this.deps.clock(),
              leaseMs: this.leaseMs,
            }),
          );
        } catch (error) {
          if (error instanceof FenceLostError) {
            this.fence.abort(error);
          }
        }
      });
    };
    this.timer = setInterval(tick, this.deps.renewIntervalMs);
    this.timer.unref();
  }

  private async stopHeartbeat(): Promise<void> {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.beat;
  }

  // -------------------------------------------------------------------------------------------------------------
  // The run.

  private async execute(): Promise<RunOutcome> {
    const locks = await this.call(() =>
      this.deps.runs.acquireLocks(this.claim, { now: this.deps.clock(), ttlMs: this.leaseMs }),
    );
    if (!locks.ok) {
      // Nothing is reserved while a resource is another run's: the lease is left to run out, the run is not put back.
      return { kind: 'waiting', runId: this.runId, reason: locks.reason };
    }
    let reservation: Awaited<ReturnType<M4aExecutorPorts['orchestration']['reserveForExecution']>>;
    try {
      reservation = await this.call(() =>
        this.deps.orchestration.reserveForExecution({ claim: this.claim, actor: null }),
      );
    } catch (error) {
      if (commitUnknown(error) && !(error instanceof FenceLostError)) {
        // Nothing is sent on an unknown reservation: the next holder reads the original back by its ID.
        throw new LetGo('reservation_unknown');
      }
      throw error;
    }
    if (reservation.kind === 'cancelled') {
      return { kind: 'cancelled', runId: this.runId };
    }
    if (reservation.kind === 'approval_unusable') {
      return { kind: 'failed', runId: this.runId };
    }
    const read = await this.read();
    const attempt = read.attempt;
    if (attempt?.attemptId !== read.request.attemptId || attempt.outcome !== null) {
      throw new LetGo('state_unexpected');
    }
    const places = placesOf(read);
    const steps = await this.steps();
    const send = steps[places.send];
    if (send === undefined || steps[places.verify] === undefined) {
      throw new LetGo('state_unexpected');
    }
    const dispatch = attempt.dispatch;
    if (dispatch === null) {
      // A send step begun earlier and never claimed is never begun again: only an abandonment closes its attempt.
      return send.state === 'pending'
        ? this.firstSend(read, places)
        : this.abandonInterrupted(read, places);
    }
    if (dispatch.kind === 'abandoned') {
      const closing = this.scope(read);
      try {
        return await this.settleAbandoned(closing, places, 'm4a_admission_refused');
      } finally {
        closing.close();
      }
    }
    if (dispatch.fence === this.claim.fence) {
      // A claim on the fence this call was just given is no claim of this call: it settles nothing.
      throw new LetGo('state_unexpected');
    }
    // A takeover after a claim of the send: this call sends nothing and records no result; it reads the one the winner
    // recorded, if any.
    const scope = this.scope(read);
    try {
      return await this.fromStoredResult(scope, read, places);
    } finally {
      scope.close();
    }
  }

  private scope(read: M4aExecutionRead): M4aSendScope {
    return this.deps.adapters.openSendScope(this.claim, {
      attemptId: read.request.attemptId,
      envelopeHash: read.request.plan.binding.envelopeHash,
    });
  }

  /** The first send of a reserved attempt: the intent, then the send step once, through the scope of this call. */
  private async firstSend(read: M4aExecutionRead, places: Places): Promise<RunOutcome> {
    await this.call(() =>
      this.deps.runs.beginStep(this.claim, places.send, { now: this.deps.clock() }),
    );
    const scope = this.scope(read);
    try {
      if (this.stopped()) {
        throw new Stopped();
      }
      let output: M4aDispatchStepOutput;
      try {
        output = await scope.dispatch({ signal: this.signal, call: this.track });
      } catch (error) {
        if (this.stopped()) {
          throw new Stopped();
        }
        throw error;
      }
      if (this.stopped()) {
        // Whatever the step did, nothing more is written: the next holder goes on from the store.
        throw new Stopped();
      }
      switch (output.dispatch) {
        case 'sent':
          return await this.afterOwnSend(scope, places);
        case 'abandoned':
          return await this.settleAbandoned(
            scope,
            places,
            output.senderRefusal?.code ?? 'm4a_admission_refused',
          );
        default: {
          // This call sent nothing; what the store holds now says whether anything closed the attempt.
          const again = await this.read();
          if (again.attempt?.dispatch?.kind === 'abandoned') {
            return await this.settleAbandoned(scope, places, 'm4a_admission_refused');
          }
          // Not claimed: guard held, only an abandonment may close it (by the next holder). Claimed without this call's
          // token: no settlement, and the winner's lease is not taken.
          throw new LetGo('send_unknown');
        }
      }
    } finally {
      scope.close();
    }
  }

  /** A begun send step with no claim, taken over: closed without a send, never sent. */
  private async abandonInterrupted(read: M4aExecutionRead, places: Places): Promise<RunOutcome> {
    const scope = this.scope(read);
    try {
      let closed: Awaited<ReturnType<M4aSendScope['abandon']>> | null = null;
      try {
        closed = await this.call(() => scope.abandon());
      } catch (error) {
        if (error instanceof FenceLostError || error instanceof Stopped) {
          throw error;
        }
      }
      if (closed?.kind !== 'abandoned') {
        // Refused or unknown: only what the store holds says whether the attempt is closed (read back by its ID).
        const again = await this.read();
        if (again.attempt?.dispatch?.kind !== 'abandoned') {
          throw new LetGo('send_unknown');
        }
      }
      return await this.settleAbandoned(scope, places, 'm4a_admission_refused');
    } finally {
      scope.close();
    }
  }

  /** The winner of the claim after its send: the result counts only once the store holds it. */
  private async afterOwnSend(scope: M4aSendScope, places: Places): Promise<RunOutcome> {
    let read = await this.read();
    for (let turn = 0; read.attempt?.sendResult == null && turn < 3; turn += 1) {
      let retried: Awaited<ReturnType<M4aSendScope['retryRecord']>> | null = null;
      try {
        retried = await this.call(() => scope.retryRecord());
      } catch (error) {
        if (error instanceof FenceLostError || error instanceof Stopped) {
          throw error;
        }
      }
      read = await this.read();
      if (retried !== null && retried.kind !== 'recorded' && read.attempt?.sendResult == null) {
        break;
      }
    }
    if (read.attempt?.sendResult == null) {
      // Nobody can say what the send did: no settlement on this fence (it would need the record), and the lease is
      // left to run out; the next holder records `lost`.
      throw new LetGo('send_result_unknown');
    }
    return this.fromStoredResult(scope, read, places);
  }

  /** What the stored send result says: a recorded refusal, a terminal answer to verify, or nothing (lost). */
  private async fromStoredResult(
    scope: M4aSendScope,
    read: M4aExecutionRead,
    places: Places,
  ): Promise<RunOutcome> {
    const attempt = read.attempt;
    if (attempt === null) {
      throw new LetGo('state_unexpected');
    }
    const { binding } = read.request.plan;
    const direction = read.request.direction;
    const stored = attempt.sendResult;
    const answer = stored === null ? null : storedAnswer(stored.answer);
    const result = classifyM4aAnswer(answer, binding, direction);
    if (stored === null || answer === null || result.kind === 'unknown') {
      return this.settle(scope, lost(attempt.attemptId, result));
    }
    if (result.kind === 'refused') {
      const steps = await this.steps();
      return this.settle(
        scope,
        {
          attemptId: attempt.attemptId,
          outcome: 'failed',
          failure: 'definite_rejection',
          uncertainty: null,
          unverified: [],
          verifiedByObservationId: null,
          terminal: null,
          confirmation: answer as unknown as NonNullable<NewM4aOutcome['confirmation']>,
        },
        steps[places.send]?.state === 'running'
          ? { index: places.send, code: result.refusal.code }
          : undefined,
      );
    }
    // A terminal answer: the send step gets its checkpoint from the stored result (never from a step output, and never
    // begun again), then the slot is looked at anew.
    await this.checkpointSend(read, places, answer, result);
    return this.verify(scope, read, places, answer);
  }

  private async checkpointSend(
    read: M4aExecutionRead,
    places: Places,
    answer: M4aDispatchResult,
    result: M4aAttemptResult,
  ): Promise<void> {
    const steps = await this.steps();
    const state = steps[places.send]?.state;
    if (state === 'succeeded') {
      return;
    }
    if (state !== 'running') {
      throw new LetGo('state_unexpected');
    }
    const output: M4aDispatchStepOutput = {
      attemptId: read.request.attemptId,
      dispatch: 'sent',
      senderRefusal: null,
      answer,
      result,
    };
    await this.checkpoint(places.send, output);
  }

  /** A checkpoint whose acknowledgement may be lost: read back, never guessed. */
  private async checkpoint(index: number, output: JsonValue): Promise<void> {
    try {
      await this.call(() =>
        this.deps.runs.checkpointStep(this.claim, index, {
          now: this.deps.clock(),
          output,
          undo: [],
        }),
      );
    } catch (error) {
      if (error instanceof FenceLostError || error instanceof Stopped || !commitUnknown(error)) {
        throw error;
      }
      const steps = await this.steps();
      if (steps[index]?.state !== 'succeeded') {
        throw new LetGo('checkpoint_unknown');
      }
    }
  }

  /**
   * A new look, made by this call, and the outcome it shows. Without a recorded look of this call nothing positive is
   * settled: an installation whose identity left the binding's can never be verified, so the attempt is `lost` (guard
   * held); any other failure leaves the run for a new look, until the send is older than the window of evidence on the
   * store's clock, when an attempt that still got no proof in this call is `lost` as well. The look is always tried first.
   */
  private async verify(
    scope: M4aSendScope,
    read: M4aExecutionRead,
    places: Places,
    answer: M4aDispatchResult,
  ): Promise<RunOutcome> {
    const direction = read.request.direction;
    const attemptId = read.request.attemptId;
    const dispatch = read.attempt?.dispatch;
    if (dispatch?.kind !== 'claimed') {
      throw new LetGo('state_unexpected');
    }
    let steps = await this.steps();
    if (steps[places.verify]?.state === 'pending') {
      await this.call(() =>
        this.deps.runs.beginStep(this.claim, places.verify, { now: this.deps.clock() }),
      );
      steps = await this.steps();
    }
    const look = await this.look(attemptId, PURPOSE[direction], dispatch.at);
    if (look?.kind === 'recorded') {
      const seen = look.observation;
      if (steps[places.verify]?.state === 'running') {
        await this.checkpoint(places.verify, { observationId: seen.observationId });
      } else if (steps[places.verify]?.state !== 'succeeded') {
        throw new LetGo('state_unexpected');
      }
      const { outcome, basis } = outcomeOf(attemptId, direction, answer, seen);
      try {
        // Not lost: the identity of the installation is read again before every write of the settlement.
        return await this.settle(
          scope,
          outcome,
          undefined,
          basis,
          outcome.outcome === 'lost' ? undefined : read.request.plan,
        );
      } catch (error) {
        // A positive settlement the store refused on this look (a newer look, or one no longer current), or one whose
        // last read of the installation failed, is no proof: the run is left for a new look, or `lost` past the window,
        // as when the look failed.
        if (
          !(error instanceof LetGo) ||
          (error.reason !== 'settlement_refused' && error.reason !== 'verification_unavailable') ||
          outcome.outcome === 'lost'
        ) {
          throw error;
        }
      }
    } else if (look?.kind === 'not_current' && look.cause === 'identity') {
      return this.settle(scope, lostOf(attemptId, 'effect'));
    }
    const now = (await this.read()).now;
    if (now - dispatch.at > EVIDENCE_WINDOW_MS) {
      return this.settle(scope, lostOf(attemptId, 'effect'));
    }
    throw new LetGo('verification_unavailable');
  }

  /**
   * The look of this call, or null when it failed or could not be asked: evidence is asked strictly after the claim of
   * the send on the control plane's clock (a look in the same millisecond could have been made before it, so it is waited
   * for briefly). Its store calls go through the worker's tracked call, and it stops with the call.
   */
  private async look(
    attemptId: string,
    purpose: (typeof PURPOSE)[keyof typeof PURPOSE],
    claimedAt: number,
  ): Promise<M4aVerification | null> {
    if (!(await this.clockPast(claimedAt))) {
      return null;
    }
    let look: M4aVerification;
    try {
      look = await this.deps.adapters.verifyAndRecord(
        this.claim,
        { attemptId, purpose },
        { signal: this.signal, call: this.track },
      );
    } catch (error) {
      if (error instanceof FenceLostError || this.stopped()) {
        throw this.stopped() && !(error instanceof FenceLostError) ? new Stopped() : error;
      }
      return null;
    }
    if (this.stopped()) {
      // A look that was written before the stop stays a look; nothing is settled on it by this call.
      throw new Stopped();
    }
    return look;
  }

  /** The attempt closed without a send: failed, and cancelled when a person asked for it. */
  private async settleAbandoned(
    scope: M4aSendScope,
    places: Places,
    code: NonNullable<M4aScopeSettleInput['failedStep']>['code'],
  ): Promise<RunOutcome> {
    const read = await this.read();
    const steps = await this.steps();
    const attemptId = read.request.attemptId;
    return this.settle(
      scope,
      {
        attemptId,
        outcome: 'failed',
        failure:
          read.run.cancelRequestedAt === null ? 'definite_rejection' : 'cancelled_before_send',
        uncertainty: null,
        unverified: [],
        verifiedByObservationId: null,
        terminal: null,
        confirmation: null,
      },
      steps[places.send]?.state === 'running' ? { index: places.send, code } : undefined,
    );
  }

  /**
   * The settlement through the scope of the call (its token on the fence of its claim, none after a takeover). An unknown
   * acknowledgement is answered by the identical settlement again, which the store replays; a refusal is definite.
   *
   * With `bound` (a positive or partial outcome), the identity of the installation is read again immediately before
   * EVERY write: one that left the binding's verifies nothing. Before the first write that is `lost`; after an unknown
   * commit the attempt is read back by its ID first (a recorded outcome stands, before the installation is read), and
   * only an attempt with no outcome is checked and, on a changed identity, settled `lost` (guard held).
   * A failed read of the installation is `verification_unavailable`. This is a check before the transaction, not inside
   * it (ADR 0057, Delivery).
   */
  private async settle(
    scope: M4aSendScope,
    outcome: NewM4aOutcome,
    failedStep?: M4aScopeSettleInput['failedStep'],
    basisObservationId?: string,
    bound?: M4aExecutionRead['request']['plan'],
  ): Promise<RunOutcome> {
    const input: M4aScopeSettleInput = {
      outcome,
      ...(failedStep === undefined ? {} : { failedStep }),
      ...(basisObservationId === undefined ? {} : { basisObservationId }),
    };
    for (let turn = 0; ; turn += 1) {
      if (bound !== undefined && turn > 0) {
        // After an unknown acknowledgement the attempt is read back by its ID FIRST: a recorded outcome stands.
        let back: Awaited<ReturnType<M4aExecutorPorts['reads']['getAttempt']>>;
        try {
          back = await this.call(() => this.deps.reads.getAttempt(outcome.attemptId));
        } catch (error) {
          if (error instanceof Stopped) {
            throw error;
          }
          throw new LetGo('settlement_unknown');
        }
        if (back?.outcome != null) {
          return settledAs(this.runId, back.outcome.outcome);
        }
      }
      // Only before writing (again): the installation must still be the binding's.
      if (bound !== undefined && !(await this.isBindingInstallation(bound))) {
        return this.settle(scope, lostOf(outcome.attemptId, 'effect'));
      }
      let written: M4aSettleWrite;
      try {
        written = await this.call(() => scope.settle(input));
      } catch (error) {
        if (error instanceof FenceLostError || error instanceof Stopped) {
          throw error;
        }
        if (!commitUnknown(error)) {
          throw new LetGo('settlement_refused');
        }
        if (turn >= M4A_SETTLE_RETRIES) {
          throw new LetGo('settlement_unknown');
        }
        continue;
      }
      return outcomeOfRun(this.runId, written);
    }
  }

  /** The identity of the installation now is the plan's binding; a read that fails is no proof, a stop is a stop. */
  private async isBindingInstallation(plan: M4aExecutionRead['request']['plan']): Promise<boolean> {
    let installed: Awaited<ReturnType<M4aInstallationSource['current']>>;
    try {
      installed = await this.call(() => this.deps.installation.current());
    } catch (error) {
      if (error instanceof FenceLostError || error instanceof Stopped || this.stopped()) {
        throw error instanceof FenceLostError || error instanceof Stopped ? error : new Stopped();
      }
      throw new LetGo('verification_unavailable');
    }
    return m4aIsBindingInstallation(plan, installed);
  }
}

/** The worker's outcome of an attempt read back with its outcome recorded. */
function settledAs(runId: string, outcome: NewM4aOutcome['outcome']): RunOutcome {
  switch (outcome) {
    case 'succeeded':
    case 'rolled_back':
    case 'rollback_partial':
      return { kind: outcome, runId };
    case 'lost':
      return { kind: 'awaiting_input', runId, reason: M4A_LOST_WAITING };
    default:
      return { kind: 'lost', runId, reason: 'state_unexpected' };
  }
}

/** The places of the send step and of the verification in the stored plan of the run: exactly one of each. */
function placesOf(read: M4aExecutionRead): Places {
  const direction = read.request.direction;
  const of = (key: string): number => {
    const found = read.run.plan.steps.filter((step) => step.key === key);
    const [step] = found;
    if (found.length !== 1 || step === undefined) {
      throw new LetGo('state_unexpected');
    }
    return step.index;
  };
  return { send: of(SEND_KEY[direction]), verify: of(M4A_STEP_KEYS.observe) };
}

/** The stored answer, read with the contract's schema of the receiver's answer; anything else is no answer. */
function storedAnswer(value: JsonValue): M4aDispatchResult | null {
  if (value === null) {
    return null;
  }
  const parsed = M4aDispatchResultSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** A lost attempt: what is uncertain, and nothing else; its guard stays held. */
const lostOf = (
  attemptId: string,
  uncertainty: NonNullable<NewM4aOutcome['uncertainty']>,
): NewM4aOutcome => ({
  attemptId,
  outcome: 'lost',
  failure: null,
  uncertainty,
  unverified: [],
  verifiedByObservationId: null,
  terminal: null,
  confirmation: null,
});

const lost = (attemptId: string, result: M4aAttemptResult): NewM4aOutcome =>
  lostOf(attemptId, result.kind === 'unknown' ? result.uncertainty : 'admission');

/**
 * What a fresh look shows after a terminal answer (ADR 0057, "Results and recovery"): a create is `succeeded` when the
 * slot holds its marker with no late writer; a remove is `rolled_back` when the slot is empty and nothing else changed,
 * `rollback_partial` when its writer is proven to have ended and a postcondition is open (exactly what
 * `m4aPartialUnverified` says of this look, which the settlement names as its basis), and `lost` when the end of the
 * writer is not proven. Anything else is `lost`, with the guard held.
 */
function outcomeOf(
  attemptId: string,
  direction: M4aPlan['direction'],
  answer: M4aDispatchResult,
  seen: M4aObservationRecord,
): { readonly outcome: NewM4aOutcome; readonly basis?: string } {
  const terminal = answer as unknown as NonNullable<NewM4aOutcome['terminal']>;
  const writerEnded = seen.noLateWriter === 'proven' && seen.ledger === 'consistent';
  const verified = (outcome: 'succeeded' | 'rolled_back'): NewM4aOutcome => ({
    attemptId,
    outcome,
    failure: null,
    uncertainty: null,
    unverified: [],
    verifiedByObservationId: seen.observationId,
    terminal,
    confirmation: null,
  });
  if (direction === 'apply') {
    return writerEnded && seen.slot === 'present_owned' && seen.ownerAttemptId === attemptId
      ? { outcome: verified('succeeded') }
      : { outcome: lostOf(attemptId, 'effect') };
  }
  if (!writerEnded) {
    return { outcome: lostOf(attemptId, 'writer_termination') };
  }
  const unverified = m4aPartialUnverified(seen);
  if (unverified.length === 0) {
    return { outcome: verified('rolled_back') };
  }
  return {
    outcome: {
      attemptId,
      outcome: 'rollback_partial',
      failure: null,
      uncertainty: null,
      unverified,
      verifiedByObservationId: null,
      terminal,
      confirmation: null,
    },
    basis: seen.observationId,
  };
}

/** The worker's outcome of a settled run, from the state the store moved it to. */
function outcomeOfRun(runId: string, written: M4aSettleWrite): RunOutcome {
  const state = written.run.state;
  switch (state) {
    case 'succeeded':
    case 'failed':
    case 'cancelled':
    case 'rolled_back':
    case 'rollback_partial':
      return { kind: state, runId };
    case 'awaiting_input':
      return { kind: 'awaiting_input', runId, reason: M4A_LOST_WAITING };
    default:
      // A replay read back a run that another holder moves on: nothing more for this call.
      return { kind: 'lost', runId, reason: 'state_unexpected' };
  }
}
