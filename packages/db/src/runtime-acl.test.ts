import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { it } from 'node:test';

import { ENROLLMENT_TABLES } from './enrollment-catalog.js';
import {
  ENROLLMENT_STAGE_RELATION_NAMES,
  ENROLLMENT_STAGE_TABLES,
} from './enrollment-stage-catalog.js';
import { M4A_AUDIT_ROUTINE, M4A_ROUTINE, M4A_TABLES, m4aTriggers } from './m4a-catalog.js';
import {
  applyRuntimeAcl,
  assertRuntimeMigrationScope,
  RUNTIME_MIGRATION_COLUMNS,
  RUNTIME_TABLE_PRIVILEGES,
  type RuntimeAclClient,
} from './runtime-acl.js';

const schema = 'app "fixture"';
const COPY_TABLES = [
  'artifact_copy_attempts',
  'artifact_copy_holds',
  'artifact_copy_receipts',
] as const;
/** Everything the M4a migration made, as the inventory lists it. */
const M4A_OBJECTS: readonly { kind: string; name: string }[] = [
  ...M4A_TABLES.map((name) => ({ kind: 'table', name })),
  { kind: 'routine', name: M4A_ROUTINE },
  { kind: 'routine', name: M4A_AUDIT_ROUTINE },
  ...M4A_TABLES.flatMap((table) => m4aTriggers(table).map((name) => ({ kind: 'trigger', name }))),
];
/** What the send-result migration made, as the inventory lists it: one table and its two walls. */
const SEND_RESULT_OBJECTS: readonly { kind: string; name: string }[] = [
  { kind: 'table', name: 'm4a_send_results' },
  ...m4aTriggers('m4a_send_results').map((name) => ({ kind: 'trigger', name })),
];
const role = 'app runtime';
const options = { schema, runtimeRole: role, mode: 'managed' } as const;
const schemaSql = '"app ""fixture"""';
const appSql = '"app runtime"';
const enums = [
  ...readFileSync(new URL('../prisma/schema.prisma', import.meta.url), 'utf8').matchAll(
    /^enum \w+ \{[^}]*@@map\("([^"]+)"\)/gmu,
  ),
].map((match) => String(match[1]));

function acl(
  kind: string,
  name: string,
  privilege: string,
  column_name: string | null = null,
  runtime = true,
  grantable = false,
  by_owner = true,
) {
  return { kind, name, privilege, column_name, runtime, grantable, by_owner };
}

function fixture() {
  const queries: { text: string; values: unknown[] }[] = [];
  const admission = { owner: true, runtime_safe: true };
  const expectedTables = Object.keys(RUNTIME_TABLE_PRIVILEGES);
  const objects = [
    ...expectedTables.map((name) => ({ kind: 'table', name, valid: true })),
    { kind: 'table', name: '_prisma_migrations', valid: true },
    { kind: 'routine', name: 'audit_events_refuse_change', valid: true },
    { kind: 'trigger', name: 'audit_events_append_only', valid: true },
    { kind: 'trigger', name: 'audit_events_no_truncate', valid: true },
    ...M4A_OBJECTS.filter(({ kind }) => kind !== 'table').map((object) => ({
      ...object,
      valid: true,
    })),
  ];
  const privileges = [
    acl('schema', schema, 'USAGE'),
    ...Object.entries(RUNTIME_TABLE_PRIVILEGES).flatMap(([name, rights]) =>
      rights.map((right) => acl('table', name, right)),
    ),
    ...RUNTIME_MIGRATION_COLUMNS.map((column) =>
      acl('column', '_prisma_migrations', 'SELECT', column),
    ),
  ];
  const before = [
    acl('column', 'audit_events', 'UPDATE', 'details', false),
    acl('column', '_prisma_migrations', 'SELECT', 'logs', true, true),
  ];
  const rules: typeof objects = [];
  let unsafeDefaults = false;
  let coordinator = {
    extra: false,
    enums,
    launch_column: true,
    equality_column: true,
    revision_columns: 3,
    revisions_valid: true,
    panel_connection_shape: true,
    snapshot_shape: true,
    copy_tables: 3,
    copy_shape: true,
    m4a_tables: M4A_TABLES.length as number,
    m4a_shape: true,
    m4a_send_results_shape: false,
    m4a_records_shape: false,
    // The current catalog holds the two indexes of the reads under their names.
    read_index_names_taken: true,
    // The enrollment records (ADR 0060) are the newest migration: all three tables, exact, under their names.
    enrollment_tables: ENROLLMENT_TABLES.length as number,
    enrollment_shape: true,
    enrollment_names_taken: true,
    // The records of the right to one send (ADR 0061) are the newest: all five tables, exact, under their names.
    enrollment_stage_tables: ENROLLMENT_STAGE_TABLES.length as number,
    enrollment_stage_shape: true,
    enrollment_stage_names_taken: true,
    history_shape: true,
  };
  const drop = (list: readonly { kind: string; name: string }[]) => {
    for (const { kind, name } of list) {
      const index = objects.findIndex((object) => object.kind === kind && object.name === name);
      if (index >= 0) objects.splice(index, 1);
    }
  };
  /** The catalog before the newest migration: the five tables of the right to one send are not there yet. */
  const withoutStage = () => {
    drop(ENROLLMENT_STAGE_TABLES.map((name) => ({ kind: 'table', name })));
    coordinator = {
      ...coordinator,
      enrollment_stage_tables: 0,
      enrollment_stage_shape: false,
      enrollment_stage_names_taken: false,
    };
  };
  /** The catalog before that: the enrollment tables are not there yet either. */
  const withoutEnrollment = () => {
    withoutStage();
    drop(ENROLLMENT_TABLES.map((name) => ({ kind: 'table', name })));
    coordinator = {
      ...coordinator,
      enrollment_tables: 0,
      enrollment_shape: false,
      enrollment_names_taken: false,
    };
  };
  /** The indexes of the reads are not in the inventory (it lists no index): only the shape of the catalog tells. */
  const withoutReadIndexes = () => {
    withoutEnrollment();
    coordinator = {
      ...coordinator,
      m4a_shape: false,
      m4a_send_results_shape: true,
      read_index_names_taken: false,
    };
  };
  const withoutSendResults = () => {
    withoutEnrollment();
    drop(SEND_RESULT_OBJECTS);
    coordinator = {
      ...coordinator,
      m4a_tables: M4A_TABLES.length - 1,
      m4a_shape: false,
      m4a_send_results_shape: false,
      read_index_names_taken: false,
      m4a_records_shape: true,
    };
  };
  const withoutM4aRecords = () => {
    withoutEnrollment();
    drop(M4A_OBJECTS);
    coordinator = {
      ...coordinator,
      m4a_tables: 0,
      m4a_shape: false,
      m4a_send_results_shape: false,
      read_index_names_taken: false,
      m4a_records_shape: false,
    };
  };
  let reads = 0;
  const client = {
    query(text: string, values: unknown[] = []) {
      queries.push({ text, values });
      let rows: object[] = [];
      if (text === 'SHOW search_path') rows = [{ search_path: '"$user", public' }];
      if (text.includes('/* acl: admission */')) rows = [admission];
      if (text.includes('/* acl: bundled owner */')) rows = [{ owner: admission.owner }];
      if (text.includes('/* acl: inventory */')) {
        rows = text.includes('pg_catalog.pg_rewrite') ? [...objects, ...rules] : objects;
      }
      if (text.includes('/* acl: defaults */')) rows = [{ unsafe: unsafeDefaults }];
      if (text.includes('/* acl: coordinator */')) rows = [coordinator];
      if (text.includes('/* acl: grants */')) rows = reads++ === 0 ? before : privileges;
      return Promise.resolve({ rows });
    },
  } as unknown as RuntimeAclClient;
  return {
    client,
    admission,
    objects,
    privileges,
    before,
    rules,
    queries,
    refuseDefaults: () => {
      unsafeDefaults = true;
    },
    /** The catalog before the newest migration: the enrollment tables of ADR 0060, without the five of ADR 0061. */
    withoutStage,
    /** The catalog before that: the current M4a catalog, without the enrollment tables. */
    withoutEnrollment,
    /** The catalog before that: the send results as they were, without the indexes of the reads. */
    withoutReadIndexes,
    /** The catalog before that: the M4a records as they were, without the send results. */
    withoutSendResults,
    /** The catalog before the M4a records. */
    withoutM4aRecords,
    /** A catalog before the copy-intent migration: neither its tables nor the M4a records exist yet. */
    withoutCopyTables: () => {
      withoutM4aRecords();
      for (const name of COPY_TABLES) {
        const index = objects.findIndex((object) => object.name === name);
        if (index >= 0) objects.splice(index, 1);
      }
      coordinator = { ...coordinator, copy_tables: 0 };
    },
    coordinator: (value: Partial<typeof coordinator>) => {
      coordinator = { ...coordinator, ...value };
    },
    mutation: () => queries.find(({ text }) => text.startsWith('REVOKE '))?.text,
  };
}

it('accepts a genuinely empty scope only for preflight, and a complete owned catalog for both phases', async () => {
  const empty = fixture();
  empty.objects.length = 0;
  empty.coordinator({
    enums: [],
    history_shape: false,
    launch_column: false,
    read_index_names_taken: false,
    enrollment_names_taken: false,
    enrollment_stage_names_taken: false,
  });
  assert.equal(await assertRuntimeMigrationScope(empty.client, schema, role, 'preflight'), 'empty');
  await assert.rejects(assertRuntimeMigrationScope(empty.client, schema, role, 'reconcile'), {
    reason: 'unexpected_catalog',
  });
  const full = fixture();
  assert.equal(
    await assertRuntimeMigrationScope(full.client, schema, role, 'preflight'),
    'managed',
  );
  assert.equal(
    await assertRuntimeMigrationScope(full.client, schema, role, 'reconcile'),
    'managed',
  );
  // The newest migration adds the five tables of the right to one send: without them the catalog is the layout before
  // it, which reconcile does not accept.
  full.withoutStage();
  assert.equal(
    await assertRuntimeMigrationScope(full.client, schema, role, 'preflight'),
    'pre_enrollment_stage_guard',
  );
  await assert.rejects(assertRuntimeMigrationScope(full.client, schema, role, 'reconcile'), {
    reason: 'unexpected_catalog',
  });
  // The one before it adds the enrollment tables.
  full.withoutEnrollment();
  assert.equal(
    await assertRuntimeMigrationScope(full.client, schema, role, 'preflight'),
    'pre_enrollment_preflight',
  );
  await assert.rejects(assertRuntimeMigrationScope(full.client, schema, role, 'reconcile'), {
    reason: 'unexpected_catalog',
  });
  // Every layout before it lacks the indexes of the reads; none of them is accepted for reconcile.
  full.withoutReadIndexes();
  assert.equal(
    await assertRuntimeMigrationScope(full.client, schema, role, 'preflight'),
    'pre_m4a_read_indexes',
  );
  await assert.rejects(assertRuntimeMigrationScope(full.client, schema, role, 'reconcile'), {
    reason: 'unexpected_catalog',
  });
  // The ones before it lack the send results as well.
  full.withoutSendResults();
  assert.equal(
    await assertRuntimeMigrationScope(full.client, schema, role, 'preflight'),
    'pre_m4a_send_results',
  );
  await assert.rejects(assertRuntimeMigrationScope(full.client, schema, role, 'reconcile'), {
    reason: 'unexpected_catalog',
  });
  // The ones before it lack the M4a records as well.
  full.withoutM4aRecords();
  assert.equal(
    await assertRuntimeMigrationScope(full.client, schema, role, 'preflight'),
    'pre_m4a_records',
  );
  await assert.rejects(assertRuntimeMigrationScope(full.client, schema, role, 'reconcile'), {
    reason: 'unexpected_catalog',
  });
  // The ones before it lack the three copy tables as well.
  full.withoutCopyTables();
  assert.equal(
    await assertRuntimeMigrationScope(full.client, schema, role, 'preflight'),
    'pre_artifact_copy_attempts',
  );
  await assert.rejects(assertRuntimeMigrationScope(full.client, schema, role, 'reconcile'), {
    reason: 'unexpected_catalog',
  });
  full.coordinator({ equality_column: false, revision_columns: 0 });
  assert.equal(
    await assertRuntimeMigrationScope(full.client, schema, role, 'preflight'),
    'pre_snapshot_equality',
  );
  await assert.rejects(assertRuntimeMigrationScope(full.client, schema, role, 'reconcile'), {
    reason: 'unexpected_catalog',
  });
  full.coordinator({ launch_column: false, equality_column: true, revision_columns: 3 });
  await assert.rejects(assertRuntimeMigrationScope(full.client, schema, role, 'preflight'), {
    reason: 'unexpected_catalog',
  });
  full.coordinator({ equality_column: false, revision_columns: 0 });
  assert.equal(
    await assertRuntimeMigrationScope(full.client, schema, role, 'preflight'),
    'pre_launch_attempts',
  );
  await assert.rejects(assertRuntimeMigrationScope(full.client, schema, role, 'reconcile'), {
    reason: 'unexpected_catalog',
  });
});

it('refuses, before the deploy, a name of an index of the reads that a relation already has', async () => {
  // In every layout that still has `20261228120000_m4a_read_indexes` ahead, an empty schema included, a relation of
  // either name (an index on another table, a sequence, a view) would fail the deploy; the current catalog has them.
  const layouts: [string, (f: ReturnType<typeof fixture>) => void][] = [
    [
      'empty',
      (f) => {
        f.objects.length = 0;
        f.coordinator({
          enums: [],
          history_shape: false,
          launch_column: false,
          read_index_names_taken: false,
          enrollment_names_taken: false,
          enrollment_stage_names_taken: false,
        });
      },
    ],
    [
      'pre_enrollment_stage_guard',
      (f) => {
        f.withoutStage();
      },
    ],
    [
      'pre_enrollment_preflight',
      (f) => {
        f.withoutEnrollment();
      },
    ],
    [
      'pre_m4a_read_indexes',
      (f) => {
        f.withoutReadIndexes();
      },
    ],
    [
      'pre_m4a_send_results',
      (f) => {
        f.withoutSendResults();
      },
    ],
    [
      'pre_m4a_records',
      (f) => {
        f.withoutM4aRecords();
      },
    ],
    [
      'pre_artifact_copy_attempts',
      (f) => {
        f.withoutCopyTables();
      },
    ],
    [
      'pre_snapshot_equality',
      (f) => {
        f.withoutCopyTables();
        f.coordinator({ equality_column: false, revision_columns: 0 });
      },
    ],
    [
      'pre_launch_attempts',
      (f) => {
        f.withoutCopyTables();
        f.coordinator({ equality_column: false, revision_columns: 0, launch_column: false });
      },
    ],
  ];
  for (const [layout, to] of layouts) {
    const free = fixture();
    to(free);
    assert.equal(await assertRuntimeMigrationScope(free.client, schema, role, 'preflight'), layout);
    for (const name of [
      'read_index_names_taken',
      'enrollment_names_taken',
      'enrollment_stage_names_taken',
    ] as const) {
      // The indexes of the reads are legitimately there in the layouts right before the enrollment tables, and the
      // tables of ADR 0060 in the layout right before the five of ADR 0061.
      if (
        name === 'read_index_names_taken' &&
        (layout === 'pre_enrollment_preflight' || layout === 'pre_enrollment_stage_guard')
      ) {
        continue;
      }
      if (name === 'enrollment_names_taken' && layout === 'pre_enrollment_stage_guard') continue;
      const taken = fixture();
      to(taken);
      taken.coordinator({ [name]: true });
      // The enrollment names are the tables of the newest migration: a layout before it must not have them either.
      for (const phase of ['preflight', 'bundled_preflight'] as const) {
        await assert.rejects(assertRuntimeMigrationScope(taken.client, schema, role, phase), {
          reason: 'unexpected_catalog',
        });
      }
      assert.equal(taken.mutation(), undefined);
    }
  }
  // The query looks at every relation of the schema by those two names, whatever its kind or table.
  const f = fixture();
  await assertRuntimeMigrationScope(f.client, schema, role, 'preflight');
  const coordinator = f.queries.find(({ text }) => text.includes('/* acl: coordinator */'));
  assert.ok(
    coordinator?.text.includes(
      "WHERE c.relname IN ('m4a_observations_run_event_idx', 'm4a_requests_rollback_of_run_idx')) AS read_index_names_taken",
    ),
  );
  assert.ok(
    coordinator?.text.includes(
      "WHERE c.relname IN ('enrollment_confirmations', 'enrollment_preflight_attempts', 'enrollment_preflight_results', 'enrollment_confirmations_pkey', 'enrollment_confirmations_key', 'enrollment_preflight_attempts_pkey', 'enrollment_preflight_attempts_request_key', 'enrollment_preflight_attempts_server_idx', 'enrollment_preflight_results_pkey')) AS enrollment_names_taken",
    ),
  );
  assert.ok(
    coordinator?.text.includes(
      `WHERE c.relname IN (${ENROLLMENT_STAGE_RELATION_NAMES.map((name) => `'${name}'`).join(', ')})) AS enrollment_stage_names_taken`,
    ),
  );
  assert.equal(ENROLLMENT_STAGE_RELATION_NAMES.length, 5 + 5 + 10);
  assert.equal(await assertRuntimeMigrationScope(f.client, schema, role, 'reconcile'), 'managed');
});

it('refuses half-present, drifted or misplaced records of the right to one send before Prisma', async () => {
  for (const change of [
    // One table of the five is missing.
    (f: ReturnType<typeof fixture>) => {
      f.objects.splice(
        f.objects.findIndex(({ name }) => name === 'enrollment_stage_releases'),
        1,
      );
      f.coordinator({ enrollment_stage_tables: ENROLLMENT_STAGE_TABLES.length - 1 });
    },
    // Present and complete in the inventory, but not the exact shape (a column, a CHECK, the guard's key, a trigger).
    (f: ReturnType<typeof fixture>) => {
      f.coordinator({ enrollment_stage_shape: false });
    },
    // The inventory says present, the catalog count says absent.
    (f: ReturnType<typeof fixture>) => {
      f.coordinator({ enrollment_stage_tables: 0 });
    },
    // A table of the five that is not owner-managed.
    (f: ReturnType<typeof fixture>) => {
      const index = f.objects.findIndex(({ name }) => name === 'enrollment_stage_attempts');
      f.objects[index] = { kind: 'table', name: 'enrollment_stage_attempts', valid: false };
    },
    // The five tables without the exact enrollment records of ADR 0060 under them (a foreign key leads to them).
    (f: ReturnType<typeof fixture>) => {
      f.coordinator({ enrollment_shape: false });
    },
    // A table that is not one of the five, with a name of that family.
    (f: ReturnType<typeof fixture>) => {
      f.objects.push({ kind: 'table', name: 'enrollment_stage_extra', valid: true });
    },
  ]) {
    const f = fixture();
    change(f);
    for (const phase of ['preflight', 'reconcile'] as const) {
      await assert.rejects(assertRuntimeMigrationScope(f.client, schema, role, phase), {
        reason: 'unexpected_catalog',
      });
    }
    assert.equal(f.mutation(), undefined);
  }
  // A layout before them tolerates none of the tables, even one on its own.
  for (const name of ENROLLMENT_STAGE_TABLES) {
    const f = fixture();
    f.withoutStage();
    f.objects.push({ kind: 'table', name, valid: true });
    await assert.rejects(assertRuntimeMigrationScope(f.client, schema, role, 'preflight'), {
      reason: 'unexpected_catalog',
    });
  }
});

it('refuses half-present, drifted or misplaced enrollment records before Prisma', async () => {
  for (const change of [
    // One table of the three is missing.
    (f: ReturnType<typeof fixture>) => {
      f.objects.splice(
        f.objects.findIndex(({ name }) => name === 'enrollment_preflight_results'),
        1,
      );
      f.coordinator({ enrollment_tables: ENROLLMENT_TABLES.length - 1 });
    },
    // Present and complete in the inventory, but not the exact shape (a column, a CHECK, a key, a trigger).
    (f: ReturnType<typeof fixture>) => {
      f.coordinator({ enrollment_shape: false });
    },
    // The inventory says present, the catalog count says absent.
    (f: ReturnType<typeof fixture>) => {
      f.coordinator({ enrollment_tables: 0 });
    },
    // A table of the three that is not owner-managed.
    (f: ReturnType<typeof fixture>) => {
      const index = f.objects.findIndex(({ name }) => name === 'enrollment_confirmations');
      f.objects[index] = { kind: 'table', name: 'enrollment_confirmations', valid: false };
    },
    // The enrollment tables without the exact current M4a catalog under them.
    (f: ReturnType<typeof fixture>) => {
      f.coordinator({ m4a_shape: false, m4a_send_results_shape: true });
    },
    // A table that is not one of the three, with a name of that family.
    (f: ReturnType<typeof fixture>) => {
      f.objects.push({ kind: 'table', name: 'enrollment_extra', valid: true });
    },
  ]) {
    const f = fixture();
    change(f);
    for (const phase of ['preflight', 'reconcile'] as const) {
      await assert.rejects(assertRuntimeMigrationScope(f.client, schema, role, phase), {
        reason: 'unexpected_catalog',
      });
    }
    assert.equal(f.mutation(), undefined);
  }
  // A layout before them tolerates none of the tables, even one on its own.
  for (const name of ENROLLMENT_TABLES) {
    const f = fixture();
    f.withoutEnrollment();
    f.objects.push({ kind: 'table', name, valid: true });
    await assert.rejects(assertRuntimeMigrationScope(f.client, schema, role, 'preflight'), {
      reason: 'unexpected_catalog',
    });
  }
});

it('refuses a half-present, drifted or mismatched pair of copy tables before Prisma', async () => {
  for (const change of [
    // Only one of the two tables exists.
    (f: ReturnType<typeof fixture>) => {
      f.objects.splice(
        f.objects.findIndex(({ name }) => name === 'artifact_copy_holds'),
        1,
      );
      f.coordinator({ copy_tables: 2 });
    },
    // Present and complete in the inventory, but not the exact shape.
    (f: ReturnType<typeof fixture>) => {
      f.coordinator({ copy_shape: false });
    },
    // The inventory says present, the catalog count says absent.
    (f: ReturnType<typeof fixture>) => {
      f.coordinator({ copy_tables: 0 });
    },
    // A newer catalog needs the equality revision columns of the migration before it.
    (f: ReturnType<typeof fixture>) => {
      f.coordinator({ equality_column: false, revision_columns: 0 });
    },
    // A table of the pair is present but not owner-managed.
    (f: ReturnType<typeof fixture>) => {
      const held = f.objects.findIndex(({ name }) => name === 'artifact_copy_attempts');
      f.objects[held] = { kind: 'table', name: 'artifact_copy_attempts', valid: false };
    },
  ]) {
    const f = fixture();
    change(f);
    for (const phase of ['preflight', 'reconcile'] as const) {
      await assert.rejects(assertRuntimeMigrationScope(f.client, schema, role, phase), {
        reason: 'unexpected_catalog',
      });
    }
    assert.equal(f.mutation(), undefined);
  }
  // Predecessors tolerate neither table, even when the other layout markers look right.
  const stray = fixture();
  stray.withoutCopyTables();
  stray.objects.push({ kind: 'table', name: 'artifact_copy_holds', valid: true });
  await assert.rejects(assertRuntimeMigrationScope(stray.client, schema, role, 'preflight'), {
    reason: 'unexpected_catalog',
  });
});

it('refuses half-present, drifted or unprotected M4a records before Prisma', async () => {
  const drop = (f: ReturnType<typeof fixture>, kind: string, name: string) => {
    f.objects.splice(
      f.objects.findIndex((object) => object.kind === kind && object.name === name),
      1,
    );
  };
  for (const change of [
    // One table of the eleven is missing.
    (f: ReturnType<typeof fixture>) => {
      drop(f, 'table', 'm4a_guard_releases');
      f.coordinator({ m4a_tables: M4A_TABLES.length - 1 });
    },
    // Present and complete in the inventory, but not the exact shape (a key, a CHECK, a deferral, a trigger body).
    (f: ReturnType<typeof fixture>) => {
      f.coordinator({ m4a_shape: false });
    },
    // The inventory says present, the catalog count says absent.
    (f: ReturnType<typeof fixture>) => {
      f.coordinator({ m4a_tables: 0 });
    },
    // An append-only trigger is gone.
    (f: ReturnType<typeof fixture>) => {
      drop(f, 'trigger', 'm4a_attempts_append_only');
    },
    // The routine of the walls is gone.
    (f: ReturnType<typeof fixture>) => {
      drop(f, 'routine', M4A_ROUTINE);
    },
    // The binding of a record to its own audit event is gone: its trigger, or its routine.
    (f: ReturnType<typeof fixture>) => {
      drop(f, 'trigger', 'm4a_outcomes_audit_bound');
    },
    (f: ReturnType<typeof fixture>) => {
      drop(f, 'routine', M4A_AUDIT_ROUTINE);
    },
    // A trigger on a record table that is not one of the walls.
    (f: ReturnType<typeof fixture>) => {
      f.objects.push({ kind: 'trigger', name: 'm4a_attempts_rewrite', valid: false });
    },
    // A wall that the inventory found changed (another routine, type or table).
    (f: ReturnType<typeof fixture>) => {
      const index = f.objects.findIndex(({ name }) => name === 'm4a_outcomes_no_truncate');
      f.objects[index] = { kind: 'trigger', name: 'm4a_outcomes_no_truncate', valid: false };
    },
    // The M4a records without the copy-intent tables of the migration before them.
    (f: ReturnType<typeof fixture>) => {
      for (const name of COPY_TABLES) drop(f, 'table', name);
      f.coordinator({ copy_tables: 0, copy_shape: false });
    },
  ]) {
    const f = fixture();
    change(f);
    for (const phase of ['preflight', 'reconcile'] as const) {
      await assert.rejects(assertRuntimeMigrationScope(f.client, schema, role, phase), {
        reason: 'unexpected_catalog',
      });
    }
    assert.equal(f.mutation(), undefined);
  }
  // The records without the send results are admitted only exactly as their own migration left them, and the send
  // results only on top of the current exact catalog: a shape of the other version is drift.
  for (const change of [
    (f: ReturnType<typeof fixture>) => {
      f.withoutSendResults();
      f.coordinator({ m4a_records_shape: false });
    },
    (f: ReturnType<typeof fixture>) => {
      f.withoutSendResults();
      f.coordinator({ m4a_tables: M4A_TABLES.length });
    },
    (f: ReturnType<typeof fixture>) => {
      f.coordinator({ m4a_shape: false, m4a_records_shape: true });
    },
    // A wall of the send results without its table, in the layout before them.
    (f: ReturnType<typeof fixture>) => {
      f.withoutSendResults();
      f.objects.push({ kind: 'trigger', name: 'm4a_send_results_append_only', valid: true });
    },
    // With the send results, neither the current shape nor the one their migration left (an index of the reads that is
    // missing, unique, on other columns, or one too many).
    (f: ReturnType<typeof fixture>) => {
      f.withoutReadIndexes();
      f.coordinator({ m4a_send_results_shape: false });
    },
    // The send-results shape without the send-result table is the records' drift, not a layout.
    (f: ReturnType<typeof fixture>) => {
      f.withoutSendResults();
      f.coordinator({ m4a_records_shape: false, m4a_send_results_shape: true });
    },
  ]) {
    const f = fixture();
    change(f);
    for (const phase of ['preflight', 'reconcile'] as const) {
      await assert.rejects(assertRuntimeMigrationScope(f.client, schema, role, phase), {
        reason: 'unexpected_catalog',
      });
    }
    assert.equal(f.mutation(), undefined);
  }
  // A predecessor tolerates no M4a object at all, not even the routine alone.
  for (const stray of [
    { kind: 'table', name: 'm4a_requests', valid: true },
    { kind: 'routine', name: M4A_ROUTINE, valid: true },
    { kind: 'routine', name: M4A_AUDIT_ROUTINE, valid: true },
  ]) {
    const f = fixture();
    f.withoutM4aRecords();
    f.objects.push(stray);
    await assert.rejects(assertRuntimeMigrationScope(f.client, schema, role, 'preflight'), {
      reason: 'unexpected_catalog',
    });
  }
});

it('refuses unexpected snapshot column shapes even if the history and marker layout look valid', async () => {
  const f = fixture();
  for (const equality_column of [true, false]) {
    if (!equality_column) f.withoutCopyTables();
    f.coordinator({
      equality_column,
      revision_columns: equality_column ? 3 : 0,
      snapshot_shape: false,
    });
    await assert.rejects(assertRuntimeMigrationScope(f.client, schema, role, 'preflight'), {
      reason: 'unexpected_catalog',
    });
  }
});

it('refuses mixed or drifted revision columns before Prisma', async () => {
  for (const bad of [
    { equality_column: true, revision_columns: 1, revisions_valid: true },
    { equality_column: true, revision_columns: 2, revisions_valid: true },
    { equality_column: false, revision_columns: 2, revisions_valid: true },
    { equality_column: true, revision_columns: 3, revisions_valid: false },
  ]) {
    const f = fixture();
    if (!bad.equality_column) f.withoutCopyTables();
    f.coordinator(bad);
    await assert.rejects(assertRuntimeMigrationScope(f.client, schema, role, 'preflight'), {
      reason: 'unexpected_catalog',
    });
  }
});

it('requires a trusted panel connection write target independently of the revision columns', async () => {
  for (const layout of [
    { launch_column: false, equality_column: false, revision_columns: 0 },
    { launch_column: true, equality_column: false, revision_columns: 0 },
    { launch_column: true, equality_column: true, revision_columns: 3 },
  ]) {
    const f = fixture();
    if (!layout.equality_column) f.withoutCopyTables();
    f.coordinator({ ...layout, panel_connection_shape: false });
    await assert.rejects(assertRuntimeMigrationScope(f.client, schema, role, 'preflight'), {
      reason: 'unexpected_catalog',
    });
  }
});

it('allows a missing bundled runtime only for the read-only catalog check', async () => {
  const f = fixture();
  f.objects.length = 0;
  f.admission.runtime_safe = false;
  f.coordinator({
    enums: [],
    history_shape: false,
    launch_column: false,
    read_index_names_taken: false,
    enrollment_names_taken: false,
    enrollment_stage_names_taken: false,
  });
  assert.equal(
    await assertRuntimeMigrationScope(f.client, schema, role, 'bundled_preflight'),
    'empty',
  );
  await assert.rejects(assertRuntimeMigrationScope(f.client, schema, role, 'preflight'), {
    reason: 'unsafe_role',
  });
  f.rules.push({ kind: 'rule', name: 'fixture_rule', valid: false });
  await assert.rejects(assertRuntimeMigrationScope(f.client, schema, role, 'bundled_preflight'), {
    reason: 'unexpected_catalog',
  });
  assert.equal(f.mutation(), undefined);
});

it('refuses foreign, partial, incompatible history and unexpected catalog rows before use', async () => {
  for (const change of [
    (f: ReturnType<typeof fixture>) => {
      f.objects[0] = { kind: 'table', name: 'users', valid: false };
    },
    (f: ReturnType<typeof fixture>) => {
      f.objects.pop();
    },
    (f: ReturnType<typeof fixture>) => {
      f.objects[0] = { kind: 'relation', name: '_prisma_migrations', valid: true };
    },
    (f: ReturnType<typeof fixture>) => {
      f.rules.push({ kind: 'rule', name: 'fixture_rule', valid: false });
    },
    (f: ReturnType<typeof fixture>) => {
      f.coordinator({ extra: true, history_shape: true });
    },
    (f: ReturnType<typeof fixture>) => {
      f.coordinator({ extra: false, history_shape: false });
    },
    (f: ReturnType<typeof fixture>) => {
      f.coordinator({ enums: [...enums, 'unknown_enum'] });
    },
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(assertRuntimeMigrationScope(f.client, schema, role, 'preflight'), {
      reason: 'unexpected_catalog',
    });
    assert.equal(f.mutation(), undefined);
  }
});

it('explicitly covers exactly the Prisma models and keeps audit append-only', async () => {
  const prisma = await readFile(new URL('../prisma/schema.prisma', import.meta.url), 'utf8');
  const models = [...prisma.matchAll(/^model \w+ \{([\s\S]*?)^\}/gmu)];
  assert.equal(models.length, 63);
  const tables = models.map((model) => /@@map\("([^"]+)"\)/u.exec(model[1] ?? '')?.[1]);
  assert.deepEqual(Object.keys(RUNTIME_TABLE_PRIVILEGES).sort(), tables.sort());
  assert.deepEqual(RUNTIME_TABLE_PRIVILEGES['audit_events'], ['SELECT', 'INSERT']);
  // The immutable copy-intent records and the M4a records are append-only for the runtime: no UPDATE, no DELETE.
  for (const table of [...COPY_TABLES, ...M4A_TABLES, ...ENROLLMENT_STAGE_TABLES]) {
    assert.deepEqual(RUNTIME_TABLE_PRIVILEGES[table], ['SELECT', 'INSERT']);
  }
  assert.deepEqual(RUNTIME_MIGRATION_COLUMNS, ['migration_name', 'finished_at', 'rolled_back_at']);
  for (const rights of Object.values(RUNTIME_TABLE_PRIVILEGES)) {
    assert.ok(rights.every((right) => ['SELECT', 'INSERT', 'UPDATE', 'DELETE'].includes(right)));
  }
});

it('reconciles only schema-qualified named objects, including inherited PUBLIC column grants', async () => {
  const f = fixture();
  await applyRuntimeAcl(f.client, options);
  const sql = f.mutation();
  assert.ok(sql);
  assert.ok(
    sql.includes(
      `REVOKE ALL PRIVILEGES ("details") ON TABLE ${schemaSql}."audit_events" FROM PUBLIC, ${appSql}`,
    ),
  );
  assert.ok(
    sql.includes(
      `REVOKE ALL PRIVILEGES ("logs") ON TABLE ${schemaSql}."_prisma_migrations" FROM PUBLIC, ${appSql}`,
    ),
  );
  assert.ok(sql.includes(`GRANT SELECT, INSERT ON TABLE ${schemaSql}."audit_events" TO ${appSql}`));
  assert.ok(
    sql.includes(
      `GRANT SELECT ("migration_name", "finished_at", "rolled_back_at") ON TABLE ${schemaSql}."_prisma_migrations" TO ${appSql}`,
    ),
  );
  assert.ok(
    sql.includes(
      `REVOKE ALL PRIVILEGES ON FUNCTION ${schemaSql}."audit_events_refuse_change"() FROM PUBLIC, ${appSql}`,
    ),
  );
  assert.ok(
    sql.includes(
      `REVOKE ALL PRIVILEGES ON FUNCTION ${schemaSql}."${M4A_ROUTINE}"() FROM PUBLIC, ${appSql}`,
    ),
  );
  assert.ok(
    sql.includes(
      `REVOKE ALL PRIVILEGES ON FUNCTION ${schemaSql}."${M4A_AUDIT_ROUTINE}"() FROM PUBLIC, ${appSql}`,
    ),
  );
  assert.ok(
    sql.includes(`GRANT SELECT, INSERT ON TABLE ${schemaSql}."m4a_idempotency_keys" TO ${appSql}`),
  );
  assert.ok(sql.includes(`GRANT SELECT, INSERT ON TABLE ${schemaSql}."m4a_attempts" TO ${appSql}`));
  assert.ok(sql.includes(`GRANT USAGE ON SCHEMA ${schemaSql} TO ${appSql}`));
  assert.doesNotMatch(sql, /ON ALL|GRANT ALL|ALTER DEFAULT|ALTER ROLE|ALTER DATABASE|CASCADE/u);
  assert.ok(
    f.queries.some(
      ({ text, values }) =>
        text.includes('/* acl: admission */') && values[0] === schema && values[1] === role,
    ),
  );
});

it('accepts fixture mode without migration history and never creates or grants it', async () => {
  const f = fixture();
  f.objects.splice(
    f.objects.findIndex((object) => object.name === '_prisma_migrations'),
    1,
  );
  f.privileges.splice(f.privileges.findIndex((grant) => grant.name === '_prisma_migrations'));
  f.before.pop();
  await applyRuntimeAcl(f.client, { ...options, mode: 'fixture' });
  assert.ok(f.mutation());
  assert.doesNotMatch(f.mutation() ?? '', /_prisma_migrations/u);

  const managed = fixture();
  await assert.rejects(applyRuntimeAcl(managed.client, { ...options, mode: 'fixture' }), {
    reason: 'unexpected_catalog',
  });
  assert.equal(managed.mutation(), undefined);
});

it('refuses unknown, missing or wrongly owned objects, unsafe roles and default ACL before writing', async () => {
  const cases: [string, (f: ReturnType<typeof fixture>) => void][] = [
    [
      'unexpected_catalog',
      (f) => f.objects.push({ kind: 'table', name: 'other_table', valid: true }),
    ],
    [
      'unexpected_catalog',
      (f) => f.objects.push({ kind: 'relation', name: 'other_seq', valid: true }),
    ],
    [
      'unexpected_catalog',
      (f) => f.objects.push({ kind: 'routine', name: 'other_routine', valid: true }),
    ],
    [
      'unexpected_catalog',
      (f) => {
        const table = f.objects[0];
        assert.ok(table);
        table.valid = false;
      },
    ],
    [
      'unexpected_catalog',
      (f) => {
        f.objects.pop();
      },
    ],
    [
      'unexpected_catalog',
      (f) => {
        f.objects.splice(
          f.objects.findIndex((object) => object.name === '_prisma_migrations'),
          1,
        );
      },
    ],
    [
      'unsafe_role',
      (f) => {
        f.admission.owner = false;
      },
    ],
    [
      'unsafe_role',
      (f) => {
        f.admission.runtime_safe = false;
      },
    ],
    [
      'unsafe_defaults',
      (f) => {
        f.refuseDefaults();
      },
    ],
  ];
  for (const [reason, edit] of cases) {
    const f = fixture();
    edit(f);
    await assert.rejects(applyRuntimeAcl(f.client, options), { reason });
    assert.equal(f.mutation(), undefined);
  }
});

it('rolls back to its savepoint when effective grants do not match the registry', async () => {
  const f = fixture();
  f.privileges.push(acl('table', 'audit_events', 'UPDATE', null, false));
  await assert.rejects(applyRuntimeAcl(f.client, options), { reason: 'verification_failed' });
  assert.ok(f.mutation());
  assert.ok(f.queries.some(({ text }) => text.startsWith('ROLLBACK TO SAVEPOINT ')));
  assert.ok(f.queries.every(({ text }) => text !== 'COMMIT'));
});

it('refuses a rewrite-catalog row on a known table before changing ACLs', async () => {
  const f = fixture();
  f.rules.push({ kind: 'rule', name: 'inert_fixture', valid: false });
  await assert.rejects(applyRuntimeAcl(f.client, options), { reason: 'unexpected_catalog' });
  assert.equal(f.mutation(), undefined);
});

it('refuses non-owner ACL sources for PUBLIC or runtime before issuing any REVOKE', async () => {
  for (const source of [
    acl('schema', schema, 'USAGE', null, false, false, false),
    acl('table', 'audit_events', 'SELECT', null, true, false, false),
    acl('column', '_prisma_migrations', 'SELECT', 'migration_name', true, false, false),
    acl('routine', 'audit_events_refuse_change', 'EXECUTE', null, false, false, false),
  ]) {
    const f = fixture();
    f.before.push(source);
    await assert.rejects(applyRuntimeAcl(f.client, options), { reason: 'foreign_grantor' });
    assert.equal(f.mutation(), undefined);
  }
});

it('rejects a remaining grant from a non-owner even when the privilege itself is expected', async () => {
  const f = fixture();
  const grant = f.privileges.find(({ kind }) => kind === 'column');
  assert.ok(grant);
  grant.by_owner = false;
  await assert.rejects(applyRuntimeAcl(f.client, options), { reason: 'verification_failed' });
  assert.ok(f.mutation());
  assert.ok(f.queries.some(({ text }) => text.startsWith('ROLLBACK TO SAVEPOINT ')));
});

it('checks each ACL row without deduplicating a second grant of an expected privilege', async () => {
  const f = fixture();
  const grant = f.privileges[0];
  assert.ok(grant);
  f.privileges.push({ ...grant, by_owner: false });
  await assert.rejects(applyRuntimeAcl(f.client, options), { reason: 'verification_failed' });
  const query = f.queries.find(({ text }) => text.includes('/* acl: grants */'))?.text;
  assert.ok(query);
  assert.doesNotMatch(query, /\bDISTINCT\b/iu);
});

it('rejects system schemas and PostgreSQL-truncated names before any SQL', async () => {
  for (const name of ['pg_catalog', 'pg_temp', 'information_schema', 'x'.repeat(64), 'bad\0name']) {
    const f = fixture();
    await assert.rejects(applyRuntimeAcl(f.client, { ...options, schema: name }), {
      reason: 'invalid_scope',
    });
    assert.deepEqual(f.queries, []);
  }
});
