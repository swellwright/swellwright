import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  M4A_FIXTURES,
  type M4aEvent,
  type M4aEventPage,
  type M4aRunView,
} from '@swellwright/contracts';

import { ApiRequestError, ApiUnreachableError } from '../src/api.js';
import { RunWatch, type RunWatchSnapshot } from '../src/m4a/run-watch.js';

const fixtureRuns = M4A_FIXTURES.runs;
const RUN_A = fixtureRuns.succeeded;
const RUN_B = fixtureRuns.lost;

interface Pending<T> {
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
}

/** Ports whose answers the test gives by hand, one request at a time, and that count what is under way. */
function manualPorts() {
  const calls: string[] = [];
  const runs: { id: string; signal: AbortSignal; settle: Pending<M4aRunView> }[] = [];
  const pages: {
    id: string;
    after: number;
    signal: AbortSignal;
    settle: Pending<M4aEventPage>;
  }[] = [];
  let open = 0;
  let mostAtOnce = 0;
  const track = <T>(): [Promise<T>, Pending<T>] => {
    open += 1;
    mostAtOnce = Math.max(mostAtOnce, open);
    let settle!: Pending<T>;
    const promise = new Promise<T>((resolve, reject) => {
      settle = { resolve, reject };
    }).finally(() => {
      open -= 1;
    });
    return [promise, settle];
  };
  return {
    calls,
    runs,
    pages,
    mostAtOnce: () => mostAtOnce,
    ports: {
      readRun: (id: string, signal: AbortSignal): Promise<M4aRunView> => {
        calls.push(`run ${id}`);
        const [promise, settle] = track<M4aRunView>();
        runs.push({ id, signal, settle });
        return promise;
      },
      readEvents: (id: string, after: number, signal: AbortSignal): Promise<M4aEventPage> => {
        calls.push(`events ${id} after=${String(after)}`);
        const [promise, settle] = track<M4aEventPage>();
        pages.push({ id, after, signal, settle });
        return promise;
      },
    },
  };
}

const sleep = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 8; turn += 1) {
    await Promise.resolve();
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
};

function event(seq: number): M4aEvent {
  return { seq, at: '2026-12-26T10:00:00Z', type: 'run.request_approval', data: {} };
}

/** A page of events numbered `from`..`to`, and whether the server says there are more. */
function page(from: number, to: number, hasMore = false): M4aEventPage {
  const list: M4aEvent[] = [];
  for (let seq = from; seq <= to; seq += 1) {
    list.push(event(seq));
  }
  return { events: list, nextAfter: to < from ? from - 1 : to, hasMore };
}

function last<T>(items: readonly T[]): T {
  const item = items.at(-1);
  if (item === undefined) {
    throw new Error('Nothing was asked.');
  }
  return item;
}

/** Answers the one request of each kind that is waiting. */
async function answer(
  stand: ReturnType<typeof manualPorts>,
  run: M4aRunView,
  events: M4aEventPage,
): Promise<void> {
  await flush();
  last(stand.runs).settle.resolve(run);
  await flush();
  last(stand.pages).settle.resolve(events);
  await flush();
}

const http = (status: number): ApiRequestError =>
  new ApiRequestError(status, 'unknown', 'x', undefined);

describe('the polling of an M4a run', () => {
  it('reads the snapshot, then the events after the last number seen, page by page', async () => {
    const stand = manualPorts();
    const watch = new RunWatch(stand.ports);
    watch.open(RUN_A.id);
    assert.equal(watch.getSnapshot().status, 'loading');

    await flush();
    last(stand.runs).settle.resolve(RUN_A);
    await flush();
    last(stand.pages).settle.resolve(page(1, 3, true));
    await flush();
    last(stand.pages).settle.resolve(page(4, 5));
    await flush();

    assert.deepEqual(stand.calls, [
      `run ${RUN_A.id}`,
      `events ${RUN_A.id} after=0`,
      `events ${RUN_A.id} after=3`,
    ]);
    const shown = watch.getSnapshot();
    assert.equal(shown.status, 'ready');
    assert.equal(shown.run, RUN_A);
    assert.deepEqual(
      shown.events.map((item) => item.seq),
      [1, 2, 3, 4, 5],
    );
    assert.equal(shown.cursor, 5);
    assert.equal(shown.busy, false);
  });

  it('reads the snapshot again when there are no new events: an approval goes stale without one', async () => {
    const stand = manualPorts();
    const watch = new RunWatch(stand.ports);
    const waiting = { ...fixtureRuns.awaitingApproval, id: RUN_A.id };
    const stale = { ...fixtureRuns.staleApproval, id: RUN_A.id };
    watch.open(RUN_A.id);
    await answer(stand, waiting, page(1, 2));

    void watch.refresh();
    await answer(stand, stale, { events: [], nextAfter: 2, hasMore: false });

    assert.deepEqual(stand.calls.slice(2), [`run ${RUN_A.id}`, `events ${RUN_A.id} after=2`]);
    assert.equal(watch.getSnapshot().run, stale);
    assert.equal(watch.getSnapshot().cursor, 2);
    assert.deepEqual(
      watch.getSnapshot().events.map((item) => item.seq),
      [1, 2],
    );
  });

  it('does not show a run that answers under the ID of another', async () => {
    const stand = manualPorts();
    const watch = new RunWatch(stand.ports);
    watch.open(RUN_A.id);
    await flush();
    last(stand.runs).settle.resolve(RUN_B);
    await flush();
    const shown = watch.getSnapshot();
    assert.equal(shown.run, null);
    assert.equal(shown.status, 'failed');
    assert.equal(shown.failure, 'invalid');
    assert.equal(stand.calls.length, 1, 'no events were asked for a run that is not the one');
  });

  it('never has two requests under way, however often it is asked', async () => {
    const stand = manualPorts();
    const watch = new RunWatch(stand.ports);
    watch.open(RUN_A.id);
    await flush();
    void watch.refresh();
    void watch.refresh();
    watch.open(RUN_A.id);
    await flush();
    assert.equal(stand.calls.length, 1, 'the poll under way is not joined');

    last(stand.runs).settle.resolve(RUN_A);
    await flush();
    void watch.refresh();
    await flush();
    assert.equal(stand.calls.length, 2, 'the events of the same poll, and nothing beside it');
    last(stand.pages).settle.resolve(page(1, 1));
    await flush();
    assert.equal(stand.mostAtOnce(), 1);
  });

  it('stops the request of the run before when another is opened, and starts the new run from nothing', async () => {
    const stand = manualPorts();
    const watch = new RunWatch(stand.ports);
    watch.open(RUN_A.id);
    await answer(stand, RUN_A, page(1, 3));
    assert.equal(watch.getSnapshot().cursor, 3);

    void watch.refresh();
    await flush();
    // The snapshot of A is on its way when the person opens B.
    const underway = last(stand.runs);
    assert.equal(stand.calls.at(-1), `run ${RUN_A.id}`);
    assert.equal(underway.signal.aborted, false);
    watch.open(RUN_B.id);
    assert.equal(underway.signal.aborted, true, 'the request of A was stopped');
    assert.equal(watch.getSnapshot().runId, RUN_B.id);
    assert.equal(watch.getSnapshot().status, 'loading');
    assert.equal(watch.getSnapshot().cursor, 0, 'the cursor starts again');
    assert.deepEqual(watch.getSnapshot().events, []);
    assert.equal(watch.getSnapshot().run, null);
    await flush();
    assert.equal(stand.calls.at(-1), `run ${RUN_B.id}`, 'B is asked for at once');

    // A answers late anyway (a port that ignores its signal): its data is not shown.
    underway.settle.resolve(RUN_A);
    await flush();
    assert.equal(watch.getSnapshot().run, null);
    assert.equal(watch.getSnapshot().runId, RUN_B.id);
    last(stand.runs).settle.resolve(RUN_B);
    await flush();
    last(stand.pages).settle.resolve(page(1, 2));
    await flush();

    assert.equal(stand.calls.at(-1), `events ${RUN_B.id} after=0`);
    const shown = watch.getSnapshot();
    assert.equal(shown.run, RUN_B);
    assert.equal(shown.cursor, 2);
  });

  it('is not blocked by a request that hangs: another run is asked for without waiting for it', async () => {
    const stand = manualPorts();
    const watch = new RunWatch(stand.ports);
    watch.open(RUN_A.id);
    await flush();
    // The snapshot of A never comes back, and the port does not look at its signal.
    watch.open(RUN_B.id);
    await flush();
    assert.deepEqual(stand.calls, [`run ${RUN_A.id}`, `run ${RUN_B.id}`]);
    last(stand.runs).settle.resolve(RUN_B);
    await flush();
    last(stand.pages).settle.resolve(page(1, 1));
    await flush();
    assert.equal(watch.getSnapshot().run, RUN_B);
    assert.equal(watch.getSnapshot().status, 'ready');
  });

  it('stops the request when the run is closed, and ignores an answer that comes after', async () => {
    const stand = manualPorts();
    const watch = new RunWatch(stand.ports);
    watch.open(RUN_A.id);
    await flush();
    last(stand.runs).settle.resolve(RUN_A);
    await flush();
    // The events of A are on their way.
    const underway = last(stand.pages);
    watch.open(null);
    assert.equal(underway.signal.aborted, true);
    assert.equal(watch.getSnapshot().status, 'idle');
    assert.equal(watch.getSnapshot().busy, false);
    underway.settle.resolve(page(1, 4));
    await flush();
    const shown = watch.getSnapshot();
    assert.equal(shown.status, 'idle');
    assert.equal(shown.run, null);
    assert.deepEqual(shown.events, []);
    assert.equal(stand.calls.length, 2, 'nothing more was asked');
  });

  it('stops the request, drops the data and starts from the first event when the session changes', async () => {
    const stand = manualPorts();
    const watch = new RunWatch(stand.ports);
    const first = {};
    const second = {};
    watch.open(RUN_A.id, first);
    await answer(stand, RUN_A, page(1, 3));
    assert.equal(watch.getSnapshot().cursor, 3);

    // The same run, the same account, and nothing in the address changed: only the session is another.
    watch.open(RUN_A.id, first);
    assert.equal(stand.calls.length, 2, 'the same session changes nothing');
    void watch.refresh();
    await flush();
    const underway = last(stand.runs);
    watch.open(RUN_A.id, second);
    assert.equal(underway.signal.aborted, true);
    assert.equal(watch.getSnapshot().cursor, 0);
    assert.deepEqual(watch.getSnapshot().events, []);
    assert.equal(watch.getSnapshot().run, null);
    assert.equal(watch.getSnapshot().status, 'loading');

    underway.settle.resolve(RUN_A);
    await flush();
    assert.equal(watch.getSnapshot().run, null, 'the answer of the old session is not shown');
    last(stand.runs).settle.resolve(RUN_A);
    await flush();
    assert.equal(stand.calls.at(-1), `events ${RUN_A.id} after=0`);
    last(stand.pages).settle.resolve(page(1, 2));
    await flush();
    assert.equal(watch.getSnapshot().cursor, 2);
    assert.deepEqual(
      watch.getSnapshot().events.map((item) => item.seq),
      [1, 2],
    );
  });

  it('stops a request that takes too long, keeps what was read and marks it out of date', async () => {
    const stand = manualPorts();
    const watch = new RunWatch(stand.ports, { readTimeoutMs: 25 });
    watch.open(RUN_A.id);
    await answer(stand, RUN_A, page(1, 3));

    void watch.refresh();
    await flush();
    const hung = last(stand.runs);
    assert.equal(watch.getSnapshot().busy, true);
    await sleep(80);
    assert.equal(hung.signal.aborted, true, 'the request was told to stop');
    const shown = watch.getSnapshot();
    assert.equal(shown.busy, false);
    assert.equal(shown.stale, true);
    assert.equal(shown.failure, 'timeout');
    assert.equal(shown.run, RUN_A);
    assert.equal(shown.events.length, 3);

    // The next poll is not blocked by the one that hung.
    void watch.refresh();
    await answer(stand, RUN_A, page(4, 4));
    assert.equal(watch.getSnapshot().stale, false);
    assert.equal(watch.getSnapshot().cursor, 4);
  });

  it('a first read that hangs ends as failed, and the events that hang are bounded too', async () => {
    const stand = manualPorts();
    const watch = new RunWatch(stand.ports, { readTimeoutMs: 25 });
    watch.open(RUN_A.id);
    await sleep(80);
    assert.equal(watch.getSnapshot().status, 'failed');
    assert.equal(watch.getSnapshot().failure, 'timeout');
    assert.equal(watch.getSnapshot().busy, false);

    void watch.refresh();
    await flush();
    last(stand.runs).settle.resolve(RUN_A);
    await flush();
    const hung = last(stand.pages);
    await sleep(80);
    assert.equal(hung.signal.aborted, true);
    assert.equal(watch.getSnapshot().failure, 'timeout');
    assert.equal(watch.getSnapshot().busy, false);
  });

  it('keeps what it read and marks it out of date when a poll fails, and clears the mark on the next answer', async () => {
    const stand = manualPorts();
    const watch = new RunWatch(stand.ports);
    watch.open(RUN_A.id);
    await answer(stand, RUN_A, page(1, 3));

    void watch.refresh();
    await flush();
    last(stand.runs).settle.reject(new ApiUnreachableError());
    await flush();
    let shown: RunWatchSnapshot = watch.getSnapshot();
    assert.equal(shown.stale, true);
    assert.equal(shown.failure, 'unreachable');
    assert.equal(shown.status, 'ready');
    assert.equal(shown.run, RUN_A);
    assert.equal(shown.events.length, 3);

    void watch.refresh();
    await flush();
    last(stand.runs).settle.reject(http(500));
    await flush();
    shown = watch.getSnapshot();
    assert.equal(shown.failure, 'server');
    assert.equal(shown.stale, true);

    void watch.refresh();
    await answer(stand, RUN_A, page(4, 4));
    shown = watch.getSnapshot();
    assert.equal(shown.stale, false);
    assert.equal(shown.failure, null);
    assert.equal(shown.cursor, 4);
  });

  it('is only "failed" when it has nothing to keep', async () => {
    const stand = manualPorts();
    const watch = new RunWatch(stand.ports);
    watch.open(RUN_A.id);
    await flush();
    last(stand.runs).settle.reject(new ApiUnreachableError());
    await flush();
    const shown = watch.getSnapshot();
    assert.equal(shown.status, 'failed');
    assert.equal(shown.stale, false);
    assert.equal(shown.run, null);
    assert.equal(shown.busy, false);
  });

  for (const [status, expected] of [
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [404, 'not_found'],
  ] as const) {
    it(`takes the data away on ${String(status)}, and does not call it out of date`, async () => {
      const stand = manualPorts();
      const watch = new RunWatch(stand.ports);
      watch.open(RUN_A.id);
      await answer(stand, RUN_A, page(1, 3));
      assert.equal(watch.getSnapshot().run, RUN_A);

      void watch.refresh();
      await flush();
      last(stand.runs).settle.reject(http(status));
      await flush();
      const shown = watch.getSnapshot();
      assert.equal(shown.status, expected);
      assert.equal(shown.run, null);
      assert.deepEqual(shown.events, []);
      assert.equal(shown.cursor, 0);
      assert.equal(shown.stale, false);
      assert.equal(shown.runId, RUN_A.id);
    });
  }

  it('takes the data away when the events are what is refused', async () => {
    const stand = manualPorts();
    const watch = new RunWatch(stand.ports);
    watch.open(RUN_A.id);
    await flush();
    last(stand.runs).settle.resolve(RUN_A);
    await flush();
    last(stand.pages).settle.reject(http(403));
    await flush();
    assert.equal(watch.getSnapshot().status, 'forbidden');
    assert.equal(watch.getSnapshot().run, null);
  });

  it('does not use events that do not continue the ones read, or an answer that does not fit the contract', async () => {
    const stand = manualPorts();
    const watch = new RunWatch(stand.ports);
    watch.open(RUN_A.id);
    await answer(stand, RUN_A, page(1, 3));

    void watch.refresh();
    await answer(stand, RUN_A, page(5, 6));
    let shown = watch.getSnapshot();
    assert.equal(shown.failure, 'invalid');
    assert.equal(shown.stale, true);
    assert.equal(shown.cursor, 3);
    assert.equal(shown.events.length, 3);

    void watch.refresh();
    await flush();
    const mismatch = Object.assign(new Error('The answer does not fit.'), { name: 'ZodError' });
    last(stand.runs).settle.reject(mismatch);
    await flush();
    shown = watch.getSnapshot();
    assert.equal(shown.failure, 'invalid');
    assert.equal(shown.run, RUN_A);
  });

  for (const [name, bad] of [
    ['an empty page that moves the cursor', { events: [], nextAfter: 9, hasMore: false }],
    ['an empty page that lowers the cursor', { events: [], nextAfter: 1, hasMore: false }],
    ['an empty page that says there is more', { events: [], nextAfter: 3, hasMore: true }],
    [
      'a page whose end is not its last event',
      { events: page(4, 5).events, nextAfter: 9, hasMore: false },
    ],
    ['a page with a gap inside', { events: [event(4), event(6)], nextAfter: 6, hasMore: false }],
  ] as const) {
    it(`does not move the cursor for ${name}`, async () => {
      const stand = manualPorts();
      const watch = new RunWatch(stand.ports);
      watch.open(RUN_A.id);
      await answer(stand, RUN_A, page(1, 3));

      void watch.refresh();
      await answer(stand, RUN_A, { ...bad, events: [...bad.events] });
      const shown = watch.getSnapshot();
      assert.equal(shown.cursor, 3);
      assert.equal(shown.events.length, 3);
      assert.equal(shown.failure, 'invalid');
      assert.equal(shown.stale, true);
    });
  }

  it('opening the same run again changes nothing and asks nothing', async () => {
    const stand = manualPorts();
    const watch = new RunWatch(stand.ports);
    watch.open(RUN_A.id);
    await answer(stand, RUN_A, page(1, 2));
    const before = watch.getSnapshot();
    const asked = stand.calls.length;
    watch.open(RUN_A.id);
    await flush();
    assert.equal(watch.getSnapshot(), before);
    assert.equal(stand.calls.length, asked);
  });

  it('tells its listeners about every change', async () => {
    const stand = manualPorts();
    const watch = new RunWatch(stand.ports);
    const seen: string[] = [];
    const stop = watch.subscribe(() => {
      seen.push(watch.getSnapshot().status);
    });
    watch.open(RUN_A.id);
    await answer(stand, RUN_A, page(1, 1));
    stop();
    const count = seen.length;
    watch.open(null);
    assert.equal(seen.length, count, 'a listener that left hears nothing');
    assert.ok(seen.includes('loading'));
    assert.ok(seen.includes('ready'));
  });
});
