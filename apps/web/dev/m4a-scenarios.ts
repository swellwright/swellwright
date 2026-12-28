// Synthetic runs for looking at the M4a screen and for its model tests. Everything is derived from the fixtures of the
// contract (made up, with no address, path or secret), and every run is parsed by the contract's own schema: a state
// that nobody could be sent is not drawn. This file is not part of the product build (the web build starts from
// `index.html` and never reaches `dev/`); `m4a-preview.ts` and the tests import it.
import {
  M4A_FIXTURES,
  M4aEventSchema,
  M4aRunViewSchema,
  type M4aApprovalView,
  type M4aAttemptView,
  type M4aEvent,
  type M4aEventPage,
  type M4aRunView,
} from '@swellwright/contracts';

const { runs } = M4A_FIXTURES;

export function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new Error('A fixture lacks a part that a scenario needs.');
  }
  return value;
}

/** The same run under an ID of its own, so that the preview can serve it beside the run it was derived from. */
function withId(run: M4aRunView, n: number): M4aRunView {
  const id = `0193f5a0-7b3c-7000-8000-${n.toString(16).padStart(12, '0')}`;
  return { ...run, id, plan: { ...run.plan, binding: { ...run.plan.binding, runId: id } } };
}

const lostAttempt = must(runs.lost.attempt);
const succeededApproval = must(runs.succeeded.approval);

/** A send became possible; nothing else is known. */
export const dispatchedRun: M4aRunView = withId(
  {
    ...runs.lost,
    state: 'running',
    attempt: {
      ...lostAttempt,
      phase: 'dispatched',
      outcome: null,
      uncertainty: null,
      resolvedAt: null,
    },
    observations: [],
    cancelRequestedAt: null,
    latestEventSeq: 5,
  },
  0x1001,
);

/** Approved and waiting in the queue: no attempt has reserved the approval. */
export const queuedRun: M4aRunView = withId(
  {
    ...runs.succeeded,
    state: 'queued',
    approval: { ...succeededApproval, reservedAt: null, reservedEventSeq: null },
    attempt: null,
    observations: [],
    rollbackRunId: null,
    finishedAt: null,
    latestEventSeq: 3,
  },
  0x1002,
);

/** The create worked and no rollback was asked for yet. */
export const succeededWithoutRollbackRun: M4aRunView = withId(
  { ...runs.succeeded, rollbackRunId: null },
  0x1003,
);

const rejectedApproval: M4aApprovalView = {
  ...must(runs.awaitingApproval.approval),
  state: 'rejected',
  decidedBy: { id: runs.succeeded.id.replace(/.$/u, 'b'), name: 'owner' },
  decidedAt: '2026-12-26T10:02:00Z',
};

/** A person refused the approval. */
export const rejectedRun: M4aRunView = withId(
  {
    ...runs.awaitingApproval,
    state: 'failed',
    approval: rejectedApproval,
    finishedAt: '2026-12-26T10:02:01Z',
    latestEventSeq: 3,
  },
  0x1004,
);

/** The approval is out of date, and a revocation was asked for that nobody confirmed. */
export const staleWithPendingRevocationRun: M4aRunView = withId(
  {
    ...runs.staleApproval,
    approval: {
      ...must(runs.staleApproval.approval),
      revocation: {
        state: 'pending',
        requestedAt: '2026-12-26T10:05:00Z',
        effectiveAt: null,
        receiverSeq: null,
        recordedEventSeq: null,
      },
    },
  },
  0x1005,
);

/** A run planned for the disabled mode: not the emulator, so no banner about it. */
export const disabledModeRun: M4aRunView = withId(
  {
    ...runs.awaitingApproval,
    mode: 'disabled',
    plan: { ...runs.awaitingApproval.plan, mode: 'disabled' },
  },
  0x1006,
);

/**
 * A rollback whose last look could not tell whether the slot is empty: nothing says that the marker is gone, and by the
 * rule of the engine (m4aPartialUnverified) an open slot keeps its guard, so the guard is listed as open and held.
 */
export const rollbackPartialSlotOpenRun: M4aRunView = withId(
  {
    ...runs.rollbackPartial,
    attempt: {
      ...must(runs.rollbackPartial.attempt),
      unverified: ['slot_absent', 'unrelated_entries_unchanged', 'guard_retained'],
      guard: {
        state: 'held',
        since: must(runs.rollbackPartial.attempt).guard.since,
        releasedAt: null,
      },
    },
    observations: runs.rollbackPartial.observations.map((look) => ({ ...look, slot: 'unknown' })),
  },
  0x1008,
);

/** A failure that was accounted for at its end. The contract needs more for it than the fixtures have, so it is not parsed. */
export const accountedAttempt: M4aAttemptView = {
  ...lostAttempt,
  outcome: 'failed',
  failure: 'terminal_accounted',
  uncertainty: null,
};

/** An event before it is numbered. */
type Draft = M4aEvent extends infer E ? (E extends M4aEvent ? Omit<E, 'seq'> : never) : never;

/**
 * The events of a run, as its own facts say they happened: only the kinds the run has a record of, in the order of
 * their times, numbered from 1 without a gap. A run never gets an event for something it did not do.
 */
function eventsOf(run: M4aRunView): M4aEvent[] {
  const drafts: Draft[] = [{ at: run.createdAt, type: 'run.created', data: { risk: 'high' } }];
  const { approval, attempt } = run;
  if (approval !== null) {
    drafts.push({ at: approval.requestedAt, type: 'run.request_approval', data: {} });
    if (approval.decidedAt !== null) {
      drafts.push(
        approval.state === 'rejected'
          ? { at: approval.decidedAt, type: 'run.reject', data: {} }
          : { at: approval.decidedAt, type: 'run.approve', data: { step_up: approval.stepUp } },
      );
    }
    if (approval.reservedAt !== null) {
      drafts.push({
        at: approval.reservedAt,
        type: 'm4a.attempt.reserved',
        data: { guard: 'held' },
      });
    }
    const { revocation } = approval;
    if (revocation !== null) {
      drafts.push({
        at: revocation.requestedAt,
        type: 'm4a.approval.revocation',
        data: { state: 'pending' },
      });
      if (revocation.state === 'effective' && revocation.effectiveAt !== null) {
        drafts.push({
          at: revocation.effectiveAt,
          type: 'm4a.approval.revocation',
          data: { state: 'effective' },
        });
      }
    }
  }
  if (attempt?.dispatchedAt !== null && attempt?.dispatchedAt !== undefined) {
    drafts.push({ at: attempt.dispatchedAt, type: 'm4a.attempt.dispatched', data: {} });
  }
  if (run.cancelRequestedAt !== null) {
    drafts.push({ at: run.cancelRequestedAt, type: 'run.cancel_requested', data: {} });
  }
  for (const look of run.observations) {
    drafts.push({
      at: look.observedAt,
      type: 'm4a.observation.recorded',
      data: {
        purpose: look.purpose,
        slot: look.slot,
        no_late_writer: look.noLateWriter,
        ledger: look.ledger,
      },
    });
  }
  const outcome = attempt?.outcome ?? null;
  const settledAt = attempt?.resolvedAt ?? null;
  if (attempt !== null && outcome !== null && settledAt !== null) {
    const { failure, uncertainty } = attempt;
    const runState =
      outcome === 'failed'
        ? failure === 'cancelled_before_send'
          ? 'cancelled'
          : 'failed'
        : outcome === 'lost'
          ? 'awaiting_input'
          : outcome;
    drafts.push({
      at: settledAt,
      type: 'm4a.attempt.resolved',
      data: {
        outcome,
        guard:
          outcome === 'lost' || attempt.unverified.includes('guard_retained') ? 'held' : 'released',
        run_state: runState,
        ...(uncertainty === null ? {} : { uncertainty }),
        ...(failure === null ? {} : { failure }),
      },
    });
  }
  if (run.resolution !== null) {
    drafts.push({
      at: run.resolution.resolvedAt,
      type: 'm4a.resolution.recorded',
      data: { kind: 'proven_no_effect', guard: 'released', run_state: 'awaiting_input' },
    });
  }
  // Times are ISO instants in one form, so the text sorts as the time does; a tie keeps the order above.
  const ordered = drafts
    .map((draft, index) => ({ draft, index }))
    .sort((a, b) =>
      a.draft.at < b.draft.at ? -1 : a.draft.at > b.draft.at ? 1 : a.index - b.index,
    );
  return ordered.map(({ draft }, index) => M4aEventSchema.parse({ ...draft, seq: index + 1 }));
}

/** The events of every run of the preview, by the ID of the run. */
export const SCENARIO_EVENTS = new Map<string, readonly M4aEvent[]>();

/**
 * A run as the preview serves it: its event count and the numbers of the events it points at are the ones of the
 * events it is served with, so the run and its log tell one story.
 */
function served(run: M4aRunView): M4aRunView {
  const events = eventsOf(run);
  const seqOf = (type: M4aEvent['type'], state?: string): number | null =>
    events.find(
      (event) =>
        event.type === type &&
        (state === undefined || (event.data as { state?: string }).state === state),
    )?.seq ?? null;
  const { approval } = run;
  const view: M4aRunView = {
    ...run,
    latestEventSeq: events.length,
    approval:
      approval === null
        ? null
        : {
            ...approval,
            reservedEventSeq: approval.reservedAt === null ? null : seqOf('m4a.attempt.reserved'),
            revocation:
              approval.revocation === null
                ? null
                : {
                    ...approval.revocation,
                    recordedEventSeq:
                      approval.revocation.state === 'effective'
                        ? seqOf('m4a.approval.revocation', 'effective')
                        : null,
                  },
          },
  };
  const parsed = M4aRunViewSchema.parse(view);
  SCENARIO_EVENTS.set(parsed.id, events);
  return parsed;
}

/** Every run of the preview, by a name for the index page. All of them parse as runs of the contract. */
export const SCENARIOS: Readonly<Record<string, M4aRunView>> = Object.fromEntries(
  Object.entries({
    awaitingApproval: runs.awaitingApproval,
    queued: queuedRun,
    dispatched: dispatchedRun,
    succeeded: runs.succeeded,
    succeededWithoutRollback: succeededWithoutRollbackRun,
    rolledBack: runs.rolledBack,
    rollbackPartial: runs.rollbackPartial,
    rollbackPartialSlotOpen: rollbackPartialSlotOpenRun,
    lost: runs.lost,
    lostResolved: runs.lostResolved,
    lostRollbackResolved: runs.lostRollbackResolved,
    revocationPending: runs.revocationPending,
    // The contract's fixture shares its ID with the pending one: the preview serves them under two.
    revokedBeforeAdmission: withId(runs.revokedBeforeAdmission, 0x1007),
    cancelledBeforeSend: runs.cancelledBeforeSend,
    staleApproval: runs.staleApproval,
    staleWithPendingRevocation: staleWithPendingRevocationRun,
    rejected: rejectedRun,
    disabledMode: disabledModeRun,
  }).map(([name, run]) => [name, served(run)]),
);

/** The events of a synthetic run after `after`, in one page. */
export function scenarioEvents(run: M4aRunView, after: number): M4aEventPage {
  const events = (SCENARIO_EVENTS.get(run.id) ?? []).filter((event) => event.seq > after);
  return { events, nextAfter: events.at(-1)?.seq ?? after, hasMore: false };
}
