import 'reflect-metadata';

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { type EnrollmentStagePlanBody } from '@swellwright/contracts';
import { confirmIssueBarrier, Database, type DatabaseSession } from '@swellwright/db';
import { createIsolatedDatabase, type IsolatedDatabase } from '@swellwright/db/testing';

import { AuditService } from '../../audit/audit.service.js';
import { runControl } from './control-cli.js';
import { makePermission } from './arm-policy.js';
import { makeDesignation, readDesignation, readLedger, StageInterlock } from './interlock.js';
import {
  ADDRESS,
  arm,
  designate,
  type Control,
  makeControl,
  SERVER_ID,
  SLOT,
} from './stage-fixtures.js';
import { dispatchedInDatabaseOf, EnrollmentStageStore, knownDispatchesOf } from './stage-store.js';

/**
 * The right to one send against a real PostgreSQL, with independent sessions. Each test has a schema of its own, and the
 * locks of a session are the locks of its schema, so the tests of one file and of other files never meet.
 */
const url = process.env['SW_TEST_DATABASE_URL'];
const skip = url ? false : 'requires a PostgreSQL test database';

const ACTOR = { id: randomUUID(), name: 'Owner' };
const META = { ip: '127.0.0.1', requestId: 'stage-test' };
const FINGERPRINT = `SHA256:${'A'.repeat(43)}`;
const BOOT_ID = '2f6c9e0a-1b2c-4d3e-8f4a-5b6c7d8e9f01';
const INSTALL_ID = 'host-1';
const LONG_AGO = () => new Date(Date.now() - 3_600_000);

const cleanups: (() => Promise<void>)[] = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined);
});

const PROBES = {
  // A directory of a temporary location is not a mounted, read-only, durable one: the checks of these have their own tests.
  operatorDirWritable: () => Promise.resolve(false),
  directoryDurability: () => Promise.resolve(undefined),
};

interface Inventory {
  readonly serverId: string;
  readonly accessId: string;
  readonly secretId: string;
}

interface MutableClock {
  at: number;
  uncertaintyMs: number | null;
  now: () => number;
}

interface World {
  readonly isolated: IsolatedDatabase;
  readonly control: Control;
  readonly session: DatabaseSession;
  readonly interlock: StageInterlock;
  readonly store: EnrollmentStageStore;
  readonly audit: AuditService;
  readonly clock: MutableClock;
  readonly failAudit: Set<string>;
  /** Another store on a connection pool of its own to the same schema: an independent session (never the writer). */
  another(): Promise<EnrollmentStageStore>;
  inventory(serverId?: string): Promise<Inventory>;
  preflight(options?: {
    serverId?: string;
    accessId?: string;
    result?: { outcome: string; verdict: string | null };
  }): Promise<string>;
  plan(change?: Partial<EnrollmentStagePlanBody>): Promise<{ planId: string; planHash: string }>;
  reserve(
    plan: { planId: string; planHash: string },
    change?: { requestId?: string; address?: string },
  ): ReturnType<EnrollmentStageStore['reserve']>;
  readyInput(): {
    installId: string;
    bootId: string;
    uptimeMs: number;
    receivedAt: string;
    clockUncertaintyMs: number;
  };
  ready(attemptId: string): ReturnType<EnrollmentStageStore['recordReady']>;
  dispatch(
    attemptId: string,
    store?: EnrollmentStageStore,
    elapsed?: () => number,
  ): ReturnType<EnrollmentStageStore['chooseDispatch']>;
  count(table: string): Promise<number>;
  audited(action: string): Promise<number>;
  ledger(): Promise<number>;
  /** A statement on a connection of the test's pool, none of which is the dedicated session's: another process's view. */
  query<T>(text: string, ...params: unknown[]): Promise<T[]>;
}

async function world(
  options: {
    armed?: boolean;
    control?: Control;
    hooks?: { beforeLedgerAppend?: () => Promise<void> };
    /** The URL the dedicated session connects with, for a test that stands a proxy between it and the server. */
    sessionUrl?: (original: string) => string;
  } = {},
): Promise<World> {
  assert.ok(url);
  const isolated = await createIsolatedDatabase(url);
  cleanups.push(() => isolated.drop());
  const control = options.control ?? (await makeControl());
  if (options.control === undefined) {
    cleanups.push(control.cleanup);
    await designate(control);
  }
  let sessionDatabase = isolated.database;
  if (options.sessionUrl !== undefined) {
    sessionDatabase = new Database({
      url: options.sessionUrl(url),
      schema: isolated.schema,
      poolSize: 2,
    });
    cleanups.push(() => sessionDatabase.close());
  }
  const session = await sessionDatabase.openSession();
  cleanups.push(() => session.close());
  assert.equal(session.writer, true);
  const interlock = await StageInterlock.start({
    operatorDir: control.operatorDir,
    ledgerDir: control.ledgerDir,
    session,
    knownDispatches: knownDispatchesOf(isolated.database),
    dispatchedInDatabase: dispatchedInDatabaseOf(isolated.database),
    probes: PROBES,
    ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
  });
  if (options.armed !== false) assert.equal(await arm(control, interlock.launchId), 0);
  const realAudit = new AuditService(isolated.database);
  const failAudit = new Set<string>();
  const audit = {
    recordSequenced: (
      input: Parameters<AuditService['recordSequenced']>[0],
      tx: Parameters<AuditService['recordSequenced']>[1],
    ) => {
      if (failAudit.has(input.action)) return Promise.reject(new Error('the audit store is down'));
      return realAudit.recordSequenced(input, tx);
    },
  } as unknown as AuditService;
  const base = Date.now();
  const clock: MutableClock = {
    at: base,
    uncertaintyMs: 100,
    now() {
      return this.at;
    },
  };
  const store = new EnrollmentStageStore(isolated.database, audit, interlock, clock);
  // Raw SQL through a connection of the pool, as an independent reader of what the tables hold.
  const sql = isolated.database.client;
  const count = async (table: string): Promise<number> =>
    (
      await sql.$queryRawUnsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM "${isolated.schema}"."${table}"`,
      )
    )[0]?.n ?? 0;
  const self: World = {
    isolated,
    control,
    session,
    interlock,
    store,
    audit: realAudit,
    clock,
    failAudit,
    another() {
      const other = new Database({ url, schema: isolated.schema, poolSize: 3 });
      cleanups.push(() => other.close());
      return Promise.resolve(new EnrollmentStageStore(other, audit, interlock, clock));
    },
    async inventory(serverId = SERVER_ID) {
      // The inventory the preflight looked at: a server with its pinned key, an access entry and the secret it names. All of
      // it older than any preflight made after, as a real one is.
      if (
        (await sql.server.findUnique({ where: { id: serverId }, select: { id: true } })) === null
      ) {
        await sql.server.create({
          data: {
            id: serverId,
            name: `srv-${serverId.slice(0, 8)}`,
            address: ADDRESS,
            createdAt: LONG_AGO(),
            updatedAt: LONG_AGO(),
          },
        });
      }
      if (
        (await sql.serverHostKey.findFirst({
          where: { serverId, fingerprintSha256: FINGERPRINT },
          select: { id: true },
        })) === null
      ) {
        await sql.serverHostKey.create({
          data: { serverId, algorithm: 'ssh-ed25519', fingerprintSha256: FINGERPRINT },
        });
      }
      const secret = await sql.secret.create({
        data: {
          name: `secret-${randomUUID()}`,
          type: 'ssh_password',
          ciphertext: Buffer.from('x'),
          wrappedDek: Buffer.from('x'),
          createdAt: LONG_AGO(),
          updatedAt: LONG_AGO(),
          valueChangedAt: LONG_AGO(),
        },
      });
      const access = await sql.serverAccess.create({
        data: {
          serverId,
          method: 'password',
          username: 'root',
          secretId: secret.id,
          createdAt: LONG_AGO(),
          updatedAt: LONG_AGO(),
        },
      });
      return { serverId, accessId: access.id, secretId: secret.id };
    },
    async preflight(options = {}) {
      const serverId = options.serverId ?? SERVER_ID;
      const accessId = options.accessId ?? (await self.inventory(serverId)).accessId;
      const result = options.result ?? { outcome: 'checked', verdict: 'ready' };
      const id = randomUUID();
      // Both instants come from the clock of this process, as the preflight of the product writes them and as the access
      // entry and the secret are written. The column defaults are the clock of the database, which may differ by seconds.
      await sql.$executeRawUnsafe(
        `INSERT INTO "${isolated.schema}".enrollment_preflight_attempts
           (id, request_id, server_id, access_id, destination_revision, fingerprint_sha256, script_sha256,
            requested_by_id, audit_seq, requested_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 1, $5, $6, $7::uuid, 1, $8::timestamptz)`,
        id,
        randomUUID(),
        serverId,
        accessId,
        FINGERPRINT,
        'a'.repeat(64),
        randomUUID(),
        new Date().toISOString(),
      );
      await sql.$executeRawUnsafe(
        `INSERT INTO "${isolated.schema}".enrollment_preflight_results
           (attempt_id, duration_ms, outcome, verdict, report, login_error, audit_seq, finished_at)
         VALUES ($1::uuid, 10, $2::varchar, $3::varchar,
                 CASE WHEN $2::varchar = 'checked' THEN '{}'::jsonb END,
                 CASE WHEN $2::varchar = 'login_failed' THEN 'rejected' END, 1, $4::timestamptz)`,
        id,
        result.outcome,
        result.verdict,
        new Date().toISOString(),
      );
      return id;
    },
    async plan(change = {}) {
      const serverId = change.serverId ?? SERVER_ID;
      const accessId = change.accessId ?? (await self.inventory(serverId)).accessId;
      const access = await sql.serverAccess.findUnique({
        where: { id: accessId },
        select: { secretId: true, secret: { select: { version: true } } },
      });
      const preflightAttemptId =
        change.preflightAttemptId ?? (await self.preflight({ accessId, serverId }));
      // The evidence is what the preflight stored: its ID and the instant it finished, on a clock bounded as this one is.
      const finished = await sql.enrollmentPreflightResult.findUnique({
        where: { attemptId: preflightAttemptId },
        select: { finishedAt: true },
      });
      const body: EnrollmentStagePlanBody = {
        serverId,
        accessId,
        destinationRevision: 1,
        fingerprintSha256: FINGERPRINT,
        secretId: access?.secretId ?? randomUUID(),
        secretRevision: access?.secret.version ?? 1,
        preflightAttemptId,
        artifactVersion: '1.3.0',
        artifactSha256: 'c'.repeat(64),
        window: {
          notBefore: new Date(clock.at - 60_000).toISOString(),
          notAfter: new Date(clock.at + 30 * 60_000).toISOString(),
        },
        evidence: [
          {
            kind: 'preflight',
            id: preflightAttemptId,
            observedAt: (finished?.finishedAt ?? new Date(clock.at - 60_000)).toISOString(),
            clockUncertaintyMs: 100,
          },
        ],
        policy: {
          version: 1,
          installLimitMs: 600_000,
          marginMs: 30_000,
          evidenceMaxAgeMs: 600_000,
        },
        hostFacts: {
          installId: INSTALL_ID,
          bootId: BOOT_ID,
          parent: '/opt',
          filesystem: 'ext4',
          nameAbsent: true,
        },
        ...change,
      };
      const made = await store.createPlan(ACTOR, body, META);
      return { planId: made.planId, planHash: made.planHash };
    },
    reserve(plan, change = {}) {
      return store.reserve(
        ACTOR,
        {
          planId: plan.planId,
          planHash: plan.planHash,
          requestId: change.requestId ?? randomUUID(),
          confirmSelfApproval: true,
          address: change.address ?? ADDRESS,
        },
        META,
      );
    },
    readyInput() {
      return {
        installId: INSTALL_ID,
        bootId: BOOT_ID,
        uptimeMs: 60_000,
        receivedAt: new Date(clock.at).toISOString(),
        clockUncertaintyMs: 100,
      };
    },
    ready(attemptId) {
      // The program answers after the person decided: strictly later on the clock.
      clock.at = base + 500;
      return store.recordReady(ACTOR, attemptId, self.readyInput(), META);
    },
    dispatch(attemptId, on = store, elapsed = () => 1_000) {
      // One second after READY on the clock and on the stopwatch the caller passes: the clock did not jump.
      clock.at = base + 1_500;
      return on.chooseDispatch(
        ACTOR,
        attemptId,
        { elapsedSinceReadyMs: elapsed, channelBootId: BOOT_ID },
        META,
      );
    },
    count,
    async audited(action) {
      return (
        (
          await sql.$queryRawUnsafe<{ n: number }[]>(
            `SELECT count(*)::int AS n FROM "${isolated.schema}".audit_events WHERE action = $1`,
            action,
          )
        )[0]?.n ?? 0
      );
    },
    async ledger() {
      const ledger = await readLedger(control.ledgerDir);
      assert.ok(ledger.ok);
      return ledger.entries.length;
    },
    query<T>(text: string, ...params: unknown[]) {
      return sql.$queryRawUnsafe<T[]>(text, ...params);
    },
  };
  return self;
}

const refusal = (code: string) => ({ refusal: code });
const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

describe('the right to one send', { skip, timeout: 300_000 }, () => {
  it('keeps a plan immutable and one per canonical body', async () => {
    const w = await world();
    const first = await w.plan();
    const again = await w.store.createPlan(ACTOR, await bodyOf(w, first), META);
    assert.deepEqual({ planId: again.planId, planHash: again.planHash }, first);
    assert.equal(again.created, false);
    assert.equal(await w.count('enrollment_stage_plans'), 1);
    assert.equal(await w.audited('enrollment.stage.planned'), 1);
    // Another fact is another plan; the first is untouched.
    const second = await w.plan({ artifactVersion: '1.3.1' });
    assert.notEqual(second.planHash, first.planHash);
    assert.equal(await w.count('enrollment_stage_plans'), 2);
    // A plan names a preflight that exists and a body that is complete.
    await assert.rejects(w.plan({ preflightAttemptId: randomUUID() }), refusal('plan_unknown'));
    await assert.rejects(
      w.store.createPlan(ACTOR, { serverId: SERVER_ID }, META),
      refusal('plan_unknown'),
    );
    assert.equal(await w.count('enrollment_stage_plans'), 2);
  });

  it('replays the same request, refuses the same ID with another body, and records the self-approval', async () => {
    const w = await world();
    const plan = await w.plan();
    const requestId = randomUUID();
    const first = await w.reserve(plan, { requestId });
    assert.equal(first.epoch, 1);
    assert.equal(first.replay, false);
    const again = await w.reserve(plan, { requestId });
    assert.deepEqual(again, { ...first, replay: true });
    assert.equal(await w.count('enrollment_stage_attempts'), 1);
    assert.equal(await w.count('enrollment_stage_events'), 1);
    assert.equal(await w.audited('enrollment.stage.reserved'), 1);
    // The same ID with a body that differs in any field is not the same request.
    const other = await w.plan({ artifactVersion: '9.9.9' });
    await assert.rejects(w.reserve(other, { requestId }), refusal('request_mismatch'));
    await assert.rejects(
      w.store.reserve(
        ACTOR,
        {
          planId: plan.planId,
          planHash: plan.planHash,
          requestId,
          confirmSelfApproval: true,
          address: 'x.example.invalid',
        },
        META,
      ),
      refusal('request_mismatch'),
    );
    assert.equal(await w.count('enrollment_stage_attempts'), 1);
    const row = await w.isolated.database.client.enrollmentStageAttempt.findUniqueOrThrow({
      where: { id: first.attemptId },
    });
    assert.equal(row.selfApproved, true);
    assert.equal(row.requestedById, row.approvedById);
    assert.equal(row.slot, SLOT);
    assert.equal(await w.store.state(first.attemptId), 'reserved');
  });

  it('writes a plan only on a preflight that found the machine ready and read exactly this machine', async () => {
    const w = await world();
    const { accessId } = await w.inventory();
    const ok = async (preflightAttemptId: string, change: Partial<EnrollmentStagePlanBody> = {}) =>
      w.plan({ accessId, preflightAttemptId, ...change });
    const blocked = await w.preflight({
      accessId,
      result: { outcome: 'checked', verdict: 'blocked' },
    });
    await assert.rejects(ok(blocked), { detail: ['preflight_not_ready'] });
    const failed = await w.preflight({
      accessId,
      result: { outcome: 'login_failed', verdict: null },
    });
    await assert.rejects(ok(failed), { detail: ['preflight_not_ready'] });
    const good = await w.preflight({ accessId });
    await assert.rejects(ok(good, { accessId: randomUUID() }), { detail: ['preflight_mismatch'] });
    await assert.rejects(ok(good, { destinationRevision: 2 }), { detail: ['preflight_mismatch'] });
    await assert.rejects(ok(good, { fingerprintSha256: `SHA256:${'E'.repeat(43)}` }), {
      detail: ['preflight_mismatch'],
    });
    await assert.rejects(ok(good, { serverId: randomUUID() }), { detail: ['preflight_mismatch'] });
    assert.equal(await w.count('enrollment_stage_plans'), 0);
    await ok(good);
    assert.equal(await w.count('enrollment_stage_plans'), 1);
  });

  it('takes the freshness and the binding of a plan from what the preflight stored, not from what the caller wrote', async () => {
    const w = await world();
    const sql = w.isolated.database.client;
    const { accessId, secretId } = await w.inventory();
    const preflightAttemptId = await w.preflight({ accessId });
    const stored = await sql.enrollmentPreflightResult.findUniqueOrThrow({
      where: { attemptId: preflightAttemptId },
    });
    const evidence = (change: object) => [
      {
        kind: 'preflight' as const,
        id: preflightAttemptId,
        observedAt: stored.finishedAt.toISOString(),
        clockUncertaintyMs: 100,
        ...change,
      },
    ];
    const make = (change: Partial<EnrollmentStagePlanBody>) =>
      w.plan({ accessId, preflightAttemptId, ...change });
    // A fresher instant than the preflight's own, another evidence ID, a better clock than this one has: none is the stored fact.
    await assert.rejects(
      make({ evidence: evidence({ observedAt: new Date(w.clock.at).toISOString() }) }),
      { detail: ['evidence_not_stored'] },
    );
    await assert.rejects(make({ evidence: evidence({ id: randomUUID() }) }), {
      detail: ['evidence_not_stored'],
    });
    await assert.rejects(make({ evidence: evidence({ clockUncertaintyMs: 1 }) }), {
      detail: ['evidence_clock_bound'],
    });
    // A preflight older than the policy allows is stale, whatever the caller says its age is.
    w.clock.at = stored.finishedAt.getTime() + 600_001;
    await assert.rejects(make({ evidence: evidence({}) }), { detail: ['preflight_stale'] });
    w.clock.at = Date.now();
    // The secret changed after the preflight began, or the entry now names another secret: the plan names what was NOT read.
    await sql.secret.update({
      where: { id: secretId },
      data: { valueChangedAt: new Date(Date.now() + 60_000) },
    });
    await assert.rejects(make({}), { detail: ['secret_changed'] });
    await sql.secret.update({ where: { id: secretId }, data: { valueChangedAt: LONG_AGO() } });
    const other = await sql.secret.create({
      data: {
        name: `secret-${randomUUID()}`,
        type: 'ssh_password',
        ciphertext: Buffer.from('y'),
        wrappedDek: Buffer.from('y'),
        valueChangedAt: LONG_AGO(),
      },
    });
    await sql.serverAccess.update({ where: { id: accessId }, data: { secretId: other.id } });
    await assert.rejects(make({}), { detail: ['secret_changed'] });
    assert.equal(await w.count('enrollment_stage_plans'), 0);
    // Put back as it was, and the entry is not newer than the preflight any more only if it is not touched: it was.
    await sql.serverAccess.update({
      where: { id: accessId },
      data: { secretId, updatedAt: LONG_AGO() },
    });
    await make({});
    assert.equal(await w.count('enrollment_stage_plans'), 1);
  });

  it('refuses a plan that is unknown, altered, expired or of a machine that was not designated', async () => {
    const w = await world();
    const plan = await w.plan();
    await assert.rejects(
      w.reserve({ planId: randomUUID(), planHash: plan.planHash }),
      refusal('plan_unknown'),
    );
    await assert.rejects(
      w.reserve({ ...plan, planHash: 'f'.repeat(64) }),
      refusal('plan_hash_mismatch'),
    );
    await assert.rejects(
      w.reserve(plan, { address: 'not-designated.example.invalid' }),
      refusal('target_not_designated'),
    );
    const stranger = await w.plan({ serverId: randomUUID() });
    await assert.rejects(w.reserve(stranger), refusal('target_not_designated'));
    const expired = await w.plan({
      window: {
        notBefore: new Date(w.clock.at - 120_000).toISOString(),
        notAfter: new Date(w.clock.at - 60_000).toISOString(),
      },
    });
    await assert.rejects(w.reserve(expired), refusal('plan_expired'));
    assert.equal(await w.count('enrollment_stage_attempts'), 0);
    assert.equal(await w.count('enrollment_stage_targets'), 0);
    assert.equal(await w.audited('enrollment.stage.reserved'), 0);
  });

  it('refuses a plan whose binding changed between the plan and the reservation, and between the reservation and the send', async () => {
    const w = await world();
    const sql = w.isolated.database.client;
    const plan = await w.plan();
    const row = await sql.enrollmentStagePlan.findUniqueOrThrow({ where: { id: plan.planId } });
    // The pinned key was taken away.
    await sql.serverHostKey.deleteMany({ where: { serverId: SERVER_ID } });
    await assert.rejects(w.reserve(plan), { detail: ['pin_changed'] });
    await sql.serverHostKey.create({
      data: { serverId: SERVER_ID, algorithm: 'ssh-ed25519', fingerprintSha256: FINGERPRINT },
    });
    // The destination moved on.
    await sql.server.update({ where: { id: SERVER_ID }, data: { sshDestinationRevision: 2 } });
    await assert.rejects(w.reserve(plan), { detail: ['destination_changed'] });
    await sql.server.update({ where: { id: SERVER_ID }, data: { sshDestinationRevision: 1 } });
    const { attemptId } = await w.reserve(plan);
    await w.ready(attemptId);
    // The secret was replaced after the reservation: the send is refused, nothing is written.
    await sql.secret.update({ where: { id: row.secretId }, data: { version: { increment: 1 } } });
    await assert.rejects(w.dispatch(attemptId), { detail: ['secret_changed'] });
    assert.equal(await w.ledger(), 0);
    assert.equal(await w.store.state(attemptId), 'ready');
  });

  it('refuses with an unknown clock bound and with no designation at all', async () => {
    const unknown = await world();
    const plan = await unknown.plan();
    unknown.clock.uncertaintyMs = null;
    await assert.rejects(unknown.reserve(plan), {
      refusal: 'deadline_refused',
      detail: ['clock_bound_unknown'],
    });
    const w = await world();
    const second = await w.plan();
    await unlink(join(w.control.operatorDir, 'designation.json'));
    await assert.rejects(w.reserve(second), {
      refusal: 'target_not_designated',
      detail: ['designation_missing'],
    });
  });

  it('gives one of many independent sessions the guard of a target, whatever the request IDs', async () => {
    const w = await world();
    const plan = await w.plan();
    const stores = await Promise.all(Array.from({ length: 6 }, () => w.another()));
    const results = await Promise.allSettled(
      stores.map((store) =>
        store.reserve(
          ACTOR,
          {
            planId: plan.planId,
            planHash: plan.planHash,
            requestId: randomUUID(),
            confirmSelfApproval: true,
            address: ADDRESS,
          },
          META,
        ),
      ),
    );
    assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
    for (const result of results) {
      if (result.status === 'rejected')
        assert.equal((result.reason as { refusal: string }).refusal, 'guard_held');
    }
    assert.equal(await w.count('enrollment_stage_attempts'), 1);
    assert.equal(await w.audited('enrollment.stage.reserved'), 1);
  });

  it('holds the guard across generations and aliases, and releases it only by abandoning', async () => {
    const w = await world();
    const plan = await w.plan();
    const first = await w.reserve(plan);
    // A new generation and a new alias of the same machine meet the same guard.
    await designate(w.control, 2);
    await assert.rejects(w.reserve(plan), refusal('guard_held'));
    // Abandoning writes the choice, the release and the audit event together, and replays.
    assert.deepEqual(await w.store.abandon(ACTOR, first.attemptId, 'refused before send', META), {
      replay: false,
    });
    assert.deepEqual(await w.store.abandon(ACTOR, first.attemptId, 'refused before send', META), {
      replay: true,
    });
    assert.equal(await w.count('enrollment_stage_releases'), 1);
    assert.equal(await w.audited('enrollment.stage.abandoned'), 1);
    assert.equal(await w.store.state(first.attemptId), 'refused_before_send');
    // The next epoch of the target, in the new generation, follows the release.
    const next = await w.reserve(plan);
    assert.equal(next.epoch, 2);
    const row = await w.isolated.database.client.enrollmentStageAttempt.findUniqueOrThrow({
      where: { id: next.attemptId },
    });
    assert.equal(row.generation, 2);
    assert.equal(row.prevEpoch, 1);
    assert.equal(await w.count('enrollment_stage_targets'), 2);
    await w.store.abandon(ACTOR, next.attemptId, 'again', META);
  });

  it('keeps one slot for the installation: a machine under another slot is refused, however the designation got there', async () => {
    const w = await world();
    const plan = await w.plan();
    // The command refuses a new slot (its own test); written by hand past it, the designation of another slot is not served:
    // the same machine under a new name and another inventory ID would be a second guard, and a second right.
    const otherServer = randomUUID();
    await writeFile(
      join(w.control.operatorDir, 'designation.json'),
      JSON.stringify(
        makeDesignation({
          slot: 'other-vps',
          generation: 1,
          serverIds: [otherServer, SERVER_ID],
          addresses: [ADDRESS],
        }),
      ),
    );
    await assert.rejects(w.reserve(plan), {
      refusal: 'target_not_designated',
      detail: ['slot_pin_mismatch'],
    });
    assert.equal(await w.count('enrollment_stage_attempts'), 0);
    assert.equal(await w.count('enrollment_stage_targets'), 0);
    const status = await w.interlock.status();
    assert.ok(!status.armed && status.reasons.includes('slot_pin_mismatch'));
  });

  it('fixes the deadline once at READY, to the boot and the installation the plan read, and never replaces it', async () => {
    const w = await world();
    const plan = await w.plan();
    const { attemptId } = await w.reserve(plan);
    await assert.rejects(w.dispatch(attemptId), refusal('attempt_not_ready'));
    // The program answers for another boot, or another installation, than the plan read: not a READY of this plan.
    await assert.rejects(
      w.store.recordReady(
        ACTOR,
        attemptId,
        { ...w.readyInput(), bootId: '3f6c9e0a-1b2c-4d3e-8f4a-5b6c7d8e9f02' },
        META,
      ),
      { refusal: 'deadline_refused', detail: ['boot_id_mismatch'] },
    );
    await assert.rejects(
      w.store.recordReady(ACTOR, attemptId, { ...w.readyInput(), installId: 'host-2' }, META),
      { refusal: 'deadline_refused', detail: ['install_id_mismatch'] },
    );
    assert.equal(await w.count('enrollment_stage_events'), 1);
    const first = await w.ready(attemptId);
    assert.equal(first.replay, false);
    assert.ok(first.deadline.bootDeadlineMs > 60_000);
    assert.deepEqual(await w.ready(attemptId), { deadline: first.deadline, replay: true });
    await assert.rejects(
      w.store.recordReady(ACTOR, attemptId, { ...w.readyInput(), uptimeMs: 61_000 }, META),
      refusal('ready_recorded'),
    );
    assert.equal(await w.count('enrollment_stage_events'), 2);
    assert.equal(await w.audited('enrollment.stage.ready'), 1);
    assert.equal(await w.store.state(attemptId), 'ready');
    // Once ready, abandoning is still a choice that can be made, and a READY after a choice is refused.
    await w.store.abandon(ACTOR, attemptId, 'changed my mind', META);
    await assert.rejects(
      w.store.recordReady(ACTOR, attemptId, { ...w.readyInput(), uptimeMs: 62_000 }, META),
      refusal('ready_recorded'),
    );
  });

  it('refuses a READY that arrives after the window or with an unreadable reading, and writes nothing', async () => {
    const w = await world();
    const plan = await w.plan();
    const { attemptId } = await w.reserve(plan);
    const good = w.readyInput();
    for (const input of [
      { ...good, bootId: 'not-a-boot' },
      { ...good, uptimeMs: -1 },
      { ...good, receivedAt: 'later' },
      { ...good, clockUncertaintyMs: null },
      { ...good, installId: '' },
    ]) {
      await assert.rejects(
        w.store.recordReady(ACTOR, attemptId, input, META),
        refusal('deadline_refused'),
      );
    }
    // Received after the end of the window.
    await assert.rejects(
      w.store.recordReady(
        ACTOR,
        attemptId,
        { ...good, uptimeMs: 1, receivedAt: new Date(w.clock.at + 31 * 60_000).toISOString() },
        META,
      ),
      refusal('deadline_refused'),
    );
    assert.equal(await w.count('enrollment_stage_events'), 1);
  });

  it('grants the one choice to one winner, writes the ledger before it, and never again', async () => {
    const w = await world();
    const { attemptId } = await w.reserve(await w.plan());
    await w.ready(attemptId);
    const granted = await w.dispatch(attemptId);
    assert.equal(granted.attemptId, attemptId);
    assert.equal(await w.store.state(attemptId), 'dispatch_committed');
    assert.equal(await w.ledger(), 1);
    assert.equal(await w.audited('enrollment.stage.dispatch_committed'), 1);
    const ledger = await readLedger(w.control.ledgerDir);
    assert.ok(ledger.ok);
    assert.equal(ledger.entries[0]?.attemptId, attemptId);
    // No second choice, no abandon, no new reservation of the target: a send may have happened.
    await assert.rejects(w.dispatch(attemptId), refusal('attempt_has_choice'));
    await assert.rejects(
      w.store.abandon(ACTOR, attemptId, 'no', META),
      refusal('attempt_has_choice'),
    );
    await assert.rejects(w.reserve(await w.plan()), refusal('target_quarantined'));
    assert.equal(await w.ledger(), 1);
    assert.equal(await w.count('enrollment_stage_releases'), 0);
    // A lost outcome is recorded, once, and the guard stays.
    assert.deepEqual(await w.store.markLost(ACTOR, attemptId, 'connection lost after GO', META), {
      replay: false,
    });
    assert.deepEqual(await w.store.markLost(ACTOR, attemptId, 'connection lost after GO', META), {
      replay: true,
    });
    assert.equal(await w.store.state(attemptId), 'lost');
    await assert.rejects(w.reserve(await w.plan()), refusal('target_quarantined'));
    assert.equal(await w.audited('enrollment.stage.lost'), 1);
  });

  it('lets exactly one of many callers win the dispatch, and writes one ledger line', async () => {
    const w = await world();
    const { attemptId } = await w.reserve(await w.plan());
    await w.ready(attemptId);
    // The right is issued on the one session of the interlock, whatever store asks: the callers queue on its connection.
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => w.dispatch(attemptId)),
    );
    assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
    for (const result of results) {
      if (result.status === 'rejected')
        assert.equal((result.reason as { refusal: string }).refusal, 'attempt_has_choice');
    }
    assert.equal(await w.ledger(), 1);
    assert.equal(await w.audited('enrollment.stage.dispatch_committed'), 1);
    assert.equal(await w.count('enrollment_stage_events'), 3);
  });

  it('lets one of a dispatch and an abandon win, and the ledger agrees with the winner', async () => {
    for (let round = 0; round < 4; round += 1) {
      const w = await world();
      const { attemptId } = await w.reserve(await w.plan());
      await w.ready(attemptId);
      const other = await w.another();
      const [dispatch, abandon] = await Promise.allSettled([
        w.dispatch(attemptId),
        other.abandon(ACTOR, attemptId, 'race', META),
      ]);
      assert.equal([dispatch, abandon].filter(({ status }) => status === 'fulfilled').length, 1);
      const state = await w.store.state(attemptId);
      if (dispatch.status === 'fulfilled') {
        assert.equal(state, 'dispatch_committed');
        assert.equal(await w.ledger(), 1);
        assert.equal(await w.count('enrollment_stage_releases'), 0);
      } else {
        assert.equal(state, 'refused_before_send');
        assert.equal(await w.ledger(), 0);
        assert.equal(await w.count('enrollment_stage_releases'), 1);
      }
    }
  });

  it('grants nothing, and leaves no record, while the interlock is disarmed', async () => {
    const w = await world({ armed: false });
    const { attemptId } = await w.reserve(await w.plan());
    await w.ready(attemptId);
    await assert.rejects(w.dispatch(attemptId), {
      refusal: 'interlock_disarmed',
      reasons: ['permission_absent'],
    });
    assert.equal(await w.store.state(attemptId), 'ready');
    assert.equal(await w.audited('enrollment.stage.dispatch_committed'), 0);
    assert.equal(await w.count('enrollment_stage_events'), 2);
    assert.equal(await w.ledger(), 0);
    // Armed for this launch, it works, and the earlier refusal changed nothing.
    assert.equal(await arm(w.control, w.interlock.launchId), 0);
    await w.dispatch(attemptId);
    assert.equal(await w.ledger(), 1);
  });

  it('issues on the dedicated session itself, holding the issue lock, while the possible send is being made durable', async () => {
    let entered: () => void = () => undefined;
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const w = await world({
      hooks: {
        beforeLedgerAppend: async () => {
          entered();
          await held;
        },
      },
    });
    const { attemptId } = await w.reserve(await w.plan());
    await w.ready(attemptId);
    const pending = w.dispatch(attemptId);
    await inside;
    // Paused inside the window of the ledger write: the transaction is on the session's own backend and holds the issue lock.
    const rows = await w.query<{ state: string }>(
      'SELECT state FROM pg_stat_activity WHERE pid = $1::int',
      w.session.backendPid,
    );
    assert.equal(rows[0]?.state, 'idle in transaction');
    const locks = await w.query<{ pid: number }>(
      "SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid = $1::int",
      w.session.backendPid,
    );
    assert.ok(locks.length >= 2, 'the writer lock and the issue lock are held by the session');
    assert.equal(await w.ledger(), 0);
    release();
    await pending;
    assert.equal(await w.ledger(), 1);
  });

  it('makes `disarm` wait for a transaction that is writing the ledger, and withholds the right it was about to issue', async () => {
    let entered: () => void = () => undefined;
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const w = await world({
      hooks: {
        beforeLedgerAppend: async () => {
          entered();
          await held;
        },
      },
    });
    const { attemptId } = await w.reserve(await w.plan());
    await w.ready(attemptId);
    const pending = w.dispatch(attemptId);
    const settled = pending.then(
      () => 'granted',
      (error: unknown) => (error as { refusal?: string }).refusal ?? 'error',
    );
    await inside;
    // `disarm` as the operator runs it: the permission goes first, then the barrier on the issue lock.
    assert.ok(url);
    const schema = w.isolated.schema;
    let disarmed = false;
    const disarm = runControl(
      ['disarm', '--operator-dir', w.control.operatorDir],
      { SW_DATABASE_URL: url },
      { out: () => undefined },
      { confirmBarrier: (given) => confirmIssueBarrier(given, 30_000, schema) },
    ).then((code) => {
      disarmed = true;
      return code;
    });
    await sleep(700);
    // The transaction is still in the window: the operator has no confirmation yet.
    assert.equal(disarmed, false);
    release();
    assert.equal(await settled, 'interlock_disarmed');
    assert.equal(await disarm, 0);
    // The record that a send may have happened stays, and so does the guard: the right is withheld, not undone.
    assert.equal(await w.ledger(), 1);
    assert.equal(await w.store.state(attemptId), 'dispatch_committed');
    await assert.rejects(w.reserve(await w.plan()), refusal('target_quarantined'));
  });

  it('withholds the right when the permission is withdrawn while the answer of the COMMIT is on its way', async () => {
    assert.ok(url);
    const target = new URL(url);
    const slow = await lossyProxy(Number(target.port || 5432), target.hostname);
    cleanups.push(() => slow.close());
    const w = await world({
      sessionUrl: (original) => {
        const through = new URL(original);
        through.hostname = '127.0.0.1';
        through.port = String(slow.port);
        return through.href;
      },
    });
    const { attemptId } = await w.reserve(await w.plan());
    await w.ready(attemptId);
    slow.holdNextCommitAnswer();
    const pending = w.dispatch(attemptId).then(
      () => 'granted',
      (error: unknown) => (error as { refusal?: string }).refusal ?? 'error',
    );
    await slow.commitSeen();
    // The commit is on the server and the answer is held back. `disarm` finishes completely in that window.
    const schema = w.isolated.schema;
    const code = await runControl(
      ['disarm', '--operator-dir', w.control.operatorDir],
      { SW_DATABASE_URL: url },
      { out: () => undefined },
      { confirmBarrier: (given) => confirmIssueBarrier(given, 30_000, schema) },
    );
    assert.equal(code, 0);
    slow.releaseAnswer();
    assert.equal(await pending, 'interlock_disarmed');
    assert.equal(await w.store.state(attemptId), 'dispatch_committed');
    assert.equal(await w.ledger(), 1);
  });

  it('samples both clocks only after its locks are held, not before the caller waited for them', async () => {
    const w = await world();
    const { attemptId } = await w.reserve(await w.plan());
    await w.ready(attemptId);
    // Another process holds the lock of the attempt for a while: the deciding transaction waits for it.
    let letGo: () => void = () => undefined;
    const holding = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    let locked: () => void = () => undefined;
    const lockTaken = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const blocker = w.isolated.database.client.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`enrollment-stage-attempt:${attemptId}`}::text, 0))`;
      locked();
      await holding;
    });
    await lockTaken;
    const samples: { clock?: number; elapsed?: number } = {};
    const realNow = w.clock.now.bind(w.clock);
    w.clock.now = () => {
      samples.clock = Date.now();
      return realNow();
    };
    const pending = w.dispatch(attemptId, w.store, () => {
      samples.elapsed = Date.now();
      return 1_000;
    });
    await sleep(500);
    assert.equal(Object.keys(samples).length, 0);
    const released = Date.now();
    letGo();
    await blocker;
    await pending;
    assert.ok((samples.clock ?? 0) >= released);
    assert.ok((samples.elapsed ?? 0) >= released);
  });

  it('refuses the send, even after a new permission, when a name of the designation was taken away since the approval', async () => {
    const w = await world({ armed: false });
    // The approval is made under a designation of two names.
    await designate(w.control, 1, { addresses: [ADDRESS, 'alias.example.invalid'] });
    assert.equal(await arm(w.control, w.interlock.launchId), 0);
    const { attemptId } = await w.reserve(await w.plan());
    await w.ready(attemptId);
    // An alias is taken away: the address of the attempt is still named, and the whole of the designation is not the same.
    await designate(w.control, 1, { addresses: [ADDRESS] });
    await assert.rejects(w.dispatch(attemptId), refusal('designation_changed'));
    // An operator who arms again does not bring the old approval back.
    assert.equal(await arm(w.control, w.interlock.launchId), 0);
    await assert.rejects(w.dispatch(attemptId), refusal('designation_changed'));
    assert.equal(await w.ledger(), 0);
    assert.equal(await w.store.state(attemptId), 'ready');
    assert.equal(await w.audited('enrollment.stage.dispatch_committed'), 0);
  });

  it('refuses a READY of another launch, even with a new permission, and writes nothing', async () => {
    const w = await world();
    const { attemptId } = await w.reserve(await w.plan());
    await w.ready(attemptId);
    // The application restarts: a new session, a new launch, the same control and database.
    await w.session.close();
    const session = await w.isolated.database.openSession();
    cleanups.push(() => session.close());
    const restarted = await StageInterlock.start({
      operatorDir: w.control.operatorDir,
      ledgerDir: w.control.ledgerDir,
      session,
      knownDispatches: knownDispatchesOf(w.isolated.database),
      dispatchedInDatabase: dispatchedInDatabaseOf(w.isolated.database),
      probes: PROBES,
    });
    assert.equal(await arm(w.control, restarted.launchId), 0);
    const store = new EnrollmentStageStore(w.isolated.database, w.audit, restarted, w.clock);
    await assert.rejects(w.dispatch(attemptId, store), refusal('ready_other_launch'));
    assert.equal(await w.ledger(), 0);
    // A READY of this launch is another matter: it is the answer of the program the new launch is talking to.
    assert.equal(await w.store.state(attemptId), 'ready');
  });

  it('does not let a second writer issue, and a lost session cannot be reopened by the same interlock', async () => {
    const w = await world();
    const { attemptId } = await w.reserve(await w.plan());
    await w.ready(attemptId);
    const second = await w.isolated.database.openSession();
    cleanups.push(() => second.close());
    assert.equal(second.writer, false);
    const other = await StageInterlock.start({
      operatorDir: w.control.operatorDir,
      ledgerDir: w.control.ledgerDir,
      session: second,
      knownDispatches: knownDispatchesOf(w.isolated.database),
      probes: PROBES,
    });
    assert.equal(await arm(w.control, other.launchId), 1);
    const status = await other.status();
    assert.ok(!status.armed && status.reasons.includes('second_instance'));
    // Not the writer of this installation: nothing is written to the ledger by it, whatever it is asked.
    await assert.rejects(
      other.recordPossibleSend({
        attemptId,
        planHash: 'a'.repeat(64),
        slot: SLOT,
        generation: 1,
        designationDigest: 'a'.repeat(64),
      }),
      { refusal: 'interlock_disarmed', reasons: ['second_instance', 'permission_other_launch'] },
    );
    const store = new EnrollmentStageStore(w.isolated.database, w.audit, other, w.clock);
    await assert.rejects(w.dispatch(attemptId, store));
    assert.equal(await w.ledger(), 0);
  });

  it('loses the right when the dedicated session to PostgreSQL ends, by a real loss of the connection', async () => {
    const w = await world();
    const { attemptId } = await w.reserve(await w.plan());
    await w.ready(attemptId);
    assert.equal((await w.interlock.status()).armed, true);
    const lost = new Promise<void>((resolve) => {
      w.session.onLost(() => {
        resolve();
      });
    });
    // The session is ended from the server's side by an independent session: a genuine loss of the connection.
    await w.query('SELECT pg_terminate_backend($1::int)', w.session.backendPid);
    await lost;
    const status = await w.interlock.status();
    assert.ok(!status.armed && status.reasons.includes('database_session_lost'));
    // No grant, and nothing left behind by the refusal.
    await assert.rejects(w.dispatch(attemptId));
    assert.equal(await w.store.state(attemptId), 'ready');
    assert.equal(await w.ledger(), 0);
    assert.equal(await w.audited('enrollment.stage.dispatch_committed'), 0);
    // Nothing brings it back: not a new permission, not time.
    await w.interlock.publish();
    assert.equal(await arm(w.control, w.interlock.launchId), 1);
    await assert.rejects(w.dispatch(attemptId));
  });

  it('writes no transition when the audit store fails (strict audit), for every transition', async () => {
    const w = await world();
    const plan = await w.plan();
    w.failAudit.add('enrollment.stage.reserved');
    await assert.rejects(w.reserve(plan), /audit store is down/u);
    assert.equal(await w.count('enrollment_stage_attempts'), 0);
    assert.equal(await w.count('enrollment_stage_targets'), 0);
    assert.equal(await w.count('enrollment_stage_events'), 0);
    w.failAudit.clear();
    const { attemptId } = await w.reserve(plan);
    w.failAudit.add('enrollment.stage.ready');
    await assert.rejects(w.ready(attemptId), /audit store is down/u);
    assert.equal(await w.store.state(attemptId), 'reserved');
    w.failAudit.clear();
    await w.ready(attemptId);
    w.failAudit.add('enrollment.stage.dispatch_committed');
    await assert.rejects(w.dispatch(attemptId), /audit store is down/u);
    assert.equal(await w.store.state(attemptId), 'ready');
    // The ledger was not written for a send that was not granted.
    assert.equal(await w.ledger(), 0);
    w.failAudit.clear();
    w.failAudit.add('enrollment.stage.abandoned');
    await assert.rejects(w.store.abandon(ACTOR, attemptId, 'x', META), /audit store is down/u);
    assert.equal(await w.count('enrollment_stage_releases'), 0);
    assert.equal(await w.store.state(attemptId), 'ready');
    w.failAudit.clear();
    await w.dispatch(attemptId);
    w.failAudit.add('enrollment.stage.lost');
    await assert.rejects(w.store.markLost(ACTOR, attemptId, 'x', META), /audit store is down/u);
    assert.equal(await w.store.state(attemptId), 'dispatch_committed');
    w.failAudit.clear();
    w.failAudit.add('enrollment.stage.planned');
    await assert.rejects(w.plan({ artifactVersion: '2.0.0' }), /audit store is down/u);
  });

  it('reads, and does not repeat or grant, when the answer of the COMMIT is lost (a real loss of the connection)', async () => {
    for (const mode of ['after', 'before'] as const) {
      assert.ok(url);
      const target = new URL(url);
      const lossy = await lossyProxy(Number(target.port || 5432), target.hostname);
      cleanups.push(() => lossy.close());
      // The session of the interlock itself is the one that goes through the proxy: it is the connection the commit is on.
      const w = await world({
        sessionUrl: (original) => {
          const through = new URL(original);
          through.hostname = '127.0.0.1';
          through.port = String(lossy.port);
          return through.href;
        },
      });
      const { attemptId } = await w.reserve(await w.plan());
      await w.ready(attemptId);
      lossy.dropNextCommit(mode);
      await assert.rejects(w.dispatch(attemptId), refusal('outcome_unknown'));
      assert.ok(lossy.commits() >= 1, 'the COMMIT went through the proxy');
      // The possible send is on the disk of the host either way: written before the commit.
      assert.equal(await w.ledger(), 1);
      // The session was lost with the connection: nothing is armed any more, whatever happened to the row.
      await new Promise<void>((resolve) => {
        w.session.onLost(resolve);
      });
      const status = await w.interlock.status();
      assert.ok(!status.armed && status.reasons.includes('database_session_lost'));
      if (mode === 'after') {
        // The server did commit; the caller was not told. It is read, and it is not a grant to anybody.
        assert.equal(await w.store.state(attemptId), 'dispatch_committed');
      } else {
        // The server never saw the commit: no dispatch exists, yet the ledger says one may have: the host is quarantined
        // from sending until a person has looked (the same state a restore leaves).
        assert.equal(await w.store.state(attemptId), 'ready');
      }
      // Either way the attempt may have sent: it is not released as one that did not.
      await assert.rejects(
        w.store.abandon(ACTOR, attemptId, 'give up', META),
        refusal(mode === 'after' ? 'attempt_has_choice' : 'outcome_unknown'),
      );
      assert.equal(await w.count('enrollment_stage_releases'), 0);
      assert.equal(await w.ledger(), 1);
    }
  });

  it('refuses everything that touches the guard while the ledger is missing, empty or unreadable', async () => {
    for (const damage of [
      (dir: string) => rm(join(dir, 'ledger.jsonl')),
      (dir: string) => writeFile(join(dir, 'ledger.jsonl'), ''),
      (dir: string) => writeFile(join(dir, 'ledger.jsonl'), 'torn'),
      (dir: string) => rm(dir, { recursive: true }),
    ]) {
      const w = await world();
      const plan = await w.plan();
      const { attemptId } = await w.reserve(plan);
      await w.ready(attemptId);
      await damage(w.control.ledgerDir);
      // No send, no new reservation, and no release of a guard on the strength of a record that cannot be read.
      await assert.rejects(w.dispatch(attemptId), refusal('interlock_disarmed'));
      await assert.rejects(w.reserve(plan), refusal('ledger_not_ready'));
      await assert.rejects(
        w.store.abandon(ACTOR, attemptId, 'x', META),
        refusal('ledger_not_ready'),
      );
      assert.equal(await w.count('enrollment_stage_releases'), 0);
      assert.equal(await w.store.state(attemptId), 'ready');
      assert.equal(await w.audited('enrollment.stage.abandoned'), 0);
    }
  });

  it('is disarmed after a restore into an earlier or empty database, however the permission looks', async () => {
    const w = await world();
    const { attemptId } = await w.reserve(await w.plan());
    await w.ready(attemptId);
    await w.dispatch(attemptId);
    assert.equal(await w.ledger(), 1);
    // A logical restore into a new cluster, as far as one process can show it: a database of its own that never knew this
    // dispatch, while the ledger of the host did not go back. The old writer is gone, as it is when a stack is restored.
    await w.session.close();
    const restored = await world({ control: w.control, armed: false });
    // A new launch: the old permission does not name it. Even once an operator has armed it, the ledger disagrees.
    assert.equal((await restored.interlock.status()).armed, false);
    // The application says why it is disarmed, and the command writes no permission over a reason a permission does not cure.
    await restored.interlock.publish();
    assert.equal(await arm(w.control, restored.interlock.launchId), 1);
    // A permission written by hand does not arm it either: the ledger and the database are compared whatever the file says.
    const designation = await readDesignation(w.control.operatorDir);
    assert.ok(designation.ok);
    await writeFile(
      join(w.control.operatorDir, 'permission.json'),
      JSON.stringify(
        makePermission({
          launchId: restored.interlock.launchId,
          generation: designation.value.generation,
          clusterId: restored.interlock.clusterId,
          slot: designation.value.slot,
          designationDigest: designation.value.digest,
          grantedAt: new Date().toISOString(),
        }),
      ),
    );
    const status = await restored.interlock.status();
    assert.ok(!status.armed && status.reasons.includes('ledger_database_mismatch'));
    // The target is quarantined for any new reservation, though this database has no attempt at all.
    await assert.rejects(restored.reserve(await restored.plan()), refusal('target_quarantined'));
    assert.equal(await restored.count('enrollment_stage_attempts'), 0);
    await assert.rejects(
      restored.interlock.recordPossibleSend({
        attemptId: randomUUID(),
        planHash: 'a'.repeat(64),
        slot: SLOT,
        generation: 1,
        designationDigest: 'a'.repeat(64),
      }),
      refusal('interlock_disarmed'),
    );
    assert.equal(await w.ledger(), 1);
  });
});

async function bodyOf(w: World, plan: { planId: string }): Promise<EnrollmentStagePlanBody> {
  const row = await w.isolated.database.client.enrollmentStagePlan.findUniqueOrThrow({
    where: { id: plan.planId },
  });
  return {
    serverId: row.serverId,
    accessId: row.accessId,
    destinationRevision: row.destinationRevision,
    fingerprintSha256: row.fingerprintSha256,
    secretId: row.secretId,
    secretRevision: row.secretRevision,
    preflightAttemptId: row.preflightAttemptId,
    artifactVersion: row.artifactVersion,
    artifactSha256: row.artifactSha256,
    window: {
      notBefore: row.windowNotBefore.toISOString(),
      notAfter: row.windowNotAfter.toISOString(),
    },
    evidence: row.evidence as EnrollmentStagePlanBody['evidence'],
    policy: row.policy as EnrollmentStagePlanBody['policy'],
    hostFacts: row.hostFacts as EnrollmentStagePlanBody['hostFacts'],
  };
}

/**
 * A TCP proxy to PostgreSQL that, on the one COMMIT it is told to, loses the connection: `after` hands the COMMIT to the server
 * and drops the connection before its answer reaches the client (the commit happened, the caller was not told); `before` drops
 * the connection without handing the COMMIT over (it did not happen). `holdNextCommitAnswer` hands the COMMIT over and keeps the
 * server's answer back until `releaseAnswer`: the commit is done and its acknowledgement is on its way.
 */
async function lossyProxy(port: number, host: string) {
  let mode: 'after' | 'before' | 'hold' | undefined;
  let commits = 0;
  let held = false;
  let seen: () => void = () => undefined;
  const seenCommit = new Promise<void>((resolve) => {
    seen = resolve;
  });
  const pendingAnswers: (() => void)[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    const upstream = net.connect(port, host);
    sockets.add(client);
    sockets.add(upstream);
    let dropAnswer = false;
    client.on('data', (chunk: Buffer) => {
      const isCommit = chunk[0] === 0x51 && chunk.subarray(5, 11).toString('latin1') === 'COMMIT';
      if (isCommit) {
        commits += 1;
        if (mode === 'before') {
          mode = undefined;
          client.destroy();
          upstream.destroy();
          return;
        }
        if (mode === 'after') {
          mode = undefined;
          dropAnswer = true;
        }
        if (mode === 'hold') {
          mode = undefined;
          held = true;
          seen();
        }
      }
      upstream.write(chunk);
    });
    upstream.on('data', (chunk: Buffer) => {
      if (dropAnswer) {
        client.destroy();
        upstream.destroy();
        return;
      }
      if (held) {
        pendingAnswers.push(() => client.write(chunk));
        return;
      }
      client.write(chunk);
    });
    for (const socket of [client, upstream]) {
      socket.on('error', () => undefined);
      socket.on('close', () => {
        client.destroy();
        upstream.destroy();
        sockets.delete(client);
        sockets.delete(upstream);
      });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    dropNextCommit(next: 'after' | 'before') {
      mode = next;
    },
    holdNextCommitAnswer() {
      mode = 'hold';
    },
    commitSeen: () => seenCommit,
    releaseAnswer() {
      held = false;
      for (const send of pendingAnswers.splice(0)) send();
    },
    commits: () => commits,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => {
          resolve();
        });
      }),
  };
}
