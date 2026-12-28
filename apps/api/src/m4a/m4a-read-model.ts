// The read side of the M4a runs (ADR 0057, Delivery PR 5a): `GET /runs/{id}` and `GET /runs/{id}/events`. Everything a
// read shows comes from what the database committed, read in one snapshot (a RepeatableRead, read-only transaction), so
// the run, its approval, its attempt, its observations and the numbers of its events always belong to the same moment.
// A read asks no receiver, takes no advisory or resource lock and writes nothing; it does not go through the run store,
// the orchestration or the executor. Every field is selected and mapped by name, and the result is checked against the
// contract before it is returned: a stored record that does not fit answers 500, and neither its values nor the issues
// of the check leave the server (the message names only the field of the contract). A failure of the database is
// replaced at the boundary of the read by a fixed error that keeps only its class and Prisma code.

import { HttpException, NotFoundException } from '@nestjs/common';
import {
  M4A_EVENTS_PAGE_DEFAULT,
  M4A_UNVERIFIED,
  M4aEventPageSchema,
  M4aPlanSchema,
  M4aRunViewSchema,
  type M4aActor,
  type M4aApprovalState,
  type M4aEvent,
  type M4aEventPage,
  type M4aEventsQuery,
  type M4aObservationView,
  type M4aPlan,
  type M4aRunView,
  type M4aStaleReason,
} from '@swellwright/contracts';
import { type Database, Prisma } from '@swellwright/db';
import { m4aApprovalLapsed } from '@swellwright/engine';
import type { z } from 'zod';

import { requireDatabase } from '../auth/context.js';

/** The kinds of run events the API shows, as the contract lists them (`M4aEventSchema`); every other kind is the engine's own. */
export const M4A_PUBLIC_EVENT_TYPES = [
  'run.created',
  'run.request_approval',
  'run.approve',
  'run.reject',
  'run.cancel_requested',
  'm4a.approval.revocation',
  'm4a.attempt.reserved',
  'm4a.attempt.dispatched',
  'm4a.attempt.resolved',
  'm4a.observation.recorded',
  'm4a.resolution.recorded',
] as const satisfies readonly M4aEvent['type'][];
type PublicType = (typeof M4A_PUBLIC_EVENT_TYPES)[number];

/**
 * The facts each kind shows, copied by name from what the writer stored and nothing else: `run.created` stores the
 * workflow, the plan hash and the number of steps and shows only the risk (of the run row); `run.cancel_requested`
 * stores the number of its audit entry and shows nothing.
 */
const EVENT_FACTS: Readonly<Record<PublicType, readonly string[]>> = {
  'run.created': [],
  'run.request_approval': [],
  'run.approve': ['step_up'],
  'run.reject': [],
  'run.cancel_requested': [],
  'm4a.approval.revocation': ['state'],
  'm4a.attempt.reserved': ['guard'],
  'm4a.attempt.dispatched': [],
  'm4a.attempt.resolved': ['outcome', 'uncertainty', 'failure', 'guard', 'run_state'],
  'm4a.observation.recorded': ['purpose', 'slot', 'no_late_writer', 'ledger'],
  'm4a.resolution.recorded': ['kind', 'guard', 'run_state'],
};

/** At most this many observations in a view (the contract's limit). */
const OBSERVATIONS_SHOWN = 50;

/** The run states that only follow a granted decision: a run in one of them without it is not shown. */
const GRANTED_STATES: ReadonlySet<string> = new Set([
  'queued',
  'running',
  'paused',
  'succeeded',
  'rollback_requested',
  'rolling_back',
  'rolled_back',
  'rollback_partial',
]);
/** The outcomes that stand on the receiver's record of an admission and cannot be stored without it. */
const ADMITTED_OUTCOMES: ReadonlySet<string> = new Set([
  'succeeded',
  'rolled_back',
  'rollback_partial',
]);
/** The states that a decision moves a run out of, in the transaction that records it. */
const UNDECIDED_STATES: ReadonlySet<string> = new Set(['planned', 'awaiting_approval']);

/**
 * A stored M4a run that does not match the contract. It answers 500 (`internal_error`, "Internal error."), and its
 * message, which the server logs, names only the part of the contract that failed, never a stored value.
 */
export class M4aReadError extends Error {
  constructor(what: string) {
    super(`A stored M4a run does not match the contract: ${what}.`);
    this.name = 'M4aReadError';
  }
}

const notFound = (): NotFoundException => new NotFoundException('There is no such run.');

/** The parsed value, or a read error that names the paths of the issues (keys of the contract, not stored values). */
function checked<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const paths = result.error.issues.map((issue) =>
      issue.path.length === 0 ? '(root)' : issue.path.map(String).join('.'),
    );
    throw new M4aReadError(`${what} (${[...new Set(paths)].join(', ')})`);
  }
  return result.data;
}

const iso = (at: Date): string => at.toISOString();
const isoOrNull = (at: Date | null): string | null => (at === null ? null : at.toISOString());

/** A person as the record names them: both parts or none. */
function actorOf(id: string | null, name: string | null, what: string): M4aActor | null {
  if (id === null && name === null) {
    return null;
  }
  if (id === null || name === null) {
    throw new M4aReadError(`${what} is named in part`);
  }
  return { id, name };
}

// ---------------------------------------------------------------------------------------------------------------
// The rows, as one snapshot reads them.

type Tx = Prisma.TransactionClient;

const PUBLIC_TYPES = { in: [...M4A_PUBLIC_EVENT_TYPES] };

const RUN = {
  id: true,
  state: true,
  risk: true,
  createdAt: true,
  finishedAt: true,
  cancelRequestedAt: true,
} as const;
const REQUEST = {
  runId: true,
  direction: true,
  action: true,
  mode: true,
  planHash: true,
  envelopeHash: true,
  approvalId: true,
  attemptId: true,
  rollbackOfRunId: true,
  rollbackOfAttemptId: true,
  plan: true,
  requestedById: true,
  requestedByName: true,
  requestedAt: true,
} as const;
const DECISION = {
  approvalId: true,
  decision: true,
  decidedById: true,
  decidedByName: true,
  selfApproval: true,
  stepUp: true,
  decidedAt: true,
  validUntil: true,
} as const;
const REVOCATION = { approvalId: true, requestedAt: true } as const;
const EFFECT = { receiverSeq: true, effectiveAt: true, eventSeq: true } as const;
const ATTEMPT = {
  attemptId: true,
  approvalId: true,
  direction: true,
  rollbackOfAttemptId: true,
  reservedAt: true,
  eventSeq: true,
} as const;
const DISPATCH = { kind: true, at: true } as const;
const OUTCOME = {
  outcome: true,
  failure: true,
  uncertainty: true,
  openSlotAbsent: true,
  openUnrelatedEntries: true,
  openGuardRetained: true,
  dispatchKind: true,
  admittedAt: true,
  admissionReceiverSeq: true,
  verifiedByObservationId: true,
  guard: true,
  resolvedAt: true,
  eventSeq: true,
} as const;
const RELEASE = { kind: true, releasedAt: true } as const;
const RESOLUTION = {
  resolutionId: true,
  kind: true,
  evidenceId: true,
  observationId: true,
  resolvedById: true,
  resolvedByName: true,
  stepUp: true,
  resolvedAt: true,
} as const;
const EVIDENCE = {
  senderAccounted: true,
  queuedDeliveryAccounted: true,
  receiverAccounted: true,
  noEffectProven: true,
  noRemainingWriterProven: true,
  slotOwnershipConfirmed: true,
  slotRevisionConfirmed: true,
} as const;
const OBSERVATION = {
  observationId: true,
  attemptId: true,
  purpose: true,
  observedAt: true,
  targetAlias: true,
  targetEpoch: true,
  accessRevision: true,
  destinationRevision: true,
  slotFinding: true,
  ownerAttemptId: true,
  unrelatedEntries: true,
  noLateWriter: true,
  ledger: true,
  eventSeq: true,
} as const;

export type M4aObservationRow = Prisma.M4aObservationGetPayload<{ select: typeof OBSERVATION }>;

/** What one snapshot read of a run; the projection makes the view of it. */
export interface M4aRunRows {
  readonly run: Prisma.RunGetPayload<{ select: typeof RUN }>;
  readonly request: Prisma.M4aRequestGetPayload<{ select: typeof REQUEST }>;
  readonly decision: Prisma.M4aDecisionGetPayload<{ select: typeof DECISION }> | null;
  readonly revocation: Prisma.M4aRevocationGetPayload<{ select: typeof REVOCATION }> | null;
  readonly effect: Prisma.M4aRevocationEffectGetPayload<{ select: typeof EFFECT }> | null;
  readonly attempt: Prisma.M4aAttemptGetPayload<{ select: typeof ATTEMPT }> | null;
  readonly dispatch: Prisma.M4aDispatchGetPayload<{ select: typeof DISPATCH }> | null;
  readonly outcome: Prisma.M4aOutcomeGetPayload<{ select: typeof OUTCOME }> | null;
  readonly release: Prisma.M4aGuardReleaseGetPayload<{ select: typeof RELEASE }> | null;
  readonly resolution: Prisma.M4aResolutionGetPayload<{ select: typeof RESOLUTION }> | null;
  readonly evidence: Prisma.M4aEvidenceGetPayload<{ select: typeof EVIDENCE }> | null;
  /** The newest observations of the run, newest first, at most 50. */
  readonly newest: readonly M4aObservationRow[];
  /** The observations an outcome or a resolution rests on, wherever they are among the run's. */
  readonly required: readonly M4aObservationRow[];
  /** The IDs of those, as the records name them (a missing one is a broken record). */
  readonly requiredIds: readonly string[];
  /** The latest rollback run requested for an apply run, in the order of their audit entries. */
  readonly rollbackRunId: string | null;
  /** The public event numbers: the last one, of the reservation and of an effective revocation. */
  readonly latestEventSeq: number;
  readonly reservedEventSeq: number | null;
  readonly revokedEventSeq: number | null;
}

/**
 * The public number of the stored event `raw`: how many public events of the run come up to it. The event itself must be
 * of the kind that the record says it wrote (and, for an effective revocation, say that it is effective), so that a number
 * shown always points at the event it names.
 */
async function publicSeqOf(
  tx: Tx,
  runId: string,
  raw: number,
  type: PublicType,
  state?: string,
): Promise<number> {
  const event = await tx.runEvent.findFirst({
    where: { runId, seq: raw },
    select: { type: true, data: true },
  });
  if (event?.type !== type) {
    throw new M4aReadError(`the event of a record is not ${type}`);
  }
  if (state !== undefined) {
    const data = event.data;
    const said =
      typeof data === 'object' && data !== null && !Array.isArray(data) ? data['state'] : undefined;
    if (said !== state) {
      throw new M4aReadError(`the event ${type} of a record does not say ${state}`);
    }
  }
  return tx.runEvent.count({ where: { runId, type: PUBLIC_TYPES, seq: { lte: raw } } });
}

/**
 * The rows of the run, or null when there is no such M4a run. The first read is of the request, so that an unknown ID and
 * a run of the engine that is not an M4a run take the same calls. `between` runs after it (a test's seam).
 */
export async function readM4aRunRows(
  tx: Tx,
  runId: string,
  between: () => Promise<void>,
): Promise<M4aRunRows | null> {
  const request = await tx.m4aRequest.findUnique({ where: { runId }, select: REQUEST });
  if (request === null) {
    return null;
  }
  await between();
  const run = await tx.run.findUnique({ where: { id: runId }, select: RUN });
  if (run === null) {
    // A key of the request names the run: in one snapshot, a request without its run is a broken record.
    throw new M4aReadError('the request has no run');
  }
  const decision = await tx.m4aDecision.findUnique({ where: { runId }, select: DECISION });
  const revocation = await tx.m4aRevocation.findUnique({
    where: { approvalId: request.approvalId },
    select: REVOCATION,
  });
  const effect =
    revocation === null
      ? null
      : await tx.m4aRevocationEffect.findUnique({
          where: { approvalId: request.approvalId },
          select: EFFECT,
        });
  const attempt = await tx.m4aAttempt.findUnique({
    where: { attemptId: request.attemptId },
    select: ATTEMPT,
  });
  const of = { where: { attemptId: request.attemptId } };
  const dispatch =
    attempt === null ? null : await tx.m4aDispatch.findUnique({ ...of, select: DISPATCH });
  const outcome =
    attempt === null ? null : await tx.m4aOutcome.findUnique({ ...of, select: OUTCOME });
  const release =
    attempt === null ? null : await tx.m4aGuardRelease.findUnique({ ...of, select: RELEASE });
  const resolution =
    attempt === null ? null : await tx.m4aResolution.findUnique({ ...of, select: RESOLUTION });
  const evidence =
    resolution === null
      ? null
      : await tx.m4aEvidence.findUnique({
          where: { evidenceId: resolution.evidenceId },
          select: EVIDENCE,
        });
  // A partial rollback stands on the newest look of its attempt before its outcome (the settlement's basis). The look
  // is of this run, so the read goes by the index of the run's observations in the order of their events.
  const basis =
    outcome?.outcome === 'rollback_partial'
      ? await tx.m4aObservation.findFirst({
          where: { runId, attemptId: request.attemptId, eventSeq: { lt: outcome.eventSeq } },
          orderBy: { eventSeq: 'desc' },
          select: { observationId: true },
        })
      : null;
  if (outcome?.outcome === 'rollback_partial' && basis === null) {
    throw new M4aReadError('a partial rollback has no observation to stand on');
  }
  const requiredIds = [
    ...new Set(
      [
        outcome?.verifiedByObservationId ?? null,
        resolution?.observationId ?? null,
        basis?.observationId ?? null,
      ].filter((id): id is string => id !== null),
    ),
  ];
  const newest = await tx.m4aObservation.findMany({
    where: { runId },
    orderBy: { eventSeq: 'desc' },
    take: OBSERVATIONS_SHOWN,
    select: OBSERVATION,
  });
  const required =
    requiredIds.length === 0
      ? []
      : await tx.m4aObservation.findMany({
          where: { runId, observationId: { in: requiredIds } },
          select: OBSERVATION,
        });
  const rollback =
    request.direction === 'apply'
      ? await tx.m4aRequest.findFirst({
          where: { rollbackOfRunId: runId },
          orderBy: { auditSeq: 'desc' },
          select: { runId: true },
        })
      : null;
  const latestEventSeq = await tx.runEvent.count({ where: { runId, type: PUBLIC_TYPES } });
  const reservedEventSeq =
    attempt === null
      ? null
      : await publicSeqOf(tx, runId, attempt.eventSeq, 'm4a.attempt.reserved');
  const revokedEventSeq =
    effect === null
      ? null
      : await publicSeqOf(tx, runId, effect.eventSeq, 'm4a.approval.revocation', 'effective');
  return {
    run,
    request,
    decision,
    revocation,
    effect,
    attempt,
    dispatch,
    outcome,
    release,
    resolution,
    evidence,
    newest,
    required,
    requiredIds,
    rollbackRunId: rollback?.runId ?? null,
    latestEventSeq,
    reservedEventSeq,
    revokedEventSeq,
  };
}

/** What one snapshot read of a page of events: the risk of the run, and the public events from `after` on (one more than asked). */
export interface M4aEventRows {
  readonly risk: string;
  readonly rows: readonly { readonly at: Date; readonly type: string; readonly data: unknown }[];
}

export async function readM4aEventRows(
  tx: Tx,
  runId: string,
  after: number,
  limit: number,
  between: () => Promise<void>,
): Promise<M4aEventRows | null> {
  const request = await tx.m4aRequest.findUnique({ where: { runId }, select: { runId: true } });
  if (request === null) {
    return null;
  }
  await between();
  const run = await tx.run.findUnique({ where: { id: runId }, select: { risk: true } });
  if (run === null) {
    throw new M4aReadError('the request has no run');
  }
  // The public events are numbered from 1 in their stored order after the engine's own are left out, so the number of
  // an event is its place among them: a page past `after` skips exactly `after` of them.
  const total = await tx.runEvent.count({ where: { runId, type: PUBLIC_TYPES } });
  const rows =
    after >= total
      ? []
      : await tx.runEvent.findMany({
          where: { runId, type: PUBLIC_TYPES },
          orderBy: { seq: 'asc' },
          skip: after,
          take: limit + 1,
          select: { at: true, type: true, data: true },
        });
  return { risk: run.risk, rows };
}

// ---------------------------------------------------------------------------------------------------------------
// The projection. Pure: the same rows and time always give the same view.

const isPublic = (type: string): type is PublicType => Object.hasOwn(EVENT_FACTS, type);

/** The facts of one event, by name from its kind's list; nothing else the writer stored. */
function factsOf(type: string, data: unknown, risk: string): Record<string, unknown> {
  if (!isPublic(type)) {
    throw new M4aReadError('an event of a kind the contract does not show');
  }
  if (type === 'run.created') {
    return { risk };
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new M4aReadError(`the facts of an event ${type} are not an object`);
  }
  const stored = data as Record<string, unknown>;
  const facts: Record<string, unknown> = {};
  for (const key of EVENT_FACTS[type]) {
    if (Object.hasOwn(stored, key)) {
      facts[key] = stored[key];
    }
  }
  return facts;
}

/** The page of events of `rows` (read with `take: limit + 1`), numbered from `after + 1`. */
export function projectM4aEventPage(
  rows: M4aEventRows,
  after: number,
  limit: number,
): M4aEventPage {
  const events = rows.rows.slice(0, limit).map((row, index) => ({
    seq: after + index + 1,
    at: iso(row.at),
    type: row.type,
    data: factsOf(row.type, row.data, rows.risk),
  }));
  return checked(
    M4aEventPageSchema,
    { events, nextAfter: events.at(-1)?.seq ?? after, hasMore: rows.rows.length > limit },
    'the page of events',
  );
}

function observationView(row: M4aObservationRow): M4aObservationView {
  return {
    id: row.observationId,
    attemptId: row.attemptId,
    purpose: row.purpose as M4aObservationView['purpose'],
    observedAt: iso(row.observedAt),
    targetAlias: row.targetAlias,
    targetEpoch: row.targetEpoch,
    accessRevision: row.accessRevision,
    destinationRevision: row.destinationRevision,
    slot: row.slotFinding as M4aObservationView['slot'],
    ownerAttemptId: row.ownerAttemptId,
    unrelatedEntries: row.unrelatedEntries as M4aObservationView['unrelatedEntries'],
    noLateWriter: row.noLateWriter as M4aObservationView['noLateWriter'],
    ledger: row.ledger as M4aObservationView['ledger'],
  };
}

/**
 * At most 50 observations: those an outcome or a resolution rests on, and the newest of the others by the order they
 * were recorded in. They are shown oldest first, as the contract has it: by when each was made, and at the same time by
 * the order they were recorded in. (The cast fields are checked by the contract with the whole view.)
 */
function shownObservations(rows: M4aRunRows): M4aObservationView[] {
  const required = new Map(rows.required.map((row) => [row.observationId, row]));
  for (const id of rows.requiredIds) {
    if (!required.has(id)) {
      throw new M4aReadError('an observation that a record rests on is not one of the run');
    }
  }
  const others = rows.newest.filter((row) => !required.has(row.observationId));
  const shown = [...required.values(), ...others.slice(0, OBSERVATIONS_SHOWN - required.size)];
  return shown
    .sort((a, b) => a.observedAt.getTime() - b.observedAt.getTime() || a.eventSeq - b.eventSeq)
    .map(observationView);
}

/** The view of the run at `now` (the time an approval is judged stale at). */
export function projectM4aRun(rows: M4aRunRows, now: number): M4aRunView {
  const { run, request, decision, revocation, effect, attempt, dispatch, outcome, release } = rows;
  const plan: M4aPlan = checked(M4aPlanSchema, request.plan, 'the plan');
  // What the database ties together, checked again here: a view never shows a run whose records disagree.
  if (decision !== null) {
    if (decision.decision !== 'approved' && decision.decision !== 'rejected') {
      throw new M4aReadError('the decision is neither an approval nor a rejection');
    }
    if (UNDECIDED_STATES.has(run.state)) {
      throw new M4aReadError('a decided run is still waiting for its decision');
    }
  }
  if (GRANTED_STATES.has(run.state) && decision?.decision !== 'approved') {
    throw new M4aReadError(`a run that is ${run.state} has no granted approval`);
  }
  if (effect !== null && revocation === null) {
    throw new M4aReadError('a revocation took effect that was not asked for');
  }
  if (attempt !== null && attempt.approvalId !== request.approvalId) {
    throw new M4aReadError('the attempt used another approval');
  }
  if (outcome !== null && outcome.dispatchKind !== dispatch?.kind) {
    throw new M4aReadError('the outcome follows another transition of the send');
  }
  if ((outcome?.guard === 'released') !== (release?.kind === 'outcome')) {
    throw new M4aReadError('the guard is released by an outcome exactly when the outcome says so');
  }
  if ((rows.resolution !== null) !== (release?.kind === 'resolution')) {
    throw new M4aReadError('the guard is released by a resolution exactly when one was recorded');
  }
  if ((outcome?.admittedAt === null) !== (outcome?.admissionReceiverSeq === null)) {
    throw new M4aReadError('the admission is recorded in part');
  }

  const sent = dispatch?.kind === 'claimed';
  // Reservation and the claim of a send are not admission (ADR 0057, "Late dispatch"): until the receiver's record of an
  // admission is proven, a granted approval can still go stale. Only the outcome holds that record, and the outcomes that
  // cannot exist without one (`succeeded`, `rolled_back`, `rollback_partial`: a CHECK of `m4a_outcomes` and the contract
  // tie them to it) always carry it; a refusal, a cancel and a loss never do.
  const admitted =
    outcome !== null && (outcome.admittedAt !== null || ADMITTED_OUTCOMES.has(outcome.outcome));
  let state: M4aApprovalState = 'pending';
  let staleReasons: M4aStaleReason[] = [];
  if (decision?.decision === 'rejected') {
    state = 'rejected';
  } else if (decision?.decision === 'approved') {
    if (effect !== null) {
      state = 'revoked';
    } else {
      staleReasons = admitted
        ? []
        : m4aApprovalLapsed(
            {
              decidedAt: decision.decidedAt.getTime(),
              validUntil: decision.validUntil?.getTime() ?? null,
            },
            { plan },
            now,
          );
      state = staleReasons.length > 0 ? 'stale' : 'approved';
    }
  }
  const requestedBy = actorOf(request.requestedById, request.requestedByName, 'the requester');
  const approval = {
    id: request.approvalId,
    state,
    planHash: request.planHash,
    envelopeHash: request.envelopeHash,
    requestedBy,
    requestedAt: iso(request.requestedAt),
    decidedBy:
      decision === null
        ? null
        : actorOf(decision.decidedById, decision.decidedByName, 'the decider'),
    decidedAt: decision === null ? null : iso(decision.decidedAt),
    selfApproval: decision?.selfApproval ?? false,
    stepUp: decision?.stepUp ?? false,
    validUntil: decision === null ? null : isoOrNull(decision.validUntil),
    staleReasons,
    reservedAt: attempt === null ? null : iso(attempt.reservedAt),
    reservedEventSeq: rows.reservedEventSeq,
    revocation:
      revocation === null
        ? null
        : {
            state: effect === null ? ('pending' as const) : ('effective' as const),
            requestedAt: iso(revocation.requestedAt),
            effectiveAt: effect === null ? null : iso(effect.effectiveAt),
            receiverSeq: effect?.receiverSeq ?? null,
            recordedEventSeq: effect === null ? null : rows.revokedEventSeq,
          },
  };

  const open = {
    slot_absent: outcome?.openSlotAbsent === true,
    unrelated_entries_unchanged: outcome?.openUnrelatedEntries === true,
    guard_retained: outcome?.openGuardRetained === true,
  };
  // Only the outcome that recorded the receiver's terminal answer holds an admission.
  const admittedAt = outcome?.admittedAt ?? null;
  const admissionSeq = outcome?.admissionReceiverSeq ?? null;
  const attemptView =
    attempt === null
      ? null
      : {
          id: attempt.attemptId,
          direction: attempt.direction,
          action: request.action,
          approvalId: attempt.approvalId,
          rollbackOfAttemptId: attempt.rollbackOfAttemptId,
          phase: outcome !== null ? 'resolved' : sent ? 'dispatched' : 'reserved',
          outcome: outcome?.outcome ?? null,
          failure: outcome?.failure ?? null,
          uncertainty: outcome?.uncertainty ?? null,
          unverified: M4A_UNVERIFIED.filter((item) => open[item]),
          verifiedByObservationId: outcome?.verifiedByObservationId ?? null,
          guard: {
            state: release === null ? 'held' : 'released',
            since: iso(attempt.reservedAt),
            releasedAt: release === null ? null : iso(release.releasedAt),
          },
          reservedAt: iso(attempt.reservedAt),
          // The committed claim of the send, and nothing else: a claim is not an admission.
          dispatchedAt: sent ? iso(dispatch.at) : null,
          admission:
            admittedAt === null || admissionSeq === null
              ? null
              : { admittedAt: iso(admittedAt), receiverSeq: admissionSeq },
          resolvedAt: outcome === null ? null : iso(outcome.resolvedAt),
        };

  const { resolution, evidence } = rows;
  let resolutionView = null;
  if (resolution !== null) {
    const held =
      evidence !== null &&
      evidence.senderAccounted &&
      evidence.queuedDeliveryAccounted &&
      evidence.receiverAccounted &&
      evidence.noEffectProven &&
      evidence.noRemainingWriterProven &&
      evidence.slotOwnershipConfirmed &&
      evidence.slotRevisionConfirmed;
    if (!held) {
      throw new M4aReadError('a resolution rests on evidence that does not hold');
    }
    resolutionView = {
      id: resolution.resolutionId,
      kind: resolution.kind,
      attemptId: request.attemptId,
      evidenceId: resolution.evidenceId,
      observationId: resolution.observationId,
      resolvedBy: actorOf(resolution.resolvedById, resolution.resolvedByName, 'the resolver'),
      resolvedAt: iso(resolution.resolvedAt),
      stepUp: resolution.stepUp,
      evidence: {
        sender: 'accounted',
        queuedDelivery: 'accounted',
        receiver: 'accounted',
        noEffect: 'proven',
        noRemainingWriter: 'proven',
        slotOwnership: 'confirmed',
        slotRevision: 'confirmed',
      },
    };
  }

  return checked(
    M4aRunViewSchema,
    {
      id: run.id,
      direction: request.direction,
      mode: request.mode,
      state: run.state,
      plan,
      approval,
      attempt: attemptView,
      observations: shownObservations(rows),
      resolution: resolutionView,
      cancelRequestedAt: isoOrNull(run.cancelRequestedAt),
      rollbackOfRunId: request.rollbackOfRunId,
      rollbackRunId: rows.rollbackRunId,
      requestedBy,
      createdAt: iso(run.createdAt),
      finishedAt: isoOrNull(run.finishedAt),
      latestEventSeq: rows.latestEventSeq,
    },
    'the run',
  );
}

// ---------------------------------------------------------------------------------------------------------------
// The reader.

/** A test's seam: called inside the snapshot after its first read. The product passes none. */
export interface M4aReadHooks {
  readonly between?: () => Promise<void>;
}

/**
 * The two reads. An ID that is not in its lower-case form is not looked up: the same 404 as an unknown run, or a run of
 * the engine that is not an M4a run, so that no answer tells them apart.
 */
export class M4aReadModel {
  private readonly between: () => Promise<void>;

  constructor(
    private readonly database: Database | undefined,
    private readonly clock: () => number,
    hooks: M4aReadHooks = {},
  ) {
    this.between = hooks.between ?? (() => Promise.resolve());
  }

  async run(id: string): Promise<M4aRunView> {
    const runId = canonical(id);
    const now = this.clock();
    const rows = await this.snapshot((tx) => readM4aRunRows(tx, runId, this.between));
    if (rows === null) {
      throw notFound();
    }
    return projectM4aRun(rows, now);
  }

  async events(id: string, query: M4aEventsQuery): Promise<M4aEventPage> {
    const runId = canonical(id);
    const after = query.after ?? 0;
    const limit = query.limit ?? M4A_EVENTS_PAGE_DEFAULT;
    const rows = await this.snapshot((tx) =>
      readM4aEventRows(tx, runId, after, limit, this.between),
    );
    if (rows === null) {
      throw notFound();
    }
    return projectM4aEventPage(rows, after, limit);
  }

  /**
   * One RepeatableRead transaction, made read-only before its first read: one snapshot, and no way to write in it. It has
   * the bounds of the stores' transactions (Prisma's default of 5 s is too short for a read over a slow link). A failure
   * of the database leaves it as a fixed error (`M4aReadFailure`).
   */
  private async snapshot<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    const database = requireDatabase(this.database);
    try {
      return await database.client.$transaction(
        async (tx) => {
          await tx.$executeRaw`SET TRANSACTION READ ONLY`;
          return work(tx);
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, ...READ_TX },
      );
    } catch (error) {
      throw readBoundary(error);
    }
  }
}

/** The bounds of a read's transaction: those of the run store and the M4a stores. */
const READ_TX = { maxWait: 10_000, timeout: 30_000 } as const;

/**
 * A failure of the database during a read. It answers 500 like any unexpected error, and what the server logs of it is
 * this fixed text with the class of the error and its Prisma code: never the driver's message, its stack or its details,
 * which can name hosts, tables, statements or stored values.
 */
export class M4aReadFailure extends Error {
  constructor(kind: string) {
    super(`The database failed during a read of an M4a run (${kind}).`);
    this.name = 'M4aReadFailure';
    // The stack of this error is only its message: where it was made is the boundary below, and says nothing more.
    this.stack = `${this.name}: ${this.message}`;
  }
}

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/u;
const PRISMA_CODE = /^P\d{4}$/u;

/**
 * What a read lets through of an error: an HTTP answer (404, 503) and a stored record that does not fit (`M4aReadError`,
 * whose message names only the contract) as they are; anything else as an `M4aReadFailure` that keeps the class name and
 * the Prisma code (`P2028`) of the error, both checked against their form, and nothing else of it.
 */
function readBoundary(error: unknown): Error {
  if (error instanceof HttpException || error instanceof M4aReadError) {
    return error;
  }
  let kind = 'unknown';
  if (error instanceof Error) {
    const name = error.constructor.name;
    kind = NAME.test(name) ? name : 'Error';
    const code: unknown = (error as { code?: unknown }).code;
    if (typeof code === 'string' && PRISMA_CODE.test(code)) {
      kind = `${kind} ${code}`;
    }
  }
  return new M4aReadFailure(kind);
}

function canonical(id: string): string {
  if (id !== id.toLowerCase()) {
    throw notFound();
  }
  return id;
}
