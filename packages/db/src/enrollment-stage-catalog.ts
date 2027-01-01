// The exact catalog of the records of the right to one send (ADR 0061, migration `20261231120000_enrollment_stage_guard`):
// the five tables with every column (type, size, nullability, default), every primary key, index (unique or not) and
// foreign key, and every CHECK as PostgreSQL 17 deparses it. They are plain history tables like those of ADR 0060: there is
// no trigger, routine or sequence, and the runtime login can only add rows (see `RUNTIME_TABLE_PRIVILEGES`). The migration
// coordinator demands this shape of a schema that holds the tables, and the runtime login attests it on its own, so a wall
// that was dropped (the unique place of a guard, the foreign key that ties a release to its abandon event, the one-choice
// key) while history and grants still look right is found.

export const ENROLLMENT_STAGE_TABLES = [
  'enrollment_stage_plans',
  'enrollment_stage_targets',
  'enrollment_stage_attempts',
  'enrollment_stage_events',
  'enrollment_stage_releases',
] as const;

type ColumnType = 'uuid' | 'int4' | 'int8' | 'bool' | 'jsonb' | 'ts' | `v${number}`;
/** `[name, type, required, default expression]`. */
type Column = readonly [name: string, type: ColumnType, required: boolean, def: string | null];

const NOW = 'CURRENT_TIMESTAMP';

const COLUMNS: Readonly<Record<(typeof ENROLLMENT_STAGE_TABLES)[number], readonly Column[]>> = {
  enrollment_stage_plans: [
    ['id', 'uuid', true, null],
    ['plan_hash', 'v64', true, null],
    ['server_id', 'uuid', true, null],
    ['access_id', 'uuid', true, null],
    ['destination_revision', 'int4', true, null],
    ['fingerprint_sha256', 'v50', true, null],
    ['secret_id', 'uuid', true, null],
    ['secret_revision', 'int4', true, null],
    ['preflight_attempt_id', 'uuid', true, null],
    ['artifact_version', 'v40', true, null],
    ['artifact_sha256', 'v64', true, null],
    ['window_not_before', 'ts', true, null],
    ['window_not_after', 'ts', true, null],
    ['evidence', 'jsonb', true, null],
    ['policy', 'jsonb', true, null],
    ['host_facts', 'jsonb', true, null],
    ['created_by_id', 'uuid', true, null],
    ['created_by_name', 'v64', false, null],
    ['created_at', 'ts', true, NOW],
    ['audit_seq', 'int8', true, null],
  ],
  enrollment_stage_targets: [
    ['id', 'uuid', true, null],
    ['slot', 'v64', true, null],
    ['generation', 'int4', true, null],
    ['cluster_id', 'v20', true, null],
    ['created_at', 'ts', true, NOW],
    ['audit_seq', 'int8', true, null],
  ],
  enrollment_stage_attempts: [
    ['id', 'uuid', true, null],
    ['request_id', 'uuid', true, null],
    ['request_digest', 'v64', true, null],
    ['plan_id', 'uuid', true, null],
    ['target_id', 'uuid', true, null],
    ['slot', 'v64', true, null],
    ['generation', 'int4', true, null],
    ['epoch', 'int4', true, null],
    ['prev_epoch', 'int4', false, null],
    ['server_id', 'uuid', true, null],
    ['address', 'v255', true, null],
    ['fingerprint_sha256', 'v50', true, null],
    ['requested_by_id', 'uuid', true, null],
    ['approved_by_id', 'uuid', true, null],
    ['approved_by_name', 'v64', false, null],
    ['self_approved', 'bool', true, null],
    ['decided_at', 'ts', true, null],
    ['clock_uncertainty_ms', 'int4', true, null],
    ['audit_seq', 'int8', true, null],
  ],
  enrollment_stage_events: [
    ['id', 'uuid', true, null],
    ['attempt_id', 'uuid', true, null],
    ['seq', 'int4', true, null],
    ['kind', 'v24', true, null],
    ['choice_key', 'uuid', false, null],
    ['ready_key', 'uuid', false, null],
    ['body', 'jsonb', true, null],
    ['occurred_at', 'ts', true, NOW],
    ['audit_seq', 'int8', true, null],
  ],
  enrollment_stage_releases: [
    ['slot', 'v64', true, null],
    ['epoch', 'int4', true, null],
    ['attempt_id', 'uuid', true, null],
    ['event_id', 'uuid', true, null],
    ['kind', 'v16', true, null],
    ['released_at', 'ts', true, NOW],
    ['audit_seq', 'int8', true, null],
  ],
};

/** `[table, name, primary, columns, unique]`: every index is a plain btree on plain columns. */
type Index = readonly [
  table: string,
  name: string,
  primary: boolean,
  columns: readonly string[],
  unique: boolean,
];
const INDEXES: readonly Index[] = [
  ['enrollment_stage_plans', 'enrollment_stage_plans_pkey', true, ['id'], true],
  ['enrollment_stage_plans', 'enrollment_stage_plans_hash_key', false, ['plan_hash'], true],
  ['enrollment_stage_targets', 'enrollment_stage_targets_pkey', true, ['id'], true],
  [
    'enrollment_stage_targets',
    'enrollment_stage_targets_key',
    false,
    ['slot', 'generation', 'cluster_id'],
    true,
  ],
  [
    'enrollment_stage_targets',
    'enrollment_stage_targets_ref_key',
    false,
    ['id', 'slot', 'generation'],
    true,
  ],
  ['enrollment_stage_attempts', 'enrollment_stage_attempts_pkey', true, ['id'], true],
  [
    'enrollment_stage_attempts',
    'enrollment_stage_attempts_request_key',
    false,
    ['request_id'],
    true,
  ],
  // The guard: one place `(slot, epoch)` per physical target, whatever the generation, the alias or the inventory row.
  [
    'enrollment_stage_attempts',
    'enrollment_stage_attempts_guard_key',
    false,
    ['slot', 'epoch'],
    true,
  ],
  [
    'enrollment_stage_attempts',
    'enrollment_stage_attempts_ref_key',
    false,
    ['id', 'slot', 'epoch'],
    true,
  ],
  ['enrollment_stage_events', 'enrollment_stage_events_pkey', true, ['id'], true],
  [
    'enrollment_stage_events',
    'enrollment_stage_events_seq_key',
    false,
    ['attempt_id', 'seq'],
    true,
  ],
  // The one choice (`dispatch` or `abandon`) and the one `READY` of an attempt.
  ['enrollment_stage_events', 'enrollment_stage_events_choice_key', false, ['choice_key'], true],
  ['enrollment_stage_events', 'enrollment_stage_events_ready_key', false, ['ready_key'], true],
  [
    'enrollment_stage_events',
    'enrollment_stage_events_ref_key',
    false,
    ['id', 'attempt_id', 'kind'],
    true,
  ],
  ['enrollment_stage_releases', 'enrollment_stage_releases_pkey', true, ['slot', 'epoch'], true],
];

/** Everything of this migration that is a relation of the schema: its tables and the index of each key. */
export const ENROLLMENT_STAGE_RELATION_NAMES: readonly string[] = [
  ...ENROLLMENT_STAGE_TABLES,
  ...INDEXES.map(([, name]) => name),
];

const FINGERPRINT =
  "((fingerprint_sha256)::text ~ '^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$'::text)";

/** `[table, name, columns (sorted), expression as PostgreSQL 17 deparses it]`. */
const CHECKS: readonly (readonly [string, string, readonly string[], string])[] = (
  [
    [
      'enrollment_stage_plans',
      'enrollment_stage_plans_check',
      [
        'plan_hash',
        'artifact_sha256',
        'fingerprint_sha256',
        'destination_revision',
        'secret_revision',
        'audit_seq',
        'window_not_after',
        'window_not_before',
        'evidence',
        'policy',
        'host_facts',
      ],
      `(((plan_hash)::text ~ '^[0-9a-f]{64}$'::text) AND ((artifact_sha256)::text ~ '^[0-9a-f]{64}$'::text) AND ${FINGERPRINT} AND (destination_revision >= 1) AND (secret_revision >= 1) AND (audit_seq >= 1) AND (window_not_after > window_not_before) AND (jsonb_typeof(evidence) = 'array'::text) AND (jsonb_typeof(policy) = 'object'::text) AND (jsonb_typeof(host_facts) = 'object'::text))`,
    ],
    [
      'enrollment_stage_targets',
      'enrollment_stage_targets_check',
      ['slot', 'generation', 'cluster_id', 'audit_seq'],
      "(((slot)::text ~ '^[a-z0-9][a-z0-9._-]{0,63}$'::text) AND (generation >= 1) AND ((cluster_id)::text ~ '^[0-9]{1,20}$'::text) AND (audit_seq >= 1))",
    ],
    [
      'enrollment_stage_attempts',
      'enrollment_stage_attempts_check',
      [
        'request_digest',
        'fingerprint_sha256',
        'generation',
        'epoch',
        'prev_epoch',
        'self_approved',
        'requested_by_id',
        'approved_by_id',
        'clock_uncertainty_ms',
        'audit_seq',
      ],
      `(((request_digest)::text ~ '^[0-9a-f]{64}$'::text) AND ${FINGERPRINT} AND (generation >= 1) AND (epoch >= 1) AND ((epoch = 1) = (prev_epoch IS NULL)) AND ((prev_epoch IS NULL) OR (prev_epoch = (epoch - 1))) AND (self_approved = (requested_by_id = approved_by_id)) AND (clock_uncertainty_ms >= 0) AND (audit_seq >= 1))`,
    ],
    [
      'enrollment_stage_events',
      'enrollment_stage_events_check',
      ['seq', 'kind', 'body', 'choice_key', 'attempt_id', 'ready_key', 'audit_seq'],
      "((seq >= 1) AND ((kind)::text = ANY ((ARRAY['decision'::character varying, 'ready'::character varying, 'dispatch'::character varying, 'abandon'::character varying, 'observation'::character varying, 'lost'::character varying, 'quarantine_resolution'::character varying])::text[])) AND (jsonb_typeof(body) = 'object'::text) AND (((kind)::text = ANY ((ARRAY['dispatch'::character varying, 'abandon'::character varying])::text[])) = (choice_key IS NOT NULL)) AND ((choice_key IS NULL) OR (choice_key = attempt_id)) AND (((kind)::text = 'ready'::text) = (ready_key IS NOT NULL)) AND ((ready_key IS NULL) OR (ready_key = attempt_id)) AND (audit_seq >= 1))",
    ],
    [
      'enrollment_stage_releases',
      'enrollment_stage_releases_check',
      ['epoch', 'kind', 'audit_seq'],
      "((epoch >= 1) AND ((kind)::text = 'abandon'::text) AND (audit_seq >= 1))",
    ],
  ] as const
).map(([table, name, columns, expression]) => [table, name, [...columns].sort(), expression]);

/** `[table, name, columns, referenced table, referenced columns, referenced index]`; RESTRICT, MATCH SIMPLE. */
const FOREIGN_KEYS = [
  [
    'enrollment_stage_plans',
    'enrollment_stage_plans_preflight_fkey',
    ['preflight_attempt_id'],
    'enrollment_preflight_attempts',
    ['id'],
    'enrollment_preflight_attempts_pkey',
  ],
  [
    'enrollment_stage_attempts',
    'enrollment_stage_attempts_plan_fkey',
    ['plan_id'],
    'enrollment_stage_plans',
    ['id'],
    'enrollment_stage_plans_pkey',
  ],
  [
    'enrollment_stage_attempts',
    'enrollment_stage_attempts_target_fkey',
    ['target_id', 'slot', 'generation'],
    'enrollment_stage_targets',
    ['id', 'slot', 'generation'],
    'enrollment_stage_targets_ref_key',
  ],
  [
    'enrollment_stage_attempts',
    'enrollment_stage_attempts_prev_fkey',
    ['slot', 'prev_epoch'],
    'enrollment_stage_releases',
    ['slot', 'epoch'],
    'enrollment_stage_releases_pkey',
  ],
  [
    'enrollment_stage_events',
    'enrollment_stage_events_attempt_fkey',
    ['attempt_id'],
    'enrollment_stage_attempts',
    ['id'],
    'enrollment_stage_attempts_pkey',
  ],
  [
    'enrollment_stage_releases',
    'enrollment_stage_releases_attempt_fkey',
    ['attempt_id', 'slot', 'epoch'],
    'enrollment_stage_attempts',
    ['id', 'slot', 'epoch'],
    'enrollment_stage_attempts_ref_key',
  ],
  [
    'enrollment_stage_releases',
    'enrollment_stage_releases_event_fkey',
    ['event_id', 'attempt_id', 'kind'],
    'enrollment_stage_events',
    ['id', 'attempt_id', 'kind'],
    'enrollment_stage_events_ref_key',
  ],
] as const;

const lit = (value: string): string => `'${value.replaceAll("'", "''")}'`;
const arr = (values: readonly string[]): string => `ARRAY[${values.map(lit).join(', ')}]::text[]`;

const TYPE_SQL: Record<string, string> = {
  uuid: "'pg_catalog.uuid'::pg_catalog.regtype::oid",
  int4: "'pg_catalog.int4'::pg_catalog.regtype::oid",
  int8: "'pg_catalog.int8'::pg_catalog.regtype::oid",
  bool: "'pg_catalog.bool'::pg_catalog.regtype::oid",
  jsonb: "'pg_catalog.jsonb'::pg_catalog.regtype::oid",
  ts: "'pg_catalog.timestamptz'::pg_catalog.regtype::oid",
  varchar: "'pg_catalog.varchar'::pg_catalog.regtype::oid",
};

function columnRow(table: string, [name, type, required, def]: Column): string {
  const varchar = type.startsWith('v');
  const sqlType = TYPE_SQL[varchar ? 'varchar' : type] ?? 'NULL::oid';
  const modifier = varchar ? Number(type.slice(1)) + 4 : type === 'ts' ? 3 : -1;
  return `(${lit(table)}, ${lit(name)}, ${sqlType}, ${String(modifier)}, ${String(required)}, ${def === null ? 'NULL::text' : lit(def)})`;
}

const counts = {
  tables: ENROLLMENT_STAGE_TABLES.length,
  columns: Object.values(COLUMNS).reduce((sum, list) => sum + list.length, 0),
  indexes: INDEXES.length,
  // Primary keys, foreign keys and CHECKs: an index that is not a key has no constraint row.
  constraints: ENROLLMENT_STAGE_TABLES.length + FOREIGN_KEYS.length + CHECKS.length,
  // PostgreSQL enforces each foreign key through four internal triggers: two on the table, two on the referenced one.
  fkTriggers: FOREIGN_KEYS.length * 4,
};

/**
 * The CTEs of the attestation. They need `scope` (the schema) and `actor` (the owner) around them. None of the five tables
 * has a user trigger: a trigger on one of them is not part of this catalog and fails the shape.
 */
export const ENROLLMENT_STAGE_CTES = `
  stage_relations AS (
    SELECT c.oid, c.relname::text AS name,
           (c.relkind = 'r' AND c.relpersistence = 'p' AND c.relowner = (SELECT oid FROM actor)
            AND NOT c.relispartition
            AND c.relam = (SELECT oid FROM pg_catalog.pg_am WHERE amname = 'heap' AND amtype = 't')
            AND NOT c.relrowsecurity AND NOT c.relforcerowsecurity
            AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i
                             WHERE i.inhrelid = c.oid OR i.inhparent = c.oid)) AS valid
      FROM pg_catalog.pg_class c JOIN scope s ON s.oid = c.relnamespace
     WHERE c.relname IN (${ENROLLMENT_STAGE_TABLES.map(lit).join(', ')})
  ),
  stage_columns AS (
    SELECT r.name AS rel, a.attname::text AS name, a.atttypid, a.atttypmod, a.attnotnull,
           a.attidentity, a.attgenerated, a.atthasmissing,
           a.attcollation = t.typcollation AS default_collation,
           pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS def
      FROM stage_relations r JOIN pg_catalog.pg_attribute a ON a.attrelid = r.oid
      JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
      LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attnum > 0 AND NOT a.attisdropped
  ),
  stage_expected_columns(rel, name, type, modifier, required, def) AS (
    VALUES ${Object.entries(COLUMNS)
      .flatMap(([table, columns]) => columns.map((column) => columnRow(table, column)))
      .join(',\n           ')}
  ),
  stage_indexes AS (
    SELECT r.name AS rel, ic.relname::text AS name, i.indexrelid, i.indisprimary, i.indisunique,
           i.indnkeyatts, i.indnatts,
           (ic.relam = (SELECT oid FROM pg_catalog.pg_am WHERE amname = 'btree' AND amtype = 'i')
            AND ic.relowner = (SELECT oid FROM actor) AND ic.relkind = 'i'
            AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate AND NOT i.indisexclusion
            AND NOT i.indnullsnotdistinct AND i.indpred IS NULL AND i.indexprs IS NULL) AS plain
      FROM stage_relations r JOIN pg_catalog.pg_index i ON i.indrelid = r.oid
      JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
  ),
  stage_index_keys AS (
    SELECT i.indexrelid, k.ord, a.attname::text AS col,
           (k.opt = 0 AND k.coll = a.attcollation AND o.opcdefault
            AND o.opcmethod = (SELECT oid FROM pg_catalog.pg_am WHERE amname = 'btree' AND amtype = 'i')) AS ok
      FROM pg_catalog.pg_index i
      JOIN stage_indexes mi ON mi.indexrelid = i.indexrelid
      CROSS JOIN LATERAL ROWS FROM (pg_catalog.unnest(i.indkey::int2[]), pg_catalog.unnest(i.indclass::oid[]),
                                    pg_catalog.unnest(i.indcollation::oid[]), pg_catalog.unnest(i.indoption::int2[]))
        WITH ORDINALITY AS k(attnum, opcls, coll, opt, ord)
      JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
      JOIN pg_catalog.pg_opclass o ON o.oid = k.opcls
  ),
  stage_expected_indexes(rel, name, primary_key, cols, is_unique) AS (
    VALUES ${INDEXES.map(
      ([table, name, primary, columns, unique]) =>
        `(${lit(table)}, ${lit(name)}, ${String(primary)}, ${arr(columns)}, ${String(unique)})`,
    ).join(',\n           ')}
  ),
  stage_constraints AS (
    SELECT r.name AS rel, c.conname::text AS conname, c.contype::text AS kind, c.connamespace, c.convalidated,
           c.conislocal, c.coninhcount, c.conparentid, c.condeferrable, c.condeferred, c.connoinherit,
           c.confupdtype::text AS on_update, c.confdeltype::text AS on_delete, c.confmatchtype::text AS matching,
           (SELECT ic.relname::text FROM pg_catalog.pg_class ic WHERE ic.oid = c.conindid
               AND ic.relnamespace = (SELECT oid FROM scope)) AS index_name,
           (SELECT rr.relname::text FROM pg_catalog.pg_class rr WHERE rr.oid = c.confrelid
               AND rr.relnamespace = (SELECT oid FROM scope) AND rr.relkind = 'r') AS ref_rel,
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
      FROM stage_relations r JOIN pg_catalog.pg_constraint c ON c.conrelid = r.oid
  ),
  stage_expected_constraints(rel, name, kind, cols, expr, ref_rel, ref_cols, index_name) AS (
    VALUES ${[
      ...INDEXES.filter(([, , primary]) => primary).map(
        ([table, name, , columns]) =>
          `(${lit(table)}, ${lit(name)}, 'p', ${arr(columns)}, NULL::text, NULL::text, NULL::text[], ${lit(name)})`,
      ),
      ...FOREIGN_KEYS.map(
        ([table, name, columns, refTable, refColumns, refIndex]) =>
          `(${lit(table)}, ${lit(name)}, 'f', ${arr(columns)}, NULL, ${lit(refTable)}, ${arr(refColumns)}, ${lit(refIndex)})`,
      ),
      ...CHECKS.map(
        ([table, name, columns, expression]) =>
          `(${lit(table)}, ${lit(name)}, 'c', ${arr(columns)}, ${lit(expression)}, NULL, NULL, NULL)`,
      ),
    ].join(',\n           ')}
  ),
  stage_triggers AS (
    SELECT t.tgname FROM stage_relations r JOIN pg_catalog.pg_trigger t ON t.tgrelid = r.oid
     WHERE NOT t.tgisinternal
  ),
  stage_fk_triggers AS (
    SELECT t.tgenabled
      FROM pg_catalog.pg_trigger t
      JOIN pg_catalog.pg_constraint c ON c.oid = t.tgconstraint
      JOIN stage_relations r ON r.oid = c.conrelid
     WHERE t.tgisinternal AND c.contype = 'f'
  )`;

/** True exactly when the five tables are as migrated and nothing else hangs on them. */
export const ENROLLMENT_STAGE_SHAPE = `((SELECT count(*) FROM stage_relations) = ${String(counts.tables)}
      AND NOT EXISTS (SELECT 1 FROM stage_relations WHERE NOT valid)
      AND (SELECT count(*) FROM stage_columns) = ${String(counts.columns)}
      AND NOT EXISTS (
        SELECT 1 FROM stage_expected_columns e
          LEFT JOIN stage_columns c ON c.rel = e.rel AND c.name = e.name
         WHERE c.name IS NULL OR c.atttypid IS DISTINCT FROM e.type OR c.atttypmod <> e.modifier
            OR c.attnotnull <> e.required OR c.attidentity <> '' OR c.attgenerated <> ''
            OR c.atthasmissing OR NOT c.default_collation OR c.def IS DISTINCT FROM e.def
      )
      AND (SELECT count(*) FROM stage_constraints) = ${String(counts.constraints)}
      AND NOT EXISTS (
        SELECT 1 FROM stage_constraints c
          LEFT JOIN stage_expected_constraints e ON e.rel = c.rel AND e.name = c.conname
         WHERE e.name IS NULL OR c.kind <> e.kind
            OR (CASE WHEN c.kind IN ('p', 'f') THEN c.cols_ordered ELSE c.cols_sorted END) IS DISTINCT FROM e.cols
            OR c.expr IS DISTINCT FROM e.expr OR c.connamespace <> (SELECT oid FROM scope)
            OR NOT c.convalidated OR NOT c.conislocal OR c.coninhcount <> 0 OR c.conparentid <> 0
            OR c.condeferrable OR c.condeferred
            OR c.connoinherit <> (c.kind <> 'c')
            OR c.index_name IS DISTINCT FROM e.index_name
            OR (c.kind = 'f' AND (c.on_update <> 'r' OR c.on_delete <> 'r' OR c.matching <> 's'
                OR c.ref_rel IS DISTINCT FROM e.ref_rel OR c.ref_cols IS DISTINCT FROM e.ref_cols))
      )
      AND (SELECT count(*) FROM stage_indexes) = ${String(counts.indexes)}
      AND NOT EXISTS (
        SELECT 1 FROM stage_indexes i
          LEFT JOIN stage_expected_indexes e ON e.rel = i.rel AND e.name = i.name
         WHERE e.name IS NULL OR NOT i.plain OR i.indisunique IS DISTINCT FROM e.is_unique
            OR i.indisprimary IS DISTINCT FROM e.primary_key
            OR i.indnkeyatts <> cardinality(e.cols) OR i.indnatts <> i.indnkeyatts
            OR ARRAY(SELECT k.col FROM stage_index_keys k WHERE k.indexrelid = i.indexrelid ORDER BY k.ord)
               IS DISTINCT FROM e.cols
            OR EXISTS (SELECT 1 FROM stage_index_keys k WHERE k.indexrelid = i.indexrelid AND NOT k.ok)
      )
      AND NOT EXISTS (SELECT 1 FROM stage_triggers)
      AND (SELECT count(*) FROM stage_fk_triggers) = ${String(counts.fkTriggers)}
      AND NOT EXISTS (SELECT 1 FROM stage_fk_triggers WHERE tgenabled NOT IN ('O', 'A')))`;

/** The runtime login's own read-only look (`$1` the schema, `$2` the owner's oid). */
export const ENROLLMENT_STAGE_ATTESTATION = `/* acl: enrollment stage shape */
  WITH scope AS (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = $1),
  actor AS (SELECT $2::pg_catalog.oid AS oid),
  ${ENROLLMENT_STAGE_CTES}
  SELECT (SELECT count(*)::int FROM stage_relations) AS enrollment_stage_tables, ${ENROLLMENT_STAGE_SHAPE} AS enrollment_stage_shape`;
