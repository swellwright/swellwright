import assert from 'node:assert/strict';

import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  ApiErrorSchema,
  type AuditEvent,
  ServerSecretDestinationListSchema,
  type UserRole,
  TotpConfirmedSchema,
  TotpEnrollmentSchema,
} from '@swellwright/contracts';
import type { Database, Prisma } from '@swellwright/db';
import {
  createApplicationFixture,
  type ApplicationFixture,
  type ApplicationFixtureLogins,
} from '@swellwright/db/testing';

import { toAuditEvent } from './audit/audit.service.js';
import { ACCOUNT_LOCK_NAMESPACE, lockAccount } from './auth/account-lock.js';
import { PasswordHasher } from './auth/password.js';
import { SecretBox } from './auth/secret-box.js';
import { base32Decode, base32Encode, generateTotpSecret, timeStep, totpCode } from './auth/totp.js';
import { type AppOptions } from './app.module.js';
import { createApp } from './bootstrap.js';
import { loadConfig } from './config.js';

/** Helpers shared by the tests that run the whole application against a database of their own. */

export type FixtureMode = { readonly mode: 'off' } | ApplicationFixtureLogins;

export function fixtureMode(env: Record<string, string | undefined>): FixtureMode {
  const ownerUrl = env['SW_TEST_RUNTIME_ACL_DATABASE_URL'];
  const runtimeUrl = env['SW_TEST_RUNTIME_DATABASE_URL'];
  if (ownerUrl || runtimeUrl) {
    if (!ownerUrl || !runtimeUrl || ownerUrl === runtimeUrl) {
      throw new Error(
        'Configure SW_TEST_RUNTIME_ACL_DATABASE_URL and SW_TEST_RUNTIME_DATABASE_URL as distinct test login URLs.',
      );
    }
    return { mode: 'runtime', ownerUrl, runtimeUrl };
  }
  const url = env['SW_TEST_DATABASE_URL'];
  return url ? { mode: 'legacy-owner', url } : { mode: 'off' };
}

const fixture = fixtureMode(process.env);
// Compatibility for test suites that use this only as a skip condition. Never returns the owner
// URL in runtime mode; createApiFixture/openActor select and admit the proper connection.
export const databaseUrl =
  fixture.mode === 'runtime'
    ? fixture.runtimeUrl
    : fixture.mode === 'legacy-owner'
      ? fixture.url
      : undefined;
export const runtimeFixtures = fixture.mode === 'runtime';

export function createApiFixture(): Promise<ApplicationFixture> {
  if (fixture.mode === 'off') {
    throw new Error('No PostgreSQL test database is configured.');
  }
  return createApplicationFixture(fixture);
}
export const SETUP_TOKEN = 'test-setup-token-0123456789';
export const PASSWORD = 'correct horse battery staple';
/** Another valid password, for the tests that change one. */
export const NEW_PASSWORD_FOR_TESTS = 'a different long passphrase';
export const CHEAP = { memory: 256, passes: 1, parallelism: 1 } as const;
/** The vault's Argon2id cost for tests: real parameters would take a quarter of a gibibyte per attempt. */
export const CHEAP_KDF = { memoryKib: 256, passes: 1, parallelism: 1 } as const;
export const AUTH_KEY = Buffer.alloc(32, 1).toString('base64');
/**
 * Every test request comes from 127.0.0.1: the shared budgets of the second factor and the enrollment are raised so a
 * file that signs in many times does not run into them. The sign-in, setup and invitation budgets stay as shipped; the
 * tests of the budgets pass their own policy.
 */
export const TEST_ATTEMPT_POLICY = {
  secondFactor: { limit: 10_000, windowMs: 5 * 60_000 },
  stepUp: { limit: 10_000, windowMs: 5 * 60_000 },
  enrollment: { limit: 10_000, windowMs: 5 * 60_000 },
} as const;

export interface Reply {
  readonly status: number;
  readonly body: unknown;
  readonly headers: Headers;
  readonly setCookie: string[];
}

/** A browser stand-in: keeps the session cookie between calls. */
export class Client {
  cookie: string | undefined;

  constructor(private readonly base: string) {}

  async call(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Reply> {
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const setCookie = res.headers.getSetCookie();
    for (const line of setCookie) {
      const [pair] = line.split(';');
      const [name, value] = (pair ?? '').split('=');
      if (name === 'sw_session') {
        this.cookie = value ? `sw_session=${value}` : undefined;
      }
    }
    const text = await res.text();
    return {
      status: res.status,
      body: text ? (JSON.parse(text) as unknown) : undefined,
      headers: res.headers,
      setCookie,
    };
  }

  get(path: string): Promise<Reply> {
    return this.call('GET', path);
  }

  post(path: string, body?: unknown, headers?: Record<string, string>): Promise<Reply> {
    return this.call('POST', path, body, headers);
  }
}

export const errorCode = (reply: Reply): string => ApiErrorSchema.parse(reply.body).error.code;

/**
 * Approves every secret the access entries of a server name, for the server as it is now (ADR 0051). The client must
 * hold `vault:manage` with a fresh second factor (an owner who has just signed in). Call it after the last change of
 * the address, the port or the pinned keys: each of them asks for the approvals again.
 */
/** Elevates the session of a client again with a fresh code of its authenticator. */
export async function stepUpAgain(
  instance: Instance,
  client: Client,
  authenticator: string,
): Promise<void> {
  await forgetLastStep(instance);
  const reply = await client.post('/auth/step-up', { code: codeFor(authenticator) });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
}

export async function approveDestinations(
  client: Client,
  serverId: string,
  /** Called once when the session needs a fresh second factor; the approval is then tried again. */
  stepUp?: () => Promise<void>,
): Promise<number> {
  const listed = await client.get(`/servers/${serverId}/secret-destinations`);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const list = ServerSecretDestinationListSchema.parse(listed.body);
  if (list.hostKeys.length === 0) {
    // Nothing says which machine an approval would be for: there is nothing to approve yet.
    return 0;
  }
  let approved = 0;
  let steppedUp = false;
  for (const destination of list.destinations) {
    if (destination.state === 'approved') {
      continue;
    }
    const approve = () =>
      client.call(
        'PUT',
        `/servers/${serverId}/secret-destinations/${destination.secret.id}/${destination.purpose}`,
        { expectedRevision: list.sshDestinationRevision },
      );
    let reply = await approve();
    if (reply.status === 403 && stepUp && !steppedUp && errorCode(reply) === 'step_up_required') {
      steppedUp = true;
      await stepUp();
      reply = await approve();
    }
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    approved += 1;
  }
  return approved;
}

/** A code for the current step, or a step further on when the current one was used already. */
export const codeFor = (secret: string, stepsAhead = 0): string =>
  totpCode(base32Decode(secret), timeStep(Date.now()) + stepsAhead);

export interface Instance {
  app: NestExpressApplication;
  base: string;
  isolated: ApplicationFixture;
  client: () => Client;
}

type FixtureAppOptions = Omit<AppOptions, 'database'>;

function assertFixtureEnv(env: Record<string, string>): void {
  if (Object.hasOwn(env, 'SW_DATABASE_URL')) {
    throw new Error('Application test options cannot override the fixture database.');
  }
}

function fixtureApp(
  database: Database,
  env: Record<string, string>,
  extra: FixtureAppOptions,
): Promise<NestExpressApplication> {
  return createApp(
    loadConfig(
      {
        SW_LOG_LEVEL: 'silent',
        NODE_ENV: 'test',
        SW_AUTH_KEY: AUTH_KEY,
        SW_SETUP_TOKEN: SETUP_TOKEN,
        SW_LOCKOUT_ATTEMPTS: '3',
        ...env,
      },
      '0.0.0-test',
    ),
    {
      readinessChecks: [],
      passwordParams: CHEAP,
      vaultKdf: CHEAP_KDF,
      attemptPolicy: TEST_ATTEMPT_POLICY,
      // Only engine tests start the loop.
      engine: { tuning: { autostart: false } },
      ...extra,
      database,
    },
  );
}

async function listenFixture(
  isolated: ApplicationFixture,
  env: Record<string, string>,
  extra: FixtureAppOptions,
): Promise<Instance> {
  let app: NestExpressApplication | undefined;
  try {
    app = await fixtureApp(isolated.database, env, extra);
    await app.listen(0, '127.0.0.1');
    const { port } = app.getHttpServer().address() as { port: number };
    const base = `http://127.0.0.1:${String(port)}/api/v1`;
    return { app, base, isolated, client: () => new Client(base) };
  } catch (error) {
    try {
      await app?.close();
    } finally {
      await isolated.drop();
    }
    throw error;
  }
}

export async function start(
  env: Record<string, string> = {},
  extra: FixtureAppOptions = {},
): Promise<Instance> {
  assertFixtureEnv(env);
  return listenFixture(await createApiFixture(), env, extra);
}

/**
 * Stops the application of an instance and starts another one on the same database: a restart of the server. Sessions,
 * the vault and everything else that is in the database is still there; what lived in memory (the open vault, the pools)
 * is gone, as after a real restart.
 */
export async function restart(
  instance: Instance,
  env: Record<string, string> = {},
  extra: FixtureAppOptions = {},
): Promise<Instance> {
  assertFixtureEnv(env);
  await instance.app.close();
  return listenFixture(
    { ...instance.isolated, database: await instance.isolated.openActor() },
    env,
    extra,
  );
}

/** Starts overlapping application hooks on another test actor without owning the fixture schema. */
export async function joinFixture(
  instance: Instance,
  env: Record<string, string>,
  extra: FixtureAppOptions,
): Promise<NestExpressApplication> {
  assertFixtureEnv(env);
  const database = await instance.isolated.openActor();
  let app: NestExpressApplication | undefined;
  try {
    app = await fixtureApp(database, env, extra);
    await app.init();
    return app;
  } catch (error) {
    await (app?.close() ?? database.close());
    throw error;
  }
}

export async function stop(instance: Instance): Promise<void> {
  try {
    await instance.app.close();
  } finally {
    await instance.isolated.drop();
  }
}

/** Creates the owner and finishes the enrollment. Returns what a later sign-in needs. */
export async function createOwner(
  instance: Instance,
  username = 'owner',
): Promise<{ secret: string; recoveryCodes: string[] }> {
  const client = instance.client();
  const created = await client.post('/setup/owner', {
    setupToken: SETUP_TOKEN,
    username,
    password: PASSWORD,
  });
  assert.equal(created.status, 200);
  const enrollment = TotpEnrollmentSchema.parse((await client.post('/auth/totp/enrollment')).body);
  const confirmed = await client.post('/auth/totp/confirm', { code: codeFor(enrollment.secret) });
  assert.equal(confirmed.status, 200);
  return {
    secret: enrollment.secret,
    recoveryCodes: TotpConfirmedSchema.parse(confirmed.body).recoveryCodes,
  };
}

/** Lets the same authenticator code be used again: a test has no 30-second wait. */
export async function forgetLastStep(instance: Instance): Promise<void> {
  await instance.isolated.database.client.credential.updateMany({ data: { totpLastStep: null } });
}

/**
 * Adds a user with a role, a password and a confirmed authenticator straight in the database, as the
 * future user management will. Returns the authenticator secret for signing in.
 */
export async function createUser(
  instance: Instance,
  username: string,
  role: UserRole,
): Promise<{ id: string; secret: string }> {
  const secret = generateTotpSecret();
  const created = await instance.isolated.database.client.user.create({
    data: { username, role },
  });
  const box = new SecretBox(Buffer.from(AUTH_KEY, 'base64'));
  await instance.isolated.database.client.credential.create({
    data: {
      userId: created.id,
      passwordHash: await new PasswordHasher(CHEAP).hash(PASSWORD),
      totpSecret: new Uint8Array(box.seal(secret, `swellwright:totp:v1:${created.id}`)),
      totpConfirmedAt: new Date(),
    },
  });
  return { id: created.id, secret: base32Encode(secret) };
}

/**
 * Whether the database can run transactions of several connections side by side. The single-connection stand
 * (`SW_TEST_DATABASE_POOL=1`) cannot: the tests of real overlap are left to the PostgreSQL service of the CI.
 */
export const overlapSkip: string | false = !databaseUrl
  ? 'no PostgreSQL test database is configured'
  : process.env['SW_TEST_DATABASE_POOL'] === '1'
    ? 'the stand runs one connection'
    : false;

/**
 * Holds the account lock of a user (ADR 0049) from a connection of its own while `race` starts, waits until `waiters`
 * transactions queue behind it, then runs `inside` under the lock (a change that "commits first") and lets go. Returns
 * what `race` resolved to. A barrier without sleeps: the request is known to be inside its locked section.
 */
export async function raceBehindAccountLock<T>(
  instance: Instance,
  userId: string,
  inside: (tx: Prisma.TransactionClient) => Promise<void>,
  race: () => Promise<T>,
  waiters = 1,
): Promise<T> {
  const barrier = await instance.isolated.openActor(1);
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held: (tx: Prisma.TransactionClient) => void = () => undefined;
  const holding = new Promise<Prisma.TransactionClient>((resolve) => {
    held = resolve;
  });
  try {
    const holder = barrier.client.$transaction(
      async (tx) => {
        await lockAccount(tx, userId);
        held(tx);
        await released;
        await inside(tx);
      },
      { maxWait: 10_000, timeout: 60_000 },
    );
    // The app's pool may have every slot waiting on the lock: inspect from the holder's separate connection.
    const holderTx = await Promise.race([holding, holder.then(() => holding)]);
    const raced = race();
    void raced.catch(() => undefined);
    const deadline = Date.now() + 20_000;
    for (;;) {
      const rows = await holderTx.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted AND objsubid = 2
          AND classid::bigint = ${ACCOUNT_LOCK_NAMESPACE}
          AND objid::bigint = (hashtext(${userId})::bigint & 4294967295)`;
      if (Number(rows[0]?.n ?? 0) >= waiters) {
        break;
      }
      if (Date.now() > deadline) {
        release();
        await holder;
        throw new Error('the raced request never queued behind the account lock');
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    release();
    await holder;
    return await raced;
  } finally {
    release();
    await barrier.close();
  }
}

/** A value that must be there, or a failed test. Keeps later lines free of `?.` that the type no longer needs. */
export function found<T>(value: T | undefined, what: string): T {
  assert.ok(value !== undefined, `${what} was not found`);
  return value;
}

/** Every audit event in the instance's database, oldest first, as the API would show it. */
export async function auditEvents(instance: Instance): Promise<AuditEvent[]> {
  const rows = await instance.isolated.database.client.auditEvent.findMany({
    orderBy: { seq: 'asc' },
  });
  return rows.map(toAuditEvent);
}

/** Takes an invitation through the password and the authenticator, as the invitee would. */
export async function acceptInvitation(
  instance: Instance,
  token: string,
  password: string,
): Promise<{ client: Client; secret: string }> {
  const client = instance.client();
  const accepted = await client.post('/auth/invitations/accept', { token, password });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  const enrollment = TotpEnrollmentSchema.parse((await client.post('/auth/totp/enrollment')).body);
  const confirmed = await client.post('/auth/totp/confirm', { code: codeFor(enrollment.secret) });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  return { client, secret: enrollment.secret };
}

/** A client signed in as the user: password, then an authenticator code. */
export async function signInAs(
  instance: Instance,
  username: string,
  secret: string,
  password = PASSWORD,
): Promise<Client> {
  await forgetLastStep(instance);
  const client = instance.client();
  const login = await client.post('/auth/login', { username, password });
  assert.equal(login.status, 200);
  const done = await client.post('/auth/totp', { code: codeFor(secret) });
  assert.equal(done.status, 200);
  return client;
}
