// The reading side of the M4a screen: one run, read by polling. It only ever calls the two read functions it is given.
//
// Rules (ADR 0057, Delivery PR 6):
//   - one poll at a time, and every request of it is bounded: it gets an abort signal, it is stopped when the run or the
//     session changes or the screen goes, and it fails after `readTimeoutMs`, so a request that hangs blocks nothing;
//   - the snapshot and the events are read separately: the snapshot, then the events after the last number seen,
//     page by page while `hasMore`; the snapshot is read again even when the events page is empty (an approval goes
//     stale without an event);
//   - a change of run or of session starts from nothing: the cursor, the events and the data are dropped, the poll
//     under way is stopped, and an answer that arrives late for what was before is ignored;
//   - a failure of the network, a timeout, a refusal of the server or an answer that does not fit the contract keeps
//     what was read and marks it out of date; 401, 403 and 404 take the data away;
//   - the state of the run is the snapshot's: the events are listed, and never used to rebuild it.
import type { M4aEvent, M4aEventPage, M4aRunView } from '@swellwright/contracts';

import { ApiRequestError, ApiUnreachableError } from '../api.js';

/** Pages of events read in one poll: a long log is read over several polls, not by one long loop. */
export const MAX_PAGES_PER_POLL = 10;

/** How long one request may take. */
export const READ_TIMEOUT_MS = 10_000;

export type RunWatchStatus =
  'idle' | 'loading' | 'ready' | 'unauthorized' | 'forbidden' | 'not_found' | 'failed';

/** Why the last poll failed, when the data it kept is old. `invalid`: the answer did not fit the contract. */
export type RunWatchFailure = 'unreachable' | 'timeout' | 'invalid' | 'server';

export interface RunWatchPorts {
  readonly readRun: (id: string, signal: AbortSignal) => Promise<M4aRunView>;
  readonly readEvents: (id: string, after: number, signal: AbortSignal) => Promise<M4aEventPage>;
}

export interface RunWatchOptions {
  readonly readTimeoutMs?: number;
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

class ReadTimeoutError extends Error {
  constructor() {
    super('The read took too long.');
  }
}

class PollStoppedError extends Error {
  constructor() {
    super('The poll was stopped.');
  }
}

function failureOf(error: unknown): RunWatchFailure {
  if (error instanceof InvalidFeedError || (error instanceof Error && error.name === 'ZodError')) {
    return 'invalid';
  }
  if (error instanceof ReadTimeoutError) {
    return 'timeout';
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

/** A page must continue the events read, with no gap, and say where it ends. An empty one ends where it began. */
function continues(page: M4aEventPage, cursor: number): boolean {
  const first = page.events[0];
  if (first === undefined) {
    return page.nextAfter === cursor && !page.hasMore;
  }
  let expected = cursor + 1;
  for (const event of page.events) {
    if (event.seq !== expected) {
      return false;
    }
    expected += 1;
  }
  return page.nextAfter === expected - 1;
}

interface Poll {
  readonly stop: AbortController;
}

export class RunWatch {
  private snapshot: RunWatchSnapshot = IDLE;
  private generation = 0;
  /** What the run was opened for (the session): another one is another watch. */
  private identity: unknown = null;
  private active: Poll | null = null;
  private readonly readTimeoutMs: number;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly ports: RunWatchPorts,
    options: RunWatchOptions = {},
  ) {
    this.readTimeoutMs = options.readTimeoutMs ?? READ_TIMEOUT_MS;
  }

  /** For `useSyncExternalStore`: the same object until something changes. */
  readonly getSnapshot = (): RunWatchSnapshot => this.snapshot;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /**
   * Starts watching a run (or nothing, with `null`) for `identity`, the session the screen belongs to. The same run
   * and session again change nothing. Another run, or the same run in another session, drops everything read before,
   * stops the request under way and starts again from the first event.
   */
  open(runId: string | null, identity: unknown = null): void {
    if (runId === this.snapshot.runId && identity === this.identity) {
      return;
    }
    this.identity = identity;
    if (runId === null && this.snapshot.runId === null) {
      return;
    }
    this.generation += 1;
    this.active?.stop.abort();
    this.active = null;
    this.set({ ...IDLE, runId, status: runId === null ? 'idle' : 'loading' });
    if (runId !== null) {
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

  private live(poll: Poll, generation: number): boolean {
    return this.active === poll && generation === this.generation;
  }

  /** One request: stopped with the poll, or after the time it may take, even by a port that ignores its signal. */
  private async read<T>(poll: Poll, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const timeout = AbortSignal.timeout(this.readTimeoutMs);
    const signal = AbortSignal.any([poll.stop.signal, timeout]);
    let end!: (reason: Error) => void;
    const ended = new Promise<never>((_, reject) => {
      end = reject;
    });
    // Whoever loses the race below must not leave a rejection nobody handles.
    ended.catch(() => undefined);
    const onAbort = (): void => {
      end(poll.stop.signal.aborted ? new PollStoppedError() : new ReadTimeoutError());
    };
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      return await Promise.race([call(signal), ended]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  private async poll(): Promise<void> {
    const runId = this.snapshot.runId;
    if (runId === null || this.active !== null) {
      // Never a second poll beside the one under way: its answer is what the person gets.
      return;
    }
    const generation = this.generation;
    const poll: Poll = { stop: new AbortController() };
    this.active = poll;
    this.set({ ...this.snapshot, busy: true });
    try {
      const run = await this.read(poll, (signal) => this.ports.readRun(runId, signal));
      if (!this.live(poll, generation)) {
        return;
      }
      if (run.id !== runId) {
        // Another run than the one asked for is never shown under this ID.
        throw new InvalidFeedError();
      }
      let cursor = this.snapshot.cursor;
      const fresh: M4aEvent[] = [];
      for (let pages = 0; pages < MAX_PAGES_PER_POLL; pages += 1) {
        const after = cursor;
        const page = await this.read(poll, (signal) => this.ports.readEvents(runId, after, signal));
        if (!this.live(poll, generation)) {
          return;
        }
        if (!continues(page, cursor)) {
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
      if (this.live(poll, generation)) {
        this.fail(runId, error);
      }
    } finally {
      if (this.active === poll) {
        poll.stop.abort();
        this.active = null;
        if (this.snapshot.busy) {
          this.set({ ...this.snapshot, busy: false });
        }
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
