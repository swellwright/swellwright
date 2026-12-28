// Synthetic runs for looking at the M4a screen and for its model tests. Everything is derived from the fixtures of the
// contract (made up, with no address, path or secret), and every run is parsed by the contract's own schema: a state
// that nobody could be sent is not drawn. This file is not part of the product build (the web build starts from
// `index.html` and never reaches `dev/`); `m4a-preview.ts` and the tests import it.
import {
  M4A_FIXTURES,
  M4aRunViewSchema,
  type M4aApprovalView,
  type M4aAttemptView,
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

/** A failure that was accounted for at its end. The contract needs more for it than the fixtures have, so it is not parsed. */
export const accountedAttempt: M4aAttemptView = {
  ...lostAttempt,
  outcome: 'failed',
  failure: 'terminal_accounted',
  uncertainty: null,
};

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
    lost: runs.lost,
    lostResolved: runs.lostResolved,
    lostRollbackResolved: runs.lostRollbackResolved,
    revocationPending: runs.revocationPending,
    revokedBeforeAdmission: runs.revokedBeforeAdmission,
    cancelledBeforeSend: runs.cancelledBeforeSend,
    staleApproval: runs.staleApproval,
    staleWithPendingRevocation: staleWithPendingRevocationRun,
    rejected: rejectedRun,
    disabledMode: disabledModeRun,
  }).map(([name, run]) => [name, M4aRunViewSchema.parse(run)]),
);

/** The events of a synthetic run: the fixture's log for the lost run, a short one for every other. */
export function scenarioEvents(run: M4aRunView, after: number): M4aEventPage {
  const all =
    run.id === runs.lost.id
      ? M4A_FIXTURES.events.lost.events
      : Array.from({ length: run.latestEventSeq }, (_, index) => ({
          seq: index + 1,
          at: '2026-12-26T10:00:00Z',
          type: 'run.request_approval' as const,
          data: {},
        }));
  const events = all.filter((event) => event.seq > after);
  return { events, nextAfter: events.at(-1)?.seq ?? after, hasMore: false };
}
