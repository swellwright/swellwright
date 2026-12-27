// The M4a executor inside the worker loop (ADR 0057, Delivery slice 4b.2), composed by its one factory
// (`createM4aExecution`) over the orchestration in memory, the run store, the server's planner and the emulator of the
// receiver. Every value is synthetic and no host is contacted. Each test drives `tryRunM4a` as the worker does, with a
// worker scope of its own (its stop, its way of calling), and counts what the receiver was asked.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';

import { M4A_SLOT } from '@swellwright/contracts';
import type { Database, Prisma } from '@swellwright/db';
import {
  FenceLostError,
  MemoryEngineDatabase,
  MemoryM4aOrchestrationStore,
  MemoryRunStore,
  type M4aExecutionRecords,
  type M4aOrchestrationStore,
  type M4aRunPlanner,
  type M4aSessionRow,
  type M4aStoreHooks,
  type RunOutcome,
  type RunStore,
  type WorkerExecutionScope,
} from '@swellwright/engine';
import { m4aAuthorityFor, m4aIds, m4aRunIdsOf, m4aSessionRow } from '@swellwright/engine/testing';
import {
  DISABLED_M4A_RECEIVER,
  m4aRunPlanner,
  type M4aPlanningFacts,
  type M4aReceiverPort,
} from '@swellwright/steps';
import { M4A_EMULATOR_DEFAULTS, createM4aEmulator } from '@swellwright/steps/emulator';

import { AuditService } from '../audit/audit.service.js';
import { PrismaRunStore } from '../engine/prisma-run-store.js';
import { createApiFixture, databaseUrl } from '../test-support.js';
import type { M4aInstallation } from './m4a-execution-facts.js';
import {
  createM4aExecution,
  type M4aExecutionDeps,
  type M4aExecutionRuns,
  type M4aExecutionStore,
} from './m4a-executor.js';
import {
  PrismaM4aOrchestrationStore,
  type PrismaM4aOrchestrationOptions,
} from './prisma-m4a-orchestration.js';

const SEC = 1000;
const MIN = 60 * SEC;
const LEASE = 10 * MIN;
const D = M4A_EMULATOR_DEFAULTS;
const T0 = D.startAt;

const OWNER = { id: '0193f5a0-7b3c-7000-8000-0000000000e1', name: 'exec-owner' } as const;
const REQUESTER = { id: '0193f5a0-7b3c-7000-8000-0000000000e2', name: 'exec-operator' } as const;
const OWNER_SESSION = '0193f5a0-7b3c-7000-8000-0000000000f1';
const REQUESTER_SESSION = '0193f5a0-7b3c-7000-8000-0000000000f2';
const EVIDENCE = '0193f5a0-7b3c-7000-8000-0000000005e1';

const CONFIG = {
  mode: 'emulator',
  targetAlias: D.targetAlias,
  targetEpoch: D.targetEpoch,
  admissionGeneration: D.admissionGeneration,
  labSetRevision: D.labSetRevision,
  hostPin: D.hostPin,
  accessRevision: D.accessRevision,
  destinationRevision: D.destinationRevision,
  helperDigest: D.helperDigest,
  windowMs: 60 * MIN,
} as const;

const labSet = (): M4aInstallation['labSet'] => ({
  revision: D.labSetRevision,
  member: {
    targetAlias: D.targetAlias,
    targetEpoch: D.targetEpoch,
    hostPin: D.hostPin,
    identity: 'verified',
    tag: 'sw-lab',
    scope: [M4A_SLOT],
  },
});

const installationOf = (): M4aInstallation => ({
  targetAlias: D.targetAlias,
  targetEpoch: D.targetEpoch,
  admissionGeneration: D.admissionGeneration,
  hostPin: D.hostPin,
  accessRevision: D.accessRevision,
  destinationRevision: D.destinationRevision,
  helperDigest: D.helperDigest,
  labSet: labSet(),
  clockUncertaintyMs: 0,
});

const snapshotOf = (): M4aPlanningFacts => ({
  evidenceId: EVIDENCE,
  labSet: labSet(),
  preimage: { slot: 'absent', ownerAttemptId: null, ledger: 'consistent' },
  takenAt: T0 - MIN,
  evidenceExpiresAt: T0 + 45 * MIN,
  clockUncertaintyMs: 0,
});

type Backend = 'memory' | 'PostgreSQL';

/**
 * The tests' orchestration over PostgreSQL with the server's planner (the constructor is protected, only a subclass
 * passes one). PGlite runs with `fsync` off: the stand skips the durability check only when the connection says so.
 */
class StandOrchestration extends PrismaM4aOrchestrationStore {
  constructor(database: Database, planner: M4aRunPlanner, options: PrismaM4aOrchestrationOptions) {
    super(database, new AuditService(database), planner, options);
  }

  protected override async assertDurable(tx: Prisma.TransactionClient): Promise<void> {
    const [setting] = await tx.$queryRaw<{ v: string }[]>`SELECT current_setting('fsync') AS v`;
    if (setting?.v === 'on') {
      await super.assertDurable(tx);
    }
  }
}

/** The rows of a session and of its user, as the sign-in would have left them. */
async function putSession(database: Database, row: M4aSessionRow): Promise<void> {
  const client = database.client;
  const epoch = BigInt(row.credentialEpoch);
  const user = {
    username: row.actor.name,
    role: row.role as Prisma.UserCreateInput['role'],
    status: row.userActive ? ('active' as const) : ('disabled' as const),
    credentialEpoch: row.sameEpoch ? epoch : epoch + 1n,
  };
  await client.user.upsert({
    where: { id: row.userId },
    create: { id: row.userId, ...user },
    update: user,
  });
  await client.session.create({
    data: {
      id: row.sessionId,
      userId: row.userId,
      tokenHash: randomBytes(32).toString('hex'),
      stage: row.stage as Prisma.SessionCreateInput['stage'],
      expiresAt: new Date(row.expiresAt),
      absoluteExpiresAt: new Date(row.absoluteExpiresAt),
      elevatedUntil: row.elevatedUntil === null ? null : new Date(row.elevatedUntil),
      sourceBucket: 'test',
      credentialEpoch: epoch,
    },
  });
}

/**
 * The orchestration (in memory, or the product's over PostgreSQL) over one database with its run store, its clock the
 * emulator's control plane clock, and a fault that hits the commit of one operation once.
 */
async function stand(backend: Backend) {
  const emulator = createM4aEmulator();
  const clock = (): number => emulator.clock.now();
  const fault = { operation: null as string | null, phase: 'after' as 'before' | 'after' };
  const hit = (phase: 'before' | 'after') => (operation: string) => {
    if (fault.operation === operation && fault.phase === phase) {
      fault.operation = null;
      throw new Error('the answer of the store was lost');
    }
  };
  const hooks: M4aStoreHooks = { beforeCommit: hit('before'), afterCommit: hit('after') };
  const snapshot = { value: snapshotOf() };
  const evidence = { facts: () => Promise.resolve(structuredClone(snapshot.value)) };
  const planner = m4aRunPlanner(CONFIG, evidence);
  const installation = {
    current: () => Promise.resolve(structuredClone(installationOf())),
  };
  const owner = m4aSessionRow(OWNER_SESSION, OWNER);
  const requester = m4aSessionRow(REQUESTER_SESSION, REQUESTER);
  let database: object;
  let store: M4aOrchestrationStore & M4aExecutionRecords;
  let runs: RunStore;
  let close: () => Promise<void>;
  if (backend === 'memory') {
    const memory = new MemoryEngineDatabase({ clock });
    memory.sessions.set(OWNER_SESSION, owner);
    memory.sessions.set(REQUESTER_SESSION, requester);
    database = memory;
    store = new MemoryM4aOrchestrationStore(memory, planner, { hooks });
    runs = new MemoryRunStore(memory);
    close = () => Promise.resolve();
  } else {
    const isolated = await createApiFixture();
    const product = isolated.database;
    await putSession(product, owner);
    await putSession(product, requester);
    database = product;
    store = new StandOrchestration(product, planner, { hooks, clock });
    runs = new PrismaRunStore(product.client, { clock });
    close = () => isolated.drop();
  }
  return { emulator, clock, database, store, runs, evidence, installation, snapshot, fault, close };
}
type Stand = Awaited<ReturnType<typeof stand>>;

/**
 * A receiver that counts what it is asked, around the emulator's; its sends take a second of the control plane's clock
 * (a real one moves on its own; the emulator's stands still unless a test moves it).
 */
function counted(t: Stand, around: M4aReceiverPort = t.emulator.port) {
  const asked = { creates: 0, removes: 0, observes: 0 };
  const receiver: M4aReceiverPort = {
    ...around,
    dispatchCreate: async (request) => {
      asked.creates += 1;
      const answer = await around.dispatchCreate(request);
      t.emulator.clock.advance(SEC);
      return answer;
    },
    dispatchRemove: async (request) => {
      asked.removes += 1;
      const answer = await around.dispatchRemove(request);
      t.emulator.clock.advance(SEC);
      return answer;
    },
    observe: (request) => {
      asked.observes += 1;
      return around.observe(request);
    },
  };
  return { asked, receiver };
}

/** The store of the stand as the execution takes it, each entry replaceable by a test. */
function storeOf(t: Stand, patch: Partial<M4aExecutionStore> = {}): M4aExecutionStore {
  const s = t.store;
  return {
    claimNextM4a: (input) => s.claimNextM4a(input),
    reserveForExecution: (input) => s.reserveForExecution(input),
    readExecution: (input) => s.readExecution(input),
    settle: (input) => s.settle(input),
    recordHeldObservation: (input) => s.recordHeldObservation(input),
    claimDispatch: (request) => s.claimDispatch(request),
    abandonDispatch: (request) => s.abandonDispatch(request),
    recordSendResult: (request) => s.recordSendResult(request),
    getObservation: (observationId) => s.getObservation(observationId),
    ...patch,
  };
}

/** The run store of the stand as the execution takes it, each entry replaceable by a test. */
function runsOf(t: Stand, patch: Partial<M4aExecutionRuns> = {}): M4aExecutionRuns {
  const r = t.runs;
  return {
    acquireLocks: (claim, input) => r.acquireLocks(claim, input),
    renewLease: (claim, input) => r.renewLease(claim, input),
    getSteps: (runId) => r.getSteps(runId),
    beginStep: (claim, index, input) => r.beginStep(claim, index, input),
    checkpointStep: (claim, index, input) => r.checkpointStep(claim, index, input),
    ...patch,
  };
}

/** The execution over the stand, with no heartbeat unless a test asks for one. */
function executionOf(
  t: Stand,
  receiver: M4aReceiverPort,
  options: {
    readonly store?: M4aExecutionStore;
    readonly runs?: M4aExecutionRuns;
    readonly heartbeat?: boolean;
    readonly renewIntervalMs?: number;
    readonly database?: object;
  } = {},
) {
  const deps: M4aExecutionDeps = {
    receiver,
    database: options.database ?? t.database,
    store: options.store ?? t.store,
    runs: options.runs ?? t.runs,
    installation: t.installation,
    evidence: t.evidence,
    clock: t.clock,
    renewIntervalMs: options.renewIntervalMs ?? LEASE / 3,
    heartbeat: options.heartbeat ?? false,
  };
  return createM4aExecution(deps);
}

/** The worker's scope of one call: its stop, and its calls made as they come. */
function lifeOf(controller = new AbortController()): WorkerExecutionScope {
  return { signal: controller.signal, call: (work) => work() };
}

const worker = { workerId: 'm4a-exec-a', leaseMs: LEASE } as const;

/** The n-th apply (or the rollback of `rollbackOf`), requested and approved by another owner; not claimed. */
async function approvedRun(t: Stand, n: number, rollbackOf?: string) {
  const ids = m4aIds(n);
  const written = await t.store.requestRun({
    request:
      rollbackOf === undefined
        ? { idempotencyKey: ids.key }
        : { idempotencyKey: ids.key, sourceAttemptId: rollbackOf },
    ids: m4aRunIdsOf(n),
    authority: m4aAuthorityFor('request', ids.key, REQUESTER_SESSION, REQUESTER),
  });
  const plan = written.request.plan;
  t.emulator.clock.advance(MIN);
  await t.store.decide({
    runId: ids.run,
    request: {
      decision: 'approve',
      idempotencyKey: ids.decisionKey,
      planHash: plan.planHash,
      envelopeHash: plan.binding.envelopeHash,
    },
    authority: m4aAuthorityFor('approve', ids.run, OWNER_SESSION, OWNER),
  });
  t.emulator.clock.advance(MIN);
  return { ids, plan };
}

const stateOf = async (t: Stand, runId: string): Promise<string | undefined> =>
  (await t.runs.getRun(runId))?.state;

/** An apply run to the end through the execution: the marker is the attempt's. */
async function succeededApply(t: Stand, n: number) {
  const { asked, receiver } = counted(t);
  const port = executionOf(t, receiver);
  assert.ok(port !== null);
  const { ids } = await approvedRun(t, n);
  const outcome = await port.tryRunM4a(worker, lifeOf());
  assert.deepEqual(outcome, { kind: 'succeeded', runId: ids.run });
  return { asked, port, ids, receiver };
}

function suite(backend: Backend, skip: string | false): void {
  const its = (name: string, body: (t: Stand) => Promise<void> | void): void => {
    it(name, async () => {
      const t = await stand(backend);
      try {
        await body(t);
      } finally {
        await t.close();
      }
    });
  };

  describe(`the composition of the M4a executor (${backend})`, { skip }, () => {
    its('composes nothing in a disabled build: no worker of it asks for M4a work', (t) => {
      assert.equal(executionOf(t, DISABLED_M4A_RECEIVER), null);
    });

    its(
      'binds one emulator receiver per database: another receiver over the same database is disabled',
      (t) => {
        const first = counted(t).receiver;
        assert.ok(executionOf(t, first) !== null);
        // The same receiver again: the same authority.
        assert.ok(executionOf(t, first) !== null);
        assert.equal(executionOf(t, counted(t).receiver), null);
        // Another database is another installation.
        assert.ok(executionOf(t, counted(t).receiver, { database: {} }) !== null);
      },
    );
  });

  describe(`the M4a executor (${backend})`, { skip }, () => {
    its(
      'runs an approved apply once: one send, one new look after it, and success on that look',
      async (t) => {
        const { asked, port, ids } = await succeededApply(t, 1);
        assert.deepEqual(asked, { creates: 1, removes: 0, observes: 1 });
        assert.equal(t.emulator.mutations().creates, 1);
        assert.equal(await stateOf(t, ids.run), 'succeeded');
        const attempt = await t.store.getAttempt(ids.attempt);
        assert.equal(attempt?.outcome?.outcome, 'succeeded');
        const steps = await t.runs.getSteps(ids.run);
        assert.deepEqual(
          steps.map((step) => step.state),
          ['succeeded', 'succeeded'],
        );
        // Nothing more to take: the queue is empty, and nothing is asked again.
        assert.equal(await port.tryRunM4a(worker, lifeOf()), null);
        assert.deepEqual(asked, { creates: 1, removes: 0, observes: 1 });
      },
    );

    its('rolls an applied marker back with a remove and a new look: rolled back', async (t) => {
      const apply = await succeededApply(t, 2);
      t.emulator.clock.advance(SEC);
      t.snapshot.value = {
        ...snapshotOf(),
        preimage: {
          slot: 'present_owned',
          ownerAttemptId: apply.ids.attempt,
          ledger: 'consistent',
        },
        takenAt: t.clock(),
      };
      const { ids } = await approvedRun(t, 3, apply.ids.attempt);
      const outcome = await apply.port.tryRunM4a(worker, lifeOf());
      assert.deepEqual(outcome, { kind: 'rolled_back', runId: ids.run });
      assert.deepEqual(apply.asked, { creates: 1, removes: 1, observes: 2 });
      assert.equal(await stateOf(t, ids.run), 'rolled_back');
    });

    its('claims nothing once its worker is stopped', async (t) => {
      const { asked, receiver } = counted(t);
      const port = executionOf(t, receiver);
      assert.ok(port !== null);
      const { ids } = await approvedRun(t, 4);
      const stop = new AbortController();
      stop.abort();
      assert.equal(await port.tryRunM4a(worker, lifeOf(stop)), null);
      assert.equal(await t.store.getAttempt(ids.attempt), null);
      assert.deepEqual(asked, { creates: 0, removes: 0, observes: 0 });
      // The run is still the queue's.
      assert.deepEqual(await port.tryRunM4a(worker, lifeOf()), {
        kind: 'succeeded',
        runId: ids.run,
      });
    });

    its(
      'stopped while the receiver answers: no look and no settlement; a takeover settles from the stored result, never sending again',
      async (t) => {
        const stop = new AbortController();
        const inner = counted(t);
        const receiver: M4aReceiverPort = {
          ...inner.receiver,
          dispatchCreate: async (request) => {
            const answer = await inner.receiver.dispatchCreate(request);
            stop.abort();
            return answer;
          },
        };
        const port = executionOf(t, receiver);
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, 5);
        assert.deepEqual(await port.tryRunM4a(worker, lifeOf(stop)), {
          kind: 'stopped',
          runId: ids.run,
        });
        assert.deepEqual(inner.asked, { creates: 1, removes: 0, observes: 0 });
        assert.equal(await stateOf(t, ids.run), 'running');
        assert.deepEqual(await t.store.listObservations(ids.run), []);
        const held = await t.store.getAttempt(ids.attempt);
        assert.ok(held !== null);
        assert.equal(held.outcome, null);
        assert.notEqual(held.sendResult, null);
        // The lease runs out; the next holder reads the result the winner recorded and looks anew.
        t.emulator.clock.advance(LEASE + SEC);
        assert.deepEqual(await port.tryRunM4a({ ...worker, workerId: 'm4a-exec-b' }, lifeOf()), {
          kind: 'succeeded',
          runId: ids.run,
        });
        assert.deepEqual(inner.asked, { creates: 1, removes: 0, observes: 1 });
        assert.equal(t.emulator.mutations().creates, 1);
      },
    );

    its(
      'stopped after the claim of the send and before the receiver: nothing is sent, and the takeover settles lost',
      async (t) => {
        const stop = new AbortController();
        const { asked, receiver } = counted(t);
        const store = storeOf(t, {
          claimDispatch: async (request) => {
            const answer = await t.store.claimDispatch(request);
            stop.abort();
            return answer;
          },
        });
        const port = executionOf(t, receiver, { store });
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, 6);
        assert.deepEqual(await port.tryRunM4a(worker, lifeOf(stop)), {
          kind: 'stopped',
          runId: ids.run,
        });
        assert.equal(asked.creates, 0);
        assert.equal((await t.store.getAttempt(ids.attempt))?.dispatch?.kind, 'claimed');
        t.emulator.clock.advance(LEASE + SEC);
        const outcome = await port.tryRunM4a({ ...worker, workerId: 'm4a-exec-b' }, lifeOf());
        assert.equal(outcome?.kind, 'awaiting_input');
        const attempt = await t.store.getAttempt(ids.attempt);
        assert.equal(attempt?.outcome?.outcome, 'lost');
        // Nothing was ever sent, and the guard is held.
        assert.deepEqual(asked, { creates: 0, removes: 0, observes: 0 });
        assert.equal(t.emulator.mutations().total, 0);
      },
    );

    its(
      'lets go of its run when its fence is lost: no look and no settlement after the refused renewal',
      async (t) => {
        const renewals = { refused: 0 };
        const runs = runsOf(t, {
          renewLease: (claim) => {
            renewals.refused += 1;
            return Promise.reject(new FenceLostError(claim.runId, 'The hold is another worker’s.'));
          },
        });
        const inner = counted(t);
        const receiver: M4aReceiverPort = {
          ...inner.receiver,
          dispatchCreate: async (request) => {
            const answer = await inner.receiver.dispatchCreate(request);
            // The answer comes back after the heartbeat learnt that the hold is lost.
            for (let turn = 0; renewals.refused === 0; turn += 1) {
              assert.ok(turn < 500, 'the heartbeat renews');
              await new Promise((resolve) => setTimeout(resolve, 2));
            }
            await new Promise((resolve) => setTimeout(resolve, 5));
            return answer;
          },
        };
        const port = executionOf(t, receiver, { runs, heartbeat: true, renewIntervalMs: 2 });
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, 7);
        assert.deepEqual(await port.tryRunM4a(worker, lifeOf()), {
          kind: 'lost',
          runId: ids.run,
          reason: 'hold_lost',
        });
        assert.deepEqual(inner.asked, { creates: 1, removes: 0, observes: 0 });
        assert.deepEqual(await t.store.listObservations(ids.run), []);
        assert.equal((await t.store.getAttempt(ids.attempt))?.outcome, null);
      },
    );

    its(
      'settles nothing positive after a failed look: the next holder looks anew before its success',
      async (t) => {
        const inner = counted(t);
        const failing = { next: true };
        const receiver: M4aReceiverPort = {
          ...inner.receiver,
          observe: (request) => {
            if (failing.next) {
              failing.next = false;
              inner.asked.observes += 1;
              return Promise.reject(new Error('the receiver did not answer'));
            }
            return inner.receiver.observe(request);
          },
        };
        const port = executionOf(t, receiver);
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, 8);
        assert.deepEqual(await port.tryRunM4a(worker, lifeOf()), {
          kind: 'lost',
          runId: ids.run,
          reason: 'verification_unavailable',
        });
        assert.deepEqual(await t.store.listObservations(ids.run), []);
        assert.equal((await t.store.getAttempt(ids.attempt))?.outcome, null);
        t.emulator.clock.advance(LEASE + SEC);
        assert.deepEqual(await port.tryRunM4a({ ...worker, workerId: 'm4a-exec-b' }, lifeOf()), {
          kind: 'succeeded',
          runId: ids.run,
        });
        const looks = await t.store.listObservations(ids.run);
        assert.equal(looks.length, 1);
        assert.equal(
          (await t.store.getAttempt(ids.attempt))?.outcome?.verifiedByObservationId,
          looks[0]?.observationId,
        );
        assert.deepEqual(inner.asked, { creates: 1, removes: 0, observes: 2 });
      },
    );

    its(
      'does not look in the millisecond of its claim: a clock that stands still settles nothing',
      async (t) => {
        const asked = { creates: 0, observes: 0 };
        // The emulator's own port: its sends take no time on the control plane's clock.
        const receiver: M4aReceiverPort = {
          ...t.emulator.port,
          dispatchCreate: (request) => {
            asked.creates += 1;
            return t.emulator.port.dispatchCreate(request);
          },
          observe: (request) => {
            asked.observes += 1;
            return t.emulator.port.observe(request);
          },
        };
        const port = executionOf(t, receiver);
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, 9);
        assert.deepEqual(await port.tryRunM4a(worker, lifeOf()), {
          kind: 'lost',
          runId: ids.run,
          reason: 'verification_unavailable',
        });
        assert.deepEqual(asked, { creates: 1, observes: 0 });
        assert.equal((await t.store.getAttempt(ids.attempt))?.outcome, null);
      },
    );

    its(
      'writes the captured answer again when the record of the send lost its acknowledgement, and sends once',
      async (t) => {
        const { asked, receiver } = counted(t);
        const port = executionOf(t, receiver);
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, 10);
        t.fault.operation = 'recordSendResult';
        assert.deepEqual(await port.tryRunM4a(worker, lifeOf()), {
          kind: 'succeeded',
          runId: ids.run,
        });
        assert.deepEqual(asked, { creates: 1, removes: 0, observes: 1 });
      },
    );

    its(
      'answers a settlement whose acknowledgement was lost with the identical settlement, which the store replays',
      async (t) => {
        const { asked, receiver } = counted(t);
        const port = executionOf(t, receiver);
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, 11);
        t.fault.operation = 'settle';
        assert.deepEqual(await port.tryRunM4a(worker, lifeOf()), {
          kind: 'succeeded',
          runId: ids.run,
        });
        assert.deepEqual(asked, { creates: 1, removes: 0, observes: 1 });
        assert.equal((await t.store.getAttempt(ids.attempt))?.outcome?.outcome, 'succeeded');
      },
    );

    its(
      'sends nothing on a reservation whose acknowledgement was lost; the next holder reads it back and sends once',
      async (t) => {
        const { asked, receiver } = counted(t);
        const port = executionOf(t, receiver);
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, 12);
        t.fault.operation = 'reserveForExecution';
        assert.deepEqual(await port.tryRunM4a(worker, lifeOf()), {
          kind: 'lost',
          runId: ids.run,
          reason: 'reservation_unknown',
        });
        assert.equal(asked.creates, 0);
        t.emulator.clock.advance(LEASE + SEC);
        assert.deepEqual(await port.tryRunM4a({ ...worker, workerId: 'm4a-exec-b' }, lifeOf()), {
          kind: 'succeeded',
          runId: ids.run,
        });
        assert.equal(asked.creates, 1);
      },
    );

    its('is never given a run cancelled before a send was possible', async (t) => {
      const { asked, receiver } = counted(t);
      const port = executionOf(t, receiver);
      assert.ok(port !== null);
      const { ids } = await approvedRun(t, 14);
      const cancelled = await t.store.cancel({
        runId: ids.run,
        authority: m4aAuthorityFor('cancel', ids.run, OWNER_SESSION, OWNER),
      });
      assert.equal(cancelled.kind, 'cancelled');
      assert.equal(await port.tryRunM4a(worker, lifeOf()), null);
      assert.equal(await stateOf(t, ids.run), 'cancelled');
      assert.deepEqual(asked, { creates: 0, removes: 0, observes: 0 });
    });

    its(
      'keeps a cancel asked once a send was possible: the takeover settles lost, never cancelled, and sends nothing',
      async (t) => {
        const { asked, receiver } = counted(t);
        const port = executionOf(t, receiver);
        assert.ok(port !== null);
        const { ids, plan } = await approvedRun(t, 18);
        // An earlier holder claimed the send and was gone before the receiver was asked.
        const got = await t.store.claimNextM4a({ workerId: 'm4a-gone', leaseMs: LEASE });
        assert.equal(got?.kind, 'claimed');
        const claim = got.claimed.claim;
        assert.equal((await t.runs.acquireLocks(claim, { now: t.clock(), ttlMs: LEASE })).ok, true);
        assert.equal((await t.store.reserveForExecution({ claim, actor: null })).kind, 'reserved');
        await t.runs.beginStep(claim, 0, { now: t.clock() });
        const claimed = await t.store.claimDispatch({
          runId: ids.run,
          attemptId: ids.attempt,
          envelopeHash: plan.binding.envelopeHash,
          fence: claim.fence,
          at: new Date(t.clock()).toISOString(),
        });
        assert.equal(claimed.kind, 'claimed');
        const cancelled = await t.store.cancel({
          runId: ids.run,
          authority: m4aAuthorityFor('cancel', ids.run, OWNER_SESSION, OWNER),
        });
        assert.equal(cancelled.kind, 'requested');
        t.emulator.clock.advance(LEASE + SEC);
        const outcome = await port.tryRunM4a(worker, lifeOf());
        assert.equal(outcome?.kind, 'awaiting_input');
        const run = await t.runs.getRun(ids.run);
        assert.notEqual(run?.cancelRequestedAt ?? null, null);
        assert.equal((await t.store.getAttempt(ids.attempt))?.outcome?.outcome, 'lost');
        assert.deepEqual(asked, { creates: 0, removes: 0, observes: 0 });
      },
    );

    its(
      'stopped while the receiver answers its look: the look is not written and nothing is settled',
      async (t) => {
        const stop = new AbortController();
        const inner = counted(t);
        const receiver: M4aReceiverPort = {
          ...inner.receiver,
          observe: async (request) => {
            const answer = await inner.receiver.observe(request);
            stop.abort();
            return answer;
          },
        };
        const port = executionOf(t, receiver);
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, 15);
        assert.deepEqual(await port.tryRunM4a(worker, lifeOf(stop)), {
          kind: 'stopped',
          runId: ids.run,
        });
        assert.deepEqual(inner.asked, { creates: 1, removes: 0, observes: 1 });
        assert.deepEqual(await t.store.listObservations(ids.run), []);
        assert.equal((await t.store.getAttempt(ids.attempt))?.outcome, null);
      },
    );

    its(
      'takes no step output for a send: a record that never lands leaves the run, and the takeover settles lost',
      async (t) => {
        const { asked, receiver } = counted(t);
        const records = { tried: 0 };
        const store = storeOf(t, {
          recordSendResult: () => {
            records.tried += 1;
            return Promise.reject(new Error('the database went away'));
          },
        });
        const port = executionOf(t, receiver, { store });
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, 16);
        assert.deepEqual(await port.tryRunM4a(worker, lifeOf()), {
          kind: 'lost',
          runId: ids.run,
          reason: 'send_result_unknown',
        });
        // The step said `sent`; no look and no settlement follow without the stored result.
        assert.equal(asked.creates, 1);
        assert.equal(asked.observes, 0);
        assert.ok(records.tried > 1);
        assert.equal((await t.store.getAttempt(ids.attempt))?.sendResult, null);
        t.emulator.clock.advance(LEASE + SEC);
        const outcome = await port.tryRunM4a({ ...worker, workerId: 'm4a-exec-b' }, lifeOf());
        assert.equal(outcome?.kind, 'awaiting_input');
        assert.equal((await t.store.getAttempt(ids.attempt))?.outcome?.outcome, 'lost');
        assert.deepEqual(asked, { creates: 1, removes: 0, observes: 0 });
      },
    );

    its(
      'takes no checkpoint for a send: a claimed attempt with a checkpointed step but no result is lost',
      async (t) => {
        const { asked, receiver } = counted(t);
        const port = executionOf(t, receiver);
        assert.ok(port !== null);
        const { ids, plan } = await approvedRun(t, 17);
        const got = await t.store.claimNextM4a({ workerId: 'm4a-gone', leaseMs: LEASE });
        assert.equal(got?.kind, 'claimed');
        const claim = got.claimed.claim;
        assert.equal((await t.runs.acquireLocks(claim, { now: t.clock(), ttlMs: LEASE })).ok, true);
        assert.equal((await t.store.reserveForExecution({ claim, actor: null })).kind, 'reserved');
        await t.runs.beginStep(claim, 0, { now: t.clock() });
        const claimed = await t.store.claimDispatch({
          runId: ids.run,
          attemptId: ids.attempt,
          envelopeHash: plan.binding.envelopeHash,
          fence: claim.fence,
          at: new Date(t.clock()).toISOString(),
        });
        assert.equal(claimed.kind, 'claimed');
        // A checkpoint that says the receiver made the marker, with no send result behind it.
        await t.runs.checkpointStep(claim, 0, {
          now: t.clock(),
          output: { attemptId: ids.attempt, dispatch: 'sent', senderRefusal: null, answer: null },
          undo: [],
        });
        t.emulator.clock.advance(LEASE + SEC);
        const outcome = await port.tryRunM4a(worker, lifeOf());
        assert.equal(outcome?.kind, 'awaiting_input');
        assert.equal((await t.store.getAttempt(ids.attempt))?.outcome?.outcome, 'lost');
        assert.deepEqual(asked, { creates: 0, removes: 0, observes: 0 });
      },
    );

    its(
      'never begins again a send step an earlier holder began without a claim: it closes the attempt unsent',
      async (t) => {
        const { asked, receiver } = counted(t);
        const port = executionOf(t, receiver);
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, 13);
        // An earlier holder reserved and began the send step, then was gone before its claim.
        const got = await t.store.claimNextM4a({ workerId: 'm4a-gone', leaseMs: LEASE });
        assert.equal(got?.kind, 'claimed');
        const claim = got.claimed.claim;
        assert.equal((await t.runs.acquireLocks(claim, { now: t.clock(), ttlMs: LEASE })).ok, true);
        assert.equal((await t.store.reserveForExecution({ claim, actor: null })).kind, 'reserved');
        await t.runs.beginStep(claim, 0, { now: t.clock() });
        t.emulator.clock.advance(LEASE + SEC);
        const outcome: RunOutcome | null = await port.tryRunM4a(worker, lifeOf());
        assert.deepEqual(outcome, { kind: 'failed', runId: ids.run });
        const attempt = await t.store.getAttempt(ids.attempt);
        assert.ok(attempt !== null);
        assert.equal(attempt.dispatch?.kind, 'abandoned');
        assert.equal(attempt.outcome?.outcome, 'failed');
        assert.equal(asked.creates, 0);
        assert.equal(t.emulator.mutations().total, 0);
      },
    );
  });
}

suite('memory', false);
// The same scenarios over the product's stores; PostgreSQL is not reached without a test database.
suite(
  'PostgreSQL',
  databaseUrl === undefined ? 'no PostgreSQL test database is configured' : false,
);
