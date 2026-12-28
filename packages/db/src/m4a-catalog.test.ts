import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { it } from 'node:test';

import {
  M4A_CTES,
  M4A_RECORDS_SHAPE,
  M4A_SEND_RESULTS_SHAPE,
  M4A_SHAPE,
  M4A_TABLES,
  m4aCountsOf,
  m4aShapeOf,
  m4aTablesOf,
} from './m4a-catalog.js';

const delta = (from: ReturnType<typeof m4aCountsOf>, to: ReturnType<typeof m4aCountsOf>) => ({
  tables: to.tables - from.tables,
  columns: to.columns - from.columns,
  constraints: to.constraints - from.constraints,
  indexes: to.indexes - from.indexes,
  triggers: to.triggers - from.triggers,
  fkTriggers: to.fkTriggers - from.fkTriggers,
});

it('keeps the catalog that the records migration left apart from the one with the send results', () => {
  assert.deepEqual(
    m4aTablesOf('records'),
    M4A_TABLES.filter((table) => table !== 'm4a_send_results'),
  );
  assert.deepEqual(m4aTablesOf('send_results'), M4A_TABLES);
  assert.deepEqual(m4aTablesOf('current'), M4A_TABLES);
  const records = m4aCountsOf('records');
  const sendResults = m4aCountsOf('send_results');
  // `20261228000000_m4a_send_results`: one table of seven columns and a nullable column of the dispatches; its primary
  // key, its key to the claim and its CHECK, and the CHECK of the digest; the unique index of the claim and the key of
  // the new table; two walls; and the four internal triggers of the new foreign key.
  assert.deepEqual(delta(records, sendResults), {
    tables: 1,
    columns: 8,
    constraints: 4,
    indexes: 2,
    triggers: 2,
    fkTriggers: 4,
  });
  // The twelve tables of the records migration, as the coordinator knew them before.
  assert.equal(records.tables, 12);
  assert.equal(M4A_SEND_RESULTS_SHAPE, m4aShapeOf('send_results'));
  assert.equal(M4A_RECORDS_SHAPE, m4aShapeOf('records'));
  assert.notEqual(M4A_SEND_RESULTS_SHAPE, M4A_RECORDS_SHAPE);
  // The older shape names no table of the newer one as allowed, and compares only the rows of its own version.
  assert.ok(M4A_RECORDS_SHAPE.includes(`= ${String(records.tables)}\n`));
  assert.ok(!/name NOT IN \([^)]*m4a_send_results/u.test(M4A_RECORDS_SHAPE));
  assert.ok(/name NOT IN \([^)]*m4a_send_results/u.test(M4A_SEND_RESULTS_SHAPE));
  assert.ok(M4A_RECORDS_SHAPE.includes('e.since <= 1'));
  assert.ok(M4A_SEND_RESULTS_SHAPE.includes('e.since <= 2'));
});

it('adds the two indexes of the reads, and nothing else, on top of the send results', async () => {
  const sendResults = m4aCountsOf('send_results');
  const current = m4aCountsOf('current');
  assert.deepEqual(delta(sendResults, current), {
    tables: 0,
    columns: 0,
    constraints: 0,
    indexes: 2,
    triggers: 0,
    fkTriggers: 0,
  });
  assert.equal(M4A_SHAPE, m4aShapeOf('current'));
  assert.notEqual(M4A_SHAPE, M4A_SEND_RESULTS_SHAPE);
  assert.ok(M4A_SHAPE.includes('e.since <= 3'));
  // The current shape counts them, and a shape of an older version does not: one of the two holds at most.
  assert.ok(M4A_SHAPE.includes(`(SELECT count(*) FROM m4a_indexes) = ${String(current.indexes)}`));
  assert.ok(
    M4A_SEND_RESULTS_SHAPE.includes(
      `(SELECT count(*) FROM m4a_indexes) = ${String(sendResults.indexes)}`,
    ),
  );
  // They are plain indexes on exactly the columns of the migration, compared as not unique; every other index is unique.
  const expected = [
    "('m4a_observations', 'm4a_observations_run_event_idx', false, ARRAY['run_id', 'event_seq']::text[], false, 3)",
    "('m4a_requests', 'm4a_requests_rollback_of_run_idx', false, ARRAY['rollback_of_run_id', 'audit_seq']::text[], false, 3)",
  ];
  const indexes = M4A_CTES.slice(
    M4A_CTES.indexOf('m4a_expected_indexes('),
    M4A_CTES.indexOf('m4a_constraints AS'),
  );
  for (const row of expected) {
    assert.ok(indexes.includes(row), row);
  }
  assert.equal(indexes.match(/\]::text\[\], false, \d\)/gu)?.length, 2);
  assert.equal(indexes.match(/\]::text\[\], true, \d\)/gu)?.length, current.indexes - 2);
  assert.ok(M4A_SHAPE.includes('i.indisunique IS DISTINCT FROM e.is_unique'));
  const sql = await readFile(
    new URL('../prisma/migrations/20261228120000_m4a_read_indexes/migration.sql', import.meta.url),
    'utf8',
  );
  const statements = sql
    .split('\n')
    .filter((line) => line.trim() !== '' && !line.startsWith('--'))
    .join('\n');
  assert.equal(
    statements,
    [
      'CREATE INDEX "m4a_observations_run_event_idx" ON "m4a_observations"("run_id", "event_seq");',
      'CREATE INDEX "m4a_requests_rollback_of_run_idx" ON "m4a_requests"("rollback_of_run_id", "audit_seq");',
    ].join('\n'),
  );
});
