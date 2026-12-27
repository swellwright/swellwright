import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  M4A_RECORDS_SHAPE,
  M4A_SHAPE,
  M4A_TABLES,
  m4aCountsOf,
  m4aShapeOf,
  m4aTablesOf,
} from './m4a-catalog.js';

it('keeps the catalog that the records migration left apart from the one with the send results', () => {
  assert.deepEqual(
    m4aTablesOf('records'),
    M4A_TABLES.filter((table) => table !== 'm4a_send_results'),
  );
  assert.deepEqual(m4aTablesOf('current'), M4A_TABLES);
  const records = m4aCountsOf('records');
  const current = m4aCountsOf('current');
  // `20261228000000_m4a_send_results`: one table of seven columns and a nullable column of the dispatches; its primary
  // key, its key to the claim and its CHECK, and the CHECK of the digest; the unique index of the claim and the key of
  // the new table; two walls; and the four internal triggers of the new foreign key.
  assert.deepEqual(
    {
      tables: current.tables - records.tables,
      columns: current.columns - records.columns,
      constraints: current.constraints - records.constraints,
      indexes: current.indexes - records.indexes,
      triggers: current.triggers - records.triggers,
      fkTriggers: current.fkTriggers - records.fkTriggers,
    },
    { tables: 1, columns: 8, constraints: 4, indexes: 2, triggers: 2, fkTriggers: 4 },
  );
  // The twelve tables of the records migration, as the coordinator knew them before.
  assert.equal(records.tables, 12);
  assert.equal(M4A_SHAPE, m4aShapeOf('current'));
  assert.equal(M4A_RECORDS_SHAPE, m4aShapeOf('records'));
  assert.notEqual(M4A_SHAPE, M4A_RECORDS_SHAPE);
  // The older shape names no table of the newer one as allowed, and compares only the rows of its own version.
  assert.ok(M4A_RECORDS_SHAPE.includes(`= ${String(records.tables)}\n`));
  assert.ok(!/name NOT IN \([^)]*m4a_send_results/u.test(M4A_RECORDS_SHAPE));
  assert.ok(/name NOT IN \([^)]*m4a_send_results/u.test(M4A_SHAPE));
  assert.ok(M4A_RECORDS_SHAPE.includes('e.since <= 1'));
  assert.ok(M4A_SHAPE.includes('e.since <= 2'));
});
