import 'reflect-metadata';

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { type Database } from '@swellwright/db';
import { changeHostAddress, FakePanel } from '@swellwright/remnawave/test-support';

import { AuditService } from '../../audit/audit.service.js';
import { until } from '../../commands/commands-test-support.js';
import { type AppConfig } from '../../config.js';
import { auditEvents, found, overlapSkip, runtimeFixtures, stop } from '../../test-support.js';
import { CONFIG } from '../../tokens.js';
import { PanelReaderService } from '../panel-reader.service.js';
import { lockPanelConnection, PanelService } from '../panel.service.js';
import {
  boot,
  connectTo,
  diffAgainst,
  listSnapshots,
  takeSnapshot,
} from './snapshot-test-support.js';
import { PanelSnapshotsService } from './snapshots.service.js';

function gate() {
  const fetched = Promise.withResolvers<undefined>();
  const commit = Promise.withResolvers<undefined>();
  return {
    fetched: fetched.promise,
    arrived: () => {
      fetched.resolve(undefined);
    },
    release: () => {
      commit.resolve(undefined);
    },
    commit: commit.promise,
  };
}

for (const scenario of [
  'newer changed diff',
  'same cached equality',
  'same cached change',
] as const) {
  const equal = scenario === 'same cached equality';
  const newer = scenario === 'newer changed diff';
  const publish = scenario === 'same cached change';
  it(
    `serializes two restricted PostgreSQL backends for ${scenario}`,
    {
      skip: runtimeFixtures
        ? overlapSkip
        : 'requires explicit owner/runtime URLs for PostgreSQL 17',
      timeout: 25_000,
    },
    async (t) => {
      let now = Date.parse('2026-06-01T10:00:00.000Z');
      const fake = await FakePanel.start();
      const booted = await boot(fake.token, {}, { snapshotClock: () => now });
      const { instance, owner } = booted;
      try {
        assert.equal(instance.isolated.mode, 'runtime');
        await connectTo(booted, fake.url);
        const original = await takeSnapshot(owner);
        const reader = instance.app.get(PanelReaderService);
        const scheduledGate = gate();
        const liveGate = gate();
        const read = reader.state.bind(reader);
        t.mock.method(reader, 'state', async (...args: Parameters<typeof read>) => {
          const result = await read(...args);
          const wait = args[0] === null ? scheduledGate : liveGate;
          wait.arrived();
          await wait.commit;
          return result;
        });
        const events = async () =>
          (await auditEvents(instance)).filter(({ action }) => action === 'panel.snapshot.created');
        const db = instance.isolated.database.client;
        const actors: Database[] = [];
        const openActor = async () => {
          const actor = await instance.isolated.openActor(1);
          actors.push(actor);
          return actor;
        };
        let scheduled: ReturnType<PanelSnapshotsService['runDue']> | undefined;
        let live: ReturnType<typeof diffAgainst> | undefined;
        try {
          const [holder, scheduledDb, liveDb] = [
            await openActor(),
            await openActor(),
            await openActor(),
          ];
          const pid = async (database: Database) => {
            const [who] = await database.client.$queryRaw<{ pid: number }[]>`
              SELECT pg_catalog.pg_backend_pid() AS pid`;
            assert.ok(who);
            return who.pid;
          };
          const [scheduledPid, livePid] = await Promise.all([pid(scheduledDb), pid(liveDb)]);
          assert.notEqual(livePid, scheduledPid);
          const service = (database: Database) =>
            new PanelSnapshotsService(
              instance.app.get<AppConfig>(CONFIG),
              database,
              instance.app.get(AuditService),
              instance.app.get(PanelService),
              reader,
              () => now,
            );
          const scheduledService = service(scheduledDb);
          const liveService = service(liveDb);
          const actor = await db.user.findUniqueOrThrow({
            where: { username: 'owner' },
            select: { id: true, username: true },
          });
          now += 24 * 3_600_000;
          if (publish) changeHostAddress(fake.fixtures, 0, '192.0.2.245');
          fake.requests.length = 0;
          const scheduledResult = scheduledService.runDue();
          scheduled = scheduledResult;
          void scheduled.catch(() => undefined);
          await Promise.race([
            scheduledGate.fetched,
            scheduledResult.then((value) => assert.fail(`Scheduled read completed: ${value}`)),
          ]);
          const oneRead = fake.requests.length;
          assert.ok(oneRead > 0);
          if (newer) changeHostAddress(fake.fixtures, 0, '192.0.2.245');
          const liveResult = liveService.diff({ id: actor.id, name: actor.username }, original.id, {
            against: 'live',
            ...(newer ? { refresh: 'true' } : {}),
          });
          live = liveResult;
          void live.catch(() => undefined);
          await Promise.race([
            liveGate.fetched,
            liveResult.then(() => assert.fail('Live read completed before releasing the barrier.')),
          ]);
          await holder.client.$transaction(
            async (tx) => {
              await tx.$executeRaw`SET LOCAL statement_timeout TO '1s'`;
              await lockPanelConnection(tx);
              const [backend] = await tx.$queryRaw<{ pid: number }[]>`
                SELECT pg_catalog.pg_backend_pid() AS pid`;
              assert.ok(backend);
              const waiting = async () => {
                await tx.$executeRaw`SELECT pg_catalog.pg_stat_clear_snapshot()`;
                return tx.$queryRaw<{ pid: number; blocked_by: number[] }[]>`
                SELECT waiter.pid, pg_catalog.pg_blocking_pids(waiter.pid) AS blocked_by
                FROM pg_catalog.pg_locks own
                JOIN pg_catalog.pg_locks waiter USING (locktype, database, classid, objid, objsubid)
                JOIN pg_catalog.pg_stat_activity a ON a.pid = waiter.pid
                WHERE own.pid = ${backend.pid} AND own.locktype = 'advisory' AND own.granted
                  AND NOT waiter.granted AND waiter.pid IN (${livePid}, ${scheduledPid})
                  AND a.usename = current_user AND a.datname = current_database()`;
              };
              assert.notEqual(backend.pid, livePid);
              assert.notEqual(backend.pid, scheduledPid);
              liveGate.release();
              await until(
                'live backend to queue on the held connection lock',
                async () =>
                  (await waiting()).some(
                    ({ pid, blocked_by }) => pid === livePid && blocked_by.includes(backend.pid),
                  ),
                1_800,
              );
              scheduledGate.release();
              await until(
                'a distinct scheduled backend to queue on the same connection lock',
                async () =>
                  (await waiting()).some(
                    ({ pid, blocked_by }) =>
                      pid === scheduledPid &&
                      (blocked_by.includes(backend.pid) || blocked_by.includes(livePid)),
                  ),
                1_800,
              );
            },
            { timeout: 4_800 },
          );
          const [outcome, diff] = await Promise.all([scheduled, live]);
          assert.equal(outcome, publish ? 'created' : 'not_due');
          assert.equal(diff.summary.objects.changed, equal ? 0 : 1);
          const listing = await listSnapshots(owner);
          assert.equal(listing.total, publish ? 2 : 1);
          const created = await events();
          assert.equal(created.length, publish ? 2 : 1);
          if (publish) {
            const latest = found(listing.snapshots[0], 'scheduled snapshot');
            assert.equal(latest.kind, 'scheduled');
            assert.equal(latest.overallHash, diff.to.overallHash);
            assert.equal(found(created[1], 'second creation event').object?.id, latest.id);
          }
          if (!newer) assert.equal(fake.requests.length, oneRead);
          const prior = await db.panelSnapshot.findUniqueOrThrow({ where: { id: original.id } });
          assert.equal(prior.equalObservedAt?.toISOString() ?? null, equal ? diff.to.at : null);
          const connection = await db.panelConnection.findFirstOrThrow();
          assert.equal(connection.snapshotAppliedRevision, newer ? 3n : 2n);
          assert.equal(connection.snapshotReadRevision, connection.snapshotAppliedRevision);
          assert.equal(connection.snapshotPublishedRevision, publish ? 2n : 1n);
          t.mock.restoreAll();
          if (equal) {
            now += 1;
            await diffAgainst(owner, original.id, 'live');
            assert.equal(
              (
                await db.panelSnapshot.findUniqueOrThrow({ where: { id: original.id } })
              ).equalObservedAt?.toISOString(),
              diff.to.at,
            );
            assert.equal((await events()).length, 1);
          } else if (newer) {
            assert.equal(await scheduledService.runDue(), 'created', 'only a new read can publish');
            assert.equal((await events()).length, 2);
            assert.equal((await listSnapshots(owner)).total, 2);
          } else {
            assert.equal(await scheduledService.runDue(), 'not_due');
            assert.equal((await events()).length, 2);
            assert.equal(fake.requests.length, oneRead);
          }
        } finally {
          scheduledGate.release();
          liveGate.release();
          await Promise.allSettled([scheduled, live]);
          await Promise.all(actors.map((actor) => actor.close()));
        }
      } finally {
        try {
          await stop(instance);
        } finally {
          await fake.close();
        }
      }
    },
  );
}
