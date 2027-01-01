import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';

import pg from 'pg';

import { createIsolatedDatabase } from './testing.js';

/**
 * The rules of the right to one send (ADR 0061) as the database itself enforces them, with independent sessions: one guard
 * per physical target whatever the generation, one choice and one READY per attempt, a release only through the abandon
 * event of the same attempt, and an attempt that chose to send never released. Table owner connections, so only keys,
 * foreign keys and CHECKs speak (the runtime rights are the migration-driver suite's).
 */
const url = process.env['SW_TEST_DATABASE_URL'];
const skip = url ? false : 'requires a PostgreSQL test database';
const FINGERPRINT = `SHA256:${'A'.repeat(43)}`;
const HEX = 'a'.repeat(64);

async function withSchema<T>(
  work: (connect: () => Promise<pg.Client>, schema: string) => Promise<T>,
): Promise<T> {
  assert.ok(url);
  const isolated = await createIsolatedDatabase(url);
  const open: pg.Client[] = [];
  const connect = async () => {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    await client.query(`SET search_path TO "${isolated.schema}"`);
    open.push(client);
    return client;
  };
  try {
    return await work(connect, isolated.schema);
  } finally {
    await Promise.allSettled(open.map((client) => client.end()));
    await isolated.drop();
  }
}

async function seed(client: pg.Client): Promise<{ plan: string }> {
  const preflight = randomUUID();
  await client.query(
    `INSERT INTO enrollment_preflight_attempts
       (id, request_id, server_id, access_id, destination_revision, fingerprint_sha256, script_sha256,
        requested_by_id, audit_seq)
     VALUES ($1, $2, $3, $4, 1, $5, $6, $7, 1)`,
    [preflight, randomUUID(), randomUUID(), randomUUID(), FINGERPRINT, HEX, randomUUID()],
  );
  const plan = randomUUID();
  await client.query(
    `INSERT INTO enrollment_stage_plans
       (id, plan_hash, server_id, access_id, destination_revision, fingerprint_sha256, secret_id, secret_revision,
        preflight_attempt_id, artifact_version, artifact_sha256, window_not_before, window_not_after, evidence, policy,
        host_facts, created_by_id, audit_seq)
     VALUES ($1, $2, $3, $4, 1, $5, $6, 1, $7, '1.3.0', $8, now(), now() + interval '15 minutes', '[]', '{}', '{}', $9, 1)`,
    [
      plan,
      randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', ''),
      randomUUID(),
      randomUUID(),
      FINGERPRINT,
      randomUUID(),
      preflight,
      HEX,
      randomUUID(),
    ],
  );
  return { plan };
}

async function target(
  client: pg.Client,
  slot: string,
  generation: number,
  cluster = '7000000000000000001',
): Promise<string> {
  const id = randomUUID();
  await client.query(
    `INSERT INTO enrollment_stage_targets (id, slot, generation, cluster_id, audit_seq) VALUES ($1, $2, $3, $4, 1)`,
    [id, slot, generation, cluster],
  );
  return id;
}

async function attempt(
  client: pg.Client,
  input: {
    plan: string;
    target: string;
    slot: string;
    generation: number;
    epoch: number;
    requestId?: string;
    user?: string;
    approver?: string;
  },
): Promise<string> {
  const id = randomUUID();
  const user = input.user ?? randomUUID();
  const approver = input.approver ?? user;
  await client.query(
    `INSERT INTO enrollment_stage_attempts
       (id, request_id, request_digest, plan_id, target_id, slot, generation, epoch, prev_epoch, server_id, address,
        fingerprint_sha256, requested_by_id, approved_by_id, self_approved, decided_at, clock_uncertainty_ms, audit_seq)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'node.example.invalid', $11, $12, $13, $14, now(), 0, 1)`,
    [
      id,
      input.requestId ?? randomUUID(),
      HEX,
      input.plan,
      input.target,
      input.slot,
      input.generation,
      input.epoch,
      input.epoch === 1 ? null : input.epoch - 1,
      randomUUID(),
      FINGERPRINT,
      user,
      approver,
      user === approver,
    ],
  );
  return id;
}

async function event(
  client: pg.Client,
  attemptId: string,
  seq: number,
  kind: string,
  keys: { choice?: string | null; ready?: string | null } = {},
): Promise<string> {
  const id = randomUUID();
  await client.query(
    `INSERT INTO enrollment_stage_events (id, attempt_id, seq, kind, choice_key, ready_key, body, audit_seq)
     VALUES ($1, $2, $3, $4, $5, $6, '{}', 1)`,
    [id, attemptId, seq, kind, keys.choice ?? null, keys.ready ?? null],
  );
  return id;
}

async function release(
  client: pg.Client,
  slot: string,
  epoch: number,
  attemptId: string,
  eventId: string,
  kind = 'abandon',
): Promise<void> {
  await client.query(
    `INSERT INTO enrollment_stage_releases (slot, epoch, attempt_id, event_id, kind, audit_seq)
     VALUES ($1, $2, $3, $4, $5, 1)`,
    [slot, epoch, attemptId, eventId, kind],
  );
}

const code = (value: string) => ({ code: value });

it(
  'gives one guard to a physical target whatever the generation, and the next epoch only after a release',
  { skip, timeout: 120_000 },
  async () => {
    await withSchema(async (connect) => {
      const a = await connect();
      const b = await connect();
      const { plan } = await seed(a);
      const slot = 'lab-vps';
      const generation1 = await target(a, slot, 1);
      const generation2 = await target(a, slot, 2);
      const requestId = randomUUID();
      const first = await attempt(a, {
        plan,
        target: generation1,
        slot,
        generation: 1,
        epoch: 1,
        requestId,
      });
      // The same physical target under another generation (a reinstalled server, a new alias) meets the same guard.
      await assert.rejects(
        attempt(b, { plan, target: generation2, slot, generation: 2, epoch: 1 }),
        code('23505'),
      );
      // The same request ID twice is one request.
      await assert.rejects(
        attempt(b, {
          plan,
          target: generation2,
          slot,
          generation: 2,
          epoch: 2,
          requestId,
        }),
        code('23505'),
      );
      // The next epoch needs the release of the one before it: there is none while the first is held.
      await assert.rejects(
        attempt(b, { plan, target: generation2, slot, generation: 2, epoch: 2 }),
        code('23503'),
      );
      // An epoch that skips one, or the first with a predecessor, is not a form of the row at all.
      await assert.rejects(
        a.query(`UPDATE enrollment_stage_attempts SET epoch = 3 WHERE id = $1`, [first]),
        code('23514'),
      );
      // A guard of another physical target is free.
      const other = await target(a, 'lab-vps-2', 1);
      await attempt(a, { plan, target: other, slot: 'lab-vps-2', generation: 1, epoch: 1 });
      // A release by the abandon of this attempt opens the next epoch, for any generation.
      const abandon = await event(a, first, 1, 'abandon', { choice: first });
      await release(a, slot, 1, first, abandon);
      await attempt(b, { plan, target: generation2, slot, generation: 2, epoch: 2 });
      // And only one of two reservations of that epoch wins.
      await assert.rejects(
        attempt(a, { plan, target: generation1, slot, generation: 1, epoch: 2 }),
        code('23505'),
      );
    });
  },
);

it(
  'lets exactly one of many independent sessions take the guard of a target',
  { skip, timeout: 120_000 },
  async () => {
    await withSchema(async (connect) => {
      const setup = await connect();
      const { plan } = await seed(setup);
      const slot = 'race-vps';
      const targets = await Promise.all(
        Array.from({ length: 8 }, (_unused, index) => target(setup, slot, index + 1)),
      );
      const sessions = await Promise.all(targets.map(() => connect()));
      const results = await Promise.allSettled(
        sessions.map((session, index) =>
          attempt(session, {
            plan,
            target: targets[index] ?? '',
            slot,
            generation: index + 1,
            epoch: 1,
          }),
        ),
      );
      assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
      for (const result of results) {
        if (result.status === 'rejected')
          assert.equal((result.reason as { code: string }).code, '23505');
      }
      const { rows } = await setup.query(
        'SELECT count(*)::int AS n FROM enrollment_stage_attempts',
      );
      assert.deepEqual(rows, [{ n: 1 }]);
    });
  },
);

it(
  'allows one choice and one READY per attempt, and never releases an attempt that chose to send',
  { skip, timeout: 120_000 },
  async () => {
    await withSchema(async (connect) => {
      const a = await connect();
      const b = await connect();
      const { plan } = await seed(a);
      const slot = 'choice-vps';
      const t = await target(a, slot, 1);
      const id = await attempt(a, { plan, target: t, slot, generation: 1, epoch: 1 });
      await event(a, id, 1, 'decision');
      await event(a, id, 2, 'ready', { ready: id });
      // A second READY, a choice key of another attempt, a key on a kind that has none, a kind without its key.
      await assert.rejects(event(b, id, 3, 'ready', { ready: id }), code('23505'));
      await assert.rejects(event(b, id, 3, 'dispatch', { choice: randomUUID() }), code('23514'));
      await assert.rejects(event(b, id, 3, 'dispatch'), code('23514'));
      await assert.rejects(event(b, id, 3, 'observation', { choice: id }), code('23514'));
      await assert.rejects(event(b, id, 3, 'ready'), code('23514'));
      await assert.rejects(event(b, id, 3, 'sent'), code('23514'));
      // The two choices race from two sessions: the dispatch and the abandon cannot both stand.
      const race = await Promise.allSettled([
        event(a, id, 3, 'dispatch', { choice: id }),
        event(b, id, 4, 'abandon', { choice: id }),
      ]);
      assert.equal(race.filter(({ status }) => status === 'fulfilled').length, 1);
      const chosen = (
        await a.query<{ id: string; kind: string }>(
          `SELECT id, kind FROM enrollment_stage_events WHERE choice_key IS NOT NULL`,
        )
      ).rows;
      assert.equal(chosen.length, 1);
      const [only] = chosen;
      assert.ok(only);
      // Only the abandon event can release; a dispatch cannot, and a release names its own attempt's event.
      if (only.kind === 'dispatch') {
        await assert.rejects(release(a, slot, 1, id, only.id, 'abandon'), code('23503'));
        await assert.rejects(release(a, slot, 1, id, only.id, 'dispatch'), code('23514'));
      } else {
        const foreign = await attempt(a, {
          plan,
          target: await target(a, 'other-vps', 1),
          slot: 'other-vps',
          generation: 1,
          epoch: 1,
        });
        // The release of another attempt's abandon event is not this attempt's.
        await assert.rejects(release(a, slot, 1, foreign, only.id), code('23503'));
        await release(a, slot, 1, id, only.id);
        await assert.rejects(release(b, slot, 1, id, only.id), code('23505'));
      }
      // The next epoch of the target stays blocked after a dispatch (it has no release) and opens after an abandon.
      const next = { plan, target: await target(a, slot, 2), slot, generation: 2, epoch: 2 };
      if (only.kind === 'dispatch') {
        await assert.rejects(attempt(b, next), code('23503'));
      } else {
        assert.ok(await attempt(b, next));
      }
    });
  },
);

it(
  'refuses an attempt whose target, plan or approval do not agree',
  { skip, timeout: 120_000 },
  async () => {
    await withSchema(async (connect) => {
      const a = await connect();
      const { plan } = await seed(a);
      const t = await target(a, 'form-vps', 1);
      // A physical slot and generation the target row does not carry.
      await assert.rejects(
        attempt(a, { plan, target: t, slot: 'form-vps', generation: 2, epoch: 1 }),
        code('23503'),
      );
      await assert.rejects(
        attempt(a, { plan, target: t, slot: 'other', generation: 1, epoch: 1 }),
        code('23503'),
      );
      // A plan that does not exist.
      await assert.rejects(
        attempt(a, { plan: randomUUID(), target: t, slot: 'form-vps', generation: 1, epoch: 1 }),
        code('23503'),
      );
      // Self-approval is said in the row: a row that says otherwise is not a row.
      const id = await attempt(a, {
        plan,
        target: t,
        slot: 'form-vps',
        generation: 1,
        epoch: 1,
        user: randomUUID(),
        approver: randomUUID(),
      });
      await assert.rejects(
        a.query(`UPDATE enrollment_stage_attempts SET self_approved = true WHERE id = $1`, [id]),
        code('23514'),
      );
      // A slot is plain characters, and a cluster identifier is decimal.
      await assert.rejects(target(a, 'Bad Slot', 1), code('23514'));
      await assert.rejects(target(a, 'x', 1, 'abc'), code('23514'));
      await assert.rejects(target(a, 'y', 0), code('23514'));
      // A plan has a window with a length.
      await assert.rejects(
        a.query(`UPDATE enrollment_stage_plans SET window_not_after = window_not_before`),
        code('23514'),
      );
    });
  },
);

it(
  'keeps every stage record under foreign keys that refuse removal',
  { skip, timeout: 120_000 },
  async () => {
    await withSchema(async (connect) => {
      const a = await connect();
      const { plan } = await seed(a);
      const t = await target(a, 'keep-vps', 1);
      const id = await attempt(a, { plan, target: t, slot: 'keep-vps', generation: 1, epoch: 1 });
      await event(a, id, 1, 'decision');
      for (const statement of [
        'DELETE FROM enrollment_stage_attempts',
        'DELETE FROM enrollment_stage_plans',
        'DELETE FROM enrollment_stage_targets',
        'DELETE FROM enrollment_preflight_attempts',
      ]) {
        await assert.rejects(a.query(statement), code('23503'), statement);
      }
    });
  },
);
