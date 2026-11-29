import 'reflect-metadata';

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createManagedRuntimeFixture } from '@swellwright/db/testing';

import { runConfiguredAdmin } from './admin.js';
import { createApp } from './bootstrap.js';
import { loadConfig } from './config.js';

const ownerUrl = process.env['SW_TEST_RUNTIME_ACL_DATABASE_URL'];
// CI gives the CONNECT revocation scenario a login no other test process uses.
const runtimeUrl =
  process.env['SW_TEST_CONNECT_RUNTIME_URL'] ?? process.env['SW_TEST_RUNTIME_DATABASE_URL'];

function config(url: string) {
  return loadConfig(
    {
      SW_DATABASE_URL: url,
      SW_LOG_LEVEL: 'silent',
      SW_ENGINE_ENABLED: 'false',
      SW_UPDATE_CHECK: 'false',
    },
    'fixture',
  );
}

it(
  'uses a separate runtime login for configured startup, fresh readiness and admin',
  {
    skip: !ownerUrl || !runtimeUrl,
  },
  async (t) => {
    assert.ok(ownerUrl && runtimeUrl);
    const fixture = await createManagedRuntimeFixture(ownerUrl, runtimeUrl);
    t.after(() => fixture.isolated.drop());
    const owner = config(fixture.ownerUrl);
    const runtime = config(fixture.runtimeUrl);
    const fixtureDb = fixture.isolated.database.client;
    const errors: string[] = [];
    const output: string[] = [];
    const io = {
      out: (line: string) => {
        output.push(line);
      },
      err: (line: string) => {
        errors.push(line);
      },
    };
    const account = await fixtureDb.user.create({ data: { username: 'sample', role: 'operator' } });

    await t.test('rejects the owner before any startup seed or CLI operation', async () => {
      await assert.rejects(createApp(owner), { code: 'UNSAFE_DATABASE_ROLE' });
      assert.equal(await fixtureDb.script.count(), 0);
      assert.equal(await fixtureDb.baselineProfile.count(), 0);
      assert.equal(await runConfiguredAdmin(['reset-credentials', account.username], owner, io), 1);
      assert.equal(await fixtureDb.invitation.count(), 0);
      assert.equal(await fixtureDb.auditEvent.count(), 0);
      assert.deepEqual(errors.splice(0), ['Database startup check failed (UNSAFE_DATABASE_ROLE).']);
      assert.deepEqual(output.splice(0), []);
    });

    await t.test(
      'refuses a separate runtime login configured to default to read-only',
      async () => {
        const readOnlyUrl = new URL(fixture.runtimeUrl);
        const options = readOnlyUrl.searchParams.get('options') ?? '';
        readOnlyUrl.searchParams.set(
          'options',
          `${options} -c default_transaction_read_only=on`.trim(),
        );
        const readOnly = config(readOnlyUrl.toString());
        await assert.rejects(createApp(readOnly), { code: 'DATABASE_READ_ONLY' });
        assert.equal(await fixtureDb.script.count(), 0);
        assert.equal(
          await runConfiguredAdmin(['reset-credentials', account.username], readOnly, io),
          1,
        );
        assert.equal(await fixtureDb.invitation.count(), 0);
        assert.deepEqual(errors.splice(0), ['Database startup check failed (DATABASE_READ_ONLY).']);
        assert.deepEqual(output.splice(0), []);
      },
    );

    await t.test(
      'admits the runtime login, then reports ACL drift without changing liveness',
      async (scenario) => {
        const app = await createApp(runtime);
        try {
          await app.listen(0, '127.0.0.1');
          const base = new URL('/api/v1/', await app.getUrl());
          const ready = () => fetch(new URL('ready', base));
          const ok = await ready();
          assert.equal(ok.status, 200);
          await ok.json();
          assert.ok(
            (await fixtureDb.script.count()) > 0,
            'startup seed ran using the runtime login',
          );
          assert.equal(
            await runConfiguredAdmin(['reset-credentials', account.username], runtime, io),
            0,
          );
          assert.deepEqual(errors.splice(0), []);
          assert.equal(await fixtureDb.invitation.count(), 1);
          assert.equal(
            await fixtureDb.auditEvent.count({ where: { action: 'user.credentials.reset' } }),
            1,
          );
          // The command emits a synthetic invitation; never include its contents in diagnostics.
          assert.equal(
            output.some((line) => line.startsWith('Credentials of ')),
            true,
          );

          await scenario.test(
            'rechecks CONNECT on an open session and distinguishes a fresh login',
            async (probe) => {
              const tested = await fixture.withRuntimeConnectRevoked(async () => {
                const response = await ready();
                assert.equal(response.status, 503);
                const body = (await response.json()) as {
                  checks: { postgres?: { error?: string } };
                };
                // Only a previously authenticated backend can calculate this reason after REVOKE.
                assert.equal(body.checks.postgres?.error, 'DATABASE_CONNECT_DENIED');
                const health = await fetch(new URL('health', base));
                assert.equal(health.status, 200);
                assert.deepEqual(await health.json(), { status: 'ok' });
                await assert.rejects(createApp(runtime), { code: 'DATABASE_UNAVAILABLE' });
              });
              if (!tested)
                probe.skip('Requires one direct owner CONNECT grant and no PUBLIC CONNECT.');
            },
          );

          await fixture.revokeAuditRead();
          const down = await ready();
          assert.equal(down.status, 503);
          const status = (await down.json()) as { checks: { postgres?: { error?: string } } };
          assert.equal(status.checks.postgres?.error, 'DATABASE_ACL_INVALID');
          const health = await fetch(new URL('health', base));
          assert.equal(health.status, 200);
          assert.deepEqual(await health.json(), { status: 'ok' });
        } finally {
          await app.close();
        }
      },
    );
  },
);
