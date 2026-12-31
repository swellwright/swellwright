import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { it } from 'node:test';

import type pg from 'pg';

import { Database } from './database.js';

/**
 * A connection whose end of stream never arrives (seen through a tunnel to PostgreSQL 17 that had dropped the backend:
 * the socket stayed open on the client and the process never ended). The pool reports it as connected, as the real
 * one does, and its socket records whether it was destroyed.
 */
class FakeClient extends EventEmitter {
  destroyed = 0;
  readonly connection = {
    stream: {
      destroy: (): void => {
        this.destroyed += 1;
      },
    },
  };
}

const database = (socketGraceMs: number): { database: Database; pool: pg.Pool } => {
  const created = new Database({
    url: 'postgresql://user:pw@127.0.0.1:1/db',
    schema: 'public',
    poolSize: 2,
    socketGraceMs,
  });
  return { database: created, pool: (created as unknown as { pool: pg.Pool }).pool };
};

const until = async (condition: () => boolean, ms: number): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

it('destroys the socket of a connection whose end never arrives, after the grace period of close()', async () => {
  const { database: db, pool } = database(100);
  const lost = new FakeClient();
  const ended = new FakeClient();
  pool.emit('connect', lost);
  pool.emit('connect', ended);
  ended.emit('end');
  await db.close();
  assert.equal(lost.destroyed, 0, 'not at once: the end of the server may still arrive');
  await until(() => lost.destroyed > 0, 3000);
  assert.equal(lost.destroyed, 1, 'the socket of the lost connection is destroyed');
  assert.equal(ended.destroyed, 0, 'a connection that ended by itself is left alone');
});

it('does not wait for the grace period, and starts no timer when every connection ended by itself', async () => {
  const { database: db, pool } = database(60_000);
  const client = new FakeClient();
  pool.emit('connect', client);
  client.emit('end');
  const started = Date.now();
  await db.close();
  assert.ok(Date.now() - started < 2000, 'close() does not wait for the grace period');
  assert.equal(client.destroyed, 0);
});
