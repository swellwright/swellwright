import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';

import { judgePermission, makePermission, permissionDigest } from './arm-policy.js';

const current = {
  launchId: randomUUID(),
  generation: 3,
  clusterId: '7000000000000000001',
  slot: 'lab-vps',
  designationDigest: 'd'.repeat(64),
};
const granted = (change: Partial<typeof current> = {}) =>
  makePermission({ ...current, ...change, grantedAt: '2026-12-31T10:00:00.000Z' });

it('is strict: the permission is given again after every start (decision of the owner, 2026-12-31)', () => {
  assert.deepEqual(judgePermission(granted(), current), { ok: true });
  assert.deepEqual(judgePermission(granted({ launchId: randomUUID() }), current), {
    ok: false,
    reason: 'permission_other_launch',
  });
});

it('names each way a permission is not for this application', () => {
  assert.deepEqual(judgePermission(undefined, current), { ok: false, reason: 'permission_absent' });
  assert.deepEqual(judgePermission(granted({ generation: 2 }), current), {
    ok: false,
    reason: 'permission_other_generation',
  });
  assert.deepEqual(judgePermission(granted({ clusterId: '7000000000000000002' }), current), {
    ok: false,
    reason: 'permission_other_cluster',
  });
  assert.deepEqual(judgePermission(granted({ slot: 'other' }), current), {
    ok: false,
    reason: 'permission_other_cluster',
  });
  // An address or a server ID added or taken away changes the designation, and the permission with it.
  assert.deepEqual(judgePermission(granted({ designationDigest: 'e'.repeat(64) }), current), {
    ok: false,
    reason: 'permission_other_designation',
  });
});

it('tells damage from a decision: a wrong form, a missing field, an edited value, an extra field', () => {
  const good = granted();
  for (const damaged of [
    null,
    [],
    'x',
    {},
    { ...good, digest: 'f'.repeat(64) },
    { ...good, generation: 4 },
    { ...good, launchId: 'not-a-uuid' },
    { ...good, extra: true },
    { ...good, grantedAt: 'yesterday' },
    { ...good, version: 2 },
    Object.fromEntries(Object.entries(good).filter(([name]) => name !== 'digest')),
  ]) {
    assert.deepEqual(judgePermission(damaged, current), {
      ok: false,
      reason: 'permission_damaged',
    });
  }
});

it('has a digest over every field but itself, so no field can change unseen', () => {
  const { digest, ...body } = granted();
  assert.equal(digest, permissionDigest(body));
  for (const key of Object.keys(body) as (keyof typeof body)[]) {
    const changed = {
      ...body,
      [key]: key === 'version' ? 2 : key === 'generation' ? 9 : `${body[key]}0`,
    };
    assert.notEqual(permissionDigest(changed), digest, key);
  }
});
