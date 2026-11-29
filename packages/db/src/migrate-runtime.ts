import { validBundledInputs } from './bundled-provisioning.js';

export interface MigrationConfig {
  readonly ownerUrl: string;
  readonly runtimeUrl: string;
  readonly ownerRole: string;
  readonly runtimeRole: string;
  readonly database: string;
  readonly schema: string;
  readonly bundledInstallationId?: string;
}

export type MigrationFailure =
  | 'CONFIGURATION'
  | 'JOB_REQUIRED'
  | 'JOB_UNCLEAR'
  | 'OWNER_CONNECTION'
  | 'LOCK_BUSY'
  | 'LOCK_LOST'
  | 'PREFLIGHT'
  | 'MIGRATION'
  | 'RECONCILE'
  | 'RUNTIME_ADMISSION'
  | 'CLEANUP'
  | 'INTERNAL';

export class MigrationError extends Error {
  constructor(readonly code: MigrationFailure) {
    super(code);
  }
}

export function assertMigrationJob(platform: string, pid: number, argc: number): void {
  if (platform !== 'linux' || pid !== 1 || argc !== 2) throw new MigrationError('JOB_REQUIRED');
}

export interface MigrationOwner {
  readonly lost: AbortSignal;
  acquire(): Promise<boolean>;
  assertHeld(): Promise<void>;
  preflight(config: MigrationConfig): Promise<void>;
  begin(): Promise<void>;
  reconcile(config: MigrationConfig): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  close(): Promise<void>;
}

export interface MigrationPorts {
  openOwner(config: MigrationConfig): Promise<MigrationOwner>;
  deploy(config: MigrationConfig, owner: MigrationOwner): Promise<void>;
  admit(config: MigrationConfig): Promise<void>;
}

function endpoint(value: string) {
  const url = new URL(value);
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !/^(?:[a-z0-9][a-z0-9.-]*|\[[a-f0-9:]+\])$/iu.test(url.hostname) ||
    url.hash ||
    !/^\/[^/]+$/u.test(url.pathname) ||
    url.port === '0'
  ) {
    throw new Error();
  }
  const options = new Set<string>();
  for (const name of url.searchParams.keys()) {
    if (!['schema', 'sslmode'].includes(name) || options.has(name)) throw new Error();
    options.add(name);
  }
  // Do not hand an unverified TLS-option translation to the native engine.
  if (url.searchParams.get('sslmode') !== 'disable') throw new Error();
  const role = url.username;
  const database = url.pathname.slice(1);
  const schema = url.searchParams.get('schema') ?? 'public';
  if (
    [role, database, schema].some((name) => !CANONICAL_IDENTIFIER.test(name)) ||
    !url.search
      .slice(1)
      .split('&')
      .every((entry) => entry === 'sslmode=disable' || entry === `schema=${schema}`) ||
    schema.startsWith('pg_') ||
    schema === 'information_schema'
  )
    throw new Error();
  if (url.port === '') url.port = '5432';
  return {
    url: url.href,
    role,
    database,
    schema,
    host: url.hostname.toLowerCase(),
    port: url.port,
  };
}

export function migrationConfig(env: NodeJS.ProcessEnv): MigrationConfig {
  try {
    if (
      !['external', 'bundled'].includes(env['SW_DB_MIGRATION_MODE'] ?? '') ||
      env['SW_DB_RUNTIME_STOPPED'] !== '1' ||
      env['PRISMA_SCHEMA_ENGINE_BINARY'] !== undefined ||
      env['PRISMA_MIGRATION_ENGINE_BINARY'] !== undefined ||
      Object.keys(env).some((key) => key.startsWith('PG') && env[key] !== undefined) ||
      env['NODE_TLS_REJECT_UNAUTHORIZED'] === '0'
    ) {
      throw new Error();
    }
    const owner = endpoint(env['SW_DATABASE_OWNER_URL'] ?? '');
    const runtime = endpoint(env['SW_DATABASE_URL'] ?? '');
    const mode = env['SW_DB_MIGRATION_MODE'];
    const installationId = env['SW_DB_BUNDLED_INSTALLATION_ID'];
    if (
      owner.role === runtime.role ||
      owner.database !== runtime.database ||
      owner.host !== runtime.host ||
      owner.port !== runtime.port ||
      owner.schema !== runtime.schema
    ) {
      throw new Error();
    }
    if (mode === 'bundled') {
      const ownerPassword = decodeURIComponent(new URL(owner.url).password);
      const encodedRuntime = new URL(runtime.url).password;
      const runtimePassword = decodeURIComponent(encodedRuntime);
      if (
        owner.role !== 'sw' ||
        runtime.role !== 'sw_app' ||
        owner.database !== 'swellwright' ||
        owner.schema !== 'public' ||
        installationId === undefined ||
        encodedRuntime !== runtimePassword ||
        !validBundledInputs(installationId, runtimePassword) ||
        ownerPassword.length === 0 ||
        /[^\x20-\x7e]/u.test(ownerPassword) ||
        ownerPassword === runtimePassword
      ) {
        throw new Error();
      }
    }
    return {
      ownerUrl: owner.url,
      runtimeUrl: runtime.url,
      ownerRole: owner.role,
      runtimeRole: runtime.role,
      database: owner.database,
      schema: owner.schema,
      ...(mode === 'bundled' && installationId !== undefined
        ? { bundledInstallationId: installationId }
        : {}),
    };
  } catch {
    throw new MigrationError('CONFIGURATION');
  }
}

export async function coordinateMigration(
  config: MigrationConfig,
  ports: MigrationPorts,
): Promise<void> {
  let stage: MigrationFailure = 'OWNER_CONNECTION';
  let owner: MigrationOwner | undefined;
  let transaction = false;
  let failure: MigrationFailure | undefined;
  try {
    owner = await ports.openOwner(config);
    if (!(await owner.acquire())) throw new MigrationError('LOCK_BUSY');
    stage = 'PREFLIGHT';
    owner.lost.throwIfAborted();
    await owner.preflight(config);
    owner.lost.throwIfAborted();
    stage = 'MIGRATION';
    await ports.deploy(config, owner);
    stage = 'LOCK_LOST';
    owner.lost.throwIfAborted();
    await owner.assertHeld();
    owner.lost.throwIfAborted();
    stage = 'RECONCILE';
    transaction = true;
    await owner.begin();
    owner.lost.throwIfAborted();
    await owner.reconcile(config);
    owner.lost.throwIfAborted();
    await owner.commit();
    transaction = false;
    owner.lost.throwIfAborted();
    stage = 'RUNTIME_ADMISSION';
    await ports.admit(config);
    stage = 'LOCK_LOST';
    await owner.assertHeld();
    owner.lost.throwIfAborted();
  } catch (error) {
    const code = error instanceof MigrationError ? error.code : undefined;
    if (code === 'JOB_UNCLEAR') failure = code;
    else if (owner?.lost.aborted || code === 'LOCK_LOST') failure = 'LOCK_LOST';
    else failure = code === 'LOCK_BUSY' ? code : stage;
    if (transaction) await owner?.rollback().catch(() => undefined);
  } finally {
    try {
      await owner?.close();
    } catch {
      failure ??= 'CLEANUP';
    }
  }
  if (failure !== undefined) throw new MigrationError(failure);
}
const CANONICAL_IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/u;
