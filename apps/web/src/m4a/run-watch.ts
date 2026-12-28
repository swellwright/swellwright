// The reading side of the M4a screen: one run, read by polling. It only ever calls the two read functions it is given.
//
// Rules (ADR 0057, Delivery PR 6):
//   - one request at a time: a poll that is under way is never joined by another, and a run that is opened meanwhile
//     waits for it to finish;
//   - the snapshot and the events are read separately: the snapshot, then the events after the last number seen,
//     page by page while `hasMore`; the snapshot is read again even when the events page is empty (an approval goes
//     stale without an event);
//   - a change of run starts from nothing: the cursor, the events and the data are dropped, and an answer that arrives
//     late for the run before is ignored;
//   - a failure of the network, a refusal of the server or an answer that does not fit the contract keeps what was
//     read and marks it out of date; 401, 403 and 404 take the data away;
//   - the state of the run is the snapshot's: the events are listed, and never used to rebuild it.
import type { M4aEvent, M4aEventPage, M4aRunView } from '@swellwright/contracts';

import { ApiRequestError, ApiUnreachableError } from '../api.js';

/** Pages of events read in one poll: a long log is read over several polls, not by one long loop. */
export const MAX_PAGES_PER_POLL = 10;

export type RunWatchStatus =
  'idle' | 'loading' | 'ready' | 'unauthorized' | 'forbidden' | 'not_found' | 'failed';

/** Why the last poll failed, when the data it kept is old. `invalid`: the answer did not fit the contract. */
export type RunWatchFailure = 'unreachable' | 'invalid' | 'server';

export interface RunWatchPorts {
  readonly readRun: (id: string) => Promise<M4aRunView>;
  readonly readEvents: (id: string, after: number) => Promise<M4aEventPage>;
}

export interface RunWatchSnapshot {
  readonly runId: string | null;
  readonly status: RunWatchStatus;
  readonly run: M4aRunView | null;
  readonly events: readonly M4aEvent[];
  /** The number of the last event read; the next page starts after it. */
  readonly cursor: number;
  /** The data shown is from before a poll that failed. */
  readonly stale: boolean;
  readonly failure: RunWatchFailure | null;
  /** A request is under way. */
  readonly busy: boolean;
}

const IDLE: RunWatchSnapshot = {
  runId: null,
  status: 'idle',
  run: null,
  events: [],
  cursor: 0,
  stale: false,
  failure: null,
  busy: false,
};

/** An answer that does not belong to what was asked: events that do not continue the ones before, or another run. */
class InvalidFeedError extends Error {
  constructor() {
    super('The answer does not belong to the run or does not continue the events read before.');
  }
}

function failureOf(error: unknown): RunWatchFailure {
  if (error instanceof InvalidFeedError || (error instanceof Error && error.name === 'ZodError')) {
    return 'invalid';
  }
  return error instanceof ApiUnreachableError ? 'unreachable' : 'server';
}

/** The refusals that take the data away: the person may no longer read this run, or it is not there. */
function goneStatus(error: unknown): 'unauthorized' | 'forbidden' | 'not_found' | null {
  if (!(error instanceof ApiRequestError)) {
    return null;
  }
  switch (error.status) {
    case 401:
      return 'unauthorized';
    case 403:
      return 'forbidden';
    case 404:
      return 'not_found';
    default:
      return null;
  }
}

export class RunWatch {
  private snapshot: RunWatchSnapshot = IDLE;
  private generation = 0;
  private inFlight = false;
  /** A run was opened while a request was under way: poll it as soon as that request has ended. */
  private pollAfter = false;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly ports: RunWatchPorts) {}

  /** For `useSyncExternalStore`: the same object until something changes. */
  readonly getSnapshot = (): RunWatchSnapshot => this.snapshot;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /**
   * Starts watching a run (or nothing, with `null`). The same run again changes nothing. Another one drops everything
   * read for the run before, and an answer that is still on its way for that run is ignored when it comes.
   */
  open(runId: string | null): void {
    if (runId === this.snapshot.runId) {
      return;
    }
    this.generation += 1;
    this.set({
      ...IDLE,
      runId,
      status: runId === null ? 'idle' : 'loading',
      busy: this.inFlight,
    });
    // A request for the run before may still be under way: the new run waits for it, and never asks beside it.
    this.pollAfter = runId !== null && this.inFlight;
    if (runId !== null && !this.inFlight) {
      void this.poll();
    }
  }

  /** A poll now, unless one is under way (the answer of that one is what the person gets). */
  refresh(): Promise<void> {
    return this.poll();
  }

  private set(next: RunWatchSnapshot): void {
    this.snapshot = next;
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  private current(generation: number): boolean {
    return generation === this.generation;
  }

  private async poll(): Promise<void> {
    const runId = this.snapshot.runId;
    if (runId === null) {
      return;
    }
    if (this.inFlight) {
      // Never a second request beside the one under way: its answer is what the person gets.
      return;
    }
    const generation = this.generation;
    this.inFlight = true;
    this.set({ ...this.snapshot, busy: true });
    try {
      const run = await this.ports.readRun(runId);
      if (!this.current(generation)) {
        return;
      }
      if (run.id !== runId) {
        // Another run than the one asked for is never shown under this ID.
        throw new InvalidFeedError();
      }
      let cursor = this.snapshot.cursor;
      const fresh: M4aEvent[] = [];
      for (let pages = 0; pages < MAX_PAGES_PER_POLL; pages += 1) {
        const page = await this.ports.readEvents(runId, cursor);
        if (!this.current(generation)) {
          return;
        }
        const first = page.events[0];
        if ((first !== undefined && first.seq !== cursor + 1) || page.nextAfter < cursor) {
          throw new InvalidFeedError();
        }
        fresh.push(...page.events);
        cursor = page.nextAfter;
        if (!page.hasMore) {
          break;
        }
      }
      this.set({
        runId,
        status: 'ready',
        run,
        events: [...this.snapshot.events, ...fresh],
        cursor,
        stale: false,
        failure: null,
        busy: false,
      });
    } catch (error) {
      if (this.current(generation)) {
        this.fail(runId, error);
      }
    } finally {
      this.inFlight = false;
      if (this.snapshot.busy) {
        this.set({ ...this.snapshot, busy: false });
      }
      // The run changed while the request was under way: its answer was dropped, and the new run is read now.
      if (this.pollAfter) {
        this.pollAfter = false;
        void this.poll();
      }
    }
  }

  private fail(runId: string, error: unknown): void {
    const gone = goneStatus(error);
    if (gone !== null) {
      this.set({ ...IDLE, runId, status: gone });
      return;
    }
    const failure = failureOf(error);
    const kept = this.snapshot;
    this.set({
      ...kept,
      status: kept.run === null ? 'failed' : 'ready',
      stale: kept.run !== null,
      failure,
      busy: false,
    });
  }
}
