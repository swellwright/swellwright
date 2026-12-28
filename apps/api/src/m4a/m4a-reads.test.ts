// The read side of the M4a runs over PostgreSQL (ADR 0057, Delivery PR 5a): who may read a run and its events, through
// the whole application, and what a read shows of runs that the product's orchestration and executor wrote (with the
// emulator of the receiver; every value is synthetic and no host is contacted). A read is one snapshot: a decision that
// commits on another connection between two of its statements is not half seen. These runs are numbered from
// `2 * M4A_SHARED_RUNS` up: the shared contracts take the numbers below `M4A_SHARED_RUNS` and the executor's file the
// next range, and a claim tries the advisory lock of `hashtext(runId)`, which no schema separates.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';

import {
  ApiErrorSchema,
  M4A_SLOT,
  M4aEventPageSchema,
  M4aRunViewSchema,
  type M4aEventPage,
} from '@swellwright/contracts';
import type { Database, Prisma } from '@swellwright/db';
import type { M4aInstallationHold, M4aRunPlanner, M4aSessionRow } from '@swellwright/engine';
import {
  M4A_SHARED_RUNS,
  m4aAuthorityFor,
  m4aCommandBound,
  m4aIds,
  m4aRunIdsOf,
  m4aSessionRow,
} from '@swellwright/engine/testing';
import { m4aRunPlanner, type M4aPlanningFacts, type M4aReceiverPort } from '@swellwright/steps';
import { M4A_EMULATOR_DEFAULTS, createM4aEmulator } from '@swellwright/steps/emulator';

import { AuditService } from '../audit/audit.service.js';
import { PrismaRunStore } from '../engine/prisma-run-store.js';
import {
  type Client,
  type Instance,
  createOwner,
  createUser,
  databaseUrl,
  errorCode,
  forgetLastStep,
  overlapSkip,
  PASSWORD,
  signInAs,
  start,
  stop,
} from '../test-support.js';
import type { M4aInstallation } from './m4a-execution-facts.js';
import { createM4aExecution, m4aResetExecutionForTests } from './m4a-executor.js';
import { M4aReadModel } from './m4a-read-model.js';
import {
  PrismaM4aOrchestrationStore,
  type PrismaM4aOrchestrationOptions,
} from './prisma-m4a-orchestration.js';

const skip = databaseUrl === undefined ? 'no PostgreSQL test database is configured' : false;

const SEC = 1000;
const MIN = 60 * SEC;
const LEASE = 10 * MIN;
const D = M4A_EMULATOR_DEFAULTS;
const T0 = D.startAt;

const OWNER = { id: '0193f5a0-7b3c-7000-8000-0000000002e1', name: 'reads-owner' } as const;
const REQUESTER = { id: '0193f5a0-7b3c-7000-8000-0000000002e2', name: 'reads-operator' } as const;
const OWNER_SESSION = '0193f5a0-7b3c-7000-8000-0000000002f1';
const REQUESTER_SESSION = '0193f5a0-7b3c-7000-8000-0000000002f2';
const EVIDENCE = '0193f5a0-7b3c-7000-8000-0000000025e1';

/** The first run number of this file: past the shared contracts' and the executor's. */
const FIRST_RUN = 2 * M4A_SHARED_RUNS;

function idsOf(n: number) {
  assert.ok(Number.isSafeInteger(n) && n >= 0 && n < M4A_SHARED_RUNS, `run ${String(n)}`);
  return { ids: m4aIds(FIRST_RUN + n), runIds: m4aRunIdsOf(FIRST_RUN + n) };
}

const CONFIG = {
  mode: 'emulator',
  targetAlias: D.targetAlias,
  targetEpoch: D.targetEpoch,
  admissionGeneration: D.admissionGeneration,
  labSetRevision: D.labSetRevision,
  hostPin: D.hostPin,
  accessRevision: D.accessRevision,
  destinationRevision: D.destinationRevision,
  helperDigest: D.helperDigest,
  windowMs: 60 * MIN,
} as const;

const labSet = (): M4aInstallation['labSet'] => ({
  revision: D.labSetRevision,
  member: {
    targetAlias: D.targetAlias,
    targetEpoch: D.targetEpoch,
    hostPin: D.hostPin,
    identity: 'verified',
    tag: 'sw-lab',
    scope: [M4A_SLOT],
  },
});

const installationOf = (): M4aInstallation => ({
  targetAlias: D.targetAlias,
  targetEpoch: D.targetEpoch,
  admissionGeneration: D.admissionGeneration,
  hostPin: D.hostPin,
  accessRevision: D.accessRevision,
  destinationRevision: D.destinationRevision,
  helperDigest: D.helperDigest,
  labSet: labSet(),
  clockUncertaintyMs: 0,
});

const snapshotOf = (): M4aPlanningFacts => ({
  evidenceId: EVIDENCE,
  labSet: labSet(),
  preimage: { slot: 'absent', ownerAttemptId: null, ledger: 'consistent' },
  takenAt: T0 - MIN,
  evidenceExpiresAt: T0 + 45 * MIN,
  clockUncertaintyMs: 0,
});

/** The product's orchestration with the server's planner (the constructor is protected, only a subclass passes one). */
class StandOrchestration extends PrismaM4aOrchestrationStore {
  constructor(database: Database, planner: M4aRunPlanner, options: PrismaM4aOrchestrationOptions) {
    super(database, new AuditService(database), planner, options);
    // Driven as the boundary of the commands drives it: an authority for no command is bound to the write's own.
    return m4aCommandBound(this);
  }

  protected override async assertDurable(tx: Prisma.TransactionClient): Promise<void> {
    const [setting] = await tx.$queryRaw<{ v: string }[]>`SELECT current_setting('fsync') AS v`;
    if (setting?.v === 'on') {
      await super.assertDurable(tx);
    }
  }
}

/** The rows of a session and of its user, as the sign-in would have left them. */
async function putSession(database: Database, row: M4aSessionRow): Promise<void> {
  const client = database.client;
  const epoch = BigInt(row.credentialEpoch);
  const user = {
    username: row.actor.name,
    role: row.role as Prisma.UserCreateInput['role'],
    status: row.userActive ? ('active' as const) : ('disabled' as const),
    credentialEpoch: row.sameEpoch ? epoch : epoch + 1n,
  };
  await client.user.upsert({
    where: { id: row.userId },
    create: { id: row.userId, ...user },
    update: user,
  });
  await client.session.create({
    data: {
      id: row.sessionId,
      userId: row.userId,
      tokenHash: randomBytes(32).toString('hex'),
      stage: row.stage as Prisma.SessionCreateInput['stage'],
      expiresAt: new Date(row.expiresAt),
      absoluteExpiresAt: new Date(row.absoluteExpiresAt),
      elevatedUntil: row.elevatedUntil === null ? null : new Date(row.elevatedUntil),
      sourceBucket: 'test',
      credentialEpoch: epoch,
    },
  });
}

/** The orchestration and the run store over the database of an instance, on the emulator's clock. */
async function standOn(database: Database) {
  const emulator = createM4aEmulator();
  const clock = (): number => emulator.clock.now();
  const evidence = { facts: () => Promise.resolve(snapshotOf()) };
  const planner = m4aRunPlanner(CONFIG, evidence);
  const installation = { current: () => Promise.resolve(installationOf()) };
  const hold: M4aInstallationHold = {
    hold: () => {
      const now = installationOf();
      return Promise.resolve({
        installation: {
          targetAlias: now.targetAlias,
          targetEpoch: now.targetEpoch,
          hostPin: now.hostPin,
          helperDigest: now.helperDigest,
          accessRevision: now.accessRevision,
          destinationRevision: now.destinationRevision,
        },
        release: () => undefined,
      });
    },
  };
  await putSession(database, m4aSessionRow(OWNER_SESSION, OWNER));
  await putSession(database, m4aSessionRow(REQUESTER_SESSION, REQUESTER));
  const options = { clock, installation: hold };
  return {
    emulator,
    clock,
    evidence,
    installation,
    planner,
    database,
    options,
    store: new StandOrchestration(database, planner, options),
    runs: new PrismaRunStore(database.client, { clock }),
  };
}
type Stand = Awaited<ReturnType<typeof standOn>>;

/** Asks for the n-th run as the requester; the plan that the server built. */
async function requested(t: Stand, n: number) {
  const { ids, runIds } = idsOf(n);
  const written = await t.store.requestRun({
    request: { idempotencyKey: ids.key },
    ids: runIds,
    authority: m4aAuthorityFor('request', ids.key, REQUESTER_SESSION, REQUESTER),
  });
  return { ids, plan: written.request.plan };
}

const approval = (n: number, plan: { planHash: string; binding: { envelopeHash: string } }) => {
  const { ids } = idsOf(n);
  return {
    runId: ids.run,
    request: {
      decision: 'approve' as const,
      idempotencyKey: ids.decisionKey,
      planHash: plan.planHash,
      envelopeHash: plan.binding.envelopeHash,
    },
    authority: m4aAuthorityFor('approve', ids.run, OWNER_SESSION, OWNER),
  };
};

/** Every public event of a run, a page of `limit` at a time. */
async function walk(model: M4aReadModel, runId: string, limit: number) {
  const seen: M4aEventPage['events'] = [];
  let next = 0;
  for (let pages = 0; pages < 200; pages += 1) {
    const page = await model.events(runId, { after: next, limit });
    seen.push(...page.events);
    if (!page.hasMore) {
      return seen;
    }
    next = page.nextAfter;
  }
  throw new Error('The pages did not end.');
}

/** How many rows each M4a table and the run events hold: a read changes none of them. */
async function counts(database: Database): Promise<Record<string, number>> {
  const c = database.client;
  return {
    runs: await c.run.count(),
    events: await c.runEvent.count(),
    requests: await c.m4aRequest.count(),
    decisions: await c.m4aDecision.count(),
    attempts: await c.m4aAttempt.count(),
    dispatches: await c.m4aDispatch.count(),
    observations: await c.m4aObservation.count(),
    outcomes: await c.m4aOutcome.count(),
    locks: await c.resourceLock.count(),
    audit: await c.auditEvent.count(),
  };
}

describe('the reads of an M4a run (PostgreSQL)', { skip }, () => {
  let instance: Instance;
  let t: Stand;
  let owner: Client;
  let observer: Client;
  let reads: M4aReadModel;
  let succeeded = '';
  let waiting = '';
  /** A run of the engine that is not an M4a run. */
  const engineRun = '0193f5a0-7b3c-7000-8000-00000002eee1';

  before(async () => {
    instance = await start();
    const { secret } = await createOwner(instance);
    owner = await signInAs(instance, 'owner', secret);
    const o = await createUser(instance, 'viewer', 'observer');
    observer = await signInAs(instance, 'viewer', o.secret);
    t = await standOn(instance.isolated.database);
    reads = new M4aReadModel(t.database, t.clock);

    // An apply to its end through the product's executor, on the emulator.
    const receiver: M4aReceiverPort = {
      ...t.emulator.port,
      dispatchCreate: async (request) => {
        const answer = await t.emulator.port.dispatchCreate(request);
        t.emulator.clock.advance(SEC);
        return answer;
      },
      dispatchRemove: async (request) => {
        const answer = await t.emulator.port.dispatchRemove(request);
        t.emulator.clock.advance(SEC);
        return answer;
      },
    };
    const execution = createM4aExecution({
      receiver,
      store: t.store,
      runs: t.runs,
      installation: t.installation,
      evidence: t.evidence,
      clock: t.clock,
      renewIntervalMs: LEASE / 3,
      heartbeat: false,
    });
    assert.ok(execution !== null);
    try {
      const { ids, plan } = await requested(t, 1);
      t.emulator.clock.advance(MIN);
      await t.store.decide(approval(1, plan));
      t.emulator.clock.advance(MIN);
      const outcome = await execution.tryRunM4a(
        { workerId: 'm4a-reads', leaseMs: LEASE },
        { signal: new AbortController().signal, call: (work) => work() },
      );
      assert.deepEqual(outcome, { kind: 'succeeded', runId: ids.run });
      succeeded = ids.run;
    } finally {
      await execution.close();
      m4aResetExecutionForTests();
    }
    // A run that waits for its approval.
    waiting = (await requested(t, 2)).ids.run;
    await instance.isolated.database.client.run.create({
      data: {
        id: engineRun,
        workflowKey: 'other.workflow.v1',
        params: {},
        plan: {},
        planHash: 'a'.repeat(64),
        risk: 'low',
        createdAt: new Date(T0),
      },
    });
  });

  after(async () => {
    await stop(instance);
  });

  it('shows a run the executor finished as the contract has it, its events numbered without gaps', async () => {
    const view = await reads.run(succeeded);
    assert.equal(view.state, 'succeeded');
    assert.equal(view.mode, 'emulator');
    assert.equal(view.approval?.state, 'approved');
    assert.equal(view.attempt?.outcome, 'succeeded');
    assert.notEqual(view.attempt.dispatchedAt, null);
    assert.notEqual(view.attempt.admission, null);
    assert.equal(view.attempt.guard.state, 'released');
    assert.ok(view.observations.some((seen) => seen.id === view.attempt?.verifiedByObservationId));
    const one = await walk(reads, succeeded, 1);
    assert.deepEqual(
      one.map((event) => event.seq),
      Array.from({ length: one.length }, (_, index) => index + 1),
    );
    assert.deepEqual(await walk(reads, succeeded, 200), one);
    assert.equal(view.latestEventSeq, one.length);
    assert.equal(
      view.approval.reservedEventSeq,
      one.find((event) => event.type === 'm4a.attempt.reserved')?.seq,
    );
    assert.deepEqual(one[0], { ...one[0], type: 'run.created', data: { risk: 'high' } });
    // The engine wrote events of its own (the claim, the steps, the end of the run): none shows, none leaves a hole.
    const stored = await t.database.client.runEvent.count({ where: { runId: succeeded } });
    assert.ok(stored > one.length, `${String(stored)} stored, ${String(one.length)} shown`);
    assert.deepEqual(await reads.events(succeeded, { after: one.length }), {
      events: [],
      nextAfter: one.length,
      hasMore: false,
    });
  });

  it(
    'reads one snapshot: a decision that commits between two of its statements is not seen',
    { skip: overlapSkip },
    async () => {
      const other = await instance.isolated.openActor();
      try {
        const writer = new StandOrchestration(other, t.planner, t.options);
        const { ids, plan } = await requested(t, 3);
        t.emulator.clock.advance(MIN);
        let wrote = 0;
        const racing = new M4aReadModel(t.database, t.clock, {
          between: async () => {
            if (wrote === 0) {
              wrote += 1;
              // Committed on another connection after this read's first statement and before its next ones.
              await writer.decide(approval(3, plan));
            }
          },
        });
        const before = await racing.run(ids.run);
        assert.equal(wrote, 1);
        assert.equal(before.state, 'awaiting_approval');
        assert.equal(before.approval?.state, 'pending');
        assert.equal(before.latestEventSeq, 2);
        const now = await reads.run(ids.run);
        assert.equal(now.state, 'queued');
        assert.equal(now.approval?.state, 'approved');
        assert.equal(now.latestEventSeq, 3);

        // The same for a page: its count and its rows are of one moment.
        const { ids: next, plan: nextPlan } = await requested(t, 4);
        t.emulator.clock.advance(MIN);
        let paged = 0;
        const pager = new M4aReadModel(t.database, t.clock, {
          between: async () => {
            if (paged === 0) {
              paged += 1;
              await writer.decide(approval(4, nextPlan));
            }
          },
        });
        const page = await pager.events(next.run, {});
        assert.deepEqual(
          page.events.map((event) => event.type),
          ['run.created', 'run.request_approval'],
        );
        assert.equal((await reads.events(next.run, {})).events.length, 3);
      } finally {
        await other.close();
      }
    },
  );

  it('lets a session or a token that may read runs read them, and nobody else', async () => {
    const paths = [`/runs/${waiting}`, `/runs/${waiting}/events`];
    const anonymous = instance.client();
    const pending = instance.client();
    await forgetLastStep(instance);
    assert.equal(
      (await pending.post('/auth/login', { username: 'viewer', password: PASSWORD })).status,
      200,
    );
    const minted = async (name: string, permissions: string[]) => {
      const reply = await owner.post('/tokens', { name, permissions });
      assert.equal(reply.status, 201, JSON.stringify(reply.body));
      return { authorization: `Bearer ${(reply.body as { token: string }).token}` };
    };
    const reader = await minted('reader', ['runs:read']);
    // A token of the owner without the grant: the role could read runs, the token may not.
    const stranger = await minted('stranger', ['servers:read']);
    for (const path of paths) {
      assert.equal((await anonymous.get(path)).status, 401, path);
      assert.equal(
        (await pending.get(path)).status,
        401,
        `${path}: a sign-in that is not finished`,
      );
      assert.equal((await owner.get(path)).status, 200, path);
      assert.equal((await observer.get(path)).status, 200, path);
      assert.equal((await anonymous.call('GET', path, undefined, reader)).status, 200, path);
      const refused = await anonymous.call('GET', path, undefined, stranger);
      assert.equal(refused.status, 403, path);
      assert.equal(errorCode(refused), 'forbidden');
      // A Bearer header means a token and only a token: a bad one is not replaced by the session cookie.
      const bad = await owner.call('GET', path, undefined, {
        authorization: 'Bearer sw_not_a_token',
      });
      assert.equal(bad.status, 401, path);
    }
    M4aRunViewSchema.parse((await owner.get(paths[0] ?? '')).body);
    M4aEventPageSchema.parse((await owner.get(paths[1] ?? '')).body);
  });

  it('answers one 404 for an unknown run, a run of the engine and an ID in upper case', async () => {
    const bodies = new Set<string>();
    for (const id of ['0193f5a0-7b3c-7000-8000-00000002dead', engineRun, succeeded.toUpperCase()]) {
      for (const path of [`/runs/${id}`, `/runs/${id}/events`]) {
        const reply = await owner.get(path);
        assert.equal(reply.status, 404, path);
        const { error } = ApiErrorSchema.parse(reply.body);
        bodies.add(JSON.stringify({ ...error, requestId: null }));
      }
    }
    assert.equal(bodies.size, 1, [...bodies].join(' | '));
  });

  it('writes nothing: no record, no event, no lock and no audit entry', async () => {
    const before = await counts(t.database);
    for (const id of [succeeded, waiting]) {
      assert.equal((await owner.get(`/runs/${id}`)).status, 200);
      assert.equal((await owner.get(`/runs/${id}/events?limit=1`)).status, 200);
      await reads.run(id);
      await reads.events(id, {});
    }
    assert.deepEqual(await counts(t.database), before);
  });
});
