// The run store in memory: the reference for what every store must do (ADR 0048), and the one the golden and the fault tests
// of the loop run on. It is the same port with the same rules as the store over PostgreSQL, and both are held to them by
// `testing/store-contract.ts`.
//
// Every operation checks everything first and changes the tables at the end, with no `await` between, so an operation is
// either done whole or not at all, as a transaction is. Operations wait their turn in the queue of the database in memory
// (`MemoryEngineDatabase`), which an M4a store can share: a write of the M4a store, which awaits its auditor, never sees
// an operation of the run store happen in the middle of it.

import { isClaimable } from './lease.js';
import {
  MAX_ERROR_CODE,
  MAX_ERROR_MESSAGE,
  MAX_WAITING,
  assertIdentifier,
  assertStorableCheckpoint,
  cleanText,
  storableJson,
} from './limits.js';
import { parseLockKey, planAcquisition, waitingReason, type HeldLock } from './locks.js';
import { planHash, type JsonValue } from './plan.js';
import type { MemoryM4aState } from './m4a/memory-store.js';
import type { M4aSessionRow } from './m4a/orchestration.js';
import {
  M4aGenericEntryError,
  isGenericEventAllowed,
  isM4aWorkflow,
  m4aDeferReason,
  m4aStepFailure,
  m4aHoldLost,
  type M4aGenericEntry,
} from './m4a/workflow.js';
import {
  genericTransition,
  holdsLease,
  isM4aOnlyEdge,
  runMachine,
  transition,
  type RunState,
} from './run-state.js';
import { remoteId, type UndoRecordDraft } from './step.js';
import { transitionStep } from './step-state.js';
import {
  FINISH_EVENTS,
  FenceLostError,
  LockLostError,
  NotFoundError,
  PERSON_EVENTS,
  StateConflictError,
  type Claim,
  type Claimed,
  type FinishEvent,
  type LockResult,
  type NewRun,
  type PersonEvent,
  type RunEventRow,
  type RunRecord,
  type RunStore,
  type StepRecord,
  type TimelineType,
  type UndoRecordRow,
} from './store.js';

const copy = <T>(value: T): T => structuredClone(value);

/** The tables of the run store in memory: what the rows of `runs`, `run_steps`, `undo_records`, `run_events` and `resource_locks` are in PostgreSQL. */
export interface MemoryRunTables {
  readonly runs: Map<string, RunRecord>;
  readonly steps: Map<string, StepRecord[]>;
  readonly undo: Map<string, UndoRecordRow[]>;
  readonly events: Map<string, RunEventRow[]>;
  readonly locks: Map<string, HeldLock>;
}

export const emptyRunTables = (): MemoryRunTables => ({
  runs: new Map(),
  steps: new Map(),
  undo: new Map(),
  events: new Map(),
  locks: new Map(),
});

/**
 * The database in memory: the tables of the run store, which an M4a store can share (ADR 0057, slice 4), and one queue
 * that every operation of every store over it waits its turn in, as the transactions over one database are serialised by
 * their locks. An operation of the run store changes the tables in place, with no `await` in the middle; a write of the
 * M4a store works on a staged copy of these tables and of its own records, and replaces both at once when it commits, so
 * the run, its records, its events and their audit change together or not at all.
 */
export class MemoryEngineDatabase {
  tables: MemoryRunTables = emptyRunTables();
  /**
   * The M4a records of every M4a store over this database (ADR 0057): one set, as the tables of one database are, so two
   * stores never keep two guards of one slot. Null until an M4a store first works on it.
   */
  m4a: MemoryM4aState | null = null;
  /**
   * The sessions and their users as an M4a transaction reads them (`M4aRunUnit.session`): a fake of the rows of the API
   * for tests, which set and revoke them directly.
   */
  readonly sessions = new Map<string, M4aSessionRow>();
  /**
   * The trusted clock of the database: what an M4a transaction and every write of a claim holder of an M4a run decide on
   * (a lease is live while it is later than this clock). The generic runs keep the time their callers give.
   */
  readonly clock: () => number;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: { readonly clock?: () => number } = {}) {
    this.clock = options.clock ?? Date.now;
  }

  /** Runs `work` after every operation queued before it, and before any queued after it. */
  serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }
}

export class MemoryRunStore implements RunStore {
  /** The run store's own database, or the one it shares with an M4a store. */
  constructor(readonly database: MemoryEngineDatabase = new MemoryEngineDatabase()) {}

  private get runs(): Map<string, RunRecord> {
    return this.database.tables.runs;
  }

  private get steps(): Map<string, StepRecord[]> {
    return this.database.tables.steps;
  }

  private get undo(): Map<string, UndoRecordRow[]> {
    return this.database.tables.undo;
  }

  private get events(): Map<string, RunEventRow[]> {
    return this.database.tables.events;
  }

  private get locks(): Map<string, HeldLock> {
    return this.database.tables.locks;
  }

  /**
   * Runs the operation in its turn, at once and whole, so nothing else can happen in the middle of it; a thrown error is
   * a rejected promise.
   */
  private op<T>(operation: () => T): Promise<T> {
    return this.database.serial(() => {
      try {
        return Promise.resolve(operation());
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** An M4a run moves only in the M4a transactions (ADR 0057): a generic entry point refuses it. */
  private refuseM4a(entry: M4aGenericEntry, run: RunRecord): void {
    if (isM4aWorkflow(run.workflowKey)) {
      throw new M4aGenericEntryError(entry, run.id);
    }
  }

  // Every operation copies what it was given when it is called, before it waits for its turn: a caller that changes an
  // object it gave changes nothing the operation checks or writes.

  createRun(given: NewRun): Promise<RunRecord> {
    const input = copy(given);
    return this.op(() => {
      if (isM4aWorkflow(input.plan.workflowKey)) {
        throw new M4aGenericEntryError('createRun', input.id);
      }
      if (this.runs.has(input.id)) {
        throw new StateConflictError(`The run ${input.id} exists already.`);
      }
      const run: RunRecord = {
        id: input.id,
        workflowKey: input.plan.workflowKey,
        params: copy(input.plan.params),
        plan: copy(input.plan),
        planHash: planHash(input.plan),
        state: 'planned',
        risk: input.risk,
        requestedBy: input.requestedBy,
        createdAt: input.now,
        startedAt: null,
        finishedAt: null,
        cancelRequestedAt: null,
        pauseRequestedAt: null,
        workerId: null,
        leaseExpiresAt: null,
        fence: 0,
        waiting: null,
        retryAfter: null,
      };
      const steps = input.plan.steps.map((step): StepRecord => ({
        runId: input.id,
        index: step.index,
        key: step.key,
        state: 'pending',
        attempt: 0,
        remoteId: remoteId(input.id, step.index),
        input: copy(step.input),
        output: null,
        errorCode: null,
        errorMessage: null,
        startedAt: null,
        finishedAt: null,
        retryApproved: false,
      }));
      this.runs.set(run.id, run);
      this.steps.set(run.id, steps);
      this.undo.set(run.id, []);
      this.events.set(run.id, []);
      this.emit(run.id, input.now, 'run.created', {
        workflowKey: run.workflowKey,
        planHash: run.planHash,
        steps: steps.length,
      });
      return copy(run);
    });
  }

  getRun(id: string): Promise<RunRecord | null> {
    return this.op(() => {
      const run = this.runs.get(id);
      return run === undefined ? null : copy(run);
    });
  }

  getSteps(runId: string): Promise<readonly StepRecord[]> {
    return this.op(() => copy(this.stepsOf(runId)));
  }

  getUndoRecords(runId: string): Promise<readonly UndoRecordRow[]> {
    return this.op(() => {
      this.runOf(runId);
      return copy(this.undo.get(runId) ?? []);
    });
  }

  listEvents(runId: string, after: number, limit: number): Promise<readonly RunEventRow[]> {
    return this.op(() => {
      this.runOf(runId);
      return copy(
        (this.events.get(runId) ?? []).filter((event) => event.seq > after).slice(0, limit),
      );
    });
  }

  listLocks(): Promise<readonly HeldLock[]> {
    return this.op(() => copy([...this.locks.values()].sort((a, b) => a.key.localeCompare(b.key))));
  }

  applyEvent(
    runId: string,
    event: PersonEvent,
    input: {
      readonly now: number;
      readonly expectedState?: RunState;
      readonly actor?: string | null;
    },
  ): Promise<RunRecord> {
    const given = copy(input);
    return this.op(() => this.applyEventNow(runId, event, given));
  }

  /** `applyEvent` inside an operation that is already in its turn. */
  private applyEventNow(
    runId: string,
    event: PersonEvent,
    input: {
      readonly now: number;
      readonly expectedState?: RunState;
      readonly actor?: string | null;
    },
  ): RunRecord {
    if (!(PERSON_EVENTS as readonly string[]).includes(event)) {
      throw new StateConflictError(`"${event}" is not an event that a person applies.`);
    }
    const run = this.runOf(runId);
    this.refuseM4a('applyEvent', run);
    if (input.expectedState !== undefined && run.state !== input.expectedState) {
      throw new StateConflictError(
        `The run is ${run.state}, not ${input.expectedState}: it changed since it was read.`,
      );
    }
    if (holdsLease(run.state)) {
      throw new StateConflictError(
        'A worker holds the run: ask it to cancel or pause (requestCancel, requestPause) instead.',
      );
    }
    // A cancel that was accepted comes before a pause: a run that is paused is claimed by nobody, so it would never be read.
    const effective: PersonEvent =
      event === 'pause' && run.cancelRequestedAt !== null ? 'cancel' : event;
    const next = genericTransition(run.state, effective);
    const steps = this.stepsOf(runId);
    if (event === 'retry') {
      for (const step of steps) {
        if (step.state === 'failed') {
          this.setStep(runId, step.index, {
            state: transitionStep(step.state, 'retry'),
            errorCode: null,
            errorMessage: null,
            finishedAt: null,
          });
        } else if (step.state === 'running') {
          this.setStep(runId, step.index, { retryApproved: true });
        }
      }
    } else if (event === 'mark_done') {
      for (const step of steps) {
        if (step.state === 'running') {
          this.setStep(runId, step.index, {
            state: transitionStep(step.state, 'mark_done'),
            finishedAt: input.now,
          });
        }
      }
    }
    const ends = next === 'cancelled';
    this.setRun(runId, {
      state: next,
      waiting: null,
      retryAfter: null,
      finishedAt: ends ? input.now : run.finishedAt,
      pauseRequestedAt: effective === 'pause' || ends ? null : run.pauseRequestedAt,
      cancelRequestedAt: ends ? null : run.cancelRequestedAt,
    });
    this.emit(runId, input.now, `run.${effective}`, {
      from: run.state,
      to: next,
      actor: input.actor ?? null,
      ...(effective === event ? {} : { instead: event }),
    });
    return copy(this.runOf(runId));
  }

  requestCancel(runId: string, now: number): Promise<RunRecord> {
    return this.requestFlag(runId, now, 'cancel');
  }

  requestPause(runId: string, now: number): Promise<RunRecord> {
    return this.requestFlag(runId, now, 'pause');
  }

  private requestFlag(runId: string, now: number, event: 'cancel' | 'pause'): Promise<RunRecord> {
    return this.op(() => {
      const run = this.runOf(runId);
      this.refuseM4a(event === 'cancel' ? 'requestCancel' : 'requestPause', run);
      if (!holdsLease(run.state)) {
        return this.applyEventNow(runId, event, { now });
      }
      if (!runMachine.canApply(run.state, event) || isM4aOnlyEdge(run.state, event)) {
        // Says the same as every other refusal: the state does not take the event.
        genericTransition(run.state, event);
      }
      if (event === 'cancel' && run.cancelRequestedAt === null) {
        this.setRun(runId, { cancelRequestedAt: now });
        this.emit(runId, now, 'run.cancel_requested', {});
      } else if (event === 'pause' && run.pauseRequestedAt === null) {
        this.setRun(runId, { pauseRequestedAt: now });
        this.emit(runId, now, 'run.pause_requested', {});
      }
      return copy(this.runOf(runId));
    });
  }

  claimNext(given: {
    readonly workerId: string;
    readonly now: number;
    readonly leaseMs: number;
    readonly skipWaiting?: readonly string[];
  }): Promise<Claimed | null> {
    const input = copy(given);
    return this.op(() => {
      const skip = input.skipWaiting ?? [];
      const candidate = [...this.runs.values()]
        .filter(
          (run) =>
            // An M4a run is the M4a executor's alone, in every state (ADR 0057): never the generic loop's.
            !isM4aWorkflow(run.workflowKey) &&
            isClaimable(run.state, run.leaseExpiresAt, input.now) &&
            (run.retryAfter ?? 0) <= input.now &&
            (run.waiting === null ||
              !skip.includes(run.waiting) ||
              run.cancelRequestedAt !== null ||
              run.pauseRequestedAt !== null),
        )
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))[0];
      if (candidate === undefined) {
        return null;
      }
      const next = transition(candidate.state, 'claim');
      const fence = candidate.fence + 1;
      this.setRun(candidate.id, {
        state: next,
        workerId: input.workerId,
        leaseExpiresAt: input.now + input.leaseMs,
        fence,
        waiting: null,
        retryAfter: null,
        startedAt: candidate.startedAt ?? input.now,
      });
      this.emit(candidate.id, input.now, 'run.claim', {
        from: candidate.state,
        to: next,
        workerId: input.workerId,
        fence,
        takeover: holdsLease(candidate.state),
      });
      return {
        claim: { runId: candidate.id, workerId: input.workerId, fence },
        run: copy(this.runOf(candidate.id)),
        steps: copy(this.stepsOf(candidate.id)),
      };
    });
  }

  renewLease(
    givenClaim: Claim,
    given: { readonly now: number; readonly leaseMs: number },
  ): Promise<RunRecord> {
    const claim = copy(givenClaim);
    const input = copy(given);
    return this.op(() => {
      const { run, now } = this.hold(claim, input.now);
      this.verifyLocks(run, claim);
      const expiresAt = now + input.leaseMs;
      this.setRun(claim.runId, { leaseExpiresAt: expiresAt });
      for (const lock of this.locks.values()) {
        if (lock.holder === claim.runId && lock.fence === claim.fence) {
          this.locks.set(lock.key, { ...lock, expiresAt });
        }
      }
      return copy(this.runOf(claim.runId));
    });
  }

  acquireLocks(
    givenClaim: Claim,
    given: { readonly now: number; readonly ttlMs: number },
  ): Promise<LockResult> {
    const claim = copy(givenClaim);
    const input = copy(given);
    return this.op((): LockResult => {
      const { run, now } = this.hold(claim, input.now);
      const result = planAcquisition({
        run: claim.runId,
        wanted: run.plan.locks.map(parseLockKey),
        held: [...this.locks.values()],
        now,
      });
      if (!result.ok) {
        return {
          ok: false,
          blockedKey: result.blockedKey,
          heldBy: result.heldBy,
          reason: waitingReason(result),
        };
      }
      const keys = [...result.take, ...result.renew, ...result.supersede];
      for (const key of keys) {
        this.locks.set(key, {
          key,
          holder: claim.runId,
          fence: claim.fence,
          expiresAt: now + input.ttlMs,
        });
      }
      if (result.take.length + result.supersede.length > 0) {
        this.emit(claim.runId, now, 'locks.acquired', {
          keys: [...result.take, ...result.supersede],
        });
      }
      return { ok: true, keys: [...run.plan.locks] };
    });
  }

  beginStep(
    givenClaim: Claim,
    index: number,
    given: { readonly now: number },
  ): Promise<StepRecord> {
    const claim = copy(givenClaim);
    const input = copy(given);
    return this.op(() => {
      const { run, now } = this.hold(claim, input.now);
      this.verifyLocks(run, claim);
      const step = this.stepOf(claim.runId, index);
      const event = step.state === 'running' ? 'restart' : 'start';
      const state = transitionStep(step.state, event);
      this.setStep(claim.runId, index, {
        state,
        attempt: step.attempt + 1,
        startedAt: step.startedAt ?? now,
        retryApproved: false,
      });
      this.emit(claim.runId, now, `step.${event}`, { index, attempt: step.attempt + 1 });
      return copy(this.stepOf(claim.runId, index));
    });
  }

  checkpointStep(
    givenClaim: Claim,
    index: number,
    given: {
      readonly now: number;
      readonly output: JsonValue;
      readonly undo: readonly UndoRecordDraft[];
    },
  ): Promise<StepRecord> {
    const claim = copy(givenClaim);
    const input = copy(given);
    return this.op(() => {
      const { run, now } = this.hold(claim, input.now);
      this.verifyLocks(run, claim);
      assertStorableCheckpoint(input.output, input.undo);
      const step = this.stepOf(claim.runId, index);
      const state = transitionStep(step.state, 'succeed');
      this.setStep(claim.runId, index, {
        state,
        output: storableJson('The output of a step', input.output),
        errorCode: null,
        errorMessage: null,
        finishedAt: now,
      });
      const records = this.undo.get(claim.runId) ?? [];
      input.undo.forEach((draft, seq) => {
        records.push({
          runId: claim.runId,
          stepIndex: index,
          seq,
          kind: draft.kind,
          data: storableJson('The data of an undo record', draft.data),
          state: 'pending',
        });
      });
      this.emit(claim.runId, now, 'step.succeed', { index, undo: input.undo.length });
      return copy(this.stepOf(claim.runId, index));
    });
  }

  failStep(
    givenClaim: Claim,
    index: number,
    given: { readonly now: number; readonly code: string; readonly message: string },
  ): Promise<StepRecord> {
    const claim = copy(givenClaim);
    const input = copy(given);
    return this.op(() => {
      const { run, now } = this.hold(claim, input.now);
      // An M4a run's failure is a code of the contract with the contract's text: the caller's message is not written.
      const failure = isM4aWorkflow(run.workflowKey) ? m4aStepFailure(input.code) : input;
      this.verifyLocks(run, claim);
      this.writeFailure(claim, index, { code: failure.code, message: failure.message, now });
      return copy(this.stepOf(claim.runId, index));
    });
  }

  deferStep(
    givenClaim: Claim,
    index: number,
    given: { readonly now: number; readonly reason: string },
  ): Promise<StepRecord> {
    const claim = copy(givenClaim);
    const input = copy(given);
    return this.op(() => {
      const { run, now } = this.hold(claim, input.now);
      // An M4a run's step goes back only for a reason of the contract's closed list, written as it is.
      const reason = isM4aWorkflow(run.workflowKey)
        ? m4aDeferReason(input.reason)
        : cleanText(input.reason, MAX_WAITING);
      this.verifyLocks(run, claim);
      const step = this.stepOf(claim.runId, index);
      this.setStep(claim.runId, index, { state: transitionStep(step.state, 'defer') });
      this.emit(claim.runId, now, 'step.defer', { index, reason });
      return copy(this.stepOf(claim.runId, index));
    });
  }

  finishRun(
    givenClaim: Claim,
    event: FinishEvent,
    given: {
      readonly now: number;
      readonly waiting?: string | null;
      readonly retryAfter?: number | null;
      readonly data?: JsonValue;
      readonly failedStep?: {
        readonly index: number;
        readonly code: string;
        readonly message: string;
      };
    },
  ): Promise<RunRecord> {
    const claim = copy(givenClaim);
    const input = copy(given);
    return this.op(() => {
      if (!(FINISH_EVENTS as readonly string[]).includes(event)) {
        throw new StateConflictError(
          `"${event}" is not an event with which a worker lets go of a run.`,
        );
      }
      const { run } = this.hold(claim, input.now);
      // A generic finish never ends an M4a run, as succeeded or otherwise: its outcome, its guard and its run state are one
      // M4a transaction (and a pending cancel never turns its `await_input` into `cancel`).
      this.refuseM4a('finishRun', run);
      if (event === 'succeed' || input.failedStep !== undefined) {
        this.verifyLocks(run, claim);
      }
      // A worker that asks for a person, or pauses, while a cancel is pending carries the cancel out: it was accepted, and
      // nothing claims a run that waits for a person or is paused, so it would never be read.
      const finish: FinishEvent =
        (event === 'await_input' || event === 'pause') && run.cancelRequestedAt !== null
          ? 'cancel'
          : event;
      const next = genericTransition(run.state, finish);
      const ends = next === 'succeeded' || next === 'failed' || next === 'cancelled';
      const waiting =
        (finish === 'wait' || finish === 'await_input') && input.waiting != null
          ? cleanText(input.waiting, MAX_WAITING)
          : null;
      if (input.failedStep !== undefined) {
        // The failure checks its own values before it changes anything, and this runs before the run is changed, so a refused
        // failure leaves everything as it was.
        this.writeFailure(claim, input.failedStep.index, { now: input.now, ...input.failedStep });
      }
      this.setRun(claim.runId, {
        state: next,
        workerId: null,
        leaseExpiresAt: null,
        waiting,
        retryAfter: finish === 'wait' ? (input.retryAfter ?? null) : null,
        finishedAt: ends ? input.now : run.finishedAt,
        // A run that ended or stopped for a person has no request of the people left to honour. A pause keeps a cancel that was
        // asked for, and a wait keeps both, for whoever takes the run next.
        pauseRequestedAt: finish === 'wait' ? run.pauseRequestedAt : null,
        cancelRequestedAt: finish === 'wait' || finish === 'pause' ? run.cancelRequestedAt : null,
      });
      for (const lock of [...this.locks.values()]) {
        if (lock.holder === claim.runId) {
          this.locks.delete(lock.key);
        }
      }
      this.emit(claim.runId, input.now, `run.${finish}`, {
        from: run.state,
        to: next,
        data:
          finish === event
            ? (input.data ?? null)
            : { instead: event, reason: input.waiting ?? null },
        waiting,
      });
      return copy(this.runOf(claim.runId));
    });
  }

  appendEvent(
    givenClaim: Claim,
    type: TimelineType,
    givenData: JsonValue,
    now: number,
  ): Promise<RunEventRow> {
    const claim = copy(givenClaim);
    const data = copy(givenData);
    return this.op(() => {
      const { run } = this.hold(claim, now);
      if (!isGenericEventAllowed(run.workflowKey, type)) {
        throw new M4aGenericEntryError('appendEvent', run.id);
      }
      return copy(this.emit(claim.runId, now, type, data));
    });
  }

  /** The failure of a step, with its event: the code is checked, the message is cleaned and cut. */
  private writeFailure(
    claim: Claim,
    index: number,
    input: { readonly now: number; readonly code: string; readonly message: string },
  ): void {
    assertIdentifier('The code of an error', input.code, MAX_ERROR_CODE);
    const step = this.stepOf(claim.runId, index);
    const state = transitionStep(step.state, 'fail');
    this.setStep(claim.runId, index, {
      state,
      errorCode: input.code,
      errorMessage: cleanText(input.message, MAX_ERROR_MESSAGE),
      finishedAt: input.now,
    });
    this.emit(claim.runId, input.now, 'step.fail', { index, code: input.code });
  }

  private runOf(id: string): RunRecord {
    const run = this.runs.get(id);
    if (run === undefined) {
      throw new NotFoundError(`There is no run ${id}.`);
    }
    return run;
  }

  private stepsOf(runId: string): StepRecord[] {
    this.runOf(runId);
    return this.steps.get(runId) ?? [];
  }

  private stepOf(runId: string, index: number): StepRecord {
    const step = this.stepsOf(runId)[index];
    if (step === undefined) {
      throw new NotFoundError(`The run ${runId} has no step ${String(index)}.`);
    }
    return step;
  }

  private setRun(id: string, patch: Partial<RunRecord>): void {
    this.runs.set(id, { ...this.runOf(id), ...patch });
  }

  private setStep(runId: string, index: number, patch: Partial<StepRecord>): void {
    const steps = this.stepsOf(runId);
    steps[index] = { ...this.stepOf(runId, index), ...patch };
  }

  private emit(runId: string, at: number, type: TimelineType, data: JsonValue): RunEventRow {
    const list = this.events.get(runId) ?? [];
    const row: RunEventRow = { runId, seq: list.length + 1, at, type, data: copy(data) };
    list.push(row);
    this.events.set(runId, list);
    return row;
  }

  /**
   * The write is from the worker that holds the run now: the fence, the worker and a state in which a run is held, and the
   * time the write keeps. For an M4a run that time is one reading of the database's clock in this operation's turn, and the
   * lease must be live by it (at the exact deadline it has run out): an executor whose lease ran out cannot renew it, take a
   * lock, check a step in or write anything else of its hold, whatever time it says, and every time the write keeps is that
   * one reading (ADR 0057). Its refusal has a fixed text. A generic run keeps the time its caller gives.
   */
  private hold(claim: Claim, given: number): { readonly run: RunRecord; readonly now: number } {
    const run = this.runOf(claim.runId);
    if (isM4aWorkflow(run.workflowKey)) {
      const now = this.database.clock();
      if (
        run.fence !== claim.fence ||
        run.workerId !== claim.workerId ||
        !holdsLease(run.state) ||
        run.leaseExpiresAt === null ||
        run.leaseExpiresAt <= now
      ) {
        throw m4aHoldLost(run.id);
      }
      return { run, now };
    }
    if (run.fence !== claim.fence || run.workerId !== claim.workerId || !holdsLease(run.state)) {
      throw new FenceLostError(
        claim.runId,
        `The run ${claim.runId} is not held by ${claim.workerId} with the fence ${String(claim.fence)} (the row has ${String(run.fence)}, ${run.state}).`,
      );
    }
    return { run, now: given };
  }

  /** Every lock of the plan is still a row of this run with this worker's fence. */
  private verifyLocks(run: RunRecord, claim: Claim): void {
    for (const key of run.plan.locks) {
      const lock = this.locks.get(key);
      if (lock?.holder !== claim.runId || lock.fence !== claim.fence) {
        throw new LockLostError(claim.runId, key);
      }
    }
  }
}
