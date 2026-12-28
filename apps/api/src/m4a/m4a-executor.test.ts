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
  InvalidDataError,
  M4aCommitUnknownError,
  MemoryEngineDatabase,
  MemoryM4aOrchestrationStore,
  MemoryRunStore,
  NotFoundError,
  StateConflictError,
  M4aAuthorityError,
  M4aRefusedError,
  type M4aExecutionRecords,
  type M4aInstallationHold,
  type M4aOrchestrationStore,
  type M4aRunPlanner,
  type M4aSessionRow,
  type M4aStoreHooks,
  type RunOutcome,
  type RunStore,
  type WorkerExecutionScope,
} from '@swellwright/engine';
import { m4aIssueAuthority } from '@swellwright/engine/m4a-authority-issuer';
import {
  M4A_SHARED_RUNS,
  m4aAuthorityFor,
  m4aCommandBound,
  m4aIds,
  m4aRunIdsOf,
  m4aSessionRow,
  m4aTestId,
} from '@swellwright/engine/testing';
import {
  DISABLED_M4A_RECEIVER,
  m4aRunPlanner,
  type M4aPlanningFacts,
  type M4aReceiverPort,
} from '@swellwright/steps';
import {
  M4A_EMULATOR_DEFAULTS,
  createM4aEmulator,
  type M4aRevocationAck,
} from '@swellwright/steps/emulator';

import { AuditService } from '../audit/audit.service.js';
import { PrismaRunStore } from '../engine/prisma-run-store.js';
import { createApiFixture, databaseUrl } from '../test-support.js';
import type { M4aInstallation } from './m4a-execution-facts.js';
import {
  createM4aExecution,
  m4aResetExecutionForTests,
  type M4aExecution,
  type M4aExecutionDeps,
  type M4aExecutionRuns,
  type M4aExecutionStore,
} from './m4a-executor.js';
import type { M4aNoEffectPrepare, M4aRevokeAdvance } from './m4a-decisions.js';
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
    // Driven as the boundary of the commands drives it: an authority for no command is bound to the write's own.
    return m4aCommandBound(this);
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
  // The installation as the control plane holds it: a test may change it between two reads.
  const installed = { value: installationOf() };
  const installation = {
    current: () => Promise.resolve(structuredClone(installed.value)),
  };
  // The stores hold the same installation through the commit of the evidence and of a resolution (slice 4c.2): the
  // stand's own source, which a test changes only between two transactions (the product has none yet).
  const holds = { count: 0 };
  const hold: M4aInstallationHold = {
    hold: () => {
      holds.count += 1;
      const now = installed.value;
      return Promise.resolve({
        installation: {
          targetAlias: now.targetAlias,
          targetEpoch: now.targetEpoch,
          hostPin: now.hostPin,
          helperDigest: now.helperDigest,
          accessRevision: now.accessRevision,
          destinationRevision: now.destinationRevision,
        },
        release: () => undefined,
      });
    },
  };
  const owner = m4aSessionRow(OWNER_SESSION, OWNER);
  const requester = m4aSessionRow(REQUESTER_SESSION, REQUESTER);
  let store: M4aOrchestrationStore & M4aExecutionRecords;
  let runs: RunStore;
  let close: () => Promise<void>;
  if (backend === 'memory') {
    const memory = new MemoryEngineDatabase({ clock });
    memory.sessions.set(OWNER_SESSION, owner);
    memory.sessions.set(REQUESTER_SESSION, requester);
    store = m4aCommandBound(
      new MemoryM4aOrchestrationStore(memory, planner, { hooks, installation: hold }),
    );
    runs = new MemoryRunStore(memory);
    close = () => Promise.resolve();
  } else {
    const isolated = await createApiFixture();
    const product = isolated.database;
    await putSession(product, owner);
    await putSession(product, requester);
    store = new StandOrchestration(product, planner, { hooks, clock, installation: hold });
    runs = new PrismaRunStore(product.client, { clock });
    close = () => isolated.drop();
  }
  // Every composition a test makes, closed after it: there is one live composition per process.
  const executions: M4aExecution[] = [];
  return {
    emulator,
    clock,
    store,
    runs,
    evidence,
    installation,
    installed,
    holds,
    snapshot,
    fault,
    executions,
    close,
  };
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
    getAttempt: (attemptId) => s.getAttempt(attemptId),
    recordRevocationAck: (input) => s.recordRevocationAck(input),
    readLost: (input) => s.readLost(input),
    recordNoEffectEvidence: (input) => s.recordNoEffectEvidence(input),
    getRequest: (runId) => s.getRequest(runId),
    getRevocation: (approvalId) => s.getRevocation(approvalId),
    getEvidence: (evidenceId) => s.getEvidence(evidenceId),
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
    readonly installation?: M4aExecutionDeps['installation'];
    readonly evidence?: M4aExecutionDeps['evidence'];
    readonly monotonic?: () => number;
  } = {},
) {
  const deps: M4aExecutionDeps = {
    receiver,
    store: options.store ?? t.store,
    runs: options.runs ?? t.runs,
    installation: options.installation ?? t.installation,
    evidence: options.evidence ?? t.evidence,
    ...(options.monotonic === undefined ? {} : { monotonic: options.monotonic }),
    clock: t.clock,
    renewIntervalMs: options.renewIntervalMs ?? LEASE / 3,
    heartbeat: options.heartbeat ?? false,
  };
  const execution = createM4aExecution(deps);
  if (execution !== null) {
    t.executions.push(execution);
  }
  return execution;
}

/** Waits for a barrier of a test, failing it when the barrier is never reached (instead of hanging the file). */
async function bounded(barrier: Promise<void>, label: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      barrier,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Never reached: ${label}.`));
        }, 10_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** A barrier a test opens once: `open` resolves `reached`. */
function barrier(): { readonly reached: Promise<void>; readonly open: () => void } {
  let open = (): void => undefined;
  const reached = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { reached, open };
}

/**
 * A worker's scope that can be halted as `stop` with a timeout halts it: from then on every call is refused before it
 * starts, and `after` counts the store calls that were made anyway (none may be).
 */
function haltableLife(stop = new AbortController()) {
  const state = { halted: false, refused: 0 };
  const life: WorkerExecutionScope = {
    signal: stop.signal,
    call: (work) => {
      if (state.halted) {
        state.refused += 1;
        return Promise.reject(new Error('The worker was halted: it writes nothing more.'));
      }
      return work();
    },
  };
  const halt = (): void => {
    stop.abort();
    state.halted = true;
  };
  return { life, state, halt };
}

/** The worker's scope of one call: its stop, and its calls made as they come. */
function lifeOf(controller = new AbortController()): WorkerExecutionScope {
  return { signal: controller.signal, call: (work) => work() };
}

const worker = { workerId: 'm4a-exec-a', leaseMs: LEASE } as const;

/**
 * The identities of the executor's n-th run. Its PostgreSQL suite runs at the same time as the files of the shared
 * contracts, on one database, and a claim tries the advisory lock of `hashtext(runId)`, which no schema separates: the
 * executor numbers its runs from `M4A_SHARED_RUNS` up, where no shared contract numbers one.
 */
function idsOf(n: number) {
  assert.ok(Number.isSafeInteger(n) && n >= 0 && n < M4A_SHARED_RUNS, `run ${String(n)}`);
  return { ids: m4aIds(M4A_SHARED_RUNS + n), runIds: m4aRunIdsOf(M4A_SHARED_RUNS + n) };
}

/**
 * The n-th apply (or the rollback of the attempt of the run `rollbackOf`, asked for through that run), requested and
 * approved by another owner; not claimed.
 */
async function approvedRun(
  t: Stand,
  n: number,
  rollbackOf?: { readonly run: string; readonly attempt: string },
) {
  const { ids, runIds } = idsOf(n);
  const written = await t.store.requestRun({
    request:
      rollbackOf === undefined
        ? { idempotencyKey: ids.key }
        : { idempotencyKey: ids.key, sourceAttemptId: rollbackOf.attempt },
    ...(rollbackOf === undefined ? {} : { sourceRunId: rollbackOf.run }),
    ids: runIds,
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
        for (const execution of t.executions) {
          await execution.close();
        }
        // Each test composes with receivers of its own, as a fresh process would.
        m4aResetExecutionForTests();
        await t.close();
      }
    });
  };

  describe(`the composition of the M4a executor (${backend})`, { skip }, () => {
    its('composes nothing in a disabled build: no worker of it asks for M4a work', (t) => {
      assert.equal(executionOf(t, DISABLED_M4A_RECEIVER), null);
    });

    its(
      'composes one live execution per process, whatever the second is given, until the first is closed',
      async (t) => {
        const first = counted(t).receiver;
        const live = executionOf(t, first);
        assert.ok(live !== null);
        // The same receiver, another receiver, other stores: all disabled while one is live.
        assert.equal(executionOf(t, first), null);
        assert.equal(executionOf(t, counted(t).receiver), null);
        assert.equal(executionOf(t, first, { store: storeOf(t), runs: runsOf(t) }), null);
        await live.close();
        // A closed composition claims nothing.
        const { ids } = await approvedRun(t, 30);
        assert.equal(await live.tryRunM4a(worker, lifeOf()), null);
        assert.equal(await t.store.getAttempt(ids.attempt), null);
        // The process keeps its receiver authority: another receiver is never composed, the same one again is.
        assert.equal(executionOf(t, counted(t).receiver), null);
        const again = executionOf(t, first);
        assert.ok(again !== null);
        await again.close();
        // Only a fresh process (the tests' reset) takes another receiver.
        m4aResetExecutionForTests();
        assert.ok(executionOf(t, counted(t).receiver) !== null);
      },
    );

    its(
      'keeps the one composition until none of its calls is on its way: a closing one is not replaced',
      async (t) => {
        const inside = barrier();
        const held = barrier();
        const inner = counted(t);
        const receiver: M4aReceiverPort = {
          ...inner.receiver,
          dispatchCreate: async (request) => {
            inside.open();
            await held.reached;
            return inner.receiver.dispatchCreate(request);
          },
        };
        const live = executionOf(t, receiver);
        assert.ok(live !== null);
        const { ids } = await approvedRun(t, 31);
        const call = live.tryRunM4a(worker, lifeOf());
        await bounded(inside.reached, 'the receiver');
        let closed = false;
        const closing = live.close().then(() => {
          closed = true;
        });
        // Its call is still asking the receiver: no other composition, not even of the same receiver, and the close has
        // not settled.
        assert.equal(executionOf(t, receiver), null);
        await Promise.resolve();
        assert.equal(closed, false);
        held.open();
        assert.deepEqual(await call, { kind: 'succeeded', runId: ids.run });
        await closing;
        assert.equal(closed, true);
        assert.equal(executionOf(t, counted(t).receiver), null);
        assert.ok(executionOf(t, receiver) !== null);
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
      const { ids } = await approvedRun(t, 3, apply.ids);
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
        // Renewals pass until the receiver is asked; from then on the hold is lost, and the receiver answers only once a
        // renewal was refused. No timing decides the order: a slow store renews as often as it likes before the send.
        const lose = { now: false };
        const refused = barrier();
        const runs = runsOf(t, {
          renewLease: (claim, input) => {
            if (!lose.now) {
              return t.runs.renewLease(claim, input);
            }
            refused.open();
            return Promise.reject(new FenceLostError(claim.runId, 'The hold is another worker’s.'));
          },
        });
        const inner = counted(t);
        const receiver: M4aReceiverPort = {
          ...inner.receiver,
          dispatchCreate: async (request) => {
            lose.now = true;
            const answer = await inner.receiver.dispatchCreate(request);
            await bounded(refused.reached, 'a renewal after the send');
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
        // Checkpoints that say the receiver made the marker and a look saw it, with no send result behind them.
        await t.runs.checkpointStep(claim, 0, {
          now: t.clock(),
          output: { attemptId: ids.attempt, dispatch: 'sent', senderRefusal: null, answer: null },
          undo: [],
        });
        await t.runs.beginStep(claim, 1, { now: t.clock() });
        await t.runs.checkpointStep(claim, 1, {
          now: t.clock(),
          output: { observationId: idsOf(17).ids.decisionKey },
          undo: [],
        });
        assert.deepEqual(
          (await t.runs.getSteps(ids.run)).map((step) => step.state),
          ['succeeded', 'succeeded'],
        );
        t.emulator.clock.advance(LEASE + SEC);
        const outcome = await port.tryRunM4a(worker, lifeOf());
        assert.equal(outcome?.kind, 'awaiting_input');
        const attempt = await t.store.getAttempt(ids.attempt);
        assert.equal(attempt?.outcome?.outcome, 'lost');
        assert.equal(attempt.outcome.guard, 'retained');
        assert.equal(attempt.sendResult, null);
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

  describe(`the last line before the receiver (${backend})`, { skip }, () => {
    its(
      'asks the receiver nothing on a claim whose acknowledgement came after its lease ran out, and records nothing',
      async (t) => {
        const { asked, receiver } = counted(t);
        const store = storeOf(t, {
          claimDispatch: async (request) => {
            const answer = await t.store.claimDispatch(request);
            // The claim committed; its acknowledgement comes back only after the lease of the call ran out.
            t.emulator.clock.advance(LEASE + SEC);
            return answer;
          },
        });
        const port = executionOf(t, receiver, { store });
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, 32);
        assert.deepEqual(await port.tryRunM4a(worker, lifeOf()), {
          kind: 'lost',
          runId: ids.run,
          reason: 'hold_lost',
        });
        assert.deepEqual(asked, { creates: 0, removes: 0, observes: 0 });
        const claimed = await t.store.getAttempt(ids.attempt);
        assert.equal(claimed?.dispatch?.kind, 'claimed');
        assert.equal(claimed.sendResult, null);
        // The next holder sends nothing again and settles lost, with the guard held.
        const outcome = await port.tryRunM4a({ ...worker, workerId: 'm4a-exec-b' }, lifeOf());
        assert.equal(outcome?.kind, 'awaiting_input');
        const attempt = await t.store.getAttempt(ids.attempt);
        assert.equal(attempt?.outcome?.outcome, 'lost');
        assert.equal(attempt.outcome.guard, 'retained');
        assert.equal(attempt.sendResult, null);
        assert.deepEqual(asked, { creates: 0, removes: 0, observes: 0 });
        assert.equal(t.emulator.mutations().total, 0);
      },
    );

    for (const at of ['send', 'look'] as const) {
      its(
        `records nothing once its worker is halted while the receiver answers its ${at}: no store call after the halt`,
        async (t) => {
          const { life, state, halt } = haltableLife();
          const late: string[] = [];
          const inner = counted(t);
          const receiver: M4aReceiverPort = {
            ...inner.receiver,
            dispatchCreate: async (request) => {
              const answer = await inner.receiver.dispatchCreate(request);
              if (at === 'send') {
                halt();
              }
              return answer;
            },
            observe: async (request) => {
              const answer = await inner.receiver.observe(request);
              halt();
              return answer;
            },
          };
          const port = executionOf(t, receiver, {
            store: spied(storeOf(t), state, late),
            runs: spied(runsOf(t), state, late),
          });
          assert.ok(port !== null);
          const { ids } = await approvedRun(t, at === 'send' ? 33 : 34);
          assert.deepEqual(await port.tryRunM4a(worker, life), { kind: 'stopped', runId: ids.run });
          // No call after the halt reached a store: the record of the send was refused at the worker's barrier, and the
          // look stopped before any.
          assert.deepEqual(late, []);
          assert.equal(state.refused > 0, at === 'send');
          const attempt = await t.store.getAttempt(ids.attempt);
          assert.equal(attempt?.outcome, null);
          assert.deepEqual(await t.store.listObservations(ids.run), []);
          if (at === 'send') {
            // The receiver answered, but the answer came after the halt: it is not recorded.
            assert.equal(attempt.sendResult, null);
            assert.deepEqual(inner.asked, { creates: 1, removes: 0, observes: 0 });
          } else {
            assert.notEqual(attempt.sendResult, null);
            assert.deepEqual(inner.asked, { creates: 1, removes: 0, observes: 1 });
          }
        },
      );
    }

    its(
      'asks the receiver nothing when the last proof of its hold came back after the lease it read ran out',
      async (t) => {
        const { asked, receiver } = counted(t);
        // The local monotonic clock of the call: it moves only when the test says so.
        const local = { now: 0 };
        const claimed = { yes: false };
        const store = storeOf(t, {
          claimDispatch: async (request) => {
            const answer = await t.store.claimDispatch(request);
            claimed.yes = true;
            return answer;
          },
          readExecution: async (input) => {
            const read = await t.store.readExecution(input);
            if (claimed.yes) {
              // The last read before the receiver passed under a live lease; its answer comes back a lease later.
              claimed.yes = false;
              local.now += LEASE;
              t.emulator.clock.advance(LEASE + SEC);
            }
            return read;
          },
        });
        const port = executionOf(t, receiver, { store, monotonic: () => local.now });
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, 40);
        assert.deepEqual(await port.tryRunM4a(worker, lifeOf()), {
          kind: 'lost',
          runId: ids.run,
          reason: 'hold_lost',
        });
        assert.deepEqual(asked, { creates: 0, removes: 0, observes: 0 });
        assert.equal((await t.store.getAttempt(ids.attempt))?.sendResult, null);
        // The next holder settles lost, with the guard held, and nothing was ever sent.
        const outcome = await port.tryRunM4a({ ...worker, workerId: 'm4a-exec-b' }, lifeOf());
        assert.equal(outcome?.kind, 'awaiting_input');
        const attempt = await t.store.getAttempt(ids.attempt);
        assert.equal(attempt?.outcome?.outcome, 'lost');
        assert.equal(attempt.outcome.guard, 'retained');
        assert.equal(t.emulator.mutations().total, 0);
      },
    );

    its(
      'asks the receiver nothing when the control plane’s clock reached the end of the lease its last proof read',
      async (t) => {
        const { asked, receiver } = counted(t);
        const claimed = { yes: false };
        const store = storeOf(t, {
          claimDispatch: async (request) => {
            const answer = await t.store.claimDispatch(request);
            claimed.yes = true;
            return answer;
          },
          readExecution: async (input) => {
            if (!claimed.yes) {
              return t.store.readExecution(input);
            }
            claimed.yes = false;
            const until = (await t.runs.getRun(input.claim.runId))?.leaseExpiresAt;
            assert.ok(typeof until === 'number');
            // The last proof reads its hold with 1 ms left; the clock reaches the end while its answer comes back.
            t.emulator.clock.advance(until - 1 - t.clock());
            const read = await t.store.readExecution(input);
            t.emulator.clock.advance(1);
            return read;
          },
        });
        // Hardly any local time passes: only the control plane's clock says the lease ended.
        const port = executionOf(t, receiver, { store, monotonic: () => 0 });
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, 44);
        assert.deepEqual(await port.tryRunM4a(worker, lifeOf()), {
          kind: 'lost',
          runId: ids.run,
          reason: 'hold_lost',
        });
        assert.deepEqual(asked, { creates: 0, removes: 0, observes: 0 });
        assert.equal((await t.store.getAttempt(ids.attempt))?.sendResult, null);
        assert.equal(t.emulator.mutations().total, 0);
      },
    );

    for (const at of ['send', 'look'] as const) {
      its(
        `reads no evidence and no installation once stopped while the first read of its ${at} was on its way`,
        async (t) => {
          const stop = new AbortController();
          const after = { evidence: 0, installation: 0 };
          const evidence: M4aExecutionDeps['evidence'] = {
            facts: () => {
              after.evidence += stop.signal.aborted ? 1 : 0;
              return t.evidence.facts();
            },
          };
          const installation: M4aExecutionDeps['installation'] = {
            current: () => {
              after.installation += stop.signal.aborted ? 1 : 0;
              return t.installation.current();
            },
          };
          // The step whose begin arms the trap: the next read of the store is the first read of its facts.
          const armed = { now: false };
          const index = at === 'send' ? 0 : 1;
          const runs = runsOf(t, {
            beginStep: async (claim, step, input) => {
              const begun = await t.runs.beginStep(claim, step, input);
              if (step === index) {
                armed.now = true;
              }
              return begun;
            },
          });
          const store = storeOf(t, {
            readExecution: async (input) => {
              const read = await t.store.readExecution(input);
              if (armed.now) {
                armed.now = false;
                // Held over the stop, then released.
                stop.abort();
              }
              return read;
            },
          });
          const { asked, receiver } = counted(t);
          const port = executionOf(t, receiver, { store, runs, evidence, installation });
          assert.ok(port !== null);
          const { ids } = await approvedRun(t, at === 'send' ? 41 : 42);
          assert.deepEqual(await port.tryRunM4a(worker, lifeOf(stop)), {
            kind: 'stopped',
            runId: ids.run,
          });
          assert.deepEqual(after, { evidence: 0, installation: 0 });
          assert.deepEqual(asked, {
            creates: at === 'send' ? 0 : 1,
            removes: 0,
            observes: 0,
          });
          const attempt = await t.store.getAttempt(ids.attempt);
          assert.equal(attempt?.dispatch?.kind, at === 'send' ? undefined : 'claimed');
          assert.deepEqual(await t.store.listObservations(ids.run), []);
        },
      );
    }
  });

  describe(`the verification after a terminal answer (${backend})`, { skip }, () => {
    /** A receiver whose create answers and then lets the test change the world; its looks may fail or change it too. */
    function changing(
      t: Stand,
      after: {
        readonly send?: () => void;
        readonly look?: () => void;
        readonly fail?: () => boolean;
      },
    ) {
      const inner = counted(t);
      const receiver: M4aReceiverPort = {
        ...inner.receiver,
        dispatchCreate: async (request) => {
          const answer = await inner.receiver.dispatchCreate(request);
          after.send?.();
          return answer;
        },
        observe: async (request) => {
          if (after.fail?.() === true) {
            inner.asked.observes += 1;
            throw new Error('the receiver did not answer');
          }
          const answer = await inner.receiver.observe(request);
          after.look?.();
          return answer;
        },
      };
      return { asked: inner.asked, receiver };
    }

    const otherEpoch = (t: Stand): void => {
      t.installed.value = { ...installationOf(), targetEpoch: D.targetEpoch + 1 };
    };

    async function assertLostHeld(t: Stand, runId: string, attemptId: string): Promise<void> {
      const attempt = await t.store.getAttempt(attemptId);
      assert.equal(attempt?.outcome?.outcome, 'lost');
      assert.equal(attempt.outcome.uncertainty, 'effect');
      assert.equal(attempt.outcome.guard, 'retained');
      assert.equal(await stateOf(t, runId), 'awaiting_input');
    }

    its(
      'settles lost with the guard held when the installation left the binding before the look: nothing is asked',
      async (t) => {
        const { asked, receiver } = changing(t, {
          send: () => {
            otherEpoch(t);
          },
        });
        const port = executionOf(t, receiver);
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, 35);
        assert.equal((await port.tryRunM4a(worker, lifeOf()))?.kind, 'awaiting_input');
        await assertLostHeld(t, ids.run, ids.attempt);
        assert.deepEqual(asked, { creates: 1, removes: 0, observes: 0 });
        assert.deepEqual(await t.store.listObservations(ids.run), []);
      },
    );

    its(
      'settles lost with the guard held when the installation left the binding while the receiver looked',
      async (t) => {
        const { asked, receiver } = changing(t, {
          look: () => {
            otherEpoch(t);
          },
        });
        const port = executionOf(t, receiver);
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, 36);
        assert.equal((await port.tryRunM4a(worker, lifeOf()))?.kind, 'awaiting_input');
        await assertLostHeld(t, ids.run, ids.attempt);
        assert.deepEqual(asked, { creates: 1, removes: 0, observes: 1 });
        assert.deepEqual(await t.store.listObservations(ids.run), []);
      },
    );

    its(
      'settles lost with the guard held when the installation left the binding between the recorded look and the settlement',
      async (t) => {
        const { asked, receiver } = counted(t);
        // The identity changes right after the look was recorded and checkpointed, before the settlement.
        const runs = runsOf(t, {
          checkpointStep: async (claim, step, input) => {
            const done = await t.runs.checkpointStep(claim, step, input);
            if (step === 1) {
              otherEpoch(t);
            }
            return done;
          },
        });
        const port = executionOf(t, receiver, { runs });
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, 43);
        assert.equal((await port.tryRunM4a(worker, lifeOf()))?.kind, 'awaiting_input');
        await assertLostHeld(t, ids.run, ids.attempt);
        assert.deepEqual(asked, { creates: 1, removes: 0, observes: 1 });
        assert.equal((await t.store.listObservations(ids.run)).length, 1);
      },
    );

    for (const phase of ['before', 'after'] as const) {
      its(
        `reads the installation again before a retried settlement whose first commit was lost ${phase} it`,
        async (t) => {
          const { asked, receiver } = counted(t);
          const first = { yes: true };
          const store = storeOf(t, {
            settle: async (input) => {
              if (input.outcome.outcome !== 'succeeded' || !first.yes) {
                return t.store.settle(input);
              }
              first.yes = false;
              if (phase === 'after') {
                await t.store.settle(input);
              }
              // The answer is lost, and the installation leaves the binding before the retry.
              otherEpoch(t);
              throw new Error('the answer of the store was lost');
            },
          });
          const port = executionOf(t, receiver, { store });
          assert.ok(port !== null);
          const { ids } = await approvedRun(t, phase === 'before' ? 45 : 46);
          const outcome = await port.tryRunM4a(worker, lifeOf());
          if (phase === 'before') {
            // Nothing was recorded: the retry records no success, the attempt is lost with its guard held.
            assert.equal(outcome?.kind, 'awaiting_input');
            await assertLostHeld(t, ids.run, ids.attempt);
          } else {
            // The first commit landed: read back, it stands.
            assert.deepEqual(outcome, { kind: 'succeeded', runId: ids.run });
            assert.equal((await t.store.getAttempt(ids.attempt))?.outcome?.outcome, 'succeeded');
          }
          assert.deepEqual(asked, { creates: 1, removes: 0, observes: 1 });
        },
      );
    }

    its(
      'reads a settlement whose acknowledgement was lost back first: a recorded success stands even when the installation cannot be read',
      async (t) => {
        const { asked, receiver } = counted(t);
        const broken = { now: false };
        const store = storeOf(t, {
          settle: async (input) => {
            const written = await t.store.settle(input);
            if (input.outcome.outcome === 'succeeded' && !broken.now) {
              // Committed; the answer is lost, and from now on the installation cannot be read.
              broken.now = true;
              throw new Error('the answer of the store was lost');
            }
            return written;
          },
        });
        const installation: M4aExecutionDeps['installation'] = {
          current: () =>
            broken.now
              ? Promise.reject(new Error('the configuration could not be read'))
              : t.installation.current(),
        };
        const port = executionOf(t, receiver, { store, installation });
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, 48);
        assert.deepEqual(await port.tryRunM4a(worker, lifeOf()), {
          kind: 'succeeded',
          runId: ids.run,
        });
        assert.equal((await t.store.getAttempt(ids.attempt))?.outcome?.outcome, 'succeeded');
        assert.deepEqual(asked, { creates: 1, removes: 0, observes: 1 });
      },
    );

    its(
      'takes a failed last read of the installation as no proof: left inside the window, lost with the guard held past it',
      async (t) => {
        const { asked, receiver } = counted(t);
        // The read of the installation right after a look was recorded is the one before the settlement: it fails.
        const armed = { now: false };
        const store = storeOf(t, {
          recordHeldObservation: async (input) => {
            const written = await t.store.recordHeldObservation(input);
            armed.now = true;
            return written;
          },
        });
        const installation: M4aExecutionDeps['installation'] = {
          current: () => {
            if (armed.now) {
              armed.now = false;
              return Promise.reject(new Error('the configuration could not be read'));
            }
            return t.installation.current();
          },
        };
        const port = executionOf(t, receiver, { store, installation });
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, 47);
        assert.deepEqual(await port.tryRunM4a(worker, lifeOf()), {
          kind: 'lost',
          runId: ids.run,
          reason: 'verification_unavailable',
        });
        assert.equal((await t.store.getAttempt(ids.attempt))?.outcome, null);
        t.emulator.clock.advance(LEASE + SEC);
        const outcome = await port.tryRunM4a({ ...worker, workerId: 'm4a-exec-b' }, lifeOf());
        assert.equal(outcome?.kind, 'awaiting_input');
        await assertLostHeld(t, ids.run, ids.attempt);
        assert.deepEqual(asked, { creates: 1, removes: 0, observes: 2 });
      },
    );

    its(
      'leaves the run for a new look when only a revision moved while the receiver looked, inside the window',
      async (t) => {
        const { asked, receiver } = changing(t, {
          look: () => {
            t.installed.value = { ...installationOf(), accessRevision: D.accessRevision + 1 };
          },
        });
        const port = executionOf(t, receiver);
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, 37);
        assert.deepEqual(await port.tryRunM4a(worker, lifeOf()), {
          kind: 'lost',
          runId: ids.run,
          reason: 'verification_unavailable',
        });
        assert.equal((await t.store.getAttempt(ids.attempt))?.outcome, null);
        assert.deepEqual(asked, { creates: 1, removes: 0, observes: 1 });
        assert.deepEqual(await t.store.listObservations(ids.run), []);
      },
    );

    its(
      'looks again first, and settles lost with the guard held once the send is older than the window without proof',
      async (t) => {
        const { asked, receiver } = changing(t, { fail: () => true });
        const port = executionOf(t, receiver);
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, 38);
        // Inside the window: the run is left for a new look.
        assert.deepEqual(await port.tryRunM4a(worker, lifeOf()), {
          kind: 'lost',
          runId: ids.run,
          reason: 'verification_unavailable',
        });
        assert.equal((await t.store.getAttempt(ids.attempt))?.outcome, null);
        // Past it (the lease is longer than the window): the next holder looks first, gets no proof, and settles lost.
        t.emulator.clock.advance(LEASE + SEC);
        const outcome = await port.tryRunM4a({ ...worker, workerId: 'm4a-exec-b' }, lifeOf());
        assert.equal(outcome?.kind, 'awaiting_input');
        await assertLostHeld(t, ids.run, ids.attempt);
        assert.deepEqual(asked, { creates: 1, removes: 0, observes: 2 });
      },
    );

    its(
      'takes a refused positive settlement as no proof: left inside the window, lost with the guard held past it',
      async (t) => {
        const { asked, receiver } = counted(t);
        const refusals = { positive: 0 };
        const store = storeOf(t, {
          settle: (input) => {
            if (input.outcome.outcome === 'succeeded') {
              refusals.positive += 1;
              return Promise.reject(new StateConflictError('The look is not the latest look.'));
            }
            return t.store.settle(input);
          },
        });
        const port = executionOf(t, receiver, { store });
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, 39);
        assert.deepEqual(await port.tryRunM4a(worker, lifeOf()), {
          kind: 'lost',
          runId: ids.run,
          reason: 'verification_unavailable',
        });
        assert.equal((await t.store.getAttempt(ids.attempt))?.outcome, null);
        t.emulator.clock.advance(LEASE + SEC);
        const outcome = await port.tryRunM4a({ ...worker, workerId: 'm4a-exec-b' }, lifeOf());
        assert.equal(outcome?.kind, 'awaiting_input');
        await assertLostHeld(t, ids.run, ids.attempt);
        assert.equal(refusals.positive, 2);
        assert.deepEqual(asked, { creates: 1, removes: 0, observes: 2 });
        assert.equal((await t.store.listObservations(ids.run)).length, 2);
      },
    );
  });

  describe(`lost acknowledgements (${backend})`, { skip }, () => {
    /** What a fault does to the call that meets it, and to the next holder after the lease (if the run is left). */
    interface Case {
      readonly label: string;
      /** A fault of the store's commit, or of the run store's checkpoint of one step. */
      readonly fault:
        | { readonly operation: string; readonly phase: 'before' | 'after' }
        | { readonly checkpoint: number; readonly phase: 'before' | 'after' };
      readonly first: RunOutcome['kind'] | `lost:${string}`;
      readonly second?: RunOutcome['kind'];
      readonly asked: { readonly creates: number; readonly observes: number };
      readonly outcome: string;
      readonly guard: 'released' | 'retained';
    }
    const ok = { outcome: 'succeeded', guard: 'released' } as const;
    const CASES: readonly Case[] = [
      ...(['before', 'after'] as const).flatMap((phase): Case[] => [
        {
          label: `the record of the send, ${phase} its commit`,
          fault: { operation: 'recordSendResult', phase },
          first: 'succeeded',
          asked: { creates: 1, observes: 1 },
          ...ok,
        },
        {
          label: `the record of the look, ${phase} its commit`,
          fault: { operation: 'recordHeldObservation', phase },
          first: phase === 'before' ? 'lost:verification_unavailable' : 'succeeded',
          ...(phase === 'before' ? { second: 'succeeded' as const } : {}),
          asked: { creates: 1, observes: phase === 'before' ? 2 : 1 },
          ...ok,
        },
        {
          label: `the settlement, ${phase} its commit`,
          fault: { operation: 'settle', phase },
          first: 'succeeded',
          asked: { creates: 1, observes: 1 },
          ...ok,
        },
        {
          label: `the checkpoint of the send, ${phase} its commit`,
          fault: { checkpoint: 0, phase },
          first: phase === 'before' ? 'lost:checkpoint_unknown' : 'succeeded',
          ...(phase === 'before' ? { second: 'succeeded' as const } : {}),
          asked: { creates: 1, observes: 1 },
          ...ok,
        },
        {
          label: `the checkpoint of the look, ${phase} its commit`,
          fault: { checkpoint: 1, phase },
          first: phase === 'before' ? 'lost:checkpoint_unknown' : 'succeeded',
          ...(phase === 'before' ? { second: 'succeeded' as const } : {}),
          asked: { creates: 1, observes: phase === 'before' ? 2 : 1 },
          ...ok,
        },
      ]),
      {
        label: 'the claim of the send, before its commit',
        fault: { operation: 'claimDispatch', phase: 'before' },
        first: 'lost:send_unknown',
        // Never claimed: the next holder closes the attempt unsent.
        second: 'failed',
        asked: { creates: 0, observes: 0 },
        outcome: 'failed',
        guard: 'released',
      },
      {
        label: 'the claim of the send, after its commit',
        fault: { operation: 'claimDispatch', phase: 'after' },
        first: 'lost:send_unknown',
        // Claimed, never sent and no result: the next holder settles lost, and the guard stays held.
        second: 'awaiting_input',
        asked: { creates: 0, observes: 0 },
        outcome: 'lost',
        guard: 'retained',
      },
    ];

    CASES.forEach((c, index) => {
      its(`answers a lost acknowledgement of ${c.label}`, async (t) => {
        const { asked, receiver } = counted(t);
        const armed = { checkpoint: true };
        const fault = c.fault;
        const runs =
          'checkpoint' in fault
            ? runsOf(t, {
                checkpointStep: async (claim, step, input) => {
                  if (step !== fault.checkpoint || !armed.checkpoint) {
                    return t.runs.checkpointStep(claim, step, input);
                  }
                  armed.checkpoint = false;
                  if (fault.phase === 'after') {
                    await t.runs.checkpointStep(claim, step, input);
                  }
                  throw new Error('the answer of the run store was lost');
                },
              })
            : runsOf(t);
        if ('operation' in fault) {
          t.fault.operation = fault.operation;
          t.fault.phase = fault.phase;
        }
        const port = executionOf(t, receiver, { runs });
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, 60 + index);
        const kindOf = (outcome: RunOutcome | null): string =>
          outcome?.kind === 'lost' ? `lost:${outcome.reason}` : String(outcome?.kind);
        assert.equal(kindOf(await port.tryRunM4a(worker, lifeOf())), c.first);
        if (c.second !== undefined) {
          t.emulator.clock.advance(LEASE + SEC);
          const next = await port.tryRunM4a({ ...worker, workerId: 'm4a-exec-b' }, lifeOf());
          assert.equal(next?.kind, c.second);
        }
        assert.deepEqual(asked, { ...c.asked, removes: 0 });
        assert.equal(t.emulator.mutations().creates, c.asked.creates);
        const attempt = await t.store.getAttempt(ids.attempt);
        assert.equal(attempt?.outcome?.outcome, c.outcome);
        assert.equal(attempt.outcome.guard, c.guard);
      });
    });

    for (const phase of ['before', 'after'] as const) {
      its(
        `closes an interrupted send unsent when the abandonment lost its acknowledgement ${phase} its commit`,
        async (t) => {
          const { asked, receiver } = counted(t);
          const port = executionOf(t, receiver);
          assert.ok(port !== null);
          const { ids } = await approvedRun(t, phase === 'before' ? 80 : 81);
          // An earlier holder reserved and began the send step, then was gone before its claim.
          const got = await t.store.claimNextM4a({ workerId: 'm4a-gone', leaseMs: LEASE });
          assert.equal(got?.kind, 'claimed');
          const claim = got.claimed.claim;
          assert.equal(
            (await t.runs.acquireLocks(claim, { now: t.clock(), ttlMs: LEASE })).ok,
            true,
          );
          assert.equal(
            (await t.store.reserveForExecution({ claim, actor: null })).kind,
            'reserved',
          );
          await t.runs.beginStep(claim, 0, { now: t.clock() });
          t.emulator.clock.advance(LEASE + SEC);
          t.fault.operation = 'abandonDispatch';
          t.fault.phase = phase;
          const first = await port.tryRunM4a(worker, lifeOf());
          if (phase === 'before') {
            // Not closed, and never sent: the next holder closes it.
            assert.deepEqual(first, { kind: 'lost', runId: ids.run, reason: 'send_unknown' });
            assert.equal((await t.store.getAttempt(ids.attempt))?.dispatch, null);
            t.emulator.clock.advance(LEASE + SEC);
            assert.deepEqual(
              await port.tryRunM4a({ ...worker, workerId: 'm4a-exec-b' }, lifeOf()),
              {
                kind: 'failed',
                runId: ids.run,
              },
            );
          } else {
            // Read back by its ID: closed, and settled in the same call.
            assert.deepEqual(first, { kind: 'failed', runId: ids.run });
          }
          const attempt = await t.store.getAttempt(ids.attempt);
          assert.equal(attempt?.dispatch?.kind, 'abandoned');
          assert.equal(attempt.outcome?.outcome, 'failed');
          assert.deepEqual(asked, { creates: 0, removes: 0, observes: 0 });
          assert.equal(t.emulator.mutations().total, 0);
        },
      );
    }
  });

  // Slice 4c.1: a person's revocation, carried by the composition to its own receiver. The runs are numbered from 0x100
  // up, apart from the other tests of this file.
  describe(`the revocation of an approval through the composition (${backend})`, { skip }, () => {
    its(
      'carries a pending revocation to its receiver once, and the run it revoked is failed without a send',
      async (t) => {
        const n = 0x100;
        const port = executionOf(t, t.emulator.port);
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, n);
        const pending = await revokeRequested(t, n);
        // Asking for it asked no receiver.
        assert.equal(t.emulator.revocationsAsked(), 0);
        assert.equal(t.emulator.revocation(ids.approval).state, 'pending');
        const first = effectiveOf(await port.advanceRevoke(ids.run));
        assert.equal(first.recorded, true);
        assert.equal(t.emulator.revocationsAsked(), 1);
        // The place and the time are the receiver's own; the time of the record is the store's.
        const ordered = placeOf(t.emulator.revocation(ids.approval));
        const stored = await t.store.getRevocation(ids.approval);
        assert.equal(stored?.idempotencyKey, pending.idempotencyKey);
        assert.equal(stored.effect?.receiverSeq, ordered.receiverSeq);
        assert.equal(stored.effect.effectiveAt, Date.parse(ordered.effectiveAt));
        assert.equal(stored.effect.recordedAt, t.clock());
        // Effective already: returned, and the receiver is not asked again.
        const again = await port.advanceRevoke(ids.run);
        assert.deepEqual(again, { kind: 'effective', revocation: stored, recorded: false });
        assert.equal(t.emulator.revocationsAsked(), 1);
        // The executor reserves nothing on a revoked approval: the run fails, nothing is sent, nothing changes.
        assert.deepEqual(await port.tryRunM4a(worker, lifeOf()), {
          kind: 'failed',
          runId: ids.run,
        });
        assert.equal(await t.store.getAttempt(ids.attempt), null);
        assert.equal(t.emulator.mutations().total, 0);
      },
    );

    its('asks nothing for a revocation that was never committed, or of no run', async (t) => {
      const n = 0x101;
      const port = executionOf(t, t.emulator.port);
      assert.ok(port !== null);
      const { ids } = await approvedRun(t, n);
      await assert.rejects(port.advanceRevoke(ids.run), NotFoundError);
      // The request did not commit (its answer is unknown, and it is not read back): nothing to carry.
      t.fault.operation = 'requestRevoke';
      t.fault.phase = 'before';
      await assert.rejects(revokeRequested(t, n), M4aCommitUnknownError);
      await assert.rejects(port.advanceRevoke(ids.run), NotFoundError);
      await assert.rejects(port.advanceRevoke(idsOf(n + 1).ids.run), NotFoundError);
      await assert.rejects(port.advanceRevoke('not-an-id'), InvalidDataError);
      assert.equal(t.emulator.revocationsAsked(), 0);
      assert.equal(t.emulator.revocation(ids.approval).state, 'pending');
    });

    for (const fault of ['request_lost', 'ack_lost', 'transport_error', 'down'] as const) {
      its(
        `leaves the revocation pending when ${fault === 'down' ? 'the receiver is down' : `its ${fault}`}, and the next pass carries it`,
        async (t) => {
          const n = 0x102 + ['request_lost', 'ack_lost', 'transport_error', 'down'].indexOf(fault);
          const port = executionOf(t, t.emulator.port);
          assert.ok(port !== null);
          const { ids } = await approvedRun(t, n);
          await revokeRequested(t, n);
          if (fault === 'down') {
            t.emulator.crash();
          } else {
            t.emulator.planRevocations(fault);
          }
          assert.equal(
            reasonOf(await port.advanceRevoke(ids.run)),
            fault === 'transport_error' ? 'receiver_failed' : 'receiver_pending',
          );
          // Pending, not "it did not happen": nothing was recorded, and the run, its approval and its guard are as they were.
          assert.equal((await t.store.getRevocation(ids.approval))?.effect, null);
          assert.equal(await stateOf(t, ids.run), 'queued');
          // A lost answer: the receiver ordered it all the same.
          assert.equal(
            t.emulator.revocation(ids.approval).state,
            fault === 'ack_lost' ? 'effective' : 'pending',
          );
          const placed = t.emulator.revocation(ids.approval);
          if (fault === 'down') {
            t.emulator.restart();
          }
          effectiveOf(await port.advanceRevoke(ids.run));
          const ordered = placeOf(t.emulator.revocation(ids.approval));
          if (placed.state === 'effective') {
            // The same request again is the same place in the receiver order.
            assert.equal(ordered.receiverSeq, placed.receiverSeq);
          }
          assert.equal(
            (await t.store.getRevocation(ids.approval))?.effect?.receiverSeq,
            ordered.receiverSeq,
          );
          assert.equal(t.emulator.revocationsAsked(), 2);
          assert.equal(t.emulator.mutations().total, 0);
        },
      );
    }

    its(
      'asks nothing and records nothing for an installation that is not the binding’s, before or after the answer',
      async (t) => {
        const n = 0x106;
        const reads = { count: 0, changeAt: -1, failAt: -1 };
        const installation = {
          current: () => {
            reads.count += 1;
            if (reads.count === reads.failAt) {
              return Promise.reject(new Error('the installation could not be read'));
            }
            const value = installationOf();
            return Promise.resolve(
              reads.count === reads.changeAt ? { ...value, hostPin: 'SHA256:other' } : value,
            );
          },
        };
        const port = executionOf(t, t.emulator.port, { installation });
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, n);
        await revokeRequested(t, n);
        const pass = async () => {
          const got = await port.advanceRevoke(ids.run);
          return got.kind === 'pending' ? got.reason : got.kind;
        };
        // Changed, or unreadable, before the receiver is asked: it is not asked.
        reads.changeAt = reads.count + 1;
        assert.equal(await pass(), 'installation_changed');
        reads.failAt = reads.count + 1;
        assert.equal(await pass(), 'installation_unavailable');
        assert.equal(t.emulator.revocationsAsked(), 0);
        // Changed after it answered: the receiver ordered it, and nothing is recorded.
        reads.changeAt = reads.count + 2;
        assert.equal(await pass(), 'installation_changed');
        assert.equal(t.emulator.revocationsAsked(), 1);
        assert.equal(t.emulator.revocation(ids.approval).state, 'effective');
        assert.equal((await t.store.getRevocation(ids.approval))?.effect, null);
        // The installation is the binding's again: the next pass records the same place.
        assert.equal(await pass(), 'effective');
        assert.equal(t.emulator.revocationsAsked(), 2);
      },
    );

    its('asks no receiver but the one behind the composition’s own port', async (t) => {
      const n = 0x107;
      // A port around the emulator's is not its receiver authority: it has no revoker.
      const wrapped = counted(t).receiver;
      const port = executionOf(t, wrapped);
      assert.ok(port !== null);
      const { ids } = await approvedRun(t, n);
      await revokeRequested(t, n);
      const got = await port.advanceRevoke(ids.run);
      assert.equal(got.kind === 'pending' && got.reason, 'receiver_unavailable');
      await port.close();
      // The emulator of another installation, in a fresh process, is asked for the installation of the request, and
      // refuses it: nothing in its ledger, nothing recorded.
      m4aResetExecutionForTests();
      const other = createM4aEmulator({ targetEpoch: D.targetEpoch + 1 });
      const elsewhere = executionOf(t, other.port);
      assert.ok(elsewhere !== null);
      assert.equal(reasonOf(await elsewhere.advanceRevoke(ids.run)), 'receiver_refused');
      assert.equal(other.revocationsAsked(), 1);
      assert.equal(other.revocation(ids.approval).state, 'pending');
      assert.equal(t.emulator.revocationsAsked(), 0);
      assert.equal((await t.store.getRevocation(ids.approval))?.effect, null);
    });

    its(
      'is refused by a receiver of the same epoch and another host key: nothing in its ledger, no event, pending',
      async (t) => {
        const n = 0x10e;
        const other = createM4aEmulator({
          hostPin: 'SHA256:ZYXWVUTSRQPONMLKJIHGFEDCBAzyxwvutsrqponmlkA',
        });
        assert.equal(other.epoch, t.emulator.epoch);
        const port = executionOf(t, other.port);
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, n);
        await revokeRequested(t, n);
        assert.equal(reasonOf(await port.advanceRevoke(ids.run)), 'receiver_refused');
        assert.equal(other.revocationsAsked(), 1);
        assert.equal(other.revocation(ids.approval).state, 'pending');
        assert.equal(
          other.journal().some((entry) => entry.event === 'revocation_effective'),
          false,
        );
        assert.equal((await t.store.getRevocation(ids.approval))?.effect, null);
        assert.equal(await stateOf(t, ids.run), 'queued');
      },
    );

    its(
      'records only the acknowledgement the receiver gave for this approval, never one a replaced method answers',
      async (t) => {
        const n = 0x10f;
        const port = executionOf(t, t.emulator.port);
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, n);
        await revokeRequested(t, n);
        // An acknowledgement the receiver gave for another approval, which a replaced method answers with.
        const stale = t.emulator.revoke(m4aTestId((M4A_SHARED_RUNS + n) * 0x100 + 0x33));
        const place = placeOf(stale);
        t.emulator.revoke = () => stale;
        const got = effectiveOf(await port.advanceRevoke(ids.run));
        // This approval's own place in the receiver order, after the other one; it admits nothing more.
        const ordered = placeOf(t.emulator.revocation(ids.approval));
        assert.ok(ordered.receiverSeq > place.receiverSeq);
        assert.equal(got.revocation.effect?.receiverSeq, ordered.receiverSeq);
        assert.equal(
          (await t.store.getRevocation(ids.approval))?.effect?.receiverSeq,
          ordered.receiverSeq,
        );
        assert.deepEqual(await port.tryRunM4a(worker, lifeOf()), {
          kind: 'failed',
          runId: ids.run,
        });
        assert.equal(t.emulator.mutations().total, 0);
      },
    );

    its(
      'asks nothing once the composition is closed, and never records a late answer',
      async (t) => {
        const n = 0x108;
        const gate = { reached: barrier(), held: barrier(), armed: false };
        // Closes a composition at the first read of the installation after the receiver answered.
        const late: { close: (() => Promise<void>) | null; done: Promise<void> | null } = {
          close: null,
          done: null,
        };
        const installation = {
          current: async () => {
            if (gate.armed) {
              gate.armed = false;
              gate.reached.open();
              await gate.held.reached;
            }
            if (late.close !== null && t.emulator.revocationsAsked() === 1) {
              late.done = late.close();
              late.close = null;
            }
            return installationOf();
          },
        };
        const first = executionOf(t, t.emulator.port, { installation });
        assert.ok(first !== null);
        const { ids } = await approvedRun(t, n);
        await revokeRequested(t, n);
        // Closed while the installation is read, before the receiver is asked: it is never asked.
        gate.armed = true;
        const during = first.advanceRevoke(ids.run);
        await bounded(gate.reached.reached, 'the installation');
        const closing = first.close();
        gate.held.open();
        assert.deepEqual(await during, { kind: 'stopped' });
        await closing;
        assert.equal(t.emulator.revocationsAsked(), 0);
        assert.deepEqual(await first.advanceRevoke(ids.run), { kind: 'stopped' });
        // Closed right after the receiver answered: the answer is not recorded.
        const second = executionOf(t, t.emulator.port, { installation });
        assert.ok(second !== null);
        late.close = () => second.close();
        assert.deepEqual(await second.advanceRevoke(ids.run), { kind: 'stopped' });
        assert.ok(late.done !== null);
        await late.done;
        assert.equal(t.emulator.revocationsAsked(), 1);
        assert.equal(t.emulator.revocation(ids.approval).state, 'effective');
        assert.equal((await t.store.getRevocation(ids.approval))?.effect, null);
        // The next composition of the same receiver carries the same request to the same place.
        const third = executionOf(t, t.emulator.port);
        assert.ok(third !== null);
        assert.equal((await third.advanceRevoke(ids.run)).kind, 'effective');
        assert.equal(t.emulator.revocationsAsked(), 2);
      },
    );

    for (const phase of ['before', 'after'] as const) {
      its(
        `reads the acknowledgement back when its record lost its answer ${phase} the commit`,
        async (t) => {
          const n = phase === 'before' ? 0x109 : 0x10a;
          const port = executionOf(t, t.emulator.port);
          assert.ok(port !== null);
          const { ids } = await approvedRun(t, n);
          await revokeRequested(t, n);
          t.fault.operation = 'recordRevocationAck';
          t.fault.phase = phase;
          const first = await port.advanceRevoke(ids.run);
          // Read back by the approval ID, never written again in the same pass.
          assert.equal(t.emulator.revocationsAsked(), 1);
          if (phase === 'before') {
            assert.equal(reasonOf(first), 'ack_unknown');
            assert.equal((await t.store.getRevocation(ids.approval))?.effect, null);
            effectiveOf(await port.advanceRevoke(ids.run));
            assert.equal(t.emulator.revocationsAsked(), 2);
          } else {
            // The record committed and its answer was lost: what the pass returns is the record it read back.
            const got = effectiveOf(first);
            assert.equal(got.recorded, false);
            const stored = await t.store.getRevocation(ids.approval);
            assert.notEqual(stored?.effect, null);
            assert.deepEqual(got.revocation.effect, stored?.effect);
          }
          const ordered = placeOf(t.emulator.revocation(ids.approval));
          assert.equal(
            (await t.store.getRevocation(ids.approval))?.effect?.receiverSeq,
            ordered.receiverSeq,
          );
        },
      );
    }

    its(
      'does not undo an admitted operation: a revocation that was only pending let it run, and is ordered after it',
      async (t) => {
        const n = 0x10b;
        const port = executionOf(t, t.emulator.port);
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, n);
        await revokeRequested(t, n);
        // The send takes a second of the control plane's clock, so the look after it is a new one.
        t.emulator.planDeliveries({
          pauseAfterAdmission: (emulator) => {
            emulator.clock.advance(SEC);
          },
        });
        // Pending: the approval still admits, and the run succeeds with its one create.
        assert.deepEqual(await port.tryRunM4a(worker, lifeOf()), {
          kind: 'succeeded',
          runId: ids.run,
        });
        assert.equal(t.emulator.mutations().creates, 1);
        const attempt = await t.store.getAttempt(ids.attempt);
        const admitted = attempt?.outcome?.terminal?.admission.receiverSeq ?? Infinity;
        const got = effectiveOf(await port.advanceRevoke(ids.run));
        // After the admission in the receiver order; the run, its outcome and the marker stay.
        assert.ok((got.revocation.effect?.receiverSeq ?? 0) > admitted);
        assert.equal(await stateOf(t, ids.run), 'succeeded');
        assert.equal((await t.store.getAttempt(ids.attempt))?.outcome?.outcome, 'succeeded');
        assert.equal(t.emulator.mutations().total, 1);
        assert.equal(t.emulator.revocationsAsked(), 1);
      },
    );

    its(
      'orders a revocation that came while the receiver admitted after that admission, and records it so',
      async (t) => {
        const n = 0x10c;
        const port = executionOf(t, t.emulator.port);
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, n);
        await revokeRequested(t, n);
        // The revocation reaches the receiver while it is admitting the send: it waits for it, and comes after it.
        t.emulator.planDeliveries({
          pauseAfterAdmission: (emulator) => {
            assert.equal(emulator.revoke(ids.approval).state, 'pending');
            emulator.clock.advance(SEC);
          },
        });
        assert.deepEqual(await port.tryRunM4a(worker, lifeOf()), {
          kind: 'succeeded',
          runId: ids.run,
        });
        const ordered = placeOf(t.emulator.revocation(ids.approval));
        const admitted =
          (await t.store.getAttempt(ids.attempt))?.outcome?.terminal?.admission.receiverSeq ??
          Infinity;
        assert.ok(ordered.receiverSeq > admitted);
        const got = effectiveOf(await port.advanceRevoke(ids.run));
        assert.equal(got.revocation.effect?.receiverSeq, ordered.receiverSeq);
        assert.equal(t.emulator.mutations().creates, 1);
        // The pause asked the emulator directly; the composition asked once.
        assert.equal(t.emulator.revocationsAsked(), 1);
      },
    );

    its(
      'refuses a delivery that arrives after the revocation took effect: nothing is changed',
      async (t) => {
        const n = 0x10d;
        const port = executionOf(t, t.emulator.port);
        assert.ok(port !== null);
        const { ids } = await approvedRun(t, n);
        // The send is held in the transport: the executor does not know what became of it.
        t.emulator.planDeliveries({ delivery: 'held' });
        const sent = await port.tryRunM4a(worker, lifeOf());
        assert.notEqual(sent?.kind, 'succeeded');
        const [queued] = t.emulator.pending();
        assert.ok(queued !== undefined);
        await revokeRequested(t, n);
        const got = await port.advanceRevoke(ids.run);
        assert.equal(got.kind, 'effective');
        // The held send arrives after the revocation in the receiver order: refused, and the slot is not touched.
        const answer = t.emulator.deliver(queued.id);
        assert.equal(answer?.kind, 'refused');
        assert.equal(t.emulator.mutations().total, 0);
        // Effective is not "it had no effect": the attempt is not resolved and its guard stays held (slice 4c.2).
        const attempt = await t.store.getAttempt(ids.attempt);
        assert.ok(attempt !== null);
        assert.notEqual(attempt.outcome?.outcome, 'proven_no_effect');
        assert.equal(attempt.release, null);
        assert.equal((await t.store.slotHead(attempt.targetEpoch, attempt.slot))?.released, false);
      },
    );
  });

  // Slice 4c.2: the evidence of no effect of a lost attempt, gathered by the composition from its own receiver, and the
  // owner's resolution on it. Every test counts what the receiver changed. The runs are numbered from 0x200 up.
  describe(
    `the resolution of a lost attempt through the composition (${backend})`,
    { skip },
    () => {
      its(
        'releases a lost create’s guard on the receiver’s recorded refusal of it, and the slot is used by a new run only',
        async (t) => {
          const n = 0x200;
          const port = executionOf(t, t.emulator.port);
          assert.ok(port !== null);
          const { ids, queued } = await lostHeld(t, port, n);
          // The send was never seen: a revocation that took effect proves nothing about it, the receiver is asked and the
          // guard stays held.
          await revokeRequested(t, n);
          effectiveOf(await port.advanceRevoke(ids.run));
          t.emulator.clock.advance(SEC);
          assert.deepEqual(await port.prepareNoEffect(ids.run, resolver(ids.run)), {
            kind: 'not_proven',
            reason: 'not_refused',
          });
          assert.equal(t.emulator.inspectionsAsked(), 1);
          // What the receiver found is recorded all the same, with no evidence on it.
          const [unseen, ...none] = await t.store.listObservations(ids.run);
          assert.deepEqual(none, []);
          assert.equal(unseen?.purpose, 'reconcile');
          assert.equal(unseen.slot, 'absent');
          assert.equal(unseen.noLateWriter, 'not_proven');
          // The held send arrives after the revocation: the receiver refuses it for good and records that.
          assert.equal(t.emulator.deliver(queued)?.kind, 'refused');
          assert.equal(t.emulator.mutations().total, 0);
          t.emulator.clock.advance(SEC);
          const prepared = preparedOf(await port.prepareNoEffect(ids.run, resolver(ids.run)));
          assert.equal(prepared.recorded, true);
          assert.equal(prepared.attemptId, ids.attempt);
          assert.equal(t.emulator.inspectionsAsked(), 2);
          const evidence = await t.store.getEvidence(prepared.evidenceId);
          assert.equal(evidence?.attemptId, ids.attempt);
          const looks = await t.store.listObservations(ids.run);
          assert.equal(looks.length, 2);
          const look = looks.at(-1);
          assert.equal(look?.observationId, evidence.observationId);
          assert.equal(look.purpose, 'reconcile');
          assert.equal(look.slot, 'absent');
          assert.equal(look.observedAt, t.clock());
          // The evidence released nothing.
          assert.equal((await t.store.getAttempt(ids.attempt))?.release, null);
          const resolved = await t.store.resolve(resolutionOf(n, prepared.evidenceId));
          assert.equal(resolved.record.resolution?.kind, 'proven_no_effect');
          assert.equal(resolved.record.outcome?.outcome, 'lost');
          assert.notEqual(resolved.record.release, null);
          assert.equal(await stateOf(t, ids.run), 'awaiting_input');
          // A new approved run on the slot is admitted and creates the one marker; the lost one never does.
          await appliedThrough(t, port, n + 1);
          assert.equal(t.emulator.mutations().creates, 1);
          assert.equal(t.emulator.mutations().total, 1);
        },
      );

      its(
        'releases a lost remove’s guard only on its recorded refusal, with the marker of its source in the slot',
        async (t) => {
          const n = 0x202;
          const port = executionOf(t, t.emulator.port);
          assert.ok(port !== null);
          const source = await appliedThrough(t, port, n);
          assert.equal(t.emulator.mutations().creates, 1);
          t.emulator.clock.advance(SEC);
          t.snapshot.value = {
            ...snapshotOf(),
            preimage: {
              slot: 'present_owned',
              ownerAttemptId: source.attempt,
              ledger: 'consistent',
            },
            takenAt: t.clock(),
          };
          const rollback = await approvedRun(t, n + 1, source);
          t.emulator.planDeliveries({ delivery: 'held' });
          const sent = await port.tryRunM4a(worker, lifeOf());
          assert.equal(sent?.kind, 'awaiting_input');
          const [queued] = t.emulator.pending();
          assert.ok(queued !== undefined);
          await revokeRequested(t, n + 1);
          effectiveOf(await port.advanceRevoke(rollback.ids.run));
          assert.equal(t.emulator.deliver(queued.id)?.kind, 'refused');
          t.emulator.clock.advance(SEC);
          const prepared = preparedOf(
            await port.prepareNoEffect(rollback.ids.run, resolver(rollback.ids.run)),
          );
          const [look] = await t.store.listObservations(rollback.ids.run);
          assert.equal(look?.slot, 'present_owned');
          assert.equal(look.ownerAttemptId, source.attempt);
          const resolved = await t.store.resolve(resolutionOf(n + 1, prepared.evidenceId));
          assert.equal(resolved.record.resolution?.kind, 'proven_no_effect');
          // One create, no remove: the marker of the source is where it was.
          assert.equal(t.emulator.mutations().creates, 1);
          assert.equal(t.emulator.mutations().removes, 0);
        },
      );

      its(
        'proves nothing of a lost send that the receiver admitted later: the guard stays held, the marker stays',
        async (t) => {
          const n = 0x204;
          const port = executionOf(t, t.emulator.port);
          assert.ok(port !== null);
          const { ids, queued } = await lostHeld(t, port, n);
          // Admitted after the executor gave up waiting: the receiver's record is terminal, never a refusal.
          assert.equal(t.emulator.deliver(queued)?.kind, 'terminal');
          assert.equal(t.emulator.mutations().creates, 1);
          t.emulator.clock.advance(SEC);
          assert.deepEqual(await port.prepareNoEffect(ids.run, resolver(ids.run)), {
            kind: 'not_proven',
            reason: 'not_refused',
          });
          // Whatever the slot shows, the receiver's record is its admission: no proof; its look is recorded alone.
          assert.equal(t.emulator.inspectionsAsked(), 1);
          assert.equal((await t.store.listObservations(ids.run)).length, 1);
          await assertHeld(t, ids);
          assert.equal(t.emulator.mutations().total, 1);
        },
      );

      its(
        'gathers no evidence on the authority a POST sealed for its resolution: refused before the receiver is asked',
        async (t) => {
          const n = 0x210;
          const port = executionOf(t, t.emulator.port);
          assert.ok(port !== null);
          const { ids, queued } = await lostHeld(t, port, n);
          await revokeRequested(t, n);
          effectiveOf(await port.advanceRevoke(ids.run));
          // The receiver refused the held send for good: the evidence could be gathered now.
          assert.equal(t.emulator.deliver(queued)?.kind, 'refused');
          t.emulator.clock.advance(SEC);
          const looks = (await t.store.listObservations(ids.run)).length;
          // The authority of this person's session for exactly a resolution of this run, as the boundary of the
          // commands seals it: it stands for that command alone.
          const sealedForCommand = m4aIssueAuthority({
            sessionId: OWNER_SESSION,
            userId: OWNER.id,
            sessionEpoch: '1',
            operation: 'resolve',
            subject: ids.run,
            context: null,
            command: { request: resolutionOf(n, m4aTestId(n * 0x100 + 0xe1)).request },
          });
          await assert.rejects(
            port.prepareNoEffect(ids.run, sealedForCommand),
            authorityRefused('authority_mismatch'),
          );
          assert.equal(t.emulator.inspectionsAsked(), 0);
          assert.equal((await t.store.listObservations(ids.run)).length, looks);
          await assertHeld(t, ids);
          // The same person's authority for no command is taken.
          preparedOf(await port.prepareNoEffect(ids.run, resolver(ids.run)));
          assert.equal(t.emulator.inspectionsAsked(), 1);
        },
      );

      its(
        'asks the receiver nothing for someone who may not resolve, for an attempt that is not lost, or behind a wrapper',
        async (t) => {
          const n = 0x205;
          const port = executionOf(t, t.emulator.port);
          assert.ok(port !== null);
          // Not lost: approved, never claimed. Nobody is asked.
          const { ids } = await lostHeld(t, port, n, async (approved) => {
            assert.deepEqual(await port.prepareNoEffect(approved.run, resolver(approved.run)), {
              kind: 'not_proven',
              reason: 'attempt_not_lost',
            });
          });
          // Another operation's authority, another run's, a session that is not live: refused before the receiver is asked
          // (the role of the user is checked by the same transaction, see the shared contract of the orchestration).
          await assert.rejects(
            port.prepareNoEffect(ids.run, m4aAuthorityFor('revoke', ids.run, OWNER_SESSION, OWNER)),
            authorityRefused('authority_mismatch'),
          );
          await assert.rejects(
            port.prepareNoEffect(ids.run, resolver(idsOf(n + 1).ids.run)),
            authorityRefused('authority_mismatch'),
          );
          await assert.rejects(
            port.prepareNoEffect(
              ids.run,
              m4aAuthorityFor('resolve', ids.run, '0193f5a0-7b3c-7000-8000-0000000000f9', OWNER),
            ),
            authorityRefused('session_invalid'),
          );
          await assert.rejects(
            port.prepareNoEffect('not-an-id', resolver(ids.run)),
            InvalidDataError,
          );
          assert.equal(t.emulator.inspectionsAsked(), 0);
          await port.close();
          // A port around the emulator's has no receiver authority: nobody is asked.
          m4aResetExecutionForTests();
          const wrapped = executionOf(t, counted(t).receiver);
          assert.ok(wrapped !== null);
          assert.deepEqual(await wrapped.prepareNoEffect(ids.run, resolver(ids.run)), {
            kind: 'not_proven',
            reason: 'receiver_unavailable',
          });
          assert.equal(t.emulator.inspectionsAsked(), 0);
          await assertHeld(t, ids);
          assert.equal(t.emulator.mutations().total, 0);
        },
      );

      its(
        'records nothing when the installation is not the binding’s, before the receiver is asked or after it answered',
        async (t) => {
          const n = 0x207;
          const reads = { count: 0, changeAt: -1, failAt: -1 };
          const installation = {
            current: () => {
              reads.count += 1;
              if (reads.count === reads.failAt) {
                return Promise.reject(new Error('the installation could not be read'));
              }
              const value = installationOf();
              return Promise.resolve(
                reads.count === reads.changeAt
                  ? { ...value, accessRevision: value.accessRevision + 1 }
                  : value,
              );
            },
          };
          const port = executionOf(t, t.emulator.port, { installation });
          assert.ok(port !== null);
          const { ids } = await refusedLost(t, port, n);
          const asked = t.emulator.inspectionsAsked();
          const pass = async () => {
            const got = await port.prepareNoEffect(ids.run, resolver(ids.run));
            return got.kind === 'not_proven' ? got.reason : got.kind;
          };
          reads.failAt = reads.count + 1;
          assert.equal(await pass(), 'installation_unavailable');
          assert.equal(t.emulator.inspectionsAsked(), asked);
          // Its revisions moved after the receiver answered: the answer is recorded, with no evidence on it.
          reads.changeAt = reads.count + 2;
          assert.equal(await pass(), 'installation_changed');
          assert.equal(t.emulator.inspectionsAsked(), asked + 1);
          assert.equal((await t.store.listObservations(ids.run)).length, 1);
          t.emulator.clock.advance(SEC);
          // The store's own hold of the installation is another host key: the look is recorded, its evidence withheld.
          t.installed.value = {
            ...installationOf(),
            hostPin: 'SHA256:ZYXWVUTSRQPONMLKJIHGFEDCBAzyxwvutsrqponmlkA',
          };
          assert.equal(await pass(), 'evidence_refused');
          assert.equal((await t.store.listObservations(ids.run)).length, 2);
          t.emulator.clock.advance(SEC);
          t.installed.value = installationOf();
          preparedOf(await port.prepareNoEffect(ids.run, resolver(ids.run)));
          assert.equal(t.emulator.mutations().total, 0);
        },
      );

      its(
        'records the answer of the receiver when the installation cannot be read after it, so older evidence is stale',
        async (t) => {
          const n = 0x20e;
          const reads = { count: 0, failAt: -1 };
          const installation = {
            current: () => {
              reads.count += 1;
              return reads.count === reads.failAt
                ? Promise.reject(new Error('the installation could not be read'))
                : Promise.resolve(installationOf());
            },
          };
          const port = executionOf(t, t.emulator.port, { installation });
          assert.ok(port !== null);
          const { ids } = await refusedLost(t, port, n);
          const first = preparedOf(await port.prepareNoEffect(ids.run, resolver(ids.run)));
          // A foreign file appears; the next pass reads the installation, asks, and its read after the answer fails.
          t.emulator.placeForeignEntry('file');
          t.emulator.clock.advance(SEC);
          reads.failAt = reads.count + 2;
          assert.deepEqual(await port.prepareNoEffect(ids.run, resolver(ids.run)), {
            kind: 'not_proven',
            reason: 'installation_unavailable',
          });
          assert.equal(reads.count, reads.failAt);
          const looks = await t.store.listObservations(ids.run);
          assert.equal(looks.length, 2);
          assert.equal(looks.at(-1)?.slot, 'present_foreign');
          await assert.rejects(
            t.store.resolve(resolutionOf(n, first.evidenceId)),
            resolutionRefused('evidence_stale'),
          );
          await assertHeld(t, ids);
        },
      );

      its(
        'reads the look back before its evidence after an unknown commit: a commit between the reads is no look alone',
        async (t) => {
          const n = 0x20f;
          const late: { input: Parameters<M4aExecutionStore['recordNoEffectEvidence']>[0] | null } =
            {
              input: null,
            };
          const written = { evidenceId: '' };
          // The write's answer is lost before it committed; it commits right after the first read back.
          const commitLate = async (): Promise<void> => {
            const input = late.input;
            if (input !== null) {
              late.input = null;
              await t.store.recordNoEffectEvidence(input);
            }
          };
          const store = storeOf(t, {
            recordNoEffectEvidence: (input) => {
              late.input = input;
              written.evidenceId = input.evidence.evidenceId;
              return Promise.reject(new Error('the answer of the commit was lost'));
            },
            getObservation: async (observationId) => {
              const seen = await t.store.getObservation(observationId);
              await commitLate();
              return seen;
            },
            getEvidence: async (evidenceId) => {
              const back = await t.store.getEvidence(evidenceId);
              await commitLate();
              return back;
            },
          });
          const port = executionOf(t, t.emulator.port, { store });
          assert.ok(port !== null);
          const { ids } = await refusedLost(t, port, n);
          // Both committed together; what the pass read first saw neither: unknown, never a look recorded alone.
          assert.deepEqual(await port.prepareNoEffect(ids.run, resolver(ids.run)), {
            kind: 'not_proven',
            reason: 'evidence_unknown',
          });
          assert.equal((await t.store.getEvidence(written.evidenceId))?.attemptId, ids.attempt);
          assert.equal((await t.store.listObservations(ids.run)).length, 1);
          await assertHeld(t, ids);
        },
      );

      for (const phase of ['before', 'after'] as const) {
        its(
          `reads the evidence back when its record lost its answer ${phase} the commit`,
          async (t) => {
            const n = phase === 'before' ? 0x208 : 0x209;
            const port = executionOf(t, t.emulator.port);
            assert.ok(port !== null);
            const { ids } = await refusedLost(t, port, n);
            t.fault.operation = 'recordNoEffectEvidence';
            t.fault.phase = phase;
            const first = await port.prepareNoEffect(ids.run, resolver(ids.run));
            assert.equal(t.emulator.inspectionsAsked(), 1);
            if (phase === 'before') {
              assert.deepEqual(first, { kind: 'not_proven', reason: 'evidence_unknown' });
              assert.deepEqual(await t.store.listObservations(ids.run), []);
              t.emulator.clock.advance(SEC);
              preparedOf(await port.prepareNoEffect(ids.run, resolver(ids.run)));
              assert.equal(t.emulator.inspectionsAsked(), 2);
            } else {
              const got = preparedOf(first);
              assert.equal(got.recorded, false);
              assert.equal((await t.store.getEvidence(got.evidenceId))?.attemptId, ids.attempt);
            }
            assert.equal((await t.store.listObservations(ids.run)).length, 1);
            await assertHeld(t, ids);
          },
        );
      }

      for (const phase of ['before', 'after'] as const) {
        its(
          `keeps the resolution whose answer was lost ${phase} its commit, and its repeat finds it`,
          async (t) => {
            const n = phase === 'before' ? 0x20a : 0x20b;
            const port = executionOf(t, t.emulator.port);
            assert.ok(port !== null);
            const { ids } = await refusedLost(t, port, n);
            const prepared = preparedOf(await port.prepareNoEffect(ids.run, resolver(ids.run)));
            t.fault.operation = 'resolve';
            t.fault.phase = phase;
            await assert.rejects(
              t.store.resolve(resolutionOf(n, prepared.evidenceId)),
              M4aCommitUnknownError,
            );
            const after = await t.store.getAttempt(ids.attempt);
            assert.equal(after?.release !== null, phase === 'after');
            // Read back by the same key: the same resolution, never a second one.
            const again = await t.store.resolve(resolutionOf(n, prepared.evidenceId));
            assert.equal(again.replayed, phase === 'after');
            assert.equal(again.record.resolution?.kind, 'proven_no_effect');
            assert.equal(t.emulator.mutations().total, 0);
          },
        );
      }

      its('resolves a lost guard once when two owners’ resolutions race for it', async (t) => {
        const n = 0x20c;
        const port = executionOf(t, t.emulator.port);
        assert.ok(port !== null);
        const { ids } = await refusedLost(t, port, n);
        const prepared = preparedOf(await port.prepareNoEffect(ids.run, resolver(ids.run)));
        const results = await Promise.allSettled([
          t.store.resolve(resolutionOf(n, prepared.evidenceId, 0)),
          t.store.resolve(resolutionOf(n, prepared.evidenceId, 1)),
        ]);
        const won = results.filter((result) => result.status === 'fulfilled');
        assert.equal(won.length, 1);
        const lost = results.find((result) => result.status === 'rejected');
        assert.ok(lost !== undefined);
        assert.ok(
          lost.reason instanceof M4aRefusedError && lost.reason.code === 'm4a_resolution_refused',
          String(lost.reason),
        );
        const attempt = await t.store.getAttempt(ids.attempt);
        assert.equal(attempt?.resolution?.kind, 'proven_no_effect');
        assert.equal(t.emulator.mutations().total, 0);
      });

      its(
        'asks nothing once the composition is closed, and never records a late answer',
        async (t) => {
          const n = 0x20d;
          const gate = { reached: barrier(), held: barrier(), armed: false };
          const installation = {
            current: async () => {
              if (gate.armed) {
                gate.armed = false;
                gate.reached.open();
                await gate.held.reached;
              }
              return installationOf();
            },
          };
          const first = executionOf(t, t.emulator.port, { installation });
          assert.ok(first !== null);
          const { ids } = await refusedLost(t, first, n);
          // Closed while the installation is read, before the receiver is asked: it is never asked.
          gate.armed = true;
          const during = first.prepareNoEffect(ids.run, resolver(ids.run));
          await bounded(gate.reached.reached, 'the installation');
          const closing = first.close();
          gate.held.open();
          assert.deepEqual(await during, { kind: 'stopped' });
          await closing;
          assert.equal(t.emulator.inspectionsAsked(), 0);
          assert.deepEqual(await first.prepareNoEffect(ids.run, resolver(ids.run)), {
            kind: 'stopped',
          });
          // Closed at the read of the installation after the receiver answered: the answer is not recorded.
          const late = { done: null as Promise<void> | null };
          let second: M4aExecution | null = null;
          const after = {
            current: () => {
              if (t.emulator.inspectionsAsked() === 1 && second !== null && late.done === null) {
                late.done = second.close();
              }
              return Promise.resolve(installationOf());
            },
          };
          second = executionOf(t, t.emulator.port, { installation: after });
          assert.ok(second !== null);
          assert.deepEqual(await second.prepareNoEffect(ids.run, resolver(ids.run)), {
            kind: 'stopped',
          });
          assert.ok(late.done !== null);
          await late.done;
          assert.equal(t.emulator.inspectionsAsked(), 1);
          assert.deepEqual(await t.store.listObservations(ids.run), []);
          await assertHeld(t, ids);
        },
      );
    },
  );
}

/** The owner's authority to resolve the lost attempt of a run (PR 5 binds it to the HTTP request). */
const resolver = (runId: string) => m4aAuthorityFor('resolve', runId, OWNER_SESSION, OWNER);

/** The key of the k-th resolution of the executor's n-th run: of its own, among the identities of that run. */
const resolutionKeyOf = (n: number, k = 0): string =>
  m4aTestId((M4A_SHARED_RUNS + n) * 0x100 + 0x0f + k * 0x10);

/** The owner's resolution of the executor's n-th run's lost attempt on `evidenceId`, with a fresh step-up. */
function resolutionOf(n: number, evidenceId: string, k = 0) {
  const { ids } = idsOf(n);
  return {
    runId: ids.run,
    request: {
      decision: 'resolve_no_effect' as const,
      idempotencyKey: resolutionKeyOf(n, k),
      attemptId: ids.attempt,
      evidenceId,
    },
    authority: resolver(ids.run),
  };
}

/** A pass that gathered evidence, or a failed test. */
function preparedOf(got: M4aNoEffectPrepare): Extract<M4aNoEffectPrepare, { kind: 'prepared' }> {
  assert.ok(got.kind === 'prepared', JSON.stringify(got));
  return got;
}

const authorityRefused =
  (reason: string) =>
  (error: unknown): boolean => {
    assert.ok(error instanceof M4aAuthorityError, String(error));
    assert.equal(error.reason, reason);
    return true;
  };

const resolutionRefused =
  (reason: string) =>
  (error: unknown): boolean => {
    assert.ok(error instanceof M4aRefusedError, String(error));
    assert.equal(error.code, 'm4a_resolution_refused');
    assert.equal(error.details.reason, reason);
    return true;
  };

/**
 * The executor's n-th apply, sent with its delivery held in the transport: the executor never learns what became of it,
 * settles it `lost` and the run waits for a person, its guard held. The held delivery's ID comes with it.
 */
async function lostHeld(
  t: Stand,
  port: M4aExecution,
  n: number,
  approved?: (ids: ReturnType<typeof idsOf>['ids']) => Promise<void>,
) {
  const { ids } = await approvedRun(t, n);
  await approved?.(ids);
  t.emulator.planDeliveries({ delivery: 'held' });
  assert.deepEqual(await port.tryRunM4a(worker, lifeOf()), {
    kind: 'awaiting_input',
    runId: ids.run,
    reason: 'm4a_attempt_lost',
  });
  const attempt = await t.store.getAttempt(ids.attempt);
  assert.equal(attempt?.outcome?.outcome, 'lost');
  const [queued] = t.emulator.pending();
  assert.ok(queued !== undefined);
  return { ids, queued: queued.id };
}

/**
 * The executor's n-th apply through a composition of the emulator's own port, to success: the send takes a second of the
 * control plane's clock (as `counted` does), so the look after it is a new one.
 */
async function appliedThrough(t: Stand, port: M4aExecution, n: number) {
  const { ids } = await approvedRun(t, n);
  t.emulator.planDeliveries({
    pauseAfterAdmission: (emulator) => {
      emulator.clock.advance(SEC);
    },
  });
  assert.deepEqual(await port.tryRunM4a(worker, lifeOf()), { kind: 'succeeded', runId: ids.run });
  return ids;
}

/** A lost apply whose held delivery the receiver refused for good after its approval was revoked. */
async function refusedLost(t: Stand, port: M4aExecution, n: number) {
  const lost = await lostHeld(t, port, n);
  await revokeRequested(t, n);
  effectiveOf(await port.advanceRevoke(lost.ids.run));
  assert.equal(t.emulator.deliver(lost.queued)?.kind, 'refused');
  t.emulator.clock.advance(SEC);
  return lost;
}

/** The lost attempt keeps its outcome and its guard: nothing was released. */
async function assertHeld(t: Stand, ids: { readonly attempt: string }): Promise<void> {
  const attempt = await t.store.getAttempt(ids.attempt);
  assert.equal(attempt?.outcome?.outcome, 'lost');
  assert.equal(attempt.resolution, null);
  assert.equal(attempt.release, null);
  assert.equal((await t.store.slotHead(attempt.targetEpoch, attempt.slot))?.released, false);
}

/** A pass that came to an effective revocation, or a failed test. */
function effectiveOf(got: M4aRevokeAdvance): Extract<M4aRevokeAdvance, { kind: 'effective' }> {
  assert.ok(got.kind === 'effective', JSON.stringify(got));
  return got;
}

/** Why a pass left the revocation pending, or a failed test. */
function reasonOf(got: M4aRevokeAdvance): string {
  assert.ok(got.kind === 'pending', JSON.stringify(got));
  return got.reason;
}

/** The place and time of a revocation the emulator ordered, or a failed test. */
function placeOf(ack: M4aRevocationAck): {
  readonly receiverSeq: number;
  readonly effectiveAt: string;
} {
  assert.ok(ack.state === 'effective', JSON.stringify(ack));
  return ack;
}

/** The key of the revocation of the executor's n-th run: of its own, among the identities of that run. */
const revokeKeyOf = (n: number): string => m4aTestId((M4A_SHARED_RUNS + n) * 0x100 + 0x0e);

/** The owner asks to revoke the approval of the executor's n-th run: committed `pending`, and no receiver is asked. */
async function revokeRequested(t: Stand, n: number) {
  const { ids } = idsOf(n);
  const write = await t.store.requestRevoke({
    runId: ids.run,
    request: { decision: 'revoke', idempotencyKey: revokeKeyOf(n), approvalId: ids.approval },
    authority: m4aAuthorityFor('revoke', ids.run, OWNER_SESSION, OWNER),
  });
  assert.equal(write.record.effect, null);
  return write.record;
}

/**
 * The same port with every call counted in `late` when it reaches it after the worker was halted (none may: the
 * worker's barrier refuses them before they start).
 */
function spied<T extends object>(port: T, state: { readonly halted: boolean }, late: string[]): T {
  return Object.fromEntries(
    Object.entries(port).map(([name, call]) => [
      name,
      (...args: unknown[]) => {
        if (state.halted) {
          late.push(name);
        }
        return (call as (...a: unknown[]) => unknown)(...args);
      },
    ]),
  ) as T;
}

describe('the run numbers of the executor’s tests', () => {
  it('lie apart from those of the shared contracts, whose PostgreSQL files share the database with it', () => {
    const tail = (id: string): number => Number.parseInt(id.slice(-12), 16);
    // Every identity of a shared contract's run lies below this, and every one of the executor's at or above it.
    const floor = M4A_SHARED_RUNS * 0x100;
    for (const n of [0, 1, 47, M4A_SHARED_RUNS - 1]) {
      const { ids, runIds } = idsOf(n);
      for (const id of [ids.run, ids.attempt, ids.approval, ids.key, ids.decisionKey]) {
        assert.ok(tail(id) >= floor, `${String(n)}: ${id}`);
      }
      assert.deepEqual(runIds, {
        runId: ids.run,
        attemptId: ids.attempt,
        approvalId: ids.approval,
      });
    }
    assert.ok(tail(m4aIds(M4A_SHARED_RUNS - 1).decisionKey) < floor);
    assert.throws(() => idsOf(M4A_SHARED_RUNS));
    assert.throws(() => idsOf(-1));
  });
});

suite('memory', false);
// The same scenarios over the product's stores; PostgreSQL is not reached without a test database.
suite(
  'PostgreSQL',
  databaseUrl === undefined ? 'no PostgreSQL test database is configured' : false,
);
