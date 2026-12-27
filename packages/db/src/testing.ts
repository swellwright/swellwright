import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import pg from 'pg';

import { Database } from './database.js';
import { shippedMigrations } from './migrations.js';
import { aclIdentifier, applyRuntimeAcl, MIGRATION_HISTORY_TABLE } from './runtime-acl.js';

/** The closed lists the M4a migration checks a kept refusal against, for a test that holds them to the contract's. */
export {
  M4A_CONFIRMATION_CAUSES,
  M4A_CONFIRMATION_CHECKS,
  M4A_CONFIRMATION_CODES,
  M4A_CONFIRMATION_REASONS,
  M4A_CONFIRMATION_STALE_REASONS,
} from './m4a-catalog.js';

const MIGRATIONS_DIR = new URL('../prisma/migrations/', import.meta.url);
const testPoolSize = (): number => Number(process.env['SW_TEST_DATABASE_POOL'] ?? '3');

export interface IsolatedDatabase {
  readonly database: Database;
  /**
   * The name of the schema. Queries made through Prisma are qualified with it; raw SQL is not, so a test that
   * writes its own SQL must qualify table names with it.
   */
  readonly schema: string;
  /** Closes the client and drops the schema with everything in it. */
  drop(): Promise<void>;
}

async function withClient<T>(url: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/**
 * A database of its own for one test file: a fresh PostgreSQL schema with every shipped migration applied.
 * Tests that need an empty database (the first-run setup) cannot share the one the other tests use.
 * For tests only: it needs permission to create schemas.
 */
export async function createIsolatedDatabase(url: string): Promise<IsolatedDatabase> {
  const schema = `sw_test_${randomBytes(6).toString('hex')}`;
  await withClient(url, async (client) => {
    // One transaction with a local search path: the setting ends with the transaction and cannot leak into
    // other work on the same database, and a failing migration leaves no half-made schema behind.
    await client.query('BEGIN');
    try {
      await client.query(`CREATE SCHEMA "${schema}"`);
      await client.query(`SET LOCAL search_path TO "${schema}"`);
      for (const name of await shippedMigrations()) {
        await client.query(
          await readFile(new URL(`${name}/migration.sql`, MIGRATIONS_DIR), 'utf8'),
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
  // SW_TEST_DATABASE_POOL=1 serializes everything for a server that cannot run transactions of several
  // connections side by side (an embedded PostgreSQL stand-in); a real server takes the default.
  const poolSize = testPoolSize();
  const database = new Database({ url, schema, poolSize });
  let dropping: Promise<void> | undefined;
  return {
    database,
    schema,
    drop() {
      dropping ??= database.close().then(() =>
        withClient(url, async (client) => {
          await client.query(`DROP SCHEMA "${schema}" CASCADE`);
        }),
      );
      return dropping;
    },
  };
}

/**
 * Test fixture for the managed API/CLI entry points. Both logins must already exist on the same
 * disposable PostgreSQL 17 database. Does not create roles or grant any cluster permissions.
 */
export async function createManagedRuntimeFixture(
  ownerUrl: string,
  runtimeUrl: string,
): Promise<{
  readonly isolated: IsolatedDatabase;
  readonly ownerUrl: string;
  readonly runtimeUrl: string;
  revokeAuditRead(): Promise<void>;
  withRuntimeConnectRevoked(check: () => Promise<void>): Promise<boolean>;
}> {
  const runtime = await withClient(runtimeUrl, async (client) => {
    const { rows } = await client.query<{ role: string; version: string }>(
      `SELECT current_user::text AS role, pg_catalog.current_setting('server_version_num') AS version
       WHERE current_user = session_user AND current_user = $1`,
      [client.user],
    );
    if (rows[0] === undefined) throw new Error('Expected a separate runtime test login.');
    if (!/^17\d{4}$/u.test(rows[0].version)) throw new Error('Expected PostgreSQL 17.');
    return rows[0].role;
  });
  const isolated = await createIsolatedDatabase(ownerUrl);
  const schema = aclIdentifier(isolated.schema);
  const history = `${schema}.${aclIdentifier(MIGRATION_HISTORY_TABLE)}`;
  const scopedUrl = (value: string): string => {
    const parsed = new URL(value);
    parsed.searchParams.set('schema', isolated.schema);
    return parsed.toString();
  };
  try {
    await withClient(ownerUrl, async (client) => {
      await client.query('BEGIN');
      try {
        // Readiness consumes these three columns; the extra one must remain inaccessible.
        await client.query(`CREATE TABLE ${history} (
          migration_name varchar(255) NOT NULL,
          finished_at timestamptz,
          rolled_back_at timestamptz,
          logs text
        )`);
        await client.query(
          `INSERT INTO ${history} (migration_name, finished_at)
           SELECT migration_name, now() FROM unnest($1::text[]) AS shipped(migration_name)`,
          [await shippedMigrations()],
        );
        await applyRuntimeAcl(client, {
          schema: isolated.schema,
          runtimeRole: runtime,
          mode: 'managed',
        });
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    });
    return {
      isolated,
      ownerUrl: scopedUrl(ownerUrl),
      runtimeUrl: scopedUrl(runtimeUrl),
      async revokeAuditRead() {
        await withClient(ownerUrl, async (client) => {
          await client.query(
            `REVOKE SELECT ON TABLE ${schema}."audit_events" FROM ${aclIdentifier(runtime)} RESTRICT`,
          );
        });
      },
      async withRuntimeConnectRevoked(check) {
        return withClient(ownerUrl, async (client) => {
          // Exercise a direct owner grant only; never change PUBLIC or unrelated database ACLs.
          const { rows } = await client.query<{ name: string; direct: boolean }>(
            `SELECT d.datname::text AS name,
                    (a.grantee = r.oid AND a.grantor = d.datdba AND NOT a.is_grantable) AS direct
               FROM pg_catalog.pg_database d
               JOIN pg_catalog.pg_roles r ON r.rolname = $1
               CROSS JOIN LATERAL pg_catalog.aclexplode(
                 coalesce(d.datacl, pg_catalog.acldefault('d', d.datdba))
               ) a
              WHERE d.datname = current_database() AND a.privilege_type = 'CONNECT'
                AND a.grantee IN (0, r.oid)`,
            [runtime],
          );
          const grant = rows[0];
          if (rows.length !== 1 || !grant?.direct) return false;
          const database = aclIdentifier(grant.name);
          const role = aclIdentifier(runtime);
          await client.query(`REVOKE CONNECT ON DATABASE ${database} FROM ${role} RESTRICT`);
          try {
            await check();
          } finally {
            await client.query(`GRANT CONNECT ON DATABASE ${database} TO ${role}`);
          }
          return true;
        });
      },
    };
  } catch (error) {
    await isolated.drop();
    throw error;
  }
}

export type ApplicationFixtureLogins =
  | { readonly mode: 'legacy-owner'; readonly url: string }
  | { readonly mode: 'runtime'; readonly ownerUrl: string; readonly runtimeUrl: string };

/** Normal application actors never receive the setup owner's pool or connection URL. */
export interface ApplicationFixture extends IsolatedDatabase {
  readonly mode: ApplicationFixtureLogins['mode'];
  openActor(poolSize?: number): Promise<Database>;
  /** Use only for test setup or diagnostics that the runtime ACL correctly forbids. */
  withOwner<T>(work: (client: Database['client']) => Promise<T>): Promise<T>;
}

export async function createApplicationFixture(
  logins: ApplicationFixtureLogins,
): Promise<ApplicationFixture> {
  if (logins.mode === 'legacy-owner') {
    const isolated = await createIsolatedDatabase(logins.url);
    return {
      ...isolated,
      mode: 'legacy-owner',
      openActor: (poolSize = testPoolSize()) =>
        Promise.resolve(new Database({ url: logins.url, schema: isolated.schema, poolSize })),
      // Do not open a second owner connection on the single-connection development stand.
      withOwner<T>(this: ApplicationFixture, work: (client: Database['client']) => Promise<T>) {
        return work(this.database.client);
      },
      async drop(this: ApplicationFixture) {
        try {
          await this.database.close();
        } finally {
          await isolated.drop();
        }
      },
    };
  }

  const fixture = await createManagedRuntimeFixture(logins.ownerUrl, logins.runtimeUrl);
  const openActor = async (poolSize = testPoolSize()): Promise<Database> => {
    const database = new Database({
      url: fixture.runtimeUrl,
      schema: fixture.isolated.schema,
      poolSize,
    });
    try {
      await database.assertRuntimeReady();
      return database;
    } catch (error) {
      await database.close().catch(() => undefined);
      throw error;
    }
  };
  try {
    const database = await openActor();
    return {
      mode: 'runtime',
      schema: fixture.isolated.schema,
      database,
      openActor,
      withOwner: (work) => work(fixture.isolated.database.client),
      async drop(this: ApplicationFixture) {
        try {
          await this.database.close();
        } finally {
          await fixture.isolated.drop();
        }
      },
    };
  } catch (error) {
    await fixture.isolated.drop();
    throw error;
  }
}
