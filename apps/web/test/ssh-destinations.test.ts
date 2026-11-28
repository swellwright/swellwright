import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';

import { QueryClient } from '@tanstack/react-query';

import type { Permission, ServerSecretDestinationList } from '@swellwright/contracts';

import { ApiRequestError, listServerSecretDestinations, StepUpCancelledError } from '../src/api.js';
import { StepUpWaiters } from '../src/auth/step-up-waiters.js';
import {
  reviewSshDestination,
  runSshDestinationReview,
  sshDestinationAccess,
  sshDestinationQueryKey,
} from '../src/fleet/ssh-destination-review.js';

const SERVER = '00000000-0000-4000-8000-000000000001';
const SECRET = '00000000-0000-4000-8000-000000000002';
const PIN = 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const ENDPOINT = `/api/v1/servers/${SERVER}/secret-destinations/${SECRET}/ssh`;
const VAULT_MANAGER = ['servers:read', 'vault:manage'] as const;

function listed(): ServerSecretDestinationList {
  return {
    serverId: SERVER,
    sshDestinationRevision: 12,
    address: '192.0.2.20',
    sshPort: 2222,
    hostKeys: [
      {
        id: '00000000-0000-4000-8000-000000000003',
        algorithm: 'ssh-ed25519',
        fingerprintSha256: PIN,
        source: 'manual',
        acceptedBy: null,
        acceptedAt: '2026-01-01T00:00:00Z',
      },
    ],
    destinations: [
      {
        secret: {
          id: SECRET,
          name: 'Example SSH login',
          type: 'ssh_key',
          expiresAt: null,
          expired: false,
          expiresInDays: null,
        },
        state: 'stale',
        purpose: 'ssh',
        approvedRevision: 7,
        approvedAt: '2026-01-01T00:00:00Z',
        approvedBy: null,
        source: 'confirmed',
        usedBy: [
          {
            accessId: '00000000-0000-4000-8000-000000000004',
            username: 'example',
            role: 'login',
          },
        ],
      },
    ],
  };
}

function opened(action: 'approve' | 'revoke', list = listed()) {
  const review = reviewSshDestination(action, list, SECRET, VAULT_MANAGER);
  assert.ok(review, `a vault manager can review a ${action} action`);
  return review;
}

function transport(t: TestContext, ...responses: Response[]) {
  const calls: { url: string; method: string | undefined; body: unknown }[] = [];
  t.mock.method(globalThis, 'fetch', (url: string, init?: RequestInit) => {
    calls.push({
      url,
      method: init?.method,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body,
    });
    const response = responses.shift();
    assert.ok(response, 'no unplanned HTTP request');
    return Promise.resolve(response);
  });
  return calls;
}

const refusal = (status: number, code: string) =>
  Response.json({ error: { code, message: 'Request refused.', requestId: 'example' } }, { status });
const saved = () => Response.json(listed().destinations[0]);
const passThrough = <T>(send: () => Promise<T>): Promise<T> => send();
const current = () => true;
const unchanged = () => Promise.resolve();

describe('reviewing a stored SSH credential destination', () => {
  it('loads metadata from the server destination route and drops uncontracted fields', async (t) => {
    const list = listed();
    const [row] = list.destinations;
    assert.ok(row);
    const calls = transport(
      t,
      Response.json({
        ...list,
        destinations: [{ ...row, secret: { ...row.secret, value: 'not view metadata' } }],
      }),
    );
    assert.deepEqual(await listServerSecretDestinations(SERVER), list);
    assert.deepEqual(calls, [
      {
        url: `/api/v1/servers/${SERVER}/secret-destinations`,
        method: 'GET',
        body: undefined,
      },
    ]);
  });

  it('the existing vault invalidation marks cached destination metadata for refresh', async () => {
    const queryClient = new QueryClient();
    const key = sshDestinationQueryKey(SERVER);
    queryClient.setQueryData(key, listed());
    await queryClient.invalidateQueries({ queryKey: ['vault'] });
    assert.equal(queryClient.getQueryState(key)?.isInvalidated, true);
    queryClient.clear();
  });

  it('does not accept a destination response for a different server', async (t) => {
    transport(t, Response.json({ ...listed(), serverId: '00000000-0000-4000-8000-000000000005' }));
    await assert.rejects(listServerSecretDestinations(SERVER), /different server/);
  });

  for (const [name, permissions, canRead] of [
    ['a server reader', ['servers:read'], true],
    ['an inventory writer', ['servers:read', 'servers:write'], true],
    ['a user with vault reveal alone', ['servers:read', 'vault:reveal'], true],
    ['a vault manager without server read', ['vault:manage'], false],
  ] as const satisfies readonly (readonly [string, readonly Permission[], boolean])[]) {
    it(`${name} cannot approve or revoke`, (t) => {
      const calls = transport(t);
      assert.deepEqual(sshDestinationAccess(permissions), { canRead, canManage: false });
      assert.equal(reviewSshDestination('approve', listed(), SECRET, permissions), undefined);
      assert.equal(reviewSshDestination('revoke', listed(), SECRET, permissions), undefined);
      assert.deepEqual(calls, []);
    });
  }

  it('withholds approval if no key is pinned but allows withdrawal of a stale approval', () => {
    const list = { ...listed(), hostKeys: [] };
    assert.equal(reviewSshDestination('approve', list, SECRET, VAULT_MANAGER), undefined);
    assert.equal(opened('revoke', list).expectedRevision, 7);
  });

  it('does not offer a new approval for an unused secret, or revoke a missing approval', () => {
    const list = listed();
    const [row] = list.destinations;
    assert.ok(row);
    assert.equal(
      reviewSshDestination(
        'approve',
        { ...list, destinations: [{ ...row, usedBy: [] }] },
        SECRET,
        VAULT_MANAGER,
      ),
      undefined,
    );
    assert.equal(
      reviewSshDestination(
        'revoke',
        { ...list, destinations: [{ ...row, state: 'missing', approvedRevision: null }] },
        SECRET,
        VAULT_MANAGER,
      ),
      undefined,
    );
  });

  it('opening a review does not write, and confirmation uses the captured address, port, pins and revision', async (t) => {
    const calls = transport(t, saved());
    const list = listed();
    const review = opened('approve', list);
    assert.deepEqual(calls, [], 'opening a review does not approve it');

    // A re-render (or replacement in the query cache) must not rewrite the confirmation.
    const [pin] = list.hostKeys;
    assert.ok(pin);
    pin.fingerprintSha256 = 'SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
    Object.assign(list, { sshDestinationRevision: 13, address: '192.0.2.21', sshPort: 2200 });
    assert.deepEqual(review.destination, {
      revision: 12,
      address: '192.0.2.20',
      sshPort: 2222,
      hostKeys: [{ algorithm: 'ssh-ed25519', fingerprintSha256: PIN }],
    });
    assert.deepEqual(Object.keys(review.secret).sort(), ['id', 'name', 'type']);
    assert.equal(
      await runSshDestinationReview(review, {
        elevate: passThrough,
        isCurrent: current,
        refresh: unchanged,
      }),
      'applied',
    );
    assert.deepEqual(calls, [{ url: ENDPOINT, method: 'PUT', body: { expectedRevision: 12 } }]);
  });

  it('withdraws the shown stale approval, not the current SSH revision or a later approval', async (t) => {
    const list = listed();
    const review = opened('revoke', list);
    const [row] = list.destinations;
    assert.ok(row);
    row.approvedRevision = 12;
    const calls = transport(t, new Response(null, { status: 204 }));
    await runSshDestinationReview(review, {
      elevate: passThrough,
      isCurrent: current,
      refresh: unchanged,
    });
    assert.deepEqual(calls, [
      { url: `${ENDPOINT}?expectedRevision=7`, method: 'DELETE', body: undefined },
    ]);
  });

  for (const action of ['approve', 'revoke'] as const) {
    it(`reloads on ${action} conflict but cannot silently write the refreshed revision`, async (t) => {
      const success = action === 'approve' ? saved() : new Response(null, { status: 204 });
      const calls = transport(t, refusal(409, 'destination_changed'), success);
      let list = listed();
      const environment = {
        elevate: passThrough,
        isCurrent: current,
        refresh: () => {
          list = { ...listed(), sshDestinationRevision: 15 };
          const [row] = list.destinations;
          assert.ok(row);
          row.approvedRevision = 14;
          return Promise.resolve();
        },
      };
      assert.equal(await runSshDestinationReview(opened(action, list), environment), 'changed');
      assert.equal(list.sshDestinationRevision, 15, 'refresh ran before reporting the conflict');
      assert.deepEqual(calls, [
        action === 'approve'
          ? { url: ENDPOINT, method: 'PUT', body: { expectedRevision: 12 } }
          : { url: `${ENDPOINT}?expectedRevision=7`, method: 'DELETE', body: undefined },
      ]);

      // A new confirmation, carrying the newly reviewed state, is the only next write.
      assert.equal(await runSshDestinationReview(opened(action, list), environment), 'applied');
      assert.deepEqual(
        calls[1],
        action === 'approve'
          ? { url: ENDPOINT, method: 'PUT', body: { expectedRevision: 15 } }
          : { url: `${ENDPOINT}?expectedRevision=14`, method: 'DELETE', body: undefined },
      );
    });
  }

  it('passes a server-side forbidden response through without refreshing, retrying or requesting step-up', async (t) => {
    const calls = transport(t, refusal(403, 'forbidden'));
    const waiters = new StepUpWaiters();
    await assert.rejects(
      runSshDestinationReview(opened('approve'), {
        elevate: (send) =>
          waiters.run(send, (e) => e instanceof ApiRequestError && e.code === 'step_up_required'),
        isCurrent: current,
        refresh: () => assert.fail('a permission error is not a revision conflict'),
      }),
      { status: 403, code: 'forbidden' },
    );
    assert.equal(waiters.pending, false);
    assert.equal(calls.length, 1);
  });

  for (const [outcome, name] of [
    ['confirmed', 'step-up resends only the same review after the code is accepted'],
    ['closed', 'no write when step-up completes after the drawer closes'],
    ['cancelled', 'no write when the step-up prompt is cancelled'],
  ] as const) {
    it(name, async (t) => {
      const calls = transport(t, refusal(403, 'step_up_required'), saved());
      const waiters = new StepUpWaiters();
      let active = true;
      const asked = new Promise<void>((resolve) => {
        waiters.subscribe(() => {
          if (waiters.pending) resolve();
        });
      });
      const pending = runSshDestinationReview(opened('approve'), {
        elevate: (send) =>
          waiters.run(send, (e) => e instanceof ApiRequestError && e.code === 'step_up_required'),
        isCurrent: () => active,
        refresh: unchanged,
      });
      await asked;
      if (outcome === 'closed') active = false;
      if (outcome === 'cancelled') {
        waiters.rejectAll(new StepUpCancelledError());
      } else {
        waiters.resolveAll();
      }
      if (outcome === 'confirmed') {
        assert.equal(await pending, 'applied');
        assert.deepEqual(calls, [
          { url: ENDPOINT, method: 'PUT', body: { expectedRevision: 12 } },
          { url: ENDPOINT, method: 'PUT', body: { expectedRevision: 12 } },
        ]);
      } else {
        await assert.rejects(pending, StepUpCancelledError);
        assert.equal(calls.length, 1, 'no write after a closed review or cancelled code prompt');
      }
    });
  }

  it('cannot send a confirmation after its scope is already gone', async (t) => {
    const calls = transport(t);
    await assert.rejects(
      runSshDestinationReview(opened('revoke'), {
        elevate: passThrough,
        isCurrent: () => false,
        refresh: unchanged,
      }),
      StepUpCancelledError,
    );
    assert.deepEqual(calls, []);
  });
});
