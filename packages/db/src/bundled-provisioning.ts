import { createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto';

import type { RuntimeAclClient } from './runtime-acl.js';

const INSTALLATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const SECRET = /^[A-Za-z0-9_-]{32,128}$/u;
const SCRAM_ITERATIONS = 4096;

export function validBundledInputs(installationId: string, secret: string): boolean {
  return (
    installationId.length === 36 &&
    INSTALLATION_ID.test(installationId) &&
    SECRET.test(secret) &&
    !/\s/u.test(secret)
  );
}

interface Binding {
  cluster_id: string;
  database_oid: string;
  owner_oid: string;
  dedicated: boolean;
  database_marker: string | null;
  role_oid: string | null;
  role_marker: string | null;
  role_safe: boolean;
  connect_grant: boolean;
}

const BINDING = `/* bundled: binding */
  SELECT ctl.system_identifier::text AS cluster_id,
         db.oid::text AS database_oid, db.datdba::text AS owner_oid,
         (db.datname = 'swellwright' AND actor.rolname = 'sw'
           AND current_user = session_user AND actor.oid = 10 AND actor.rolsuper
           AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_database x
                           WHERE x.datname NOT IN ('swellwright', 'postgres', 'template0', 'template1'))
           AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles x
                           WHERE x.rolcanlogin AND x.rolname NOT IN ('sw', 'sw_app'))) AS dedicated,
         pg_catalog.shobj_description(db.oid, 'pg_database') AS database_marker,
         app.oid::text AS role_oid,
         pg_catalog.shobj_description(app.oid, 'pg_authid') AS role_marker,
         (app.rolcanlogin AND NOT (app.rolsuper OR app.rolinherit OR app.rolcreatedb
           OR app.rolcreaterole OR app.rolreplication OR app.rolbypassrls)
           AND app.rolconnlimit = -1 AND app.rolvaliduntil IS NULL
           AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m
                           WHERE m.member = app.oid OR m.roleid = app.oid)
           AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_db_role_setting s WHERE s.setrole = app.oid)
           AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_shdepend dep
                           WHERE dep.refclassid = 'pg_catalog.pg_authid'::pg_catalog.regclass
                             AND dep.refobjid = app.oid AND dep.deptype = 'o')
           AND NOT pg_catalog.has_database_privilege(app.oid, db.oid, 'CREATE')
           AND NOT pg_catalog.has_schema_privilege(app.oid, 'public', 'CREATE')
           AND pg_catalog.has_column_privilege(
             app.oid, 'pg_catalog.pg_authid'::pg_catalog.regclass,
             (SELECT a.attnum FROM pg_catalog.pg_attribute a
               WHERE a.attrelid = 'pg_catalog.pg_authid'::pg_catalog.regclass
                 AND a.attname = 'rolpassword' AND a.attnum > 0 AND NOT a.attisdropped),
             'SELECT'
           ) IS FALSE
           AND NOT pg_catalog.has_parameter_privilege(app.oid, 'session_replication_role', 'SET'))
           AS role_safe,
         (SELECT count(*) = 1 AND bool_and(a.grantor = db.datdba
                     AND a.privilege_type = 'CONNECT' AND NOT a.is_grantable)
             FROM pg_catalog.aclexplode(db.datacl) a WHERE a.grantee = app.oid) AS connect_grant
    FROM pg_catalog.pg_database db
    JOIN pg_catalog.pg_roles actor ON actor.oid = db.datdba AND actor.rolname = current_user
    LEFT JOIN pg_catalog.pg_roles app ON app.rolname = 'sw_app'
   CROSS JOIN pg_catalog.pg_control_system() ctl
   WHERE db.datname = current_database()`;

// Repeat the binding predicate in the same statement that reads the verifier. The JS check
// must pass first, and even catalog drift between statements must not return a foreign verifier.
const BOUND_VERIFIER = `/* bundled: bound verifier */
  WITH binding AS MATERIALIZED (${BINDING})
  SELECT app.rolpassword AS verifier
    FROM binding b
    JOIN pg_catalog.pg_authid app ON app.oid = $1::pg_catalog.oid AND app.rolname = 'sw_app'
   WHERE b.role_oid = app.oid::text AND b.dedicated AND b.role_safe AND b.connect_grant
     AND b.database_marker = $2 AND b.role_marker = $2
     AND b.cluster_id = $3 AND b.database_oid = $4 AND b.owner_oid = $5`;

function verifierFor(secret: string, salt: Buffer): string {
  // Bundled accepts ASCII base64url only, so SASLprep does not change the supplied password.
  const salted = pbkdf2Sync(secret, salt, SCRAM_ITERATIONS, 32, 'sha256');
  const client = createHmac('sha256', salted).update('Client Key').digest();
  const stored = createHash('sha256').update(client).digest('base64');
  const server = createHmac('sha256', salted).update('Server Key').digest('base64');
  return `SCRAM-SHA-256$${String(SCRAM_ITERATIONS)}:${salt.toString('base64')}$${stored}:${server}`;
}

function matchesSecret(verifier: string | null, secret: string): boolean {
  const parts =
    /^SCRAM-SHA-256\$4096:([A-Za-z0-9+/]{22}==)\$[A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=$/u.exec(
      verifier ?? '',
    );
  if (parts?.[1] === undefined || verifier === null) return false;
  return timingSafeEqual(
    Buffer.from(verifier),
    Buffer.from(verifierFor(secret, Buffer.from(parts[1], 'base64'))),
  );
}

function markerFor(row: Binding, installationId: string): string {
  if (row.role_oid === null) throw new Error();
  const ids = [row.cluster_id, row.database_oid, row.owner_oid, row.role_oid];
  if (ids.some((id) => !/^[1-9][0-9]{0,19}$/u.test(id))) throw new Error();
  return `swellwright-bundled:v1:${installationId}:${ids.join(':')}`;
}

async function assertBound(
  client: RuntimeAclClient,
  row: Binding,
  installationId: string,
  secret: string,
  signal: AbortSignal,
): Promise<void> {
  const marker = markerFor(row, installationId);
  if (
    !row.dedicated ||
    !row.role_safe ||
    !row.connect_grant ||
    row.database_marker !== marker ||
    row.role_marker !== marker
  )
    throw new Error();
  signal.throwIfAborted();
  const { rows } = await client.query<{ verifier: string | null }>(BOUND_VERIFIER, [
    row.role_oid,
    marker,
    row.cluster_id,
    row.database_oid,
    row.owner_oid,
  ]);
  if (!matchesSecret(rows[0]?.verifier ?? null, secret)) throw new Error();
}

export async function provisionBundled(
  client: RuntimeAclClient,
  installationId: string,
  secret: string,
  signal: AbortSignal,
): Promise<void> {
  if (!validBundledInputs(installationId, secret)) throw new Error();
  const binding = async (): Promise<Binding> => {
    const {
      rows: [row],
    } = await client.query<Binding>(BINDING);
    if (!row?.dedicated) throw new Error();
    return row;
  };
  signal.throwIfAborted();
  await client.query('BEGIN');
  try {
    const before = await binding();
    signal.throwIfAborted();
    if (before.role_oid === null) {
      if (before.database_marker !== null) throw new Error();
      const verifier = verifierFor(secret, randomBytes(16));
      // ASCII SCRAM verifier, never the cleartext password; the SQL and verifier are not logged here.
      await client.query(
        `CREATE ROLE "sw_app" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${verifier}'`,
      );
      signal.throwIfAborted();
      const marker = markerFor(await binding(), installationId);
      await client.query('GRANT CONNECT ON DATABASE "swellwright" TO "sw_app"');
      await client.query(`COMMENT ON DATABASE "swellwright" IS '${marker}'`);
      await client.query(`COMMENT ON ROLE "sw_app" IS '${marker}'`);
      await assertBound(client, await binding(), installationId, secret, signal);
    } else {
      await assertBound(client, before, installationId, secret, signal);
    }
    signal.throwIfAborted();
    if ((await client.query('COMMIT')).command !== 'COMMIT') throw new Error();
  } catch {
    await client.query('ROLLBACK').catch(() => undefined);
    throw new Error('Bundled runtime provisioning refused.');
  }
}
