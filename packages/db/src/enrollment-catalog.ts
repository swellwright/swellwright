// The exact catalog of the enrollment records (ADR 0060, migration `20261231000000_enrollment_preflight`): the three
// tables with every column (type, size, nullability, default), every primary key, index (unique or not) and foreign key,
// and every CHECK as PostgreSQL 17 deparses it. They are plain history tables: there is no trigger, routine or
// sequence, and the runtime login can only add rows (see `RUNTIME_TABLE_PRIVILEGES`). The migration coordinator demands
// this shape of a schema that holds the tables, and the runtime login attests it on its own, so a wall that was dropped
// while history and grants still look right is found.

export const ENROLLMENT_TABLES = [
  'enrollment_confirmations',
  'enrollment_preflight_attempts',
  'enrollment_preflight_results',
] as const;

/** Everything of this migration that is a relation of the schema: its tables and the index of each key. */
export const ENROLLMENT_RELATION_NAMES = [
  ...ENROLLMENT_TABLES,
  'enrollment_confirmations_pkey',
  'enrollment_confirmations_key',
  'enrollment_preflight_attempts_pkey',
  'enrollment_preflight_attempts_request_key',
  'enrollment_preflight_attempts_server_idx',
  'enrollment_preflight_results_pkey',
] as const;

type ColumnType = 'uuid' | 'int4' | 'int8' | 'jsonb' | 'ts' | `v${number}`;
/** `[name, type, required, default expression]`. */
type Column = readonly [name: string, type: ColumnType, required: boolean, def: string | null];

const NOW = 'CURRENT_TIMESTAMP';

const COLUMNS: Readonly<Record<(typeof ENROLLMENT_TABLES)[number], readonly Column[]>> = {
  enrollment_confirmations: [
    ['id', 'uuid', true, null],
    ['server_id', 'uuid', true, null],
    ['destination_revision', 'int4', true, null],
    ['algorithm', 'v32', true, null],
    ['fingerprint_sha256', 'v50', true, null],
    ['confirmed_by_id', 'uuid', true, null],
    ['confirmed_by_name', 'v64', false, null],
    ['confirmed_at', 'ts', true, NOW],
    ['audit_seq', 'int8', true, null],
  ],
  enrollment_preflight_attempts: [
    ['id', 'uuid', true, null],
    ['request_id', 'uuid', true, null],
    ['server_id', 'uuid', true, null],
    ['access_id', 'uuid', true, null],
    ['destination_revision', 'int4', true, null],
    ['fingerprint_sha256', 'v50', true, null],
    ['script_sha256', 'v64', true, null],
    ['requested_by_id', 'uuid', true, null],
    ['requested_at', 'ts', true, NOW],
    ['audit_seq', 'int8', true, null],
  ],
  enrollment_preflight_results: [
    ['attempt_id', 'uuid', true, null],
    ['finished_at', 'ts', true, NOW],
    ['duration_ms', 'int4', true, null],
    ['outcome', 'v16', true, null],
    ['error_code', 'v40', false, null],
    ['login_error', 'v32', false, null],
    ['verdict', 'v16', false, null],
    ['report', 'jsonb', false, null],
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
  ['enrollment_confirmations', 'enrollment_confirmations_pkey', true, ['id'], true],
  [
    'enrollment_confirmations',
    'enrollment_confirmations_key',
    false,
    ['server_id', 'destination_revision', 'fingerprint_sha256', 'confirmed_by_id'],
    true,
  ],
  ['enrollment_preflight_attempts', 'enrollment_preflight_attempts_pkey', true, ['id'], true],
  [
    'enrollment_preflight_attempts',
    'enrollment_preflight_attempts_request_key',
    false,
    ['request_id'],
    true,
  ],
  [
    'enrollment_preflight_attempts',
    'enrollment_preflight_attempts_server_idx',
    false,
    ['server_id', 'requested_at'],
    false,
  ],
  ['enrollment_preflight_results', 'enrollment_preflight_results_pkey', true, ['attempt_id'], true],
];

const FINGERPRINT =
  "((fingerprint_sha256)::text ~ '^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$'::text)";

/** `[table, name, columns (sorted), expression as PostgreSQL 17 deparses it]`. */
const CHECKS: readonly (readonly [string, string, readonly string[], string])[] = [
  [
    'enrollment_confirmations',
    'enrollment_confirmations_check',
    ['audit_seq', 'destination_revision', 'fingerprint_sha256'],
    `((destination_revision >= 1) AND (audit_seq >= 1) AND ${FINGERPRINT})`,
  ],
  [
    'enrollment_preflight_attempts',
    'enrollment_preflight_attempts_check',
    ['audit_seq', 'destination_revision', 'fingerprint_sha256', 'script_sha256'],
    `((destination_revision >= 1) AND (audit_seq >= 1) AND ${FINGERPRINT} AND ((script_sha256)::text ~ '^[0-9a-f]{64}$'::text))`,
  ],
  [
    'enrollment_preflight_results',
    'enrollment_preflight_results_check',
    ['audit_seq', 'duration_ms', 'error_code', 'login_error', 'outcome', 'report', 'verdict'],
    "((duration_ms >= 0) AND (audit_seq >= 1) AND ((outcome)::text = ANY ((ARRAY['checked'::character varying, 'login_failed'::character varying, 'unreadable'::character varying, 'refused'::character varying])::text[])) AND (((outcome)::text = 'checked'::text) = (verdict IS NOT NULL)) AND (((outcome)::text = 'checked'::text) = (report IS NOT NULL)) AND ((verdict IS NULL) OR ((verdict)::text = ANY ((ARRAY['ready'::character varying, 'blocked'::character varying, 'incomplete'::character varying])::text[]))) AND (((outcome)::text = 'login_failed'::text) = (login_error IS NOT NULL)) AND (((outcome)::text = 'refused'::text) = (error_code IS NOT NULL)))",
  ],
];

/** `[table, name, columns, referenced table, referenced columns, referenced index]`; RESTRICT, MATCH SIMPLE. */
const FOREIGN_KEYS = [
  [
    'enrollment_preflight_results',
    'enrollment_preflight_results_attempt_fkey',
    ['attempt_id'],
    'enrollment_preflight_attempts',
    ['id'],
    'enrollment_preflight_attempts_pkey',
  ],
] as const;

const lit = (value: string): string => `'${value.replaceAll("'", "''")}'`;
const arr = (values: readonly string[]): string => `ARRAY[${values.map(lit).join(', ')}]::text[]`;

const TYPE_SQL: Record<string, string> = {
  uuid: "'pg_catalog.uuid'::pg_catalog.regtype::oid",
  int4: "'pg_catalog.int4'::pg_catalog.regtype::oid",
  int8: "'pg_catalog.int8'::pg_catalog.regtype::oid",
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
  tables: ENROLLMENT_TABLES.length,
  columns: Object.values(COLUMNS).reduce((sum, list) => sum + list.length, 0),
  indexes: INDEXES.length,
  // Primary keys, foreign keys and CHECKs: an index that is not a key has no constraint row.
  constraints: ENROLLMENT_TABLES.length + FOREIGN_KEYS.length + CHECKS.length,
  // PostgreSQL enforces each foreign key through four internal triggers: two on the table, two on the referenced one.
  fkTriggers: FOREIGN_KEYS.length * 4,
};

/**
 * The CTEs of the attestation. They need `scope` (the schema) and `actor` (the owner) around them. All three tables have
 * no user trigger: a trigger on one of them is not part of this catalog and fails the shape.
 */
export const ENROLLMENT_CTES = `
  enrollment_relations AS (
    SELECT c.oid, c.relname::text AS name,
           (c.relkind = 'r' AND c.relpersistence = 'p' AND c.relowner = (SELECT oid FROM actor)
            AND NOT c.relispartition
            AND c.relam = (SELECT oid FROM pg_catalog.pg_am WHERE amname = 'heap' AND amtype = 't')
            AND NOT c.relrowsecurity AND NOT c.relforcerowsecurity
            AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i
                             WHERE i.inhrelid = c.oid OR i.inhparent = c.oid)) AS valid
      FROM pg_catalog.pg_class c JOIN scope s ON s.oid = c.relnamespace
     WHERE c.relname IN (${ENROLLMENT_TABLES.map(lit).join(', ')})
  ),
  enrollment_columns AS (
    SELECT r.name AS rel, a.attname::text AS name, a.atttypid, a.atttypmod, a.attnotnull,
           a.attidentity, a.attgenerated, a.atthasmissing,
           a.attcollation = t.typcollation AS default_collation,
           pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS def
      FROM enrollment_relations r JOIN pg_catalog.pg_attribute a ON a.attrelid = r.oid
      JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
      LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attnum > 0 AND NOT a.attisdropped
  ),
  enrollment_expected_columns(rel, name, type, modifier, required, def) AS (
    VALUES ${Object.entries(COLUMNS)
      .flatMap(([table, columns]) => columns.map((column) => columnRow(table, column)))
      .join(',\n           ')}
  ),
  enrollment_indexes AS (
    SELECT r.name AS rel, ic.relname::text AS name, i.indexrelid, i.indisprimary, i.indisunique,
           i.indnkeyatts, i.indnatts,
           (ic.relam = (SELECT oid FROM pg_catalog.pg_am WHERE amname = 'btree' AND amtype = 'i')
            AND ic.relowner = (SELECT oid FROM actor) AND ic.relkind = 'i'
            AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate AND NOT i.indisexclusion
            AND NOT i.indnullsnotdistinct AND i.indpred IS NULL AND i.indexprs IS NULL) AS plain
      FROM enrollment_relations r JOIN pg_catalog.pg_index i ON i.indrelid = r.oid
      JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
  ),
  enrollment_index_keys AS (
    SELECT i.indexrelid, k.ord, a.attname::text AS col,
           (k.opt = 0 AND k.coll = a.attcollation AND o.opcdefault
            AND o.opcmethod = (SELECT oid FROM pg_catalog.pg_am WHERE amname = 'btree' AND amtype = 'i')) AS ok
      FROM pg_catalog.pg_index i
      JOIN enrollment_indexes mi ON mi.indexrelid = i.indexrelid
      CROSS JOIN LATERAL ROWS FROM (pg_catalog.unnest(i.indkey::int2[]), pg_catalog.unnest(i.indclass::oid[]),
                                    pg_catalog.unnest(i.indcollation::oid[]), pg_catalog.unnest(i.indoption::int2[]))
        WITH ORDINALITY AS k(attnum, opcls, coll, opt, ord)
      JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
      JOIN pg_catalog.pg_opclass o ON o.oid = k.opcls
  ),
  enrollment_expected_indexes(rel, name, primary_key, cols, is_unique) AS (
    VALUES ${INDEXES.map(
      ([table, name, primary, columns, unique]) =>
        `(${lit(table)}, ${lit(name)}, ${String(primary)}, ${arr(columns)}, ${String(unique)})`,
    ).join(',\n           ')}
  ),
  enrollment_constraints AS (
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
      FROM enrollment_relations r JOIN pg_catalog.pg_constraint c ON c.conrelid = r.oid
  ),
  enrollment_expected_constraints(rel, name, kind, cols, expr, ref_rel, ref_cols, index_name) AS (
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
  enrollment_triggers AS (
    SELECT t.tgname FROM enrollment_relations r JOIN pg_catalog.pg_trigger t ON t.tgrelid = r.oid
     WHERE NOT t.tgisinternal
  ),
  enrollment_fk_triggers AS (
    SELECT t.tgenabled
      FROM pg_catalog.pg_trigger t
      JOIN pg_catalog.pg_constraint c ON c.oid = t.tgconstraint
      JOIN enrollment_relations r ON r.oid = c.conrelid
     WHERE t.tgisinternal AND c.contype = 'f'
  )`;

/** True exactly when the three tables are as migrated and nothing else hangs on them. */
export const ENROLLMENT_SHAPE = `((SELECT count(*) FROM enrollment_relations) = ${String(counts.tables)}
      AND NOT EXISTS (SELECT 1 FROM enrollment_relations WHERE NOT valid)
      AND (SELECT count(*) FROM enrollment_columns) = ${String(counts.columns)}
      AND NOT EXISTS (
        SELECT 1 FROM enrollment_expected_columns e
          LEFT JOIN enrollment_columns c ON c.rel = e.rel AND c.name = e.name
         WHERE c.name IS NULL OR c.atttypid IS DISTINCT FROM e.type OR c.atttypmod <> e.modifier
            OR c.attnotnull <> e.required OR c.attidentity <> '' OR c.attgenerated <> ''
            OR c.atthasmissing OR NOT c.default_collation OR c.def IS DISTINCT FROM e.def
      )
      AND (SELECT count(*) FROM enrollment_constraints) = ${String(counts.constraints)}
      AND NOT EXISTS (
        SELECT 1 FROM enrollment_constraints c
          LEFT JOIN enrollment_expected_constraints e ON e.rel = c.rel AND e.name = c.conname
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
      AND (SELECT count(*) FROM enrollment_indexes) = ${String(counts.indexes)}
      AND NOT EXISTS (
        SELECT 1 FROM enrollment_indexes i
          LEFT JOIN enrollment_expected_indexes e ON e.rel = i.rel AND e.name = i.name
         WHERE e.name IS NULL OR NOT i.plain OR i.indisunique IS DISTINCT FROM e.is_unique
            OR i.indisprimary IS DISTINCT FROM e.primary_key
            OR i.indnkeyatts <> cardinality(e.cols) OR i.indnatts <> i.indnkeyatts
            OR ARRAY(SELECT k.col FROM enrollment_index_keys k WHERE k.indexrelid = i.indexrelid ORDER BY k.ord)
               IS DISTINCT FROM e.cols
            OR EXISTS (SELECT 1 FROM enrollment_index_keys k WHERE k.indexrelid = i.indexrelid AND NOT k.ok)
      )
      AND NOT EXISTS (SELECT 1 FROM enrollment_triggers)
      AND (SELECT count(*) FROM enrollment_fk_triggers) = ${String(counts.fkTriggers)}
      AND NOT EXISTS (SELECT 1 FROM enrollment_fk_triggers WHERE tgenabled NOT IN ('O', 'A')))`;

/** The runtime login's own read-only look (`$1` the schema, `$2` the owner's oid). */
export const ENROLLMENT_ATTESTATION = `/* acl: enrollment shape */
  WITH scope AS (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = $1),
  actor AS (SELECT $2::pg_catalog.oid AS oid),
  ${ENROLLMENT_CTES}
  SELECT (SELECT count(*)::int FROM enrollment_relations) AS enrollment_tables, ${ENROLLMENT_SHAPE} AS enrollment_shape`;
