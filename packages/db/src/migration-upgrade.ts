import type { RuntimeAclClient } from './runtime-acl.js';

// PostgreSQL 17 deparses these expressions with search_path = pg_catalog, pg_temp.
// Review against the three shipped migrations and the real predecessor integration test.
const DEFINITIONS: readonly [string, { expression: string; columns: string[] }][] = [
  [
    'step_id',
    {
      expression: "((step_id)::text ~ '^[a-z0-9-]{1,64}$'::text)",
      columns: ['step_id'],
    },
  ],
  [
    'counters',
    {
      expression:
        '((stdout_stored >= 0) AND (stderr_stored >= 0) AND (stdout_size >= 0) AND (stderr_size >= 0))',
      columns: ['stderr_size', 'stderr_stored', 'stdout_size', 'stdout_stored'],
    },
  ],
  [
    'read',
    {
      expression: '((stdout_read >= 0) AND (stderr_read >= 0))',
      columns: ['stderr_read', 'stdout_read'],
    },
  ],
  [
    'access_binding',
    {
      expression:
        '((access_binding_revision IS NULL) OR ((access_binding_revision > 0) AND (access_id IS NOT NULL) AND (ssh_destination_revision IS NOT NULL)))',
      columns: ['access_binding_revision', 'access_id', 'ssh_destination_revision'],
    },
  ],
  [
    'ssh_destination_revision',
    {
      expression: '((ssh_destination_revision IS NULL) OR (ssh_destination_revision > 0))',
      columns: ['ssh_destination_revision'],
    },
  ],
];

export async function assertPredecessorChecks(
  client: RuntimeAclClient,
  schema: string,
): Promise<void> {
  const { rows } = await client.query<{
    name: string;
    expression: string;
    columns: string[];
    valid: boolean;
  }>(
    `/* upgrade: target checks */
     SELECT c.conname::text AS name,
            pg_catalog.pg_get_expr(c.conbin, c.conrelid, false) AS expression,
            ARRAY(SELECT a.attname::text FROM pg_catalog.pg_attribute a
                  WHERE a.attrelid = target.oid AND a.attnum = ANY(c.conkey)
                    AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
            (c.connamespace = target.relnamespace AND c.convalidated AND c.conislocal
             AND c.coninhcount = 0 AND c.conparentid = 0 AND NOT c.connoinherit
             AND NOT c.condeferrable AND NOT c.condeferred) AS valid
       FROM pg_catalog.pg_class target
       JOIN pg_catalog.pg_namespace ns ON ns.oid = target.relnamespace
       JOIN pg_catalog.pg_constraint c ON c.conrelid = target.oid
      WHERE ns.nspname = $1 AND target.relname = 'command_run_targets'
        AND target.relkind = 'r' AND target.relpersistence = 'p'
        AND target.relowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)
        AND c.contype = 'c'`,
    [schema],
  );
  const remaining = new Map(
    DEFINITIONS.map(([name, check]) => [`command_run_targets_${name}_check`, check]),
  );
  for (const { name, expression, columns, valid } of rows) {
    const expected = remaining.get(name);
    if (
      !valid ||
      expected?.expression !== expression ||
      columns.length !== expected.columns.length ||
      [...columns].sort().some((column, index) => column !== expected.columns[index])
    ) {
      throw new Error('Unexpected predecessor CHECK constraints.');
    }
    remaining.delete(name);
  }
  if (remaining.size !== 0) throw new Error('Unexpected predecessor CHECK constraints.');
}
