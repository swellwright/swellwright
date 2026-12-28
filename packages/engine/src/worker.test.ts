import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { describe, it } from 'node:test';

import { MemoryRunStore } from './memory-store.js';
import type { JsonValue } from './plan.js';
import { StepRegistry } from './registry.js';
import { defineStep, type Schema } from './step.js';
import { FakeClock, plan, runId } from './testing/fixtures.js';
import { runWorkerScenarios } from './testing/worker-scenarios.js';
import {
  ShutdownError,
  Worker,
  abortableSleep,
  type M4aExecutionPort,
  type RunOutcome,
  type WorkerExecutionScope,
} from './worker.js';

runWorkerScenarios('in memory', () => Promise.resolve({ store: new MemoryRunStore() }));

const json: Schema<JsonValue> = { parse: (input) => input as JsonValue };

/** A worker over the store in memory with one ordinary step, and the M4a executor the test gives (or none). */
function stand(m4a?: M4aExecutionPort) {
  const clock = new FakeClock();
  const store = new MemoryRunStore();
  const asked: string[] = [];
  const watched = new Proxy(store, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') {
        return value;
      }
      const bound = (value as (...args: unknown[]) => unknown).bind(target);
      return property === 'claimNext'
        ? (...args: unknown[]) => {
            asked.push('ordinary');
            return bound(...args);
          }
        : bound;
    },
  });
  const registry = new StepRegistry<null>().register(
    defineStep<JsonValue, JsonValue, null>({
      key: 'test.step-0',
      title: () => 'one step',
      estimateSeconds: () => 1,
      locks: () => [],
      plan: () => Promise.resolve([]),
      input: json,
      output: json,
      apply: () => Promise.resolve(null),
    }),
  );
  const worker = new Worker<null>({
    store: watched,
    registry,
    ports: null,
    workerId: 'worker-m4a-test',
    now: clock.now,
    renewIntervalMs: 10_000,
    heartbeat: false,
    pollMs: 1,
    ...(m4a === undefined ? {} : { m4a }),
  });
  const submit = async (n: number): Promise<string> => {
    const run = await store.createRun({
      id: runId(n),
      plan: plan([{}]),
      risk: 'low',
      requestedBy: null,
      now: clock.now(),
    });
    await store.applyEvent(run.id, 'queue', { now: clock.now() });
    return run.id;
  };
  return { store, worker, asked, submit };
}

/** A promise that the test settles by hand. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

describe('the worker and the M4a executor', () => {
  it('asks the two queues in turn, the other one only when the first had nothing; ordinary runs are done as before', async () => {
    const answers: (RunOutcome | null)[] = [null, null, { kind: 'succeeded', runId: 'x' }];
    let t: ReturnType<typeof stand> | null = null;
    const port: M4aExecutionPort = {
      tryRunM4a: (worker) => {
        t?.asked.push('m4a');
        // The worker gives its own name and a lease of three renewals, nothing else.
        assert.deepEqual(worker, { workerId: 'worker-m4a-test', leaseMs: 30_000 });
        return Promise.resolve(answers.shift() ?? null);
      },
    };
    t = stand(port);
    const first = await t.submit(1);
    const second = await t.submit(2);
    assert.deepEqual(await t.worker.runOnce(), { kind: 'succeeded', runId: first });
    assert.deepEqual(await t.worker.runOnce(), { kind: 'succeeded', runId: second });
    assert.equal(await t.worker.runOnce(), null);
    assert.deepEqual(await t.worker.runOnce(), { kind: 'succeeded', runId: 'x' });
    assert.deepEqual(t.asked, [
      'm4a',
      'ordinary',
      'ordinary',
      'm4a',
      'ordinary',
      'ordinary',
      'm4a',
    ]);
    assert.equal((await t.store.getRun(first))?.state, 'succeeded');
  });

  it('without an executor asks the ordinary queue only', async () => {
    const t = stand();
    const id = await t.submit(1);
    assert.deepEqual(await t.worker.runOnce(), { kind: 'succeeded', runId: id });
    assert.equal(await t.worker.runOnce(), null);
    assert.deepEqual(t.asked, ['ordinary', 'ordinary']);
  });

  it('gives the executor the stop of the worker, and refuses its calls once the worker gave up waiting', async () => {
    const entered = gate();
    const release = gate();
    const seen: { reason: unknown; refused: unknown } = { reason: null, refused: null };
    const port: M4aExecutionPort = {
      async tryRunM4a(_worker, scope: WorkerExecutionScope) {
        entered.open();
        // An executor that does not give up on the stop: the worker is halted, and its next call refused.
        await release.promise;
        seen.reason = scope.signal.reason;
        await scope
          .call(() => Promise.resolve('a write'))
          .catch((error: unknown) => {
            seen.refused = error;
          });
        return null;
      },
    };
    const t = stand(port);
    t.worker.start();
    await entered.promise;
    await t.worker.stop({ timeoutMs: 20 });
    release.open();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(seen.reason instanceof ShutdownError);
    assert.ok(seen.refused instanceof Error);
    assert.equal(seen.refused.name, 'HaltedError');
    // A stopped worker asks nobody for work.
    assert.equal(await t.worker.runOnce(), null);
  });

  it('waits in `stop` for a call of the executor that is on its way', async () => {
    const entered = gate();
    const write = gate();
    let written = false;
    const port: M4aExecutionPort = {
      async tryRunM4a(_worker, scope) {
        await scope.call(async () => {
          entered.open();
          await write.promise;
          written = true;
        });
        return { kind: 'stopped', runId: 'x' };
      },
    };
    const t = stand(port);
    t.worker.start();
    await entered.promise;
    const stopping = t.worker.stop();
    let stopped = false;
    void stopping.then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(stopped, false);
    write.open();
    await stopping;
    assert.equal(written, true);
  });
});

describe('the sleep of an idle loop', () => {
  it('leaves no listener on the signal when the timer ends it, so a loop that idles for days does not grow', async () => {
    const controller = new AbortController();
    for (let poll = 0; poll < 200; poll += 1) {
      await abortableSleep(0, controller.signal);
    }
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  });

  it('is ended at once by the signal, and takes its timer and its listener away', async () => {
    const controller = new AbortController();
    const began = Date.now();
    const sleeping = abortableSleep(60_000, controller.signal);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 1);
    controller.abort();
    await sleeping;
    assert.ok(Date.now() - began < 1_000);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    // A signal that is already aborted ends it without a timer.
    await abortableSleep(60_000, controller.signal);
  });
});
