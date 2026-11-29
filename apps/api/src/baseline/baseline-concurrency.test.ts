import 'reflect-metadata';

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { ApiErrorSchema, BaselineViewSchema } from '@swellwright/contracts';
import { Prisma } from '@swellwright/db';

import { until } from '../commands/commands-test-support.js';
import {
  auditEvents,
  createOwner,
  overlapSkip,
  runtimeFixtures,
  signInAs,
  start,
  stop,
} from '../test-support.js';

const source = (limit: number): string =>
  JSON.stringify({
    schema: 1,
    checks: [
      {
        id: 'disk.root',
        title: 'The root filesystem is not nearly full',
        category: 'resources',
        severity: 'medium',
        observe: { kind: 'disk.usage', params: { path: '/' }, field: 'usedPercent' },
        expect: { atMost: limit },
      },
    ],
  });

it(
  'serializes concurrent baseline edits on the runtime schema',
  {
    skip: runtimeFixtures ? overlapSkip : 'requires explicit owner/runtime URLs for PostgreSQL 17',
  },
  async () => {
    const instance = await start({ SW_UPDATE_CHECK: 'false' });
    try {
      const { schema, database } = instance.isolated;
      assert.equal(instance.isolated.mode, 'runtime');
      assert.match(schema, /^sw_test_[a-f0-9]{12}$/u);
      const { secret } = await createOwner(instance);
      const first = await signInAs(instance, 'owner', secret);
      const second = await signInAs(instance, 'owner', secret);
      const firstCookie = first.cookie;
      const secondCookie = second.cookie;
      assert.ok(firstCookie && secondCookie && firstCookie !== secondCookie);

      const created = await first.post('/baselines', {
        name: 'concurrent-edits',
        source: source(90),
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const { id, currentVersion } = BaselineViewSchema.parse(created.body);
      assert.equal(currentVersion, 1);
      const path = `/baselines/${id}`;
      const versionEvents = async () =>
        (await auditEvents(instance)).filter(
          (event) => event.action === 'baseline.version.created' && event.object?.id === id,
        );
      const before = await versionEvents();
      assert.equal(before.length, 1);
      const [binding] = await database.client.$queryRaw<{ on_path: boolean }[]>`
        SELECT ${schema} = ANY(pg_catalog.current_schemas(true)::text[]) AS on_path`;
      assert.equal(binding?.on_path, false, 'the runtime search path must not select the fixture');

      const holder = await instance.isolated.openActor(1);
      const statuses: number[] = [];
      let settled = 0;
      const edit = async (cookie: string, limit: number) => {
        try {
          const response = await fetch(`${instance.base}${path}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json', cookie },
            body: JSON.stringify({ source: source(limit), expectedVersion: 1 }),
            signal: AbortSignal.timeout(10_000),
          });
          statuses.push(response.status);
          const body: unknown = await response.json();
          return { status: response.status, body, limit };
        } finally {
          settled += 1;
        }
      };
      let requests: ReturnType<typeof edit>[] = [];
      const table = Prisma.raw(`"${schema}"."baseline_profiles"`);
      try {
        await holder.client.$transaction(
          async (tx) => {
            await tx.$executeRaw`SET LOCAL statement_timeout TO '1s'`;
            // Lock the API-created row in the intended schema before either request starts.
            const [target] = await tx.$queryRaw<
              { relation: bigint; pid: number; version: number }[]
            >`
              SELECT tableoid::bigint AS relation, pg_catalog.pg_backend_pid() AS pid,
                     current_version AS version
              FROM ${table} WHERE id = ${id}::uuid FOR UPDATE`;
            assert.equal(target?.version, 1, 'the fixture row must be bound to the held lock');
            assert.ok(target);

            requests = [edit(firstCookie, 80), edit(secondCookie, 70)];
            for (const request of requests) void request.catch(() => undefined);
            await until(
              'both runtime backends to wait on the fixture baseline row',
              async () => {
                assert.equal(
                  settled,
                  0,
                  `a PUT finished before taking the fixture row lock (HTTP statuses: ${statuses.join(', ')})`,
                );
                // A request can open its backend after the first poll in this transaction.
                await tx.$executeRaw`SELECT pg_catalog.pg_stat_clear_snapshot()`;
                const waiters = await tx.$queryRaw<{ pid: number; blockers: number[] }[]>`
                  SELECT DISTINCT pid, pg_catalog.pg_blocking_pids(pid) AS blockers
                  FROM pg_catalog.pg_locks AS l
                  JOIN pg_catalog.pg_stat_activity AS a USING (pid)
                  WHERE l.locktype = 'relation' AND l.granted AND l.relation::bigint = ${target.relation}
                    AND l.database = a.datid AND a.datname = current_database()
                    AND a.usename = current_user AND pid <> ${target.pid}`;
                // The second writer may be queued behind the first writer rather than the holder.
                return waiters.some(
                  (firstWaiter) =>
                    firstWaiter.blockers.includes(target.pid) &&
                    waiters.some(
                      ({ pid, blockers }) =>
                        pid !== firstWaiter.pid &&
                        (blockers.includes(target.pid) || blockers.includes(firstWaiter.pid)),
                    ),
                );
              },
              4_000,
            );
          },
          { timeout: 8_000 },
        );

        const replies = await Promise.all(requests);
        assert.deepEqual(replies.map(({ status }) => status).sort(), [200, 409]);
        const winner = replies.find(({ status }) => status === 200);
        assert.ok(winner);
        assert.equal(BaselineViewSchema.parse(winner.body).version, 2);
        const conflict = ApiErrorSchema.parse(replies.find(({ status }) => status === 409)?.body);
        assert.equal(conflict.error.code, 'conflict');
        assert.deepEqual(conflict.error.details, { reason: 'version', currentVersion: 2 });

        const latest = await first.get(path);
        assert.equal(latest.status, 200);
        const view = BaselineViewSchema.parse(latest.body);
        assert.equal(view.currentVersion, 2);
        assert.deepEqual(
          view.versions.map(({ version }) => version),
          [2, 1],
        );
        assert.deepEqual(
          view.document.checks.map(({ expect }) => expect),
          [{ atMost: winner.limit }],
        );
        const after = await versionEvents();
        assert.equal(after.length, before.length + 1);
        assert.equal(after.at(-1)?.details['version'], 2);
      } finally {
        // The transaction has released the lock even on failure; drain both bounded requests.
        await Promise.allSettled(requests);
        await holder.close();
      }
    } finally {
      await stop(instance);
    }
  },
);
