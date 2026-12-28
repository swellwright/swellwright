// The exact catalog of the M4a records (ADR 0057, migrations `20261227000000_m4a_records`,
// `20261228000000_m4a_send_results` and `20261228120000_m4a_read_indexes`, see `M4aCatalogVersion`): every column, every
// CHECK as PostgreSQL 17 deparses it, every primary key, index (unique or, for the reads, not) and foreign key (with its
// referenced columns, actions and
// deferrability), the append-only triggers, the triggers that bind a record to its own audit event, the bodies of their
// two routines, and the internal triggers through which PostgreSQL enforces the foreign keys (all enabled: a key whose
// triggers are disabled checks nothing). The migration coordinator demands it of a schema that holds the tables, and the
// runtime login attests it read-only in its readiness probe, as for the copy-intent records (ADR 0055): history,
// inventory and grants can all look right while a wall of these records has been dropped.
//
// The SQL is generated from the constants below; every value is a constant of this file, quoted as a literal.

export const M4A_TABLES = [
  'm4a_idempotency_keys',
  'm4a_requests',
  'm4a_decisions',
  'm4a_revocations',
  'm4a_revocation_effects',
  'm4a_attempts',
  'm4a_dispatches',
  'm4a_observations',
  'm4a_evidence',
  'm4a_outcomes',
  'm4a_resolutions',
  'm4a_guard_releases',
  'm4a_send_results',
] as const;

/**
 * The versions of the catalog that a database may hold: `records` as `20261227000000_m4a_records` left it (the twelve
 * tables, which the migration coordinator admits as the layout `pre_m4a_send_results`), `send_results` with
 * `20261228000000_m4a_send_results` on top (the layout `pre_m4a_read_indexes`), and `current` with
 * `20261228120000_m4a_read_indexes` on top of that. The runtime attests `current` only.
 */
export type M4aCatalogVersion = 'records' | 'send_results' | 'current';

/**
 * The version an object first appears in, as the expected rows carry it: 1 for `records`, 2 for what the send results
 * added, 3 for the indexes of the reads. A shape of a version compares the rows of that version and before.
 */
const VERSION_NUMBER: Readonly<Record<M4aCatalogVersion, number>> = {
  records: 1,
  send_results: 2,
  current: 3,
};

/** The objects that `20261228000000_m4a_send_results` added (a table, a column as `table.column`, constraints, an index). */
const SEND_RESULT_OBJECTS: ReadonlySet<string> = new Set([
  'm4a_send_results',
  'm4a_dispatches.claim_digest',
  'm4a_dispatches_claim_key',
  'm4a_dispatches_claim_digest_check',
  'm4a_send_results_pkey',
  'm4a_send_results_claim_fkey',
  'm4a_send_results_check',
]);

/**
 * The names of the two indexes that `20261228120000_m4a_read_indexes` adds, and nothing else. While that migration is
 * still ahead, no relation of the schema may have either name: its `CREATE INDEX` would fail inside the deploy.
 */
export const M4A_READ_INDEXES = [
  'm4a_observations_run_event_idx',
  'm4a_requests_rollback_of_run_idx',
] as const;
const READ_INDEX_OBJECTS: ReadonlySet<string> = new Set(M4A_READ_INDEXES);

/** The version number an object (of the table `table`, named as in the sets above) first appears in. */
const sinceOf = (table: string, name: string): number =>
  SEND_RESULT_OBJECTS.has(table) || SEND_RESULT_OBJECTS.has(name)
    ? VERSION_NUMBER.send_results
    : READ_INDEX_OBJECTS.has(name)
      ? VERSION_NUMBER.current
      : VERSION_NUMBER.records;

/** Whether an object (named as in `SEND_RESULT_OBJECTS`, of the table `table`) is in the catalog of `version`. */
const held = (version: M4aCatalogVersion, table: string, name: string): boolean =>
  sinceOf(table, name) <= VERSION_NUMBER[version];

/** The tables of each version. */
export const m4aTablesOf = (version: M4aCatalogVersion): readonly string[] =>
  M4A_TABLES.filter((table) => held(version, table, table));

export const M4A_ROUTINE = 'm4a_records_refuse_change';
/** The body of the routine exactly as the migration writes it (PostgreSQL keeps the text between the dollar quotes). */
export const M4A_ROUTINE_BODY =
  "\nBEGIN\n    RAISE EXCEPTION '% is append-only (% refused)', TG_TABLE_NAME, TG_OP;\nEND;\n";
/** The routine that accepts a record only with its own audit event of the same transaction (a BEFORE INSERT trigger). */
export const M4A_AUDIT_ROUTINE = 'm4a_records_audit_bound';
/** Its body exactly as the migration writes it. */
export const M4A_AUDIT_ROUTINE_BODY =
  "\nDECLARE\n    expected_type text;\n    expected_id text;\n    bound boolean;\nBEGIN\n    CASE TG_TABLE_NAME\n        WHEN 'm4a_requests' THEN expected_type := 'm4a_request'; expected_id := NEW.run_id::text;\n        -- An approval and a rejection are objects of their own type: a decision cannot borrow the audit of the other.\n        WHEN 'm4a_decisions' THEN\n            expected_type := CASE NEW.decision WHEN 'approved' THEN 'm4a_approval' ELSE 'm4a_rejection' END;\n            expected_id := NEW.approval_id::text;\n        WHEN 'm4a_revocations' THEN expected_type := 'm4a_revocation'; expected_id := NEW.approval_id::text;\n        WHEN 'm4a_revocation_effects' THEN expected_type := 'm4a_revocation_effect'; expected_id := NEW.approval_id::text;\n        WHEN 'm4a_attempts' THEN expected_type := 'm4a_attempt'; expected_id := NEW.attempt_id::text;\n        WHEN 'm4a_outcomes' THEN expected_type := 'm4a_outcome'; expected_id := NEW.attempt_id::text;\n        WHEN 'm4a_resolutions' THEN expected_type := 'm4a_resolution'; expected_id := NEW.attempt_id::text;\n    END CASE;\n    EXECUTE pg_catalog.format(\n        'SELECT EXISTS (SELECT 1 FROM %I.audit_events a WHERE a.seq = $1 AND a.object_type = $2 AND a.object_id = $3'\n        ' AND a.outcome = ''success'' AND a.xmin = pg_catalog.pg_current_xact_id()::xid)',\n        TG_TABLE_SCHEMA)\n        INTO bound USING NEW.audit_seq, expected_type, expected_id;\n    IF NOT bound THEN\n        RAISE EXCEPTION '% needs its own audit event (% %) written by the same transaction', TG_TABLE_NAME,\n            expected_type, expected_id USING ERRCODE = 'integrity_constraint_violation';\n    END IF;\n    RETURN NEW;\nEND;\n";
/** The tables whose records ADR 0057 audits: each has a BEFORE INSERT trigger of `M4A_AUDIT_ROUTINE`. */
export const M4A_AUDITED_TABLES: readonly (typeof M4A_TABLES)[number][] = [
  'm4a_requests',
  'm4a_decisions',
  'm4a_revocations',
  'm4a_revocation_effects',
  'm4a_attempts',
  'm4a_outcomes',
  'm4a_resolutions',
];
/**
 * Row trigger BEFORE UPDATE OR DELETE, statement trigger BEFORE TRUNCATE, and row trigger BEFORE INSERT
 * (`pg_trigger.tgtype`).
 */
export const M4A_TRIGGER_TYPES = { append_only: 27, no_truncate: 34, audit_bound: 7 } as const;
export const m4aTriggers = (table: string): readonly string[] => [
  `${table}_append_only`,
  `${table}_no_truncate`,
  ...((M4A_AUDITED_TABLES as readonly string[]).includes(table) ? [`${table}_audit_bound`] : []),
];

type ColumnType = 'uuid' | 'int4' | 'int8' | 'bool' | 'jsonb' | 'ts' | `v${number}`;
type Column = readonly [name: string, type: ColumnType, required: boolean];

const C = (name: string, type: ColumnType, required = true): Column => [name, type, required];

const COLUMNS: Readonly<Record<(typeof M4A_TABLES)[number], readonly Column[]>> = {
  m4a_idempotency_keys: [
    C('idempotency_key', 'uuid'),
    C('kind', 'v10'),
    C('run_id', 'uuid'),
    C('request_digest', 'v67'),
  ],
  m4a_requests: [
    C('run_id', 'uuid'),
    C('idempotency_key', 'uuid'),
    C('key_kind', 'v10'),
    C('request_digest', 'v67'),
    C('direction', 'v8'),
    C('action', 'v32'),
    C('workflow_key', 'v32'),
    C('mode', 'v16'),
    C('plan_hash', 'v64'),
    C('envelope_hash', 'v64'),
    C('approval_id', 'uuid'),
    C('attempt_id', 'uuid'),
    C('rollback_of_run_id', 'uuid', false),
    C('rollback_of_attempt_id', 'uuid', false),
    C('source_outcome', 'v16', false),
    C('target_alias', 'v32'),
    C('target_epoch', 'int4'),
    C('slot', 'v16'),
    C('not_before', 'ts'),
    C('not_after', 'ts'),
    C('evidence_expires_at', 'ts'),
    C('plan', 'jsonb'),
    C('requested_by_id', 'uuid', false),
    C('requested_by_name', 'v100', false),
    C('requested_at', 'ts'),
    C('audit_seq', 'int8'),
  ],
  m4a_decisions: [
    C('approval_id', 'uuid'),
    C('run_id', 'uuid'),
    C('idempotency_key', 'uuid'),
    C('key_kind', 'v10'),
    C('request_digest', 'v67'),
    C('decision', 'v8'),
    C('plan_hash', 'v64'),
    C('envelope_hash', 'v64'),
    C('not_after', 'ts'),
    C('evidence_expires_at', 'ts'),
    C('decided_by_id', 'uuid'),
    C('decided_by_name', 'v100'),
    C('self_approval', 'bool'),
    C('step_up', 'bool'),
    C('decided_at', 'ts'),
    C('valid_until', 'ts', false),
    C('event_seq', 'int4'),
    C('audit_seq', 'int8'),
  ],
  m4a_revocations: [
    C('approval_id', 'uuid'),
    C('run_id', 'uuid'),
    C('decision', 'v8'),
    C('decided_at', 'ts'),
    C('idempotency_key', 'uuid'),
    C('key_kind', 'v10'),
    C('request_digest', 'v67'),
    C('requested_by_id', 'uuid'),
    C('requested_by_name', 'v100'),
    C('requested_at', 'ts'),
    C('event_seq', 'int4'),
    C('audit_seq', 'int8'),
  ],
  m4a_revocation_effects: [
    C('approval_id', 'uuid'),
    C('run_id', 'uuid'),
    C('receiver_seq', 'int4'),
    C('effective_at', 'ts'),
    C('recorded_at', 'ts'),
    C('event_seq', 'int4'),
    C('audit_seq', 'int8'),
  ],
  m4a_attempts: [
    C('attempt_id', 'uuid'),
    C('run_id', 'uuid'),
    C('approval_id', 'uuid'),
    C('direction', 'v8'),
    C('rollback_of_attempt_id', 'uuid', false),
    C('target_epoch', 'int4'),
    C('slot', 'v16'),
    C('decision', 'v8'),
    C('decided_at', 'ts'),
    C('valid_until', 'ts'),
    C('generation', 'int4'),
    C('previous_generation', 'int4', false),
    C('reserved_at', 'ts'),
    C('reserved_by_id', 'uuid', false),
    C('reserved_by_name', 'v100', false),
    C('event_seq', 'int4'),
    C('audit_seq', 'int8'),
  ],
  m4a_dispatches: [
    C('attempt_id', 'uuid'),
    C('run_id', 'uuid'),
    C('reserved_at', 'ts'),
    C('kind', 'v10'),
    C('at', 'ts'),
    C('envelope_hash', 'v64'),
    C('fence', 'int4'),
    C('event_seq', 'int4', false),
    C('claim_digest', 'v67', false),
  ],
  m4a_observations: [
    C('observation_id', 'uuid'),
    C('run_id', 'uuid'),
    C('attempt_id', 'uuid', false),
    C('purpose', 'v16'),
    C('observed_at', 'ts'),
    C('target_alias', 'v32'),
    C('target_epoch', 'int4'),
    C('access_revision', 'int4'),
    C('destination_revision', 'int4'),
    C('slot_finding', 'v16'),
    C('owner_attempt_id', 'uuid', false),
    C('unrelated_entries', 'v16'),
    C('no_late_writer', 'v16'),
    C('ledger', 'v16'),
    C('event_seq', 'int4'),
    C('slot', 'v16'),
    C('slot_seq', 'int4'),
    C('previous_slot_seq', 'int4', false),
  ],
  m4a_evidence: [
    C('evidence_id', 'uuid'),
    C('run_id', 'uuid'),
    C('attempt_id', 'uuid'),
    C('observation_id', 'uuid'),
    C('sender_accounted', 'bool'),
    C('queued_delivery_accounted', 'bool'),
    C('receiver_accounted', 'bool'),
    C('no_effect_proven', 'bool'),
    C('no_remaining_writer_proven', 'bool'),
    C('slot_ownership_confirmed', 'bool'),
    C('slot_revision_confirmed', 'bool'),
    C('recorded_at', 'ts'),
  ],
  m4a_outcomes: [
    C('attempt_id', 'uuid'),
    C('run_id', 'uuid'),
    C('direction', 'v8'),
    C('outcome', 'v16'),
    C('failure', 'v24', false),
    C('uncertainty', 'v24', false),
    C('open_slot_absent', 'bool'),
    C('open_unrelated_entries', 'bool'),
    C('open_guard_retained', 'bool'),
    C('dispatch_kind', 'v10'),
    C('dispatch_at', 'ts'),
    C('admitted_at', 'ts', false),
    C('admission_receiver_seq', 'int4', false),
    C('terminal_envelope_hash', 'v64', false),
    C('terminal_effect', 'v8', false),
    C('terminal_replayed', 'bool', false),
    C('verified_by_observation_id', 'uuid', false),
    C('confirmation_envelope_hash', 'v64', false),
    C('confirmation_receiver_seq', 'int4', false),
    C('confirmation_refusal', 'jsonb', false),
    C('confirmation_replayed', 'bool', false),
    C('removal_of_attempt_id', 'uuid', false),
    C('guard', 'v8'),
    C('release_kind', 'v10', false),
    C('resolved_at', 'ts'),
    C('event_seq', 'int4'),
    C('audit_seq', 'int8'),
  ],
  m4a_resolutions: [
    C('attempt_id', 'uuid'),
    C('resolution_id', 'uuid'),
    C('run_id', 'uuid'),
    C('kind', 'v16'),
    C('outcome', 'v16'),
    C('evidence_id', 'uuid'),
    C('observation_id', 'uuid'),
    C('idempotency_key', 'uuid'),
    C('key_kind', 'v10'),
    C('request_digest', 'v67'),
    C('resolved_by_id', 'uuid'),
    C('resolved_by_name', 'v100'),
    C('step_up', 'bool'),
    C('release_kind', 'v10'),
    C('resolved_at', 'ts'),
    C('event_seq', 'int4'),
    C('audit_seq', 'int8'),
  ],
  m4a_guard_releases: [
    C('attempt_id', 'uuid'),
    C('target_epoch', 'int4'),
    C('slot', 'v16'),
    C('generation', 'int4'),
    C('kind', 'v10'),
    C('outcome_guard', 'v8', false),
    C('resolution_kind', 'v16', false),
    C('released_at', 'ts'),
  ],
  m4a_send_results: [
    C('attempt_id', 'uuid'),
    C('run_id', 'uuid'),
    C('fence', 'int4'),
    C('claim_digest', 'v67'),
    C('dispatched_at', 'ts'),
    C('answer', 'jsonb'),
    C('recorded_at', 'ts'),
  ],
};

/**
 * `[table, index, primary, columns, unique]`: every index of the tables is a plain btree; all are unique but the two
 * indexes of the reads, which only find rows.
 */
type Index = readonly [
  table: string,
  name: string,
  primary: boolean,
  columns: readonly string[],
  unique: boolean,
];
const pk = (table: string, ...columns: string[]): Index => [
  table,
  `${table}_pkey`,
  true,
  columns,
  true,
];
const uq = (table: string, name: string, ...columns: string[]): Index => [
  table,
  name,
  false,
  columns,
  true,
];
const ix = (table: string, name: string, ...columns: string[]): Index => [
  table,
  name,
  false,
  columns,
  false,
];

const INDEXES: readonly Index[] = [
  pk('m4a_idempotency_keys', 'idempotency_key'),
  uq(
    'm4a_idempotency_keys',
    'm4a_idempotency_keys_owner_key',
    'idempotency_key',
    'kind',
    'run_id',
    'request_digest',
  ),
  pk('m4a_requests', 'run_id'),
  uq('m4a_requests', 'm4a_requests_idempotency_key_key', 'idempotency_key'),
  uq('m4a_requests', 'm4a_requests_approval_id_key', 'approval_id'),
  uq('m4a_requests', 'm4a_requests_attempt_id_key', 'attempt_id'),
  uq('m4a_requests', 'm4a_requests_audit_seq_key', 'audit_seq'),
  uq('m4a_requests', 'm4a_requests_source_key', 'run_id', 'attempt_id', 'target_epoch', 'slot'),
  uq(
    'm4a_requests',
    'm4a_requests_attempt_key',
    'attempt_id',
    'run_id',
    'approval_id',
    'direction',
    'target_epoch',
    'slot',
  ),
  uq('m4a_requests', 'm4a_requests_rollback_key', 'attempt_id', 'rollback_of_attempt_id'),
  uq('m4a_requests', 'm4a_requests_envelope_key', 'attempt_id', 'run_id', 'envelope_hash'),
  uq('m4a_requests', 'm4a_requests_slot_key', 'run_id', 'slot'),
  uq(
    'm4a_requests',
    'm4a_requests_decision_key',
    'approval_id',
    'run_id',
    'plan_hash',
    'envelope_hash',
    'not_after',
    'evidence_expires_at',
  ),
  pk('m4a_decisions', 'approval_id'),
  uq('m4a_decisions', 'm4a_decisions_run_id_key', 'run_id'),
  uq('m4a_decisions', 'm4a_decisions_idempotency_key_key', 'idempotency_key'),
  uq('m4a_decisions', 'm4a_decisions_audit_seq_key', 'audit_seq'),
  uq(
    'm4a_decisions',
    'm4a_decisions_revocation_key',
    'approval_id',
    'run_id',
    'decision',
    'decided_at',
  ),
  uq(
    'm4a_decisions',
    'm4a_decisions_reservation_key',
    'approval_id',
    'decision',
    'decided_at',
    'valid_until',
  ),
  pk('m4a_revocations', 'approval_id'),
  uq('m4a_revocations', 'm4a_revocations_idempotency_key_key', 'idempotency_key'),
  uq('m4a_revocations', 'm4a_revocations_audit_seq_key', 'audit_seq'),
  uq('m4a_revocations', 'm4a_revocations_effect_key', 'approval_id', 'run_id'),
  pk('m4a_revocation_effects', 'approval_id'),
  uq('m4a_revocation_effects', 'm4a_revocation_effects_audit_seq_key', 'audit_seq'),
  pk('m4a_attempts', 'attempt_id'),
  uq('m4a_attempts', 'm4a_attempts_run_id_key', 'run_id'),
  uq('m4a_attempts', 'm4a_attempts_approval_id_key', 'approval_id'),
  uq('m4a_attempts', 'm4a_attempts_audit_seq_key', 'audit_seq'),
  uq('m4a_attempts', 'm4a_attempts_slot_generation_key', 'target_epoch', 'slot', 'generation'),
  uq('m4a_attempts', 'm4a_attempts_dispatch_key', 'attempt_id', 'run_id', 'reserved_at'),
  uq('m4a_attempts', 'm4a_attempts_outcome_key', 'attempt_id', 'run_id', 'direction'),
  uq(
    'm4a_attempts',
    'm4a_attempts_release_key',
    'attempt_id',
    'target_epoch',
    'slot',
    'generation',
  ),
  uq('m4a_attempts', 'm4a_attempts_run_key', 'attempt_id', 'run_id'),
  pk('m4a_dispatches', 'attempt_id'),
  uq('m4a_dispatches', 'm4a_dispatches_outcome_key', 'attempt_id', 'kind', 'at'),
  uq(
    'm4a_dispatches',
    'm4a_dispatches_claim_key',
    'attempt_id',
    'run_id',
    'fence',
    'claim_digest',
    'at',
  ),
  pk('m4a_observations', 'observation_id'),
  uq('m4a_observations', 'm4a_observations_attempt_key', 'observation_id', 'attempt_id'),
  uq('m4a_observations', 'm4a_observations_slot_seq_key', 'target_epoch', 'slot', 'slot_seq'),
  pk('m4a_evidence', 'evidence_id'),
  uq('m4a_evidence', 'm4a_evidence_resolution_key', 'evidence_id', 'attempt_id', 'observation_id'),
  pk('m4a_outcomes', 'attempt_id'),
  uq('m4a_outcomes', 'm4a_outcomes_audit_seq_key', 'audit_seq'),
  uq('m4a_outcomes', 'm4a_outcomes_outcome_key', 'attempt_id', 'outcome'),
  uq('m4a_outcomes', 'm4a_outcomes_guard_key', 'attempt_id', 'guard'),
  uq('m4a_outcomes', 'm4a_outcomes_removal_of_attempt_id_key', 'removal_of_attempt_id'),
  pk('m4a_resolutions', 'attempt_id'),
  uq('m4a_resolutions', 'm4a_resolutions_resolution_id_key', 'resolution_id'),
  uq('m4a_resolutions', 'm4a_resolutions_evidence_id_key', 'evidence_id'),
  uq('m4a_resolutions', 'm4a_resolutions_idempotency_key_key', 'idempotency_key'),
  uq('m4a_resolutions', 'm4a_resolutions_audit_seq_key', 'audit_seq'),
  uq('m4a_resolutions', 'm4a_resolutions_release_key', 'attempt_id', 'kind'),
  pk('m4a_guard_releases', 'attempt_id'),
  uq(
    'm4a_guard_releases',
    'm4a_guard_releases_slot_generation_key',
    'target_epoch',
    'slot',
    'generation',
  ),
  uq('m4a_guard_releases', 'm4a_guard_releases_kind_key', 'attempt_id', 'kind'),
  pk('m4a_send_results', 'attempt_id'),
  // `20261228120000_m4a_read_indexes`.
  ix('m4a_observations', 'm4a_observations_run_event_idx', 'run_id', 'event_seq'),
  ix('m4a_requests', 'm4a_requests_rollback_of_run_idx', 'rollback_of_run_id', 'audit_seq'),
];

/** `[table, name, columns, referenced table, referenced columns, referenced index, deferred]`; all RESTRICT, MATCH SIMPLE. */
type ForeignKey = readonly [
  table: string,
  name: string,
  columns: readonly string[],
  refTable: string,
  refColumns: readonly string[],
  refIndex: string,
  deferred: boolean,
];
const fk = (
  table: string,
  name: string,
  columns: readonly string[],
  refTable: string,
  refColumns: readonly string[],
  refIndex: string,
  deferred = false,
): ForeignKey => [table, name, columns, refTable, refColumns, refIndex, deferred];
const event = (table: string): ForeignKey =>
  fk(
    table,
    `${table}_event_fkey`,
    ['run_id', 'event_seq'],
    'run_events',
    ['run_id', 'seq'],
    'run_events_pkey',
  );
const audit = (table: string): ForeignKey =>
  fk(table, `${table}_audit_seq_fkey`, ['audit_seq'], 'audit_events', ['seq'], 'audit_events_pkey');

/** The key of a record to its one owner in the registry of idempotency keys. */
const key = (table: string): ForeignKey =>
  fk(
    table,
    `${table}_key_fkey`,
    ['idempotency_key', 'key_kind', 'run_id', 'request_digest'],
    'm4a_idempotency_keys',
    ['idempotency_key', 'kind', 'run_id', 'request_digest'],
    'm4a_idempotency_keys_owner_key',
  );

const FOREIGN_KEYS: readonly ForeignKey[] = [
  fk(
    'm4a_idempotency_keys',
    'm4a_idempotency_keys_run_id_fkey',
    ['run_id'],
    'runs',
    ['id'],
    'runs_pkey',
  ),
  fk(
    'm4a_requests',
    'm4a_requests_run_fkey',
    ['run_id', 'workflow_key', 'plan_hash'],
    'runs',
    ['id', 'workflow_key', 'plan_hash'],
    'runs_m4a_binding_key',
  ),
  key('m4a_requests'),
  audit('m4a_requests'),
  fk(
    'm4a_requests',
    'm4a_requests_source_fkey',
    ['rollback_of_run_id', 'rollback_of_attempt_id', 'target_epoch', 'slot'],
    'm4a_requests',
    ['run_id', 'attempt_id', 'target_epoch', 'slot'],
    'm4a_requests_source_key',
  ),
  fk(
    'm4a_requests',
    'm4a_requests_source_outcome_fkey',
    ['rollback_of_attempt_id', 'source_outcome'],
    'm4a_outcomes',
    ['attempt_id', 'outcome'],
    'm4a_outcomes_outcome_key',
  ),
  fk(
    'm4a_decisions',
    'm4a_decisions_request_fkey',
    ['approval_id', 'run_id', 'plan_hash', 'envelope_hash', 'not_after', 'evidence_expires_at'],
    'm4a_requests',
    ['approval_id', 'run_id', 'plan_hash', 'envelope_hash', 'not_after', 'evidence_expires_at'],
    'm4a_requests_decision_key',
  ),
  key('m4a_decisions'),
  event('m4a_decisions'),
  audit('m4a_decisions'),
  fk(
    'm4a_revocations',
    'm4a_revocations_decision_fkey',
    ['approval_id', 'run_id', 'decision', 'decided_at'],
    'm4a_decisions',
    ['approval_id', 'run_id', 'decision', 'decided_at'],
    'm4a_decisions_revocation_key',
  ),
  key('m4a_revocations'),
  event('m4a_revocations'),
  audit('m4a_revocations'),
  fk(
    'm4a_revocation_effects',
    'm4a_revocation_effects_revocation_fkey',
    ['approval_id', 'run_id'],
    'm4a_revocations',
    ['approval_id', 'run_id'],
    'm4a_revocations_effect_key',
  ),
  event('m4a_revocation_effects'),
  audit('m4a_revocation_effects'),
  fk(
    'm4a_attempts',
    'm4a_attempts_request_fkey',
    ['attempt_id', 'run_id', 'approval_id', 'direction', 'target_epoch', 'slot'],
    'm4a_requests',
    ['attempt_id', 'run_id', 'approval_id', 'direction', 'target_epoch', 'slot'],
    'm4a_requests_attempt_key',
  ),
  fk(
    'm4a_attempts',
    'm4a_attempts_rollback_fkey',
    ['attempt_id', 'rollback_of_attempt_id'],
    'm4a_requests',
    ['attempt_id', 'rollback_of_attempt_id'],
    'm4a_requests_rollback_key',
  ),
  fk(
    'm4a_attempts',
    'm4a_attempts_decision_fkey',
    ['approval_id', 'decision', 'decided_at', 'valid_until'],
    'm4a_decisions',
    ['approval_id', 'decision', 'decided_at', 'valid_until'],
    'm4a_decisions_reservation_key',
  ),
  fk(
    'm4a_attempts',
    'm4a_attempts_previous_fkey',
    ['target_epoch', 'slot', 'previous_generation'],
    'm4a_guard_releases',
    ['target_epoch', 'slot', 'generation'],
    'm4a_guard_releases_slot_generation_key',
  ),
  event('m4a_attempts'),
  audit('m4a_attempts'),
  fk(
    'm4a_dispatches',
    'm4a_dispatches_attempt_fkey',
    ['attempt_id', 'run_id', 'reserved_at'],
    'm4a_attempts',
    ['attempt_id', 'run_id', 'reserved_at'],
    'm4a_attempts_dispatch_key',
  ),
  fk(
    'm4a_dispatches',
    'm4a_dispatches_request_fkey',
    ['attempt_id', 'run_id', 'envelope_hash'],
    'm4a_requests',
    ['attempt_id', 'run_id', 'envelope_hash'],
    'm4a_requests_envelope_key',
  ),
  event('m4a_dispatches'),
  fk(
    'm4a_observations',
    'm4a_observations_request_fkey',
    ['run_id', 'slot'],
    'm4a_requests',
    ['run_id', 'slot'],
    'm4a_requests_slot_key',
  ),
  fk(
    'm4a_observations',
    'm4a_observations_previous_fkey',
    ['target_epoch', 'slot', 'previous_slot_seq'],
    'm4a_observations',
    ['target_epoch', 'slot', 'slot_seq'],
    'm4a_observations_slot_seq_key',
  ),
  fk(
    'm4a_observations',
    'm4a_observations_attempt_fkey',
    ['attempt_id', 'run_id'],
    'm4a_attempts',
    ['attempt_id', 'run_id'],
    'm4a_attempts_run_key',
  ),
  event('m4a_observations'),
  fk(
    'm4a_evidence',
    'm4a_evidence_attempt_fkey',
    ['attempt_id', 'run_id'],
    'm4a_attempts',
    ['attempt_id', 'run_id'],
    'm4a_attempts_run_key',
  ),
  fk(
    'm4a_evidence',
    'm4a_evidence_observation_fkey',
    ['observation_id', 'attempt_id'],
    'm4a_observations',
    ['observation_id', 'attempt_id'],
    'm4a_observations_attempt_key',
  ),
  fk(
    'm4a_outcomes',
    'm4a_outcomes_attempt_fkey',
    ['attempt_id', 'run_id', 'direction'],
    'm4a_attempts',
    ['attempt_id', 'run_id', 'direction'],
    'm4a_attempts_outcome_key',
  ),
  fk(
    'm4a_outcomes',
    'm4a_outcomes_dispatch_fkey',
    ['attempt_id', 'dispatch_kind', 'dispatch_at'],
    'm4a_dispatches',
    ['attempt_id', 'kind', 'at'],
    'm4a_dispatches_outcome_key',
  ),
  fk(
    'm4a_outcomes',
    'm4a_outcomes_observation_fkey',
    ['verified_by_observation_id', 'attempt_id'],
    'm4a_observations',
    ['observation_id', 'attempt_id'],
    'm4a_observations_attempt_key',
  ),
  fk(
    'm4a_outcomes',
    'm4a_outcomes_confirmation_fkey',
    ['attempt_id', 'run_id', 'confirmation_envelope_hash'],
    'm4a_requests',
    ['attempt_id', 'run_id', 'envelope_hash'],
    'm4a_requests_envelope_key',
  ),
  fk(
    'm4a_outcomes',
    'm4a_outcomes_terminal_fkey',
    ['attempt_id', 'run_id', 'terminal_envelope_hash'],
    'm4a_requests',
    ['attempt_id', 'run_id', 'envelope_hash'],
    'm4a_requests_envelope_key',
  ),
  fk(
    'm4a_outcomes',
    'm4a_outcomes_removal_fkey',
    ['attempt_id', 'removal_of_attempt_id'],
    'm4a_requests',
    ['attempt_id', 'rollback_of_attempt_id'],
    'm4a_requests_rollback_key',
  ),
  event('m4a_outcomes'),
  audit('m4a_outcomes'),
  fk(
    'm4a_outcomes',
    'm4a_outcomes_release_fkey',
    ['attempt_id', 'release_kind'],
    'm4a_guard_releases',
    ['attempt_id', 'kind'],
    'm4a_guard_releases_kind_key',
    true,
  ),
  fk(
    'm4a_resolutions',
    'm4a_resolutions_attempt_fkey',
    ['attempt_id', 'run_id'],
    'm4a_attempts',
    ['attempt_id', 'run_id'],
    'm4a_attempts_run_key',
  ),
  fk(
    'm4a_resolutions',
    'm4a_resolutions_outcome_fkey',
    ['attempt_id', 'outcome'],
    'm4a_outcomes',
    ['attempt_id', 'outcome'],
    'm4a_outcomes_outcome_key',
  ),
  fk(
    'm4a_resolutions',
    'm4a_resolutions_evidence_fkey',
    ['evidence_id', 'attempt_id', 'observation_id'],
    'm4a_evidence',
    ['evidence_id', 'attempt_id', 'observation_id'],
    'm4a_evidence_resolution_key',
  ),
  key('m4a_resolutions'),
  event('m4a_resolutions'),
  audit('m4a_resolutions'),
  fk(
    'm4a_resolutions',
    'm4a_resolutions_release_fkey',
    ['attempt_id', 'release_kind'],
    'm4a_guard_releases',
    ['attempt_id', 'kind'],
    'm4a_guard_releases_kind_key',
    true,
  ),
  fk(
    'm4a_guard_releases',
    'm4a_guard_releases_attempt_fkey',
    ['attempt_id', 'target_epoch', 'slot', 'generation'],
    'm4a_attempts',
    ['attempt_id', 'target_epoch', 'slot', 'generation'],
    'm4a_attempts_release_key',
  ),
  fk(
    'm4a_guard_releases',
    'm4a_guard_releases_outcome_fkey',
    ['attempt_id', 'outcome_guard'],
    'm4a_outcomes',
    ['attempt_id', 'guard'],
    'm4a_outcomes_guard_key',
  ),
  fk(
    'm4a_guard_releases',
    'm4a_guard_releases_resolution_fkey',
    ['attempt_id', 'resolution_kind'],
    'm4a_resolutions',
    ['attempt_id', 'kind'],
    'm4a_resolutions_release_key',
  ),
  fk(
    'm4a_send_results',
    'm4a_send_results_claim_fkey',
    ['attempt_id', 'run_id', 'fence', 'claim_digest', 'dispatched_at'],
    'm4a_dispatches',
    ['attempt_id', 'run_id', 'fence', 'claim_digest', 'at'],
    'm4a_dispatches_claim_key',
  ),
];

/** `[table, name, columns (sorted), expression as PostgreSQL 17 deparses it]`. */
type Check = readonly [table: string, name: string, columns: readonly string[], expression: string];

const DIGEST = "((request_digest)::text ~ '^v1:[0-9a-f]{64}$'::text)";
const ALIAS = "((target_alias)::text ~ '^[a-z][a-z0-9-]{0,31}$'::text)";
const list = (column: string, values: readonly string[]): string =>
  `((${column})::text = ANY ((ARRAY[${values.map((value) => `'${value}'::character varying`).join(', ')}])::text[]))`;
const notIn = (column: string, values: readonly string[]): string =>
  `((${column})::text <> ALL ((ARRAY[${values.map((value) => `'${value}'::character varying`).join(', ')}])::text[]))`;
/**
 * The closed lists a kept refusal is checked against (the confirmation of no effect of a failed outcome). They are the
 * contract's `M4A_RECEIVER_REFUSAL_CAUSES`, `M4A_STALE_REASONS`, `M4A_POLICY_CHECKS`, `M4A_KEPT_ERROR_CODES` and
 * `M4A_ERROR_REASON_LIST`, copied because this package depends on no other; a test of the API keeps them equal.
 */
export const M4A_CONFIRMATION_CAUSES = [
  'disabled',
  'request_invalid',
  'other_installation',
  'ledger_unusable',
  'disarmed',
  'helper_unverified',
  'authority_unavailable',
  'approval_consumed',
  'slot_quarantined',
  'source_unknown',
  'source_unresolved',
  'source_removed',
  'access_not_current',
  'policy',
] as const;
export const M4A_CONFIRMATION_STALE_REASONS = [
  'plan_changed',
  'envelope_changed',
  'target_epoch_changed',
  'admission_generation_changed',
  'lab_set_changed',
  'host_pin_changed',
  'access_revision_changed',
  'destination_revision_changed',
  'helper_digest_changed',
  'policy_version_changed',
  'approval_age_exceeded',
  'window_closed',
  'evidence_expired',
] as const;
export const M4A_CONFIRMATION_CHECKS = [
  'build_disabled',
  'mode_mismatch',
  'plan_invalid',
  'binding_invalid',
  'action_not_in_catalogue',
  'risk_not_high',
  'inverse_missing',
  'post_check_missing',
  'exclusions_missing',
  'lab_set_changed',
  'lab_member_missing',
  'lab_member_mismatch',
  'lab_identity_unverified',
  'lab_tag_missing',
  'lab_scope_incomplete',
  'approval_required',
  'approval_missing',
  'approval_rejected',
  'approval_for_other_plan',
  'approval_for_other_envelope',
  'approver_not_interactive_owner',
  'step_up_missing',
  'self_approval_unconfirmed',
  'approval_revoked',
  'approval_not_yet_decided',
  'revision_changed',
  'generation_stale',
  'clock_unbounded',
  'window_not_open',
  'window_closed',
  'approval_too_old',
  'evidence_expired',
  'preimage_missing',
  'preimage_unknown',
  'entry_present',
  'expected_entry_missing',
  'entry_not_owned',
  'guard_held',
  'guard_not_reserved',
  'guard_unknown',
] as const;
export const M4A_CONFIRMATION_CODES = [
  'm4a_disabled',
  'm4a_disarmed',
  'm4a_unsupported_action',
  'm4a_approval_stale',
  'm4a_decision_conflict',
  'm4a_idempotency_mismatch',
  'm4a_slot_blocked',
  'm4a_guard_held',
  'm4a_commit_unknown',
  'm4a_admission_refused',
  'm4a_rollback_unavailable',
  'm4a_resolution_refused',
] as const;
export const M4A_CONFIRMATION_REASONS = [
  'build_disabled',
  'disarm_confirmed',
  'disarm_unconfirmed',
  'entry_present',
  'entry_unexpected',
  'window_closed',
  'approval_too_old',
  'evidence_expired',
  'authority_unavailable',
  'ledger_unavailable',
  'epoch_unknown',
  'generation_stale',
  'source_not_succeeded',
  'already_rolled_back',
  'source_unresolved',
  'attempt_not_lost',
  'already_resolved',
  'evidence_insufficient',
  'evidence_stale',
] as const;
const REFUSAL_KEYS = ['cause', 'code', 'reason', 'staleReasons', 'checks', 'attemptId'];
const CANONICAL_UUID = "'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text";
/** A quoted name of the array that comes back later in it: a name listed twice. */
const REPEATED = `'("[a-z_]+"), (.*, )?\\1[],]'::text`;
const textArray = (values: readonly string[]): string =>
  `ARRAY[${values.map((value) => `'${value}'::text`).join(', ')}]`;
const jsonArray = (values: readonly string[]): string =>
  `'[${values.map((value) => `"${value}"`).join(', ')}]'::jsonb`;
const field = (name: string): string => `(confirmation_refusal -> '${name}'::text)`;
const CONFIRMATION = `(((((outcome)::text = 'failed'::text) AND ((dispatch_kind)::text = 'claimed'::text)) = (confirmation_receiver_seq IS NOT NULL)) AND ((confirmation_receiver_seq IS NULL) OR (((failure)::text = 'definite_rejection'::text) AND (admitted_at IS NULL) AND (admission_receiver_seq IS NULL))) AND ((confirmation_receiver_seq IS NULL) = (confirmation_envelope_hash IS NULL)) AND ((confirmation_receiver_seq IS NULL) = (confirmation_refusal IS NULL)) AND ((confirmation_receiver_seq IS NULL) = (confirmation_replayed IS NULL)) AND ((confirmation_refusal IS NULL) OR ((jsonb_typeof(confirmation_refusal) = 'object'::text) AND (confirmation_refusal ?& ${textArray(REFUSAL_KEYS)}) AND ((confirmation_refusal - ${textArray(REFUSAL_KEYS)}) = '{}'::jsonb) AND (jsonb_typeof(${field('cause')}) = 'string'::text) AND ((confirmation_refusal ->> 'cause'::text) = ANY (${textArray(M4A_CONFIRMATION_CAUSES)})) AND (jsonb_typeof(${field('code')}) = 'string'::text) AND ((confirmation_refusal ->> 'code'::text) = ANY (${textArray(M4A_CONFIRMATION_CODES)})) AND ((jsonb_typeof(${field('reason')}) = 'null'::text) OR ((jsonb_typeof(${field('reason')}) = 'string'::text) AND ((confirmation_refusal ->> 'reason'::text) = ANY (${textArray(M4A_CONFIRMATION_REASONS)})))) AND ((jsonb_typeof(${field('attemptId')}) = 'null'::text) OR ((jsonb_typeof(${field('attemptId')}) = 'string'::text) AND ((confirmation_refusal ->> 'attemptId'::text) ~ ${CANONICAL_UUID}))) AND ((${field('staleReasons')})::text !~ ${REPEATED}) AND ((${field('checks')})::text !~ ${REPEATED}) AND (jsonb_typeof(${field('staleReasons')}) = 'array'::text) AND (${field('staleReasons')} <@ ${jsonArray(M4A_CONFIRMATION_STALE_REASONS)}) AND (jsonb_typeof(${field('checks')}) = 'array'::text) AND (${field('checks')} <@ ${jsonArray(M4A_CONFIRMATION_CHECKS)}))) AND ((confirmation_receiver_seq IS NULL) OR (confirmation_receiver_seq > 0)))`;

const same = (json: string, column: string): string =>
  `(NOT (${json} IS DISTINCT FROM (${column})::text))`;

const keyKind = (table: string, kind: string): Check => [
  table,
  `${table}_key_kind_check`,
  ['key_kind'],
  `((key_kind)::text = '${kind}'::text)`,
];

const CHECKS: readonly Check[] = [
  [
    'm4a_idempotency_keys',
    'm4a_idempotency_keys_check',
    ['kind', 'request_digest'],
    `(${list('kind', ['request', 'decision', 'revocation', 'resolution'])} AND ${DIGEST})`,
  ],
  keyKind('m4a_requests', 'request'),
  keyKind('m4a_decisions', 'decision'),
  keyKind('m4a_revocations', 'revocation'),
  keyKind('m4a_resolutions', 'resolution'),
  [
    'm4a_requests',
    'm4a_requests_direction_check',
    [
      'action',
      'attempt_id',
      'direction',
      'rollback_of_attempt_id',
      'rollback_of_run_id',
      'run_id',
      'source_outcome',
      'workflow_key',
    ],
    "((((direction)::text = 'apply'::text) AND ((action)::text = 'lab.marker.create.v1'::text) AND ((workflow_key)::text = 'lab.marker.apply.v1'::text) AND (rollback_of_run_id IS NULL) AND (rollback_of_attempt_id IS NULL) AND (source_outcome IS NULL)) OR (((direction)::text = 'rollback'::text) AND ((action)::text = 'lab.marker.remove.v1'::text) AND ((workflow_key)::text = 'lab.marker.rollback.v1'::text) AND (rollback_of_run_id IS NOT NULL) AND (rollback_of_attempt_id IS NOT NULL) AND (NOT ((source_outcome)::text IS DISTINCT FROM 'succeeded'::text)) AND (rollback_of_run_id <> run_id) AND (rollback_of_attempt_id <> attempt_id)))",
  ],
  [
    'm4a_requests',
    'm4a_requests_binding_check',
    [
      'approval_id',
      'attempt_id',
      'envelope_hash',
      'evidence_expires_at',
      'mode',
      'not_after',
      'not_before',
      'plan_hash',
      'request_digest',
      'requested_by_id',
      'requested_by_name',
      'slot',
      'target_alias',
      'target_epoch',
    ],
    `(${list('mode', ['disabled', 'emulator'])} AND ((slot)::text = 'lab-marker'::text) AND ${ALIAS} AND (target_epoch > 0) AND ((plan_hash)::text ~ '^[0-9a-f]{64}$'::text) AND ((envelope_hash)::text ~ '^[0-9a-f]{64}$'::text) AND ${DIGEST} AND (not_after > not_before) AND (evidence_expires_at > not_before) AND (approval_id <> attempt_id) AND ((requested_by_id IS NULL) = (requested_by_name IS NULL)))`,
  ],
  [
    'm4a_requests',
    'm4a_requests_plan_check',
    [
      'action',
      'attempt_id',
      'direction',
      'envelope_hash',
      'mode',
      'plan',
      'plan_hash',
      'rollback_of_attempt_id',
      'run_id',
      'slot',
      'target_alias',
      'target_epoch',
      'workflow_key',
    ],
    `((jsonb_typeof(plan) = 'object'::text) AND ${[
      same("(plan ->> 'planHash'::text)", 'plan_hash'),
      same("(plan ->> 'direction'::text)", 'direction'),
      same("(plan ->> 'action'::text)", 'action'),
      same("(plan ->> 'workflowKey'::text)", 'workflow_key'),
      same("(plan ->> 'mode'::text)", 'mode'),
      same("(plan ->> 'targetAlias'::text)", 'target_alias'),
      same("((plan -> 'binding'::text) ->> 'envelopeHash'::text)", 'envelope_hash'),
      same("((plan -> 'binding'::text) ->> 'runId'::text)", 'run_id'),
      same("((plan -> 'binding'::text) ->> 'attemptId'::text)", 'attempt_id'),
      same("((plan -> 'binding'::text) ->> 'rollbackOfAttemptId'::text)", 'rollback_of_attempt_id'),
      same("((plan -> 'binding'::text) ->> 'targetEpoch'::text)", 'target_epoch'),
      same("((plan -> 'binding'::text) ->> 'slot'::text)", 'slot'),
    ].join(' AND ')})`,
  ],
  [
    'm4a_decisions',
    'm4a_decisions_decision_check',
    [
      'decided_at',
      'decision',
      'evidence_expires_at',
      'not_after',
      'request_digest',
      'step_up',
      'valid_until',
    ],
    `(${DIGEST} AND ((((decision)::text = 'approved'::text) AND step_up AND (valid_until IS NOT NULL) AND (valid_until > decided_at) AND (valid_until <= (decided_at + '00:15:00'::interval)) AND (valid_until <= not_after) AND (valid_until <= evidence_expires_at)) OR (((decision)::text = 'rejected'::text) AND (valid_until IS NULL))))`,
  ],
  [
    'm4a_revocations',
    'm4a_revocations_check',
    ['decided_at', 'decision', 'request_digest', 'requested_at'],
    `(((decision)::text = 'approved'::text) AND (requested_at >= decided_at) AND ${DIGEST})`,
  ],
  [
    'm4a_revocation_effects',
    'm4a_revocation_effects_check',
    ['receiver_seq'],
    '(receiver_seq > 0)',
  ],
  [
    'm4a_attempts',
    'm4a_attempts_reservation_check',
    [
      'decided_at',
      'decision',
      'direction',
      'reserved_at',
      'reserved_by_id',
      'reserved_by_name',
      'rollback_of_attempt_id',
      'valid_until',
    ],
    "(((decision)::text = 'approved'::text) AND (reserved_at >= decided_at) AND (reserved_at < valid_until) AND (((direction)::text = 'apply'::text) = (rollback_of_attempt_id IS NULL)) AND ((reserved_by_id IS NULL) = (reserved_by_name IS NULL)))",
  ],
  [
    'm4a_attempts',
    'm4a_attempts_generation_check',
    ['generation', 'previous_generation'],
    '(((generation = 1) AND (previous_generation IS NULL)) OR ((generation > 1) AND (previous_generation IS NOT NULL) AND (previous_generation = (generation - 1))))',
  ],
  [
    'm4a_dispatches',
    'm4a_dispatches_check',
    ['at', 'envelope_hash', 'event_seq', 'fence', 'kind', 'reserved_at'],
    `(${list('kind', ['claimed', 'abandoned'])} AND (at >= reserved_at) AND (fence >= 0) AND ((envelope_hash)::text ~ '^[0-9a-f]{64}$'::text) AND (((kind)::text = 'claimed'::text) = (event_seq IS NOT NULL)))`,
  ],
  [
    'm4a_dispatches',
    'm4a_dispatches_claim_digest_check',
    ['claim_digest', 'kind'],
    "((claim_digest IS NULL) OR (((kind)::text = 'claimed'::text) AND ((claim_digest)::text ~ '^v1:[0-9a-f]{64}$'::text)))",
  ],
  [
    'm4a_observations',
    'm4a_observations_check',
    [
      'access_revision',
      'destination_revision',
      'ledger',
      'no_late_writer',
      'owner_attempt_id',
      'purpose',
      'slot_finding',
      'target_alias',
      'target_epoch',
      'unrelated_entries',
    ],
    `(${list('purpose', ['verify_apply', 'verify_rollback', 'reconcile', 'inspect'])} AND ${list('slot_finding', ['absent', 'present_owned', 'present_foreign', 'unknown'])} AND ${list('unrelated_entries', ['unchanged', 'changed', 'unknown'])} AND ${list('no_late_writer', ['proven', 'not_proven'])} AND ${list('ledger', ['consistent', 'missing', 'restored', 'inconsistent', 'unreadable'])} AND (((slot_finding)::text = 'present_owned'::text) = (owner_attempt_id IS NOT NULL)) AND (((ledger)::text = 'consistent'::text) OR (((slot_finding)::text = 'unknown'::text) AND ((no_late_writer)::text = 'not_proven'::text))) AND ${ALIAS} AND (target_epoch > 0) AND (access_revision > 0) AND (destination_revision > 0))`,
  ],
  [
    'm4a_observations',
    'm4a_observations_slot_seq_check',
    ['previous_slot_seq', 'slot_seq'],
    '(((slot_seq = 1) AND (previous_slot_seq IS NULL)) OR ((slot_seq > 1) AND (previous_slot_seq IS NOT NULL) AND (previous_slot_seq = (slot_seq - 1))))',
  ],
  [
    'm4a_evidence',
    'm4a_evidence_check',
    [
      'no_effect_proven',
      'no_remaining_writer_proven',
      'queued_delivery_accounted',
      'receiver_accounted',
      'sender_accounted',
      'slot_ownership_confirmed',
      'slot_revision_confirmed',
    ],
    '(sender_accounted AND queued_delivery_accounted AND receiver_accounted AND no_effect_proven AND no_remaining_writer_proven AND slot_ownership_confirmed AND slot_revision_confirmed)',
  ],
  [
    'm4a_outcomes',
    'm4a_outcomes_outcome_check',
    [
      'direction',
      'failure',
      'open_guard_retained',
      'open_slot_absent',
      'open_unrelated_entries',
      'outcome',
      'removal_of_attempt_id',
      'uncertainty',
      'verified_by_observation_id',
    ],
    `(((((direction)::text = 'apply'::text) AND ${list('outcome', ['succeeded', 'failed', 'lost'])}) OR (((direction)::text = 'rollback'::text) AND ${list('outcome', ['rolled_back', 'rollback_partial', 'failed', 'lost'])})) AND (((outcome)::text = 'failed'::text) = (failure IS NOT NULL)) AND ((failure IS NULL) OR ${list('failure', ['definite_rejection', 'terminal_accounted', 'cancelled_before_send'])}) AND (((outcome)::text = 'lost'::text) = (uncertainty IS NOT NULL)) AND ((uncertainty IS NULL) OR ${list('uncertainty', ['send', 'admission', 'effect', 'writer_termination'])}) AND (((outcome)::text = 'rollback_partial'::text) = (open_slot_absent OR open_unrelated_entries OR open_guard_retained)) AND ((failure)::text IS DISTINCT FROM 'terminal_accounted'::text) AND (${list('outcome', ['succeeded', 'rolled_back'])} = (verified_by_observation_id IS NOT NULL)) AND (${list('outcome', ['rolled_back', 'rollback_partial'])} = (removal_of_attempt_id IS NOT NULL)))`,
  ],
  [
    'm4a_outcomes',
    'm4a_outcomes_confirmation_check',
    [
      'admission_receiver_seq',
      'admitted_at',
      'confirmation_envelope_hash',
      'confirmation_receiver_seq',
      'confirmation_refusal',
      'confirmation_replayed',
      'dispatch_kind',
      'failure',
      'outcome',
    ],
    CONFIRMATION,
  ],
  [
    'm4a_outcomes',
    'm4a_outcomes_send_check',
    [
      'admission_receiver_seq',
      'admitted_at',
      'dispatch_at',
      'dispatch_kind',
      'failure',
      'outcome',
      'resolved_at',
    ],
    `(${list('dispatch_kind', ['claimed', 'abandoned'])} AND (${notIn('outcome', ['succeeded', 'rolled_back', 'rollback_partial', 'lost'])} OR ((dispatch_kind)::text = 'claimed'::text)) AND (((failure)::text IS DISTINCT FROM 'cancelled_before_send'::text) OR ((dispatch_kind)::text = 'abandoned'::text)) AND (((dispatch_kind)::text <> 'abandoned'::text) OR ((failure IS NOT NULL) AND ${list('failure', ['cancelled_before_send', 'definite_rejection'])})) AND (resolved_at >= dispatch_at) AND ((admitted_at IS NULL) = (admission_receiver_seq IS NULL)) AND ((admission_receiver_seq IS NULL) OR (admission_receiver_seq > 0)) AND (${list('outcome', ['succeeded', 'rolled_back', 'rollback_partial'])} = (admitted_at IS NOT NULL)))`,
  ],
  [
    'm4a_outcomes',
    'm4a_outcomes_terminal_check',
    ['admitted_at', 'direction', 'terminal_effect', 'terminal_envelope_hash', 'terminal_replayed'],
    "(((admitted_at IS NULL) = (terminal_envelope_hash IS NULL)) AND ((admitted_at IS NULL) = (terminal_effect IS NULL)) AND ((admitted_at IS NULL) = (terminal_replayed IS NULL)) AND ((terminal_effect IS NULL) OR (((direction)::text = 'apply'::text) AND ((terminal_effect)::text = 'created'::text)) OR (((direction)::text = 'rollback'::text) AND ((terminal_effect)::text = 'removed'::text))))",
  ],
  [
    'm4a_outcomes',
    'm4a_outcomes_guard_check',
    ['guard', 'open_guard_retained', 'outcome', 'release_kind'],
    `(${list('guard', ['released', 'retained'])} AND (((guard)::text = 'retained'::text) = (((outcome)::text = 'lost'::text) OR (((outcome)::text = 'rollback_partial'::text) AND open_guard_retained))) AND ((release_kind IS NOT NULL) = ((guard)::text = 'released'::text)) AND ((release_kind IS NULL) OR ((release_kind)::text = 'outcome'::text)))`,
  ],
  [
    'm4a_resolutions',
    'm4a_resolutions_check',
    ['kind', 'outcome', 'release_kind', 'request_digest', 'step_up'],
    `(((kind)::text = 'proven_no_effect'::text) AND ((outcome)::text = 'lost'::text) AND step_up AND ((release_kind)::text = 'resolution'::text) AND ${DIGEST})`,
  ],
  [
    'm4a_guard_releases',
    'm4a_guard_releases_check',
    ['kind', 'outcome_guard', 'resolution_kind'],
    `(${list('kind', ['outcome', 'resolution'])} AND (((kind)::text = 'outcome'::text) = (outcome_guard IS NOT NULL)) AND ((outcome_guard IS NULL) OR ((outcome_guard)::text = 'released'::text)) AND (((kind)::text = 'resolution'::text) = (resolution_kind IS NOT NULL)) AND ((resolution_kind IS NULL) OR ((resolution_kind)::text = 'proven_no_effect'::text)))`,
  ],
  [
    'm4a_send_results',
    'm4a_send_results_check',
    ['claim_digest', 'dispatched_at', 'fence', 'recorded_at'],
    "((recorded_at >= dispatched_at) AND (fence >= 0) AND ((claim_digest)::text ~ '^v1:[0-9a-f]{64}$'::text))",
  ],
];

// ---------------------------------------------------------------------------------------------------------------
// The SQL.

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

const since = (table: string, name: string): string => String(sinceOf(table, name));

function columnRow(table: string, [name, type, required]: Column): string {
  const varchar = type.startsWith('v');
  const sqlType = TYPE_SQL[varchar ? 'varchar' : type] ?? 'NULL::oid';
  const modifier = varchar ? Number(type.slice(1)) + 4 : type === 'ts' ? 3 : -1;
  return `(${lit(table)}, ${lit(name)}, ${sqlType}, ${String(modifier)}, ${String(required)}, ${since(table, `${table}.${name}`)})`;
}

/** The counts of the objects of a version of the catalog. */
export function m4aCountsOf(version: M4aCatalogVersion): {
  readonly tables: number;
  readonly columns: number;
  readonly indexes: number;
  readonly constraints: number;
  readonly triggers: number;
  readonly fkTriggers: number;
} {
  const tables = m4aTablesOf(version);
  const columns = Object.entries(COLUMNS)
    .filter(([table]) => tables.includes(table))
    .reduce(
      (sum, [table, list]) =>
        sum + list.filter(([name]) => held(version, table, `${table}.${name}`)).length,
      0,
    );
  const indexes = INDEXES.filter(([table, name]) => held(version, table, name)).length;
  const foreignKeys = FOREIGN_KEYS.filter(([table, name]) => held(version, table, name)).length;
  const checks = CHECKS.filter(([table, name]) => held(version, table, name)).length;
  return {
    tables: tables.length,
    columns,
    indexes,
    // Primary keys, foreign keys and CHECKs: the indexes that are not keys (unique or not) have no constraint row.
    constraints: tables.length + foreignKeys + checks,
    triggers:
      tables.length * 2 + M4A_AUDITED_TABLES.filter((table) => tables.includes(table)).length,
    // PostgreSQL enforces each foreign key through four internal triggers: two on the table, two on the referenced one.
    fkTriggers: foreignKeys * 4,
  };
}

const CURRENT_COUNTS = m4aCountsOf('current');
export const M4A_COLUMN_COUNT = CURRENT_COUNTS.columns;
export const M4A_INDEX_COUNT = CURRENT_COUNTS.indexes;
export const M4A_CONSTRAINT_COUNT = CURRENT_COUNTS.constraints;
export const M4A_TRIGGER_COUNT = CURRENT_COUNTS.triggers;
export const M4A_FK_TRIGGER_COUNT = CURRENT_COUNTS.fkTriggers;

const relations = M4A_TABLES.map(lit).join(', ');

/**
 * The CTEs of the attestation. They need `scope` (the schema), `actor` (the owner) and `types` around them. A foreign key
 * may reference a table outside the set (`runs`, `run_events`, `audit_events`): its table and index are named by
 * `pg_class` in the schema.
 */
export const M4A_CTES = `
  m4a_relations AS (
    SELECT c.oid, c.relname::text AS name,
           (c.relkind = 'r' AND c.relpersistence = 'p' AND c.relowner = (SELECT oid FROM actor)
            AND NOT c.relispartition
            AND c.relam = (SELECT oid FROM pg_catalog.pg_am WHERE amname = 'heap' AND amtype = 't')
            AND NOT c.relrowsecurity AND NOT c.relforcerowsecurity
            AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i
                             WHERE i.inhrelid = c.oid OR i.inhparent = c.oid)) AS valid
      FROM pg_catalog.pg_class c JOIN scope s ON s.oid = c.relnamespace
     WHERE c.relname IN (${relations})
  ),
  m4a_columns AS (
    SELECT r.name AS rel, a.attname::text AS name, a.atttypid, a.atttypmod, a.attnotnull,
           a.attidentity, a.attgenerated, a.atthasmissing,
           a.attcollation = t.typcollation AS default_collation,
           pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS def
      FROM m4a_relations r JOIN pg_catalog.pg_attribute a ON a.attrelid = r.oid
      JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
      LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attnum > 0 AND NOT a.attisdropped
  ),
  m4a_expected_columns(rel, name, type, modifier, required, since) AS (
    VALUES ${Object.entries(COLUMNS)
      .flatMap(([table, columns]) => columns.map((column) => columnRow(table, column)))
      .join(',\n           ')}
  ),
  m4a_indexes AS (
    SELECT r.name AS rel, ic.relname::text AS name, i.indexrelid, i.indisprimary, i.indisunique,
           i.indnkeyatts, i.indnatts,
           (ic.relam = (SELECT oid FROM pg_catalog.pg_am WHERE amname = 'btree' AND amtype = 'i')
            AND ic.relowner = (SELECT oid FROM actor) AND ic.relkind = 'i'
            AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate AND NOT i.indisexclusion
            AND NOT i.indnullsnotdistinct AND i.indpred IS NULL AND i.indexprs IS NULL) AS plain
      FROM m4a_relations r JOIN pg_catalog.pg_index i ON i.indrelid = r.oid
      JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
  ),
  m4a_index_keys AS (
    SELECT i.indexrelid, k.ord, a.attname::text AS col,
           (k.opt = 0 AND k.coll = a.attcollation AND o.opcdefault
            AND o.opcmethod = (SELECT oid FROM pg_catalog.pg_am WHERE amname = 'btree' AND amtype = 'i')) AS ok
      FROM pg_catalog.pg_index i
      JOIN m4a_indexes mi ON mi.indexrelid = i.indexrelid
      CROSS JOIN LATERAL ROWS FROM (pg_catalog.unnest(i.indkey::int2[]), pg_catalog.unnest(i.indclass::oid[]),
                                    pg_catalog.unnest(i.indcollation::oid[]), pg_catalog.unnest(i.indoption::int2[]))
        WITH ORDINALITY AS k(attnum, opcls, coll, opt, ord)
      JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
      JOIN pg_catalog.pg_opclass o ON o.oid = k.opcls
  ),
  m4a_expected_indexes(rel, name, primary_key, cols, is_unique, since) AS (
    VALUES ${INDEXES.map(
      ([table, name, primary, columns, unique]) =>
        `(${lit(table)}, ${lit(name)}, ${String(primary)}, ${arr(columns)}, ${String(unique)}, ${since(table, name)})`,
    ).join(',\n           ')}
  ),
  m4a_constraints AS (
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
      FROM m4a_relations r JOIN pg_catalog.pg_constraint c ON c.conrelid = r.oid
  ),
  m4a_expected_constraints(rel, name, kind, cols, expr, ref_rel, ref_cols, index_name, is_deferrable, is_deferred, since) AS (
    VALUES ${[
      ...M4A_TABLES.map((table) => {
        const key = INDEXES.find(([t, , primary]) => t === table && primary);
        return `(${lit(table)}, ${lit(`${table}_pkey`)}, 'p', ${arr(key?.[3] ?? [])}, NULL::text, NULL::text, NULL::text[], ${lit(`${table}_pkey`)}, false, false, ${since(table, `${table}_pkey`)})`;
      }),
      ...FOREIGN_KEYS.map(
        ([table, name, columns, refTable, refColumns, refIndex, deferred]) =>
          `(${lit(table)}, ${lit(name)}, 'f', ${arr(columns)}, NULL, ${lit(refTable)}, ${arr(refColumns)}, ${lit(refIndex)}, ${String(deferred)}, ${String(deferred)}, ${since(table, name)})`,
      ),
      ...CHECKS.map(
        ([table, name, columns, expression]) =>
          `(${lit(table)}, ${lit(name)}, 'c', ${arr(columns)}, ${lit(expression)}, NULL, NULL, NULL, false, false, ${since(table, name)})`,
      ),
    ].join(',\n           ')}
  ),
  m4a_triggers AS (
    SELECT r.name AS rel, t.tgname::text AS name, t.tgtype, t.tgenabled, t.tgqual IS NULL AS unqualified,
           t.tgnargs, t.tgattr::text AS attr, p.proname::text AS func, p.pronamespace = (SELECT oid FROM scope) AS local
      FROM m4a_relations r JOIN pg_catalog.pg_trigger t ON t.tgrelid = r.oid
      JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
     WHERE NOT t.tgisinternal
  ),
  m4a_fk_triggers AS (
    SELECT t.tgenabled
      FROM pg_catalog.pg_trigger t
      JOIN pg_catalog.pg_constraint c ON c.oid = t.tgconstraint
      JOIN m4a_relations r ON r.oid = c.conrelid
     WHERE t.tgisinternal AND c.contype = 'f'
  ),
  m4a_routine AS (
    SELECT p.* FROM pg_catalog.pg_proc p JOIN scope s ON s.oid = p.pronamespace
     WHERE p.proname IN (${lit(M4A_ROUTINE)}, ${lit(M4A_AUDIT_ROUTINE)})
  )`;

/**
 * True exactly when the tables of `version`, their columns, keys, CHECKs, triggers (and the internal ones of the foreign
 * keys, all enabled) and the two routines are as migrated, and nothing of a later version is there.
 */
export function m4aShapeOf(version: M4aCatalogVersion): string {
  const v = String(VERSION_NUMBER[version]);
  const counts = m4aCountsOf(version);
  const tables = m4aTablesOf(version);
  const audited = M4A_AUDITED_TABLES.filter((table) => tables.includes(table));
  return `((SELECT count(*) FROM m4a_relations) = ${String(counts.tables)}
      AND NOT EXISTS (SELECT 1 FROM m4a_relations WHERE NOT valid OR name NOT IN (${tables.map(lit).join(', ')}))
      AND (SELECT count(*) FROM m4a_columns) = ${String(counts.columns)}
      AND NOT EXISTS (
        SELECT 1 FROM m4a_expected_columns e
          LEFT JOIN m4a_columns c ON c.rel = e.rel AND c.name = e.name
         WHERE e.since <= ${v} AND (c.name IS NULL OR c.atttypid IS DISTINCT FROM e.type OR c.atttypmod <> e.modifier
            OR c.attnotnull <> e.required OR c.attidentity <> '' OR c.attgenerated <> ''
            OR c.atthasmissing OR NOT c.default_collation OR c.def IS NOT NULL)
      )
      AND (SELECT count(*) FROM m4a_constraints) = ${String(counts.constraints)}
      AND NOT EXISTS (
        SELECT 1 FROM m4a_constraints c
          LEFT JOIN m4a_expected_constraints e ON e.rel = c.rel AND e.name = c.conname AND e.since <= ${v}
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
      AND (SELECT count(*) FROM m4a_indexes) = ${String(counts.indexes)}
      AND NOT EXISTS (
        SELECT 1 FROM m4a_indexes i
          LEFT JOIN m4a_expected_indexes e ON e.rel = i.rel AND e.name = i.name AND e.since <= ${v}
         WHERE e.name IS NULL OR NOT i.plain OR i.indisunique IS DISTINCT FROM e.is_unique
            OR i.indisprimary IS DISTINCT FROM e.primary_key
            OR i.indnkeyatts <> cardinality(e.cols) OR i.indnatts <> i.indnkeyatts
            OR ARRAY(SELECT k.col FROM m4a_index_keys k WHERE k.indexrelid = i.indexrelid ORDER BY k.ord)
               IS DISTINCT FROM e.cols
            OR EXISTS (SELECT 1 FROM m4a_index_keys k WHERE k.indexrelid = i.indexrelid AND NOT k.ok)
      )
      AND (SELECT count(*) FROM m4a_triggers) = ${String(counts.triggers)}
      AND NOT EXISTS (
        SELECT 1 FROM m4a_triggers t
         WHERE NOT ((t.name = t.rel || '_append_only' AND t.tgtype = ${String(M4A_TRIGGER_TYPES.append_only)}
                     AND t.func = ${lit(M4A_ROUTINE)})
                 OR (t.name = t.rel || '_no_truncate' AND t.tgtype = ${String(M4A_TRIGGER_TYPES.no_truncate)}
                     AND t.func = ${lit(M4A_ROUTINE)})
                 OR (t.name = t.rel || '_audit_bound' AND t.tgtype = ${String(M4A_TRIGGER_TYPES.audit_bound)}
                     AND t.func = ${lit(M4A_AUDIT_ROUTINE)} AND t.rel IN (${audited.map(lit).join(', ')})))
            OR NOT t.local OR t.tgenabled NOT IN ('O', 'A')
            OR NOT t.unqualified OR t.tgnargs <> 0 OR t.attr <> ''
      )
      AND (SELECT count(*) FROM m4a_fk_triggers) = ${String(counts.fkTriggers)}
      AND NOT EXISTS (SELECT 1 FROM m4a_fk_triggers WHERE tgenabled NOT IN ('O', 'A'))
      AND (SELECT count(*) FROM m4a_routine) = 2
      AND NOT EXISTS (
        SELECT 1 FROM m4a_routine p
         WHERE p.proowner <> (SELECT oid FROM actor) OR p.prokind <> 'f' OR p.pronargs <> 0 OR p.prosecdef
            OR p.prorettype <> 'pg_catalog.trigger'::pg_catalog.regtype
            OR p.prolang <> (SELECT oid FROM pg_catalog.pg_language WHERE lanname = 'plpgsql')
            OR p.proconfig IS NOT NULL
            OR p.prosrc <> CASE p.proname WHEN ${lit(M4A_ROUTINE)} THEN ${lit(M4A_ROUTINE_BODY)}
                                          ELSE ${lit(M4A_AUDIT_ROUTINE_BODY)} END
      ))`;
}

/** The shape of the current catalog: what the runtime attests and the coordinator demands of the layout `managed`. */
export const M4A_SHAPE = m4aShapeOf('current');
/** The shape that `20261228000000_m4a_send_results` left: the layout `pre_m4a_read_indexes`. */
export const M4A_SEND_RESULTS_SHAPE = m4aShapeOf('send_results');
/** The shape that `20261227000000_m4a_records` left: the layout `pre_m4a_send_results`. */
export const M4A_RECORDS_SHAPE = m4aShapeOf('records');

/** The runtime login's own read-only look (`$1` the schema, `$2` the owner's oid). */
export const M4A_ATTESTATION = `/* acl: m4a shape */
  WITH scope AS (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = $1),
  actor AS (SELECT $2::pg_catalog.oid AS oid),
  types AS (SELECT t.* FROM pg_catalog.pg_type t JOIN scope s ON t.typnamespace = s.oid),
  ${M4A_CTES}
  SELECT (SELECT count(*)::int FROM m4a_relations) AS m4a_tables, ${M4A_SHAPE} AS m4a_shape`;
