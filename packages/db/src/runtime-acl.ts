import type pg from 'pg';

import { DatabaseNotReadyError } from './errors.js';

export type RuntimeAclClient = Pick<pg.Client, 'query'>;

export interface RuntimeAclOptions {
  readonly schema: string;
  readonly runtimeRole: string;
  /** Managed schemas include Prisma history; isolated SQL fixtures must not have it. */
  readonly mode: 'managed' | 'fixture';
}

type Dml = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';

const APPEND = Object.freeze(['SELECT', 'INSERT'] as const);
const WRITE = Object.freeze(['SELECT', 'INSERT', 'UPDATE'] as const);
const PRUNE = Object.freeze(['SELECT', 'INSERT', 'DELETE'] as const);
const CRUD = Object.freeze(['SELECT', 'INSERT', 'UPDATE', 'DELETE'] as const);

/** Reviewed against Prisma (including nested writes). No wildcard or fallback for a new table. */
export const RUNTIME_TABLE_PRIVILEGES: Readonly<Record<string, readonly Dml[]>> = Object.freeze({
  api_tokens: CRUD,
  audit_events: APPEND,
  auth_mfa_source_failures: CRUD,
  auth_password_source_failures: CRUD,
  baseline_assignments: PRUNE,
  baseline_profiles: CRUD,
  baseline_versions: APPEND,
  check_results: APPEND,
  check_runs: CRUD,
  command_output_chunks: APPEND,
  command_run_secrets: APPEND,
  command_run_targets: WRITE,
  command_runs: WRITE,
  convention_packs: WRITE,
  credentials: CRUD,
  invitations: PRUNE,
  panel_connections: CRUD,
  panel_snapshot_contents: APPEND,
  panel_snapshots: CRUD,
  plugin_approvals: WRITE,
  plugin_configs: WRITE,
  plugin_storage: CRUD,
  recovery_codes: CRUD,
  resource_locks: CRUD,
  run_events: APPEND,
  run_steps: WRITE,
  runs: WRITE,
  scripts: CRUD,
  secrets: CRUD,
  server_access: CRUD,
  server_artifacts: CRUD,
  server_facts: CRUD,
  server_host_keys: PRUNE,
  server_secret_destinations: CRUD,
  servers: CRUD,
  sessions: CRUD,
  undo_records: APPEND,
  users: CRUD,
  vault_meta: WRITE,
});

export const RUNTIME_MIGRATION_COLUMNS = Object.freeze([
  'migration_name',
  'finished_at',
  'rolled_back_at',
] as const);

export const MIGRATION_HISTORY_TABLE = '_prisma_migrations';
const HISTORY = MIGRATION_HISTORY_TABLE;
const AUDIT_ROUTINE = 'audit_events_refuse_change';
const AUDIT_TRIGGERS = ['audit_events_append_only', 'audit_events_no_truncate'] as const;
const SAVEPOINT = 'sw_runtime_acl';
const ACL_MODES: ReadonlySet<string> = new Set(['managed', 'fixture']);

type Failure =
  | 'invalid_scope'
  | 'unsafe_role'
  | 'unexpected_catalog'
  | 'unsafe_defaults'
  | 'foreign_grantor'
  | 'verification_failed';

export class RuntimeAclError extends Error {
  constructor(
    readonly reason: Failure,
    message: string,
  ) {
    super(message);
    this.name = 'RuntimeAclError';
  }
}

// Both names may be externally configured. Do not let PostgreSQL silently truncate an identifier.
export function aclIdentifier(name: string): string {
  if (name.length === 0 || name.includes('\0') || Buffer.byteLength(name, 'utf8') > 63) {
    throw new RuntimeAclError('invalid_scope', 'Invalid runtime ACL identifier.');
  }
  return `"${name.replaceAll('"', '""')}"`;
}

const SAFE_LOGIN = `r.oid <> db.datdba AND r.rolcanlogin AND NOT
           (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
         AND NOT pg_catalog.has_database_privilege(r.oid, db.oid, 'CREATE')
         AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = r.oid)`;

const ADMISSION = `/* acl: admission */
  SELECT (s.nspowner = actor.oid OR (s.nspname = 'public' AND db.datdba = actor.oid
            AND s.nspowner = 'pg_database_owner'::pg_catalog.regrole)) AS owner,
          (r.oid <> actor.oid AND ${SAFE_LOGIN}) AS runtime_safe
    FROM pg_catalog.pg_namespace s
    JOIN pg_catalog.pg_roles actor ON actor.rolname = current_user
     JOIN pg_catalog.pg_roles r ON r.rolname = $2
    JOIN pg_catalog.pg_database db ON db.datname = current_database()
   WHERE s.nspname = $1`;

const RUNTIME = `/* acl: runtime */
  SELECT (current_user = session_user AND r.rolname = $2 AND r.oid IS DISTINCT FROM s.nspowner
          AND ${SAFE_LOGIN}
           AND pg_catalog.current_setting('session_replication_role') = 'origin'
           AND NOT pg_catalog.has_parameter_privilege(r.oid, 'session_replication_role', 'SET')) AS safe,
         pg_catalog.has_database_privilege(r.oid, db.oid, 'CONNECT') AS can_connect,
         pg_catalog.pg_is_in_recovery() AS in_recovery,
         pg_catalog.current_setting('default_transaction_read_only')::boolean AS default_read_only,
         CASE WHEN s.nspname = 'public' AND s.nspowner = 'pg_database_owner'::pg_catalog.regrole
              THEN db.datdba ELSE s.nspowner END::text AS owner_oid,
         r.rolname::text AS runtime_role
    FROM pg_catalog.pg_roles r
    JOIN pg_catalog.pg_database db ON db.datname = current_database()
    LEFT JOIN pg_catalog.pg_namespace s ON s.nspname = $1
   WHERE r.rolname = current_user`;

const BUNDLED_OWNER = `/* acl: bundled owner */
  SELECT (s.nspowner = actor.oid OR (s.nspname = 'public' AND db.datdba = actor.oid
            AND s.nspowner = 'pg_database_owner'::pg_catalog.regrole)) AS owner
    FROM pg_catalog.pg_namespace s
    JOIN pg_catalog.pg_roles actor ON actor.rolname = current_user
    JOIN pg_catalog.pg_database db ON db.datname = current_database()
   WHERE s.nspname = $1`;

const INVENTORY = `/* acl: inventory */
  WITH actor AS (
    SELECT coalesce($2::oid, (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)) AS oid
  ),
  relations AS (
    SELECT c.* FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace s ON s.oid = c.relnamespace WHERE s.nspname = $1
  )
  SELECT CASE WHEN c.relkind = 'r' THEN 'table' ELSE 'relation' END AS kind,
         c.relname::text AS name,
         (c.relowner = (SELECT oid FROM actor) AND NOT c.relispartition
          AND NOT c.relrowsecurity AND NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_inherits i
             WHERE i.inhparent = c.oid OR i.inhrelid = c.oid
          )) AS valid
    FROM relations c WHERE c.relkind NOT IN ('i', 'I')
  UNION ALL
  SELECT 'routine', p.proname::text,
         (p.proowner = (SELECT oid FROM actor) AND p.pronargs = 0
          AND p.prokind = 'f' AND NOT p.prosecdef AND p.prorettype = 'pg_catalog.trigger'::pg_catalog.regtype)
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace s ON s.oid = p.pronamespace WHERE s.nspname = $1
  UNION ALL
  SELECT 'trigger', t.tgname::text,
         (c.relname = 'audit_events' AND p.proname = 'audit_events_refuse_change'
          AND p.pronamespace = c.relnamespace AND p.pronargs = 0 AND t.tgenabled IN ('O', 'A')
          AND t.tgqual IS NULL AND t.tgnargs = 0 AND t.tgattr::text = ''
          AND ((t.tgname = 'audit_events_append_only' AND t.tgtype = 27)
            OR (t.tgname = 'audit_events_no_truncate' AND t.tgtype = 34)))
     FROM pg_catalog.pg_trigger t JOIN relations c ON c.oid = t.tgrelid
     JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid WHERE NOT t.tgisinternal
  UNION ALL
  SELECT 'rule', w.rulename::text, false
    FROM pg_catalog.pg_rewrite w JOIN relations c ON c.oid = w.ev_class
   WHERE c.relkind = 'r'`;

// Do not rewrite default ACLs (global settings cannot be undone by a schema-local REVOKE).
// Refuse explicit defaults that would pregrant access. PostgreSQL's built-in routine default
// is handled on the named function and is not a promise about a future migration.
const DEFAULTS = `/* acl: defaults */
  SELECT EXISTS (
    SELECT 1 FROM pg_catalog.pg_default_acl d
    CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) a
    WHERE d.defaclrole = coalesce($3::oid, (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user))
      AND d.defaclnamespace IN (0, (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = $1))
      AND d.defaclobjtype IN ('r', 'S', 'f', 'n')
      AND a.grantee IN (0, (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = $2))
  ) AS unsafe`;

// The coordinator checks additional objects before handing the schema to Prisma. Keep this
// separate from the A/B runtime policy, which also serves history-free SQL fixtures.
const COORDINATOR = `/* acl: coordinator */
  WITH scope AS (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = $1),
  actor AS (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user),
  types AS (
    SELECT t.* FROM pg_catalog.pg_type t JOIN scope s ON t.typnamespace = s.oid
  ),
  history AS (
    SELECT c.oid FROM pg_catalog.pg_class c JOIN scope s ON c.relnamespace = s.oid
     WHERE c.relname = '_prisma_migrations' AND c.relkind = 'r'
       AND c.relowner = (SELECT oid FROM actor)
  ),
  columns AS (
    SELECT a.attname::text AS name, a.atttypid, a.atttypmod, a.attnotnull,
           a.attidentity, a.attgenerated, pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS def
      FROM history h JOIN pg_catalog.pg_attribute a ON a.attrelid = h.oid
      LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attnum > 0 AND NOT a.attisdropped
  ),
  launch AS (
    SELECT a.* FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    JOIN scope s ON c.relnamespace = s.oid
     WHERE c.relname = 'command_run_targets' AND c.relkind = 'r'
       AND a.attname = 'launch_attempted_at' AND a.attnum > 0 AND NOT a.attisdropped
  ),
  expected(name, type, modifier, required, def) AS (
    VALUES ('id', 'pg_catalog.varchar'::pg_catalog.regtype, 40, true, NULL::text),
           ('checksum', 'pg_catalog.varchar'::pg_catalog.regtype, 68, true, NULL),
           ('finished_at', 'pg_catalog.timestamptz'::pg_catalog.regtype, -1, false, NULL),
           ('migration_name', 'pg_catalog.varchar'::pg_catalog.regtype, 259, true, NULL),
           ('logs', 'pg_catalog.text'::pg_catalog.regtype, -1, false, NULL),
           ('rolled_back_at', 'pg_catalog.timestamptz'::pg_catalog.regtype, -1, false, NULL),
           ('started_at', 'pg_catalog.timestamptz'::pg_catalog.regtype, -1, true, 'now()'),
           ('applied_steps_count', 'pg_catalog.int4'::pg_catalog.regtype, -1, true, '0')
  )
  SELECT
    EXISTS (
      SELECT 1 FROM types t
       WHERE t.typowner <> (SELECT oid FROM actor) OR NOT (
         t.typtype = 'e'
         OR (t.typtype = 'c' AND EXISTS (
           SELECT 1 FROM pg_catalog.pg_class c JOIN scope s ON c.relnamespace = s.oid
            WHERE c.oid = t.typrelid AND c.relkind = 'r' AND c.reltype = t.oid
         ))
         OR EXISTS (SELECT 1 FROM types base WHERE base.typarray = t.oid)
       )
      UNION ALL
      SELECT 1
        FROM pg_catalog.pg_class c JOIN scope s ON c.relnamespace = s.oid
        LEFT JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid
        LEFT JOIN pg_catalog.pg_class parent ON parent.oid = i.indrelid
       WHERE c.relkind IN ('i', 'I') AND (
         c.relkind <> 'i' OR c.relowner <> (SELECT oid FROM actor)
         OR parent.relnamespace IS DISTINCT FROM s.oid OR parent.relkind IS DISTINCT FROM 'r'
         OR NOT i.indisvalid OR i.indexprs IS NOT NULL OR i.indpred IS NOT NULL
       )
      UNION ALL
      SELECT 1 FROM pg_catalog.pg_extension e JOIN scope s ON e.extnamespace = s.oid
      UNION ALL
      SELECT 1 FROM pg_catalog.pg_collation c JOIN scope s ON c.collnamespace = s.oid
      UNION ALL
      SELECT 1 FROM pg_catalog.pg_operator o JOIN scope s ON o.oprnamespace = s.oid
      UNION ALL
      SELECT 1 FROM launch
       WHERE atttypid <> 'pg_catalog.timestamptz'::pg_catalog.regtype OR atttypmod <> 3
          OR attnotnull OR atthasdef OR attidentity <> '' OR attgenerated <> ''
    ) AS extra,
    (SELECT ARRAY(SELECT t.typname::text FROM types t WHERE t.typtype = 'e' ORDER BY t.typname))
      AS enums,
    EXISTS (SELECT 1 FROM launch) AS launch_column,
    ((SELECT count(*) FROM columns) = 8 AND NOT EXISTS (
      SELECT 1 FROM expected e LEFT JOIN columns c USING (name)
       WHERE c.name IS NULL OR c.atttypid <> e.type OR c.atttypmod <> e.modifier
          OR c.attnotnull <> e.required OR c.attidentity <> '' OR c.attgenerated <> ''
          OR c.def IS DISTINCT FROM e.def
    )) AS history_shape`;

const COORDINATOR_ENUMS = [
  'access_method',
  'artifact_check_state',
  'artifact_destination',
  'audit_outcome',
  'check_run_state',
  'check_status',
  'check_trigger',
  'command_run_mode',
  'command_run_state',
  'command_target_state',
  'danger_level',
  'invitation_purpose',
  'output_stream',
  'panel_connection_state',
  'panel_snapshot_kind',
  'run_risk',
  'run_state',
  'run_step_state',
  'secret_type',
  'server_secret_purpose',
  'server_state',
  'session_stage',
  'undo_record_state',
  'user_role',
  'user_status',
] as const;

// No memberships or owner powers are admitted, so PUBLIC and direct ACLs exhaust the runtime
// role's effective rights here. Include explicit column ACLs, which can outlive table grants.
// Keep every grantor, and compare it with the catalog owner (the table owner for column ACLs).
const GRANTS = `/* acl: grants */
  WITH scope AS (SELECT * FROM pg_catalog.pg_namespace WHERE nspname = $1),
  tables AS (
    SELECT c.* FROM pg_catalog.pg_class c JOIN scope s ON c.relnamespace = s.oid
     WHERE c.relkind = 'r'
  ),
  entries AS (
    SELECT 'schema' AS kind, s.nspname::text AS name, NULL::text AS column_name,
           s.nspowner AS owner_oid,
           coalesce(s.nspacl, pg_catalog.acldefault('n', s.nspowner)) AS acl FROM scope s
    UNION ALL
    SELECT 'table', c.relname::text, NULL, c.relowner,
           coalesce(c.relacl, pg_catalog.acldefault('r', c.relowner))
      FROM tables c
    UNION ALL
    SELECT 'column', c.relname::text, col.attname::text, c.relowner, col.attacl
      FROM tables c JOIN pg_catalog.pg_attribute col ON col.attrelid = c.oid
     WHERE col.attnum <> 0 AND NOT col.attisdropped AND col.attacl IS NOT NULL
    UNION ALL
    SELECT 'routine', p.proname::text, NULL, p.proowner,
           coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))
      FROM pg_catalog.pg_proc p JOIN scope s ON p.pronamespace = s.oid
  )
  SELECT e.kind, e.name, e.column_name, a.privilege_type AS privilege,
         a.grantee = r.oid AS runtime, a.is_grantable AS grantable, a.grantor = e.owner_oid AS by_owner
    FROM entries e CROSS JOIN LATERAL pg_catalog.aclexplode(e.acl) a
    JOIN pg_catalog.pg_roles r ON r.rolname = $2 WHERE a.grantee IN (0, r.oid)`;

interface InventoryRow {
  kind: string;
  name: string;
  valid: boolean;
}

interface GrantRow {
  kind: string;
  name: string;
  column_name: string | null;
  privilege: string;
  runtime: boolean;
  grantable: boolean;
  by_owner: boolean;
}

function objectKey(kind: string, name: string): string {
  return JSON.stringify([kind, name]);
}

function grantKey(
  kind: string,
  name: string,
  privilege: string,
  column: string | null = null,
): string {
  return JSON.stringify([kind, name, privilege, column]);
}

function assertCatalog(inventory: readonly InventoryRow[], mode: RuntimeAclOptions['mode']): void {
  const missing = new Set([
    ...Object.keys(RUNTIME_TABLE_PRIVILEGES).map((name) => objectKey('table', name)),
    ...(mode === 'managed' ? [objectKey('table', HISTORY)] : []),
    objectKey('routine', AUDIT_ROUTINE),
    ...AUDIT_TRIGGERS.map((name) => objectKey('trigger', name)),
  ]);
  for (const object of inventory) {
    if (!object.valid || !missing.delete(objectKey(object.kind, object.name))) {
      throw new RuntimeAclError(
        'unexpected_catalog',
        'A managed object is unexpected, changed, or owned by another role.',
      );
    }
  }
  if (missing.size > 0) {
    throw new RuntimeAclError('unexpected_catalog', 'The managed schema lacks required objects.');
  }
}

async function assertDefaults(
  client: RuntimeAclClient,
  names: readonly [string, string],
  ownerOid: string | null,
): Promise<void> {
  if (
    (await client.query<{ unsafe: boolean }>(DEFAULTS, [...names, ownerOid])).rows[0]?.unsafe !==
    false
  ) {
    throw new RuntimeAclError(
      'unsafe_defaults',
      'Owner default ACLs grant access to the runtime role or PUBLIC.',
    );
  }
}

function expectedGrants(
  schema: string,
  mode: RuntimeAclOptions['mode'],
  historyOnly = false,
): Set<string> {
  const expected = new Set([grantKey('schema', schema, 'USAGE')]);
  if (!historyOnly) {
    for (const [table, rights] of Object.entries(RUNTIME_TABLE_PRIVILEGES)) {
      for (const right of rights) expected.add(grantKey('table', table, right));
    }
  }
  if (mode === 'managed') {
    for (const column of RUNTIME_MIGRATION_COLUMNS) {
      expected.add(grantKey('column', HISTORY, 'SELECT', column));
    }
  }
  return expected;
}

function assertGrants(grants: readonly GrantRow[], expected: Set<string>): void {
  for (const grant of grants) {
    if (
      !grant.by_owner ||
      !grant.runtime ||
      grant.grantable ||
      !expected.delete(grantKey(grant.kind, grant.name, grant.privilege, grant.column_name))
    ) {
      throw new RuntimeAclError(
        'verification_failed',
        'Managed ACLs contain an unexpected privilege.',
      );
    }
  }
  if (expected.size > 0) {
    throw new RuntimeAclError(
      'verification_failed',
      'Managed ACLs lack required runtime privileges.',
    );
  }
}

/** Verify as the runtime login in the caller's read-only transaction. No owner connection or repair. */
export async function assertRuntimeAcl(
  client: RuntimeAclClient,
  schema: string,
  loginName: string | undefined,
  checkHistory: () => Promise<void>,
): Promise<void> {
  aclIdentifier(schema);
  if (isSystemSchema(schema)) {
    throw new RuntimeAclError('invalid_scope', 'The managed schema is not allowed.');
  }
  const login = (
    await client.query<{
      safe: boolean;
      can_connect: boolean | null;
      in_recovery: boolean | null;
      default_read_only: boolean | null;
      owner_oid: string | null;
      runtime_role: string;
    }>(RUNTIME, [schema, loginName ?? null])
  ).rows[0];
  if (!login?.safe) {
    throw new RuntimeAclError('unsafe_role', 'Expected a separate unprivileged runtime login.');
  }
  if (login.can_connect !== true) {
    throw new DatabaseNotReadyError('DATABASE_CONNECT_DENIED', 'The runtime login lacks CONNECT.');
  }
  // The probe transaction is intentionally read-only; the session default governs later work.
  if (login.in_recovery !== false || login.default_read_only !== false) {
    throw new DatabaseNotReadyError(
      'DATABASE_READ_ONLY',
      'The database session cannot start writable transactions by default.',
    );
  }
  const inventory =
    login.owner_oid === null
      ? []
      : (await client.query<InventoryRow>(INVENTORY, [schema, login.owner_oid])).rows;
  const history = inventory.find(({ kind, name }) => kind === 'table' && name === HISTORY);
  if (history === undefined && !inventory.some(({ name }) => name === HISTORY)) {
    throw new DatabaseNotReadyError(
      'MIGRATIONS_PENDING',
      'The managed migration history is absent.',
    );
  }
  if (!history?.valid) {
    throw new RuntimeAclError('unexpected_catalog', 'Expected owner-managed migration history.');
  }
  const names = [schema, login.runtime_role] as const;
  const grants = (await client.query<GrantRow>(GRANTS, [...names])).rows;
  assertGrants(
    grants.filter(({ kind, name }) => kind === 'schema' || name === HISTORY),
    expectedGrants(schema, 'managed', true),
  );
  // Distinguish pending/ahead versions before evaluating the full inventory for this version.
  await checkHistory();
  assertCatalog(inventory, 'managed');
  await assertDefaults(client, names, login.owner_oid);
  assertGrants(grants, expectedGrants(schema, 'managed'));
}

function isSystemSchema(schema: string): boolean {
  return /^pg_|^information_schema$/iu.test(schema);
}

/** Refuse an unowned scope, an unsafe role or explicit defaults before Prisma creates anything. */
export async function assertRuntimeMigrationScope(
  client: RuntimeAclClient,
  schema: string,
  role: string,
  phase: 'preflight' | 'bundled_preflight' | 'reconcile',
): Promise<'empty' | 'pre_launch_attempts' | 'managed'> {
  const names = [schema, role] as const;
  const admitted =
    phase === 'bundled_preflight'
      ? (await client.query<{ owner: boolean }>(BUNDLED_OWNER, [schema])).rows[0]?.owner
      : (
          await client.query<{ owner: boolean; runtime_safe: boolean }>(ADMISSION, [...names])
        ).rows.some(({ owner, runtime_safe }) => owner && runtime_safe);
  if (!admitted) {
    throw new RuntimeAclError(
      'unsafe_role',
      'Expected a schema owner and a separate unprivileged runtime login.',
    );
  }
  await assertDefaults(client, names, null);
  const inventory = (await client.query<InventoryRow>(INVENTORY, [schema, null])).rows;
  const {
    rows: [scope],
  } = await client.query<{
    extra: boolean;
    enums: string[];
    launch_column: boolean;
    history_shape: boolean;
  }>(COORDINATOR, [schema]);
  const reject = () =>
    new RuntimeAclError(
      'unexpected_catalog',
      'The existing migration catalog does not match a supported layout.',
    );
  if (scope?.extra !== false) throw reject();
  if (phase !== 'reconcile' && inventory.length === 0 && scope.enums.length === 0) return 'empty';
  assertCatalog(inventory, 'managed');
  if (
    !scope.history_shape ||
    !sameNames(scope.enums, COORDINATOR_ENUMS) ||
    (phase === 'reconcile' && !scope.launch_column)
  )
    throw reject();
  return scope.launch_column ? 'managed' : 'pre_launch_attempts';
}

function sameNames(actual: readonly string[], expected: readonly string[]): boolean {
  const names = new Set(actual);
  return actual.length === expected.length && expected.every((name) => names.has(name));
}

/**
 * Reconcile and verify named ACLs in one existing owner transaction on a dedicated pg client.
 * The caller must serialize migrations and role management and prevent runtime access until
 * reconciliation commits. This neither provisions roles nor changes global/default ACLs.
 */
export async function applyRuntimeAcl(
  client: RuntimeAclClient,
  options: RuntimeAclOptions,
): Promise<void> {
  const schema = aclIdentifier(options.schema);
  const role = aclIdentifier(options.runtimeRole);
  if (isSystemSchema(options.schema) || !ACL_MODES.has(options.mode)) {
    throw new RuntimeAclError('invalid_scope', 'The managed schema or ACL mode is not allowed.');
  }
  const tables = Object.keys(RUNTIME_TABLE_PRIVILEGES);
  if (options.mode === 'managed') tables.push(HISTORY);
  const names = [options.schema, options.runtimeRole] as const;
  const qualified = (name: string): string => `${schema}.${aclIdentifier(name)}`;

  const checkScope = async (): Promise<void> => {
    const admission = (
      await client.query<{ owner: boolean; runtime_safe: boolean }>(ADMISSION, [...names])
    ).rows[0];
    if (!admission?.owner || !admission.runtime_safe) {
      throw new RuntimeAclError(
        'unsafe_role',
        'Expected a schema owner and a separate unprivileged runtime login.',
      );
    }
    const inventory = (await client.query<InventoryRow>(INVENTORY, [options.schema, null])).rows;
    assertCatalog(inventory, options.mode);
    await assertDefaults(client, names, null);
  };

  // SAVEPOINT refuses an autocommit call before any ACL has been changed.
  await client.query(`SAVEPOINT ${SAVEPOINT}`);
  try {
    const path = (await client.query<{ search_path: string }>('SHOW search_path')).rows[0]
      ?.search_path;
    if (path === undefined)
      throw new RuntimeAclError('invalid_scope', 'Cannot determine search path.');
    await client.query('SET LOCAL search_path TO pg_catalog, pg_temp');
    await checkScope();
    const existing = (await client.query<GrantRow>(GRANTS, [...names])).rows;
    if (existing.some((grant) => !grant.by_owner)) {
      throw new RuntimeAclError(
        'foreign_grantor',
        'A managed ACL grants rights to PUBLIC or the runtime from a role other than the object owner.',
      );
    }
    const columnRevokes = new Set<string>();
    const from = `FROM PUBLIC, ${role} RESTRICT`;
    for (const entry of existing) {
      if (entry.kind === 'column' && entry.column_name !== null) {
        columnRevokes.add(
          `REVOKE ALL PRIVILEGES (${aclIdentifier(entry.column_name)}) ON TABLE ${qualified(entry.name)} ${from}`,
        );
      }
    }
    const statements = [
      `REVOKE ALL PRIVILEGES ON SCHEMA ${schema} ${from}`,
      ...columnRevokes,
      ...tables.map((table) => `REVOKE ALL PRIVILEGES ON TABLE ${qualified(table)} ${from}`),
      `REVOKE ALL PRIVILEGES ON FUNCTION ${qualified(AUDIT_ROUTINE)}() ${from}`,
      `GRANT USAGE ON SCHEMA ${schema} TO ${role}`,
    ];
    for (const [table, rights] of Object.entries(RUNTIME_TABLE_PRIVILEGES)) {
      statements.push(`GRANT ${rights.join(', ')} ON TABLE ${qualified(table)} TO ${role}`);
    }
    if (options.mode === 'managed') {
      statements.push(
        `GRANT SELECT (${RUNTIME_MIGRATION_COLUMNS.map(aclIdentifier).join(', ')}) ON TABLE ${qualified(HISTORY)} TO ${role}`,
      );
    }
    await client.query(statements.join(';\n'));
    await checkScope();
    assertGrants(
      (await client.query<GrantRow>(GRANTS, [...names])).rows,
      expectedGrants(options.schema, options.mode),
    );
    await client.query("SELECT pg_catalog.set_config('search_path', $1, true)", [path]);
  } catch (error) {
    await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
    throw error;
  } finally {
    await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`);
  }
}
