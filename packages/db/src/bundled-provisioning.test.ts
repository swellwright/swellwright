import assert from 'node:assert/strict';
import { it } from 'node:test';

import { provisionBundled } from './bundled-provisioning.js';
import type { RuntimeAclClient } from './runtime-acl.js';

const installationId = '0fe5cfa8-281d-45b3-a5b0-e25a95e77601';
const secret = 'fixture_only_for_offline_unit_tests_12345';
const signal = new AbortController().signal;
const initial = {
  cluster_id: '6879230012345678901',
  database_oid: '16384',
  owner_oid: '10',
  dedicated: true,
  database_marker: null as string | null,
  role_oid: null as string | null,
  role_marker: null as string | null,
  role_safe: false,
  connect_grant: false,
  verifier: null as string | null,
};

function fixture(fail?: RegExp, verifierUnavailable = false) {
  const row = { ...initial };
  const sql: string[] = [];
  const client = {
    query(text: string, params: unknown[] = []) {
      assert.equal(text.includes(secret), false, 'never send the cleartext password as SQL');
      sql.push(text);
      if (fail?.test(text)) return Promise.reject(new Error('synthetic transaction error'));
      if (text.startsWith('/* bundled: bound verifier */')) {
        assert.match(text, /WITH binding AS MATERIALIZED/u);
        assert.match(text, /app\.oid = \$1::pg_catalog\.oid/u);
        assert.match(text, /b\.database_marker = \$2 AND b\.role_marker = \$2/u);
        assert.match(text, /b\.role_safe AND b\.connect_grant/u);
        assert.match(text, /b\.cluster_id = \$3 AND b\.database_oid = \$4 AND b\.owner_oid = \$5/u);
        assert.ok(row.database_marker && row.database_marker === row.role_marker);
        assert.equal(row.role_safe && row.connect_grant, true);
        assert.deepEqual(params, [
          row.role_oid,
          row.role_marker,
          row.cluster_id,
          row.database_oid,
          row.owner_oid,
        ]);
        return Promise.resolve({ rows: verifierUnavailable ? [] : [{ verifier: row.verifier }] });
      }
      if (text.startsWith('/* bundled: binding */')) {
        const metadata: Partial<typeof row> = { ...row };
        delete metadata.verifier;
        return Promise.resolve({ rows: [metadata] });
      }
      if (text.startsWith('CREATE ROLE ')) {
        const verifier = /'((?:SCRAM-SHA-256)\$[^']+)'/u.exec(text)?.[1];
        assert.ok(verifier);
        Object.assign(row, { role_oid: '16385', role_safe: true, verifier });
      }
      if (text.startsWith('GRANT CONNECT ')) row.connect_grant = true;
      const marker = / IS '([^']+)'$/u.exec(text)?.[1];
      if (text.startsWith('COMMENT ON DATABASE ')) row.database_marker = marker ?? null;
      if (text.startsWith('COMMENT ON ROLE ')) row.role_marker = marker ?? null;
      return Promise.resolve({ rows: [], command: text });
    },
  } as unknown as RuntimeAclClient;
  return { client, row, sql };
}

it('creates the role, direct CONNECT and paired installation markers in one transaction', async () => {
  const f = fixture();
  await provisionBundled(f.client, installationId, secret, signal);
  assert.equal(f.sql[0], 'BEGIN');
  assert.equal(f.sql.at(-1), 'COMMIT');
  assert.equal(f.row.connect_grant, true);
  assert.ok(f.row.role_marker);
  assert.equal(f.row.database_marker, f.row.role_marker);
  assert.match(f.row.role_marker, new RegExp(installationId, 'u'));
  assert.equal(f.sql.filter((sql) => sql.startsWith('/* bundled: bound verifier */')).length, 1);

  f.sql.length = 0;
  await provisionBundled(f.client, installationId, secret, signal);
  assert.equal(f.sql.filter((sql) => sql.startsWith('/* bundled: bound verifier */')).length, 1);
  assert.equal(
    f.sql.some((sql) => /^(CREATE|ALTER|COMMENT|GRANT|REVOKE)/u.test(sql)),
    false,
  );
});

it('does not adopt an unmarked, foreign, replaced or unsafe role, or use a different password', async () => {
  const original = fixture();
  await provisionBundled(original.client, installationId, secret, signal);
  for (const drift of [
    { database_marker: null },
    { role_marker: null },
    { role_marker: 'unfamiliar comment' },
    { role_oid: '17000' },
    { database_oid: '17001' },
    { owner_oid: '17002' },
    { cluster_id: '6879230012345678902' },
    { role_safe: false },
    { connect_grant: false },
    { dedicated: false },
    { role_oid: null, role_marker: null },
  ]) {
    const f = fixture();
    Object.assign(f.row, original.row, drift);
    await assert.rejects(provisionBundled(f.client, installationId, secret, signal));
    assert.equal(f.sql.at(-1), 'ROLLBACK');
    assert.equal(
      f.sql.some((sql) => /^(CREATE|ALTER|COMMENT|GRANT|REVOKE)/u.test(sql)),
      false,
    );
    assert.equal(
      f.sql.some((sql) => /\brolpassword\s+AS\s+verifier/u.test(sql)),
      false,
    );
  }
  await assert.rejects(
    provisionBundled(
      original.client,
      installationId,
      'other_fixture_secret_for_tests_987654',
      signal,
    ),
  );
  assert.equal(original.sql.at(-1), 'ROLLBACK');
});

it('refuses effective read access to the verifier column in the metadata policy', async () => {
  const f = fixture();
  await provisionBundled(f.client, installationId, secret, signal);
  const metadata = f.sql.find((sql) => sql.startsWith('/* bundled: binding */')) ?? '';
  assert.match(metadata, /pg_catalog\.has_column_privilege\(\s*app\.oid,/u);
  assert.match(metadata, /'pg_catalog\.pg_authid'::pg_catalog\.regclass/u);
  assert.match(metadata, /a\.attname = 'rolpassword'/u);
  assert.match(metadata, /'SELECT'\s*\)\s*IS FALSE/u);
  assert.doesNotMatch(metadata, /\brolpassword\s+AS\s+verifier/u);
  f.sql.length = 0;
  f.row.role_safe = false; // PostgreSQL's effective column privilege makes the role unsafe.
  await assert.rejects(provisionBundled(f.client, installationId, secret, signal));
  assert.equal(f.sql.at(-1), 'ROLLBACK');
  assert.equal(
    f.sql.some((sql) => /\brolpassword\s+AS\s+verifier/u.test(sql)),
    false,
  );
});

it('rolls back if the bound verifier is unavailable after checking metadata', async () => {
  const original = fixture();
  await provisionBundled(original.client, installationId, secret, signal);
  const f = fixture(undefined, true);
  Object.assign(f.row, original.row);
  await assert.rejects(provisionBundled(f.client, installationId, secret, signal), {
    message: 'Bundled runtime provisioning refused.',
  });
  assert.ok(f.sql.some((sql) => sql.startsWith('/* bundled: bound verifier */')));
  assert.equal(f.sql.at(-1), 'ROLLBACK');
});

it('rolls back the provisioning transaction when a marker cannot be stored', async () => {
  const f = fixture(/^COMMENT ON ROLE /u);
  await assert.rejects(provisionBundled(f.client, installationId, secret, signal));
  assert.ok(f.sql.some((sql) => sql.startsWith('CREATE ROLE ')));
  assert.ok(f.sql.some((sql) => sql.startsWith('GRANT CONNECT ')));
  assert.equal(f.sql.includes('COMMIT'), false);
  assert.equal(f.sql.at(-1), 'ROLLBACK');
});
