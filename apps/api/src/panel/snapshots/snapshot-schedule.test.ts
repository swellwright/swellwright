import 'reflect-metadata';

import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';

import { ApiErrorSchema, PanelConnectionViewSchema } from '@swellwright/contracts';
import { changeHostAddress, FakePanel } from '@swellwright/remnawave/test-support';

import { auditEvents, databaseUrl, found, restart, signInAs, stop } from '../../test-support.js';
import { connect, makeSecret, PASSPHRASE } from '../panel-test-support.js';
import { PanelReaderService } from '../panel-reader.service.js';
import {
  boot,
  connectTo,
  diffAgainst,
  elevate,
  listSnapshots,
  SNAPSHOT_ENV,
  takeSnapshot,
} from './snapshot-test-support.js';
import { PanelSnapshotsService } from './snapshots.service.js';

const T0 = Date.parse('2026-06-01T10:00:00.000Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function holdNextRead(t: TestContext, reader: PanelReaderService) {
  const state = reader.state.bind(reader);
  const fetched = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  t.mock.method(
    reader,
    'state',
    async (...args: Parameters<typeof state>) => {
      const result = await state(...args);
      fetched.resolve(undefined);
      await release.promise;
      return result;
    },
    { times: 1 },
  );
  return {
    fetched: fetched.promise,
    release: () => {
      release.resolve(undefined);
    },
  };
}

async function fixture(body: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const f = await setup();
  try {
    await body(f);
  } finally {
    await stop(f.booted.instance);
    await f.fake.close();
  }
}

async function setup() {
  let now = T0;
  const fake = await FakePanel.start();
  const booted = await boot(fake.token, {}, { snapshotClock: () => now });
  await connectTo(booted, fake.url);
  return {
    fake,
    booted,
    owner: booted.owner,
    reader: booted.instance.app.get(PanelReaderService),
    service: booted.instance.app.get(PanelSnapshotsService),
    advance: (ms: number) => (now += ms),
  };
}

it(
  'retains earlier equality when a newer live comparison finds changes',
  { skip: !databaseUrl },
  () =>
    fixture(async ({ fake, owner, service, advance }) => {
      const original = await takeSnapshot(owner);
      advance(2 * HOUR);
      assert.equal(
        (await diffAgainst(owner, original.id, 'live', '&refresh=true')).identical,
        true,
      );

      advance(21 * HOUR);
      changeHostAddress(fake.fixtures, 0, '192.0.2.245');
      assert.equal(
        (await diffAgainst(owner, original.id, 'live', '&refresh=true')).identical,
        false,
      );
      advance(HOUR);
      assert.equal(await service.runDue(), 'not_due', 'the matching observation still counts');
      advance(2 * HOUR);
      assert.equal(await service.runDue(), 'created', 'the changed observation did not defer it');
    }),
);

it('counts cache evidence once at fetchedAt, not when it is reused', { skip: !databaseUrl }, () =>
  fixture(async ({ fake, owner, service, advance }) => {
    const original = await takeSnapshot(owner);
    advance(HOUR);
    const observed = await diffAgainst(owner, original.id, 'live', '&refresh=true');
    const processedAt = advance(1_000);
    fake.requests.length = 0;
    const cached = await diffAgainst(owner, original.id, 'live');
    assert.equal(fake.requests.length, 0);
    assert.equal(cached.to.at, observed.to.at);
    assert.equal(
      (await listSnapshots(owner)).snapshots[0]?.checkedAt,
      new Date(processedAt).toISOString(),
    );

    changeHostAddress(fake.fixtures, 0, '192.0.2.245');
    advance(DAY - 1_001);
    assert.equal(await service.runDue(), 'not_due');
    advance(1);
    assert.equal(await service.runDue(), 'created');
  }),
);

it(
  'only defers for the same partial coverage, not a denied-to-failed transition',
  { skip: !databaseUrl },
  () =>
    fixture(async ({ fake, owner, service, advance }) => {
      fake.inject('/api/snippets', { kind: 'status', status: 403 });
      const original = await takeSnapshot(owner);
      assert.equal(original.coverage.snippets, 'denied');
      assert.equal(original.complete, false);

      advance(DAY);
      assert.equal(await service.runDue(), 'unchanged');
      advance(DAY);
      fake.clearInjections();
      fake.inject('/api/snippets', { kind: 'replace', body: { response: { snippets: 'nope' } } });
      assert.equal(await service.runDue(), 'created');
      const latest = found((await listSnapshots(owner)).snapshots[0], 'latest snapshot');
      assert.equal(latest.coverage.snippets, 'failed');
      assert.equal(latest.complete, false);
      assert.equal(
        latest.overallHash,
        original.overallHash,
        'the old hash cannot tell these apart',
      );
    }),
);

it('does not reuse equality across a mask key change', { skip: !databaseUrl }, (t) =>
  fixture(async ({ owner, service, reader, advance }) => {
    const original = await takeSnapshot(owner);
    advance(HOUR);
    await diffAgainst(owner, original.id, 'live', '&refresh=true');
    advance(DAY - HOUR);
    assert.equal(await service.runDue(), 'not_due');
    t.mock.getter(reader, 'maskKeyId', () => 'f00d00000000');
    assert.equal(await service.runDue(), 'created');
    const latest = found((await listSnapshots(owner)).snapshots[0], 'latest snapshot');
    assert.equal(latest.overallHash, original.overallHash, 'the old hash does not encode the key');
  }),
);

it(
  'an out-of-order matching diff does not move the deadline backwards',
  { skip: !databaseUrl },
  (t) =>
    fixture(async ({ fake, owner, reader, service, advance }) => {
      const original = await takeSnapshot(owner);
      advance(HOUR);
      const read = reader.state.bind(reader);
      const fetched = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      t.mock.method(
        reader,
        'state',
        async (...args: Parameters<typeof read>) => {
          const result = await read(...args);
          fetched.resolve(undefined);
          await release.promise;
          return result;
        },
        { times: 1 },
      );
      const older = diffAgainst(owner, original.id, 'live', '&refresh=true');
      try {
        await Promise.race([
          fetched.promise,
          older.then(() => assert.fail('Did not hold the read.')),
        ]);
        advance(HOUR);
        await diffAgainst(owner, original.id, 'live', '&refresh=true');
      } finally {
        release.resolve(undefined);
        await older;
      }
      advance(23 * HOUR);
      assert.equal(await service.runDue(), 'not_due');
      advance(HOUR);
      changeHostAddress(fake.fixtures, 0, '192.0.2.245');
      assert.equal(await service.runDue(), 'created');
    }),
);

it('a delayed live comparison cannot write to a replaced connection', { skip: !databaseUrl }, (t) =>
  fixture(async ({ fake, owner, reader, advance }) => {
    const original = await takeSnapshot(owner);
    advance(HOUR);
    const ref = await makeSecret(owner, 'replacement token', 'panel_token', fake.token);
    const read = reader.state.bind(reader);
    t.mock.method(
      reader,
      'state',
      async (...args: Parameters<typeof read>) => {
        const result = await read(...args);
        assert.equal((await connect(owner, fake.url, ref)).status, 200);
        return result;
      },
      { times: 1 },
    );
    const reply = await owner.get(`/panel/snapshots/${original.id}/diff?against=live&refresh=true`);
    assert.equal(reply.status, 409);
    const history = found((await listSnapshots(owner)).snapshots[0], 'historical snapshot');
    assert.equal(history.checkedAt, original.checkedAt);
  }),
);

it(
  'a delayed diff of a superseded snapshot does not persist an older comparison',
  { skip: !databaseUrl },
  (t) =>
    fixture(async ({ booted, owner, reader, advance }) => {
      const original = await takeSnapshot(owner);
      advance(HOUR);
      const read = reader.state.bind(reader);
      t.mock.method(
        reader,
        'state',
        async (...args: Parameters<typeof read>) => {
          const result = await read(...args);
          advance(1);
          await takeSnapshot(owner, 'the replacement latest');
          return result;
        },
        { times: 1 },
      );
      const diff = await diffAgainst(owner, original.id, 'live', '&refresh=true');
      assert.equal(diff.identical, true);
      const history =
        await booted.instance.isolated.database.client.panelSnapshot.findUniqueOrThrow({
          where: { id: original.id },
        });
      assert.equal(history.equalObservedAt, null);
      assert.equal(history.checkedAt?.toISOString(), original.checkedAt);
    }),
);

for (const prior of ['equal', 'different'] as const) {
  it(
    `a newer changed diff invalidates an older ${prior} scheduled observation at the same clock tick`,
    { skip: !databaseUrl },
    (t) =>
      fixture(async ({ fake, booted, owner, reader, service, advance }) => {
        const original = await takeSnapshot(owner);
        advance(HOUR);
        await diffAgainst(owner, original.id, 'live', '&refresh=true');
        advance(DAY);
        if (prior === 'different') changeHostAddress(fake.fixtures, 0, '192.0.2.245');
        const pause = holdNextRead(t, reader);
        const scheduled = service.runDue();
        try {
          await Promise.race([pause.fetched, scheduled.then((value) => assert.fail(value))]);
          changeHostAddress(fake.fixtures, 0, '192.0.2.246');
          const diff = await diffAgainst(owner, original.id, 'live', '&refresh=true');
          assert.equal(diff.summary.objects.changed, 1);
        } finally {
          pause.release();
          await scheduled;
        }
        assert.equal(await scheduled, 'not_due');
        const beforeRetry = await listSnapshots(owner);
        assert.equal(beforeRetry.total, 1);
        assert.equal(beforeRetry.snapshots[0]?.changesSince, 1);
        const events = (await auditEvents(booted.instance)).filter(
          ({ action }) => action === 'panel.snapshot.created',
        );
        assert.equal(events.length, 1);
        const row = await booted.instance.isolated.database.client.panelSnapshot.findUniqueOrThrow({
          where: { id: original.id },
        });
        assert.equal(row.equalObservedAt?.getTime(), T0 + HOUR, 'the proven equality is retained');
        assert.equal(
          await service.runDue(),
          'created',
          'the stale matching read did not postpone this',
        );
      }),
  );
}

it(
  'a stale manual snapshot conflicts without publication even when fetchedAt ties',
  { skip: !databaseUrl },
  (t) =>
    fixture(async ({ fake, booted, owner, reader, advance }) => {
      const original = await takeSnapshot(owner);
      advance(HOUR);
      const pause = holdNextRead(t, reader);
      const older = owner.post('/panel/snapshots', { label: 'obsolete' });
      let latest: Awaited<ReturnType<typeof takeSnapshot>>;
      try {
        await Promise.race([
          pause.fetched,
          older.then(({ status }) => assert.fail(`HTTP ${String(status)}`)),
        ]);
        changeHostAddress(fake.fixtures, 0, '192.0.2.245');
        latest = await takeSnapshot(owner, 'newer');
      } finally {
        pause.release();
        await older;
      }
      const rejected = await older;
      assert.equal(rejected.status, 409);
      assert.equal(ApiErrorSchema.parse(rejected.body).error.code, 'conflict');
      assert.deepEqual(
        (await listSnapshots(owner)).snapshots.map(({ id }) => id),
        [latest.id, original.id],
      );
      const events = (await auditEvents(booted.instance)).filter(
        ({ action }) => action === 'panel.snapshot.created',
      );
      assert.equal(events.length, 2);
    }),
);

it(
  'keeps the authoritative revision and newest ordering across restart and a backwards clock',
  { skip: !databaseUrl, timeout: 15_000 },
  async () => {
    let now = T0;
    const fake = await FakePanel.start();
    const booted = await boot(fake.token, {}, { snapshotClock: () => now });
    let { instance } = booted;
    try {
      await connectTo(booted, fake.url);
      const readConnection = async (client: typeof booted.owner) =>
        PanelConnectionViewSchema.parse((await client.get('/panel/connection')).body);
      const before = await readConnection(booted.owner);
      const original = await takeSnapshot(booted.owner);
      assert.equal((await readConnection(booted.owner)).updatedAt, before.updatedAt);
      now += HOUR;
      await diffAgainst(booted.owner, original.id, 'live', '&refresh=true');
      const beforeRestart =
        await instance.isolated.database.client.panelConnection.findFirstOrThrow();
      assert.equal(beforeRestart.snapshotAppliedRevision, 2n);
      assert.equal((await readConnection(booted.owner)).updatedAt, before.updatedAt);

      // The restarted process has a fresh cache and a regressed local system clock.
      now = T0 - 1;
      instance = await restart(instance, SNAPSHOT_ENV, { snapshotClock: () => now });
      const owner = await signInAs(instance, 'owner', booted.ownerSecret);
      await elevate(instance, owner, booted.ownerSecret);
      assert.equal((await owner.post('/vault/unseal', { passphrase: PASSPHRASE })).status, 200);
      changeHostAddress(fake.fixtures, 0, '192.0.2.245');
      const newer = await takeSnapshot(owner);
      assert.deepEqual(
        (await listSnapshots(owner)).snapshots.map(({ id }) => id),
        [newer.id, original.id],
      );
      assert.equal(Date.parse(newer.createdAt), T0 + 1);
      assert.notEqual(newer.overallHash, original.overallHash);
      const afterRestart =
        await instance.isolated.database.client.panelConnection.findFirstOrThrow();
      assert.equal(afterRestart.snapshotReadRevision, 3n);
      assert.equal(afterRestart.snapshotAppliedRevision, 3n);
    } finally {
      try {
        await stop(instance);
      } finally {
        await fake.close();
      }
    }
  },
);

it(
  'a cached read can establish the first equality once at its fetch time',
  { skip: !databaseUrl },
  () =>
    fixture(async ({ booted, fake, owner, reader, service, advance }) => {
      const original = await takeSnapshot(owner);
      advance(HOUR);
      const value = await reader.state(null, true);
      const db = booted.instance.isolated.database.client;
      const get = () => db.panelSnapshot.findUniqueOrThrow({ where: { id: original.id } });
      assert.equal((await get()).equalObservedAt, null);
      advance(1_000);
      fake.requests.length = 0;
      for (let i = 0; i < 2; i += 1) {
        const comparison = await diffAgainst(owner, original.id, 'live');
        assert.equal(comparison.to.at, value.fetchedAt);
        assert.equal((await get()).equalObservedAt?.toISOString(), value.fetchedAt);
        advance(1_000);
      }
      assert.equal(fake.requests.length, 0);
      advance(DAY - 3_001);
      assert.equal(await service.runDue(), 'not_due');
      advance(1);
      assert.equal(await service.runDue(), 'unchanged');
      assert.equal((await listSnapshots(owner)).total, 1);
      assert.equal(
        (await auditEvents(booted.instance)).filter(
          ({ action }) => action === 'panel.snapshot.created',
        ).length,
        1,
      );
    }),
);

it(
  'publishes a shared changed observation once after the cached diff, even if the new row is deleted',
  { skip: !databaseUrl, timeout: 15_000 },
  (t) =>
    fixture(async ({ fake, booted, owner, reader, service, advance }) => {
      const original = await takeSnapshot(owner);
      const saved = async () =>
        (await auditEvents(booted.instance)).filter(
          ({ action }) => action === 'panel.snapshot.created',
        );
      const db = booted.instance.isolated.database.client;
      advance(DAY);
      changeHostAddress(fake.fixtures, 0, '192.0.2.245');
      fake.requests.length = 0;

      const gates = [0, 1].map(() => ({
        fetched: Promise.withResolvers<undefined>(),
        release: Promise.withResolvers<undefined>(),
      }));
      const read = reader.state.bind(reader);
      let scheduleCalls = 0;
      t.mock.method(
        reader,
        'state',
        async (...[actor, refresh, expectedConnectionId]: Parameters<typeof read>) => {
          if (actor !== null) return read(actor, refresh, expectedConnectionId);
          const gate = gates[scheduleCalls++];
          if (!gate) return read(actor, refresh, expectedConnectionId);
          // The late scheduler gets the real, same cached observation, not a synthetic revision.
          const observation = await read(
            actor,
            scheduleCalls === 1 && refresh,
            expectedConnectionId,
          );
          gate.fetched.resolve(undefined);
          await gate.release.promise;
          return observation;
        },
      );
      const [firstGate, lateGate] = gates;
      assert.ok(firstGate && lateGate);
      const first = service.runDue();
      let late: ReturnType<typeof service.runDue> | undefined;
      try {
        await Promise.race([firstGate.fetched.promise, first.then((value) => assert.fail(value))]);
        const fetchedRequests = fake.requests.length;
        assert.ok(fetchedRequests > 0);
        late = service.runDue();
        await Promise.race([lateGate.fetched.promise, late.then((value) => assert.fail(value))]);
        const comparison = await diffAgainst(owner, original.id, 'live');
        assert.equal(comparison.summary.objects.changed, 1);
        assert.equal(fake.requests.length, fetchedRequests, 'only one actual observation');
        const accepted = await db.panelConnection.findFirstOrThrow();
        assert.equal(accepted.snapshotReadRevision, 2n);
        assert.equal(accepted.snapshotAppliedRevision, accepted.snapshotReadRevision);
        assert.equal((await saved()).length, 1);

        firstGate.release.resolve(undefined);
        assert.equal(await first, 'created');
        const scheduled = found((await listSnapshots(owner)).snapshots[0], 'scheduled snapshot');
        assert.equal(scheduled.kind, 'scheduled');
        assert.equal(scheduled.overallHash, comparison.to.overallHash);
        assert.equal((await saved()).length, 2);
        await elevate(booted.instance, owner, booted.ownerSecret);
        assert.equal((await owner.call('DELETE', `/panel/snapshots/${scheduled.id}`)).status, 204);

        lateGate.release.resolve(undefined);
        assert.equal(await late, 'not_due');
        assert.equal((await listSnapshots(owner)).total, 1);
        assert.equal((await saved()).length, 2, 'deleting the row must not authorize replay');
        assert.equal(fake.requests.length, fetchedRequests);
        const final = await db.panelConnection.findFirstOrThrow();
        assert.equal(final.snapshotReadRevision, accepted.snapshotReadRevision);
        assert.equal(final.snapshotAppliedRevision, accepted.snapshotAppliedRevision);
      } finally {
        firstGate.release.resolve(undefined);
        lateGate.release.resolve(undefined);
        await Promise.allSettled([first, late]);
      }
    }),
);

for (const change of ['connection', 'latest'] as const) {
  it(`discards a delayed scheduled read after the ${change} changed`, { skip: !databaseUrl }, (t) =>
    fixture(async ({ fake, booted, owner, reader, service, advance }) => {
      await takeSnapshot(owner);
      const ref = await makeSecret(owner, 'replacement token', 'panel_token', fake.token);
      advance(DAY);
      changeHostAddress(fake.fixtures, 0, '192.0.2.245');
      const read = reader.state.bind(reader);
      const fetched = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      t.mock.method(reader, 'state', async (...args: Parameters<typeof read>) => {
        const result = await read(...args);
        if (args[0] === null) {
          fetched.resolve(undefined);
          await release.promise;
        }
        return result;
      });
      const scheduled = service.runDue();
      try {
        await Promise.race([fetched.promise, scheduled.then((outcome) => assert.fail(outcome))]);
        if (change === 'connection') {
          assert.equal((await connect(booted.owner, fake.url, ref)).status, 200);
        } else {
          advance(1);
          await takeSnapshot(owner, 'the new latest');
        }
      } finally {
        release.resolve(undefined);
        await scheduled;
      }
      assert.equal(await scheduled, change === 'connection' ? 'unconfigured' : 'not_due');
      assert.equal((await listSnapshots(owner)).total, change === 'connection' ? 1 : 2);
    }),
  );
}
