import assert from 'node:assert/strict';
import { it } from 'node:test';

import { assertPredecessorChecks } from './migration-upgrade.js';
import { type RuntimeAclClient } from './runtime-acl.js';

const schema = 'fixture_data';
const definitions: readonly [string, string, string[]][] = [
  ['step_id', "((step_id)::text ~ '^[a-z0-9-]{1,64}$'::text)", ['step_id']],
  [
    'counters',
    '((stdout_stored >= 0) AND (stderr_stored >= 0) AND (stdout_size >= 0) AND (stderr_size >= 0))',
    ['stdout_stored', 'stderr_stored', 'stdout_size', 'stderr_size'],
  ],
  ['read', '((stdout_read >= 0) AND (stderr_read >= 0))', ['stdout_read', 'stderr_read']],
  [
    'access_binding',
    '((access_binding_revision IS NULL) OR ((access_binding_revision > 0) AND (access_id IS NOT NULL) AND (ssh_destination_revision IS NOT NULL)))',
    ['access_binding_revision', 'access_id', 'ssh_destination_revision'],
  ],
  [
    'ssh_destination_revision',
    '((ssh_destination_revision IS NULL) OR (ssh_destination_revision > 0))',
    ['ssh_destination_revision'],
  ],
];
const expected = definitions.map(([name, expression, columns]) => ({
  name: `command_run_targets_${name}_check`,
  expression,
  valid: true,
  columns,
}));

function client(rows: typeof expected): RuntimeAclClient {
  return {
    query(text: string, params: unknown[]) {
      assert.match(text, /pg_catalog\.pg_get_expr\(c\.conbin,\s*c\.conrelid,\s*false\)/u);
      assert.match(text, /c\.conrelid = target\.oid/u);
      assert.deepEqual(params, [schema]);
      return Promise.resolve({ rows });
    },
  } as unknown as RuntimeAclClient;
}

it('accepts the five reviewed PostgreSQL 17 CHECK expressions in any row order', async () => {
  await assertPredecessorChecks(client([...expected].reverse()), schema);
});

it('refuses missing, additional or changed CHECKs and invalid catalog metadata', async () => {
  for (const rows of [
    expected.slice(1),
    [...expected, { name: 'fixture_extra', expression: 'true', valid: true, columns: [] }],
    expected.map((row, index) => (index === 0 ? { ...row, expression: 'true' } : row)),
    expected.map((row, index) => (index === 0 ? { ...row, valid: false } : row)),
    expected.map((row, index) => (index === 0 ? { ...row, columns: ['other'] } : row)),
  ]) {
    await assert.rejects(assertPredecessorChecks(client(rows), schema), {
      message: 'Unexpected predecessor CHECK constraints.',
    });
  }
});
