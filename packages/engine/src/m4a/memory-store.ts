// The M4a store in memory: the rules of `operations.ts` over maps. One write at a time (a queue), on a staged copy that
// replaces the state only when the whole write went through, so a failure anywhere (the audit included) leaves nothing
// behind, as a transaction would. The strict audit is part of the staged state too: a write that did not commit has
// published no audit entry. Records go in and come out as deep copies, and an input is copied when the store is called
// (before the write waits its turn), so a caller that changes an object it gave or got changes nothing the store holds or
// decides on. Time is the store's clock, read by the rules when the write runs. It models the store; it is not durable,
// and a restart of the process forgets it.

import { randomUUID } from 'node:crypto';

import type { MemoryEngineDatabase, MemoryRunTables } from '../memory-store.js';
import {
  LockLostError,
  NotFoundError,
  StoreError,
  type RunRecord,
  type StepRecord,
} from '../store.js';
import {
  m4aCancel,
  m4aClaimNext,
  m4aDecide,
  m4aAuthorityContext,
  m4aOneTime,
  m4aReadExecution,
  m4aRecordHeldObservation,
  m4aReadLost,
  m4aRecordNoEffectEvidence,
  m4aRecordRevocationAck,
  m4aRequestRevoke,
  m4aRequestRun,
  m4aReserveForExecution,
  m4aResolve,
  m4aSettle,
  type M4aHeldInstallation,
  type M4aInstallationHold,
  type M4aLostRead,
  type M4aLostReadInput,
  type M4aNoEffectEvidenceInput,
  type M4aNoEffectEvidenceWrite,
  type M4aResolveInput,
  type M4aRevocationAckInput,
  type M4aRevokeInput,
  type M4aCancelInput,
  type M4aCancelResult,
  type M4aClaimInput,
  type M4aClaimResult,
  type M4aDecideInput,
  type M4aDecideWrite,
  type M4aExecutionRead,
  type M4aExecutionReadInput,
  type M4aHeldObservationInput,
  type M4aOrchestrationStore,
  type M4aReservation,
  type M4aReserveInput,
  type M4aRunPlanner,
  type M4aRunRequestInput,
  type M4aRunUnit,
  type M4aRunWrite,
  type M4aSettleInput,
  type M4aSettleWrite,
} from './orchestration.js';
import { M4aGenericEntryError, m4aDirectionOf, type M4aGenericEntry } from './workflow.js';
import {
  M4aCommitUnknownError,
  type M4aAttemptRecord,
  type M4aAuditFact,
  type M4aClock,
  type M4aDecisionRecord,
  type M4aDispatchAbandon,
  type M4aDispatchClaim,
  type M4aDispatchClaimRequest,
  type M4aEventData,
  type M4aEventType,
  type M4aEvidenceRecord,
  type M4aObservationRecord,
  type M4aRequestContext,
  type M4aRequestRecord,
  type M4aRevocationRecord,
  type M4aSendResultWrite,
  type M4aSlotHead,
  type M4aStore,
  type M4aWrite,
  type NewM4aDecision,
  type NewM4aEvidence,
  type NewM4aObservation,
  type NewM4aOutcome,
  type NewM4aRequest,
  type NewM4aReservation,
  type NewM4aResolution,
  type NewM4aRevocation,
  type NewM4aRevocationEffect,
  type NewM4aSendResult,
} from './records.js';
import {
  m4aAssertId,
  m4aSnapshot,
  recordDecision,
  recordEvidence,
  recordObservation,
  recordOutcome,
  recordRequest,
  recordRevocationEffect,
  recordSendResult,
  requestRevocation,
  reserve,
  resolveNoEffect,
  stageDispatch,
  type M4aKeyOwner,
  type M4aRunRow,
  type M4aUnit,
} from './operations.js';

/** Points at which a test breaks a write: inside it before the commit, or after the commit before the answer. */
export interface M4aStoreHooks {
  readonly beforeCommit?: (operation: string) => Promise<void> | void;
  readonly afterCommit?: (operation: string) => Promise<void> | void;
}

export interface MemoryM4aStoreOptions {
  /**
   * Asked before every strict audit entry is written; throwing fails the write (a strict audit that is down). The entry
   * itself is part of the staged state and is published only when the write commits (`listAudit`).
   */
  readonly audit?: (fact: M4aAuditFact) => Promise<void> | void;
  readonly hooks?: M4aStoreHooks;
  /**
   * The store's trusted clock, in milliseconds, for a store of its own (else `Date.now`). Over a database the store reads
   * the database's clock, and giving one as well is refused.
   */
  readonly clock?: M4aClock;
  /**
   * The database in memory the store shares with a `MemoryRunStore` (slice 4): the run rows, steps, events and resource
   * locks are then the run store's own tables, the M4a records, their idempotency keys, the guards and the strict audit
   * are the database's one set (every M4a store over it sees the same), and every write waits its turn with the run
   * store's operations. Without it, the store keeps a row of its own per run (`registerRun`, `setRun`), as the
   * record-only tests of PR 3 need.
   */
  readonly database?: MemoryEngineDatabase;
}

export interface MemoryRunEvent {
  readonly seq: number;
  readonly at: number;
  readonly type: M4aEventType;
  readonly data: M4aEventData;
}

export interface MemoryAuditEntry {
  readonly seq: number;
  readonly fact: M4aAuditFact;
}

/** The records of the store in memory (the tables of the migration), staged by every write. */
export interface MemoryM4aState {
  readonly runs: Map<string, MemoryRunEvent[]>;
  /** The row of each run as the run store keeps it (ADR 0048): workflow, plan hash, holder, lease and fence. */
  readonly rows: Map<string, M4aRunRow>;
  readonly requests: Map<string, M4aRequestRecord>;
  readonly decisions: Map<string, M4aDecisionRecord>;
  readonly revocations: Map<string, M4aRevocationRecord>;
  readonly attempts: Map<string, M4aAttemptRecord>;
  readonly observations: Map<string, M4aObservationRecord>;
  readonly evidence: Map<string, M4aEvidenceRecord>;
  readonly keys: Map<string, M4aKeyOwner>;
  readonly audit: MemoryAuditEntry[];
}

/** A deep copy: nothing a caller holds is shared with the state. */
const clone = <T>(value: T): T => structuredClone(value);

/** No records yet. */
export const emptyM4aState = (): MemoryM4aState => ({
  runs: new Map(),
  rows: new Map(),
  requests: new Map(),
  decisions: new Map(),
  revocations: new Map(),
  attempts: new Map(),
  observations: new Map(),
  evidence: new Map(),
  keys: new Map(),
  audit: [],
});

const copy = (state: MemoryM4aState): MemoryM4aState => clone(state);

/** Calls `operation` and turns what is not a refusal of the store into an unknown outcome. */
export async function guardedWrite<T>(
  operation: string,
  ids: { readonly runId: string | null; readonly attemptId: string | null },
  work: () => Promise<T>,
  afterCommit: ((operation: string) => Promise<void> | void) | undefined,
): Promise<T> {
  let result: T;
  try {
    result = await work();
  } catch (error) {
    if (error instanceof StoreError) {
      throw error;
    }
    throw new M4aCommitUnknownError(operation, ids.runId, ids.attemptId, { cause: error });
  }
  try {
    await afterCommit?.(operation);
  } catch (error) {
    throw new M4aCommitUnknownError(operation, ids.runId, ids.attemptId, { cause: error });
  }
  return result;
}

/** The physical slot an observation looked at: the installation it saw and the slot of its run. */
const physicalSlot = (s: MemoryM4aState, o: M4aObservationRecord): string | undefined =>
  s.requests.get(o.runId)?.slot;

export class MemoryM4aStore implements M4aStore {
  /** The records of a store of its own (no database); over a database they are the database's (`state`). */
  private own: MemoryM4aState = emptyM4aState();
  private queue: Promise<unknown> = Promise.resolve();
  protected readonly clock: M4aClock;
  /** The database shared with the run store, or null for a store of the records alone. */
  protected readonly database: MemoryEngineDatabase | null;

  constructor(protected readonly options: MemoryM4aStoreOptions = {}) {
    if (options.database !== undefined && options.clock !== undefined) {
      // Over a database every store decides at the one clock of the database, as the run store's holders do.
      throw new Error(
        'A store over a database reads the database’s clock: it takes no clock of its own.',
      );
    }
    this.database = options.database ?? null;
    this.clock = options.clock ?? this.database?.clock ?? Date.now;
  }

  /**
   * The records as they are now: over a database the one set that every M4a store over it shares (as the tables of one
   * database are), so two stores never keep two guards for one slot; otherwise the store's own.
   */
  private get state(): MemoryM4aState {
    if (this.database === null) {
      return this.own;
    }
    this.database.m4a ??= emptyM4aState();
    return this.database.m4a;
  }

  private set state(next: MemoryM4aState) {
    if (this.database === null) {
      this.own = next;
    } else {
      this.database.m4a = next;
    }
  }

  /** The attempt ID planned for a run, for the lookup after an unknown outcome; null when it has no request yet. */
  protected attemptOf(runId: string): string | null {
    return this.state.requests.get(runId)?.attemptId ?? null;
  }

  /**
   * Over a database shared with the run store, the run row moves only in the M4a transactions: the record-only writes
   * that would leave it behind (a request without its run, a decision without the move, a reservation without a live
   * claim, an outcome or a resolution without the release of the run, the revocation records and evidence that only the
   * orchestration of slice 4c may write) are refused, so they are no way around the orchestration.
   */
  private refusedOrchestrated(entry: M4aGenericEntry, runId: string | null): Promise<never> | null {
    return this.database === null ? null : Promise.reject(new M4aGenericEntryError(entry, runId));
  }

  /**
   * The run the records belong to, as planned; in the database it is a row of the run store. Nobody holds it yet. In
   * turn with the writes: a write in flight works on its own copy and replaces the state when it commits, so a run added
   * beside it would be lost.
   */
  registerRun(
    runId: string,
    binding: { readonly workflowKey: string; readonly planHash: string },
  ): Promise<void> {
    const planned = { workflowKey: binding.workflowKey, planHash: binding.planHash };
    if (this.database !== null) {
      return Promise.reject(new M4aGenericEntryError('registerRun', runId));
    }
    return this.serial(() => {
      if (!this.state.runs.has(runId)) {
        this.state = {
          ...this.state,
          runs: new Map(this.state.runs).set(runId, []),
          rows: new Map(this.state.rows).set(runId, {
            ...planned,
            state: 'awaiting_approval',
            workerId: null,
            leaseExpiresAt: null,
            fence: 0,
            cancelRequestedAt: null,
          }),
        };
      }
      return Promise.resolve();
    });
  }

  /** What the run store does to the row (a claim, a takeover, a finish), in turn with the writes. */
  setRun(
    runId: string,
    change: Partial<
      Pick<M4aRunRow, 'state' | 'workerId' | 'leaseExpiresAt' | 'fence' | 'cancelRequestedAt'>
    >,
  ): Promise<void> {
    const given = clone(change);
    if (this.database !== null) {
      return Promise.reject(new M4aGenericEntryError('setRun', runId));
    }
    return this.serial(() => {
      const row = this.state.rows.get(runId);
      if (row === undefined) {
        return Promise.reject(new NotFoundError(`There is no run ${runId}.`));
      }
      this.state = {
        ...this.state,
        rows: new Map(this.state.rows).set(runId, { ...row, ...given }),
      };
      return Promise.resolve();
    });
  }

  /** The events this store wrote for a run, oldest first. */
  listEvents(runId: string): readonly MemoryRunEvent[] {
    if (this.database !== null) {
      return clone(
        (this.database.tables.events.get(runId) ?? []).map((event) => ({
          seq: event.seq,
          at: event.at,
          type: event.type as M4aEventType,
          data: event.data as M4aEventData,
        })),
      );
    }
    return clone(this.state.runs.get(runId) ?? []);
  }

  /** The strict audit entries of the writes that committed, oldest first. */
  listAudit(): readonly MemoryAuditEntry[] {
    return clone(this.state.audit);
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    if (this.database !== null) {
      return this.database.serial(work);
    }
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private write<T>(
    operation: string,
    ids: { readonly runId: string | null; readonly attemptId: string | null },
    body: (u: M4aUnit) => Promise<T>,
  ): Promise<T> {
    return this.stagedWrite(operation, ids, (s, t) => body(this.unit(s, t)));
  }

  /**
   * One write on a staged copy of the records and, over a shared database, of the run tables too: both replace the
   * state at once when the write went through (its commit), and neither when anything failed.
   */
  protected stagedWrite<T>(
    operation: string,
    ids: { readonly runId: string | null; readonly attemptId: string | null },
    body: (s: MemoryM4aState, t: MemoryRunTables | null) => Promise<T>,
  ): Promise<T> {
    return this.serial(() =>
      guardedWrite(
        operation,
        ids,
        async () => {
          const staged = copy(this.state);
          const tables = this.database === null ? null : clone(this.database.tables);
          const result = await body(staged, tables);
          await this.options.hooks?.beforeCommit?.(operation);
          this.state = staged;
          if (this.database !== null && tables !== null) {
            this.database.tables = tables;
          }
          return clone(result);
        },
        this.options.hooks?.afterCommit,
      ),
    );
  }

  /** The row of a run as the records see it: from the run store's table over a shared database, else the store's own. */
  private static rowOf(run: RunRecord): M4aRunRow {
    return {
      workflowKey: run.workflowKey,
      planHash: run.planHash,
      state: run.state,
      workerId: run.workerId,
      leaseExpiresAt: run.leaseExpiresAt,
      fence: run.fence,
      cancelRequestedAt: run.cancelRequestedAt,
    };
  }

  protected unit(s: MemoryM4aState, t: MemoryRunTables | null): M4aUnit {
    const check = this.options.audit;
    const setAttempt = (record: M4aAttemptRecord): void => {
      s.attempts.set(record.attemptId, clone(record));
    };
    const read = <T>(value: T | undefined): Promise<T | null> =>
      Promise.resolve(value === undefined ? null : clone(value));
    const ofSlot = (targetEpoch: number, slot: string): M4aObservationRecord[] =>
      [...s.observations.values()].filter(
        (o) => o.targetEpoch === targetEpoch && physicalSlot(s, o) === slot,
      );
    return {
      now: () => this.clock(),
      lockKey: () => Promise.resolve(),
      lockRun: (runId) =>
        (t === null ? s.runs.has(runId) : t.runs.has(runId))
          ? Promise.resolve()
          : Promise.reject(new NotFoundError(`There is no run ${runId}.`)),
      lockSlot: () => Promise.resolve(),
      run: (runId) => {
        if (t === null) {
          return read(s.rows.get(runId));
        }
        const run = t.runs.get(runId);
        return Promise.resolve(run === undefined ? null : MemoryM4aStore.rowOf(run));
      },
      keyOwner: (key) => read(s.keys.get(key)),
      request: (runId) => read(s.requests.get(runId)),
      requestByAttempt: (attemptId) =>
        read([...s.requests.values()].find((r) => r.attemptId === attemptId)),
      requestByApproval: (approvalId) =>
        read([...s.requests.values()].find((r) => r.approvalId === approvalId)),
      rollbacksOf: (source) =>
        Promise.resolve(
          clone(
            [...s.requests.values()]
              .filter((r) => r.rollbackOfAttemptId === source)
              .sort((a, b) => a.auditSeq - b.auditSeq),
          ),
        ),
      decision: (runId) => read(s.decisions.get(runId)),
      revocation: (approvalId) => read(s.revocations.get(approvalId)),
      attempt: (attemptId) => read(s.attempts.get(attemptId)),
      slotHead: (epoch, slot) => Promise.resolve(head(s, epoch, slot)),
      observation: (id) => read(s.observations.get(id)),
      observationsOf: (attemptId) =>
        Promise.resolve(
          clone(
            [...s.observations.values()]
              .filter((o) => o.attemptId === attemptId)
              .sort((a, b) => a.eventSeq - b.eventSeq),
          ),
        ),
      lastSlotSeq: (targetEpoch, slot) =>
        Promise.resolve(Math.max(0, ...ofSlot(targetEpoch, slot).map((o) => o.slotSeq))),
      observationAt: (targetEpoch, slot, slotSeq) =>
        read(ofSlot(targetEpoch, slot).find((o) => o.slotSeq === slotSeq)),
      newerObservation: (observation, slot) =>
        Promise.resolve(
          ofSlot(observation.targetEpoch, slot).some(
            (o) =>
              o.observationId !== observation.observationId &&
              (o.slotSeq > observation.slotSeq || o.observedAt >= observation.observedAt),
          ),
        ),
      latestObservedAt: (targetEpoch, slot) => {
        const times = ofSlot(targetEpoch, slot).map((o) => o.observedAt);
        return Promise.resolve(times.length === 0 ? null : Math.max(...times));
      },
      evidence: (id) => read(s.evidence.get(id)),
      evidenceUsed: (id) =>
        Promise.resolve([...s.attempts.values()].some((a) => a.resolution?.evidenceId === id)),
      resolutionTaken: (id) =>
        Promise.resolve([...s.attempts.values()].some((a) => a.resolution?.resolutionId === id)),
      emit: (runId, at, type, data) => {
        if (t !== null) {
          // The one timeline of the run, the run store's: dense numbers, whoever writes.
          const timeline = t.events.get(runId);
          if (timeline === undefined || !t.runs.has(runId)) {
            return Promise.reject(new NotFoundError(`There is no run ${runId}.`));
          }
          const seq = timeline.length + 1;
          timeline.push({ runId, seq, at, type, data: clone(data) });
          return Promise.resolve(seq);
        }
        const events = s.runs.get(runId);
        if (events === undefined) {
          return Promise.reject(new NotFoundError(`There is no run ${runId}.`));
        }
        const seq = events.length + 1;
        // The record-only store keeps the M4a events of its records alone (its own timeline, not the run store's).
        events.push({ seq, at, type: type as M4aEventType, data: clone(data) as M4aEventData });
        return Promise.resolve(seq);
      },
      audit: async (fact) => {
        await check?.(clone(fact));
        const seq = s.audit.length + 1;
        s.audit.push({ seq, fact: clone(fact) });
        return seq;
      },
      insertKey: (key, owner) => {
        if (s.keys.has(key)) {
          return Promise.reject(new Error(`The key ${key} has an owner already.`));
        }
        s.keys.set(key, clone(owner));
        return Promise.resolve();
      },
      insertRequest: (record) => {
        s.requests.set(record.runId, clone(record));
        return Promise.resolve();
      },
      insertDecision: (record) => {
        s.decisions.set(record.runId, clone(record));
        return Promise.resolve();
      },
      insertRevocation: (record) => {
        s.revocations.set(record.approvalId, clone(record));
        return Promise.resolve();
      },
      insertRevocationEffect: (revocation, effect) => {
        s.revocations.set(revocation.approvalId, clone({ ...revocation, effect }));
        return Promise.resolve();
      },
      insertAttempt: (record) => {
        setAttempt(record);
        return Promise.resolve();
      },
      insertDispatch: (attempt, _request, dispatch) => {
        setAttempt({ ...attempt, dispatch });
        return Promise.resolve();
      },
      insertSendResult: (attempt, sendResult) => {
        setAttempt({ ...attempt, sendResult });
        return Promise.resolve();
      },
      insertObservation: (record) => {
        s.observations.set(record.observationId, clone(record));
        return Promise.resolve();
      },
      insertEvidence: (record) => {
        s.evidence.set(record.evidenceId, clone(record));
        return Promise.resolve();
      },
      insertOutcome: (attempt, outcome, release) => {
        setAttempt({ ...attempt, outcome, release });
        return Promise.resolve();
      },
      insertResolution: (attempt, resolution, release) => {
        setAttempt({ ...attempt, resolution, release });
        return Promise.resolve();
      },
    };
  }

  // Every write copies its input here, when it is called, before it waits for its turn in the queue.

  recordRequest(given: NewM4aRequest): Promise<M4aWrite<M4aRequestRecord>> {
    const input = m4aSnapshot(given);
    const refused = this.refusedOrchestrated('recordRequest', input.plan.binding.runId);
    if (refused !== null) {
      return refused;
    }
    return this.write(
      'recordRequest',
      { runId: input.plan.binding.runId, attemptId: input.plan.binding.attemptId },
      (u) => recordRequest(u, input),
    );
  }

  recordDecision(given: NewM4aDecision): Promise<M4aWrite<M4aDecisionRecord>> {
    const input = m4aSnapshot(given);
    const refused = this.refusedOrchestrated('recordDecision', input.runId);
    if (refused !== null) {
      return refused;
    }
    return this.write('recordDecision', { runId: input.runId, attemptId: null }, (u) =>
      recordDecision(u, input),
    );
  }

  requestRevocation(given: NewM4aRevocation): Promise<M4aWrite<M4aRevocationRecord>> {
    const input = m4aSnapshot(given);
    const refused = this.refusedOrchestrated('requestRevocation', input.runId);
    if (refused !== null) {
      return refused;
    }
    return this.write('requestRevocation', { runId: input.runId, attemptId: null }, (u) =>
      requestRevocation(u, input),
    );
  }

  recordRevocationEffect(given: NewM4aRevocationEffect): Promise<M4aWrite<M4aRevocationRecord>> {
    const input = m4aSnapshot(given);
    const refused = this.refusedOrchestrated('recordRevocationEffect', null);
    if (refused !== null) {
      return refused;
    }
    return this.write('recordRevocationEffect', { runId: null, attemptId: null }, (u) =>
      recordRevocationEffect(u, input),
    );
  }

  reserve(given: NewM4aReservation): Promise<M4aWrite<M4aAttemptRecord>> {
    const input = m4aSnapshot(given);
    const refused = this.refusedOrchestrated('reserve', input.runId);
    if (refused !== null) {
      return refused;
    }
    const attemptId = this.state.requests.get(input.runId)?.attemptId ?? null;
    return this.write('reserve', { runId: input.runId, attemptId }, (u) => reserve(u, input));
  }

  // A staged transition becomes `claimed` or `abandoned` only here, once `write` has replaced the state with the
  // staged one (its commit) and the answer is on its way.
  async claimDispatch(given: M4aDispatchClaimRequest): Promise<M4aDispatchClaim> {
    const input = m4aSnapshot(given);
    const ids = { runId: input.runId, attemptId: input.attemptId };
    // The token is made here, for this one call, and leaves the store only in the answer after the commit.
    const sendToken = randomUUID();
    const stage = await this.write('claimDispatch', ids, (u) =>
      stageDispatch(u, input, 'claimed', sendToken),
    );
    return stage === 'staged' ? { kind: 'claimed', sendToken } : { kind: stage };
  }

  async abandonDispatch(given: M4aDispatchClaimRequest): Promise<M4aDispatchAbandon> {
    const input = m4aSnapshot(given);
    const ids = { runId: input.runId, attemptId: input.attemptId };
    const stage = await this.write('abandonDispatch', ids, (u) =>
      stageDispatch(u, input, 'abandoned', null),
    );
    if (stage === 'approval_unusable' || stage === 'cancel_pending') {
      // Never: giving a send up needs no usable approval, and a pending cancel is what it carries out.
      throw new Error('An abandonment does not depend on the approval or on a cancel.');
    }
    return { kind: stage === 'staged' ? 'abandoned' : stage };
  }

  async recordSendResult(given: NewM4aSendResult): Promise<M4aSendResultWrite> {
    const input = m4aSnapshot(given);
    const ids = { runId: input.runId, attemptId: input.attemptId };
    const stage = await this.write('recordSendResult', ids, (u) => recordSendResult(u, input));
    return stage === 'not_owner'
      ? { kind: 'not_owner' }
      : { kind: 'recorded', replayed: stage === 'replayed' };
  }

  recordObservation(given: NewM4aObservation): Promise<M4aWrite<M4aObservationRecord>> {
    const input = m4aSnapshot(given);
    // Over the database of the product, an observation is written only through `recordHeldObservation`: sealed by the
    // trusted receiver adapter and under a live hold, never with the findings a caller gives (slice 4b).
    const refused = this.refusedOrchestrated('recordObservation', input.runId);
    if (refused !== null) {
      return refused;
    }
    return this.write(
      'recordObservation',
      { runId: input.runId, attemptId: input.attemptId },
      (u) => recordObservation(u, input),
    );
  }

  recordEvidence(given: NewM4aEvidence): Promise<M4aWrite<M4aEvidenceRecord>> {
    const input = m4aSnapshot(given);
    const refused = this.refusedOrchestrated('recordEvidence', null);
    if (refused !== null) {
      return refused;
    }
    return this.write('recordEvidence', { runId: null, attemptId: input.attemptId }, (u) =>
      recordEvidence(u, input),
    );
  }

  recordOutcome(given: NewM4aOutcome): Promise<M4aWrite<M4aAttemptRecord>> {
    const input = m4aSnapshot(given);
    const refused = this.refusedOrchestrated('recordOutcome', null);
    if (refused !== null) {
      return refused;
    }
    return this.write('recordOutcome', { runId: null, attemptId: input.attemptId }, (u) =>
      recordOutcome(u, input),
    );
  }

  resolveNoEffect(given: NewM4aResolution): Promise<M4aWrite<M4aAttemptRecord>> {
    const input = m4aSnapshot(given);
    const refused = this.refusedOrchestrated('resolveNoEffect', input.runId);
    if (refused !== null) {
      return refused;
    }
    return this.write(
      'resolveNoEffect',
      { runId: input.runId, attemptId: input.request.attemptId },
      (u) => resolveNoEffect(u, input),
    );
  }

  // The reads take the canonical form of an identifier only, as the writes do.

  private lookup<T>(id: string, what: string, get: () => T): Promise<T> {
    try {
      m4aAssertId(id, what);
      return Promise.resolve(clone(get()));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  getRequest(runId: string): Promise<M4aRequestRecord | null> {
    return this.lookup(runId, 'The run ID', () => this.state.requests.get(runId) ?? null);
  }

  findRequest(idempotencyKey: string): Promise<M4aRequestRecord | null> {
    return this.lookup(idempotencyKey, 'The idempotency key', () => {
      const owner = this.state.keys.get(idempotencyKey);
      return owner?.kind === 'request' ? (this.state.requests.get(owner.runId) ?? null) : null;
    });
  }

  getDecision(runId: string): Promise<M4aDecisionRecord | null> {
    return this.lookup(runId, 'The run ID', () => this.state.decisions.get(runId) ?? null);
  }

  getRevocation(approvalId: string): Promise<M4aRevocationRecord | null> {
    return this.lookup(
      approvalId,
      'The approval ID',
      () => this.state.revocations.get(approvalId) ?? null,
    );
  }

  getAttempt(attemptId: string): Promise<M4aAttemptRecord | null> {
    return this.lookup(
      attemptId,
      'The attempt ID',
      () => this.state.attempts.get(attemptId) ?? null,
    );
  }

  listObservations(runId: string): Promise<readonly M4aObservationRecord[]> {
    return this.lookup(runId, 'The run ID', () =>
      [...this.state.observations.values()]
        .filter((o) => o.runId === runId)
        .sort((a, b) => a.eventSeq - b.eventSeq),
    );
  }

  getObservation(observationId: string): Promise<M4aObservationRecord | null> {
    return this.lookup(
      observationId,
      'The observation ID',
      () => this.state.observations.get(observationId) ?? null,
    );
  }

  getEvidence(evidenceId: string): Promise<M4aEvidenceRecord | null> {
    return this.lookup(
      evidenceId,
      'The evidence ID',
      () => this.state.evidence.get(evidenceId) ?? null,
    );
  }

  slotHead(targetEpoch: number, slot: string): Promise<M4aSlotHead | null> {
    return Promise.resolve(head(this.state, targetEpoch, slot));
  }
}

function head(s: MemoryM4aState, epoch: number, slot: string): M4aSlotHead | null {
  let newest: M4aAttemptRecord | null = null;
  for (const attempt of s.attempts.values()) {
    if (
      attempt.targetEpoch === epoch &&
      attempt.slot === slot &&
      (newest === null || attempt.generation > newest.generation)
    ) {
      newest = attempt;
    }
  }
  return newest === null
    ? null
    : {
        attemptId: newest.attemptId,
        generation: newest.generation,
        released: newest.release !== null,
      };
}

/** The options of the orchestration in memory: those of the records, and the source of the installation it may hold. */
export interface MemoryM4aOrchestrationOptions extends Omit<
  MemoryM4aStoreOptions,
  'database' | 'clock'
> {
  /**
   * The source that holds the installation through a transaction (slice 4c.2): without one, the evidence of no effect
   * and its resolution write nothing (`M4aInstallationHold`).
   */
  readonly installation?: M4aInstallationHold;
}

/** The fields of the installation a transaction decides on, copied from what the source gave. */
const heldFields = (given: M4aHeldInstallation): M4aHeldInstallation => ({
  targetAlias: given.targetAlias,
  targetEpoch: given.targetEpoch,
  hostPin: given.hostPin,
  helperDigest: given.helperDigest,
  accessRevision: given.accessRevision,
  destinationRevision: given.destinationRevision,
});

/** The state in which each direction's executor holds its run, and the one from which it first claims it. */
const HELD = { apply: 'running', rollback: 'rolling_back' } as const;
const ADMITTED = { apply: 'queued', rollback: 'rollback_requested' } as const;

/**
 * The M4a orchestration in memory (ADR 0057, Delivery slice 4a): the transactions of `orchestration.ts` over the database
 * in memory that a `MemoryRunStore` shares, so the run row, its steps, its events, its resource locks, the M4a records and
 * their strict audit move in one staged write, at the database's clock. The record-only writes that would bypass it are
 * refused here (see `MemoryM4aStore`); the send's own commits (`claimDispatch`, `abandonDispatch`, `recordSendResult`)
 * and the observations stay. The sessions are the database's (`MemoryEngineDatabase.sessions`, a fake of the session
 * rows for tests), and the plan of a request is the given planner's.
 */
export class MemoryM4aOrchestrationStore extends MemoryM4aStore implements M4aOrchestrationStore {
  private readonly installationSource: M4aInstallationHold | null;

  constructor(
    database: MemoryEngineDatabase,
    private readonly planner: M4aRunPlanner,
    options: MemoryM4aOrchestrationOptions = {},
  ) {
    const { installation, ...rest } = options;
    super({ ...rest, database });
    this.installationSource = installation ?? null;
  }

  private runUnit(s: MemoryM4aState, t: MemoryRunTables, held: (() => void)[]): M4aRunUnit {
    const copyOf = <T>(value: T): T => structuredClone(value);
    const runOf = (runId: string): RunRecord => {
      const run = t.runs.get(runId);
      if (run === undefined) {
        throw new NotFoundError(`There is no run ${runId}.`);
      }
      return run;
    };
    const attempt = (body: () => void): Promise<void> => {
      try {
        body();
        return Promise.resolve();
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    };
    const database = this.database;
    const source = this.installationSource;
    return {
      ...this.unit(s, t),
      readClock: () => this.clock(),
      lockRunId: () => Promise.resolve(),
      tryLockRun: () => Promise.resolve(true),
      session: (sessionId) => {
        const row = database?.sessions.get(sessionId);
        return Promise.resolve(row === undefined ? null : copyOf(row));
      },
      installation: async () => {
        if (source === null) {
          return null;
        }
        let hold: Awaited<ReturnType<M4aInstallationHold['hold']>>;
        try {
          // Held until the write has ended (`orchestrate`), whether it committed or not: this store always knows which.
          hold = await source.hold();
        } catch {
          // A source that cannot hold it now holds nothing: the transaction writes nothing on evidence.
          return null;
        }
        held.push(() => {
          hold.release();
        });
        return heldFields(hold.installation);
      },
      runRecord: (runId) => {
        const run = t.runs.get(runId);
        return Promise.resolve(run === undefined ? null : copyOf(run));
      },
      steps: (runId) => Promise.resolve(copyOf(t.steps.get(runId) ?? [])),
      insertRun: (run, steps) =>
        attempt(() => {
          if (t.runs.has(run.id)) {
            throw new Error(`The run ${run.id} exists already.`);
          }
          t.runs.set(run.id, copyOf(run));
          t.steps.set(run.id, copyOf([...steps]));
          t.undo.set(run.id, []);
          t.events.set(run.id, []);
        }),
      updateRun: (runId, patch) =>
        attempt(() => {
          t.runs.set(runId, { ...runOf(runId), ...copyOf(patch) });
        }),
      updateStep: (runId, index, patch) =>
        attempt(() => {
          const steps = t.steps.get(runId) ?? [];
          const step: StepRecord | undefined = steps[index];
          if (step === undefined) {
            throw new NotFoundError(`The run ${runId} has no step ${String(index)}.`);
          }
          steps[index] = { ...step, ...copyOf(patch) };
        }),
      // Every write waits its turn in the one queue of the database: nothing else holds a lock meanwhile.
      lockResources: () => Promise.resolve(),
      verifyLocks: (run, claim) =>
        attempt(() => {
          for (const key of run.plan.locks) {
            const lock = t.locks.get(key);
            if (lock?.holder !== claim.runId || lock.fence !== claim.fence) {
              throw new LockLostError(claim.runId, key);
            }
          }
        }),
      releaseLocks: (run) =>
        attempt(() => {
          for (const lock of [...t.locks.values()]) {
            if (lock.holder === run.id) {
              t.locks.delete(lock.key);
            }
          }
        }),
      claimCandidates: (now, limit) =>
        Promise.resolve(
          [...t.runs.values()]
            .filter((run) => {
              const direction = m4aDirectionOf(run.workflowKey);
              return (
                direction !== null &&
                (run.state === ADMITTED[direction] ||
                  (run.state === HELD[direction] &&
                    (run.leaseExpiresAt === null || run.leaseExpiresAt <= now)))
              );
            })
            .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
            .slice(0, limit)
            .map((run) => run.id),
        ),
    };
  }

  private orchestrate<T>(
    operation: string,
    ids: { readonly runId: string | null; readonly attemptId: string | null },
    context: M4aRequestContext | null,
    body: (u: M4aRunUnit) => Promise<T>,
  ): Promise<T> {
    // What the unit held of the installation is let go only once the write has ended: after its commit (and the hook
    // after it), or after it failed. This store always knows which: the staged copy replaces the state, or it does not
    // (a store that can lose the answer of its COMMIT keeps the hold then, see `M4aInstallationHold`).
    const held: (() => void)[] = [];
    const letGo = (): void => {
      for (const release of held.splice(0)) {
        release();
      }
    };
    return this.stagedWrite(operation, ids, (s, t) => {
      if (t === null) {
        return Promise.reject(new Error('The orchestration needs the database of the run store.'));
      }
      return body(m4aOneTime(this.runUnit(s, t, held), context));
    }).finally(letGo);
  }

  // Every transaction copies its input here, when it is called, before it waits for its turn in the queue.

  requestRun(given: M4aRunRequestInput): Promise<M4aRunWrite> {
    const input = m4aSnapshot(given);
    return this.orchestrate(
      'requestRun',
      { runId: input.ids.runId, attemptId: input.ids.attemptId },
      m4aAuthorityContext(input.authority),
      (u) => m4aRequestRun(u, input, this.planner),
    );
  }

  decide(given: M4aDecideInput): Promise<M4aDecideWrite> {
    const input = m4aSnapshot(given);
    return this.orchestrate(
      'decide',
      { runId: input.runId, attemptId: null },
      m4aAuthorityContext(input.authority),
      (u) => m4aDecide(u, input),
    );
  }

  claimNextM4a(given: M4aClaimInput): Promise<M4aClaimResult | null> {
    const input = m4aSnapshot(given);
    return this.orchestrate('claimNextM4a', { runId: null, attemptId: null }, null, (u) =>
      m4aClaimNext(u, input),
    );
  }

  reserveForExecution(given: M4aReserveInput): Promise<M4aReservation> {
    const input = m4aSnapshot(given);
    const attemptId = this.attemptOf(input.claim.runId);
    return this.orchestrate(
      'reserveForExecution',
      { runId: input.claim.runId, attemptId },
      null,
      (u) => m4aReserveForExecution(u, input),
    );
  }

  settle(given: M4aSettleInput): Promise<M4aSettleWrite> {
    const input = m4aSnapshot(given);
    return this.orchestrate(
      'settle',
      { runId: input.claim.runId, attemptId: input.outcome.attemptId },
      null,
      (u) => m4aSettle(u, input),
    );
  }

  cancel(given: M4aCancelInput): Promise<M4aCancelResult> {
    const input = m4aSnapshot(given);
    return this.orchestrate(
      'cancel',
      { runId: input.runId, attemptId: this.attemptOf(input.runId) },
      m4aAuthorityContext(input.authority),
      (u) => m4aCancel(u, input),
    );
  }

  readExecution(given: M4aExecutionReadInput): Promise<M4aExecutionRead> {
    const input = m4aSnapshot(given);
    return this.orchestrate(
      'readExecution',
      { runId: input.claim.runId, attemptId: this.attemptOf(input.claim.runId) },
      null,
      (u) => m4aReadExecution(u, input),
    );
  }

  recordHeldObservation(given: M4aHeldObservationInput): Promise<M4aWrite<M4aObservationRecord>> {
    const input = m4aSnapshot(given);
    return this.orchestrate(
      'recordHeldObservation',
      { runId: input.claim.runId, attemptId: this.attemptOf(input.claim.runId) },
      null,
      (u) => m4aRecordHeldObservation(u, input),
    );
  }

  requestRevoke(given: M4aRevokeInput): Promise<M4aWrite<M4aRevocationRecord>> {
    const input = m4aSnapshot(given);
    return this.orchestrate(
      'requestRevoke',
      { runId: input.runId, attemptId: this.attemptOf(input.runId) },
      m4aAuthorityContext(input.authority),
      (u) => m4aRequestRevoke(u, input),
    );
  }

  recordRevocationAck(given: M4aRevocationAckInput): Promise<M4aWrite<M4aRevocationRecord>> {
    const input = m4aSnapshot(given);
    // The run the acknowledgement names, for the lookup after an unknown outcome: the store checks it under its lock.
    const named: unknown = (input.ack as { readonly runId?: unknown } | null | undefined)?.runId;
    const runId = typeof named === 'string' ? named : null;
    return this.orchestrate(
      'recordRevocationAck',
      { runId, attemptId: runId === null ? null : this.attemptOf(runId) },
      null,
      (u) => m4aRecordRevocationAck(u, input),
    );
  }

  recordNoEffectEvidence(given: M4aNoEffectEvidenceInput): Promise<M4aNoEffectEvidenceWrite> {
    const input = m4aSnapshot(given);
    // The run the evidence names, for the lookup after an unknown outcome: the store checks it under its lock.
    const named: unknown = (input.evidence as { readonly runId?: unknown } | null | undefined)
      ?.runId;
    const runId = typeof named === 'string' ? named : null;
    return this.orchestrate(
      'recordNoEffectEvidence',
      { runId, attemptId: runId === null ? null : this.attemptOf(runId) },
      m4aAuthorityContext(input.authority),
      (u) => m4aRecordNoEffectEvidence(u, input),
    );
  }

  readLost(given: M4aLostReadInput): Promise<M4aLostRead> {
    const input = m4aSnapshot(given);
    return this.orchestrate(
      'readLost',
      { runId: input.runId, attemptId: this.attemptOf(input.runId) },
      m4aAuthorityContext(input.authority),
      (u) => m4aReadLost(u, input),
    );
  }

  resolve(given: M4aResolveInput): Promise<M4aWrite<M4aAttemptRecord>> {
    const input = m4aSnapshot(given);
    return this.orchestrate(
      'resolve',
      { runId: input.runId, attemptId: this.attemptOf(input.runId) },
      m4aAuthorityContext(input.authority),
      (u) => m4aResolve(u, input),
    );
  }
}
