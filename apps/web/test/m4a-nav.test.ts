import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { TFunction } from 'i18next';

import type { Permission } from '@swellwright/contracts';
import type { Namespace } from '@swellwright/i18n';

import { navFor } from '../src/nav.js';
import { ROUTES } from '../src/routes.js';

const t = ((key: string) => key) as unknown as TFunction<Namespace[]>;

const entries = (permissions: readonly Permission[]) =>
  navFor(permissions, t)
    .flatMap((section) => section.items)
    .filter((item) => item.id === 'm4a');

describe('the navigation to the M4a screen', () => {
  it('is shown to a role that can read runs, and to no other', () => {
    const shown = entries(['runs:read']);
    assert.equal(shown.length, 1);
    assert.deepEqual(
      shown.map((item) => item.href),
      [ROUTES.DASHBOARD.OPERATIONS.M4A],
    );
    assert.equal(ROUTES.DASHBOARD.OPERATIONS.M4A, '/dashboard/operations/m4a');
    assert.deepEqual(entries([]), []);
    // Being able to run commands on a server, or to read servers, does not open it.
    assert.deepEqual(entries(['servers:read', 'servers:exec']), []);
  });
});
