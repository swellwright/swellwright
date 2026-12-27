import assert from 'node:assert/strict';
import { it } from 'node:test';

import { FakeClock } from '../testing/fixtures.js';
import {
  m4aIds,
  m4aPlan,
  m4aRunBinding,
  m4aTimedStore,
  runM4aStoreContract,
} from '../testing/m4a-store-contract.js';
import { MemoryM4aStore, type MemoryM4aStoreOptions } from './memory-store.js';

runM4aStoreContract('memory', (options) => {
  const store = new MemoryM4aStore({
    audit: () => {
      if (options.failAudit?.() === true) {
        throw new Error('the audit store is down');
      }
    },
    clock: options.clock,
    ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
  });
  return Promise.resolve({
    store,
    createRun: (runId, binding) => store.registerRun(runId, binding),
    setRun: (runId, change) => store.setRun(runId, change),
    eventTypes: (runId) => Promise.resolve(store.listEvents(runId).map((event) => event.type)),
    // The entries of the writes that committed: an entry staged by a write that failed was never published.
    auditCount: () => Promise.resolve(store.listAudit().length),
  });
});

const T0 = Date.parse('2026-12-26T10:00:00.000Z');

/** A store in memory on a test clock, with writes that set the clock (`now`), and the store itself. */
function memory(options: Omit<MemoryM4aStoreOptions, 'clock'> = {}) {
  const clock = new FakeClock(T0);
  const raw = new MemoryM4aStore({ ...options, clock: clock.now });
  return { raw, store: m4aTimedStore(raw, clock), clock };
}

it('runs one write at a time, so two reservations of one slot cannot both win', async () => {
  const { raw, store } = memory();
  const owner = { id: '0193f5a0-7b3c-7000-8000-0000000000a1', name: 'owner' };
  for (const n of [1, 2]) {
    const ids = m4aIds(n);
    await raw.registerRun(ids.run, m4aRunBinding(n));
    await store.recordRequest({
      request: { idempotencyKey: ids.key },
      plan: m4aPlan(n),
      approvalId: ids.approval,
      requestedBy: null,
      now: T0,
    });
    await store.recordDecision({
      runId: ids.run,
      request: {
        decision: 'approve',
        idempotencyKey: ids.decisionKey,
        planHash: ids.planHash,
        envelopeHash: ids.envelopeHash,
      },
      actor: owner,
      stepUp: true,
      now: T0 + 60_000,
    });
  }
  const results = await Promise.allSettled(
    [1, 2].map((n) => store.reserve({ runId: m4aIds(n).run, actor: owner, now: T0 + 120_000 })),
  );
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected').length, 1);
});

it('publishes a strict audit entry only when its write commits', async () => {
  let crash = true;
  const { raw, store } = memory({
    hooks: {
      beforeCommit: () => {
        if (crash) {
          throw new Error('the process stopped');
        }
      },
    },
  });
  const ids = m4aIds(1);
  await raw.registerRun(ids.run, m4aRunBinding(1));
  const request = {
    request: { idempotencyKey: ids.key },
    plan: m4aPlan(1),
    approvalId: ids.approval,
    requestedBy: null,
    now: T0,
  };
  await assert.rejects(store.recordRequest(request));
  assert.deepEqual(raw.listAudit(), []);
  crash = false;
  await store.recordRequest(request);
  assert.deepEqual(
    raw.listAudit().map((entry) => [entry.seq, entry.fact.kind, entry.fact.object]),
    [[1, 'request', { type: 'm4a_request', id: ids.run }]],
  );
});

it('registers a run in turn with the writes, so a write in flight cannot drop it', async () => {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let hold = false;
  const { raw, store } = memory({
    hooks: {
      beforeCommit: async () => {
        if (hold) {
          await held;
        }
      },
    },
  });
  const first = m4aIds(1);
  await raw.registerRun(first.run, m4aRunBinding(1));
  hold = true;
  // A write that has staged its copy of the state and waits before its commit.
  const writing = store.recordRequest({
    request: { idempotencyKey: first.key },
    plan: m4aPlan(1),
    approvalId: first.approval,
    requestedBy: null,
    now: T0,
  });
  await new Promise((resolve) => setImmediate(resolve));
  const second = m4aIds(2);
  const registering = raw.registerRun(second.run, m4aRunBinding(2));
  hold = false;
  release();
  await writing;
  await registering;
  const write = await store.recordRequest({
    request: { idempotencyKey: second.key },
    plan: m4aPlan(2),
    approvalId: second.approval,
    requestedBy: null,
    now: T0,
  });
  assert.equal(write.record.runId, second.run);
});

it('names an approval and a rejection as audit objects of their own kind', async () => {
  const { raw, store } = memory();
  const owner = { id: '0193f5a0-7b3c-7000-8000-0000000000a1', name: 'owner' };
  for (const [n, decision] of [
    [1, 'approve'],
    [2, 'reject'],
  ] as const) {
    const ids = m4aIds(n);
    await raw.registerRun(ids.run, m4aRunBinding(n));
    await store.recordRequest({
      request: { idempotencyKey: ids.key },
      plan: m4aPlan(n, 'apply', null, 2 + n),
      approvalId: ids.approval,
      requestedBy: null,
      now: T0,
    });
    await store.recordDecision({
      runId: ids.run,
      request:
        decision === 'approve'
          ? {
              decision,
              idempotencyKey: ids.decisionKey,
              planHash: ids.planHash,
              envelopeHash: ids.envelopeHash,
            }
          : { decision, idempotencyKey: ids.decisionKey, planHash: ids.planHash },
      actor: owner,
      stepUp: true,
      now: T0 + 60_000,
    });
  }
  assert.deepEqual(
    raw
      .listAudit()
      .filter((entry) => entry.fact.kind === 'approve' || entry.fact.kind === 'reject')
      .map((entry) => [entry.fact.kind, entry.fact.object]),
    [
      ['approve', { type: 'm4a_approval', id: m4aIds(1).approval }],
      ['reject', { type: 'm4a_rejection', id: m4aIds(2).approval }],
    ],
  );
});
