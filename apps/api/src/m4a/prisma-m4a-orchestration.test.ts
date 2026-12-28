import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';

import type { Database, Prisma } from '@swellwright/db';
import { M4A_FIXTURES, M4A_SLOT, M4A_WORKFLOW_KEYS } from '@swellwright/contracts';
import {
  FenceLostError,
  M4aAuthorityError,
  M4aCommitUnknownError,
  M4aRefusedError,
  StateConflictError,
  StoreError,
  type Claim,
  type JsonValue,
  type M4aActorRef,
  type M4aInstallationHold,
  type M4aRunPlanner,
  type M4aSessionRow,
  type M4aStoreHooks,
  type NewM4aOutcome,
} from '@swellwright/engine';
import {
  FakeClock,
  m4aAuthorityFor,
  m4aClaimOf,
  m4aIds,
  m4aRunIdsOf,
  m4aSessionRow,
  m4aTerminalOf,
  m4aTestId,
  m4aTestInstallation,
  m4aTestPlanner,
  m4aCommandBound,
  runM4aOrchestrationContract,
  type M4aOrchestrationTestOptions,
  type M4aOrchestrationUnderTest,
  type M4aTestSessions,
} from '@swellwright/engine/testing';
import { m4aIssueNoEffect } from '@swellwright/engine/m4a-no-effect-issuer';
import { m4aIssueObservation } from '@swellwright/engine/m4a-observation-issuer';
import { m4aIssueRevocationAck } from '@swellwright/engine/m4a-revocation-issuer';
import type { M4aPlanningFactsSource } from '@swellwright/steps';

import { AuditService, type AuditInput, type AuditWriter } from '../audit/audit.service.js';
import {
  PrismaRunStore,
  RESOURCE_LOCK_NAMESPACE,
  RUN_LOCK_NAMESPACE,
  resourceLockName,
} from '../engine/prisma-run-store.js';
import { createApiFixture, databaseUrl } from '../test-support.js';
import {
  PrismaM4aOrchestrationStore,
  createPrismaM4aOrchestration,
  type PrismaM4aOrchestrationOptions,
} from './prisma-m4a-orchestration.js';
import {
  M4A_SLOT_LOCK_NAMESPACE,
  m4aSlotLockName,
  m4aTrackEnd,
  type M4aTransactionEnd,
} from './prisma-m4a-store.js';

const skip = databaseUrl === undefined ? 'no PostgreSQL test database is configured' : false;
/** The development stand serialises everything on one connection: no second connection, no race. */
const stand = process.env['SW_TEST_DATABASE_POOL'] === '1';
const raceSkip = skip !== false ? skip : stand ? 'the stand has one connection' : false;

const T0 = Date.parse('2026-12-26T10:00:00.000Z');
const MIN = 60_000;
const LEASE = 10 * MIN;
const OWNER: M4aActorRef = { id: '0193f5a0-7b3c-7000-8000-0000000000c1', name: 'race-owner' };
const REQUESTER: M4aActorRef = {
  id: '0193f5a0-7b3c-7000-8000-0000000000c2',
  name: 'race-operator',
};
const OWNER_SESSION = '0193f5a0-7b3c-7000-8000-0000000000d1';
const REQUESTER_SESSION = '0193f5a0-7b3c-7000-8000-0000000000d2';

/**
 * The tests' orchestration: the contract's planner instead of the server's (the constructor is protected, only a subclass
 * passes one). PGlite runs with `fsync` off: the stand skips the durability check only when the connection says so.
 */
/** The product's orchestration, driven as the boundary of the commands drives it (m4aCommandBound). */
const bound = (input: Parameters<typeof createPrismaM4aOrchestration>[0]) =>
  m4aCommandBound(createPrismaM4aOrchestration(input));

class StandOrchestration extends PrismaM4aOrchestrationStore {
  constructor(
    database: Database,
    audit: AuditService,
    planner: M4aRunPlanner,
    options: PrismaM4aOrchestrationOptions = {},
  ) {
    super(database, audit, planner, options);
  }

  /** The transaction this store opened last: a hook that pauses it can see who waits for its locks. */
  latest: Prisma.TransactionClient | null = null;

  protected override async assertDurable(tx: Prisma.TransactionClient): Promise<void> {
    this.latest = tx;
    const [setting] = await tx.$queryRaw<{ v: string }[]>`SELECT current_setting('fsync') AS v`;
    if (setting?.v === 'on') {
      await super.assertDurable(tx);
    }
  }
}

/** The API's audit service, which a test can make fail; the strict auditor over it is the store's own. */
class FlakyAudit extends AuditService {
  constructor(
    database: Database,
    private readonly fail: () => boolean,
  ) {
    super(database);
  }

  override recordSequenced(input: AuditInput, within: AuditWriter): Promise<bigint> {
    return this.fail()
      ? Promise.reject(new Error('the audit store is down'))
      : super.recordSequenced(input, within);
  }
}

/** An audit service that answers with a number of the chain (its last, or the next) and writes nothing. */
class SilentAudit extends AuditService {
  constructor(
    database: Database,
    private readonly ahead: bigint,
  ) {
    super(database);
  }

  override async recordSequenced(_input: AuditInput, within: AuditWriter): Promise<bigint> {
    const last = await within.auditEvent.aggregate({ _max: { seq: true } });
    return (last._max.seq ?? 0n) + this.ahead;
  }
}

/**
 * The connection a test expects to wait: the backend of an actor with a pool of one (`waiterOn`), and, for an advisory
 * lock, exactly which one (its two-key form, `pg_advisory_xact_lock(namespace, hashtext(name))`).
 */
interface Waiter {
  readonly pid: number;
  readonly advisory?: { readonly namespace: number; readonly name: string };
}

/**
 * Waits until the expected connection waits, ungranted, for a lock this transaction holds (a row lock, or the advisory
 * lock it names), so a test changes what the waiter will find only once it is really waiting. Another connection
 * blocked by this one (a test of another file on the same database, which shares advisory locks) does not count.
 * Bounded: a waiter that never comes fails the test.
 */
async function blockedBy(tx: Prisma.TransactionClient, waiter: Waiter): Promise<void> {
  const [self] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  const own = self?.pid ?? -1;
  const lock = waiter.advisory;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const [row] =
      lock === undefined
        ? await tx.$queryRaw<{ n: number }[]>`
            SELECT count(*)::int AS n
              FROM pg_locks l
             WHERE l.pid = ${waiter.pid}::int
               AND NOT l.granted
               AND ${own}::int = ANY(pg_blocking_pids(l.pid))`
        : await tx.$queryRaw<{ n: number }[]>`
            SELECT count(*)::int AS n
              FROM pg_locks l
             WHERE l.pid = ${waiter.pid}::int
               AND NOT l.granted
               AND l.locktype = 'advisory'
               AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
               AND l.classid::bigint = ${lock.namespace}::bigint
               AND l.objid::bigint = (hashtext(${lock.name})::bigint & 4294967295)
               AND l.objsubid = 2
               AND ${own}::int = ANY(pg_blocking_pids(l.pid))`;
    if ((row?.n ?? 0) > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`The connection ${String(waiter.pid)} did not wait for the lock within 10 s.`);
}

/** The backend of a connection of an actor with a pool of one: every call of the actor runs on it. */
async function pidOf(database: Database): Promise<number> {
  const [row] = await database.client.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  assert.ok(row !== undefined);
  return row.pid;
}

/**
 * Whether another connection waits, within `ms`, for the advisory lock of the run `runId` that this transaction holds
 * (`pg_advisory_xact_lock(RUN_LOCK_NAMESPACE, hashtext(runId))`, the lock of every M4a write of the run): a waiter for any
 * other lock of the transaction is not one. The two-key form of the lock shows its keys as `classid` and `objid` (an
 * unsigned copy of the signed key), with `objsubid` 2. Only the connection `pid` counts: the run IDs of the shared
 * contracts repeat across the files that share the database, and so do the advisory locks named after them.
 */
async function waitsForRun(
  tx: Prisma.TransactionClient,
  runId: string,
  pid: number,
  ms: number,
): Promise<boolean> {
  const [self] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  const deadline = Date.now() + ms;
  for (;;) {
    const [row] = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n
        FROM pg_locks l
       WHERE l.locktype = 'advisory'
         AND l.pid = ${pid}::int
         AND NOT l.granted
         AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
         AND l.classid::bigint = ${RUN_LOCK_NAMESPACE}::bigint
         AND l.objid::bigint = (hashtext(${runId})::bigint & 4294967295)
         AND l.objsubid = 2
         AND ${self?.pid ?? -1}::int = ANY(pg_blocking_pids(l.pid))`;
    if ((row?.n ?? 0) > 0) {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Waits until the connection `pid` waits for the lock of the run `runId` this transaction holds; bounded, as `blockedBy`. */
async function blockedOnRun(
  tx: Prisma.TransactionClient,
  runId: string,
  pid: number,
): Promise<void> {
  if (!(await waitsForRun(tx, runId, pid, 10_000))) {
    throw new Error(
      `The connection ${String(pid)} did not wait for the lock of the run ${runId} within 10 s.`,
    );
  }
}

/**
 * Waits until `work` reaches its pause (`paused`), bounded to 10 s. An operation that ends, or fails, before its pause
 * (a transaction timeout, a refusal) fails the test at once, with that end as the cause, instead of hanging the file.
 */
async function reachedBefore(
  paused: Promise<void>,
  work: Promise<unknown>,
  label: string,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      paused,
      work.then(
        (value: unknown) => {
          throw new Error(`${label}: ended before its pause`, { cause: value });
        },
        (error: unknown) => {
          throw new Error(`${label}: failed before its pause`, { cause: error });
        },
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label}: never reached its pause within 10 s`));
        }, 10_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** A transaction that holds its locks while a test waits for a waiter: longer than the client's default of 5 s. */
const HOLDING = { maxWait: 10_000, timeout: 20_000 } as const;

/** The rows of a session and of its user, written as the sign-in would have left them. */
function sessionsOf(database: Database): M4aTestSessions {
  const client = database.client;
  return {
    put: async (row: M4aSessionRow) => {
      const epoch = BigInt(row.credentialEpoch);
      const user = {
        username: row.actor.name,
        role: row.role as Prisma.UserCreateInput['role'],
        status: row.userActive ? ('active' as const) : ('disabled' as const),
        // A session of another epoch than its user's is dead (ADR 0049).
        credentialEpoch: row.sameEpoch ? epoch : epoch + 1n,
      };
      await client.user.upsert({
        where: { id: row.userId },
        create: { id: row.userId, ...user },
        update: user,
      });
      await client.session.deleteMany({ where: { id: row.sessionId } });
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
    },
    remove: async (sessionId) => {
      await client.session.deleteMany({ where: { id: sessionId } });
    },
  };
}

/**
 * The store itself, for the shared contract: it binds an authority for no command itself (`m4aCommandBound`) and keeps
 * the store as it is for its tests of the binding (`raw`), so nothing here may bind it first.
 */
async function makeRaw(options: M4aOrchestrationTestOptions): Promise<
  M4aOrchestrationUnderTest & {
    readonly database: Database;
    readonly open: (
      hooks?: M4aStoreHooks,
      poolSize?: number,
    ) => Promise<{
      store: StandOrchestration;
      runs: PrismaRunStore;
      database: Database;
    }>;
  }
> {
  const isolated = await createApiFixture();
  const database = isolated.database;
  const client = database.client;
  const audit = new FlakyAudit(database, () => options.failAudit?.() === true);
  const opened: Database[] = [];
  return {
    database,
    store: new StandOrchestration(database, audit, options.planner, {
      hooks: options.hooks ?? {},
      clock: options.clock,
      ...(options.installation === undefined ? {} : { installation: options.installation }),
    }),
    runs: new PrismaRunStore(client, { clock: options.clock }),
    audit: async () =>
      (
        await client.auditEvent.findMany({
          orderBy: { seq: 'asc' },
          select: { seq: true, action: true },
        })
      ).map((row) => ({ seq: Number(row.seq), action: row.action })),
    sessions: sessionsOf(database),
    open: async (hooks: M4aStoreHooks = {}, poolSize?: number) => {
      const actor = await isolated.openActor(poolSize);
      opened.push(actor);
      return {
        store: new StandOrchestration(actor, audit, options.planner, {
          hooks,
          clock: options.clock,
          ...(options.installation === undefined ? {} : { installation: options.installation }),
        }),
        runs: new PrismaRunStore(actor.client, { clock: options.clock }),
        database: actor,
      };
    },
    close: async () => {
      for (const actor of opened) {
        await actor.close();
      }
      await isolated.drop();
    },
  };
}

runM4aOrchestrationContract('PostgreSQL', makeRaw, { skip });

/** The same, for the tests of this file: driven as the boundary of the commands drives it, each store bound. */
async function make(options: M4aOrchestrationTestOptions) {
  const made = await makeRaw(options);
  return {
    ...made,
    store: m4aCommandBound(made.store),
    open: async (hooks?: M4aStoreHooks, poolSize?: number) => {
      const other = await made.open(hooks, poolSize);
      return { ...other, store: m4aCommandBound(other.store) };
    },
    /** A store on a connection of its own (a pool of one), and its backend: the connection a barrier waits for. */
    waiter: async () => {
      const other = await made.open({}, 1);
      return { ...other, store: m4aCommandBound(other.store), pid: await pidOf(other.database) };
    },
  };
}

type Made = Awaited<ReturnType<typeof make>>;
type Other = Awaited<ReturnType<Made['open']>>;

async function withTwo(
  body: (a: Made, b: Other, clock: FakeClock) => Promise<void>,
  installation?: M4aInstallationHold,
): Promise<void> {
  const clock = new FakeClock(T0);
  const a = await make({
    clock: clock.now,
    planner: m4aTestPlanner(),
    ...(installation === undefined ? {} : { installation }),
  });
  try {
    await a.sessions.put(m4aSessionRow(OWNER_SESSION, OWNER));
    await a.sessions.put(m4aSessionRow(REQUESTER_SESSION, REQUESTER));
    await body(a, await a.open(), clock);
  } finally {
    await a.close?.();
  }
}

type Orchestration = Made['store'];

async function request(store: Orchestration, n: number) {
  const ids = m4aIds(n);
  const write = await store.requestRun({
    request: { idempotencyKey: ids.key },
    ids: m4aRunIdsOf(n),
    authority: m4aAuthorityFor('request', ids.key, REQUESTER_SESSION, REQUESTER),
  });
  return { ids, plan: write.request.plan };
}

const approve = (
  n: number,
  envelopeHash: string,
  planHash: string,
  key = m4aIds(n).decisionKey,
) => ({
  runId: m4aIds(n).run,
  request: { decision: 'approve' as const, idempotencyKey: key, planHash, envelopeHash },
  authority: m4aAuthorityFor('approve', m4aIds(n).run, OWNER_SESSION, OWNER),
});

const cancelOf = (n: number) => ({
  runId: m4aIds(n).run,
  authority: m4aAuthorityFor('cancel', m4aIds(n).run, OWNER_SESSION, OWNER),
});

async function claimed(store: Orchestration, runs: Made['runs'], at: number): Promise<Claim> {
  const got = await store.claimNextM4a({ workerId: 'm4a-worker-a', leaseMs: LEASE });
  assert.equal(got?.kind, 'claimed');
  const claim = got.claimed.claim;
  assert.equal((await runs.acquireLocks(claim, { now: at, ttlMs: LEASE })).ok, true);
  return claim;
}

describe('the M4a orchestration over two connections (PostgreSQL)', { skip: raceSkip }, () => {
  it('shows a committed transaction to another connection, whole', async () => {
    await withTwo(async (a, b, clock) => {
      const { ids, plan } = await request(a.store, 40);
      assert.equal((await b.runs.getRun(ids.run))?.state, 'awaiting_approval');
      assert.equal((await b.store.getRequest(ids.run))?.attemptId, ids.attempt);
      clock.time = T0 + MIN;
      await b.store.decide(approve(40, plan.binding.envelopeHash, plan.planHash));
      assert.equal((await a.runs.getRun(ids.run))?.state, 'queued');
      assert.equal((await a.store.getDecision(ids.run))?.decision, 'approved');
    });
  });

  it('lets one of two approvals with different keys decide, and the other is refused', async () => {
    await withTwo(async (a, b, clock) => {
      const { ids, plan } = await request(a.store, 41);
      clock.time = T0 + MIN;
      const results = await Promise.allSettled([
        a.store.decide(approve(41, plan.binding.envelopeHash, plan.planHash)),
        b.store.decide(
          approve(41, plan.binding.envelopeHash, plan.planHash, m4aIds(42).decisionKey),
        ),
      ]);
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
      const refused = results.find((r) => r.status === 'rejected');
      assert.ok(refused?.status === 'rejected' && refused.reason instanceof M4aRefusedError);
      assert.equal(refused.reason.code, 'm4a_decision_conflict');
      assert.equal((await a.runs.getRun(ids.run))?.state, 'queued');
      const grants = (await a.audit()).filter((entry) => entry.action === 'm4a.approval.granted');
      assert.equal(grants.length, 1);
    });
  });

  it('hands an approved run to one of two M4a executors', async () => {
    await withTwo(async (a, b, clock) => {
      const { ids, plan } = await request(a.store, 43);
      clock.time = T0 + MIN;
      await a.store.decide(approve(43, plan.binding.envelopeHash, plan.planHash));
      clock.time = T0 + 2 * MIN;
      const got = await Promise.all([
        a.store.claimNextM4a({ workerId: 'm4a-worker-a', leaseMs: LEASE }),
        b.store.claimNextM4a({ workerId: 'm4a-worker-b', leaseMs: LEASE }),
      ]);
      assert.equal(got.filter((result) => result?.kind === 'claimed').length, 1);
      assert.equal((await a.runs.getRun(ids.run))?.fence, 1);
    });
  });

  it('orders a cancel and a reservation: the run ends cancelled, and an attempt only without a send', async () => {
    await withTwo(async (a, b, clock) => {
      const { ids, plan } = await request(a.store, 44);
      clock.time = T0 + MIN;
      await a.store.decide(approve(44, plan.binding.envelopeHash, plan.planHash));
      clock.time = T0 + 2 * MIN;
      const claim = await claimed(a.store, a.runs, T0 + 2 * MIN);
      await Promise.allSettled([
        a.store.reserveForExecution({ claim, actor: OWNER }),
        b.store.cancel(cancelOf(44)),
      ]);
      assert.equal((await a.runs.getRun(ids.run))?.state, 'cancelled');
      const attempt = await a.store.getAttempt(ids.attempt);
      if (attempt !== null) {
        assert.equal(attempt.outcome?.failure, 'cancelled_before_send');
        assert.notEqual(attempt.release, null);
      }
    });
  });

  it('orders a cancel and the send: either the send is closed, or the cancel is only a request', async () => {
    await withTwo(async (a, b, clock) => {
      const { ids, plan } = await request(a.store, 45);
      clock.time = T0 + MIN;
      await a.store.decide(approve(45, plan.binding.envelopeHash, plan.planHash));
      clock.time = T0 + 2 * MIN;
      const claim = await claimed(a.store, a.runs, T0 + 2 * MIN);
      await a.store.reserveForExecution({ claim, actor: OWNER });
      clock.time = T0 + 2 * MIN + 1;
      const [send, cancel] = await Promise.allSettled([
        a.store.claimDispatch(
          m4aClaimOf(45, T0 + 2 * MIN + 1, {
            fence: claim.fence,
            envelopeHash: plan.binding.envelopeHash,
          }),
        ),
        b.store.cancel(cancelOf(45)),
      ]);
      assert.equal(send.status, 'fulfilled');
      assert.equal(cancel.status, 'fulfilled');
      const run = await a.runs.getRun(ids.run);
      const attempt = await a.store.getAttempt(ids.attempt);
      if (send.value.kind === 'claimed') {
        assert.equal(cancel.value.kind, 'requested');
        assert.equal(run?.state, 'running');
        assert.notEqual(run.cancelRequestedAt, null);
        assert.equal(attempt?.dispatch?.kind, 'claimed');
      } else {
        // The cancel came first: the claim found it pending and wrote nothing, and the cancel closed the attempt.
        assert.equal(send.value.kind, 'not_owner');
        assert.equal(cancel.value.kind, 'cancelled');
        assert.equal(run?.state, 'cancelled');
        assert.equal(attempt?.dispatch?.kind, 'abandoned');
        assert.equal(attempt.outcome?.failure, 'cancelled_before_send');
      }
    });
  });

  it('orders a cancel and an approval: the run ends cancelled either way', async () => {
    await withTwo(async (a, b, clock) => {
      const { ids, plan } = await request(a.store, 46);
      clock.time = T0 + MIN;
      await Promise.allSettled([
        a.store.decide(approve(46, plan.binding.envelopeHash, plan.planHash)),
        b.store.cancel(cancelOf(46)),
      ]);
      assert.equal((await a.runs.getRun(ids.run))?.state, 'cancelled');
      const seqs = (await a.runs.listEvents(ids.run, 0, 100)).map((event) => event.seq);
      assert.deepEqual(
        seqs,
        seqs.map((_, index) => index + 1),
      );
    });
  });

  it('holds an approval on the session as it is after the wait: a sign-out that was first refuses it', async () => {
    await withTwo(async (a, b, clock) => {
      const { ids, plan } = await request(a.store, 47);
      clock.time = T0 + MIN;
      // The sign-out holds the session row while the approval waits for it; the approval then finds no session. The
      // approval runs on a connection of its own, and the barrier waits for that very connection.
      const w = await a.waiter();
      let settled: Promise<unknown> = Promise.resolve(null);
      await b.database.client.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT 1 FROM ${b.database.schemaIdentifier}."sessions" WHERE id = ${OWNER_SESSION}::uuid FOR UPDATE`;
        settled = w.store.decide(approve(47, plan.binding.envelopeHash, plan.planHash)).then(
          () => 'decided',
          (error: unknown) => error,
        );
        await blockedBy(tx, { pid: w.pid });
        await tx.session.deleteMany({ where: { id: OWNER_SESSION } });
      }, HOLDING);
      const value = await settled;
      assert.ok(value instanceof M4aAuthorityError, String(value));
      assert.equal(value.reason, 'session_invalid');
      assert.equal((await a.runs.getRun(ids.run))?.state, 'awaiting_approval');
      assert.equal(await a.store.getDecision(ids.run), null);
    });
  });

  it('refuses a holder write whose lease ran out while it waited for a lock: its time is read after the wait', async () => {
    await withTwo(async (a, b, clock) => {
      const { ids, plan } = await request(a.store, 49);
      clock.time = T0 + MIN;
      await a.store.decide(approve(49, plan.binding.envelopeHash, plan.planHash));
      clock.time = T0 + 2 * MIN;
      const claim = await claimed(a.store, a.runs, T0 + 2 * MIN);
      const until = T0 + 2 * MIN + LEASE;
      assert.equal((await a.runs.getRun(ids.run))?.leaseExpiresAt, until);
      const [key] = (await a.runs.getRun(ids.run))?.plan.locks ?? [];
      assert.ok(key !== undefined);
      let renewal: Promise<unknown> = Promise.resolve(null);
      // Another transaction decides about the lock of the run's resource; the renewal starts with its lease live, says a
      // time well inside it, and waits. The lease runs out while it waits. The renewal runs on a connection of its own,
      // and the barrier waits for that connection on that very lock.
      const w = await a.waiter();
      await b.database.client.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${RESOURCE_LOCK_NAMESPACE}::int, hashtext(${resourceLockName(key)}))`;
        clock.time = until - 1;
        renewal = w.runs.renewLease(claim, { now: T0 + 2 * MIN + 1, leaseMs: LEASE }).then(
          () => 'renewed',
          (error: unknown) => error,
        );
        await blockedBy(tx, {
          pid: w.pid,
          advisory: { namespace: RESOURCE_LOCK_NAMESPACE, name: resourceLockName(key) },
        });
        clock.time = until;
      }, HOLDING);
      const value = await renewal;
      assert.ok(value instanceof FenceLostError, String(value));
      const run = await a.runs.getRun(ids.run);
      assert.equal(run?.leaseExpiresAt, until);
      assert.equal(run.fence, claim.fence);
    });
  });

  it('refuses a held observation and a holder read whose lease ran out while they waited for the slot', async () => {
    // Each on its own barrier: the one operation is started with its lease live, is seen waiting for the slot itself,
    // and only then does the lease run out. One that read its clock before the wait would find the lease live.
    for (const operation of ['write', 'read'] as const) {
      await withTwo(async (a, b, clock) => {
        const { ids, plan } = await request(a.store, 51);
        clock.time = T0 + MIN;
        await a.store.decide(approve(51, plan.binding.envelopeHash, plan.planHash));
        clock.time = T0 + 2 * MIN;
        const claim = await claimed(a.store, a.runs, T0 + 2 * MIN);
        assert.equal((await a.store.reserveForExecution({ claim, actor: OWNER })).kind, 'reserved');
        const until = T0 + 2 * MIN + LEASE;
        const request51 = await a.store.getRequest(ids.run);
        assert.ok(request51 !== null);
        const observation = m4aIssueObservation({
          observationId: m4aIds(51).decisionKey,
          runId: ids.run,
          attemptId: ids.attempt,
          purpose: 'verify_apply',
          observedAt: T0 + 2 * MIN + 1,
          targetAlias: plan.targetAlias,
          targetEpoch: request51.targetEpoch,
          accessRevision: 4,
          destinationRevision: 7,
          slot: 'present_owned',
          ownerAttemptId: ids.attempt,
          unrelatedEntries: 'unchanged',
          noLateWriter: 'proven',
          ledger: 'consistent',
          envelopeHash: plan.binding.envelopeHash,
        });
        const slotLock = m4aSlotLockName(request51.targetEpoch, request51.slot);
        let settled: Promise<unknown> = Promise.resolve(null);
        // The operation runs on a connection of its own, and the barrier waits for that connection on this slot's lock.
        const w = await a.waiter();
        // Another transaction holds the slot (as any look at it does).
        await b.database.client.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${M4A_SLOT_LOCK_NAMESPACE}::int, hashtext(${slotLock}))`;
          clock.time = until - 1;
          settled = (
            operation === 'write'
              ? w.store.recordHeldObservation({ claim, observation })
              : w.store.readExecution({ claim })
          ).then(
            () => 'done',
            (error: unknown) => error,
          );
          await blockedBy(tx, {
            pid: w.pid,
            advisory: { namespace: M4A_SLOT_LOCK_NAMESPACE, name: slotLock },
          });
          clock.time = until;
        }, HOLDING);
        const value = await settled;
        assert.ok(value instanceof FenceLostError, `${operation}: ${String(value)}`);
        assert.deepEqual(await a.store.listObservations(ids.run), [], operation);
      });
    }
  });

  /** The n-th apply, claimed by worker a, reserved and its send claimed on a's fence: a's claim and token. */
  async function claimedSend(a: Made, clock: FakeClock, n: number) {
    const { ids, plan } = await request(a.store, n);
    clock.time = T0 + MIN;
    await a.store.decide(approve(n, plan.binding.envelopeHash, plan.planHash));
    clock.time = T0 + 2 * MIN;
    const claim = await claimed(a.store, a.runs, T0 + 2 * MIN);
    assert.equal((await a.store.reserveForExecution({ claim, actor: OWNER })).kind, 'reserved');
    clock.time = T0 + 2 * MIN + 1;
    const send = m4aClaimOf(n, T0 + 2 * MIN + 1, {
      fence: claim.fence,
      envelopeHash: plan.binding.envelopeHash,
    });
    return { ids, plan, claim, send, until: T0 + 2 * MIN + LEASE };
  }

  /**
   * Hooks of a store on its own connection: its first `operation` pauses before its commit, holding its locks, until
   * the connection `waiter` (a pool of one, `waiter()`) waits for the lock of the run `runId` (`blockedOnRun`): a waiter
   * for another of its locks (the slot, a resource, a session row), or another connection, does not let it go; a
   * waiter that never comes fails it after 10 s. `paused` resolves when it pauses: wait for it with `reachedBefore`.
   */
  function pauseBeforeCommit(operation: string, runId: string, waiter: { readonly pid: number }) {
    const at: { store: StandOrchestration | null } = { store: null };
    let entered = (): void => undefined;
    const paused = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let used = false;
    const hooks: M4aStoreHooks = {
      beforeCommit: async (name) => {
        if (name !== operation || used) {
          return;
        }
        used = true;
        const tx = at.store?.latest;
        assert.ok(tx !== null && tx !== undefined);
        entered();
        await blockedOnRun(tx, runId, waiter.pid);
      },
    };
    return { at, hooks, paused };
  }

  /** The takeover of worker b once a's lease ran out: its claim and locks, on its own connection. */
  async function takeover(store: Orchestration, runs: Made['runs'], at: number): Promise<Claim> {
    const got = await store.claimNextM4a({ workerId: 'm4a-worker-b', leaseMs: LEASE });
    assert.equal(got?.kind, 'claimed');
    const claim = got.claimed.claim;
    assert.equal((await runs.acquireLocks(claim, { now: at, ttlMs: LEASE })).ok, true);
    return claim;
  }

  const lostOf = (n: number): NewM4aOutcome => ({
    attemptId: m4aIds(n).attempt,
    outcome: 'lost',
    failure: null,
    uncertainty: 'admission',
    unverified: [],
    verifiedByObservationId: null,
    terminal: null,
    confirmation: null,
  });

  it('records no send result for a winner whose run was taken over while its record waited for the run', async () => {
    await withTwo(async (a, _b, clock) => {
      const n = 52;
      const { ids, plan, claim, send, until } = await claimedSend(a, clock, n);
      const won = await a.store.claimDispatch(send);
      assert.equal(won.kind, 'claimed');
      // The winner's record runs on a connection of its own, the one the pause waits for.
      const w = await a.waiter();
      const pause = pauseBeforeCommit('claimNextM4a', ids.run, w);
      const b = await a.open(pause.hooks);
      pause.at.store = b.store;
      // The lease ran out; the takeover holds the run while the winner's record of its answer waits for it.
      clock.time = until + 1;
      const taken = b.store.claimNextM4a({ workerId: 'm4a-worker-b', leaseMs: LEASE });
      await reachedBefore(pause.paused, taken, 'the takeover');
      const terminal = m4aTerminalOf(n, 'created', T0 + 2 * MIN + 2, 70, {
        envelopeHash: plan.binding.envelopeHash,
      });
      const write = await w.store
        .recordSendResult({
          runId: ids.run,
          attemptId: ids.attempt,
          fence: claim.fence,
          sendToken: won.sendToken,
          answer: terminal as unknown as JsonValue,
        })
        .then(
          (value) => value,
          (error: unknown) => error,
        );
      const got = await taken;
      assert.equal(got?.kind, 'claimed');
      assert.ok(
        (typeof write === 'object' &&
          write !== null &&
          'kind' in write &&
          write.kind === 'not_owner') ||
          write instanceof FenceLostError,
        String(write),
      );
      const attempt = await a.store.getAttempt(ids.attempt);
      assert.equal(attempt?.sendResult, null);
      // The takeover sends nothing again and records nothing; it settles lost, with the guard held.
      const theirs = got.claimed.claim;
      assert.equal((await b.runs.acquireLocks(theirs, { now: until + 1, ttlMs: LEASE })).ok, true);
      const again = await b.store.claimDispatch({ ...send, fence: theirs.fence });
      assert.notEqual(again.kind, 'claimed');
      const settled = await b.store.settle({ claim: theirs, outcome: lostOf(n), sendToken: null });
      assert.equal(settled.attempt.outcome?.outcome, 'lost');
      assert.equal(settled.attempt.outcome.guard, 'retained');
      assert.equal((await a.store.getAttempt(ids.attempt))?.sendResult, null);
    });
  });

  it('settles nothing for a winner whose run was taken over while its settlement waited for the run', async () => {
    await withTwo(async (a, _b, clock) => {
      const n = 53;
      const { ids, claim, send, until } = await claimedSend(a, clock, n);
      const won = await a.store.claimDispatch(send);
      assert.equal(won.kind, 'claimed');
      // Nothing readable came back: the winner may settle lost on that record, under its live fence only.
      assert.deepEqual(
        await a.store.recordSendResult({
          runId: ids.run,
          attemptId: ids.attempt,
          fence: claim.fence,
          sendToken: won.sendToken,
          answer: null,
        }),
        { kind: 'recorded', replayed: false },
      );
      const w = await a.waiter();
      const pause = pauseBeforeCommit('claimNextM4a', ids.run, w);
      const b = await a.open(pause.hooks);
      pause.at.store = b.store;
      clock.time = until + 1;
      const taken = b.store.claimNextM4a({ workerId: 'm4a-worker-b', leaseMs: LEASE });
      await reachedBefore(pause.paused, taken, 'the takeover');
      const settling = await w.store
        .settle({ claim, outcome: lostOf(n), sendToken: won.sendToken })
        .then(
          () => 'settled',
          (error: unknown) => error,
        );
      const got = await taken;
      assert.equal(got?.kind, 'claimed');
      assert.ok(settling instanceof FenceLostError, String(settling));
      assert.equal((await a.store.getAttempt(ids.attempt))?.outcome, null);
      // The takeover settles, once, with the guard held.
      const theirs = got.claimed.claim;
      assert.equal((await b.runs.acquireLocks(theirs, { now: until + 1, ttlMs: LEASE })).ok, true);
      const settled = await b.store.settle({ claim: theirs, outcome: lostOf(n), sendToken: null });
      assert.equal(settled.replayed, false);
      assert.equal(settled.attempt.outcome?.outcome, 'lost');
      assert.equal(settled.attempt.outcome.guard, 'retained');
    });
  });

  it('gives a claim whose acknowledgement came after a takeover no hold: no record, no resend, and lost', async () => {
    await withTwo(async (a, b, clock) => {
      const n = 54;
      const { ids, plan, claim, send, until } = await claimedSend(a, clock, n);
      // The claim commits on its own connection, and its answer is held back until the run was taken over.
      let committed = (): void => undefined;
      const landed = new Promise<void>((resolve) => {
        committed = resolve;
      });
      let release = (): void => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const p = await a.open({
        afterCommit: async (name) => {
          if (name === 'claimDispatch') {
            committed();
            await held;
          }
        },
      });
      const late = p.store.claimDispatch(send);
      await landed;
      clock.time = until + 1;
      const theirs = await takeover(b.store, b.runs, until + 1);
      assert.notEqual(theirs.fence, claim.fence);
      release();
      const won = await late;
      assert.equal(won.kind, 'claimed');
      // The executor's last check before the receiver: a fresh read under the old claim is refused.
      await assert.rejects(a.store.readExecution({ claim }), FenceLostError);
      // Its record of an answer is refused, and the takeover cannot claim the send again.
      const terminal = m4aTerminalOf(n, 'created', until + 2, 71, {
        envelopeHash: plan.binding.envelopeHash,
      });
      assert.deepEqual(
        await a.store.recordSendResult({
          runId: ids.run,
          attemptId: ids.attempt,
          fence: claim.fence,
          sendToken: won.sendToken,
          answer: terminal as unknown as JsonValue,
        }),
        { kind: 'not_owner' },
      );
      assert.notEqual(
        (await b.store.claimDispatch({ ...send, fence: theirs.fence })).kind,
        'claimed',
      );
      const settled = await b.store.settle({ claim: theirs, outcome: lostOf(n), sendToken: null });
      assert.equal(settled.attempt.outcome?.outcome, 'lost');
      assert.equal(settled.attempt.outcome.guard, 'retained');
      assert.equal(settled.attempt.sendResult, null);
    });
  });

  // Slice 4c.2: a hold of the installation is let go only once the store knows how the transaction ended. Here the
  // client fails right after the transaction asked for its COMMIT, while the transaction on the server has not ended yet
  // (a barrier holds it): the COMMIT may still be applied, so the hold is kept, also after it was. Run 0x74.
  it('keeps the installation held when the client failed after the transaction asked for its COMMIT', async () => {
    const installation = m4aTestInstallation();
    await withTwo(async (a, _b, clock) => {
      const n = 0x74;
      const { ids, plan, claim, send } = await claimedSend(a, clock, n);
      const won = await a.store.claimDispatch(send);
      assert.equal(won.kind, 'claimed');
      clock.time = T0 + 2 * MIN + 2;
      await a.store.recordSendResult({
        runId: ids.run,
        attemptId: ids.attempt,
        fence: claim.fence,
        sendToken: won.sendToken,
        answer: null,
      });
      clock.time = T0 + 2 * MIN + 3;
      const settled = await a.store.settle({ claim, outcome: lostOf(n), sendToken: won.sendToken });
      assert.equal(settled.attempt.outcome?.outcome, 'lost');
      let open = (): void => undefined;
      const barrier = new Promise<void>((resolve) => {
        open = resolve;
      });
      let failed = (): void => undefined;
      const clientFailed = new Promise<void>((resolve) => {
        failed = resolve;
      });
      let server: Promise<unknown> = Promise.resolve();
      const client = a.database.client;
      const lossy = new Proxy(client, {
        get(target, key) {
          if (key === '$transaction') {
            return (
              work: (tx: Prisma.TransactionClient) => Promise<unknown>,
              options: Parameters<typeof client.$transaction>[1],
            ) =>
              new Promise((_resolve, reject) => {
                server = target.$transaction(async (tx) => {
                  const value = await work(tx);
                  reject(new Error('The connection was lost at the COMMIT.'));
                  failed();
                  await barrier;
                  return value;
                }, options);
                server.catch(() => undefined);
              });
          }
          const value: unknown = Reflect.get(target, key, target);
          return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
        },
      });
      const database = Object.create(a.database, { client: { value: lossy } }) as Database;
      const store = new StandOrchestration(
        database,
        new AuditService(a.database),
        m4aTestPlanner(),
        {
          clock: clock.now,
          installation,
        },
      );
      clock.time = T0 + 3 * MIN;
      const evidenceId = m4aTestId(n * 0x100 + 0xc2);
      const written = store
        .recordNoEffectEvidence({
          evidence: m4aIssueNoEffect({
            evidenceId,
            observationId: m4aTestId(n * 0x100 + 0x42),
            runId: ids.run,
            attemptId: ids.attempt,
            purpose: 'reconcile',
            observedAt: T0 + 3 * MIN - 1,
            targetAlias: plan.targetAlias,
            targetEpoch: plan.binding.targetEpoch,
            accessRevision: plan.binding.accessRevision,
            destinationRevision: plan.binding.destinationRevision,
            slot: 'absent',
            ownerAttemptId: null,
            unrelatedEntries: 'unchanged',
            noLateWriter: 'proven',
            ledger: 'consistent',
            hostPin: plan.binding.hostPin,
            envelopeHash: plan.binding.envelopeHash,
            operation: 'create',
            approvalId: ids.approval,
            sourceAttemptId: null,
            refusalSeq: 9,
          }),
          authority: m4aAuthorityFor('resolve', ids.run, OWNER_SESSION, OWNER),
        })
        .then(
          (value) => value,
          (error: unknown) => error,
        );
      await clientFailed;
      const outcome = await written;
      assert.ok(outcome instanceof M4aCommitUnknownError, String(outcome));
      // Between the client's error and the end of the transaction: held.
      assert.equal(installation.active(), 1);
      let changed = false;
      void installation.change({ accessRevision: 5 }).then(() => {
        changed = true;
      });
      open();
      await server;
      // The transaction committed on the server; the store cannot know it: the hold is kept, the change still waits.
      for (let turn = 0; turn < 5; turn += 1) {
        await new Promise<void>((resume) => setImmediate(resume));
      }
      assert.equal(changed, false);
      assert.equal(installation.active(), 1);
      assert.equal((await a.store.getEvidence(evidenceId))?.attemptId, ids.attempt);
    }, installation);
  });

  // Slice 4c.1: the receiver's acknowledgement of a revocation and the admission of the send, each on its own connection
  // and each held before its commit until the other waits for the run. Runs 0x70 and 0x71, apart from every other file.
  it('orders a revocation’s acknowledgement and the admission its winner records, in both orders', async () => {
    for (const first of ['admission', 'acknowledgement'] as const) {
      await withTwo(async (a, _b, clock) => {
        const n = first === 'admission' ? 0x70 : 0x71;
        const { ids, plan, claim, send } = await claimedSend(a, clock, n);
        const won = await a.store.claimDispatch(send);
        assert.equal(won.kind, 'claimed');
        await a.store.requestRevoke({
          runId: ids.run,
          request: { decision: 'revoke', idempotencyKey: revokeKeyOf(n), approvalId: ids.approval },
          authority: m4aAuthorityFor('revoke', ids.run, OWNER_SESSION, OWNER),
        });
        const request = await a.store.getRequest(ids.run);
        assert.ok(request !== null);
        const at = T0 + 2 * MIN + 2;
        clock.time = at;
        // The receiver admitted the send at this place of its order.
        const place = 0x40 + n;
        const terminal = m4aTerminalOf(n, 'created', at, place, {
          envelopeHash: plan.binding.envelopeHash,
        });
        const result = {
          runId: ids.run,
          attemptId: ids.attempt,
          fence: claim.fence,
          sendToken: won.sendToken,
          answer: terminal as unknown as JsonValue,
        };
        const ackAt = (receiverSeq: number) =>
          m4aIssueRevocationAck({
            runId: ids.run,
            approvalId: ids.approval,
            idempotencyKey: revokeKeyOf(n),
            targetEpoch: request.targetEpoch,
            receiverSeq,
            effectiveAt: new Date(at).toISOString(),
          });
        const outcome = (error: unknown) => error;
        if (first === 'admission') {
          // The winner's record of the admission holds the run until the acknowledgement of the same place waits for it.
          const w = await a.waiter();
          const pause = pauseBeforeCommit('recordSendResult', ids.run, w);
          const p = await a.open(pause.hooks);
          pause.at.store = p.store;
          const recording = p.store.recordSendResult(result);
          await reachedBefore(pause.paused, recording, 'the record of the admission');
          const refused = await w.store
            .recordRevocationAck({ ack: ackAt(place) })
            .then(outcome, outcome);
          assert.deepEqual(await recording, { kind: 'recorded', replayed: false });
          // Read after the wait: the receiver cannot have admitted the send after a revocation it had ordered.
          assert.ok(refused instanceof StateConflictError, String(refused));
          assert.match(refused.message, /admission/u);
          assert.equal((await a.store.getRevocation(ids.approval))?.effect, null);
          // A place after the admission is the receiver's order: recorded, and the admitted attempt is left alone.
          const effective = await a.store.recordRevocationAck({ ack: ackAt(place + 1) });
          assert.equal(effective.record.effect?.receiverSeq, place + 1);
          assert.equal((await a.store.getAttempt(ids.attempt))?.outcome, null);
          return;
        }
        // The acknowledgement holds the run until the winner's record of an admission at the same place waits for it.
        const w = await a.waiter();
        const pause = pauseBeforeCommit('recordRevocationAck', ids.run, w);
        const p = await a.open(pause.hooks);
        pause.at.store = p.store;
        const acking = p.store.recordRevocationAck({ ack: ackAt(place) });
        await reachedBefore(pause.paused, acking, 'the acknowledgement');
        assert.deepEqual(await w.store.recordSendResult(result), {
          kind: 'recorded',
          replayed: false,
        });
        assert.equal((await acking).record.effect?.receiverSeq, place);
        // The steps and the look of a success, then the settlement on that admission: refused, the guard held.
        await a.runs.beginStep(claim, 0, { now: at });
        await a.runs.checkpointStep(claim, 0, {
          now: at,
          output: { answer: terminal as unknown as JsonValue },
          undo: [],
        });
        const look = await a.store.recordHeldObservation({
          claim,
          observation: m4aIssueObservation({
            observationId: m4aIds(n).decisionKey,
            runId: ids.run,
            attemptId: ids.attempt,
            purpose: 'verify_apply',
            observedAt: at,
            targetAlias: plan.targetAlias,
            targetEpoch: request.targetEpoch,
            accessRevision: 4,
            destinationRevision: 7,
            slot: 'present_owned',
            ownerAttemptId: ids.attempt,
            unrelatedEntries: 'unchanged',
            noLateWriter: 'proven',
            ledger: 'consistent',
            envelopeHash: plan.binding.envelopeHash,
          }),
        });
        await a.runs.beginStep(claim, 1, { now: at });
        await a.runs.checkpointStep(claim, 1, {
          now: at,
          output: { observationId: look.record.observationId },
          undo: [],
        });
        const settling = await a.store
          .settle({
            claim,
            sendToken: won.sendToken,
            outcome: {
              attemptId: ids.attempt,
              outcome: 'succeeded',
              failure: null,
              uncertainty: null,
              unverified: [],
              verifiedByObservationId: look.record.observationId,
              confirmation: null,
              terminal,
            },
          })
          .then(outcome, outcome);
        assert.ok(settling instanceof StateConflictError, String(settling));
        assert.match(settling.message, /revocation/u);
        const attempt = await a.store.getAttempt(ids.attempt);
        assert.equal(attempt?.outcome, null);
        assert.equal(attempt.release, null);
      });
    }
  });
});

/** The key of the revocation of the n-th run's approval: of its own, in the identities of that run. */
const revokeKeyOf = (n: number): string => m4aTestId(n * 0x100 + 0x0e);

const WRITERS = [
  'recordRequest',
  'recordDecision',
  'requestRevocation',
  'recordRevocationEffect',
  'reserve',
  'recordEvidence',
  'recordOutcome',
  'resolveNoEffect',
  // An observation with the findings a caller gives: only `recordHeldObservation`, sealed by the receiver adapter.
  'recordObservation',
  'registerRun',
  'setRun',
] as const;

const BINDING = M4A_FIXTURES.runs.succeeded.plan.binding;

/** The configuration of the lab target as the server would give it, in `mode`. */
const configOf = (mode: 'disabled' | 'emulator') => ({
  mode,
  targetAlias: 'lab-one',
  targetEpoch: 3,
  admissionGeneration: 2,
  labSetRevision: BINDING.labSetRevision,
  hostPin: BINDING.hostPin,
  accessRevision: BINDING.accessRevision,
  destinationRevision: BINDING.destinationRevision,
  helperDigest: BINDING.helperDigest,
  windowMs: 60 * MIN,
});

/** The stored snapshot the facts below are. */
const EVIDENCE = '0193f5a0-7b3c-7000-8000-0000000004e1';

/** The stored facts of a lab target with an empty slot. */
const FACTS: M4aPlanningFactsSource = {
  facts: () =>
    Promise.resolve({
      evidenceId: EVIDENCE,
      labSet: {
        revision: BINDING.labSetRevision,
        member: {
          targetAlias: 'lab-one',
          targetEpoch: 3,
          hostPin: BINDING.hostPin,
          identity: 'verified',
          tag: 'sw-lab',
          scope: [M4A_SLOT],
        },
      },
      preimage: { slot: 'absent', ownerAttemptId: null, ledger: 'consistent' },
      takenAt: T0 - MIN,
      evidenceExpiresAt: T0 + 45 * MIN,
      clockUncertaintyMs: 0,
    }),
};

describe('the M4a orchestration the product builds (PostgreSQL)', { skip: raceSkip }, () => {
  it('has no record-only writer on a second client built by the factory, and its abandonment closes nothing', async () => {
    await withTwo(async (a, b, clock) => {
      const product = bound({
        database: b.database,
        audit: new AuditService(b.database),
        config: configOf('emulator'),
        facts: FACTS,
        clock: clock.now,
      });
      for (const store of [a.store, product]) {
        for (const writer of WRITERS) {
          assert.equal(writer in store, false, writer);
        }
      }
      const { ids, plan } = await request(a.store, 48);
      clock.time = T0 + MIN;
      await a.store.decide(approve(48, plan.binding.envelopeHash, plan.planHash));
      clock.time = T0 + 2 * MIN;
      const claim = await claimed(a.store, a.runs, T0 + 2 * MIN);
      await a.store.reserveForExecution({ claim, actor: OWNER });
      // The send's own commits stay: an abandonment by the holder writes the abandonment and nothing else.
      clock.time = T0 + 2 * MIN + 1;
      assert.deepEqual(
        await product.abandonDispatch(
          m4aClaimOf(48, T0 + 2 * MIN + 1, {
            fence: claim.fence,
            envelopeHash: plan.binding.envelopeHash,
          }),
        ),
        { kind: 'abandoned' },
      );
      const attempt = await a.store.getAttempt(ids.attempt);
      assert.equal(attempt?.dispatch?.kind, 'abandoned');
      assert.equal(attempt.outcome, null);
      assert.equal(attempt.release, null);
      assert.equal((await a.runs.getRun(ids.run))?.state, 'running');
    });
  });

  it('plans a request with the registered workflow in the emulator build, and writes nothing in the disabled one', async () => {
    await withTwo(async (a, b, clock) => {
      const audit = new AuditService(b.database);
      const disabled = bound({
        database: b.database,
        audit,
        config: configOf('disabled'),
        facts: FACTS,
        clock: clock.now,
      });
      const key = m4aIds(50).key;
      const before = (await a.audit()).length;
      await assert.rejects(
        disabled.requestRun({
          request: { idempotencyKey: key },
          ids: m4aRunIdsOf(50),
          authority: m4aAuthorityFor('request', key, REQUESTER_SESSION, REQUESTER),
        }),
        (error: unknown) => error instanceof M4aRefusedError && error.code === 'm4a_disabled',
      );
      assert.equal(await a.runs.getRun(m4aIds(50).run), null);
      assert.equal(await a.store.findRequest(key), null);
      assert.equal((await a.audit()).length, before);

      const emulator = bound({
        database: b.database,
        audit,
        config: configOf('emulator'),
        facts: FACTS,
        clock: clock.now,
      });
      const written = await emulator.requestRun({
        request: { idempotencyKey: key },
        ids: m4aRunIdsOf(50),
        authority: m4aAuthorityFor('request', key, REQUESTER_SESSION, REQUESTER),
      });
      assert.equal(written.run.workflowKey, M4A_WORKFLOW_KEYS.apply);
      assert.equal(written.run.state, 'awaiting_approval');
      assert.equal(written.request.plan.planHash, written.run.planHash);
      assert.ok(written.run.plan.locks.length > 0);
      assert.equal(written.request.plan.binding.runId, m4aIds(50).run);
      assert.equal(written.request.plan.binding.evidenceId, EVIDENCE);
    });
  });
});

describe('the M4a orchestration and its audit (PostgreSQL)', { skip }, () => {
  it('commits no cancel on an audit number that names no event it wrote', async () => {
    const clock = new FakeClock(T0);
    const a = await make({ clock: clock.now, planner: m4aTestPlanner() });
    try {
      await a.sessions.put(m4aSessionRow(OWNER_SESSION, OWNER));
      await a.sessions.put(m4aSessionRow(REQUESTER_SESSION, REQUESTER));
      for (const [n, ahead] of [
        [52, 0n],
        [53, 1n],
      ] as const) {
        const { ids } = await request(a.store, n);
        const before = await a.audit();
        const silent = new StandOrchestration(
          a.database,
          new SilentAudit(a.database, ahead),
          m4aTestPlanner(),
          { clock: clock.now },
        );
        await assert.rejects(silent.cancel(cancelOf(n)), StoreError);
        assert.equal((await a.runs.getRun(ids.run))?.state, 'awaiting_approval');
        assert.equal((await a.runs.getRun(ids.run))?.cancelRequestedAt, null);
        assert.deepEqual(await a.audit(), before);
        // The same cancel through the strict auditor commits, with its event.
        assert.equal((await a.store.cancel(cancelOf(n))).kind, 'cancelled');
        assert.equal((await a.audit()).length, before.length + 1);
      }
    } finally {
      await a.close?.();
    }
  });
});

// Slice 4c.2, without a database: how the store tells the end of a transaction, which a hold of the installation is let
// go on (`orchestrate`), or kept for good.
describe('the end of an M4a transaction, as the process can tell it', () => {
  it('is known when it committed or failed before its COMMIT was asked for, and unknown after', async () => {
    const ends: M4aTransactionEnd[] = [];
    const end = (value: M4aTransactionEnd): void => {
      ends.push(value);
    };
    assert.equal(
      await m4aTrackEnd((committing) => {
        committing();
        return Promise.resolve(1);
      }, end),
      1,
    );
    // No connection, or a fault in the body or the hook before the commit: no COMMIT was asked for.
    await assert.rejects(
      m4aTrackEnd(() => Promise.reject(new Error('no connection')), end),
      /no connection/u,
    );
    await assert.rejects(
      m4aTrackEnd(async () => {
        await Promise.resolve();
        throw new Error('a fault in the body');
      }, end),
      /a fault in the body/u,
    );
    // The client failed after the COMMIT was asked for: whether it was applied is not known.
    await assert.rejects(
      m4aTrackEnd(async (committing) => {
        committing();
        await Promise.resolve();
        throw new Error('the connection was lost at the COMMIT');
      }, end),
      /lost at the COMMIT/u,
    );
    assert.deepEqual(ends, ['committed', 'rolled_back', 'rolled_back', 'unknown']);
  });
});
