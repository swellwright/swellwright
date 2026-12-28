// The independent acceptance of M4a on the emulator (ADR 0057, Delivery slice 7): the same failure scenarios over the
// orchestration in memory and over PostgreSQL, each with TWO stores on one database (two connections in PostgreSQL, two
// stores over one `MemoryEngineDatabase` in memory), the product's executor composed by its one factory
// (`createM4aExecution`), the server's planner and the emulator of the receiver, whose count of the changes it made to
// the slot is the measure of every test. A "process" is one composition of the executor; a restart closes it and starts
// another, as a fresh process would (`m4aResetExecutionForTests`), on the other connection.
//
// These tests do not trust the earlier slices' tests: every obligation is checked here end to end, from the request to
// the stored outcome and the receiver's own record. Every value is synthetic and no host is contacted. The runs of this
// file are numbered from `4 * M4A_SHARED_RUNS` up, apart from every other PostgreSQL file of M4a.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';

import { M4A_SLOT } from '@swellwright/contracts';
import type { Database, Prisma } from '@swellwright/db';
import {
  M4A_AUDIT_ACTIONS,
  MemoryEngineDatabase,
  MemoryM4aOrchestrationStore,
  MemoryRunStore,
  type M4aExecutionRecords,
  type M4aInstallationHold,
  type M4aOrchestrationStore,
  type M4aRunPlanner,
  type M4aSessionRow,
  type M4aStoreHooks,
  type RunStore,
  type WorkerExecutionScope,
} from '@swellwright/engine';
import {
  M4A_SHARED_RUNS,
  m4aAuthorityFor,
  m4aCommandBound,
  m4aIds,
  m4aRunIdsOf,
  m4aSessionRow,
  m4aTestId,
} from '@swellwright/engine/testing';
import { m4aRunPlanner, type M4aPlanningFacts, type M4aReceiverPort } from '@swellwright/steps';
import { M4A_EMULATOR_DEFAULTS, createM4aEmulator } from '@swellwright/steps/emulator';

import { AuditService, type AuditInput, type AuditWriter } from '../audit/audit.service.js';
import { PrismaRunStore, RUN_LOCK_NAMESPACE } from '../engine/prisma-run-store.js';
import { createApiFixture, databaseUrl, overlapSkip } from '../test-support.js';
import type { M4aInstallation } from './m4a-execution-facts.js';
import {
  createM4aExecution,
  m4aResetExecutionForTests,
  type M4aExecution,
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

const OWNER = { id: '0193f5a0-7b3c-7000-8000-0000000007e1', name: 'acceptance-owner' } as const;
const REQUESTER = {
  id: '0193f5a0-7b3c-7000-8000-0000000007e2',
  name: 'acceptance-operator',
} as const;
const OWNER_SESSION = '0193f5a0-7b3c-7000-8000-0000000007f1';
const REQUESTER_SESSION = '0193f5a0-7b3c-7000-8000-0000000007f2';
const EVIDENCE = '0193f5a0-7b3c-7000-8000-0000000007a1';

/** The first run number of this file: past the shared contracts', the executor's, the reads' and the commands'. */
const M4A_ACCEPTANCE_RUNS = 4 * M4A_SHARED_RUNS;

/**
 * The target epoch of this file's installation, used by no other test file (`m4a-acceptance-http.test.ts` has 72): the
 * lock of a physical slot is named by its epoch and slot (`m4aSlotLockName`) and advisory locks are shared by the whole
 * database, so distinct run IDs alone would not keep this file's slot apart from another file's.
 */
const EPOCH = 71;

const labSet = (): M4aInstallation['labSet'] => ({
  revision: D.labSetRevision,
  member: {
    targetAlias: D.targetAlias,
    targetEpoch: EPOCH,
    hostPin: D.hostPin,
    identity: 'verified',
    tag: 'sw-lab',
    scope: [M4A_SLOT],
  },
});

const installationOf = (): M4aInstallation => ({
  targetAlias: D.targetAlias,
  targetEpoch: EPOCH,
  admissionGeneration: D.admissionGeneration,
  hostPin: D.hostPin,
  accessRevision: D.accessRevision,
  destinationRevision: D.destinationRevision,
  helperDigest: D.helperDigest,
  labSet: labSet(),
  // The control plane's own clock is exact in these tests: only the receiver's is skewed.
  clockUncertaintyMs: 0,
});

const snapshotOf = (evidenceExpiresAt = T0 + 45 * MIN): M4aPlanningFacts => ({
  evidenceId: EVIDENCE,
  labSet: labSet(),
  preimage: { slot: 'absent', ownerAttemptId: null, ledger: 'consistent' },
  takenAt: T0 - MIN,
  evidenceExpiresAt,
  clockUncertaintyMs: 0,
});

type Backend = 'memory' | 'PostgreSQL';

/**
 * The strict audit of one side, which a test can take down for some actions (`m4a.*` of `M4A_AUDIT_ACTIONS`): a write
 * that needs one of them then fails, as with a strict audit store that is down.
 */
type AuditDown = Set<string>;

/** The API's audit service over PostgreSQL, down for the actions of its side's set. */
class SideAudit extends AuditService {
  constructor(
    database: Database,
    private readonly down: AuditDown,
  ) {
    super(database);
  }

  override recordSequenced(input: AuditInput, within: AuditWriter): Promise<bigint> {
    return this.down.has(input.action)
      ? Promise.reject(new Error('the audit store is down'))
      : super.recordSequenced(input, within);
  }
}

/** The product's orchestration over PostgreSQL with the server's planner, driven as the boundary of the commands drives it. */
class StandOrchestration extends PrismaM4aOrchestrationStore {
  /** The transaction this store opened last (a hook that pauses it before its commit can look at its locks). */
  readonly latest: { tx: Prisma.TransactionClient | null } = { tx: null };

  constructor(
    database: Database,
    planner: M4aRunPlanner,
    options: PrismaM4aOrchestrationOptions,
    down: AuditDown,
  ) {
    super(database, new SideAudit(database, down), planner, options);
    return m4aCommandBound(this);
  }

  protected override async assertDurable(tx: Prisma.TransactionClient): Promise<void> {
    this.latest.tx = tx;
    const [setting] = await tx.$queryRaw<{ v: string }[]>`SELECT current_setting('fsync') AS v`;
    if (setting?.v === 'on') {
      await super.assertDurable(tx);
    }
  }
}

/**
 * A pause of one side's next write of `operation` before its commit, holding everything it took. `entered` resolves
 * with the transaction (PostgreSQL) or null (memory) once it waits; `release` lets it commit.
 */
interface Gate {
  operation: string | null;
  entered: (tx: Prisma.TransactionClient | null) => void;
  wait: Promise<void>;
}

/** The hooks of a side: its gate, if one is set, pauses the write it names once. */
function hooksOf(
  gates: { current: Gate | null },
  latest: () => Prisma.TransactionClient | null,
): M4aStoreHooks {
  return {
    beforeCommit: async (operation) => {
      const gate = gates.current;
      if (gate?.operation !== operation) {
        return;
      }
      gates.current = null;
      gate.entered(latest());
      await gate.wait;
    },
  };
}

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

/** One connection to the database: an orchestration store and a run store over it. */
interface Side {
  readonly store: M4aOrchestrationStore & M4aExecutionRecords;
  readonly runs: RunStore;
  /** The audit actions that are down on this side. */
  readonly auditDown: AuditDown;
  /** The pause set for this side's next write of a given operation. */
  readonly gate: { current: Gate | null };
}

/**
 * The emulator, the planner, the installation and two sides over one database. The control plane's clock is the
 * emulator's true time; the receiver reads its own (`clock.setSkew`).
 */
async function stand(backend: Backend, options: { readonly windowMs?: number } = {}) {
  const emulator = createM4aEmulator({ targetEpoch: EPOCH });
  const clock = (): number => emulator.clock.now();
  const snapshot = { value: snapshotOf() };
  const evidence = { facts: () => Promise.resolve(structuredClone(snapshot.value)) };
  const planner = m4aRunPlanner(
    {
      mode: 'emulator',
      targetAlias: D.targetAlias,
      targetEpoch: EPOCH,
      admissionGeneration: D.admissionGeneration,
      labSetRevision: D.labSetRevision,
      hostPin: D.hostPin,
      accessRevision: D.accessRevision,
      destinationRevision: D.destinationRevision,
      helperDigest: D.helperDigest,
      windowMs: options.windowMs ?? 60 * MIN,
    },
    evidence,
  );
  const installation = { current: () => Promise.resolve(installationOf()) };
  const hold: M4aInstallationHold = {
    hold: () => {
      const now = installationOf();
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
  let sides: readonly [Side, Side];
  let close: () => Promise<void>;
  if (backend === 'memory') {
    const memory = new MemoryEngineDatabase({ clock });
    memory.sessions.set(OWNER_SESSION, owner);
    memory.sessions.set(REQUESTER_SESSION, requester);
    const side = (): Side => {
      const auditDown: AuditDown = new Set();
      const gate: { current: Gate | null } = { current: null };
      return {
        store: m4aCommandBound(
          new MemoryM4aOrchestrationStore(memory, planner, {
            installation: hold,
            audit: (fact) => {
              if (auditDown.has(M4A_AUDIT_ACTIONS[fact.kind])) {
                throw new Error('the audit store is down');
              }
            },
            hooks: hooksOf(gate, () => null),
          }),
        ),
        runs: new MemoryRunStore(memory),
        auditDown,
        gate,
      };
    };
    sides = [side(), side()];
    close = () => Promise.resolve();
  } else {
    const isolated = await createApiFixture();
    const other = await isolated.openActor();
    await putSession(isolated.database, owner);
    await putSession(isolated.database, requester);
    const side = (database: Database): Side => {
      const auditDown: AuditDown = new Set();
      const gate: { current: Gate | null } = { current: null };
      const holder: { store: StandOrchestration | null } = { store: null };
      const store = new StandOrchestration(
        database,
        planner,
        { clock, installation: hold, hooks: hooksOf(gate, () => holder.store?.latest.tx ?? null) },
        auditDown,
      );
      holder.store = store;
      return {
        store,
        runs: new PrismaRunStore(database.client, { clock }),
        auditDown,
        gate,
      };
    };
    sides = [side(isolated.database), side(other)];
    close = async () => {
      try {
        await other.close();
      } finally {
        await isolated.drop();
      }
    };
  }
  return {
    emulator,
    clock,
    snapshot,
    evidence,
    installation,
    sides,
    executions: [] as M4aExecution[],
    close,
  };
}
type Stand = Awaited<ReturnType<typeof stand>>;

/** A process: the one composition of the executor over the side `side`, with the receiver `receiver`. */
function processOn(
  t: Stand,
  side: 0 | 1,
  receiver: M4aReceiverPort = t.emulator.port,
  patch: Partial<M4aExecutionStore> = {},
): M4aExecution {
  const { runs } = t.sides[side];
  const store = storeOn(t, side, patch);
  const execution = createM4aExecution({
    receiver,
    store,
    runs,
    installation: t.installation,
    evidence: t.evidence,
    clock: t.clock,
    renewIntervalMs: LEASE / 3,
    heartbeat: false,
  });
  assert.ok(execution !== null, 'one live composition per process');
  t.executions.push(execution);
  return execution;
}

/** The store of a side as an execution takes it, each entry replaceable (a write that never lands, for example). */
function storeOn(t: Stand, side: 0 | 1, patch: Partial<M4aExecutionStore>): M4aExecutionStore {
  const s = t.sides[side].store;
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

/**
 * Pauses the next write of `operation` on a side before its commit, with everything it took still held. `entered`
 * resolves once it waits, with its transaction over PostgreSQL (null in memory); `release` lets it commit, and takes
 * back a gate no write reached, so it pauses nothing later. Wait for `entered` with `reachedBefore`.
 */
function gateOn(t: Stand, side: 0 | 1, operation: string) {
  let open = (): void => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  let entered: (tx: Prisma.TransactionClient | null) => void = () => undefined;
  const reached = new Promise<Prisma.TransactionClient | null>((resolve) => {
    entered = resolve;
  });
  const slot = t.sides[side].gate;
  const gate: Gate = { operation, entered, wait };
  slot.current = gate;
  const release = (): void => {
    if (slot.current === gate) {
      slot.current = null;
    }
    open();
  };
  return { entered: reached, release };
}

/** How long a test waits for a gate, or for a write a gate holds, before it fails instead of hanging the file. */
const BARRIER_MS = 10_000;

/**
 * Waits until `work` reaches its gate (`entered`), bounded by `BARRIER_MS`. A write that ends, or fails, before it
 * reaches the gate fails the test at once, with that end as the cause: it would never reach the gate.
 */
async function reachedBefore<T>(
  entered: Promise<T>,
  work: Promise<unknown>,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      entered,
      work.then(
        (value: unknown) => {
          throw new Error(`${label}: ended before its gate`, { cause: value });
        },
        (error: unknown) => {
          throw new Error(`${label}: failed before its gate`, { cause: error });
        },
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label}: never reached its gate within ${String(BARRIER_MS)} ms`));
        }, BARRIER_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** `promise`, failing the test when it has not settled within `BARRIER_MS` (instead of hanging the file). */
async function within<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label}: not settled within ${String(BARRIER_MS)} ms`));
        }, BARRIER_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether the transaction `tx` itself holds, granted, the advisory lock of the run `runId` (the lock of every M4a write
 * of the run, `pg_advisory_xact_lock(RUN_LOCK_NAMESPACE, hashtext(runId))`; its two keys show as `classid` and `objid`,
 * an unsigned copy of the signed key, with `objsubid` 2), on this very backend.
 */
async function holdsRunLock(tx: Prisma.TransactionClient, runId: string): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n
      FROM pg_locks l
     WHERE l.locktype = 'advisory'
       AND l.granted
       AND l.pid = pg_backend_pid()
       AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
       AND l.classid::bigint = ${RUN_LOCK_NAMESPACE}::bigint
       AND l.objid::bigint = (hashtext(${runId})::bigint & 4294967295)
       AND l.objsubid = 2`;
  return (row?.n ?? 0) === 1;
}

/** Whether a promise has settled by the time every task already queued has run, and a little longer. */
async function settledSoon(promise: Promise<unknown>, ms = 200): Promise<boolean> {
  const marker = Symbol('pending');
  const raced = await Promise.race([
    promise.then(
      () => true,
      () => true,
    ),
    new Promise<typeof marker>((resolve) =>
      setTimeout(() => {
        resolve(marker);
      }, ms),
    ),
  ]);
  return raced !== marker;
}

/**
 * What was sent for an attempt (or for any, without one), counted apart from what it changed: the deliveries that
 * reached the receiver (its journal records each one as it takes it, a refused one included) and those still waiting
 * for it in the transport. A send that never left has neither.
 */
function sendsOf(t: Stand, attemptId?: string) {
  const ours = (id: string | null): boolean => attemptId === undefined || id === attemptId;
  return {
    delivered: t.emulator
      .journal()
      .filter((entry) => entry.event === 'delivered' && ours(entry.attemptId)).length,
    waiting: t.emulator.pending().filter((queued) => ours(queued.attemptId)).length,
  };
}

/** The process ends; the next one starts fresh (its receiver authority included). */
async function restartProcess(execution: M4aExecution): Promise<void> {
  await execution.close();
  m4aResetExecutionForTests();
}

/** A receiver that counts what it is asked, around the emulator's own port. */
function counted(around: M4aReceiverPort, asked = { creates: 0, removes: 0, observes: 0 }) {
  const receiver: M4aReceiverPort = {
    ...around,
    dispatchCreate: (request) => {
      asked.creates += 1;
      return around.dispatchCreate(request);
    },
    dispatchRemove: (request) => {
      asked.removes += 1;
      return around.dispatchRemove(request);
    },
    observe: (request) => {
      asked.observes += 1;
      return around.observe(request);
    },
  };
  return { asked, receiver };
}

const lifeOf = (controller = new AbortController()): WorkerExecutionScope => ({
  signal: controller.signal,
  call: (work) => work(),
});

const worker = (name: string) => ({ workerId: name, leaseMs: LEASE });

/** The identities of this file's n-th run. */
function idsOf(n: number) {
  // The upper half of the range (from 0x800) is the idempotency keys of `m4a-acceptance-http.test.ts`.
  assert.ok(Number.isSafeInteger(n) && n >= 0 && n < 0x800, `run ${String(n)}`);
  return { ids: m4aIds(M4A_ACCEPTANCE_RUNS + n), runIds: m4aRunIdsOf(M4A_ACCEPTANCE_RUNS + n) };
}

/** The key of the revocation of this file's n-th run, among the identities of that run. */
const revokeKeyOf = (n: number): string => m4aTestId((M4A_ACCEPTANCE_RUNS + n) * 0x100 + 0x0e);

/**
 * The n-th apply (or the rollback of `rollbackOf`), requested by the operator on one side and approved by the owner on
 * the other one minute later; then a minute passes. Not claimed.
 */
async function approvedRun(
  t: Stand,
  n: number,
  sides: { readonly request: 0 | 1; readonly decide: 0 | 1 },
  rollbackOf?: { readonly run: string; readonly attempt: string },
) {
  const { ids, runIds } = idsOf(n);
  const written = await t.sides[sides.request].store.requestRun({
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
  await t.sides[sides.decide].store.decide({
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

/** The next delivery takes a second of the control plane's clock after its admission, so the look after it is new. */
const sendTakesASecond = (t: Stand): void => {
  t.emulator.planDeliveries({
    pauseAfterAdmission: (emulator) => {
      emulator.clock.advance(SEC);
    },
  });
};

/** The planning snapshot after a create: the slot holds the marker of `attemptId`, looked at now. */
const markerOf = (t: Stand, attemptId: string): void => {
  t.emulator.clock.advance(SEC);
  t.snapshot.value = {
    ...snapshotOf(),
    preimage: { slot: 'present_owned', ownerAttemptId: attemptId, ledger: 'consistent' },
    takenAt: t.clock(),
  };
};

/** What the store holds of an attempt and its slot, read on the side `side`. */
async function heldBy(t: Stand, side: 0 | 1, attemptId: string) {
  const attempt = await t.sides[side].store.getAttempt(attemptId);
  assert.ok(attempt !== null, `attempt ${attemptId}`);
  const head = await t.sides[side].store.slotHead(attempt.targetEpoch, attempt.slot);
  return { attempt, head };
}

function suite(backend: Backend, skip: string | false): void {
  const its = (
    name: string,
    body: (t: Stand) => Promise<void>,
    options: { readonly windowMs?: number; readonly overlap?: boolean } = {},
  ): void => {
    // A race of two connections needs a database that runs them side by side (not the one-connection stand).
    const own = options.overlap === true && backend === 'PostgreSQL' ? overlapSkip : false;
    it(name, { skip: own }, async () => {
      const t = await stand(backend, options);
      try {
        await body(t);
      } finally {
        for (const execution of t.executions) {
          await execution.close();
        }
        m4aResetExecutionForTests();
        await t.close();
      }
    });
  };

  describe(
    `the M4a acceptance on the emulator: the whole chain (${backend}, two connections)`,
    { skip },
    () => {
      its(
        'applies and rolls back through two processes on two connections: two changes, an unchanged history, no create after the undo',
        async (t) => {
          // Process 1 on connection A; the request on A, its approval on B.
          const recorded: unknown[] = [];
          const first = counted({
            ...t.emulator.port,
            dispatchCreate: (request) => {
              recorded.push(structuredClone(request));
              return t.emulator.port.dispatchCreate(request);
            },
          });
          const one = processOn(t, 0, first.receiver);
          const apply = await approvedRun(t, 1, { request: 0, decide: 1 });
          sendTakesASecond(t);
          assert.deepEqual(await one.tryRunM4a(worker('acceptance-a'), lifeOf()), {
            kind: 'succeeded',
            runId: apply.ids.run,
          });
          assert.deepEqual(first.asked, { creates: 1, removes: 0, observes: 1 });

          // Read on the other connection: the success stands on the receiver's own record of the admission.
          const created = await heldBy(t, 1, apply.ids.attempt);
          assert.equal(created.attempt.outcome?.outcome, 'succeeded');
          assert.notEqual(created.attempt.release, null);
          assert.equal(created.head?.released, true);
          const ledger = t.emulator.ledgerRecord(apply.ids.attempt);
          assert.equal(ledger?.state, 'terminal');
          const admission = created.attempt.outcome.terminal?.admission;
          assert.ok(admission !== undefined && ledger.admission !== null);
          assert.equal(admission.receiverSeq, ledger.admission.receiverSeq);
          assert.equal(admission.admittedAt, Date.parse(ledger.admission.admittedAt));
          const sourceRun = await t.sides[1].runs.getRun(apply.ids.run);
          const sourceEvents = await t.sides[1].runs.listEvents(apply.ids.run, 0, 1000);

          // A restart: process 2 on connection B. The rollback is requested on B and approved on A.
          await restartProcess(one);
          const second = counted(t.emulator.port);
          const two = processOn(t, 1, second.receiver);
          markerOf(t, apply.ids.attempt);
          const undo = await approvedRun(t, 2, { request: 1, decide: 0 }, apply.ids);
          sendTakesASecond(t);
          assert.deepEqual(await two.tryRunM4a(worker('acceptance-b'), lifeOf()), {
            kind: 'rolled_back',
            runId: undo.ids.run,
          });
          assert.deepEqual(second.asked, { creates: 0, removes: 1, observes: 1 });
          const removed = await heldBy(t, 0, undo.ids.attempt);
          assert.equal(removed.attempt.outcome?.outcome, 'rolled_back');
          assert.equal(removed.attempt.rollbackOfAttemptId, apply.ids.attempt);
          assert.notEqual(removed.attempt.release, null);
          assert.equal(
            removed.attempt.outcome.terminal?.admission.receiverSeq,
            t.emulator.ledgerRecord(undo.ids.attempt)?.admission?.receiverSeq,
          );
          assert.deepEqual(t.emulator.slotView(), { kind: 'empty', claimsAttemptId: null });

          // The original run stays succeeded, and its history is what it was, read on either connection.
          for (const side of [0, 1] as const) {
            assert.deepEqual(
              await t.sides[side].store.getAttempt(apply.ids.attempt),
              created.attempt,
            );
            assert.deepEqual(await t.sides[side].runs.getRun(apply.ids.run), sourceRun);
            assert.deepEqual(
              await t.sides[side].runs.listEvents(apply.ids.run, 0, 1000),
              sourceEvents,
            );
          }

          // The old create, delivered again after the undo (a copy the transport kept): it is answered from the ledger,
          // and the marker never comes back.
          const [old] = recorded;
          assert.ok(old !== undefined);
          const late = await t.emulator.port.dispatchCreate(old as never);
          assert.ok(late.kind === 'terminal' && late.replayed, JSON.stringify(late));
          assert.deepEqual(t.emulator.slotView(), { kind: 'empty', claimsAttemptId: null });

          // Exactly two changes to the slot, in this order, by these attempts.
          assert.deepEqual(
            t.emulator.mutations().log.map((change) => [change.kind, change.attemptId]),
            [
              ['create', apply.ids.attempt],
              ['remove', undo.ids.attempt],
            ],
          );
        },
      );

      its(
        'ends a rollback whose check after the remove fails as rollback_partial, never rolled_back, and nothing is removed again',
        async (t) => {
          // The apply, on connection A.
          const one = processOn(t, 0);
          const apply = await approvedRun(t, 7, { request: 0, decide: 1 });
          sendTakesASecond(t);
          assert.deepEqual(await one.tryRunM4a(worker('acceptance-a'), lifeOf()), {
            kind: 'succeeded',
            runId: apply.ids.run,
          });

          // The rollback, on connection B: the remove is done, and then an entry beside the slot changes (not the
          // receiver's work), so the fresh look after the remove cannot confirm that nothing else changed.
          await restartProcess(one);
          const asked = { creates: 0, removes: 0, observes: 0 };
          const inner = counted(t.emulator.port, asked);
          const two = processOn(t, 1, {
            ...inner.receiver,
            dispatchRemove: async (request) => {
              const answer = await inner.receiver.dispatchRemove(request);
              t.emulator.touchUnrelatedEntry('notes');
              return answer;
            },
          });
          markerOf(t, apply.ids.attempt);
          const undo = await approvedRun(t, 8, { request: 1, decide: 0 }, apply.ids);
          sendTakesASecond(t);
          assert.deepEqual(await two.tryRunM4a(worker('acceptance-b'), lifeOf()), {
            kind: 'rollback_partial',
            runId: undo.ids.run,
          });
          assert.deepEqual(asked, { creates: 0, removes: 1, observes: 1 });

          // Read on the other connection: a partial end on the receiver's terminal answer, never rolled_back. Exactly
          // what the look leaves open is named (`m4aPartialUnverified`): the slot was shown empty, so its guard is not
          // among them and is released; that unrelated entries are unchanged is open.
          const partial = await heldBy(t, 0, undo.ids.attempt);
          assert.equal(partial.attempt.outcome?.outcome, 'rollback_partial');
          assert.deepEqual(partial.attempt.outcome.unverified, ['unrelated_entries_unchanged']);
          assert.equal(partial.attempt.outcome.verifiedByObservationId, null);
          assert.notEqual(partial.attempt.release, null);
          assert.equal(partial.head?.released, true);
          assert.equal(
            partial.attempt.outcome.terminal?.admission.receiverSeq,
            t.emulator.ledgerRecord(undo.ids.attempt)?.admission?.receiverSeq,
          );
          assert.deepEqual(t.emulator.slotView(), { kind: 'empty', claimsAttemptId: null });

          // No worker on either connection has anything more to do, before or after a restart: the remove is never sent
          // again.
          assert.equal(await two.tryRunM4a(worker('acceptance-b'), lifeOf()), null);
          await restartProcess(two);
          assert.equal(await processOn(t, 0).tryRunM4a(worker('acceptance-a'), lifeOf()), null);
          assert.deepEqual(asked, { creates: 0, removes: 1, observes: 1 });
          assert.deepEqual(
            t.emulator.mutations().log.map((change) => [change.kind, change.attemptId]),
            [
              ['create', apply.ids.attempt],
              ['remove', undo.ids.attempt],
            ],
          );
        },
      );

      its(
        'hands one approved run to one of two workers on two connections: the other, asking while the first holds the run before its commit, gets nothing, and the receiver is asked once',
        async (t) => {
          const { ids } = await approvedRun(t, 3, { request: 0, decide: 1 });
          // Worker A's claim on connection A stops just before its commit, with everything it took still held.
          const gate = gateOn(t, 0, 'claimNextM4a');
          const first = t.sides[0].store.claimNextM4a({
            workerId: 'acceptance-race-0',
            leaseMs: LEASE,
          });
          const claimsOfB: ReturnType<M4aOrchestrationStore['claimNextM4a']>[] = [];
          try {
            // Bounded, and a claim that fails before its commit (a transaction timeout) fails the test here.
            const tx = await reachedBefore(gate.entered, first, "worker A's claim");
            if (backend === 'PostgreSQL') {
              // A's own backend holds the lock of this very run, granted, and has not committed.
              assert.ok(tx !== null);
              assert.equal(await holdsRunLock(tx, ids.run), true);
            }
            // Worker B asks on connection B while A holds the run.
            const asking = t.sides[1].store.claimNextM4a({
              workerId: 'acceptance-race-1',
              leaseMs: LEASE,
            });
            claimsOfB.push(asking);
            if (backend === 'PostgreSQL') {
              // B does not wait for A: a run it cannot lock is not its work. It answers nothing while A still holds the
              // lock (read again after B's answer, on A's backend).
              assert.equal(await within(asking, "worker B's claim"), null);
              assert.ok(tx !== null);
              assert.equal(await holdsRunLock(tx, ids.run), true);
            } else {
              // In memory every write waits its turn: B has no answer while A holds.
              assert.equal(await settledSoon(asking), false);
            }
          } finally {
            gate.release();
          }
          const won = await within(first, "worker A's claim");
          assert.equal(won?.kind, 'claimed');
          // B asked during A's write; once A committed the run is A's, under a live lease: nothing for B.
          const [claimOfB] = claimsOfB;
          assert.ok(claimOfB !== undefined);
          assert.equal(await within(claimOfB, "worker B's claim"), null);
          assert.equal((await t.sides[1].runs.getRun(ids.run))?.fence, 1);
          // The winner is gone before it reserved anything: nothing was sent, and nothing releases its lease early.
          assert.equal(await t.sides[0].store.getAttempt(ids.attempt), null);
          const { asked, receiver } = counted(t.emulator.port);
          const loser = 1;
          const process = processOn(t, loser, receiver);
          assert.equal(await process.tryRunM4a(worker('acceptance-loser'), lifeOf()), null);
          assert.equal(asked.creates, 0);
          // Once its lease has run out the other worker takes the run over and sends it once.
          t.emulator.clock.advance(LEASE + SEC);
          sendTakesASecond(t);
          assert.deepEqual(await process.tryRunM4a(worker('acceptance-loser'), lifeOf()), {
            kind: 'succeeded',
            runId: ids.run,
          });
          assert.deepEqual(asked, { creates: 1, removes: 0, observes: 1 });
          assert.equal(t.emulator.mutations().total, 1);
        },
        { overlap: true },
      );
    },
  );

  describe(
    `the M4a acceptance on the emulator: restart and recovery (${backend}, two connections)`,
    { skip },
    () => {
      its(
        'settles after a restart on the other connection from the result the first process stored, sending once',
        async (t) => {
          // Process 1 stops (its worker is stopped) the moment the receiver has answered: it records the answer and goes.
          const stop = new AbortController();
          const asked = { creates: 0, removes: 0, observes: 0 };
          const inner = counted(t.emulator.port, asked);
          const one = processOn(t, 0, {
            ...inner.receiver,
            dispatchCreate: async (request) => {
              const answer = await inner.receiver.dispatchCreate(request);
              stop.abort();
              return answer;
            },
          });
          const { ids } = await approvedRun(t, 4, { request: 0, decide: 0 });
          sendTakesASecond(t);
          assert.deepEqual(await one.tryRunM4a(worker('acceptance-a'), lifeOf(stop)), {
            kind: 'stopped',
            runId: ids.run,
          });
          const stopped = await heldBy(t, 1, ids.attempt);
          assert.equal(stopped.attempt.outcome, null);
          assert.notEqual(stopped.attempt.sendResult, null);
          assert.equal(stopped.head?.released, false);
          assert.equal(t.emulator.mutations().creates, 1);

          // Process 2 on connection B, after the lease ran out: it reads what process 1 stored and looks anew.
          await restartProcess(one);
          const two = processOn(t, 1, counted(t.emulator.port, asked).receiver);
          t.emulator.clock.advance(LEASE + SEC);
          assert.deepEqual(await two.tryRunM4a(worker('acceptance-b'), lifeOf()), {
            kind: 'succeeded',
            runId: ids.run,
          });
          // One send over both processes, one look (the second process's), one change.
          assert.deepEqual(asked, { creates: 1, removes: 0, observes: 1 });
          assert.equal(t.emulator.mutations().total, 1);
          const settled = await heldBy(t, 0, ids.attempt);
          assert.equal(settled.attempt.outcome?.outcome, 'succeeded');
          assert.deepEqual(settled.attempt.sendResult, stopped.attempt.sendResult);
        },
      );

      its(
        'keeps a lost answer lost across a restart: the next process sends nothing, the guard stays held',
        async (t) => {
          const asked = { creates: 0, removes: 0, observes: 0 };
          const one = processOn(t, 0, counted(t.emulator.port, asked).receiver);
          const { ids } = await approvedRun(t, 5, { request: 0, decide: 1 });
          // The receiver admits and creates; its answer never reaches the sender.
          t.emulator.planDeliveries({ reply: 'lost' });
          const outcome = await one.tryRunM4a(worker('acceptance-a'), lifeOf());
          assert.deepEqual(outcome, {
            kind: 'awaiting_input',
            runId: ids.run,
            reason: 'm4a_attempt_lost',
          });
          assert.equal(t.emulator.mutations().creates, 1);
          const lost = await heldBy(t, 1, ids.attempt);
          assert.equal(lost.attempt.outcome?.outcome, 'lost');
          assert.equal(lost.attempt.release, null);
          assert.equal(lost.head?.released, false);

          await restartProcess(one);
          const two = processOn(t, 1, counted(t.emulator.port, asked).receiver);
          t.emulator.clock.advance(LEASE + SEC);
          // Nothing to take: a lost attempt is not work for a worker, and nothing resends it.
          assert.equal(await two.tryRunM4a(worker('acceptance-b'), lifeOf()), null);
          assert.equal(asked.creates, 1);
          assert.equal(t.emulator.mutations().total, 1);
          assert.deepEqual(await heldBy(t, 0, ids.attempt), lost);
        },
      );
    },
  );

  describe(
    `the M4a acceptance on the emulator: faults around the effect (${backend}, two connections)`,
    { skip },
    () => {
      /** The n-th apply requested on connection A, its approval asked for on connection B (not decided here). */
      async function requestedOn(t: Stand, n: number) {
        const { ids, runIds } = idsOf(n);
        const written = await t.sides[0].store.requestRun({
          request: { idempotencyKey: ids.key },
          ids: runIds,
          authority: m4aAuthorityFor('request', ids.key, REQUESTER_SESSION, REQUESTER),
        });
        const plan = written.request.plan;
        t.emulator.clock.advance(MIN);
        const decide = () =>
          t.sides[1].store.decide({
            runId: ids.run,
            request: {
              decision: 'approve',
              idempotencyKey: ids.decisionKey,
              planHash: plan.planHash,
              envelopeHash: plan.binding.envelopeHash,
            },
            authority: m4aAuthorityFor('approve', ids.run, OWNER_SESSION, OWNER),
          });
        return { ids, decide };
      }

      its(
        'writes nothing when the strict audit of an approval is down on the other connection, and sends once it is back',
        async (t) => {
          const { ids, decide } = await requestedOn(t, 9);
          t.sides[1].auditDown.add(M4A_AUDIT_ACTIONS.approve);
          // Refused: the audit's own failure, or (memory) a write whose end the store cannot vouch for, caused by it.
          await assert.rejects(decide(), (error: unknown) => {
            const failed = (e: unknown): boolean =>
              e instanceof Error &&
              (e.message === 'the audit store is down' || failed((e as { cause?: unknown }).cause));
            return failed(error);
          });
          // Neither connection sees an approval, a queued run or anything a worker could take.
          for (const side of [0, 1] as const) {
            assert.equal((await t.sides[side].runs.getRun(ids.run))?.state, 'awaiting_approval');
            assert.equal(await t.sides[side].store.getAttempt(ids.attempt), null);
          }
          const asked = { creates: 0, removes: 0, observes: 0 };
          const one = processOn(t, 0, counted(t.emulator.port, asked).receiver);
          assert.equal(await one.tryRunM4a(worker('acceptance-a'), lifeOf()), null);
          assert.deepEqual(asked, { creates: 0, removes: 0, observes: 0 });

          // The audit is back: the same approval goes through, and the run is sent once.
          t.sides[1].auditDown.clear();
          await decide();
          assert.equal((await t.sides[0].runs.getRun(ids.run))?.state, 'queued');
          t.emulator.clock.advance(MIN);
          sendTakesASecond(t);
          assert.deepEqual(await one.tryRunM4a(worker('acceptance-a'), lifeOf()), {
            kind: 'succeeded',
            runId: ids.run,
          });
          assert.deepEqual(asked, { creates: 1, removes: 0, observes: 1 });
          assert.equal(t.emulator.mutations().total, 1);
        },
      );

      its(
        'keeps the stored result when the strict audit of the settlement is down after the slot changed: the next owner settles it without sending again',
        async (t) => {
          const asked = { creates: 0, removes: 0, observes: 0 };
          const one = processOn(t, 0, counted(t.emulator.port, asked).receiver);
          const { ids } = await approvedRun(t, 10, { request: 0, decide: 1 });
          t.sides[0].auditDown.add(M4A_AUDIT_ACTIONS.outcome);
          sendTakesASecond(t);
          const first = await one.tryRunM4a(worker('acceptance-a'), lifeOf());
          // It lets the run go: the settlement failed (memory reports a write whose end it cannot vouch for, which is
          // retried and then given up; a refused write is given up at once).
          assert.ok(
            first?.kind === 'lost' &&
              ['settlement_unknown', 'settlement_refused'].includes(first.reason),
            JSON.stringify(first),
          );
          // The slot did change: the receiver created the marker of this attempt, once.
          assert.equal(asked.creates, 1);
          assert.deepEqual(t.emulator.slotView(), { kind: 'marker', claimsAttemptId: ids.attempt });
          assert.equal(t.emulator.mutations().total, 1);
          // Read on connection B: the answer is stored, no outcome was written, the guard is held.
          const stored = await heldBy(t, 1, ids.attempt);
          assert.notEqual(stored.attempt.sendResult, null);
          assert.equal(stored.attempt.outcome, null);
          assert.equal(stored.head?.released, false);

          // The first process is gone; the second, on connection B with its audit up, takes over after the lease.
          await restartProcess(one);
          const two = processOn(t, 1, counted(t.emulator.port, asked).receiver);
          t.emulator.clock.advance(LEASE + SEC);
          assert.deepEqual(await two.tryRunM4a(worker('acceptance-b'), lifeOf()), {
            kind: 'succeeded',
            runId: ids.run,
          });
          assert.equal(asked.creates, 1);
          assert.equal(asked.removes, 0);
          assert.equal(t.emulator.mutations().total, 1);
          const settled = await heldBy(t, 0, ids.attempt);
          assert.equal(settled.attempt.outcome?.outcome, 'succeeded');
          assert.deepEqual(settled.attempt.sendResult, stored.attempt.sendResult);
        },
      );

      its(
        'keeps lost with the guard held when the receiver died between the change of the slot and its terminal record, its owner died before recording, and a cancel came: never sent again, never cancelled',
        async (t) => {
          const asked = { creates: 0, removes: 0, observes: 0 };
          // Process 1: the receiver admits the create and changes the slot, then dies before its terminal record
          // (`after_effect`); the sender hears nothing, and its record of that never lands (the database went away).
          const one = processOn(t, 0, counted(t.emulator.port, asked).receiver, {
            recordSendResult: () =>
              Promise.reject(new Error('the connection to the database was lost')),
          });
          const { ids } = await approvedRun(t, 11, { request: 0, decide: 1 });
          t.emulator.planDeliveries({ receiverCrash: 'after_effect' });
          assert.deepEqual(await one.tryRunM4a(worker('acceptance-a'), lifeOf()), {
            kind: 'lost',
            runId: ids.run,
            reason: 'send_result_unknown',
          });
          assert.equal(asked.creates, 1);
          // The receiver's own state: admitted, the effect made, no terminal record and no reply; then it died.
          assert.deepEqual(
            t.emulator
              .journal()
              .filter((entry) => entry.attemptId === ids.attempt || entry.event === 'crashed')
              .map((entry) => entry.event),
            ['delivered', 'admission_recorded', 'effect_applied', 'crashed'],
          );
          assert.equal(t.emulator.ledgerRecord(ids.attempt)?.state, 'admitted');
          assert.deepEqual(t.emulator.slotView(), { kind: 'marker', claimsAttemptId: ids.attempt });
          assert.equal(t.emulator.mutations().total, 1);
          const unrecorded = await heldBy(t, 1, ids.attempt);
          assert.equal(unrecorded.attempt.sendResult, null);
          assert.equal(unrecorded.attempt.outcome, null);
          assert.equal(unrecorded.head?.released, false);
          // Process 1 dies.
          await restartProcess(one);

          // The owner asks for a cancel on connection B while the send was possible: it is only a request.
          const cancelled = await t.sides[1].store.cancel({
            runId: ids.run,
            authority: m4aAuthorityFor('cancel', ids.run, OWNER_SESSION, OWNER),
          });
          assert.equal(cancelled.kind, 'requested');

          // Process 2 on connection B takes over after the lease, the receiver still dead.
          const two = processOn(t, 1, counted(t.emulator.port, asked).receiver);
          t.emulator.clock.advance(LEASE + SEC);
          assert.deepEqual(await two.tryRunM4a(worker('acceptance-b'), lifeOf()), {
            kind: 'awaiting_input',
            runId: ids.run,
            reason: 'm4a_attempt_lost',
          });
          // Lost, never cancelled; the guard stays held, read on either connection; the cancel stays visible.
          const settled = async () => {
            for (const side of [0, 1] as const) {
              const kept = await heldBy(t, side, ids.attempt);
              assert.equal(kept.attempt.outcome?.outcome, 'lost');
              assert.notEqual(kept.attempt.outcome.uncertainty, null);
              assert.equal(kept.attempt.release, null);
              assert.equal(kept.head?.released, false);
              const run = await t.sides[side].runs.getRun(ids.run);
              assert.equal(run?.state, 'awaiting_input');
              assert.notEqual(run.cancelRequestedAt, null);
            }
          };
          await settled();

          // The receiver starts again: it quarantines the unfinished admission and resumes nothing. No turn sends again.
          t.emulator.restart();
          assert.equal(t.emulator.ledgerRecord(ids.attempt)?.state, 'quarantined');
          assert.equal(await two.tryRunM4a(worker('acceptance-b'), lifeOf()), null);
          await settled();
          assert.equal(asked.creates, 1);
          assert.equal(asked.removes, 0);
          assert.deepEqual(sendsOf(t, ids.attempt), { delivered: 1, waiting: 0 });
          assert.equal(t.emulator.mutations().total, 1);
          assert.deepEqual(t.emulator.slotView(), { kind: 'marker', claimsAttemptId: ids.attempt });
        },
      );

      its(
        'asks the receiver nothing for a run whose revocation took effect before the send',
        async (t) => {
          const n = 12;
          // The emulator's own port: a wrapped copy is no trusted revoker (the revocation would stay pending as
          // `receiver_unavailable`), so the sends are counted at the receiver (`sendsOf`).
          const process = processOn(t, 0);
          const { ids } = await approvedRun(t, n, { request: 0, decide: 1 });
          await t.sides[1].store.requestRevoke({
            runId: ids.run,
            request: {
              decision: 'revoke',
              idempotencyKey: revokeKeyOf(n),
              approvalId: ids.approval,
            },
            authority: m4aAuthorityFor('revoke', ids.run, OWNER_SESSION, OWNER),
          });
          const advanced = await process.advanceRevoke(ids.run);
          assert.equal(advanced.kind, 'effective', JSON.stringify(advanced));
          assert.deepEqual(await process.tryRunM4a(worker('acceptance-a'), lifeOf()), {
            kind: 'failed',
            runId: ids.run,
          });
          // Not sent: no delivery reached the receiver and none waits (a refused one would be counted), so nothing
          // changed; and no attempt.
          assert.deepEqual(sendsOf(t, ids.attempt), { delivered: 0, waiting: 0 });
          assert.deepEqual(sendsOf(t), { delivered: 0, waiting: 0 });
          assert.equal(t.emulator.mutations().total, 0);
          assert.equal(await t.sides[1].store.getAttempt(ids.attempt), null);
        },
      );
    },
  );

  describe(
    `the M4a acceptance on the emulator: a revocation the store has not seen (${backend}, two connections)`,
    { skip },
    () => {
      its(
        'is decided by the receiver order: the send is refused for good, nothing changes, and the acknowledgement comes first',
        async (t) => {
          const n = 6;
          const process = processOn(t, 0);
          const { ids } = await approvedRun(t, n, { request: 0, decide: 1 });
          // The owner asks on connection B; the receiver orders it and its answer is lost, so the store holds it pending.
          const pending = await t.sides[1].store.requestRevoke({
            runId: ids.run,
            request: {
              decision: 'revoke',
              idempotencyKey: revokeKeyOf(n),
              approvalId: ids.approval,
            },
            authority: m4aAuthorityFor('revoke', ids.run, OWNER_SESSION, OWNER),
          });
          assert.equal(pending.record.effect, null);
          t.emulator.planRevocations('ack_lost');
          const advanced = await process.advanceRevoke(ids.run);
          assert.equal(advanced.kind, 'pending', JSON.stringify(advanced));
          const ordered = t.emulator.revocation(ids.approval);
          assert.ok(ordered.state === 'effective');
          assert.equal((await t.sides[0].store.getRevocation(ids.approval))?.effect, null);

          // The store's check before the send passes (a pending revocation leaves the approval granted); the receiver,
          // which ordered the revocation first, refuses and records it.
          const outcome = await process.tryRunM4a(worker('acceptance-a'), lifeOf());
          assert.deepEqual(outcome, { kind: 'failed', runId: ids.run });
          assert.equal(t.emulator.mutations().total, 0);
          // Here the send did leave and reach the receiver, which refused it: sent once, changed nothing.
          assert.deepEqual(sendsOf(t, ids.attempt), { delivered: 1, waiting: 0 });
          const refused = await heldBy(t, 1, ids.attempt);
          assert.equal(refused.attempt.outcome?.outcome, 'failed');
          assert.equal(refused.attempt.outcome.failure, 'definite_rejection');
          assert.equal(refused.attempt.outcome.terminal, null);
          assert.notEqual(refused.attempt.dispatch, null);
          const confirmation = refused.attempt.outcome.confirmation;
          assert.ok(confirmation !== null);
          assert.deepEqual(confirmation.refusal.checks, ['approval_revoked']);
          assert.ok(confirmation.receiverSeq > ordered.receiverSeq);
          // A definite refusal releases the guard.
          assert.equal(refused.head?.released, true);

          // The next pass carries the acknowledgement: in effect, at the receiver's place, before the refusal.
          const effective = await process.advanceRevoke(ids.run);
          assert.ok(effective.kind === 'effective', JSON.stringify(effective));
          assert.equal(effective.revocation.effect?.receiverSeq, ordered.receiverSeq);
          assert.equal(t.emulator.mutations().total, 0);
        },
      );
    },
  );

  // The receiver's own clock, through the whole path. The control plane's clock is exact and in time at the send (its own
  // checks pass); the receiver's is skewed within the bound it declares, and it alone refuses. Every case is chosen so that
  // a receiver that decided on true time, or on its clock without its bound, would admit it (see the mutations recorded in
  // the report of slice 7). The run is requested at T0 (its window opens then), approved at T0 + 1 min, so its approval
  // ends at T0 + 16 min; a short window or an early expiry of the evidence makes that boundary the first.
  interface PathCase {
    readonly name: string;
    readonly checks: readonly string[];
    readonly windowMs?: number;
    readonly evidenceExpiresAt?: number;
    /** True time of the send, after T0. */
    readonly sendAt: number;
    readonly skewMs: number;
    readonly uncertaintyMs: number;
    /** How far true time moves while the receiver stalls between its first check and its record. */
    readonly stallMs: number;
  }
  const PATH_CASES: readonly PathCase[] = [
    {
      name: 'before the start of the window, its clock behind',
      // Its window opened when it was requested, a minute before its approval: on this clock it may precede both.
      checks: ['window_not_open', 'approval_not_yet_decided'],
      sendAt: 4 * MIN,
      skewMs: -2.5 * MIN,
      uncertaintyMs: 2.5 * MIN,
      stallMs: 0,
    },
    {
      name: 'before the start of the window, its clock ahead with a wider bound',
      // Its window opened when it was requested, a minute before its approval: on this clock it may precede both.
      checks: ['window_not_open', 'approval_not_yet_decided'],
      sendAt: 2 * MIN,
      skewMs: MIN,
      uncertaintyMs: 4 * MIN,
      stallMs: 0,
    },
    {
      name: 'after the end of the window, its clock ahead',
      checks: ['window_closed'],
      windowMs: 8 * MIN,
      sendAt: 3 * MIN,
      skewMs: 3 * MIN,
      uncertaintyMs: 3 * MIN,
      stallMs: 0,
    },
    {
      name: 'after the end of the window, its clock behind, the end passing while it stalls',
      checks: ['window_closed'],
      windowMs: 8 * MIN,
      sendAt: 8 * MIN - 500,
      skewMs: -2 * MIN,
      uncertaintyMs: 2 * MIN,
      stallMs: SEC,
    },
    {
      name: 'after the end of the approval, its clock ahead',
      checks: ['approval_too_old'],
      sendAt: 11 * MIN,
      skewMs: 3 * MIN,
      uncertaintyMs: 3 * MIN,
      stallMs: 0,
    },
    {
      name: 'after the end of the approval, its clock behind, the end passing while it stalls',
      checks: ['approval_too_old'],
      sendAt: 16 * MIN - 500,
      skewMs: -2 * MIN,
      uncertaintyMs: 2 * MIN,
      stallMs: SEC,
    },
    {
      name: 'after the expiry of the evidence, its clock ahead',
      checks: ['evidence_expired'],
      evidenceExpiresAt: T0 + 10 * MIN,
      sendAt: 5 * MIN,
      skewMs: 3 * MIN,
      uncertaintyMs: 3 * MIN,
      stallMs: 0,
    },
    {
      name: 'after the expiry of the evidence, its clock behind, the expiry passing while it stalls',
      checks: ['evidence_expired'],
      evidenceExpiresAt: T0 + 10 * MIN,
      sendAt: 10 * MIN - 500,
      skewMs: -2 * MIN,
      uncertaintyMs: 2 * MIN,
      stallMs: SEC,
    },
  ];

  describe(
    `the M4a acceptance on the emulator: the receiver's own clock through the whole path (${backend})`,
    { skip },
    () => {
      PATH_CASES.forEach((c, index) => {
        its(
          `refuses ${c.name}: failed as a definite rejection, the guard released, nothing changed`,
          async (t) => {
            if (c.evidenceExpiresAt !== undefined) {
              t.snapshot.value = snapshotOf(c.evidenceExpiresAt);
            }
            const { asked, receiver } = counted(t.emulator.port);
            const process = processOn(t, 0, receiver);
            const { ids } = await approvedRun(t, 0x10 + index, { request: 0, decide: 1 });
            t.emulator.clock.advance(T0 + c.sendAt - t.clock());
            t.emulator.setClockUncertainty(c.uncertaintyMs);
            t.emulator.clock.setSkew(c.skewMs);
            if (c.stallMs > 0) {
              t.emulator.planDeliveries({
                pauseAfterCheck: (emulator) => {
                  emulator.clock.advance(c.stallMs);
                },
              });
            }
            assert.deepEqual(await process.tryRunM4a(worker('acceptance-clock'), lifeOf()), {
              kind: 'failed',
              runId: ids.run,
            });
            // The control plane sent once: its own checks passed. The receiver refused, and recorded its refusal.
            assert.equal(asked.creates, 1);
            const record = t.emulator.ledgerRecord(ids.attempt);
            assert.equal(record?.state, 'refused');
            assert.deepEqual(record.refusal?.checks, c.checks);
            assert.equal(t.emulator.mutations().total, 0);
            const { attempt, head } = await heldBy(t, 1, ids.attempt);
            assert.equal(attempt.outcome?.outcome, 'failed');
            assert.equal(attempt.outcome.failure, 'definite_rejection');
            assert.equal(attempt.outcome.terminal, null);
            assert.equal(attempt.outcome.confirmation?.receiverSeq, record.refusalSeq);
            assert.deepEqual(attempt.outcome.confirmation.refusal.checks, c.checks);
            assert.equal(head?.released, true);
            assert.equal((await t.sides[1].runs.getRun(ids.run))?.state, 'failed');
          },
          c.windowMs === undefined ? {} : { windowMs: c.windowMs },
        );
      });

      for (const [name, skewMs] of [
        ['ahead', 3 * MIN],
        ['behind', -2 * MIN],
      ] as const) {
        its(
          `admits in time with its clock ${name}, and the stored admission is the receiver's own record, made before the result`,
          async (t) => {
            const process = processOn(t, 0);
            const { ids } = await approvedRun(t, name === 'ahead' ? 0x30 : 0x31, {
              request: 0,
              decide: 1,
            });
            // In time with the bound on either side: the receiver's latest possible time stays before T0 + 16 min.
            t.emulator.clock.advance(T0 + 8 * MIN - t.clock());
            t.emulator.setClockUncertainty(Math.abs(skewMs));
            t.emulator.clock.setSkew(skewMs);
            const sentAt = t.clock();
            const seen: { state?: string | undefined; slot?: string } = {};
            t.emulator.planDeliveries({
              pauseAfterAdmission: (emulator) => {
                seen.state = emulator.ledgerRecord(ids.attempt)?.state;
                seen.slot = emulator.slotView().kind;
                emulator.clock.advance(SEC);
              },
            });
            assert.deepEqual(await process.tryRunM4a(worker('acceptance-clock'), lifeOf()), {
              kind: 'succeeded',
              runId: ids.run,
            });
            // Admitted, and recorded so, while the slot was still empty.
            assert.deepEqual(seen, { state: 'admitted', slot: 'empty' });
            const { attempt } = await heldBy(t, 1, ids.attempt);
            const admission = attempt.outcome?.terminal?.admission;
            const ledger = t.emulator.ledgerRecord(ids.attempt)?.admission;
            assert.ok(admission !== undefined && ledger !== null && ledger !== undefined);
            // The time is the receiver's clock, skew included: the store kept the receiver's record, not a time of its own.
            assert.equal(ledger.admittedAt, new Date(sentAt + skewMs).toISOString());
            assert.equal(admission.admittedAt, Date.parse(ledger.admittedAt));
            assert.equal(admission.receiverSeq, ledger.receiverSeq);
            assert.equal(t.emulator.mutations().total, 1);
          },
        );
      }
    },
  );
}

describe('the run numbers of the acceptance tests', () => {
  it('lie above those of every other M4a file that shares the database', () => {
    const tail = (id: string): number => Number.parseInt(id.slice(-12), 16);
    const floor = M4A_ACCEPTANCE_RUNS * 0x100;
    for (const n of [0, 1, 0x31, 0x7ff]) {
      const { ids, runIds } = idsOf(n);
      for (const id of [
        ids.run,
        ids.attempt,
        ids.approval,
        ids.key,
        ids.decisionKey,
        revokeKeyOf(n),
      ]) {
        assert.ok(tail(id) >= floor, `${String(n)}: ${id}`);
        assert.ok(
          tail(id) < (M4A_ACCEPTANCE_RUNS + M4A_SHARED_RUNS) * 0x100,
          `${String(n)}: ${id}`,
        );
      }
      assert.equal(runIds.runId, ids.run);
    }
    // The keys of the HTTP file start where these runs end, and stay inside the range of the acceptance tests.
    assert.throws(() => idsOf(0x800));
    assert.throws(() => idsOf(-1));
    assert.ok(0x800 + 0x7ff < M4A_SHARED_RUNS);
  });
});

suite('memory', false);
// The same scenarios over the product's stores, on two connections; PostgreSQL is not reached without a test database.
suite(
  'PostgreSQL',
  databaseUrl === undefined ? 'no PostgreSQL test database is configured' : false,
);
