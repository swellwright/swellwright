// Rows of the M4a read model for the tests, without a database (ADR 0057, Delivery PR 5a). `rowsOf` turns a view of the
// contract's examples back into the rows one snapshot would read, so that the projection of those rows can be compared
// with the example; `FakeDatabase` holds such rows in tables and answers the few reads the model makes, refusing every
// other call, so that a test sees what the model asked and that it asked nothing else. It proves the shape of the reads
// and of the transaction only; what PostgreSQL does with them is for the tests over a database.

import type { M4aObservationView, M4aRunView } from '@swellwright/contracts';
import type { Database } from '@swellwright/db';

import {
  M4A_PUBLIC_EVENT_TYPES,
  type M4aObservationRow,
  type M4aRunRows,
} from './m4a-read-model.js';

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
export type RunRows = Mutable<M4aRunRows>;

const date = (at: string): Date => new Date(at);
const dateOrNull = (at: string | null): Date | null => (at === null ? null : new Date(at));

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;

/** A copy with every instant in the form the read model writes (`toISOString`, with milliseconds). */
export function normalized<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (_key, field: unknown) =>
      typeof field === 'string' && ISO.test(field) ? new Date(field).toISOString() : field,
    ),
  ) as T;
}

export function observationRow(view: M4aObservationView, eventSeq: number): M4aObservationRow {
  return {
    observationId: view.id,
    attemptId: view.attemptId,
    purpose: view.purpose,
    observedAt: date(view.observedAt),
    targetAlias: view.targetAlias,
    targetEpoch: view.targetEpoch,
    accessRevision: view.accessRevision,
    destinationRevision: view.destinationRevision,
    slotFinding: view.slot,
    ownerAttemptId: view.ownerAttemptId,
    unrelatedEntries: view.unrelatedEntries,
    noLateWriter: view.noLateWriter,
    ledger: view.ledger,
    eventSeq,
  };
}

/** The rows a snapshot would read for a view of the examples (which always has its approval). */
export function rowsOf(view: M4aRunView): RunRows {
  const approval = view.approval;
  if (approval === null) {
    throw new Error('The examples all have an approval.');
  }
  const attempt = view.attempt;
  const resolution = view.resolution;
  const revocation = approval.revocation;
  const observations = view.observations.map((seen, index) => observationRow(seen, 100 + index));
  const dispatch =
    attempt === null
      ? null
      : attempt.dispatchedAt !== null
        ? { kind: 'claimed', at: date(attempt.dispatchedAt) }
        : attempt.resolvedAt !== null
          ? { kind: 'abandoned', at: date(attempt.resolvedAt) }
          : null;
  const released = attempt?.guard.state === 'released';
  const releasedAt = attempt?.guard.releasedAt ?? null;
  const basis =
    attempt?.outcome === 'rollback_partial'
      ? observations.filter((row) => row.attemptId === attempt.id).at(-1)?.observationId
      : undefined;
  const requiredIds = [
    ...new Set(
      [attempt?.verifiedByObservationId, resolution?.observationId, basis].filter(
        (id): id is string => typeof id === 'string',
      ),
    ),
  ];
  return {
    run: {
      id: view.id,
      state: view.state,
      risk: 'high',
      createdAt: date(view.createdAt),
      finishedAt: dateOrNull(view.finishedAt),
      cancelRequestedAt: dateOrNull(view.cancelRequestedAt),
    },
    request: {
      runId: view.id,
      direction: view.direction,
      action: view.plan.action,
      mode: view.mode,
      planHash: view.plan.planHash,
      envelopeHash: view.plan.binding.envelopeHash,
      approvalId: approval.id,
      attemptId: view.plan.binding.attemptId,
      rollbackOfRunId: view.rollbackOfRunId,
      rollbackOfAttemptId: view.plan.binding.rollbackOfAttemptId,
      plan: structuredClone(view.plan),
      requestedById: view.requestedBy?.id ?? null,
      requestedByName: view.requestedBy?.name ?? null,
      requestedAt: date(approval.requestedAt),
    },
    decision:
      approval.decidedBy === null || approval.decidedAt === null
        ? null
        : {
            approvalId: approval.id,
            decision: approval.state === 'rejected' ? 'rejected' : 'approved',
            decidedById: approval.decidedBy.id,
            decidedByName: approval.decidedBy.name,
            selfApproval: approval.selfApproval,
            stepUp: approval.stepUp,
            decidedAt: date(approval.decidedAt),
            validUntil: dateOrNull(approval.validUntil),
          },
    revocation:
      revocation === null
        ? null
        : { approvalId: approval.id, requestedAt: date(revocation.requestedAt) },
    effect:
      revocation?.state === 'effective' &&
      revocation.effectiveAt !== null &&
      revocation.receiverSeq !== null
        ? {
            receiverSeq: revocation.receiverSeq,
            effectiveAt: date(revocation.effectiveAt),
            eventSeq: 300,
          }
        : null,
    attempt:
      attempt === null
        ? null
        : {
            attemptId: attempt.id,
            approvalId: attempt.approvalId,
            direction: attempt.direction,
            rollbackOfAttemptId: attempt.rollbackOfAttemptId,
            reservedAt: date(attempt.reservedAt),
            eventSeq: 50,
          },
    dispatch,
    outcome:
      attempt?.outcome == null || attempt.resolvedAt === null || dispatch === null
        ? null
        : {
            outcome: attempt.outcome,
            failure: attempt.failure,
            uncertainty: attempt.uncertainty,
            openSlotAbsent: attempt.unverified.includes('slot_absent'),
            openUnrelatedEntries: attempt.unverified.includes('unrelated_entries_unchanged'),
            openGuardRetained: attempt.unverified.includes('guard_retained'),
            dispatchKind: dispatch.kind,
            admittedAt: dateOrNull(attempt.admission?.admittedAt ?? null),
            admissionReceiverSeq: attempt.admission?.receiverSeq ?? null,
            verifiedByObservationId: attempt.verifiedByObservationId,
            guard: released && resolution === null ? 'released' : 'retained',
            resolvedAt: date(attempt.resolvedAt),
            eventSeq: 900,
          },
    release:
      releasedAt === null
        ? null
        : {
            kind: resolution === null ? 'outcome' : 'resolution',
            releasedAt: date(releasedAt),
          },
    resolution:
      resolution === null
        ? null
        : {
            resolutionId: resolution.id,
            kind: resolution.kind,
            evidenceId: resolution.evidenceId,
            observationId: resolution.observationId,
            resolvedById: resolution.resolvedBy.id,
            resolvedByName: resolution.resolvedBy.name,
            stepUp: resolution.stepUp,
            resolvedAt: date(resolution.resolvedAt),
          },
    evidence:
      resolution === null
        ? null
        : {
            senderAccounted: true,
            queuedDeliveryAccounted: true,
            receiverAccounted: true,
            noEffectProven: true,
            noRemainingWriterProven: true,
            slotOwnershipConfirmed: true,
            slotRevisionConfirmed: true,
          },
    newest: [...observations].reverse().slice(0, 50),
    required: observations.filter((row) => requiredIds.includes(row.observationId)),
    requiredIds,
    rollbackRunId: view.rollbackRunId,
    latestEventSeq: view.latestEventSeq,
    reservedEventSeq: approval.reservedEventSeq,
    revokedEventSeq: revocation?.recordedEventSeq ?? null,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// A database that only answers reads.

type Row = Record<string, unknown>;
const READS: ReadonlySet<string> = new Set(['findUnique', 'findFirst', 'findMany', 'count']);
const MODELS = [
  'run',
  'runEvent',
  'm4aRequest',
  'm4aDecision',
  'm4aRevocation',
  'm4aRevocationEffect',
  'm4aAttempt',
  'm4aDispatch',
  'm4aOutcome',
  'm4aGuardRelease',
  'm4aResolution',
  'm4aEvidence',
  'm4aObservation',
] as const;
export type Model = (typeof MODELS)[number];

function compare(a: unknown, b: unknown): number {
  const x = a instanceof Date ? a.getTime() : a;
  const y = b instanceof Date ? b.getTime() : b;
  if (typeof x === 'number' && typeof y === 'number') {
    return x - y;
  }
  if (typeof x === 'bigint' && typeof y === 'bigint') {
    return x < y ? -1 : x > y ? 1 : 0;
  }
  return String(x).localeCompare(String(y));
}

function matches(row: Row, where: Row | undefined): boolean {
  for (const [key, condition] of Object.entries(where ?? {})) {
    const value = row[key];
    if (condition !== null && typeof condition === 'object' && !(condition instanceof Date)) {
      for (const [operator, operand] of Object.entries(condition)) {
        const ok =
          operator === 'in'
            ? (operand as unknown[]).includes(value)
            : operator === 'lt'
              ? compare(value, operand) < 0
              : operator === 'lte'
                ? compare(value, operand) <= 0
                : null;
        if (ok === null) {
          throw new Error(`The fake database does not know the operator ${operator}.`);
        }
        if (!ok) {
          return false;
        }
      }
      continue;
    }
    if (compare(value, condition) !== 0 || typeof value !== typeof condition) {
      return false;
    }
  }
  return true;
}

/** The arguments of a read, as the fake database sees them. */
export interface FakeReadArgs {
  readonly where?: Row;
  readonly select?: Readonly<Record<string, boolean>>;
  readonly orderBy?: Readonly<Record<string, 'asc' | 'desc'>>;
  readonly skip?: number;
  readonly take?: number;
}

function picked(row: Row, select: FakeReadArgs['select']): Row {
  if (select === undefined) {
    throw new Error('Every read of the model names its fields.');
  }
  return Object.fromEntries(
    Object.entries(select)
      .filter(([, wanted]) => wanted)
      .map(([key]) => {
        if (!Object.hasOwn(row, key)) {
          throw new Error(`The fake row has no field ${key}.`);
        }
        return [key, structuredClone(row[key])];
      }),
  );
}

function query(rows: readonly Row[], args: FakeReadArgs): Row[] {
  let found = rows.filter((row) => matches(row, args.where));
  const [[field, direction] = []] = Object.entries(args.orderBy ?? {});
  if (field !== undefined) {
    found = [...found].sort(
      (a, b) => compare(a[field], b[field]) * (direction === 'desc' ? -1 : 1),
    );
  }
  return found.slice(
    args.skip ?? 0,
    args.take === undefined ? undefined : (args.skip ?? 0) + args.take,
  );
}

/**
 * Tables of rows and a client over them that answers the reads of the model in a transaction, recording each call. Any
 * other call (a write, a raw query other than the read-only statement, a read outside the transaction) is refused.
 */
export class FakeDatabase {
  readonly tables: Record<Model, Row[]> = Object.fromEntries(
    MODELS.map((model) => [model, [] as Row[]]),
  ) as Record<Model, Row[]>;
  /** Every call in a transaction, in order: `model.method` or the raw statement. */
  readonly calls: string[] = [];
  /** Every read with its arguments, in order. */
  readonly reads: { readonly call: string; readonly args: FakeReadArgs }[] = [];
  /** The options of each transaction. */
  readonly transactions: unknown[] = [];
  /** Calls outside a transaction, and refused calls: none is expected. */
  readonly refused: string[] = [];
  /** A read (`model.method`) that fails as a driver would, with this error. */
  failing: { readonly call: string; readonly error: Error } | null = null;

  get database(): Database {
    const tx = new Proxy(
      {},
      {
        get: (_target, name) => {
          if (name === '$executeRaw') {
            return (strings: TemplateStringsArray, ...values: unknown[]) => {
              this.calls.push(strings.join('?').trim());
              if (values.length > 0 || strings.join('?').trim() !== 'SET TRANSACTION READ ONLY') {
                this.refused.push(`raw ${strings.join('?')}`);
                return Promise.reject(new Error('Only the read-only statement is expected.'));
              }
              return Promise.resolve(0);
            };
          }
          if (typeof name === 'string' && (MODELS as readonly string[]).includes(name)) {
            return this.delegate(name as Model);
          }
          this.refused.push(`tx.${String(name)}`);
          return undefined;
        },
      },
    );
    const client = new Proxy(
      {},
      {
        get: (_target, name) => {
          if (name === '$transaction') {
            return async (work: (inner: unknown) => Promise<unknown>, options?: unknown) => {
              this.transactions.push(options);
              return work(tx);
            };
          }
          if (name === 'then') {
            return undefined;
          }
          this.refused.push(`client.${String(name)}`);
          throw new Error(`The model read ${String(name)} outside its transaction.`);
        },
      },
    );
    return { client } as unknown as Database;
  }

  private delegate(model: Model): unknown {
    return new Proxy(
      {},
      {
        get: (_target, method) => {
          if (typeof method !== 'string' || !READS.has(method)) {
            this.refused.push(`${model}.${String(method)}`);
            return () => Promise.reject(new Error(`${model}.${String(method)} is not a read.`));
          }
          return (args: FakeReadArgs) => {
            this.calls.push(`${model}.${method}`);
            this.reads.push({ call: `${model}.${method}`, args });
            if (this.failing?.call === `${model}.${method}`) {
              return Promise.reject(this.failing.error);
            }
            const found = query(this.tables[model], args);
            if (method === 'count') {
              return Promise.resolve(found.length);
            }
            if (method === 'findMany') {
              return Promise.resolve(found.map((row) => picked(row, args.select)));
            }
            const first = found[0];
            return Promise.resolve(first === undefined ? null : picked(first, args.select));
          };
        },
      },
    );
  }
}

export interface StoredEvent {
  readonly type: string;
  readonly data: Row;
  readonly at: string;
}

/**
 * The events the writers would have stored for a view, with the engine's own (claims, steps, locks, the end of a run)
 * between them, and the rows with the numbers of the events they were written in.
 */
export function storedHistory(view: M4aRunView): { rows: RunRows; events: StoredEvent[] } {
  const rows = rowsOf(view);
  const events: StoredEvent[] = [];
  const add = (type: string, data: Row, at: string): number => {
    events.push({ type, data, at });
    return events.length;
  };
  const approval = view.approval;
  const attempt = view.attempt;
  add(
    'run.created',
    { workflowKey: view.plan.workflowKey, planHash: view.plan.planHash, steps: 2 },
    view.createdAt,
  );
  add('run.request_approval', { from: 'planned', to: 'awaiting_approval' }, view.createdAt);
  if (approval?.decidedAt != null) {
    if (approval.state === 'rejected') {
      add('run.reject', {}, approval.decidedAt);
    } else {
      add('run.approve', { step_up: approval.stepUp }, approval.decidedAt);
    }
  }
  if (attempt !== null && rows.attempt !== null) {
    add('run.claim', { fence: 1, workerId: 'm4a-worker' }, attempt.reservedAt);
    add('lock.acquire', { key: 'server:lab-one' }, attempt.reservedAt);
    rows.attempt = {
      ...rows.attempt,
      eventSeq: add('m4a.attempt.reserved', { guard: 'held' }, attempt.reservedAt),
    };
  }
  if (approval?.revocation != null) {
    add('m4a.approval.revocation', { state: 'pending' }, approval.revocation.requestedAt);
  }
  if (attempt?.dispatchedAt != null) {
    add('step.start', { index: 0 }, attempt.dispatchedAt);
    add('m4a.attempt.dispatched', {}, attempt.dispatchedAt);
  }
  if (view.cancelRequestedAt !== null) {
    add('run.cancel_requested', { auditSeq: 17 }, view.cancelRequestedAt);
  }
  const seen = new Map<string, number>();
  for (const observation of view.observations) {
    seen.set(
      observation.id,
      add(
        'm4a.observation.recorded',
        {
          purpose: observation.purpose,
          slot: observation.slot,
          no_late_writer: observation.noLateWriter,
          ledger: observation.ledger,
        },
        observation.observedAt,
      ),
    );
  }
  const renumber = (row: M4aObservationRow): M4aObservationRow => ({
    ...row,
    eventSeq: seen.get(row.observationId) ?? row.eventSeq,
  });
  rows.newest = rows.newest.map(renumber);
  rows.required = rows.required.map(renumber);
  const revocation = approval?.revocation;
  if (
    revocation?.state === 'effective' &&
    revocation.effectiveAt !== null &&
    rows.effect !== null
  ) {
    rows.effect = {
      ...rows.effect,
      eventSeq: add('m4a.approval.revocation', { state: 'effective' }, revocation.effectiveAt),
    };
  }
  if (attempt?.outcome != null && attempt.resolvedAt !== null && rows.outcome !== null) {
    rows.outcome = {
      ...rows.outcome,
      eventSeq: add(
        'm4a.attempt.resolved',
        {
          outcome: attempt.outcome,
          ...(attempt.uncertainty === null ? {} : { uncertainty: attempt.uncertainty }),
          ...(attempt.failure === null ? {} : { failure: attempt.failure }),
          guard: rows.outcome.guard === 'released' ? 'released' : 'held',
          run_state: view.resolution === null ? view.state : 'awaiting_input',
        },
        attempt.resolvedAt,
      ),
    };
    add('step.succeed', { index: 0, undo: 0 }, attempt.resolvedAt);
  }
  if (view.resolution !== null) {
    add(
      'm4a.resolution.recorded',
      { kind: 'proven_no_effect', guard: 'released', run_state: 'awaiting_input' },
      view.resolution.resolvedAt,
    );
  }
  if (view.finishedAt !== null) {
    add('run.finish', { to: view.state }, view.finishedAt);
  }
  return { rows, events };
}

/** How many of the stored events the API shows. */
export const publicCount = (events: readonly StoredEvent[]): number =>
  events.filter((event) => (M4A_PUBLIC_EVENT_TYPES as readonly string[]).includes(event.type))
    .length;

/** Puts the history of a view in the tables of a fake database. */
export function seed(db: FakeDatabase, view: M4aRunView, auditSeq = 1n): RunRows {
  const { rows, events } = storedHistory(view);
  const runId = view.id;
  db.tables.run.push({ ...rows.run, workflowKey: view.plan.workflowKey });
  db.tables.m4aRequest.push({ ...rows.request, auditSeq });
  events.forEach((event, index) => {
    db.tables.runEvent.push({
      runId,
      seq: index + 1,
      at: new Date(event.at),
      type: event.type,
      data: event.data,
    });
  });
  const runOf = { runId };
  if (rows.decision !== null) db.tables.m4aDecision.push({ ...rows.decision, ...runOf });
  if (rows.revocation !== null) db.tables.m4aRevocation.push({ ...rows.revocation, ...runOf });
  if (rows.effect !== null && rows.revocation !== null) {
    db.tables.m4aRevocationEffect.push({ ...rows.effect, approvalId: rows.revocation.approvalId });
  }
  const attemptId = rows.request.attemptId;
  if (rows.attempt !== null) db.tables.m4aAttempt.push({ ...rows.attempt, ...runOf });
  if (rows.dispatch !== null) db.tables.m4aDispatch.push({ ...rows.dispatch, attemptId });
  if (rows.outcome !== null) db.tables.m4aOutcome.push({ ...rows.outcome, attemptId });
  if (rows.release !== null) db.tables.m4aGuardRelease.push({ ...rows.release, attemptId });
  if (rows.resolution !== null) {
    db.tables.m4aResolution.push({ ...rows.resolution, attemptId });
    db.tables.m4aEvidence.push({ ...rows.evidence, evidenceId: rows.resolution.evidenceId });
  }
  for (const row of rows.newest) {
    db.tables.m4aObservation.push({ ...row, ...runOf });
  }
  return rows;
}
