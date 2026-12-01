import assert from 'node:assert/strict';
import { it } from 'node:test';

import pg from 'pg';

import { assertCopyCatalog, RuntimeAclError } from './runtime-acl.js';
import { createIsolatedDatabase } from './testing.js';

/**
 * The read-only attestation the runtime login makes before it uses the copy-intent tables: the same catalog rules the
 * migration coordinator applies, with nothing but the catalog (no inventory, ACL or history) to go on. The shipped
 * migrations are applied to a schema of their own, one mutation per schema.
 */
const url = process.env['SW_TEST_DATABASE_URL'];
const skip = url ? false : 'requires a PostgreSQL test database';

async function attest(mutation: string | undefined): Promise<string> {
  assert.ok(url);
  const isolated = await createIsolatedDatabase(url);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    if (mutation !== undefined) {
      const schema = `"${isolated.schema}"`;
      await client.query(mutation.replaceAll('{S}', schema));
    }
    const owner = (
      await client.query<{ oid: string }>(
        'SELECT oid::text FROM pg_catalog.pg_roles WHERE rolname = current_user',
      )
    ).rows[0]?.oid;
    assert.ok(owner);
    try {
      await assertCopyCatalog(client, isolated.schema, owner);
      return 'attested';
    } catch (error) {
      assert.ok(error instanceof RuntimeAclError, String(error));
      return error.reason;
    }
  } finally {
    await client.end();
    await isolated.drop();
  }
}

it(
  'attests the exact copy-intent tables from the catalog alone',
  { skip, timeout: 120_000 },
  async () => {
    assert.equal(await attest(undefined), 'attested');
  },
);

const FKS = {
  final: 'artifact_copy_attempts_final_hold_fkey',
  witness: 'artifact_copy_attempts_witness_hold_fkey',
  receipt: 'artifact_copy_attempts_receipt_fkey',
};
const reAdd = (name: string, sql: string) =>
  `ALTER TABLE {S}.artifact_copy_attempts DROP CONSTRAINT ${name}; ALTER TABLE {S}.artifact_copy_attempts ADD CONSTRAINT ${name} ${sql}`;
const HOLD_REF =
  'FOREIGN KEY (id, {ROLE}_role, namespace, {ROLE}_key) REFERENCES {S}.artifact_copy_holds (attempt_id, role, namespace, entry_key) ON DELETE RESTRICT ON UPDATE RESTRICT';

for (const [label, sql] of [
  ['a missing physical unique index', 'DROP INDEX {S}.artifact_copy_holds_namespace_entry_key_key'],
  [
    'a missing logical unique index',
    'DROP INDEX {S}.artifact_copy_attempts_server_id_name_version_key',
  ],
  ['a missing action unique index', 'DROP INDEX {S}.artifact_copy_attempts_action_id_key'],
  ['a missing audit sequence unique index', 'DROP INDEX {S}.artifact_copy_receipts_audit_seq_key'],
  [
    'a partial unique index in place of the real one',
    `DROP INDEX {S}.artifact_copy_attempts_action_id_key;
     CREATE UNIQUE INDEX artifact_copy_attempts_action_id_key ON {S}.artifact_copy_attempts (action_id) WHERE size > 0`,
  ],
  ['an extra index', 'CREATE INDEX x_extra ON {S}.artifact_copy_holds (role)'],
  [
    'an attempt-level key index (the old, weaker design)',
    'CREATE UNIQUE INDEX x_old ON {S}.artifact_copy_attempts (namespace, final_key)',
  ],
  [
    'a dropped final-entry foreign key',
    `ALTER TABLE {S}.artifact_copy_attempts DROP CONSTRAINT ${FKS.final}`,
  ],
  [
    'a dropped witness-entry foreign key',
    `ALTER TABLE {S}.artifact_copy_attempts DROP CONSTRAINT ${FKS.witness}`,
  ],
  [
    'a dropped receipt foreign key',
    `ALTER TABLE {S}.artifact_copy_attempts DROP CONSTRAINT ${FKS.receipt}`,
  ],
  [
    'a final-entry foreign key that is not deferrable (the parent could not be written before its entries)',
    reAdd(FKS.final, HOLD_REF.replaceAll('{ROLE}', 'final')),
  ],
  [
    'a witness-entry foreign key that is deferrable but checked at once',
    reAdd(
      FKS.witness,
      `${HOLD_REF.replaceAll('{ROLE}', 'witness')} DEFERRABLE INITIALLY IMMEDIATE`,
    ),
  ],
  [
    'a receipt foreign key that is not deferred',
    reAdd(
      FKS.receipt,
      'FOREIGN KEY (id) REFERENCES {S}.artifact_copy_receipts (attempt_id) ON DELETE RESTRICT ON UPDATE RESTRICT',
    ),
  ],
  [
    'a final-entry foreign key that cascades',
    reAdd(
      FKS.final,
      `${HOLD_REF.replaceAll('{ROLE}', 'final').replace('ON DELETE RESTRICT', 'ON DELETE CASCADE')} DEFERRABLE INITIALLY DEFERRED`,
    ),
  ],
  [
    'a final-entry foreign key on the witness role',
    reAdd(
      FKS.final,
      `FOREIGN KEY (id, witness_role, namespace, final_key) REFERENCES {S}.artifact_copy_holds (attempt_id, role, namespace, entry_key) ON DELETE RESTRICT ON UPDATE RESTRICT DEFERRABLE INITIALLY DEFERRED`,
    ),
  ],
  [
    'a role default that is not the constant',
    "ALTER TABLE {S}.artifact_copy_attempts ALTER COLUMN final_role SET DEFAULT 'witness'",
  ],
  [
    'a dropped CHECK on the constant roles',
    'ALTER TABLE {S}.artifact_copy_attempts DROP CONSTRAINT artifact_copy_attempts_roles_check',
  ],
  [
    'a binding CHECK that lets a NULL revision through',
    `ALTER TABLE {S}.artifact_copy_attempts DROP CONSTRAINT artifact_copy_attempts_binding_check;
     ALTER TABLE {S}.artifact_copy_attempts ADD CONSTRAINT artifact_copy_attempts_binding_check CHECK (
       ssh_destination_revision > 0 AND expected_uid >= 0 AND (
         (destination::text = 'user' AND access_id IS NOT NULL AND access_binding_revision > 0)
         OR (destination::text = 'system' AND access_id IS NULL AND access_binding_revision IS NULL AND expected_uid = 0)))`,
  ],
  [
    'a dropped CHECK on the keys',
    'ALTER TABLE {S}.artifact_copy_attempts DROP CONSTRAINT artifact_copy_attempts_keys_check',
  ],
  [
    'a dropped CHECK on the receipt digest',
    'ALTER TABLE {S}.artifact_copy_receipts DROP CONSTRAINT artifact_copy_receipts_digest_check',
  ],
  ['an extra CHECK', 'ALTER TABLE {S}.artifact_copy_attempts ADD CONSTRAINT x_inert CHECK (true)'],
  [
    'a cascading holds-to-attempt foreign key',
    `ALTER TABLE {S}.artifact_copy_holds DROP CONSTRAINT artifact_copy_holds_attempt_id_namespace_fkey;
     ALTER TABLE {S}.artifact_copy_holds ADD CONSTRAINT artifact_copy_holds_attempt_id_namespace_fkey
       FOREIGN KEY (attempt_id, namespace) REFERENCES {S}.artifact_copy_attempts (id, namespace)
       ON DELETE CASCADE ON UPDATE RESTRICT`,
  ],
  [
    'a nullable column',
    'ALTER TABLE {S}.artifact_copy_attempts ALTER COLUMN final_key DROP NOT NULL',
  ],
  [
    'a nullable receipt sequence',
    'ALTER TABLE {S}.artifact_copy_receipts ALTER COLUMN audit_seq DROP NOT NULL',
  ],
  ['an extra column', 'ALTER TABLE {S}.artifact_copy_holds ADD COLUMN extra int'],
  ['row level security', 'ALTER TABLE {S}.artifact_copy_receipts ENABLE ROW LEVEL SECURITY'],
  ['a missing table', 'DROP TABLE {S}.artifact_copy_receipts CASCADE'],
] as const) {
  it(`refuses ${label}`, { skip, timeout: 120_000 }, async () => {
    assert.equal(await attest(sql), 'unexpected_catalog');
  });
}
