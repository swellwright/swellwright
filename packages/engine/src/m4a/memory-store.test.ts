import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  m4aIds,
  m4aPlan,
  m4aRunBinding,
  runM4aStoreContract,
} from '../testing/m4a-store-contract.js';
import { MemoryM4aStore } from './memory-store.js';

runM4aStoreContract('memory', (options) => {
  const store = new MemoryM4aStore({
    audit: () => {
      if (options.failAudit?.() === true) {
        throw new Error('the audit store is down');
      }
    },
    ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
  });
  return Promise.resolve({
    store,
    createRun: (runId, binding) => {
      store.registerRun(runId, binding);
      return Promise.resolve();
    },
    setRun: (runId, change) => store.setRun(runId, change),
    eventTypes: (runId) => Promise.resolve(store.listEvents(runId).map((event) => event.type)),
    // The entries of the writes that committed: an entry staged by a write that failed was never published.
    auditCount: () => Promise.resolve(store.listAudit().length),
  });
});

it('runs one write at a time, so two reservations of one slot cannot both win', async () => {
  const store = new MemoryM4aStore();
  const T0 = Date.parse('2026-12-26T10:00:00.000Z');
  const owner = { id: '0193f5a0-7b3c-7000-8000-0000000000a1', name: 'owner' };
  for (const n of [1, 2]) {
    const ids = m4aIds(n);
    store.registerRun(ids.run, m4aRunBinding(n));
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
  const store = new MemoryM4aStore({
    hooks: {
      beforeCommit: () => {
        if (crash) {
          throw new Error('the process stopped');
        }
      },
    },
  });
  const ids = m4aIds(1);
  store.registerRun(ids.run, m4aRunBinding(1));
  const request = {
    request: { idempotencyKey: ids.key },
    plan: m4aPlan(1),
    approvalId: ids.approval,
    requestedBy: null,
    now: Date.parse('2026-12-26T10:00:00.000Z'),
  };
  await assert.rejects(store.recordRequest(request));
  assert.deepEqual(store.listAudit(), []);
  crash = false;
  await store.recordRequest(request);
  assert.deepEqual(
    store.listAudit().map((entry) => [entry.seq, entry.fact.kind, entry.fact.object]),
    [[1, 'request', { type: 'm4a_request', id: ids.run }]],
  );
});
