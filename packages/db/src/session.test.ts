import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';

import pg from 'pg';

import {
  assertDurableCommit,
  confirmIssueBarrier,
  DatabaseSessionError,
  durabilityProblem,
  openDatabaseSession,
  takeIssueLock,
} from './session.js';

const url = process.env['SW_TEST_DATABASE_URL'];
const skip = url ? false : 'requires a PostgreSQL test database';
/** The locks are of one schema: a test of its own takes a schema of its own, so that other files on the database never meet it. */
const freshSchema = (): string => `sw_sess_${randomUUID().replaceAll('-', '')}`;

it('accepts only a durable configuration', () => {
  const good = { fsync: 'on', synchronous_commit: 'on', full_page_writes: 'on' };
  assert.equal(durabilityProblem(good), undefined);
  // `local`, `remote_write` and `remote_apply` are still durable on the primary.
  for (const value of ['local', 'remote_write', 'remote_apply']) {
    assert.equal(durabilityProblem({ ...good, synchronous_commit: value }), undefined);
  }
  assert.match(durabilityProblem({ ...good, fsync: 'off' }) ?? '', /fsync/u);
  assert.match(
    durabilityProblem({ ...good, synchronous_commit: 'off' }) ?? '',
    /synchronous_commit/u,
  );
  assert.match(durabilityProblem({ ...good, full_page_writes: 'off' }) ?? '', /full_page_writes/u);
});

it('refuses a database that cannot be reached, without leaking the address', async () => {
  await assert.rejects(
    openDatabaseSession('postgres://nobody:secret-value@127.0.0.1:1/none', 'public'),
    (error: unknown) =>
      error instanceof DatabaseSessionError &&
      error.reason === 'cluster_unreadable' &&
      !error.message.includes('secret-value'),
  );
});

it('names the cluster, and a lost session stays lost', { skip, timeout: 60_000 }, async () => {
  assert.ok(url);
  const schema = freshSchema();
  const session = await openDatabaseSession(url, schema);
  const other = new pg.Client({ connectionString: url });
  await other.connect();
  try {
    assert.match(session.clusterId, /^[0-9]{1,20}$/u);
    assert.equal(session.isLost(), false);
    assert.equal(await session.alive(), true);
    const second = await openDatabaseSession(url, schema);
    try {
      assert.equal(second.clusterId, session.clusterId);
      assert.notEqual(second.backendPid, session.backendPid);
    } finally {
      await second.close();
    }
    const lost = new Promise<void>((resolve) => {
      session.onLost(() => {
        resolve();
      });
    });
    // A genuine loss of the connection, ended from the server's side by an independent session.
    await other.query('SELECT pg_terminate_backend($1)', [session.backendPid]);
    await lost;
    assert.equal(session.isLost(), true);
    assert.equal(await session.alive(), false);
    // A listener added afterwards hears of it at once, and nothing makes the session alive again.
    let late = false;
    session.onLost(() => {
      late = true;
    });
    assert.equal(late, true);
    assert.equal(await session.alive(), false);
  } finally {
    await session.close();
    await other.end();
  }
});

it(
  'lets one session at a time be the writer, and hands the lock over only when it ends',
  { skip, timeout: 60_000 },
  async () => {
    assert.ok(url);
    const schema = freshSchema();
    const first = await openDatabaseSession(url, schema);
    const second = await openDatabaseSession(url, schema);
    try {
      assert.equal(first.writer, true);
      assert.equal(second.writer, false);
    } finally {
      await first.close();
    }
    // Another installation (another schema) of the same database has a lock of its own.
    const elsewhere = await openDatabaseSession(url, freshSchema());
    try {
      assert.equal(elsewhere.writer, true);
    } finally {
      await elsewhere.close();
    }
    // The lock went with the session that held it, and nothing else.
    const third = await openDatabaseSession(url, schema);
    try {
      assert.equal(third.writer, true);
      assert.equal(second.writer, false);
    } finally {
      await third.close();
      await second.close();
    }
  },
);

it(
  'runs a transaction on the pinned connection and on no other',
  { skip, timeout: 60_000 },
  async () => {
    assert.ok(url);
    const schema = freshSchema();
    const session = await openDatabaseSession(url, schema);
    try {
      const pids = await session.client.$transaction(async (tx) => {
        const inside = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        return inside.map(({ pid }) => pid);
      });
      assert.deepEqual(pids, [session.backendPid]);
      const outside = await session.client.$queryRaw<
        { pid: number }[]
      >`SELECT pg_backend_pid() AS pid`;
      assert.equal(outside[0]?.pid, session.backendPid);
    } finally {
      await session.close();
    }
  },
);

it(
  'makes the commit durable inside the transaction that issues',
  { skip, timeout: 60_000 },
  async () => {
    assert.ok(url);
    const schema = freshSchema();
    const session = await openDatabaseSession(url, schema);
    try {
      const seen = await session.client.$transaction(async (tx) => {
        // Another setting for this transaction, as an ordinary session could have made it.
        await tx.$executeRaw`SET LOCAL synchronous_commit TO off`;
        await assertDurableCommit(tx);
        const rows = await tx.$queryRaw<
          { value: string }[]
        >`SELECT current_setting('synchronous_commit') AS value`;
        return rows[0]?.value;
      });
      assert.equal(seen, 'on');
    } finally {
      await session.close();
    }
  },
);

it(
  'loses the session, and fails the transaction, when the connection ends in the middle of it',
  { skip, timeout: 60_000 },
  async () => {
    assert.ok(url);
    const schema = freshSchema();
    const session = await openDatabaseSession(url, schema);
    const other = new pg.Client({ connectionString: url });
    await other.connect();
    try {
      await assert.rejects(
        session.client.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT 1`;
          await other.query('SELECT pg_terminate_backend($1)', [session.backendPid]);
          // Every statement after the loss fails; there is no other connection for the work to continue on.
          await new Promise((resolve) => setTimeout(resolve, 200));
          await tx.$executeRaw`SELECT 2`;
        }),
      );
      assert.equal(session.isLost(), true);
      await assert.rejects(session.client.$queryRaw`SELECT 1`);
    } finally {
      await session.close();
      await other.end();
    }
  },
);

it(
  'holds `disarm` behind a transaction that issues, and confirms once it has ended',
  { skip, timeout: 60_000 },
  async () => {
    assert.ok(url);
    const schema = freshSchema();
    const session = await openDatabaseSession(url, schema);
    try {
      let entered: () => void = () => undefined;
      const inside = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let leave: () => void = () => undefined;
      const may = new Promise<void>((resolve) => {
        leave = resolve;
      });
      const issuing = session.client.$transaction(async (tx) => {
        await takeIssueLock(tx, schema);
        entered();
        await may;
      });
      await inside;
      // While the transaction is in flight no confirmation is possible: the barrier times out, which is not a confirmation.
      assert.equal(await confirmIssueBarrier(url, 500, schema), 'timeout');
      leave();
      await issuing;
      assert.equal(await confirmIssueBarrier(url, 5_000, schema), 'confirmed');
    } finally {
      await session.close();
    }
    assert.equal(
      await confirmIssueBarrier('postgres://nobody@127.0.0.1:1/none', 500),
      'unreachable',
    );
  },
);
