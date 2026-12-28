// The three M4a commands over PostgreSQL, through the whole application (ADR 0057, Delivery PR 5b): the product's
// orchestration with the server's planner, the emulator of the receiver behind the test composition of the commands
// (`m4a-commands.test.support.ts`), real sign-ins and sessions. Every value is synthetic and no host is contacted. The
// runs and their IDs are the server's own (UUIDv7); the idempotency keys of this file are numbered from
// `3 * M4A_SHARED_RUNS` up, past the shared contracts', the executor's and the reads' ranges.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import {
  ApiErrorSchema,
  M4A_SLOT,
  M4aErrorSchema,
  M4aRunViewSchema,
  type M4aRunView,
} from '@swellwright/contracts';
import type { Database, Prisma } from '@swellwright/db';
import type { M4aInstallationHold, M4aRunPlanner } from '@swellwright/engine';
import { m4aIssueAuthority } from '@swellwright/engine/m4a-authority-issuer';
import { M4A_SHARED_RUNS, m4aIds } from '@swellwright/engine/testing';
import { m4aRunPlanner, type M4aPlanningFacts } from '@swellwright/steps';
import { M4A_EMULATOR_DEFAULTS, createM4aEmulator } from '@swellwright/steps/emulator';

import { AuditService } from '../audit/audit.service.js';
import { PrismaRunStore, RUN_LOCK_NAMESPACE } from '../engine/prisma-run-store.js';
import {
  type Client,
  type Instance,
  createOwner,
  createUser,
  databaseUrl,
  errorCode,
  overlapSkip,
  signInAs,
  start,
  stepUpAgain,
  stop,
} from '../test-support.js';
import { m4aTestCommands } from './m4a-commands.test.support.js';
import type { M4aInstallation } from './m4a-execution-facts.js';
import { createM4aExecution, m4aResetExecutionForTests } from './m4a-executor.js';
import type { M4aCommandPort } from './m4a-http-commands.js';
import {
  PrismaM4aOrchestrationStore,
  type PrismaM4aOrchestrationOptions,
} from './prisma-m4a-orchestration.js';
import { M4A_KEY_LOCK_NAMESPACE } from './prisma-m4a-store.js';

const skip = databaseUrl === undefined ? 'no PostgreSQL test database is configured' : false;

const SEC = 1000;
const MIN = 60 * SEC;
const D = M4A_EMULATOR_DEFAULTS;
const T0 = D.startAt;
const EVIDENCE = '0193f5a0-7b3c-7000-8000-0000000035e1';

/** The n-th idempotency key of this file. */
const keyOf = (n: number): string => {
  assert.ok(Number.isSafeInteger(n) && n >= 0 && n < M4A_SHARED_RUNS, `key ${String(n)}`);
  return m4aIds(3 * M4A_SHARED_RUNS + n).key;
};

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

/** The product's orchestration with the server's planner (the constructor is protected, only a subclass passes one). */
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

/** The orchestration, the executor's composition and the port of the commands over the database of an instance. */
function standOn(database: Database) {
  const emulator = createM4aEmulator();
  const clock = (): number => emulator.clock.now();
  // The stored planning snapshot: a test may replace it (the look of a slot after a run of its own).
  const snapshot = { value: snapshotOf() };
  const evidence = { facts: () => Promise.resolve(structuredClone(snapshot.value)) };
  const planner = m4aRunPlanner(CONFIG, evidence);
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
  const store = new StandOrchestration(database, planner, { clock, installation: hold });
  const runs = new PrismaRunStore(database.client, { clock });
  const execution = createM4aExecution({
    receiver: emulator.port,
    store,
    runs,
    installation,
    evidence,
    clock,
    renewIntervalMs: 3 * MIN,
    heartbeat: false,
  });
  assert.ok(execution !== null);
  const commands = m4aTestCommands({
    store,
    advanceRevoke: (runId) => execution.advanceRevoke(runId),
  });
  return { emulator, clock, store, execution, commands, snapshot };
}
type Stand = ReturnType<typeof standOn>;

/** The rows the commands write: a refused or repeated command changes none of them. */
async function counts(database: Database): Promise<{
  readonly runs: number;
  readonly events: number;
  readonly requests: number;
  readonly decisions: number;
  readonly revocations: number;
  readonly audit: number;
}> {
  const c = database.client;
  return {
    runs: await c.run.count(),
    events: await c.runEvent.count(),
    requests: await c.m4aRequest.count(),
    decisions: await c.m4aDecision.count(),
    revocations: await c.m4aRevocation.count(),
    audit: await c.auditEvent.count({ where: { action: { startsWith: 'm4a.' } } }),
  };
}

/**
 * Holds the advisory lock `(namespace, hashtext(name))` from a connection of its own while `race` starts, waits until
 * a request of the application waits for exactly that lock, then runs `inside` under it (a change that commits first)
 * and lets go. Returns what `race` resolved to. A barrier without sleeps on the outcome: only on the wait itself.
 */
async function raceBehindLock<T>(
  instance: Instance,
  namespace: number,
  name: string,
  inside: (tx: Prisma.TransactionClient) => Promise<void>,
  race: () => Promise<T>,
): Promise<T> {
  const barrier = await instance.isolated.openActor(1);
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held: (tx: Prisma.TransactionClient) => void = () => undefined;
  const holding = new Promise<Prisma.TransactionClient>((resolve) => {
    held = resolve;
  });
  try {
    const holder = barrier.client.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${namespace}::int, hashtext(${name}))`;
        held(tx);
        await released;
        await inside(tx);
      },
      { maxWait: 10_000, timeout: 60_000 },
    );
    const holderTx = await Promise.race([holding, holder.then(() => holding)]);
    const raced = race();
    void raced.catch(() => undefined);
    const [self] = await holderTx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    const deadline = Date.now() + 20_000;
    for (;;) {
      const [row] = await holderTx.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n
          FROM pg_locks l
         WHERE l.locktype = 'advisory'
           AND NOT l.granted
           AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
           AND l.classid::bigint = ${namespace}::bigint
           AND l.objid::bigint = (hashtext(${name})::bigint & 4294967295)
           AND l.objsubid = 2
           AND ${self?.pid ?? -1}::int = ANY(pg_blocking_pids(l.pid))`;
      if ((row?.n ?? 0) > 0) {
        break;
      }
      if (Date.now() > deadline) {
        release();
        await holder;
        throw new Error(`nothing waited for the lock of ${name}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    release();
    await holder;
    return await raced;
  } finally {
    release();
    await barrier.close();
  }
}

/** An application whose commands are carried out by the test composition over its own database, and two owners. */
interface Booted {
  readonly instance: Instance;
  readonly t: Stand;
  readonly owner: Client;
  readonly ownerSecret: string;
  readonly other: Client;
  readonly ownerId: string;
}

async function bootCommands(): Promise<Booted> {
  const holder: { t?: Stand } = {};
  const port: M4aCommandPort = {
    execute: (command) => {
      assert.ok(holder.t !== undefined);
      return holder.t.commands.execute(command);
    },
  };
  const instance = await start(
    {},
    {
      engine: { tuning: { autostart: false }, m4aCommands: port },
      clock: () => holder.t?.clock() ?? T0,
    },
  );
  const { secret: ownerSecret } = await createOwner(instance);
  const owner = await signInAs(instance, 'owner', ownerSecret);
  const second = await createUser(instance, 'second-owner', 'owner');
  const other = await signInAs(instance, 'second-owner', second.secret);
  const ownerId = (
    await instance.isolated.database.client.user.findUniqueOrThrow({ where: { username: 'owner' } })
  ).id;
  holder.t = standOn(instance.isolated.database);
  return { instance, t: holder.t, owner, ownerSecret, other, ownerId };
}

async function shutCommands(booted: Booted | undefined): Promise<void> {
  try {
    await booted?.t.execution.close();
  } finally {
    // One composition of the executor per process: the next suite composes its own.
    m4aResetExecutionForTests();
    if (booted !== undefined) {
      await stop(booted.instance);
    }
  }
}

/** A new run of the key `n` (201), after which the store's clock moves on. */
async function createdBy(booted: Booted, client: Client, n: number): Promise<M4aRunView> {
  const reply = await client.post('/runs/m4a', { idempotencyKey: keyOf(n) });
  assert.equal(reply.status, 201, JSON.stringify(reply.body));
  // What follows (a decision, a repeat) comes later on the store's clock.
  booted.t.emulator.clock.advance(SEC);
  return M4aRunViewSchema.parse(reply.body);
}

describe('the M4a rollback command over PostgreSQL, after a run that succeeded', { skip }, () => {
  // An instance of its own: the marker of the run it carries out holds the slot, which no other test may meet.
  let booted: Booted | undefined;
  before(async () => {
    booted = await bootCommands();
  });
  after(async () => {
    await shutCommands(booted);
  });

  it('rolls back the attempt of the run of the path once, and through another run writes nothing', async () => {
    assert.ok(booted !== undefined);
    const { instance, t, owner, ownerSecret } = booted;
    const database = instance.isolated.database;
    // B first, while the slot is free: its attempt never runs.
    const b = await createdBy(booted, owner, 30);
    const a = await createdBy(booted, owner, 31);
    await stepUpAgain(instance, owner, ownerSecret);
    const approved = await owner.post(`/runs/${a.id}/decisions`, {
      decision: 'approve',
      idempotencyKey: keyOf(32),
      planHash: a.plan.planHash,
      envelopeHash: a.plan.binding.envelopeHash,
      confirmSelfApproval: true,
    });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    t.emulator.clock.advance(SEC);
    // The send takes a second of the control plane's clock (one clock for the application, the store and the
    // emulator), so the look after it is a new one: the executor takes as the effect only a look later than the send,
    // and with a clock that stood still it would answer `lost` (`verification_unavailable`).
    t.emulator.planDeliveries({
      pauseAfterAdmission: (emulator) => {
        emulator.clock.advance(SEC);
      },
    });
    // Carried out against the emulator as the worker does: the only approved run of this instance.
    const outcome = await t.execution.tryRunM4a(
      { workerId: 'm4a-commands-pg', leaseMs: 10 * MIN },
      { signal: new AbortController().signal, call: (work) => work() },
    );
    assert.deepEqual(outcome, { kind: 'succeeded', runId: a.id });
    t.emulator.clock.advance(SEC);
    // The look of the slot the planner reads now: the marker of A's attempt.
    t.snapshot.value = {
      ...snapshotOf(),
      preimage: {
        slot: 'present_owned',
        ownerAttemptId: a.plan.binding.attemptId,
        ledger: 'consistent',
      },
      takenAt: t.clock(),
    };
    const rollback = { idempotencyKey: keyOf(33), sourceAttemptId: a.plan.binding.attemptId };

    // The attempt of A, through B: refused under the locks, before anything is written.
    const before = await counts(database);
    const wrong = await owner.post(`/runs/${b.id}/rollback`, rollback);
    assert.equal(wrong.status, 409, JSON.stringify(wrong.body));
    assert.deepEqual(M4aErrorSchema.parse(wrong.body).error.code, 'm4a_rollback_unavailable');
    assert.deepEqual(M4aErrorSchema.parse(wrong.body).error.details, {
      reason: 'source_not_succeeded',
    });
    // Through a run that does not exist: the same, and nothing written.
    const none = await owner.post('/runs/0193f5a0-7b3c-7000-8000-0000000035ff/rollback', rollback);
    assert.equal(none.status, 409, JSON.stringify(none.body));
    assert.deepEqual(await counts(database), before);

    // Through A: a new rollback run (201), then the same key again (200, the same run, nothing written).
    const first = await owner.post(`/runs/${a.id}/rollback`, rollback);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const view = M4aRunViewSchema.parse(first.body);
    assert.equal(view.direction, 'rollback');
    assert.notEqual(view.id, a.id);
    const written = await counts(database);
    assert.equal(written.runs, before.runs + 1);
    assert.equal(written.requests, before.requests + 1);
    const again = await owner.post(`/runs/${a.id}/rollback`, rollback);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(M4aRunViewSchema.parse(again.body).id, view.id);
    // A repeat of that key through another run is refused too: the run of the path is checked before a replay.
    const elsewhere = await owner.post(`/runs/${b.id}/rollback`, rollback);
    assert.equal(elsewhere.status, 409, JSON.stringify(elsewhere.body));
    assert.equal(M4aErrorSchema.parse(elsewhere.body).error.code, 'm4a_rollback_unavailable');
    assert.ok(!JSON.stringify(elsewhere.body).includes(view.id));
    assert.deepEqual(await counts(database), written);
    // The apply run shows its rollback.
    const shown = await owner.get(`/runs/${a.id}`);
    assert.equal(shown.status, 200, JSON.stringify(shown.body));
    assert.equal(M4aRunViewSchema.parse(shown.body).rollbackRunId, view.id);
  });
});

describe('the M4a commands over PostgreSQL', { skip }, () => {
  let booted: Booted | undefined;
  let instance: Instance;
  let owner: Client;
  let ownerSecret = '';
  let other: Client;
  let ownerId = '';

  before(async () => {
    booted = await bootCommands();
    ({ instance, owner, ownerSecret, other, ownerId } = booted);
  });

  after(async () => {
    await shutCommands(booted);
  });

  const created = (client: Client, n: number): Promise<M4aRunView> => {
    assert.ok(booted !== undefined);
    return createdBy(booted, client, n);
  };

  it('asks for a run once per key: 201, then 200 with the same run, one record and one audit entry', async () => {
    const database = instance.isolated.database;
    const first = await created(owner, 1);
    assert.equal(first.state, 'awaiting_approval');
    assert.equal(first.mode, 'emulator');
    assert.equal(first.direction, 'apply');
    const after = await counts(database);
    const again = await owner.post('/runs/m4a', { idempotencyKey: keyOf(1) });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(M4aRunViewSchema.parse(again.body).id, first.id);
    assert.deepEqual(await counts(database), after);
    // The same key from another owner is another request: refused, and nothing of the first is shown.
    const theirs = await other.post('/runs/m4a', { idempotencyKey: keyOf(1) });
    assert.equal(theirs.status, 409);
    assert.equal(M4aErrorSchema.parse(theirs.body).error.code, 'm4a_idempotency_mismatch');
    assert.ok(!JSON.stringify(theirs.body).includes(first.id));
    assert.deepEqual(await counts(database), after);
  });

  it(
    'writes one run for two requests of one key at the same time',
    { skip: overlapSkip },
    async () => {
      const database = instance.isolated.database;
      const before = await counts(database);
      const [a, b] = await Promise.all([
        owner.post('/runs/m4a', { idempotencyKey: keyOf(2) }),
        owner.post('/runs/m4a', { idempotencyKey: keyOf(2) }),
      ]);
      assert.deepEqual([a.status, b.status].sort(), [200, 201]);
      assert.equal(M4aRunViewSchema.parse(a.body).id, M4aRunViewSchema.parse(b.body).id);
      const now = await counts(database);
      assert.equal(now.runs, before.runs + 1);
      assert.equal(now.requests, before.requests + 1);
      assert.equal(now.audit, before.audit + 1);
    },
  );

  it('approves with a fresh code, rejects without one, and replays a decision without writing', async () => {
    const database = instance.isolated.database;
    const run = await created(owner, 3);
    const approve = {
      decision: 'approve',
      idempotencyKey: keyOf(4),
      planHash: run.plan.planHash,
      envelopeHash: run.plan.binding.envelopeHash,
      confirmSelfApproval: true,
    };
    await stepUpAgain(instance, owner, ownerSecret);
    const approved = await owner.post(`/runs/${run.id}/decisions`, approve);
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    const view = M4aRunViewSchema.parse(approved.body);
    assert.equal(view.approval?.state, 'approved');
    assert.equal(view.approval.stepUp, true);
    assert.equal(view.approval.selfApproval, true);
    const after = await counts(database);
    const again = await owner.post(`/runs/${run.id}/decisions`, approve);
    assert.equal(again.status, 200);
    assert.deepEqual(await counts(database), after);

    // A rejection needs no code; a revocation is pending until the receiver orders it, and the answer shows what was
    // committed, never that it took effect on its own.
    const second = await created(owner, 5);
    const rejected = await owner.post(`/runs/${second.id}/decisions`, {
      decision: 'reject',
      idempotencyKey: keyOf(6),
      planHash: second.plan.planHash,
    });
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    assert.equal(M4aRunViewSchema.parse(rejected.body).approval?.state, 'rejected');
    const revoked = await owner.post(`/runs/${run.id}/decisions`, {
      decision: 'revoke',
      idempotencyKey: keyOf(7),
      approvalId: view.approval.id,
    });
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    const revocation = M4aRunViewSchema.parse(revoked.body).approval?.revocation;
    assert.ok(revocation !== null && revocation !== undefined);
    const stored = await database.client.m4aRevocation.findFirst({ where: { runId: run.id } });
    assert.ok(stored !== null);
    const effect = await database.client.m4aRevocationEffect.findFirst({
      where: { runId: run.id },
    });
    assert.equal(revocation.state, effect === null ? 'pending' : 'effective');
  });

  it(
    'checks the session again under the lock of the run, a repeat included',
    { skip: overlapSkip },
    async () => {
      const database = instance.isolated.database;
      const run = await created(owner, 12);
      const reject = {
        decision: 'reject',
        idempotencyKey: keyOf(13),
        planHash: run.plan.planHash,
      };
      const setRole = (role: 'owner' | 'operator') => (tx: Prisma.TransactionClient) =>
        tx.user.update({ where: { id: ownerId }, data: { role } }).then(() => undefined);
      try {
        // The role changes while the decision waits for the lock of the run: refused, nothing written.
        const before = await counts(database);
        const refused = await raceBehindLock(
          instance,
          RUN_LOCK_NAMESPACE,
          run.id,
          setRole('operator'),
          () => owner.post(`/runs/${run.id}/decisions`, reject),
        );
        assert.equal(refused.status, 403, JSON.stringify(refused.body));
        assert.equal(errorCode(refused), 'forbidden');
        assert.deepEqual(await counts(database), before);
        await setRole('owner')(database.client);
        // Written; then the same decision again, while the role changes: not replayed.
        assert.equal((await owner.post(`/runs/${run.id}/decisions`, reject)).status, 200);
        const written = await counts(database);
        const repeat = await raceBehindLock(
          instance,
          RUN_LOCK_NAMESPACE,
          run.id,
          setRole('operator'),
          () => owner.post(`/runs/${run.id}/decisions`, reject),
        );
        assert.equal(repeat.status, 403, JSON.stringify(repeat.body));
        assert.deepEqual(await counts(database), written);
      } finally {
        await database.client.user.update({ where: { id: ownerId }, data: { role: 'owner' } });
      }

      // The step-up ends while an approval waits: refused as one that needs a fresh code.
      const next = await created(owner, 14);
      await stepUpAgain(instance, owner, ownerSecret);
      const before = await counts(database);
      const stale = await raceBehindLock(
        instance,
        RUN_LOCK_NAMESPACE,
        next.id,
        (tx) =>
          tx.session
            .updateMany({ where: { userId: ownerId }, data: { elevatedUntil: null } })
            .then(() => undefined),
        () =>
          owner.post(`/runs/${next.id}/decisions`, {
            decision: 'approve',
            idempotencyKey: keyOf(15),
            planHash: next.plan.planHash,
            envelopeHash: next.plan.binding.envelopeHash,
            confirmSelfApproval: true,
          }),
      );
      assert.equal(stale.status, 403, JSON.stringify(stale.body));
      assert.equal(errorCode(stale), 'step_up_required');
      assert.deepEqual(await counts(database), before);

      // The credential epoch of the user moves on while a rejection waits: the session is not the one it was.
      const { credentialEpoch } = await database.client.user.findUniqueOrThrow({
        where: { id: ownerId },
        select: { credentialEpoch: true },
      });
      try {
        const moved = await raceBehindLock(
          instance,
          RUN_LOCK_NAMESPACE,
          next.id,
          (tx) =>
            tx.user
              .update({ where: { id: ownerId }, data: { credentialEpoch: credentialEpoch + 1n } })
              .then(() => undefined),
          () =>
            owner.post(`/runs/${next.id}/decisions`, {
              decision: 'reject',
              idempotencyKey: keyOf(17),
              planHash: next.plan.planHash,
            }),
        );
        assert.equal(moved.status, 401, JSON.stringify(moved.body));
        assert.equal(errorCode(moved), 'unauthorized');
        assert.deepEqual(await counts(database), before);
      } finally {
        await database.client.user.update({ where: { id: ownerId }, data: { credentialEpoch } });
      }

      // A repeat of a request for a run, while the session ends behind the lock of its key: refused, not replayed.
      const known = new Set(
        (
          await database.client.session.findMany({
            where: { userId: ownerId },
            select: { id: true },
          })
        ).map((row) => row.id),
      );
      const ended = await signInAs(instance, 'owner', ownerSecret);
      // Exactly the session this sign-in made: the one that was not there before it.
      const made = (
        await database.client.session.findMany({ where: { userId: ownerId }, select: { id: true } })
      ).filter((row) => !known.has(row.id));
      assert.equal(made.length, 1);
      const endedId = (made[0] as { id: string }).id;
      await created(ended, 16);
      const replayed = await counts(database);
      const gone = await raceBehindLock(
        instance,
        M4A_KEY_LOCK_NAMESPACE,
        keyOf(16),
        async (tx) => {
          await tx.session.update({
            where: { id: endedId },
            data: { expiresAt: new Date(0), absoluteExpiresAt: new Date(0) },
          });
        },
        () => ended.post('/runs/m4a', { idempotencyKey: keyOf(16) }),
      );
      assert.equal(gone.status, 401, JSON.stringify(gone.body));
      assert.equal(ApiErrorSchema.parse(gone.body).error.code, 'unauthorized');
      assert.deepEqual(await counts(database), replayed);
    },
  );

  it('refuses an unconfirmed self-approval and the revocation of an approval not granted yet, writing nothing', async () => {
    const database = instance.isolated.database;
    const run = await created(owner, 40);
    await stepUpAgain(instance, owner, ownerSecret);
    const before = await counts(database);
    // The owner's own request, approved without the confirmation or with it false: 400, told which field to send.
    for (const [key, confirm] of [
      [41, undefined],
      [42, false],
    ] as const) {
      const reply = await owner.post(`/runs/${run.id}/decisions`, {
        decision: 'approve',
        idempotencyKey: keyOf(key),
        planHash: run.plan.planHash,
        envelopeHash: run.plan.binding.envelopeHash,
        ...(confirm === undefined ? {} : { confirmSelfApproval: confirm }),
      });
      assert.equal(reply.status, 400, JSON.stringify(reply.body));
      const { error } = M4aErrorSchema.parse(reply.body);
      assert.equal(error.code, 'm4a_self_approval_unconfirmed');
      assert.match(error.message, /confirmSelfApproval/u);
    }
    assert.deepEqual(await counts(database), before);
    // The run's own approval, not granted yet: a state that cannot be revoked (409), not an approval it does not have.
    const approvalId = run.approval?.id;
    assert.ok(approvalId !== undefined);
    const early = await owner.post(`/runs/${run.id}/decisions`, {
      decision: 'revoke',
      idempotencyKey: keyOf(43),
      approvalId,
    });
    assert.equal(early.status, 409, JSON.stringify(early.body));
    assert.equal(errorCode(early), 'conflict');
    // An approval that is not the run's at all is still none (404).
    const unknown = await owner.post(`/runs/${run.id}/decisions`, {
      decision: 'revoke',
      idempotencyKey: keyOf(44),
      approvalId: '0193f5a0-7b3c-7000-8000-0000000035fe',
    });
    assert.equal(unknown.status, 404, JSON.stringify(unknown.body));
    assert.equal(errorCode(unknown), 'not_found');
    assert.deepEqual(await counts(database), before);
    const shown = M4aRunViewSchema.parse((await owner.get(`/runs/${run.id}`)).body);
    assert.equal(shown.state, 'awaiting_approval');
    assert.equal(shown.approval?.revocation ?? null, null);
  });

  it('replays a pending revocation without asking the receiver again, even once the receiver answers', async () => {
    assert.ok(booted !== undefined);
    const { t } = booted;
    const database = instance.isolated.database;
    const run = await created(owner, 45);
    await stepUpAgain(instance, owner, ownerSecret);
    const approved = await owner.post(`/runs/${run.id}/decisions`, {
      decision: 'approve',
      idempotencyKey: keyOf(46),
      planHash: run.plan.planHash,
      envelopeHash: run.plan.binding.envelopeHash,
      confirmSelfApproval: true,
    });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    const approvalId = M4aRunViewSchema.parse(approved.body).approval?.id;
    assert.ok(approvalId !== undefined);
    // The receiver cannot be reached for the first pass: the revocation is recorded, and stays pending.
    t.emulator.planRevocations('transport_error');
    const revoke = { decision: 'revoke', idempotencyKey: keyOf(47), approvalId };
    const first = await owner.post(`/runs/${run.id}/decisions`, revoke);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(M4aRunViewSchema.parse(first.body).approval?.revocation?.state, 'pending');
    // The receiver answers again (the planned fault is used up); the same request is a replay of what was recorded,
    // not a way to drive the receiver: nobody is asked, and nothing is written, not an event, not an audit entry.
    const asked = t.emulator.revocationsAsked();
    const written = await counts(database);
    const again = await owner.post(`/runs/${run.id}/decisions`, revoke);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(M4aRunViewSchema.parse(again.body).approval?.revocation?.state, 'pending');
    assert.equal(t.emulator.revocationsAsked(), asked);
    assert.deepEqual(await counts(database), written);
    assert.equal(await database.client.m4aRevocationEffect.count({ where: { runId: run.id } }), 0);
  });
});

describe(
  'the M4a resolution of a lost attempt over PostgreSQL, through the command',
  { skip },
  () => {
    // An instance of its own: the lost attempt holds the slot until it is resolved, which no other test may meet.
    let booted: Booted | undefined;
    before(async () => {
      booted = await bootCommands();
    });
    after(async () => {
      await shutCommands(booted);
    });

    it('refuses before evidence writing nothing, then releases the guard on prepared evidence and replays', async () => {
      assert.ok(booted !== undefined);
      const { instance, t, ownerSecret, ownerId } = booted;
      const database = instance.isolated.database;
      // A sign-in of its own, so that the session the evidence is gathered under is exactly this client's.
      const known = new Set(
        (
          await database.client.session.findMany({
            where: { userId: ownerId },
            select: { id: true },
          })
        ).map((row) => row.id),
      );
      const owner = await signInAs(instance, 'owner', ownerSecret);
      const [session, ...more] = (
        await database.client.session.findMany({
          where: { userId: ownerId },
          select: { id: true, credentialEpoch: true },
        })
      ).filter((row) => !known.has(row.id));
      assert.ok(session !== undefined);
      assert.deepEqual(more, []);

      const run = await createdBy(booted, owner, 50);
      await stepUpAgain(instance, owner, ownerSecret);
      const approved = await owner.post(`/runs/${run.id}/decisions`, {
        decision: 'approve',
        idempotencyKey: keyOf(51),
        planHash: run.plan.planHash,
        envelopeHash: run.plan.binding.envelopeHash,
        confirmSelfApproval: true,
      });
      assert.equal(approved.status, 200, JSON.stringify(approved.body));
      const approvalId = M4aRunViewSchema.parse(approved.body).approval?.id;
      assert.ok(approvalId !== undefined);
      t.emulator.clock.advance(SEC);
      // The send is held by the receiver and its answer never comes: the attempt is lost, and its guard is held.
      t.emulator.planDeliveries({ delivery: 'held' });
      assert.deepEqual(
        await t.execution.tryRunM4a(
          { workerId: 'm4a-commands-pg', leaseMs: 10 * MIN },
          { signal: new AbortController().signal, call: (work) => work() },
        ),
        { kind: 'awaiting_input', runId: run.id, reason: 'm4a_attempt_lost' },
      );
      const attemptId = run.plan.binding.attemptId;
      const held = async () => {
        const attempt = await t.store.getAttempt(attemptId);
        assert.ok(attempt !== null);
        assert.equal(attempt.outcome?.outcome, 'lost');
        return attempt;
      };
      assert.equal((await held()).release, null);
      const [queued] = t.emulator.pending();
      assert.ok(queued !== undefined);

      // Before any evidence: refused under the locks, and nothing is written.
      await stepUpAgain(instance, owner, ownerSecret);
      const before = await counts(database);
      const early = await owner.post(`/runs/${run.id}/decisions`, {
        decision: 'resolve_no_effect',
        idempotencyKey: keyOf(52),
        attemptId,
        evidenceId: '0193f5a0-7b3c-7000-8000-0000000035fd',
      });
      assert.equal(early.status, 409, JSON.stringify(early.body));
      const refusal = M4aErrorSchema.parse(early.body).error;
      assert.equal(refusal.code, 'm4a_resolution_refused');
      assert.deepEqual(refusal.details, { reason: 'evidence_insufficient', attemptId });
      assert.deepEqual(await counts(database), before);
      assert.equal((await held()).resolution, null);
      assert.equal((await held()).release, null);

      // The approval is revoked and the held send arrives after it: the receiver refuses it for good and records that.
      const revoked = await owner.post(`/runs/${run.id}/decisions`, {
        decision: 'revoke',
        idempotencyKey: keyOf(53),
        approvalId,
      });
      assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
      assert.equal(M4aRunViewSchema.parse(revoked.body).approval?.revocation?.state, 'effective');
      assert.equal(t.emulator.deliver(queued.id)?.kind, 'refused');
      assert.equal(t.emulator.mutations().total, 0);
      t.emulator.clock.advance(SEC);
      // The evidence is gathered outside the command (the POST only names it), under this client's session.
      const prepared = await t.execution.prepareNoEffect(
        run.id,
        m4aIssueAuthority({
          sessionId: session.id,
          userId: ownerId,
          sessionEpoch: session.credentialEpoch.toString(),
          operation: 'resolve',
          subject: run.id,
          context: null,
        }),
      );
      assert.ok(prepared.kind === 'prepared', JSON.stringify(prepared));
      assert.equal(prepared.attemptId, attemptId);
      assert.equal((await held()).release, null);

      // The resolution: the guard is released, the attempt stays lost, the run waits for its owner.
      await stepUpAgain(instance, owner, ownerSecret);
      const resolve = {
        decision: 'resolve_no_effect',
        idempotencyKey: keyOf(54),
        attemptId,
        evidenceId: prepared.evidenceId,
      };
      const resolved = await owner.post(`/runs/${run.id}/decisions`, resolve);
      assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
      const attempt = await held();
      assert.equal(attempt.resolution?.kind, 'proven_no_effect');
      assert.notEqual(attempt.release, null);
      assert.equal(M4aRunViewSchema.parse(resolved.body).state, 'awaiting_input');
      // The same resolution again: the recorded one, and nothing more is written, not even an audit entry.
      const written = await counts(database);
      const again = await owner.post(`/runs/${run.id}/decisions`, resolve);
      assert.equal(again.status, 200, JSON.stringify(again.body));
      assert.deepEqual(await counts(database), written);
      assert.deepEqual((await held()).release, attempt.release);
    });
  },
);

describe('the M4a commands in the product, over PostgreSQL', { skip }, () => {
  let instance: Instance;
  let owner: Client;

  before(async () => {
    instance = await start();
    const { secret } = await createOwner(instance);
    owner = await signInAs(instance, 'owner', secret);
  });

  after(async () => {
    await stop(instance);
  });

  it('answers m4a_disabled and writes nothing, not even an audit entry', async () => {
    const database = instance.isolated.database;
    const before = await counts(database);
    const reply = await owner.post('/runs/m4a', { idempotencyKey: keyOf(100) });
    assert.equal(reply.status, 503, JSON.stringify(reply.body));
    assert.equal(M4aErrorSchema.parse(reply.body).error.code, 'm4a_disabled');
    assert.deepEqual(await counts(database), before);
  });
});
