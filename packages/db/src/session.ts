import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';

import { type Prisma, PrismaClient } from './generated/client.js';

/** Why a dedicated session could not be opened as the base of a permission. */
export type DatabaseSessionFailure = 'cluster_unreadable' | 'not_durable';

export class DatabaseSessionError extends Error {
  constructor(
    readonly reason: DatabaseSessionFailure,
    message: string,
  ) {
    super(message);
    this.name = 'DatabaseSessionError';
  }
}

/**
 * The names of the two advisory locks of the right to one send (ADR 0061). Both live in the database that holds the
 * records (and are of one schema of it), so a restored database has locks of its own and never inherits one:
 *  - the WRITER lock is held, for as long as the dedicated session lives, by the one process that may issue the right;
 *  - the ISSUE lock is held by the transaction that issues it, from before the permission is read until the commit, and is
 *    what the operator's `disarm` waits on to know that no issuing transaction is still in flight.
 */
export const WRITER_LOCK_NAME = 'swellwright:enrollment:writer';
export const ISSUE_LOCK_NAME = 'swellwright:enrollment:issue';

/** The locks are of one installation, which is one schema of one database: another schema has locks of its own. */
export const lockKey = (name: string, schema: string): string => `${name}:${schema}`;

/**
 * One connection of its own to PostgreSQL, outside the pool, whose life is the life of a permission (ADR 0061): the
 * permission to send exists only while this exact session does, and a session that ended is never replaced by a
 * reconnect. It knows the cluster it is connected to (the identifier PostgreSQL wrote when the cluster was initialized,
 * which a restore into another cluster changes), has checked that the cluster does not trade durability for speed, and
 * holds the lock of the one writer.
 *
 * `client` runs every statement and every transaction of the decision to issue the right ON THIS CONNECTION and on no
 * other: when the session is lost, the `COMMIT` of such a transaction fails by construction, and there is no second
 * connection for it to be checked out from.
 */
export interface DatabaseSession {
  /** The identifier of the cluster, a decimal number as text. */
  readonly clusterId: string;
  /** The schema of the installation: the locks of the session are the locks of this schema, not of the whole database. */
  readonly schema: string;
  /** The process of the server that serves this session, for the test that ends it from outside. */
  readonly backendPid: number;
  /** False when another session already holds the lock of the one writer of this database: nothing is issued from here. */
  readonly writer: boolean;
  /** Prisma over this connection only. Queries and transactions are served one at a time. */
  readonly client: PrismaClient;
  /** True from the moment the connection ended or failed; it never turns false again. */
  isLost(): boolean;
  /** Calls the listener once when the session is lost (at once if it already is). */
  onLost(listener: () => void): void;
  /** A round trip: true only if the same session answers now. Never interleaves with a transaction in progress. */
  alive(): Promise<boolean>;
  close(): Promise<void>;
}

const SESSION_TIMEOUT_MS = 5_000;

/** The settings that make a commit mean what it says. `synchronous_commit = local` and above all keep it durable. */
export function durabilityProblem(settings: {
  fsync: string;
  synchronous_commit: string;
  full_page_writes: string;
}): string | undefined {
  if (settings.fsync !== 'on') return 'fsync is not on';
  if (settings.full_page_writes !== 'on') return 'full_page_writes is not on';
  if (settings.synchronous_commit === 'off') return 'synchronous_commit is off';
  return undefined;
}

type TransactionLike = Pick<Prisma.TransactionClient, '$executeRaw' | '$queryRaw'>;

/** The first statement of the transaction that issues the right: nothing else issues, and `disarm` waits behind it. */
export async function takeIssueLock(tx: TransactionLike, schema: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey(ISSUE_LOCK_NAME, schema)}::text, 0))`;
}

/**
 * Makes the commit of THIS transaction durable and checks it where it happens: `synchronous_commit` is set to `on` for the
 * transaction, and the settings that cannot be set from a session (`fsync`, `full_page_writes`) are read inside it.
 */
export async function assertDurableCommit(tx: TransactionLike): Promise<void> {
  await tx.$executeRaw`SET LOCAL synchronous_commit TO on`;
  const rows = await tx.$queryRaw<
    { fsync: string; synchronous_commit: string; full_page_writes: string }[]
  >`SELECT current_setting('fsync') AS fsync,
          current_setting('synchronous_commit') AS synchronous_commit,
          current_setting('full_page_writes') AS full_page_writes`;
  const row = rows[0];
  const problem = row === undefined ? 'the settings could not be read' : durabilityProblem(row);
  if (problem !== undefined) {
    throw new DatabaseSessionError('not_durable', `The database is not durable: ${problem}.`);
  }
}

/**
 * The barrier of `disarm`: waits until no transaction that issues the right is in flight (the ISSUE lock is free), so that
 * once the permission is gone and this returns `confirmed`, no right can still be issued by one that read it before. A
 * database that does not answer is `unreachable`, a transaction that does not end is `timeout`: neither is a confirmation.
 */
export async function confirmIssueBarrier(
  url: string,
  timeoutMs = 60_000,
  schemaOverride?: string,
): Promise<'confirmed' | 'unreachable' | 'timeout'> {
  // The installation is the schema the application uses: the same rule as `Database`.
  const schema = schemaOverride ?? URL.parse(url)?.searchParams.get('schema') ?? 'public';
  const key = lockKey(ISSUE_LOCK_NAME, schema);
  const client = new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: SESSION_TIMEOUT_MS,
    statement_timeout: timeoutMs,
  });
  client.on('error', () => undefined);
  try {
    await client.connect();
    await client.query('SELECT pg_advisory_lock(hashtextextended($1::text, 0))', [key]);
    await client.query('SELECT pg_advisory_unlock(hashtextextended($1::text, 0))', [key]);
    return 'confirmed';
  } catch (error) {
    return (error as { code?: string }).code === '57014' ? 'timeout' : 'unreachable';
  } finally {
    await client.end().catch(() => undefined);
  }
}

type RowQuery = (config: pg.QueryArrayConfig) => Promise<pg.QueryArrayResult>;

/** What Prisma's adapter does with a connection it checked out of its pool. */
interface Lease {
  query: RowQuery;
  on(event: string, listener: (...args: never[]) => void): Lease;
  removeListener(event: string, listener: (...args: never[]) => void): Lease;
  release(error?: unknown): void;
}

/** Serves the one connection to one user at a time, in order, and never again once the session is lost. */
class ConnectionGate {
  private tail: Promise<void> = Promise.resolve();
  private waiting = 0;

  constructor(
    private readonly client: pg.Client,
    private readonly isLost: () => boolean,
    private readonly lose: () => void,
  ) {}

  /** True while a statement or a transaction is in progress or queued. */
  get busy(): boolean {
    return this.waiting > 0;
  }

  async acquire(): Promise<Lease> {
    this.waiting += 1;
    const previous = this.tail;
    let free: () => void = () => undefined;
    this.tail = new Promise<void>((resolve) => {
      free = resolve;
    });
    await previous;
    if (this.isLost()) {
      this.waiting -= 1;
      free();
      throw new Error('The session to the database was lost.');
    }
    let released = false;
    const lease: Lease = {
      query: async (config) => {
        try {
          return await this.client.query(config);
        } catch (error) {
          // A query that timed out leaves the connection in a state nobody can name: the session is over.
          if ((error as Error).message === 'Query read timeout') this.lose();
          throw error;
        }
      },
      on: (event, listener) => {
        this.client.on(event as 'error', listener as (...args: unknown[]) => void);
        return lease;
      },
      removeListener: (event, listener) => {
        this.client.removeListener(event, listener as (...args: unknown[]) => void);
        return lease;
      },
      release: (error) => {
        if (released) return;
        released = true;
        // The adapter releases with an error when it could not even begin: that connection is not to be used again.
        if (error !== undefined && error !== null && error !== false) this.lose();
        this.waiting -= 1;
        free();
      },
    };
    return lease;
  }
}

/**
 * A `pg.Pool` of exactly one connection, the one of the session, as Prisma's adapter wants it: it checks out the same
 * connection every time, one user at a time, and never makes another.
 */
function singleConnectionPool(gate: ConnectionGate): pg.Pool {
  const pool = new pg.Pool({ max: 1 });
  pool.on('error', () => undefined);
  pool.connect = (async () =>
    (await gate.acquire()) as unknown as pg.PoolClient) as pg.Pool['connect'];
  pool.query = (async (config: pg.QueryArrayConfig) => {
    const lease = await gate.acquire();
    try {
      return await lease.query(config);
    } finally {
      lease.release();
    }
  }) as unknown as pg.Pool['query'];
  pool.end = () => Promise.resolve();
  return pool;
}

export async function openDatabaseSession(url: string, schema: string): Promise<DatabaseSession> {
  const client = new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: SESSION_TIMEOUT_MS,
    query_timeout: SESSION_TIMEOUT_MS * 6,
    keepAlive: true,
  });
  let lost = false;
  const listeners = new Set<() => void>();
  const lose = (): void => {
    if (lost) return;
    lost = true;
    for (const listener of listeners) listener();
    listeners.clear();
  };
  client.on('error', lose);
  client.on('end', lose);
  try {
    await client.connect();
    const { rows } = await client.query<{
      cluster_id: string;
      pid: number;
      fsync: string;
      synchronous_commit: string;
      full_page_writes: string;
      writer: boolean;
    }>(
      `SELECT (SELECT system_identifier::text FROM pg_catalog.pg_control_system()) AS cluster_id,
              pg_catalog.pg_backend_pid() AS pid,
              pg_catalog.current_setting('fsync') AS fsync,
              pg_catalog.current_setting('synchronous_commit') AS synchronous_commit,
              pg_catalog.current_setting('full_page_writes') AS full_page_writes,
              pg_catalog.pg_try_advisory_lock(pg_catalog.hashtextextended($1::text, 0)) AS writer`,
      [lockKey(WRITER_LOCK_NAME, schema)],
    );
    const row = rows[0];
    if (row === undefined || !/^[0-9]{1,20}$/u.test(row.cluster_id)) {
      throw new DatabaseSessionError('cluster_unreadable', 'The cluster could not be identified.');
    }
    const problem = durabilityProblem(row);
    if (problem !== undefined) {
      throw new DatabaseSessionError('not_durable', `The database is not durable: ${problem}.`);
    }
    const gate = new ConnectionGate(client, () => lost, lose);
    const prisma = new PrismaClient({
      adapter: new PrismaPg(singleConnectionPool(gate), { schema }),
    });
    return {
      clusterId: row.cluster_id,
      schema,
      backendPid: row.pid,
      writer: row.writer,
      client: prisma,
      isLost: () => lost,
      onLost(listener) {
        if (lost) listener();
        else listeners.add(listener);
      },
      async alive() {
        if (lost) return false;
        // A transaction of the issuing path is on this connection: it is the proof the connection is there, and a
        // statement of ours must not land in the middle of it.
        if (gate.busy) return !lost;
        try {
          const lease = await gate.acquire();
          try {
            await lease.query({ text: 'SELECT 1', rowMode: 'array' });
          } finally {
            lease.release();
          }
          return !lost;
        } catch {
          lose();
          return false;
        }
      },
      async close() {
        lose();
        await prisma.$disconnect().catch(() => undefined);
        await client.end().catch(() => undefined);
      },
    };
  } catch (error) {
    lose();
    client.removeAllListeners();
    client.on('error', () => undefined);
    await client.end().catch(() => undefined);
    if (error instanceof DatabaseSessionError) throw error;
    throw new DatabaseSessionError('cluster_unreadable', 'The cluster could not be read.');
  }
}
