import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { M4A_WORKFLOW_KEYS } from '@swellwright/contracts';
import type { Prisma } from '@swellwright/db';
import { InvalidTransitionError, planHash } from '@swellwright/engine';
import {
  plan,
  node,
  runId,
  runStoreContract,
  runWorkerScenarios,
  type StoreUnderTest,
} from '@swellwright/engine/testing';

import { createApiFixture, databaseUrl } from '../test-support.js';
import {
  PrismaRunStore,
  RESOURCE_LOCK_NAMESPACE,
  RUN_LOCK_NAMESPACE,
  resourceLockName,
} from './prisma-run-store.js';

const skip = databaseUrl === undefined ? 'no PostgreSQL test database is configured' : false;

/** A schema of its own for every test, with every shipped migration applied. */
async function make(): Promise<StoreUnderTest> {
  const isolated = await createApiFixture();
  return { store: new PrismaRunStore(isolated.database.client), close: () => isolated.drop() };
}

// The same rules as the store in memory, and the same scenarios of the loop (a worker killed at each point, a stalled worker,
// contested locks, cancel and pause), on a real PostgreSQL.
runStoreContract('PostgreSQL', make, { skip });
runWorkerScenarios('PostgreSQL', make, { skip });

describe('the generic claim over PostgreSQL', { skip }, () => {
  it('passes over more older M4a runs than it looks at in one poll to the oldest ordinary run', async () => {
    const isolated = await createApiFixture();
    try {
      const client = isolated.database.client;
      const store = new PrismaRunStore(client);
      const T0 = 1_000_000;
      // More M4a runs than one look of the claim takes in (20), all older than the ordinary run and claimable by state
      // alone. Written as rows: no generic entry point creates an M4a run.
      for (let n = 1; n <= 25; n += 1) {
        const m4aPlan = { ...plan([{}]), workflowKey: M4A_WORKFLOW_KEYS.apply };
        await client.run.create({
          data: {
            id: runId(100 + n),
            workflowKey: m4aPlan.workflowKey,
            params: {},
            plan: m4aPlan as unknown as Prisma.InputJsonValue,
            planHash: planHash(m4aPlan),
            state: n % 2 === 0 ? 'queued' : 'running',
            risk: 'high',
            requestedBy: null,
            createdAt: new Date(T0 + n),
          },
        });
      }
      const ordinary = await store.createRun({
        id: runId(1),
        plan: plan([{}]),
        risk: 'low',
        requestedBy: null,
        now: T0 + 1_000,
      });
      await store.applyEvent(ordinary.id, 'queue', { now: T0 + 1_000 });
      const got = await store.claimNext({ workerId: 'generic', now: T0 + 2_000, leaseMs: 30_000 });
      assert.equal(got?.claim.runId, ordinary.id);
      for (let n = 1; n <= 25; n += 1) {
        assert.equal((await store.getRun(runId(100 + n)))?.fence, 0);
      }
    } finally {
      await isolated.drop();
    }
  });
});

// What only a server that runs transactions side by side can show: the claims and the locks of several loops do not
// overlap. A stand that serialises everything (`SW_TEST_DATABASE_POOL=1`) cannot, so these are left to the CI service.
const concurrent = skip === false && process.env['SW_TEST_DATABASE_POOL'] !== '1';

describe(
  'several loops on one PostgreSQL',
  { skip: concurrent ? false : skip || 'the stand runs one connection' },
  () => {
    const T0 = 1_000_000;
    const LEASE = 30_000;

    it('claim every queued run once, however many of them ask at the same time', async () => {
      const { store, close } = await make();
      try {
        const ids: string[] = [];
        for (let n = 1; n <= 12; n += 1) {
          const run = await store.createRun({
            id: runId(n),
            plan: plan([{}]),
            risk: 'low',
            requestedBy: null,
            now: T0 + n,
          });
          await store.applyEvent(run.id, 'queue', { now: T0 + n });
          ids.push(run.id);
        }
        const claimed: string[] = [];
        for (let round = 0; round < 6; round += 1) {
          const got = await Promise.all(
            ['a', 'b', 'c', 'd'].map((workerId) =>
              store.claimNext({ workerId, now: T0 + 100, leaseMs: LEASE }),
            ),
          );
          for (const one of got) {
            if (one !== null) {
              claimed.push(one.claim.runId);
            }
          }
        }
        // No run was claimed twice, and every one was claimed.
        assert.equal(new Set(claimed).size, claimed.length);
        assert.deepEqual([...claimed].sort(), [...ids].sort());
        for (const id of ids) {
          assert.equal((await store.getRun(id))?.fence, 1);
        }
      } finally {
        await close?.();
      }
    });

    it('give a lock that two runs ask for at the same moment to one of them', async () => {
      const { store, close } = await make();
      try {
        for (const n of [1, 2]) {
          const run = await store.createRun({
            id: runId(n),
            plan: plan([{ locks: [node('n-1')] }]),
            risk: 'low',
            requestedBy: null,
            now: T0 + n,
          });
          await store.applyEvent(run.id, 'queue', { now: T0 + n });
        }
        const first = await store.claimNext({ workerId: 'a', now: T0 + 100, leaseMs: LEASE });
        const second = await store.claimNext({ workerId: 'b', now: T0 + 100, leaseMs: LEASE });
        assert.ok(first && second);
        const results = await Promise.all([
          store.acquireLocks(first.claim, { now: T0 + 200, ttlMs: LEASE }),
          store.acquireLocks(second.claim, { now: T0 + 200, ttlMs: LEASE }),
        ]);
        assert.equal(results.filter((result) => result.ok).length, 1);
        const holders = (await store.listLocks()).map((lock) => lock.holder);
        assert.equal(holders.length, 1);
        assert.equal(holders[0], results[0].ok ? first.claim.runId : second.claim.runId);
      } finally {
        await close?.();
      }
    });

    it('make the renewal, the intent and the release of a run wait for whoever works on the locks of its resources', async () => {
      for (const operation of ['renewLease', 'beginStep', 'finishRun'] as const) {
        const isolated = await createApiFixture();
        let release: () => void = () => undefined;
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        try {
          const store = new PrismaRunStore(isolated.database.client);
          const run = await store.createRun({
            id: runId(1),
            plan: plan([{ locks: [node('n-1')] }]),
            risk: 'low',
            requestedBy: null,
            now: T0,
          });
          await store.applyEvent(run.id, 'queue', { now: T0 });
          const claimed = await store.claimNext({ workerId: 'a', now: T0 + 100, leaseMs: LEASE });
          assert.ok(claimed);
          await store.acquireLocks(claimed.claim, { now: T0 + 200, ttlMs: LEASE });

          // Another transaction is deciding about the lock of `node:n-1`, as the acquisition of a competing run does.
          let started: () => void = () => undefined;
          const startedPromise = new Promise<void>((resolve) => {
            started = resolve;
          });
          const holder = isolated.database.client.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(${RESOURCE_LOCK_NAMESPACE}::int, hashtext(${resourceLockName('node:n-1')}))`;
            started();
            await released;
          });
          await startedPromise;

          const call =
            operation === 'renewLease'
              ? store.renewLease(claimed.claim, { now: T0 + 300, leaseMs: LEASE })
              : operation === 'beginStep'
                ? store.beginStep(claimed.claim, 0, { now: T0 + 300 })
                : store.finishRun(claimed.claim, 'wait', { now: T0 + 300, retryAfter: T0 + 9_000 });
          const early = await Promise.race([
            call.then(
              () => 'done',
              () => 'done',
            ),
            new Promise<string>((resolve) => {
              setTimeout(() => {
                resolve('waiting');
              }, 400);
            }),
          ]);
          assert.equal(early, 'waiting', `${operation} did not wait for the lock of the resource`);
          release();
          await holder;
          await call;
        } finally {
          release();
          await isolated.drop();
        }
      }
    });

    it('take their advisory locks in a key space of their own: the one-integer locks of the rest of the API, with the same numbers, are no reason to wait', async () => {
      const isolated = await createApiFixture();
      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let releaseTwo: () => void = () => undefined;
      const releasedTwo = new Promise<void>((resolve) => {
        releaseTwo = resolve;
      });
      try {
        const store = new PrismaRunStore(isolated.database.client);
        const run = await store.createRun({
          id: runId(1),
          plan: plan([{ locks: [node('n-1')] }]),
          risk: 'low',
          requestedBy: null,
          now: T0,
        });
        await store.applyEvent(run.id, 'queue', { now: T0 });

        let started: () => void = () => undefined;
        const startedPromise = new Promise<void>((resolve) => {
          started = resolve;
        });
        // Audit, plugins and baselines take \`pg_advisory_xact_lock(bigint)\` of a hash of some text. Whatever text hashes to the
        // number of the run or of its resource, it is not the lock of the engine, which has two integers.
        const holder = isolated.database.client.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`run:${run.id}`}))`;
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${run.id}))`;
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${resourceLockName('node:n-1')}))`;
          started();
          await released;
        });
        await startedPromise;
        const outcome = await Promise.race([
          store.claimNext({ workerId: 'a', now: T0 + 100, leaseMs: LEASE }).then(
            (got) => (got === null ? 'nothing' : 'claimed'),
            () => 'failed',
          ),
          new Promise<string>((resolve) => {
            setTimeout(() => {
              resolve('waiting');
            }, 1_000);
          }),
        ]);
        assert.equal(outcome, 'claimed');
        release();
        await holder;

        // The lock of the engine itself does keep a run from being taken: the run in hand is skipped, not waited for.
        const second = await store.createRun({
          id: runId(2),
          plan: plan([{}]),
          risk: 'low',
          requestedBy: null,
          now: T0 + 1,
        });
        await store.applyEvent(second.id, 'queue', { now: T0 + 1 });
        let startedTwo: () => void = () => undefined;
        const startedTwoPromise = new Promise<void>((resolve) => {
          startedTwo = resolve;
        });
        const writer = isolated.database.client.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${RUN_LOCK_NAMESPACE}::int, hashtext(${second.id}))`;
          startedTwo();
          await releasedTwo;
        });
        await startedTwoPromise;
        const skipped = await Promise.race([
          store.claimNext({ workerId: 'b', now: T0 + 100, leaseMs: LEASE }).then(
            (got) => (got === null ? 'nothing' : 'claimed'),
            () => 'failed',
          ),
          new Promise<string>((resolve) => {
            setTimeout(() => {
              resolve('waiting');
            }, 1_000);
          }),
        ]);
        assert.equal(skipped, 'nothing');
        releaseTwo();
        await writer;
      } finally {
        release();
        releaseTwo();
        await isolated.drop();
      }
    });

    it('let one of several people who answer the same run at once win, and keep the events in order', async () => {
      const { store, close } = await make();
      try {
        const id = runId(1);
        await store.createRun({ id, plan: plan([{}]), risk: 'low', requestedBy: null, now: T0 });
        await store.applyEvent(id, 'queue', { now: T0 });
        const outcomes = await Promise.allSettled(
          Array.from({ length: 6 }, (_, n) =>
            store.applyEvent(id, 'cancel', { now: T0 + 10 + n, actor: `person-${String(n)}` }),
          ),
        );
        assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
        for (const outcome of outcomes) {
          if (outcome.status === 'rejected') {
            assert.ok(outcome.reason instanceof InvalidTransitionError);
          }
        }
        const events = await store.listEvents(id, 0, 50);
        assert.deepEqual(
          events.map((event) => event.seq),
          [1, 2, 3],
        );
        assert.deepEqual(
          events.map((event) => event.type),
          ['run.created', 'run.queue', 'run.cancel'],
        );
      } finally {
        await close?.();
      }
    });
  },
);
