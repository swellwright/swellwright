import 'reflect-metadata';

import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { Database, Prisma } from '@swellwright/db';

import { lockAccount } from './auth/account-lock.js';
import {
  fixtureMode,
  joinFixture,
  overlapSkip,
  raceBehindAccountLock,
  restart,
  runtimeFixtures,
  start,
  stop,
} from './test-support.js';
import { DATABASE } from './tokens.js';

function fixtureUrl(role: string): string {
  const url = new URL('postgresql://example.invalid/disposable');
  url.username = role;
  return url.toString();
}

const owner = fixtureUrl('owner');
const runtime = fixtureUrl('runtime');
const legacy = fixtureUrl('legacy');

it('selects only the explicitly configured pair for runtime fixtures', () => {
  const mode = fixtureMode({
    SW_TEST_RUNTIME_ACL_DATABASE_URL: owner,
    SW_TEST_RUNTIME_DATABASE_URL: runtime,
    SW_TEST_DATABASE_URL: legacy,
  });
  assert.deepEqual(mode, { mode: 'runtime', ownerUrl: owner, runtimeUrl: runtime });
});

it('rejects partial or identical split settings even when the legacy URL is set', () => {
  for (const env of [
    { SW_TEST_RUNTIME_ACL_DATABASE_URL: owner },
    { SW_TEST_RUNTIME_DATABASE_URL: runtime },
    { SW_TEST_RUNTIME_ACL_DATABASE_URL: owner, SW_TEST_RUNTIME_DATABASE_URL: owner },
  ]) {
    assert.throws(
      () => fixtureMode({ SW_TEST_DATABASE_URL: legacy, ...env }),
      /distinct test login URLs/u,
    );
  }
});

it('keeps the owner-only local mode and skips when no test database is configured', () => {
  assert.deepEqual(fixtureMode({}), { mode: 'off' });
  assert.deepEqual(
    fixtureMode({
      SW_TEST_DATABASE_URL: legacy,
      SW_TEST_RUNTIME_ACL_DATABASE_URL: '',
      SW_TEST_RUNTIME_DATABASE_URL: '',
    }),
    { mode: 'legacy-owner', url: legacy },
  );
});

it('refuses an application database URL override before creating a fixture', async () => {
  await assert.rejects(start({ SW_DATABASE_URL: owner }), /cannot override the fixture database/u);
});

interface ConnectionIdentity {
  readonly role: string;
  readonly same_login: boolean;
  readonly backend: number;
}

async function identity(
  client: Pick<Prisma.TransactionClient, '$queryRaw'>,
): Promise<ConnectionIdentity> {
  const [row] = await client.$queryRaw<ConnectionIdentity[]>`
    SELECT current_user::text AS role, current_user = session_user AS same_login,
           pg_catalog.pg_backend_pid() AS backend`;
  assert.ok(row);
  assert.equal(row.same_login, true);
  return row;
}

it(
  'keeps API start, restart and overlap actors on the same separate runtime login',
  {
    skip: !runtimeFixtures ? 'requires the explicit owner/runtime PostgreSQL URLs' : overlapSkip,
  },
  async () => {
    let instance = await start();
    try {
      assert.equal(instance.isolated.mode, 'runtime');
      const firstDb = instance.app.get<Database>(DATABASE);
      assert.equal(firstDb === instance.isolated.database, true);
      const first = await identity(firstDb.client);
      const administrative = await instance.isolated.withOwner(identity);
      assert.equal(first.role === administrative.role, false);

      const joined = await joinFixture(instance, {}, {});
      try {
        const second = joined.get<Database>(DATABASE);
        const secondIdentity = await identity(second.client);
        assert.equal(secondIdentity.role === first.role, true);
        assert.notEqual(secondIdentity.backend, first.backend);

        const userId = '00000000-0000-4000-8000-000000000001';
        const raced = await raceBehindAccountLock(
          instance,
          userId,
          async (holder) => {
            const locked = await identity(holder);
            assert.equal(locked.role === first.role, true);
            assert.notEqual(locked.backend, secondIdentity.backend);
          },
          () =>
            second.client.$transaction(async (tx) => {
              await lockAccount(tx, userId);
              return identity(tx);
            }),
        );
        assert.equal(raced.role === first.role, true);
      } finally {
        await joined.close();
      }

      instance = await restart(instance);
      const restarted = await identity(instance.app.get<Database>(DATABASE).client);
      assert.equal(restarted.role === first.role, true);
      assert.equal((await instance.client().get('/health')).status, 200);
    } finally {
      await stop(instance);
    }
  },
);
