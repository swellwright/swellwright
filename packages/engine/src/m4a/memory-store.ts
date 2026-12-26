// The M4a store in memory: the rules of `operations.ts` over maps. One write at a time (a queue), on a staged copy that
// replaces the state only when the whole write went through, so a failure anywhere (the audit included) leaves nothing
// behind, as a transaction would. The strict audit is part of the staged state too: a write that did not commit has
// published no audit entry. Records go in and come out as deep copies, so a caller that changes an object it gave or
// got changes nothing the store holds. It models the store; it is not durable, and a restart of the process forgets it.

import { NotFoundError, StoreError } from '../store.js';
import {
  M4aCommitUnknownError,
  type M4aAttemptRecord,
  type M4aAuditFact,
  type M4aDecisionRecord,
  type M4aDispatchAbandon,
  type M4aDispatchClaim,
  type M4aDispatchClaimRequest,
  type M4aEventData,
  type M4aEventType,
  type M4aEvidenceRecord,
  type M4aObservationRecord,
  type M4aRequestRecord,
  type M4aRevocationRecord,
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
} from './records.js';
import {
  recordDecision,
  recordEvidence,
  recordObservation,
  recordOutcome,
  recordRequest,
  recordRevocationEffect,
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

interface State {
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

const copy = (state: State): State => clone(state);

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

export class MemoryM4aStore implements M4aStore {
  private state: State = {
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
  };
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: MemoryM4aStoreOptions = {}) {}

  /** The run the records belong to, as planned; in the database it is a row of the run store. Nobody holds it yet. */
  registerRun(
    runId: string,
    binding: { readonly workflowKey: string; readonly planHash: string },
  ): void {
    if (!this.state.runs.has(runId)) {
      this.state.runs.set(runId, []);
      this.state.rows.set(runId, {
        workflowKey: binding.workflowKey,
        planHash: binding.planHash,
        state: 'awaiting_approval',
        workerId: null,
        leaseExpiresAt: null,
        fence: 0,
      });
    }
  }

  /** What the run store does to the row (a claim, a takeover, a finish), in turn with the writes. */
  setRun(
    runId: string,
    change: Partial<Pick<M4aRunRow, 'state' | 'workerId' | 'leaseExpiresAt' | 'fence'>>,
  ): Promise<void> {
    return this.serial(() => {
      const row = this.state.rows.get(runId);
      if (row === undefined) {
        return Promise.reject(new NotFoundError(`There is no run ${runId}.`));
      }
      this.state = {
        ...this.state,
        rows: new Map(this.state.rows).set(runId, { ...row, ...change }),
      };
      return Promise.resolve();
    });
  }

  /** The events this store wrote for a run, oldest first. */
  listEvents(runId: string): readonly MemoryRunEvent[] {
    return clone(this.state.runs.get(runId) ?? []);
  }

  /** The strict audit entries of the writes that committed, oldest first. */
  listAudit(): readonly MemoryAuditEntry[] {
    return clone(this.state.audit);
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private write<T>(
    operation: string,
    ids: { readonly runId: string | null; readonly attemptId: string | null },
    body: (u: M4aUnit) => Promise<T>,
  ): Promise<T> {
    return this.serial(() =>
      guardedWrite(
        operation,
        ids,
        async () => {
          const staged = copy(this.state);
          const result = await body(this.unit(staged));
          await this.options.hooks?.beforeCommit?.(operation);
          this.state = staged;
          return clone(result);
        },
        this.options.hooks?.afterCommit,
      ),
    );
  }

  private unit(s: State): M4aUnit {
    const check = this.options.audit;
    const setAttempt = (record: M4aAttemptRecord): void => {
      s.attempts.set(record.attemptId, clone(record));
    };
    const read = <T>(value: T | undefined): Promise<T | null> =>
      Promise.resolve(value === undefined ? null : clone(value));
    return {
      lockKey: () => Promise.resolve(),
      lockRun: (runId) =>
        s.runs.has(runId)
          ? Promise.resolve()
          : Promise.reject(new NotFoundError(`There is no run ${runId}.`)),
      lockSlot: () => Promise.resolve(),
      run: (runId) => read(s.rows.get(runId)),
      keyOwner: (key) => read(s.keys.get(key)),
      request: (runId) => read(s.requests.get(runId)),
      requestByAttempt: (attemptId) =>
        read([...s.requests.values()].find((r) => r.attemptId === attemptId)),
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
      newerObservation: (observation) =>
        Promise.resolve(
          [...s.observations.values()].some(
            (o) =>
              o.observationId !== observation.observationId &&
              ((o.runId === observation.runId &&
                o.attemptId === observation.attemptId &&
                o.eventSeq > observation.eventSeq) ||
                (o.targetAlias === observation.targetAlias &&
                  o.targetEpoch === observation.targetEpoch &&
                  o.observedAt > observation.observedAt)),
          ),
        ),
      evidence: (id) => read(s.evidence.get(id)),
      evidenceUsed: (id) =>
        Promise.resolve([...s.attempts.values()].some((a) => a.resolution?.evidenceId === id)),
      emit: (runId, at, type, data) => {
        const events = s.runs.get(runId);
        if (events === undefined) {
          return Promise.reject(new NotFoundError(`There is no run ${runId}.`));
        }
        const seq = events.length + 1;
        events.push({ seq, at, type, data: clone(data) });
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

  recordRequest(input: NewM4aRequest): Promise<M4aWrite<M4aRequestRecord>> {
    return this.write(
      'recordRequest',
      { runId: input.plan.binding.runId, attemptId: input.plan.binding.attemptId },
      (u) => recordRequest(u, input),
    );
  }

  recordDecision(input: NewM4aDecision): Promise<M4aWrite<M4aDecisionRecord>> {
    return this.write('recordDecision', { runId: input.runId, attemptId: null }, (u) =>
      recordDecision(u, input),
    );
  }

  requestRevocation(input: NewM4aRevocation): Promise<M4aWrite<M4aRevocationRecord>> {
    return this.write('requestRevocation', { runId: input.runId, attemptId: null }, (u) =>
      requestRevocation(u, input),
    );
  }

  recordRevocationEffect(input: NewM4aRevocationEffect): Promise<M4aWrite<M4aRevocationRecord>> {
    return this.write('recordRevocationEffect', { runId: null, attemptId: null }, (u) =>
      recordRevocationEffect(u, input),
    );
  }

  reserve(input: NewM4aReservation): Promise<M4aWrite<M4aAttemptRecord>> {
    const attemptId = this.state.requests.get(input.runId)?.attemptId ?? null;
    return this.write('reserve', { runId: input.runId, attemptId }, (u) => reserve(u, input));
  }

  // A staged transition becomes `claimed` or `abandoned` only here, once `write` has replaced the state with the
  // staged one (its commit) and the answer is on its way.
  async claimDispatch(input: M4aDispatchClaimRequest): Promise<M4aDispatchClaim> {
    const ids = { runId: input.runId, attemptId: input.attemptId };
    const stage = await this.write('claimDispatch', ids, (u) => stageDispatch(u, input, 'claimed'));
    return { kind: stage === 'staged' ? 'claimed' : stage };
  }

  async abandonDispatch(input: M4aDispatchClaimRequest): Promise<M4aDispatchAbandon> {
    const ids = { runId: input.runId, attemptId: input.attemptId };
    const stage = await this.write('abandonDispatch', ids, (u) =>
      stageDispatch(u, input, 'abandoned'),
    );
    return { kind: stage === 'staged' ? 'abandoned' : stage };
  }

  recordObservation(input: NewM4aObservation): Promise<M4aWrite<M4aObservationRecord>> {
    return this.write(
      'recordObservation',
      { runId: input.runId, attemptId: input.attemptId },
      (u) => recordObservation(u, input),
    );
  }

  recordEvidence(input: NewM4aEvidence): Promise<M4aWrite<M4aEvidenceRecord>> {
    return this.write('recordEvidence', { runId: null, attemptId: input.attemptId }, (u) =>
      recordEvidence(u, input),
    );
  }

  recordOutcome(input: NewM4aOutcome): Promise<M4aWrite<M4aAttemptRecord>> {
    return this.write('recordOutcome', { runId: null, attemptId: input.attemptId }, (u) =>
      recordOutcome(u, input),
    );
  }

  resolveNoEffect(input: NewM4aResolution): Promise<M4aWrite<M4aAttemptRecord>> {
    return this.write(
      'resolveNoEffect',
      { runId: input.runId, attemptId: input.request.attemptId },
      (u) => resolveNoEffect(u, input),
    );
  }

  getRequest(runId: string): Promise<M4aRequestRecord | null> {
    return Promise.resolve(clone(this.state.requests.get(runId) ?? null));
  }

  findRequest(idempotencyKey: string): Promise<M4aRequestRecord | null> {
    const owner = this.state.keys.get(idempotencyKey);
    return Promise.resolve(
      owner?.kind === 'request' ? clone(this.state.requests.get(owner.runId) ?? null) : null,
    );
  }

  getDecision(runId: string): Promise<M4aDecisionRecord | null> {
    return Promise.resolve(clone(this.state.decisions.get(runId) ?? null));
  }

  getRevocation(approvalId: string): Promise<M4aRevocationRecord | null> {
    return Promise.resolve(clone(this.state.revocations.get(approvalId) ?? null));
  }

  getAttempt(attemptId: string): Promise<M4aAttemptRecord | null> {
    return Promise.resolve(clone(this.state.attempts.get(attemptId) ?? null));
  }

  listObservations(runId: string): Promise<readonly M4aObservationRecord[]> {
    return Promise.resolve(
      clone(
        [...this.state.observations.values()]
          .filter((o) => o.runId === runId)
          .sort((a, b) => a.eventSeq - b.eventSeq),
      ),
    );
  }

  getEvidence(evidenceId: string): Promise<M4aEvidenceRecord | null> {
    return Promise.resolve(clone(this.state.evidence.get(evidenceId) ?? null));
  }

  slotHead(targetEpoch: number, slot: string): Promise<M4aSlotHead | null> {
    return Promise.resolve(head(this.state, targetEpoch, slot));
  }
}

function head(s: State, epoch: number, slot: string): M4aSlotHead | null {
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
