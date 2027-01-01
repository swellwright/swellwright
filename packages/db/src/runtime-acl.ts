import type pg from 'pg';

import { DatabaseNotReadyError } from './errors.js';
import {
  ENROLLMENT_ATTESTATION,
  ENROLLMENT_CTES,
  ENROLLMENT_RELATION_NAMES,
  ENROLLMENT_SHAPE,
  ENROLLMENT_TABLES,
} from './enrollment-catalog.js';
import {
  ENROLLMENT_STAGE_ATTESTATION,
  ENROLLMENT_STAGE_CTES,
  ENROLLMENT_STAGE_RELATION_NAMES,
  ENROLLMENT_STAGE_SHAPE,
  ENROLLMENT_STAGE_TABLES,
} from './enrollment-stage-catalog.js';
import {
  M4A_ATTESTATION,
  M4A_AUDITED_TABLES,
  M4A_AUDIT_ROUTINE,
  M4A_CTES,
  M4A_READ_INDEXES,
  M4A_RECORDS_SHAPE,
  M4A_ROUTINE,
  M4A_SEND_RESULTS_SHAPE,
  M4A_SHAPE,
  M4A_TABLES,
  M4A_TRIGGER_TYPES,
  m4aTablesOf,
  m4aTriggers,
} from './m4a-catalog.js';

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
  artifact_copy_attempts: APPEND,
  artifact_copy_holds: APPEND,
  artifact_copy_receipts: APPEND,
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
  // The records of enrolling a clean server (ADR 0060) are history: appended, never changed or deleted.
  enrollment_confirmations: APPEND,
  enrollment_preflight_attempts: APPEND,
  enrollment_preflight_results: APPEND,
  // The right to one send (ADR 0061) is history too: the plan, the target, the attempt (which is the guard), its events and
  // the release of an abandoned guard are appended, never changed or deleted.
  enrollment_stage_plans: APPEND,
  enrollment_stage_targets: APPEND,
  enrollment_stage_attempts: APPEND,
  enrollment_stage_events: APPEND,
  enrollment_stage_releases: APPEND,
  invitations: PRUNE,
  // The M4a records (ADR 0057) are history: appended, never changed or deleted by the application.
  m4a_attempts: APPEND,
  m4a_decisions: APPEND,
  m4a_dispatches: APPEND,
  m4a_evidence: APPEND,
  m4a_guard_releases: APPEND,
  m4a_idempotency_keys: APPEND,
  m4a_observations: APPEND,
  m4a_outcomes: APPEND,
  m4a_requests: APPEND,
  m4a_resolutions: APPEND,
  m4a_revocation_effects: APPEND,
  m4a_revocations: APPEND,
  m4a_send_results: APPEND,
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
         (p.pronamespace = c.relnamespace AND p.pronargs = 0 AND t.tgenabled IN ('O', 'A')
          AND t.tgqual IS NULL AND t.tgnargs = 0 AND t.tgattr::text = ''
          AND ((c.relname = 'audit_events' AND p.proname = 'audit_events_refuse_change'
                AND ((t.tgname = 'audit_events_append_only' AND t.tgtype = 27)
                  OR (t.tgname = 'audit_events_no_truncate' AND t.tgtype = 34)))
            -- The append-only walls of the M4a records: one routine, two triggers per table, named after it.
            OR (c.relname IN (${M4A_TABLES.map((name) => `'${name}'`).join(', ')})
                AND p.proname = '${M4A_ROUTINE}'
                AND ((t.tgname = c.relname || '_append_only' AND t.tgtype = ${String(M4A_TRIGGER_TYPES.append_only)})
                  OR (t.tgname = c.relname || '_no_truncate' AND t.tgtype = ${String(M4A_TRIGGER_TYPES.no_truncate)})))
            -- And the binding of an audited record to its own audit event: one routine, one trigger per audited table.
            OR (c.relname IN (${M4A_AUDITED_TABLES.map((name) => `'${name}'`).join(', ')})
                AND p.proname = '${M4A_AUDIT_ROUTINE}'
                AND t.tgname = c.relname || '_audit_bound' AND t.tgtype = ${String(M4A_TRIGGER_TYPES.audit_bound)})))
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

// The three immutable copy-intent tables (ADR 0055) are absent in every layout before `pre_m4a_records` and exact from it on:
// columns, CHECK expressions, primary keys, every unique index, and the foreign keys with their referenced columns,
// actions and deferrability (the three reverse keys from the attempt are what the database enforces: no commit of an
// attempt without its two exact entries and its receipt). The same definition serves the migration coordinator (as the
// schema owner) and the runtime login's own read-only attestation, so a runtime never trusts tables whose walls were
// dropped while history and grants still look right. Needs the CTEs `scope`, `actor` (the owner) and `types` around it.
const COPY_CTES = `
  copy_relations AS (
    SELECT c.oid, c.relname::text AS name,
           (c.relkind = 'r' AND c.relpersistence = 'p' AND c.relowner = (SELECT oid FROM actor)
            AND NOT c.relispartition
            AND c.relam = (SELECT oid FROM pg_catalog.pg_am WHERE amname = 'heap' AND amtype = 't')
            AND NOT c.relrowsecurity AND NOT c.relforcerowsecurity
            AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i
                             WHERE i.inhrelid = c.oid OR i.inhparent = c.oid)) AS valid
      FROM pg_catalog.pg_class c JOIN scope s ON s.oid = c.relnamespace
     WHERE c.relname IN ('artifact_copy_attempts', 'artifact_copy_holds', 'artifact_copy_receipts')
  ),
  copy_columns AS (
    SELECT r.name AS rel, a.attname::text AS name, a.attnum, a.atttypid, a.atttypmod, a.attnotnull,
           a.attidentity, a.attgenerated, a.atthasmissing,
           a.attcollation = t.typcollation AS default_collation,
           pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS def
      FROM copy_relations r JOIN pg_catalog.pg_attribute a ON a.attrelid = r.oid
      JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
      LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attnum > 0 AND NOT a.attisdropped
  ),
  copy_expected_columns(rel, name, type, modifier, required, def) AS (
    VALUES ('artifact_copy_attempts', 'id', 'pg_catalog.uuid'::pg_catalog.regtype::oid, -1, true, NULL::text),
           ('artifact_copy_attempts', 'action_id', 'pg_catalog.uuid'::pg_catalog.regtype::oid, -1, true, NULL),
           ('artifact_copy_attempts', 'server_id', 'pg_catalog.uuid'::pg_catalog.regtype::oid, -1, true, NULL),
           ('artifact_copy_attempts', 'ssh_destination_revision', 'pg_catalog.int4'::pg_catalog.regtype::oid, -1, true, NULL),
           ('artifact_copy_attempts', 'destination', (SELECT oid FROM types WHERE typname = 'artifact_destination' AND typtype = 'e'), -1, true, NULL),
           ('artifact_copy_attempts', 'access_id', 'pg_catalog.uuid'::pg_catalog.regtype::oid, -1, false, NULL),
           ('artifact_copy_attempts', 'access_binding_revision', 'pg_catalog.int4'::pg_catalog.regtype::oid, -1, false, NULL),
           ('artifact_copy_attempts', 'expected_uid', 'pg_catalog.int4'::pg_catalog.regtype::oid, -1, true, NULL),
           ('artifact_copy_attempts', 'name', 'pg_catalog.varchar'::pg_catalog.regtype::oid, 68, true, NULL),
           ('artifact_copy_attempts', 'version', 'pg_catalog.varchar'::pg_catalog.regtype::oid, 36, true, NULL),
           ('artifact_copy_attempts', 'file_name', 'pg_catalog.varchar'::pg_catalog.regtype::oid, 132, true, NULL),
           ('artifact_copy_attempts', 'mode', 'pg_catalog.int4'::pg_catalog.regtype::oid, -1, true, NULL),
           ('artifact_copy_attempts', 'size', 'pg_catalog.int4'::pg_catalog.regtype::oid, -1, true, NULL),
           ('artifact_copy_attempts', 'sha256', 'pg_catalog.varchar'::pg_catalog.regtype::oid, 68, true, NULL),
           ('artifact_copy_attempts', 'namespace', 'pg_catalog.varchar'::pg_catalog.regtype::oid, 259, true, NULL),
           ('artifact_copy_attempts', 'final_role', 'pg_catalog.varchar'::pg_catalog.regtype::oid, 12, true, '''final''::character varying'),
           ('artifact_copy_attempts', 'final_key', 'pg_catalog.varchar'::pg_catalog.regtype::oid, 516, true, NULL),
           ('artifact_copy_attempts', 'witness_role', 'pg_catalog.varchar'::pg_catalog.regtype::oid, 12, true, '''witness''::character varying'),
           ('artifact_copy_attempts', 'witness_key', 'pg_catalog.varchar'::pg_catalog.regtype::oid, 516, true, NULL),
           ('artifact_copy_attempts', 'reserved_by_id', 'pg_catalog.uuid'::pg_catalog.regtype::oid, -1, false, NULL),
           ('artifact_copy_attempts', 'reserved_at', 'pg_catalog.timestamptz'::pg_catalog.regtype::oid, 3, true, 'CURRENT_TIMESTAMP'),
           ('artifact_copy_holds', 'attempt_id', 'pg_catalog.uuid'::pg_catalog.regtype::oid, -1, true, NULL),
           ('artifact_copy_holds', 'role', 'pg_catalog.varchar'::pg_catalog.regtype::oid, 12, true, NULL),
           ('artifact_copy_holds', 'namespace', 'pg_catalog.varchar'::pg_catalog.regtype::oid, 259, true, NULL),
           ('artifact_copy_holds', 'entry_key', 'pg_catalog.varchar'::pg_catalog.regtype::oid, 516, true, NULL),
           ('artifact_copy_holds', 'held_at', 'pg_catalog.timestamptz'::pg_catalog.regtype::oid, 3, true, 'CURRENT_TIMESTAMP'),
           ('artifact_copy_receipts', 'attempt_id', 'pg_catalog.uuid'::pg_catalog.regtype::oid, -1, true, NULL),
           ('artifact_copy_receipts', 'audit_seq', 'pg_catalog.int8'::pg_catalog.regtype::oid, -1, true, NULL),
           ('artifact_copy_receipts', 'binding_digest', 'pg_catalog.varchar'::pg_catalog.regtype::oid, 71, true, NULL),
           ('artifact_copy_receipts', 'recorded_at', 'pg_catalog.timestamptz'::pg_catalog.regtype::oid, 3, true, 'CURRENT_TIMESTAMP')
  ),
  copy_indexes AS (
    SELECT r.name AS rel, ic.relname::text AS name, i.indexrelid, i.indrelid, i.indisprimary, i.indisunique,
           i.indnkeyatts, i.indnatts,
           (ic.relam = (SELECT oid FROM pg_catalog.pg_am WHERE amname = 'btree' AND amtype = 'i')
            AND ic.relowner = (SELECT oid FROM actor) AND ic.relkind = 'i'
            AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate AND NOT i.indisexclusion
            AND NOT i.indnullsnotdistinct AND i.indpred IS NULL AND i.indexprs IS NULL) AS plain
      FROM copy_relations r JOIN pg_catalog.pg_index i ON i.indrelid = r.oid
      JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
  ),
  copy_index_keys AS (
    SELECT i.indexrelid, k.ord, a.attname::text AS col,
           (k.opt = 0 AND k.coll = a.attcollation AND o.opcdefault
            AND o.opcmethod = (SELECT oid FROM pg_catalog.pg_am WHERE amname = 'btree' AND amtype = 'i')) AS ok
      FROM pg_catalog.pg_index i
      JOIN copy_indexes ci ON ci.indexrelid = i.indexrelid
      CROSS JOIN LATERAL ROWS FROM (pg_catalog.unnest(i.indkey::int2[]), pg_catalog.unnest(i.indclass::oid[]),
                                    pg_catalog.unnest(i.indcollation::oid[]), pg_catalog.unnest(i.indoption::int2[]))
        WITH ORDINALITY AS k(attnum, opcls, coll, opt, ord)
      JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
      JOIN pg_catalog.pg_opclass o ON o.oid = k.opcls
  ),
  copy_expected_indexes(rel, name, primary_key, cols) AS (
    VALUES ('artifact_copy_attempts', 'artifact_copy_attempts_pkey', true, ARRAY['id']),
           ('artifact_copy_attempts', 'artifact_copy_attempts_action_id_key', false, ARRAY['action_id']),
           ('artifact_copy_attempts', 'artifact_copy_attempts_server_id_name_version_key', false,
            ARRAY['server_id', 'name', 'version']),
           ('artifact_copy_attempts', 'artifact_copy_attempts_id_namespace_key', false, ARRAY['id', 'namespace']),
           ('artifact_copy_holds', 'artifact_copy_holds_pkey', true, ARRAY['attempt_id', 'role']),
           ('artifact_copy_holds', 'artifact_copy_holds_namespace_entry_key_key', false,
            ARRAY['namespace', 'entry_key']),
           ('artifact_copy_holds', 'artifact_copy_holds_attempt_id_role_namespace_entry_key_key', false,
            ARRAY['attempt_id', 'role', 'namespace', 'entry_key']),
           ('artifact_copy_receipts', 'artifact_copy_receipts_pkey', true, ARRAY['attempt_id']),
           ('artifact_copy_receipts', 'artifact_copy_receipts_audit_seq_key', false, ARRAY['audit_seq'])
  ),
  copy_constraints AS (
    SELECT r.name AS rel, c.conname::text AS conname, c.contype::text AS kind, c.connamespace, c.convalidated,
           c.conislocal, c.coninhcount, c.conparentid, c.condeferrable, c.condeferred, c.connoinherit,
           c.confupdtype::text AS on_update, c.confdeltype::text AS on_delete, c.confmatchtype::text AS matching,
           (SELECT i.name FROM copy_indexes i WHERE i.indexrelid = c.conindid) AS index_name,
           (SELECT rr.name FROM copy_relations rr WHERE rr.oid = c.confrelid) AS ref_rel,
           ARRAY(SELECT a.attname::text
                   FROM pg_catalog.unnest(c.conkey) WITH ORDINALITY k(attnum, ord)
                   JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
                  ORDER BY k.ord) AS cols_ordered,
           ARRAY(SELECT a.attname::text FROM pg_catalog.pg_attribute a
                  WHERE a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey) ORDER BY a.attname) AS cols_sorted,
           CASE WHEN c.contype = 'f' THEN
             ARRAY(SELECT a.attname::text
                     FROM pg_catalog.unnest(c.confkey) WITH ORDINALITY k(attnum, ord)
                     JOIN pg_catalog.pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.attnum
                    ORDER BY k.ord) END AS ref_cols,
           pg_catalog.pg_get_expr(c.conbin, c.conrelid, false) AS expr
      FROM copy_relations r JOIN pg_catalog.pg_constraint c ON c.conrelid = r.oid
  ),
  copy_expected_constraints(rel, name, kind, cols, expr, ref_rel, ref_cols, index_name, is_deferrable, is_deferred) AS (
    VALUES ('artifact_copy_attempts', 'artifact_copy_attempts_pkey', 'p', ARRAY['id'], NULL::text,
            NULL::text, NULL::text[], 'artifact_copy_attempts_pkey', false, false),
           ('artifact_copy_attempts', 'artifact_copy_attempts_binding_check', 'c',
            ARRAY['access_binding_revision', 'access_id', 'destination', 'expected_uid', 'ssh_destination_revision'],
            '((ssh_destination_revision > 0) AND (expected_uid >= 0) AND ((((destination)::text = ''user''::text) AND (access_id IS NOT NULL) AND (access_binding_revision IS NOT NULL) AND (access_binding_revision > 0)) OR (((destination)::text = ''system''::text) AND (access_id IS NULL) AND (access_binding_revision IS NULL) AND (expected_uid = 0))))',
            NULL, NULL, NULL, false, false),
           ('artifact_copy_attempts', 'artifact_copy_attempts_artifact_check', 'c',
            ARRAY['file_name', 'mode', 'name', 'sha256', 'size', 'version'],
            '(((name)::text ~ ''^[a-z]([a-z0-9-]{0,62}[a-z0-9])?$''::text) AND ((version)::text ~ ''^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\\.[0-9A-Za-z-]+)*)?$''::text) AND ((file_name)::text ~ ''^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$''::text) AND ((file_name)::text !~ ''\\.\\.''::text) AND ((sha256)::text ~ ''^[0-9a-f]{64}$''::text) AND ((size >= 1) AND (size <= 1073741824)) AND ((mode >= 1) AND (mode <= 511)) AND ((mode & 2) = 0))',
            NULL, NULL, NULL, false, false),
           ('artifact_copy_attempts', 'artifact_copy_attempts_namespace_check', 'c', ARRAY['namespace'],
            '(((namespace)::text ~ ''^/''::text) AND ((namespace)::text !~ ''[[:cntrl:]]''::text))',
            NULL, NULL, NULL, false, false),
           ('artifact_copy_attempts', 'artifact_copy_attempts_keys_check', 'c', ARRAY['final_key', 'witness_key'],
            '(((final_key)::text <> (witness_key)::text) AND ((final_key)::text <> ''''::text) AND ((witness_key)::text <> ''''::text) AND ((final_key)::text !~ ''[[:cntrl:]]''::text) AND ((witness_key)::text !~ ''[[:cntrl:]]''::text))',
            NULL, NULL, NULL, false, false),
           ('artifact_copy_attempts', 'artifact_copy_attempts_roles_check', 'c', ARRAY['final_role', 'witness_role'],
            '(((final_role)::text = ''final''::text) AND ((witness_role)::text = ''witness''::text))',
            NULL, NULL, NULL, false, false),
           ('artifact_copy_attempts', 'artifact_copy_attempts_final_hold_fkey', 'f',
            ARRAY['id', 'final_role', 'namespace', 'final_key'], NULL,
            'artifact_copy_holds', ARRAY['attempt_id', 'role', 'namespace', 'entry_key'],
            'artifact_copy_holds_attempt_id_role_namespace_entry_key_key', true, true),
           ('artifact_copy_attempts', 'artifact_copy_attempts_witness_hold_fkey', 'f',
            ARRAY['id', 'witness_role', 'namespace', 'witness_key'], NULL,
            'artifact_copy_holds', ARRAY['attempt_id', 'role', 'namespace', 'entry_key'],
            'artifact_copy_holds_attempt_id_role_namespace_entry_key_key', true, true),
           ('artifact_copy_attempts', 'artifact_copy_attempts_receipt_fkey', 'f', ARRAY['id'], NULL,
            'artifact_copy_receipts', ARRAY['attempt_id'], 'artifact_copy_receipts_pkey', true, true),
           ('artifact_copy_holds', 'artifact_copy_holds_pkey', 'p', ARRAY['attempt_id', 'role'], NULL,
            NULL, NULL, 'artifact_copy_holds_pkey', false, false),
           ('artifact_copy_holds', 'artifact_copy_holds_role_check', 'c', ARRAY['role'],
            '((role)::text = ANY ((ARRAY[''final''::character varying, ''witness''::character varying])::text[]))',
            NULL, NULL, NULL, false, false),
           ('artifact_copy_holds', 'artifact_copy_holds_entry_key_check', 'c', ARRAY['entry_key'],
            '(((entry_key)::text <> ''''::text) AND ((entry_key)::text !~ ''[[:cntrl:]]''::text))',
            NULL, NULL, NULL, false, false),
           ('artifact_copy_holds', 'artifact_copy_holds_attempt_id_namespace_fkey', 'f',
            ARRAY['attempt_id', 'namespace'], NULL,
            'artifact_copy_attempts', ARRAY['id', 'namespace'], 'artifact_copy_attempts_id_namespace_key', false, false),
           ('artifact_copy_receipts', 'artifact_copy_receipts_pkey', 'p', ARRAY['attempt_id'], NULL,
            NULL, NULL, 'artifact_copy_receipts_pkey', false, false),
           ('artifact_copy_receipts', 'artifact_copy_receipts_digest_check', 'c', ARRAY['binding_digest'],
            '((binding_digest)::text ~ ''^v1:[0-9a-f]{64}$''::text)', NULL, NULL, NULL, false, false),
           ('artifact_copy_receipts', 'artifact_copy_receipts_seq_check', 'c', ARRAY['audit_seq'],
            '(audit_seq > 0)', NULL, NULL, NULL, false, false),
           ('artifact_copy_receipts', 'artifact_copy_receipts_attempt_id_fkey', 'f', ARRAY['attempt_id'], NULL,
            'artifact_copy_attempts', ARRAY['id'], 'artifact_copy_attempts_pkey', false, false)
  )`;

const COPY_SHAPE = `((SELECT count(*) FROM copy_relations) = 3
      AND NOT EXISTS (SELECT 1 FROM copy_relations WHERE NOT valid)
      AND (SELECT count(*) FROM copy_columns) = 30
      AND NOT EXISTS (
        SELECT 1 FROM copy_expected_columns e
          LEFT JOIN copy_columns c ON c.rel = e.rel AND c.name = e.name
         WHERE c.name IS NULL OR c.atttypid IS DISTINCT FROM e.type OR c.atttypmod <> e.modifier
            OR c.attnotnull <> e.required OR c.attidentity <> '' OR c.attgenerated <> ''
            OR c.atthasmissing OR NOT c.default_collation OR c.def IS DISTINCT FROM e.def
      )
      AND (SELECT count(*) FROM copy_constraints) = 17
      AND NOT EXISTS (
        SELECT 1 FROM copy_constraints c
          LEFT JOIN copy_expected_constraints e ON e.rel = c.rel AND e.name = c.conname
         WHERE e.name IS NULL OR c.kind <> e.kind
            OR (CASE WHEN c.kind IN ('p', 'f') THEN c.cols_ordered ELSE c.cols_sorted END) IS DISTINCT FROM e.cols
            OR c.expr IS DISTINCT FROM e.expr OR c.connamespace <> (SELECT oid FROM scope)
            OR NOT c.convalidated OR NOT c.conislocal OR c.coninhcount <> 0 OR c.conparentid <> 0
            OR c.condeferrable IS DISTINCT FROM e.is_deferrable OR c.condeferred IS DISTINCT FROM e.is_deferred
            OR c.connoinherit <> (c.kind <> 'c')
            OR c.index_name IS DISTINCT FROM e.index_name
            OR (c.kind = 'f' AND (c.on_update <> 'r' OR c.on_delete <> 'r' OR c.matching <> 's'
                OR c.ref_rel IS DISTINCT FROM e.ref_rel OR c.ref_cols IS DISTINCT FROM e.ref_cols))
      )
      AND (SELECT count(*) FROM copy_indexes) = 9
      AND NOT EXISTS (
        SELECT 1 FROM copy_indexes i
          LEFT JOIN copy_expected_indexes e ON e.rel = i.rel AND e.name = i.name
         WHERE e.name IS NULL OR NOT i.plain OR NOT i.indisunique
            OR i.indisprimary IS DISTINCT FROM e.primary_key
            OR i.indnkeyatts <> cardinality(e.cols) OR i.indnatts <> i.indnkeyatts
            OR ARRAY(SELECT k.col FROM copy_index_keys k WHERE k.indexrelid = i.indexrelid ORDER BY k.ord)
               IS DISTINCT FROM e.cols
            OR EXISTS (SELECT 1 FROM copy_index_keys k WHERE k.indexrelid = i.indexrelid AND NOT k.ok)
      ))`;

const COPY_ATTESTATION = `/* acl: copy shape */
  WITH scope AS (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = $1),
  actor AS (SELECT $2::pg_catalog.oid AS oid),
  types AS (SELECT t.* FROM pg_catalog.pg_type t JOIN scope s ON t.typnamespace = s.oid),
  ${COPY_CTES}
  SELECT (SELECT count(*)::int FROM copy_relations) AS copy_tables, ${COPY_SHAPE} AS copy_shape`;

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
  snapshot AS (
    SELECT c.oid FROM pg_catalog.pg_class c JOIN scope s ON s.oid = c.relnamespace
     WHERE c.relname = 'panel_snapshots' AND c.relkind = 'r' AND c.relpersistence = 'p'
       AND c.relowner = (SELECT oid FROM actor) AND NOT c.relispartition
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i
                        WHERE i.inhrelid = c.oid OR i.inhparent = c.oid)
  ),
  snapshot_columns AS (
    SELECT a.attnum, a.attname::text AS name, a.atttypid, a.atttypmod,
           a.attnotnull, a.attidentity, a.attgenerated, a.atthasmissing,
           pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS def
      FROM snapshot s JOIN pg_catalog.pg_attribute a ON a.attrelid = s.oid
      LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attnum > 0 AND NOT a.attisdropped
  ),
  snapshot_expected(name, type, modifier, required, def) AS (
    VALUES ('id', 'pg_catalog.uuid'::pg_catalog.regtype::oid, -1, true, NULL::text),
           ('connection_id', 'pg_catalog.uuid'::pg_catalog.regtype::oid, -1, false, NULL),
           ('panel_url', 'pg_catalog.varchar'::pg_catalog.regtype::oid, 2052, true, NULL),
           ('label', 'pg_catalog.varchar'::pg_catalog.regtype::oid, 104, false, NULL),
           ('kind', (SELECT oid FROM types WHERE typname = 'panel_snapshot_kind' AND typtype = 'e'), -1, true, NULL),
           ('created_at', 'pg_catalog.timestamptz'::pg_catalog.regtype::oid, 3, true, 'CURRENT_TIMESTAMP'),
           ('created_by_id', 'pg_catalog.uuid'::pg_catalog.regtype::oid, -1, false, NULL),
           ('created_by_name', 'pg_catalog.varchar'::pg_catalog.regtype::oid, 68, false, NULL),
           ('panel_version', 'pg_catalog.varchar'::pg_catalog.regtype::oid, 68, false, NULL),
           ('counts', 'pg_catalog.jsonb'::pg_catalog.regtype::oid, -1, true, NULL),
           ('coverage', 'pg_catalog.jsonb'::pg_catalog.regtype::oid, -1, true, NULL),
           ('object_count', 'pg_catalog.int4'::pg_catalog.regtype::oid, -1, true, NULL),
           ('overall_hash', 'pg_catalog.varchar'::pg_catalog.regtype::oid, 68, true, NULL),
           ('kind_hashes', 'pg_catalog.jsonb'::pg_catalog.regtype::oid, -1, true, NULL),
           ('mask_key_id', 'pg_catalog.varchar'::pg_catalog.regtype::oid, 20, true, NULL),
           ('raw_bytes', 'pg_catalog.int4'::pg_catalog.regtype::oid, -1, true, NULL),
           ('size_bytes', 'pg_catalog.int4'::pg_catalog.regtype::oid, -1, true, NULL),
           ('checked_at', 'pg_catalog.timestamptz'::pg_catalog.regtype::oid, 3, false, NULL),
           ('changes_since', 'pg_catalog.int4'::pg_catalog.regtype::oid, -1, false, NULL)
  ),
  snapshot_constraints AS (
    SELECT c.* FROM snapshot s JOIN pg_catalog.pg_constraint c ON c.conrelid = s.oid
  ),
  equality AS (SELECT * FROM snapshot_columns WHERE name = 'equal_observed_at'),
  -- The pending migration updates this relation even when none of its revision columns exist yet.
  panel_connection AS (
    SELECT c.oid FROM pg_catalog.pg_class c JOIN scope s ON s.oid = c.relnamespace
     WHERE c.relname = 'panel_connections' AND c.relkind = 'r' AND c.relpersistence = 'p'
       AND c.relowner = (SELECT oid FROM actor) AND NOT c.relispartition
       AND c.relam = (SELECT oid FROM pg_catalog.pg_am WHERE amname = 'heap' AND amtype = 't')
       AND NOT c.relrowsecurity AND NOT c.relforcerowsecurity
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i
                        WHERE i.inhrelid = c.oid OR i.inhparent = c.oid)
  ),
  connection_columns AS (
    SELECT a.attnum, a.attname::text AS name, a.atttypid, a.atttypmod, a.attnotnull,
           a.attidentity, a.attgenerated, a.atthasmissing,
           CASE WHEN a.attname = 'binding_source' AND a.atttypid = 'pg_catalog.varchar'::pg_catalog.regtype
                THEN a.attmissingval::text END AS missing_value,
           a.attcollation = t.typcollation AS default_collation,
           pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS def
      FROM panel_connection p JOIN pg_catalog.pg_attribute a ON a.attrelid = p.oid
      JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
      LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attnum > 0 AND NOT a.attisdropped
  ),
  connection_expected(name, type, modifier, required, def) AS (
    VALUES ('id', 'pg_catalog.uuid'::pg_catalog.regtype::oid, -1, true, NULL::text),
           ('base_url', 'pg_catalog.varchar'::pg_catalog.regtype::oid, 2052, true, NULL),
           ('token_secret_id', 'pg_catalog.uuid'::pg_catalog.regtype::oid, -1, true, NULL),
           ('state', (SELECT oid FROM types WHERE typname = 'panel_connection_state' AND typtype = 'e'), -1, true, NULL),
           ('panel_version', 'pg_catalog.varchar'::pg_catalog.regtype::oid, 68, false, NULL),
           ('capabilities', 'pg_catalog.jsonb'::pg_catalog.regtype::oid, -1, false, NULL),
           ('trusted_ca', 'pg_catalog.varchar'::pg_catalog.regtype::oid, 20004, false, NULL),
           ('token_expires_at', 'pg_catalog.timestamptz'::pg_catalog.regtype::oid, 3, false, NULL),
           ('last_checked_at', 'pg_catalog.timestamptz'::pg_catalog.regtype::oid, 3, false, NULL),
           ('last_error_code', 'pg_catalog.varchar'::pg_catalog.regtype::oid, 68, false, NULL),
           ('last_error_message', 'pg_catalog.varchar'::pg_catalog.regtype::oid, 504, false, NULL),
           ('created_by_id', 'pg_catalog.uuid'::pg_catalog.regtype::oid, -1, false, NULL),
           ('created_at', 'pg_catalog.timestamptz'::pg_catalog.regtype::oid, 3, true, 'CURRENT_TIMESTAMP'),
           ('updated_at', 'pg_catalog.timestamptz'::pg_catalog.regtype::oid, 3, true, NULL),
           ('binding_source', 'pg_catalog.varchar'::pg_catalog.regtype::oid, 20, true, '''migration''::character varying')
  ),
  connection_constraints AS (
    SELECT c.* FROM panel_connection p JOIN pg_catalog.pg_constraint c ON c.conrelid = p.oid
  ),
  connection_indexes AS (
    SELECT r.relname, a.attname, i.indisprimary, i.indisunique, i.indexrelid,
           (r.relam = (SELECT oid FROM pg_catalog.pg_am WHERE amname = 'btree' AND amtype = 'i')
            AND i.indnkeyatts = 1 AND i.indnatts = 1 AND i.indisvalid AND i.indisready
            AND i.indislive AND i.indimmediate AND NOT i.indisexclusion AND NOT i.indnullsnotdistinct
            AND i.indoption[0] = 0 AND i.indcollation[0] = 0
            AND o.opcname = 'uuid_ops' AND o.opcmethod = r.relam
            AND o.opcnamespace = 'pg_catalog'::pg_catalog.regnamespace) AS valid
      FROM panel_connection p JOIN pg_catalog.pg_index i ON i.indrelid = p.oid
      JOIN pg_catalog.pg_class r ON r.oid = i.indexrelid
      JOIN pg_catalog.pg_attribute a ON a.attrelid = p.oid AND a.attnum = i.indkey[0]
      JOIN pg_catalog.pg_opclass o ON o.oid = i.indclass[0]
  ),
  revision_columns AS (
    SELECT * FROM connection_columns
     WHERE name IN ('snapshot_read_revision', 'snapshot_applied_revision', 'snapshot_published_revision')
  ),
  ${COPY_CTES},
  ${M4A_CTES},
  ${ENROLLMENT_CTES},
  ${ENROLLMENT_STAGE_CTES},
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
    EXISTS (SELECT 1 FROM equality) AS equality_column,
    (SELECT count(*)::int FROM revision_columns) AS revision_columns,
    NOT EXISTS (
      SELECT 1 FROM revision_columns r
       WHERE r.atttypid <> 'pg_catalog.int8'::pg_catalog.regtype OR r.atttypmod <> -1
          OR NOT r.attnotnull OR r.attidentity <> '' OR r.attgenerated <> '' OR r.atthasmissing
          OR NOT r.default_collation OR r.def IS DISTINCT FROM '0'
    ) AS revisions_valid,
    (EXISTS (SELECT 1 FROM panel_connection)
      AND (SELECT count(*) FROM connection_columns) = 15 + (SELECT count(*) FROM revision_columns)
      AND NOT EXISTS (
        SELECT 1 FROM connection_expected e LEFT JOIN connection_columns c USING (name)
         WHERE c.name IS NULL OR c.atttypid IS DISTINCT FROM e.type OR c.atttypmod <> e.modifier
            OR c.attnotnull <> e.required OR c.attidentity <> '' OR c.attgenerated <> ''
            OR NOT c.default_collation OR c.def IS DISTINCT FROM e.def
            OR (c.atthasmissing AND (c.name <> 'binding_source' OR c.missing_value IS DISTINCT FROM '{migration}'))
      ) AND (SELECT count(*) FROM connection_constraints) = 3 AND NOT EXISTS (
        SELECT 1 FROM connection_constraints c
         WHERE c.connamespace <> (SELECT oid FROM scope) OR NOT c.convalidated
            OR NOT c.conislocal OR c.coninhcount <> 0 OR c.conparentid <> 0
            OR c.condeferrable OR c.condeferred
      ) AND EXISTS (
        SELECT 1 FROM connection_constraints c WHERE c.conname = 'panel_connections_pkey'
           AND c.contype = 'p' AND c.connoinherit
           AND c.conkey = ARRAY(SELECT a.attnum FROM connection_columns a WHERE a.name = 'id')
           AND EXISTS (
             SELECT 1 FROM connection_indexes i WHERE i.indexrelid = c.conindid
                AND i.valid AND i.relname = c.conname AND i.attname = 'id'
                AND i.indisprimary AND i.indisunique
           )
      ) AND EXISTS (
        SELECT 1 FROM connection_constraints c
         JOIN pg_catalog.pg_class s ON s.oid = c.confrelid
         JOIN pg_catalog.pg_attribute a ON a.attrelid = s.oid AND a.attname = 'id'
               AND a.attnum > 0 AND NOT a.attisdropped
        WHERE c.conname = 'panel_connections_token_secret_id_fkey'
          AND c.contype = 'f' AND c.connoinherit
          AND c.confupdtype = 'c' AND c.confdeltype = 'r' AND c.confmatchtype = 's'
          AND s.relname = 'secrets' AND s.relnamespace = (SELECT oid FROM scope) AND s.relkind = 'r'
          AND c.conkey = ARRAY(SELECT a.attnum FROM connection_columns a WHERE a.name = 'token_secret_id')
          AND c.confkey = ARRAY[a.attnum]
      ) AND EXISTS (
        SELECT 1 FROM connection_constraints c WHERE c.conname = 'panel_connections_binding_source_check'
           AND c.contype = 'c' AND NOT c.connoinherit
           AND c.conkey = ARRAY(SELECT a.attnum FROM connection_columns a WHERE a.name = 'binding_source')
           AND pg_catalog.pg_get_expr(c.conbin, c.conrelid, false) =
               '((binding_source)::text = ANY ((ARRAY[''confirmed''::character varying, ''migration''::character varying])::text[]))'
      ) AND (SELECT count(*) FROM connection_indexes) = 2 AND EXISTS (
        SELECT 1 FROM connection_indexes i WHERE i.relname = 'panel_connections_token_secret_id_idx'
           AND i.valid AND i.attname = 'token_secret_id' AND NOT i.indisprimary AND NOT i.indisunique
      )) AS panel_connection_shape,
    ((SELECT count(*) FROM snapshot_columns WHERE name <> 'equal_observed_at') = 19
      AND NOT EXISTS (
        SELECT 1 FROM snapshot_expected e LEFT JOIN snapshot_columns c USING (name)
         WHERE c.name IS NULL OR c.atttypid IS DISTINCT FROM e.type OR c.atttypmod <> e.modifier
            OR c.attnotnull <> e.required OR c.attidentity <> '' OR c.attgenerated <> ''
            OR c.def IS DISTINCT FROM e.def
      ) AND NOT EXISTS (
        SELECT 1 FROM equality c WHERE c.atttypid <> 'pg_catalog.timestamptz'::pg_catalog.regtype
           OR c.atttypmod <> 3 OR c.attnotnull OR c.attidentity <> '' OR c.attgenerated <> ''
           OR c.def IS NOT NULL OR c.atthasmissing
      ) AND (SELECT count(*) FROM snapshot_constraints) = 1 AND EXISTS (
        SELECT 1 FROM snapshot_constraints c WHERE c.conname = 'panel_snapshots_pkey'
           AND c.contype = 'p' AND c.connamespace = (SELECT oid FROM scope)
           AND c.convalidated AND c.conislocal AND c.coninhcount = 0 AND c.conparentid = 0
           AND NOT c.condeferrable AND NOT c.condeferred
           AND c.conkey = ARRAY(SELECT a.attnum FROM snapshot_columns a WHERE a.name = 'id')
      )) AS snapshot_shape,
    (SELECT count(*)::int FROM copy_relations) AS copy_tables,
    ${COPY_SHAPE} AS copy_shape,
    (SELECT count(*)::int FROM m4a_relations) AS m4a_tables,
    ${M4A_SHAPE} AS m4a_shape,
    ${M4A_SEND_RESULTS_SHAPE} AS m4a_send_results_shape,
    ${M4A_RECORDS_SHAPE} AS m4a_records_shape,
    EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN scope s ON s.oid = c.relnamespace
             WHERE c.relname IN (${M4A_READ_INDEXES.map((name) => `'${name}'`).join(', ')})) AS read_index_names_taken,
    (SELECT count(*)::int FROM enrollment_relations) AS enrollment_tables,
    ${ENROLLMENT_SHAPE} AS enrollment_shape,
    EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN scope s ON s.oid = c.relnamespace
             WHERE c.relname IN (${ENROLLMENT_RELATION_NAMES.map((name) => `'${name}'`).join(', ')})) AS enrollment_names_taken,
    (SELECT count(*)::int FROM stage_relations) AS enrollment_stage_tables,
    ${ENROLLMENT_STAGE_SHAPE} AS enrollment_stage_shape,
    EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN scope s ON s.oid = c.relnamespace
             WHERE c.relname IN (${ENROLLMENT_STAGE_RELATION_NAMES.map((name) => `'${name}'`).join(', ')})) AS enrollment_stage_names_taken,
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

function assertCatalog(
  inventory: readonly InventoryRow[],
  mode: RuntimeAclOptions['mode'],
  absent: readonly string[] = [],
): void {
  const m4a = M4A_TABLES.filter((name) => !absent.includes(name));
  const missing = new Set([
    ...Object.keys(RUNTIME_TABLE_PRIVILEGES)
      .filter((name) => !absent.includes(name))
      .map((name) => objectKey('table', name)),
    ...(mode === 'managed' ? [objectKey('table', HISTORY)] : []),
    objectKey('routine', AUDIT_ROUTINE),
    ...AUDIT_TRIGGERS.map((name) => objectKey('trigger', name)),
    // The routine of the M4a walls exists exactly when its tables do (one migration made them together).
    ...(m4a.length > 0
      ? [objectKey('routine', M4A_ROUTINE), objectKey('routine', M4A_AUDIT_ROUTINE)]
      : []),
    ...m4a.flatMap((table) => m4aTriggers(table).map((name) => objectKey('trigger', name))),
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

/**
 * The runtime's own read-only look at the copy-intent tables: the same exact catalog the migration coordinator demands
 * (columns, CHECK expressions, keys, every unique index, the restricting foreign key), read from `pg_catalog` alone.
 * It exists because history, inventory and grants can all look right while a wall of these immutable records is gone.
 */
export async function assertCopyCatalog(
  client: RuntimeAclClient,
  schema: string,
  ownerOid: string,
): Promise<void> {
  const { rows } = await client.query<{ copy_tables: number; copy_shape: boolean }>(
    COPY_ATTESTATION,
    [schema, ownerOid],
  );
  if (rows[0]?.copy_tables !== COPY_TABLES.length || !rows[0].copy_shape) {
    throw new RuntimeAclError(
      'unexpected_catalog',
      'The copy-intent tables do not match the migrated catalog.',
    );
  }
}

/**
 * The runtime's own read-only look at the M4a records (ADR 0057): every column, CHECK, key, unique index and foreign key
 * (with its deferrability), the append-only triggers and the body of their routine, as migrated. Like the copy-intent
 * attestation, it exists because history, inventory and grants can all look right while a wall of these records is gone.
 */
export async function assertM4aCatalog(
  client: RuntimeAclClient,
  schema: string,
  ownerOid: string,
): Promise<void> {
  const { rows } = await client.query<{ m4a_tables: number; m4a_shape: boolean }>(M4A_ATTESTATION, [
    schema,
    ownerOid,
  ]);
  if (rows[0]?.m4a_tables !== M4A_TABLES.length || !rows[0].m4a_shape) {
    throw new RuntimeAclError(
      'unexpected_catalog',
      'The M4a record tables do not match the migrated catalog.',
    );
  }
}

/**
 * The runtime's own read-only look at the enrollment records (ADR 0060): every column, CHECK, key, index and foreign key
 * as migrated, and nothing hanging on the tables. Like the other attestations, it exists because history, inventory and
 * grants can all look right while a wall of these records is gone.
 */
export async function assertEnrollmentCatalog(
  client: RuntimeAclClient,
  schema: string,
  ownerOid: string,
): Promise<void> {
  const { rows } = await client.query<{ enrollment_tables: number; enrollment_shape: boolean }>(
    ENROLLMENT_ATTESTATION,
    [schema, ownerOid],
  );
  if (rows[0]?.enrollment_tables !== ENROLLMENT_TABLES.length || !rows[0].enrollment_shape) {
    throw new RuntimeAclError(
      'unexpected_catalog',
      'The enrollment record tables do not match the migrated catalog.',
    );
  }
}

/**
 * The runtime's own read-only look at the records of the right to one send (ADR 0061): every column, CHECK, key, index and
 * foreign key as migrated (the unique place of a guard, the key of the one choice, the key that ties a release to its
 * abandon event), and nothing hanging on the tables.
 */
export async function assertEnrollmentStageCatalog(
  client: RuntimeAclClient,
  schema: string,
  ownerOid: string,
): Promise<void> {
  const { rows } = await client.query<{
    enrollment_stage_tables: number;
    enrollment_stage_shape: boolean;
  }>(ENROLLMENT_STAGE_ATTESTATION, [schema, ownerOid]);
  if (
    rows[0]?.enrollment_stage_tables !== ENROLLMENT_STAGE_TABLES.length ||
    !rows[0].enrollment_stage_shape
  ) {
    throw new RuntimeAclError(
      'unexpected_catalog',
      'The tables of the right to one send do not match the migrated catalog.',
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
  if (login.owner_oid === null) {
    throw new RuntimeAclError('unexpected_catalog', 'Expected an owner-managed schema.');
  }
  await assertCopyCatalog(client, schema, login.owner_oid);
  await assertM4aCatalog(client, schema, login.owner_oid);
  await assertEnrollmentCatalog(client, schema, login.owner_oid);
  await assertEnrollmentStageCatalog(client, schema, login.owner_oid);
  await assertDefaults(client, names, login.owner_oid);
  assertGrants(grants, expectedGrants(schema, 'managed'));
}

function isSystemSchema(schema: string): boolean {
  return /^pg_|^information_schema$/iu.test(schema);
}

/** Refuse an unowned scope, an unsafe role or explicit defaults before Prisma creates anything. */
export type ManagedMigrationLayout =
  | 'pre_launch_attempts'
  | 'pre_snapshot_equality'
  | 'pre_artifact_copy_attempts'
  | 'pre_m4a_records'
  | 'pre_m4a_send_results'
  | 'pre_m4a_read_indexes'
  | 'pre_enrollment_preflight'
  | 'pre_enrollment_stage_guard'
  | 'managed';

/**
 * What `20261228000000_m4a_send_results` added as a table: absent exactly in the layouts before `pre_m4a_read_indexes`
 * (which the indexes of the reads alone tell from `managed`).
 */
const SEND_RESULT_TABLES: readonly string[] = M4A_TABLES.filter(
  (name) => !m4aTablesOf('records').includes(name),
);

/** Tables created by the copy-intent migration; every layout before `pre_m4a_records` lacks all three. */
const COPY_TABLES: readonly string[] = [
  'artifact_copy_attempts',
  'artifact_copy_holds',
  'artifact_copy_receipts',
];

export async function assertRuntimeMigrationScope(
  client: RuntimeAclClient,
  schema: string,
  role: string,
  phase: 'preflight' | 'bundled_preflight' | 'reconcile',
): Promise<'empty' | ManagedMigrationLayout> {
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
    equality_column: boolean;
    revision_columns: number;
    revisions_valid: boolean;
    panel_connection_shape: boolean;
    snapshot_shape: boolean;
    copy_tables: number;
    copy_shape: boolean;
    m4a_tables: number;
    m4a_shape: boolean;
    m4a_send_results_shape: boolean;
    m4a_records_shape: boolean;
    read_index_names_taken: boolean;
    enrollment_tables: number;
    enrollment_shape: boolean;
    enrollment_names_taken: boolean;
    enrollment_stage_tables: number;
    enrollment_stage_shape: boolean;
    enrollment_stage_names_taken: boolean;
    history_shape: boolean;
  }>(COORDINATOR, [schema]);
  const reject = () =>
    new RuntimeAclError(
      'unexpected_catalog',
      'The existing migration catalog does not match a supported layout.',
    );
  if (scope?.extra !== false) throw reject();
  // While `20261228120000_m4a_read_indexes` is still ahead (every layout but `managed`), a relation of either of its
  // names, on any table and of any kind, would make its `CREATE INDEX` fail inside the deploy and leave a failed row in
  // the history that blocks every retry: it is refused here, before the deploy and with the history untouched.
  if (phase !== 'reconcile' && inventory.length === 0 && scope.enums.length === 0) {
    if (
      scope.read_index_names_taken ||
      scope.enrollment_names_taken ||
      scope.enrollment_stage_names_taken
    ) {
      throw reject();
    }
    return 'empty';
  }
  // All the tables of one migration or none: each migration is atomic, so a half-present set is drift.
  const copyHeld = inventory.some(({ name }) => COPY_TABLES.includes(name));
  const m4aHeld = inventory.some(
    ({ kind, name }) => kind === 'table' && (M4A_TABLES as readonly string[]).includes(name),
  );
  const sendHeld = inventory.some(
    ({ kind, name }) => kind === 'table' && SEND_RESULT_TABLES.includes(name),
  );
  const enrollmentHeld = inventory.some(
    ({ kind, name }) => kind === 'table' && (ENROLLMENT_TABLES as readonly string[]).includes(name),
  );
  const stageHeld = inventory.some(
    ({ kind, name }) =>
      kind === 'table' && (ENROLLMENT_STAGE_TABLES as readonly string[]).includes(name),
  );
  const m4aTables = sendHeld ? M4A_TABLES.length : m4aHeld ? m4aTablesOf('records').length : 0;
  assertCatalog(inventory, 'managed', [
    ...(copyHeld ? [] : COPY_TABLES),
    ...(m4aHeld ? [] : M4A_TABLES),
    ...(m4aHeld && !sendHeld ? SEND_RESULT_TABLES : []),
    ...(enrollmentHeld ? [] : ENROLLMENT_TABLES),
    ...(stageHeld ? [] : ENROLLMENT_STAGE_TABLES),
  ]);
  if (
    !scope.history_shape ||
    !scope.snapshot_shape ||
    !scope.revisions_valid ||
    !scope.panel_connection_shape ||
    scope.copy_tables !== (copyHeld ? COPY_TABLES.length : 0) ||
    (copyHeld && !scope.copy_shape) ||
    scope.m4a_tables !== m4aTables ||
    // The send results come only on top of the exact records, and the records only as their migration left them; with
    // the send results the catalog is either exactly as their migration left it or exactly the current one, with the
    // indexes of the reads (the two shapes differ in those indexes, so at most one of them holds).
    (sendHeld && !scope.m4a_shape && !scope.m4a_send_results_shape) ||
    (m4aHeld && !sendHeld && !scope.m4a_records_shape) ||
    scope.revision_columns !== (scope.equality_column ? 3 : 0) ||
    !sameNames(scope.enums, COORDINATOR_ENUMS) ||
    (scope.equality_column && !scope.launch_column) ||
    (copyHeld && !scope.equality_column) ||
    (m4aHeld && !copyHeld) ||
    // The enrollment records come only on top of the exact current M4a catalog (the indexes of the reads included),
    // all three tables or none, and exactly as their migration left them.
    scope.enrollment_tables !== (enrollmentHeld ? ENROLLMENT_TABLES.length : 0) ||
    (enrollmentHeld && (!scope.enrollment_shape || !sendHeld || !scope.m4a_shape)) ||
    // The records of the right to one send come only on top of the exact enrollment records (a foreign key leads to
    // them), all five tables or none, and exactly as their migration left them.
    scope.enrollment_stage_tables !== (stageHeld ? ENROLLMENT_STAGE_TABLES.length : 0) ||
    (stageHeld && (!scope.enrollment_stage_shape || !enrollmentHeld || !scope.enrollment_shape)) ||
    (phase === 'reconcile' && !(sendHeld && scope.m4a_shape && enrollmentHeld && stageHeld))
  )
    throw reject();
  const layout: ManagedMigrationLayout = sendHeld
    ? scope.m4a_shape
      ? enrollmentHeld
        ? stageHeld
          ? 'managed'
          : 'pre_enrollment_stage_guard'
        : 'pre_enrollment_preflight'
      : 'pre_m4a_read_indexes'
    : m4aHeld
      ? 'pre_m4a_send_results'
      : copyHeld
        ? 'pre_m4a_records'
        : scope.equality_column
          ? 'pre_artifact_copy_attempts'
          : scope.launch_column
            ? 'pre_snapshot_equality'
            : 'pre_launch_attempts';
  // In the layouts from `pre_enrollment_preflight` on the names are the two indexes themselves, which the exact M4a shape
  // has just compared; in every layout before them the migration of the indexes is still ahead.
  if (
    layout !== 'managed' &&
    layout !== 'pre_enrollment_stage_guard' &&
    layout !== 'pre_enrollment_preflight' &&
    scope.read_index_names_taken
  ) {
    throw reject();
  }
  // The same for the relations of the enrollment migration, which is ahead in every layout before it (the layouts after it
  // hold its tables, which the exact shape has just compared).
  if (
    layout !== 'managed' &&
    layout !== 'pre_enrollment_stage_guard' &&
    scope.enrollment_names_taken
  ) {
    throw reject();
  }
  // And for the relations of the migration of the right to one send, ahead in every layout but `managed`.
  if (layout !== 'managed' && scope.enrollment_stage_names_taken) throw reject();
  return layout;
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
      `REVOKE ALL PRIVILEGES ON FUNCTION ${qualified(M4A_ROUTINE)}() ${from}`,
      `REVOKE ALL PRIVILEGES ON FUNCTION ${qualified(M4A_AUDIT_ROUTINE)}() ${from}`,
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
