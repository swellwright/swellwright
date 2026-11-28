import 'reflect-metadata';

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { PanelCache } from './panel-cache.js';

it('does not let a pending read of an old connection join a current cache entry', async () => {
  const cache = new PanelCache();
  const pending = Promise.withResolvers<string>();
  cache.forConnection('current');
  const old = cache.joinOrStart('old', 'nodes', () => pending.promise);
  const current = cache.joinOrStart('current', 'nodes', () => Promise.resolve('current'));
  pending.resolve('old');
  assert.deepEqual(await Promise.all([old, current]), ['old', 'current']);
});
