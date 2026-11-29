import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';

import { DatabaseNotReadyError } from './errors.js';
import { Prisma, PrismaClient } from './generated/client.js';
import {
  appliedMigrations,
  runtimeMigrations,
  schemaProblem,
  shippedMigrations,
} from './migrations.js';
import { aclIdentifier, assertRuntimeAcl, RuntimeAclError } from './runtime-acl.js';

const RUNTIME_PROBE_MS = 1500;
const STATEMENT_TIMEOUT_MS = 1000;

function probeError(error: unknown): DatabaseNotReadyError {
  if (error instanceof DatabaseNotReadyError) return error;
  if (error instanceof RuntimeAclError) {
    return new DatabaseNotReadyError(
      error.reason === 'unsafe_role' ? 'UNSAFE_DATABASE_ROLE' : 'DATABASE_ACL_INVALID',
      'The database does not meet the runtime privilege policy.',
    );
  }
  const code = (error as { code?: unknown } | null)?.code;
  if (code === '57014') {
    return new DatabaseNotReadyError('DATABASE_TIMEOUT', 'The database probe timed out.');
  }
  return new DatabaseNotReadyError('DATABASE_UNAVAILABLE', 'The database probe failed.');
}

export interface DatabaseOptions {
  /** PostgreSQL connection string. */
  readonly url: string;
  /** Upper bound of the connection pool. */
  readonly poolSize?: number;
  /** How long to wait for a connection before giving up, in milliseconds. */
  readonly connectTimeoutMs?: number;
  /** Overrides the connection URL's `schema` parameter; defaults to `public`. */
  readonly schema?: string;
}

/**
 * The application's connection to PostgreSQL: one Prisma client over one connection pool.
 * Create it once per process and share it.
 */
export class Database {
  readonly client: PrismaClient;
  private readonly pool: pg.Pool;
  private readonly schema: string;
  private closing: Promise<void> | undefined;

  constructor(options: DatabaseOptions) {
    const parsed = URL.parse(options.url);
    this.schema = options.schema ?? parsed?.searchParams.get('schema') ?? 'public';
    this.pool = new pg.Pool({
      connectionString: options.url,
      max: options.poolSize ?? 10,
      // Bound a checkout even if the probe's total deadline expires before it completes.
      connectionTimeoutMillis: Math.min(
        options.connectTimeoutMs ?? RUNTIME_PROBE_MS,
        RUNTIME_PROBE_MS,
      ),
    });
    // The raw admission probe may use this pool before the adapter has installed its idle listener.
    this.pool.on('error', () => undefined);
    const adapter = new PrismaPg(this.pool, { schema: this.schema });
    this.client = new PrismaClient({ adapter });
  }

  /** The same schema Prisma uses, quoted for schema-qualified raw SQL. */
  get schemaIdentifier(): Prisma.Sql {
    return Prisma.raw(aclIdentifier(this.schema));
  }

  /** Resolves when the server answers a trivial query. */
  async ping(): Promise<void> {
    await this.client.$queryRaw`SELECT 1`;
  }

  /**
   * Migration-only check for owner-side consumers and the legacy injected test connections.
   * Configured application entry points must use `assertRuntimeReady` instead.
   * Rejects with a `DatabaseNotReadyError` when migrations are pending or the database is ahead of the code.
   */
  async assertReady(): Promise<void> {
    await this.ping();
    const problem = schemaProblem(
      await shippedMigrations(),
      await appliedMigrations(this.client, this.schema),
    );
    if (problem) {
      throw problem;
    }
  }

  /** Admits the configured runtime on the same pool used by Prisma. Never changes ACLs. */
  async assertRuntimeReady(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let client: pg.PoolClient | undefined;
    let expired = false;
    const hasExpired = (): boolean => expired;
    let healthy = false;
    const ignoreClientError = (): void => undefined;
    const release = (destroy: boolean): void => {
      if (client !== undefined) {
        client.removeListener('error', ignoreClientError);
        client.release(destroy);
        client = undefined;
      }
    };
    const probe = async (): Promise<void> => {
      const names = await shippedMigrations();
      if (hasExpired()) return;
      const connection = await this.pool.connect();
      if (hasExpired()) {
        connection.release(true);
        return;
      }
      client = connection;
      connection.on('error', ignoreClientError);
      await connection.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await connection.query(`SET LOCAL statement_timeout TO '${String(STATEMENT_TIMEOUT_MS)}ms'`);
      await connection.query('SET LOCAL search_path TO pg_catalog, pg_temp');
      await assertRuntimeAcl(connection, this.schema, connection.user, async () => {
        const problem = schemaProblem(names, await runtimeMigrations(connection, this.schema));
        if (problem) throw problem;
      });
      await connection.query('COMMIT');
      healthy = true;
    };
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(new DatabaseNotReadyError('DATABASE_TIMEOUT', 'The database probe timed out.'));
          release(true);
        }, RUNTIME_PROBE_MS);
      });
      await Promise.race([probe(), timeout]);
    } catch (error) {
      throw probeError(error);
    } finally {
      clearTimeout(timer);
      // Never put an unfinished read-only transaction back into the application pool.
      release(!healthy);
    }
  }

  close(): Promise<void> {
    this.closing ??= this.client.$disconnect().finally(() => this.pool.end());
    return this.closing;
  }
}
