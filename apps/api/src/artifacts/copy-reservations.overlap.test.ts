import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { type Database } from '@swellwright/db';
import { type ApplicationFixture } from '@swellwright/db/testing';

import { AuditService } from '../audit/audit.service.js';
import { until } from '../commands/commands-test-support.js';
import { createApiFixture, overlapSkip, runtimeFixtures } from '../test-support.js';
import {
  ArtifactCopyReservations,
  type CopyBinding,
  type CopyReservationHooks,
} from './copy-reservations.js';
import {
  actor,
  counts,
  footprint,
  meta,
  refused,
  request,
  type Seed,
  seed,
  StandStore,
  rawInsert,
  freshSeq,
} from './copy-reservations.test.support.js';
import { reservationBindingDigest } from './copy-reservations.js';
import { SERVERS_LOCK_KEY } from '../servers/locks.js';

/**
 * What a single-connection stand cannot show: real overlap of several PostgreSQL backends, the restricted runtime
 * login, and writers that die. They run where the CI has a PostgreSQL service with separate owner and runtime logins
 * (`SW_TEST_RUNTIME_ACL_DATABASE_URL`, `SW_TEST_RUNTIME_DATABASE_URL`).
 */
const skip: string | false = !runtimeFixtures
  ? 'requires explicit owner/runtime URLs for PostgreSQL 17'
  : overlapSkip;

function gate() {
  const arrived = Promise.withResolvers<undefined>();
  const open = Promise.withResolvers<undefined>();
  return {
    arrived: arrived.promise,
    arrive: () => {
      arrived.resolve(undefined);
    },
    wait: open.promise,
    release: () => {
      open.resolve(undefined);
    },
  };
}

const permissionDenied = (error: unknown): boolean =>
  /permission denied|42501/iu.test(
    `${(error as Error).message} ${JSON.stringify((error as { meta?: unknown }).meta ?? {})}`,
  );

describe(
  'copy intent store with overlapping PostgreSQL backends',
  { skip, timeout: 90_000 },
  () => {
    let fixture: ApplicationFixture;
    let seeded: Seed;
    const pools: Database[] = [];

    before(async () => {
      fixture = await createApiFixture();
      assert.equal(fixture.mode, 'runtime');
      seeded = await seed(fixture.database.client);
    });
    after(async () => {
      try {
        await Promise.all(pools.map((pool) => pool.close()));
      } finally {
        await fixture.drop();
      }
    });

    /** A store on a connection pool of its own, one backend, with the backend's number. */
    async function writer(hooks: CopyReservationHooks = {}) {
      const database = await fixture.openActor(1);
      pools.push(database);
      const [who] = await database.client.$queryRaw<{ pid: number }[]>`
      SELECT pg_catalog.pg_backend_pid() AS pid`;
      assert.ok(who);
      return {
        database,
        pid: who.pid,
        store: new StandStore(database, new AuditService(database), hooks),
      };
    }

    /** The backend is queued on a lock held by another one: the overlap is observed, not assumed. */
    async function queued(pid: number): Promise<void> {
      const monitor = fixture.database.client;
      await until(
        `backend ${String(pid)} to queue on a lock`,
        async () => {
          const rows = await monitor.$queryRaw<{ blocked_by: number[] }[]>`
          SELECT pg_catalog.pg_blocking_pids(a.pid) AS blocked_by
            FROM pg_catalog.pg_stat_activity a
           WHERE a.pid = ${pid} AND a.datname = current_database() AND a.wait_event_type = 'Lock'`;
          return rows.some(({ blocked_by }) => blocked_by.length > 0);
        },
        20_000,
      );
    }

    /** Runs `held` until its first held entry is written, then lets `during` start before `held` goes on. */
    async function overlap(
      held: { request: CopyBinding },
      during: { request: CopyBinding; reservations: ArtifactCopyReservations; pid: number },
    ) {
      const barrier = gate();
      const first = await writer({
        async afterFirstHold() {
          barrier.arrive();
          await barrier.wait;
        },
      });
      const holding = first.store.reserve(actor, held.request, meta);
      holding.catch(() => undefined);
      await Promise.race([barrier.arrived, holding.then(() => assert.fail('finished early'))]);
      const waiting = during.reservations.reserve(actor, during.request, meta);
      waiting.catch(() => undefined);
      await queued(during.pid);
      barrier.release();
      return { holding, waiting };
    }

    it('lets the runtime login read and append but never update, delete or truncate', async () => {
      const db = fixture.database.client;
      const reserved = await new ArtifactCopyReservations(
        fixture.database,
        new AuditService(fixture.database),
      ).reserve(actor, request(seeded), meta);
      const denied = async (work: Promise<unknown>) => {
        await assert.rejects(work, (error: unknown) => {
          assert.ok(permissionDenied(error), String(error));
          return true;
        });
      };
      await denied(
        db.artifactCopyAttempt.update({ where: { id: reserved.id }, data: { size: 11 } }),
      );
      await denied(db.artifactCopyAttempt.deleteMany({}));
      await denied(
        db.artifactCopyHold.updateMany({
          where: { attemptId: reserved.id },
          data: { entryKey: 'x' },
        }),
      );
      await denied(db.artifactCopyHold.deleteMany({}));
      await denied(
        db.$executeRaw`TRUNCATE ${fixture.database.schemaIdentifier}."artifact_copy_holds"`,
      );
      await denied(
        db.$executeRaw`TRUNCATE ${fixture.database.schemaIdentifier}."artifact_copy_attempts"`,
      );
      assert.equal(await db.artifactCopyHold.count({ where: { attemptId: reserved.id } }), 2);
      // Deleting the server, which the attempt does not reference, frees nothing held.
      const doomed = await seed(db);
      const intent = await new ArtifactCopyReservations(
        fixture.database,
        new AuditService(fixture.database),
      ).reserve(actor, request(doomed), meta);
      await db.server.deleteMany({ where: { id: doomed.serverId } });
      assert.equal(
        await db.artifactCopyAttempt.count({ where: { id: intent.id } }),
        1,
        'an attempt outlives its server',
      );
    });

    it('gives two writers of the same action one attempt and the same ID', async () => {
      const asked = request(seeded);
      const second = await writer();
      const { holding, waiting } = await overlap(
        { request: asked },
        {
          request: asked,
          reservations: second.store,
          pid: second.pid,
        },
      );
      const [a, b] = await Promise.all([holding, waiting]);
      assert.equal(b.id, a.id);
      assert.deepEqual(b.binding, a.binding);
      assert.equal(
        await fixture.database.client.artifactCopyAttempt.count({
          where: { actionId: asked.actionId },
        }),
        1,
      );
      assert.equal(
        await fixture.database.client.artifactCopyHold.count({ where: { attemptId: a.id } }),
        2,
      );
      assert.equal(
        await fixture.database.client.auditEvent.count({
          where: { action: 'artifact.copy.reserved', details: { contains: a.id } },
        }),
        1,
      );
    });

    it('lets exactly one of two writers hold the same two entries in opposite roles, without a deadlock', async () => {
      const [k1, k2] = [`cross-a-${randomUUID()}`, `cross-b-${randomUUID()}`].sort() as [
        string,
        string,
      ];
      const a = request(seeded, { finalKey: k1, witnessKey: k2 });
      const b = request(seeded, { finalKey: k2, witnessKey: k1 });
      const second = await writer();
      const before = await counts(fixture.database.client);
      const { holding, waiting } = await overlap(
        { request: a },
        {
          request: b,
          reservations: second.store,
          pid: second.pid,
        },
      );
      const winner = await holding;
      await refused(waiting, 'entry_held');
      assert.equal(winner.binding.finalKey, k1);
      const after = await counts(fixture.database.client);
      assert.deepEqual(after, {
        attempts: before.attempts + 1,
        holds: before.holds + 2,
        receipts: before.receipts + 1,
        events: before.events + 1,
      });
      // The loser left nothing, not even the attempt it had already inserted.
      assert.equal(
        await fixture.database.client.artifactCopyAttempt.count({
          where: { actionId: b.actionId },
        }),
        0,
      );
    });

    it('refuses the loser of a race for one logical slot and lets disjoint slots both hold', async () => {
      const a = request(seeded);
      const b = request(seeded, { name: a.name, version: a.version });
      const second = await writer();
      const { holding, waiting } = await overlap(
        { request: a },
        {
          request: b,
          reservations: second.store,
          pid: second.pid,
        },
      );
      await holding;
      await refused(waiting, 'logical_slot_held');
      // Disjoint logical and physical slots in the same namespace do not wait for each other.
      const [c, d] = [request(seeded), request(seeded)];
      const third = await writer();
      const results = await Promise.all([
        third.store.reserve(actor, c, meta),
        second.store.reserve(actor, d, meta),
      ]);
      assert.notEqual(results[0].id, results[1].id);
    });

    it('lets the database refuse a childless parent for a key another writer holds uncommitted, while that writer commits', async () => {
      const key = `held-${randomUUID()}`;
      const a = request(seeded, { finalKey: key });
      const barrier = gate();
      const holder = await writer({
        async afterFirstHold() {
          barrier.arrive();
          await barrier.wait;
        },
      });
      const holding = holder.store.reserve(actor, a, meta);
      holding.catch(() => undefined);
      await Promise.race([barrier.arrived, holding.then(() => assert.fail('finished early'))]);
      // The hold of `key` is A's, not yet committed. Another session claims it with a parent that has no entries.
      const rival = request(seeded, { finalKey: key });
      await assert.rejects(
        rawInsert(fixture.database, rival, {
          holds: [],
          receipt: { seq: freshSeq(), digest: reservationBindingDigest(rival) },
        }),
        /23503|foreign key/iu,
      );
      barrier.release();
      assert.equal((await holding).id, a.attemptId);
      assert.equal(
        await fixture.database.client.artifactCopyAttempt.count({
          where: { actionId: rival.actionId },
        }),
        0,
      );
    });

    it('makes a writer that waited for the servers lock see the revision the other writer committed', async () => {
      // The session this writer inherits says REPEATABLE READ: with that snapshot it would read the old revision.
      const blocked = await writer();
      await blocked.database.client
        .$executeRaw`SET default_transaction_isolation TO 'repeatable read'`;
      const holderDb = await fixture.openActor(1);
      pools.push(holderDb);
      const entered = gate();
      const commit = gate();
      const holding = holderDb.client.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SERVERS_LOCK_KEY})`;
        await tx.server.update({
          where: { id: seeded.otherServerId },
          data: { sshDestinationRevision: { increment: 1 } },
        });
        entered.arrive();
        await commit.wait;
      });
      holding.catch(() => undefined);
      await Promise.race([entered.arrived, holding.then(() => assert.fail('finished early'))]);
      const asked = request(seeded, {
        serverId: seeded.otherServerId,
        access: { id: seeded.otherAccessId, bindingRevision: 1 },
        sshDestinationRevision: 1,
      });
      const waiting = blocked.store.reserve(actor, asked, meta);
      waiting.catch(() => undefined);
      await queued(blocked.pid);
      commit.release();
      await holding;
      // The revision moved from 1 to 2 while the writer waited: it must not commit against the one it first read.
      await refused(waiting, 'destination_changed');
      assert.equal(
        await fixture.database.client.artifactCopyAttempt.count({
          where: { actionId: asked.actionId },
        }),
        0,
      );
      await blocked.database.client.$executeRaw`RESET default_transaction_isolation`;
    });

    it('rolls the first entry back when the unique constraint refuses the second', async () => {
      // B holds [first, taken]; another writer commits `taken` after B wrote its first entry and before its second.
      const taken = `wall-z-${randomUUID()}`;
      const b = request(seeded, { finalKey: `wall-a-${randomUUID()}`, witnessKey: taken });
      assert.ok(b.finalKey < b.witnessKey);
      const rival = await writer();
      const losing = await writer({
        async afterFirstHold() {
          await rival.store.reserve(actor, request(seeded, { finalKey: taken }), meta);
        },
      });
      const before = await counts(fixture.database.client);
      await refused(losing.store.reserve(actor, b, meta), 'entry_held');
      const after = await counts(fixture.database.client);
      assert.deepEqual(after, {
        attempts: before.attempts + 1,
        holds: before.holds + 2,
        receipts: before.receipts + 1,
        events: before.events + 1,
      });
      assert.equal(
        await fixture.database.client.artifactCopyHold.count({ where: { entryKey: b.finalKey } }),
        0,
      );
      assert.equal(
        await fixture.database.client.artifactCopyAttempt.count({
          where: { actionId: b.actionId },
        }),
        0,
      );
    });
  },
);

// --- writers that die ------------------------------------------------------------------------------------------

interface Answer {
  readonly event: string;
  readonly [key: string]: unknown;
}

const BOUND_MS = 30_000;
/** Every child ever started: the ones a failed assertion left behind are killed at the end, whatever happened. */
const spawned: { readonly child: ChildProcess; readonly closed: Promise<void> }[] = [];

/** A child process and the lines it has said, read in order as they come. */
function startChild(job: Record<string, unknown>) {
  const child: ChildProcess = spawn(
    process.execPath,
    [fileURLToPath(new URL('./copy-reservations.test.child.js', import.meta.url))],
    {
      env: { PATH: process.env['PATH'], SW_COPY_CHILD_JOB: JSON.stringify(job) },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  child.stderr?.resume();
  const lines: Answer[] = [];
  const waiters: (() => void)[] = [];
  let ended: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  const closed = new Promise<void>((resolve) => {
    child.once('close', (code, signal) => {
      ended = { code, signal };
      resolve();
      for (const wake of waiters.splice(0)) wake();
    });
  });
  spawned.push({ child, closed });
  if (child.stdout !== null) {
    createInterface({ input: child.stdout }).on('line', (line) => {
      lines.push(JSON.parse(line) as Answer);
      for (const wake of waiters.splice(0)) wake();
    });
  }
  /** Resolves with the process outcome or rejects: nothing in a test waits for a child for ever. */
  const exited = async () => {
    await Promise.race([
      closed,
      delay(BOUND_MS).then(() => {
        throw new Error('The child did not end in time.');
      }),
    ]);
    return ended;
  };
  return {
    child,
    lines,
    /** The next answer of the given kind, from the ones read so far or the ones still to come. */
    async answer(event: string): Promise<Answer> {
      const read = async (): Promise<Answer> => {
        for (;;) {
          const found = lines.find((line) => line.event === event);
          if (found) return found;
          if (ended !== undefined) throw new Error(`The child ended without saying ${event}.`);
          await new Promise<void>((wake) => waiters.push(wake));
        }
      };
      return Promise.race([
        read(),
        delay(BOUND_MS).then((): never => {
          throw new Error(`The child did not say ${event} in time.`);
        }),
      ]);
    },
    /** The child ends by itself, with exit code 0 and not by a signal. */
    async finished(): Promise<void> {
      const outcome = await exited();
      assert.deepEqual(outcome, { code: 0, signal: null });
    },
    /** The child dies where it stands, as a crash would, by a signal (not by its own exit). Nothing it held is released by it. */
    async crash(): Promise<void> {
      child.kill('SIGKILL');
      const outcome = await exited();
      assert.equal(outcome?.signal, 'SIGKILL');
    },
  };
}

describe('copy intent store across a crash', { skip, timeout: 150_000 }, () => {
  let fixture: ApplicationFixture;
  let seeded: Seed;
  let runtimeUrl: string;

  before(async () => {
    fixture = await createApiFixture();
    assert.equal(fixture.mode, 'runtime');
    seeded = await seed(fixture.database.client);
    const url = process.env['SW_TEST_RUNTIME_DATABASE_URL'];
    assert.ok(url);
    runtimeUrl = url;
  });
  after(async () => {
    try {
      for (const { child } of spawned) child.kill('SIGKILL');
      await Promise.race([Promise.all(spawned.map(({ closed }) => closed)), delay(BOUND_MS)]);
    } finally {
      await fixture.drop();
    }
  });

  const job = (scenario: string, binding: CopyBinding, extra: Record<string, unknown> = {}) => ({
    url: runtimeUrl,
    schema: fixture.schema,
    scenario,
    binding,
    actor,
    ...extra,
  });

  /** What the server says about one backend, by its exact process number; undefined when it is gone. */
  const stateOf = async (backend: number): Promise<string | undefined> => {
    const rows = await fixture.database.client.$queryRaw<{ state: string | null }[]>`
      SELECT a.state FROM pg_catalog.pg_stat_activity a
       WHERE a.pid = ${backend} AND a.datname = current_database()`;
    return rows[0]?.state ?? undefined;
  };

  const backendOf = (answer: Answer): number => {
    assert.deepEqual(Object.keys(answer).sort(), ['backend', 'event', 'name']);
    assert.equal(typeof answer['backend'], 'number');
    return answer['backend'] as number;
  };

  it('rolls back and loses the backend when the writer dies after the audit event and before the commit', async () => {
    const asked = request(seeded);
    const before = await footprint(fixture.database);
    const a = startChild(job('hold-before-commit', asked));
    const backend = backendOf(await a.answer('barrier'));
    // The attempt, both entries and the audit event are in a transaction that is still open on exactly this backend.
    await until(
      `backend ${String(backend)} to be idle in its transaction`,
      async () => (await stateOf(backend))?.startsWith('idle in transaction') === true,
      20_000,
    );
    assert.deepEqual(await footprint(fixture.database), before);
    await a.crash();
    // The server ends the transaction because its client is gone: the very same backend disappears.
    await until(
      `backend ${String(backend)} to be gone`,
      async () => (await stateOf(backend)) === undefined,
      30_000,
    );
    assert.deepEqual(
      await footprint(fixture.database),
      before,
      'nothing of the dead writer remains',
    );
    // A new process, which knows only what the caller kept: the ID. It finds nothing and writes nothing.
    const b = startChild(job('recover', asked, { attemptId: asked.attemptId }));
    assert.equal((await b.answer('result'))['id'], null);
    await b.finished();
    assert.deepEqual(await footprint(fixture.database), before);
    // Writing it again is the caller's choice, and it takes the ID the caller chose.
    const c = startChild(job('reserve', asked));
    assert.equal((await c.answer('result'))['id'], asked.attemptId);
    await c.finished();
    const after = await footprint(fixture.database);
    assert.deepEqual(after.counts, {
      attempts: before.counts.attempts + 1,
      holds: before.counts.holds + 2,
      receipts: before.counts.receipts + 1,
      events: before.counts.events + 1,
    });
  });

  it('recovers the original from other processes when the writer dies after the commit and before it answers', async () => {
    const asked = request(seeded);
    const before = await footprint(fixture.database);
    const a = startChild(job('hold-after-commit', asked));
    const barrier = await a.answer('barrier');
    const backend = backendOf(barrier);
    // The reply is the only thing missing: the work is committed, its session is idle, and the writer never said an ID.
    await until(
      `backend ${String(backend)} to be idle after its commit`,
      async () => (await stateOf(backend)) === 'idle',
      20_000,
    );
    assert.ok(
      !JSON.stringify(a.lines).includes(asked.attemptId),
      'no attempt ID came out of the writer',
    );
    const committed = await footprint(fixture.database);
    assert.deepEqual(committed.counts, {
      attempts: before.counts.attempts + 1,
      holds: before.counts.holds + 2,
      receipts: before.counts.receipts + 1,
      events: before.counts.events + 1,
    });
    await a.crash();
    await until(
      `backend ${String(backend)} to be gone`,
      async () => (await stateOf(backend)) === undefined,
      30_000,
    );
    assert.deepEqual(
      await footprint(fixture.database),
      committed,
      'the commit outlives its writer',
    );
    // Another process reads the original by the ID the caller kept, never by anything the writer said.
    const byId = startChild(job('recover', asked, { attemptId: asked.attemptId }));
    const recovered = await byId.answer('result');
    assert.equal(recovered['id'], asked.attemptId);
    assert.deepEqual(recovered['binding'], asked);
    assert.notEqual(byId.child.pid, a.child.pid);
    await byId.finished();
    // An ID nobody wrote is absent, and asking for it writes nothing.
    const absent = startChild(job('recover', asked, { attemptId: randomUUID() }));
    assert.equal((await absent.answer('result'))['id'], null);
    await absent.finished();
    assert.deepEqual(await footprint(fixture.database), committed);
    // The same action replays to the original, and neither another action nor another binding gets in.
    const replay = startChild(job('reserve', asked));
    assert.equal((await replay.answer('result'))['id'], asked.attemptId);
    const other = startChild(job('reserve', request(seeded, { finalKey: asked.witnessKey })));
    assert.equal((await other.answer('refused'))['reason'], 'entry_held');
    const changed = startChild(job('reserve', { ...asked, size: 11 }));
    assert.equal((await changed.answer('refused'))['reason'], 'action_reused');
    await Promise.all([replay.finished(), other.finished(), changed.finished()]);
    assert.deepEqual(await footprint(fixture.database), committed);
  });
});

describe('copy intent store readiness', { skip, timeout: 60_000 }, () => {
  let fixture: ApplicationFixture;

  before(async () => {
    fixture = await createApiFixture();
    assert.equal(fixture.mode, 'runtime');
  });
  after(async () => {
    await fixture.drop();
  });

  it('refuses the runtime when a physical unique index is missing although history and grants are unchanged', async () => {
    const schema = `"${fixture.schema}"`;
    const name = `${schema}."artifact_copy_holds_namespace_entry_key_key"`;
    await fixture.database.assertRuntimeReady();
    await fixture.withOwner((owner) => owner.$executeRawUnsafe(`DROP INDEX ${name}`));
    try {
      await assert.rejects(fixture.database.assertRuntimeReady(), { code: 'DATABASE_ACL_INVALID' });
    } finally {
      await fixture.withOwner((owner) =>
        owner.$executeRawUnsafe(
          `CREATE UNIQUE INDEX "artifact_copy_holds_namespace_entry_key_key" ON ${schema}."artifact_copy_holds"("namespace", "entry_key")`,
        ),
      );
    }
    await fixture.database.assertRuntimeReady();
  });
});
