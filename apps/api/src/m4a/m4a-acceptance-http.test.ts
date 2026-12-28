// The independent acceptance of M4a over HTTP (ADR 0057, Delivery slice 7): the whole path through the real boundaries
// that exist, against the emulator of the receiver. A person signs in, asks for a run, approves it with a fresh step-up
// (`POST /runs/m4a`, `POST /runs/{id}/decisions`), the product's executor carries it out on the emulator, the person reads
// it (`GET /runs/{id}`, `GET /runs/{id}/events?after=`), asks for its rollback (`POST /runs/{id}/rollback`), approves
// that, the executor carries it out, and the person reads both runs again. The commands are carried out by the test
// composition of the commands (`m4a-commands.test.support.ts`); the product binds the disabled port, which
// `m4a-commands-pg.test.ts` holds. Every test counts the changes the receiver made to the slot.
//
// PostgreSQL only: the application authenticates every request against its database. Every value is synthetic and no
// host is contacted. The idempotency keys of this file are numbered from `4 * M4A_SHARED_RUNS + 0x800` up, inside the
// range of the acceptance tests and apart from the other files of M4a.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import {
  M4A_SLOT,
  M4aEventPageSchema,
  M4aRunViewSchema,
  type M4aEvent,
  type M4aRunView,
} from '@swellwright/contracts';
import type { Database, Prisma } from '@swellwright/db';
import type { M4aInstallationHold, M4aRunPlanner } from '@swellwright/engine';
import { m4aIssueAuthority } from '@swellwright/engine/m4a-authority-issuer';
import { M4A_SHARED_RUNS, m4aIds } from '@swellwright/engine/testing';
import { m4aRunPlanner, type M4aPlanningFacts } from '@swellwright/steps';
import { M4A_EMULATOR_DEFAULTS, createM4aEmulator } from '@swellwright/steps/emulator';

import { AuditService } from '../audit/audit.service.js';
import { PrismaRunStore } from '../engine/prisma-run-store.js';
import {
  type Client,
  type Instance,
  createOwner,
  databaseUrl,
  signInAs,
  start,
  stepUpAgain,
  stop,
} from '../test-support.js';
import { m4aTestCommands } from './m4a-commands.test.support.js';
import type { M4aInstallation } from './m4a-execution-facts.js';
import { createM4aExecution, m4aResetExecutionForTests } from './m4a-executor.js';
import type { M4aCommandPort } from './m4a-http-commands.js';
import {
  PrismaM4aOrchestrationStore,
  type PrismaM4aOrchestrationOptions,
} from './prisma-m4a-orchestration.js';

const skip = databaseUrl === undefined ? 'no PostgreSQL test database is configured' : false;

const SEC = 1000;
const MIN = 60 * SEC;
const D = M4A_EMULATOR_DEFAULTS;
const T0 = D.startAt;
const EVIDENCE = '0193f5a0-7b3c-7000-8000-0000000007a2';
/**
 * The target epoch of this file's installation, used by no other test file: the lock of a physical slot is named by
 * its epoch and slot (`m4aSlotLockName`), and advisory locks are shared by the whole database, so a file of its own
 * epoch never waits for, or is mistaken for, a test of another file on the same database.
 */
const EPOCH = 72;

/** The n-th idempotency key of this file. */
const keyOf = (n: number): string => {
  assert.ok(Number.isSafeInteger(n) && n >= 0 && n < 0x800, `key ${String(n)}`);
  return m4aIds(4 * M4A_SHARED_RUNS + 0x800 + n).key;
};

const labSet = (): M4aInstallation['labSet'] => ({
  revision: D.labSetRevision,
  member: {
    targetAlias: D.targetAlias,
    targetEpoch: EPOCH,
    hostPin: D.hostPin,
    identity: 'verified',
    tag: 'sw-lab',
    scope: [M4A_SLOT],
  },
});

const installationOf = (): M4aInstallation => ({
  targetAlias: D.targetAlias,
  targetEpoch: EPOCH,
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

class StandOrchestration extends PrismaM4aOrchestrationStore {
  constructor(database: Database, planner: M4aRunPlanner, options: PrismaM4aOrchestrationOptions) {
    super(database, new AuditService(database), planner, options);
  }

  protected override async assertDurable(tx: Prisma.TransactionClient): Promise<void> {
    const [setting] = await tx.$queryRaw<{ v: string }[]>`SELECT current_setting('fsync') AS v`;
    if (setting?.v === 'on') {
      await super.assertDurable(tx);
    }
  }
}

/** The orchestration, the executor's composition and the port of the commands over the database of an instance. */
function standOn(database: Database) {
  const emulator = createM4aEmulator({ targetEpoch: EPOCH });
  // The receiver is the emulator's own (frozen) port: a wrapped copy would be no trusted revoker, and a revocation
  // through it would stay pending (`receiver_unavailable`). The sends are counted at the receiver instead (`sendsOf`).
  const receiver = emulator.port;
  const clock = (): number => emulator.clock.now();
  const snapshot = { value: snapshotOf() };
  const evidence = { facts: () => Promise.resolve(structuredClone(snapshot.value)) };
  const planner = m4aRunPlanner(
    {
      mode: 'emulator',
      targetAlias: D.targetAlias,
      targetEpoch: EPOCH,
      admissionGeneration: D.admissionGeneration,
      labSetRevision: D.labSetRevision,
      hostPin: D.hostPin,
      accessRevision: D.accessRevision,
      destinationRevision: D.destinationRevision,
      helperDigest: D.helperDigest,
      windowMs: 60 * MIN,
    },
    evidence,
  );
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
  const store = new StandOrchestration(database, planner, { clock, installation: hold });
  const runs = new PrismaRunStore(database.client, { clock });
  const execution = createM4aExecution({
    receiver,
    store,
    runs,
    installation,
    evidence,
    clock,
    renewIntervalMs: 3 * MIN,
    heartbeat: false,
  });
  assert.ok(execution !== null);
  const commands = m4aTestCommands({
    store,
    advanceRevoke: (runId) => execution.advanceRevoke(runId),
  });
  return { emulator, clock, store, execution, commands, snapshot };
}

/**
 * What was sent for an attempt (or for any, without one), counted apart from what it changed: the deliveries that
 * reached the receiver (its journal records each one as it takes it, a refused one included) and those still waiting
 * for it in the transport. A send that never left has neither.
 */
function sendsOf(
  t: { readonly emulator: ReturnType<typeof createM4aEmulator> },
  attemptId?: string,
) {
  const ours = (id: string | null): boolean => attemptId === undefined || id === attemptId;
  return {
    delivered: t.emulator
      .journal()
      .filter((entry) => entry.event === 'delivered' && ours(entry.attemptId)).length,
    waiting: t.emulator.pending().filter((queued) => ours(queued.attemptId)).length,
  };
}
type Stand = ReturnType<typeof standOn>;

interface Booted {
  readonly instance: Instance;
  readonly t: Stand;
  readonly owner: Client;
  readonly ownerSecret: string;
}

async function boot(): Promise<Booted> {
  const holder: { t?: Stand } = {};
  const port: M4aCommandPort = {
    execute: (command) => {
      assert.ok(holder.t !== undefined);
      return holder.t.commands.execute(command);
    },
  };
  const instance = await start(
    {},
    {
      engine: { tuning: { autostart: false }, m4aCommands: port },
      clock: () => holder.t?.clock() ?? T0,
    },
  );
  const { secret: ownerSecret } = await createOwner(instance);
  const owner = await signInAs(instance, 'owner', ownerSecret);
  holder.t = standOn(instance.isolated.database);
  return { instance, t: holder.t, owner, ownerSecret };
}

async function shut(booted: Booted | undefined): Promise<void> {
  try {
    await booted?.t.execution.close();
  } finally {
    m4aResetExecutionForTests();
    if (booted !== undefined) {
      await stop(booted.instance);
    }
  }
}

/** The view of a run, read over HTTP. */
async function viewOf(client: Client, runId: string): Promise<M4aRunView> {
  const reply = await client.get(`/runs/${runId}`);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  return M4aRunViewSchema.parse(reply.body);
}

/** Every public event of a run, read over HTTP page by page from the start, checked for gaps. */
async function eventsOf(client: Client, runId: string, limit = 3): Promise<M4aEvent[]> {
  const events: M4aEvent[] = [];
  let after = 0;
  for (let page = 0; page < 100; page += 1) {
    const reply = await client.get(
      `/runs/${runId}/events?after=${String(after)}&limit=${String(limit)}`,
    );
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    const read = M4aEventPageSchema.parse(reply.body);
    events.push(...read.events);
    if (!read.hasMore) {
      assert.equal(read.nextAfter, events.at(-1)?.seq ?? after);
      break;
    }
    after = read.nextAfter;
  }
  assert.deepEqual(
    events.map((event) => event.seq),
    Array.from({ length: events.length }, (_, index) => index + 1),
  );
  return events;
}

/** The kinds of the events, keeping the order, only those named. */
const kinds = (events: readonly M4aEvent[], named: readonly string[]): string[] =>
  events.map((event) => event.type).filter((type) => named.includes(type));

/** A request for a run (201), approved with a fresh step-up (200): the view after the approval. */
async function approvedOverHttp(
  booted: Booted,
  path: string,
  body: Record<string, unknown>,
  approveKey: number,
): Promise<M4aRunView> {
  const { instance, t, owner, ownerSecret } = booted;
  const created = await owner.post(path, body);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const run = M4aRunViewSchema.parse(created.body);
  assert.equal(run.state, 'awaiting_approval');
  assert.equal(run.attempt, null);
  t.emulator.clock.advance(SEC);
  await stepUpAgain(instance, owner, ownerSecret);
  const approved = await owner.post(`/runs/${run.id}/decisions`, {
    decision: 'approve',
    idempotencyKey: keyOf(approveKey),
    planHash: run.plan.planHash,
    envelopeHash: run.plan.binding.envelopeHash,
    confirmSelfApproval: true,
  });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  const view = M4aRunViewSchema.parse(approved.body);
  assert.equal(view.approval?.state, 'approved');
  assert.equal(view.approval.stepUp, true);
  t.emulator.clock.advance(SEC);
  return view;
}

/** The worker's one turn: the product's executor over the stand, on the emulator. */
const turn = (t: Stand) =>
  t.execution.tryRunM4a(
    { workerId: 'm4a-acceptance-http', leaseMs: 10 * MIN },
    { signal: new AbortController().signal, call: (work) => work() },
  );

/** The next delivery takes a second of the one clock after its admission, so the look after it is a new one. */
const sendTakesASecond = (t: Stand): void => {
  t.emulator.planDeliveries({
    pauseAfterAdmission: (emulator) => {
      emulator.clock.advance(SEC);
    },
  });
};

describe(
  'the M4a acceptance over HTTP: apply, read, roll back, read (PostgreSQL)',
  { skip },
  () => {
    // An instance of its own: its marker holds the slot between the apply and the rollback.
    let booted: Booted | undefined;
    before(async () => {
      booted = await boot();
    });
    after(async () => {
      await shut(booted);
    });

    it('carries an apply and its rollback from the request to the read, with two changes and an unchanged history', async () => {
      assert.ok(booted !== undefined);
      const { t, owner } = booted;

      // The apply: requested, approved, queued; nothing was sent.
      const queued = await approvedOverHttp(booted, '/runs/m4a', { idempotencyKey: keyOf(1) }, 2);
      assert.equal(queued.state, 'queued');
      assert.equal(queued.attempt, null);
      assert.equal(t.emulator.mutations().total, 0);
      sendTakesASecond(t);
      assert.deepEqual(await turn(t), { kind: 'succeeded', runId: queued.id });

      // What the person reads: success on the receiver's own record of the admission and a fresh look after the send.
      const applied = await viewOf(owner, queued.id);
      assert.equal(applied.state, 'succeeded');
      assert.equal(applied.attempt?.outcome, 'succeeded');
      assert.equal(applied.attempt.guard.state, 'released');
      assert.notEqual(applied.attempt.dispatchedAt, null);
      const ledger = t.emulator.ledgerRecord(applied.attempt.id)?.admission;
      assert.ok(ledger !== null && ledger !== undefined);
      assert.deepEqual(applied.attempt.admission, ledger);
      const verified = applied.observations.find(
        (seen) => seen.id === applied.attempt?.verifiedByObservationId,
      );
      assert.ok(verified !== undefined);
      assert.equal(verified.slot, 'present_owned');
      assert.ok(Date.parse(verified.observedAt) > Date.parse(applied.attempt.dispatchedAt ?? ''));
      const appliedEvents = await eventsOf(owner, applied.id);
      assert.equal(applied.latestEventSeq, appliedEvents.length);
      // Never queued before a granted approval: the approval comes before the reservation, the send and the outcome.
      assert.deepEqual(
        kinds(appliedEvents, [
          'run.created',
          'run.approve',
          'm4a.attempt.reserved',
          'm4a.attempt.dispatched',
          'm4a.attempt.resolved',
        ]),
        [
          'run.created',
          'run.approve',
          'm4a.attempt.reserved',
          'm4a.attempt.dispatched',
          'm4a.attempt.resolved',
        ],
      );
      assert.deepEqual(appliedEvents.at(-1)?.data, {
        outcome: 'succeeded',
        guard: 'released',
        run_state: 'succeeded',
      });

      // The rollback: the planning snapshot now shows the marker of the apply's attempt.
      t.emulator.clock.advance(SEC);
      t.snapshot.value = {
        ...snapshotOf(),
        preimage: {
          slot: 'present_owned',
          ownerAttemptId: applied.attempt.id,
          ledger: 'consistent',
        },
        takenAt: t.clock(),
      };
      const requested = await approvedOverHttp(
        booted,
        `/runs/${applied.id}/rollback`,
        { idempotencyKey: keyOf(3), sourceAttemptId: applied.attempt.id },
        4,
      );
      assert.equal(requested.direction, 'rollback');
      assert.equal(requested.rollbackOfRunId, applied.id);
      assert.equal(requested.state, 'rollback_requested');
      assert.equal(t.emulator.mutations().total, 1);
      sendTakesASecond(t);
      assert.deepEqual(await turn(t), { kind: 'rolled_back', runId: requested.id });

      const undone = await viewOf(owner, requested.id);
      assert.equal(undone.state, 'rolled_back');
      assert.equal(undone.attempt?.outcome, 'rolled_back');
      assert.equal(undone.attempt.rollbackOfAttemptId, applied.attempt.id);
      assert.equal(undone.attempt.guard.state, 'released');
      assert.deepEqual(
        undone.attempt.admission,
        t.emulator.ledgerRecord(undone.attempt.id)?.admission,
      );
      const undoneEvents = await eventsOf(owner, undone.id);
      assert.deepEqual(undoneEvents.at(-1)?.data, {
        outcome: 'rolled_back',
        guard: 'released',
        run_state: 'rolled_back',
      });

      // The apply stays succeeded and its history is what it was; it only shows the rollback linked to it.
      const source = await viewOf(owner, applied.id);
      assert.equal(source.state, 'succeeded');
      assert.deepEqual(source.attempt, applied.attempt);
      assert.equal(source.rollbackRunId, undone.id);
      assert.deepEqual(await eventsOf(owner, applied.id, 200), appliedEvents);

      // The receiver changed the slot exactly twice: the create of the apply, the remove of the rollback.
      assert.deepEqual(
        t.emulator.mutations().log.map((change) => [change.kind, change.attemptId]),
        [
          ['create', applied.attempt.id],
          ['remove', undone.attempt.id],
        ],
      );
      assert.deepEqual(t.emulator.slotView(), { kind: 'empty', claimsAttemptId: null });
      // Nothing more to do, and nothing is sent again: one create and one remove were asked, each with one look after it.
      assert.equal(await turn(t), null);
      assert.equal(t.emulator.mutations().total, 2);
      // One send of each reached the receiver, and nothing waits in the transport.
      assert.deepEqual(sendsOf(t, applied.attempt.id), { delivered: 1, waiting: 0 });
      assert.deepEqual(sendsOf(t, undone.attempt.id), { delivered: 1, waiting: 0 });
      assert.deepEqual(sendsOf(t), { delivered: 2, waiting: 0 });
    });
  },
);

describe(
  'the M4a acceptance over HTTP: a revocation before the send (PostgreSQL)',
  { skip },
  () => {
    let booted: Booted | undefined;
    before(async () => {
      booted = await boot();
    });
    after(async () => {
      await shut(booted);
    });

    it('revokes an approval through the command, and the run fails without a send or a change', async () => {
      assert.ok(booted !== undefined);
      const { t, owner } = booted;
      const queued = await approvedOverHttp(booted, '/runs/m4a', { idempotencyKey: keyOf(10) }, 11);
      const approvalId = queued.approval?.id;
      assert.ok(approvalId !== undefined);
      const revoked = await owner.post(`/runs/${queued.id}/decisions`, {
        decision: 'revoke',
        idempotencyKey: keyOf(12),
        approvalId,
      });
      assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
      // The test composition carried it to the receiver once: in effect, at the receiver's place.
      const shown = M4aRunViewSchema.parse(revoked.body);
      assert.equal(shown.approval?.revocation?.state, 'effective');
      assert.equal(shown.approval.state, 'revoked');
      assert.equal(t.emulator.revocation(approvalId).state, 'effective');

      t.emulator.clock.advance(SEC);
      assert.deepEqual(await turn(t), { kind: 'failed', runId: queued.id });
      const view = await viewOf(owner, queued.id);
      assert.equal(view.state, 'failed');
      assert.equal(view.attempt, null);
      // Not sent: no delivery of its attempt reached the receiver and none waits for it (a refused send would have one),
      // and so nothing changed.
      assert.deepEqual(sendsOf(t, queued.plan.binding.attemptId), { delivered: 0, waiting: 0 });
      assert.deepEqual(sendsOf(t), { delivered: 0, waiting: 0 });
      assert.equal(t.emulator.mutations().total, 0);
      assert.deepEqual(t.emulator.pending(), []);
      const events = await eventsOf(owner, queued.id);
      // The revocation is in the history; no reservation and no send are.
      assert.ok(kinds(events, ['m4a.approval.revocation']).length > 0);
      assert.deepEqual(kinds(events, ['m4a.attempt.reserved', 'm4a.attempt.dispatched']), []);
    });
  },
);

describe(
  'the M4a acceptance over HTTP: a lost send, its evidence and its resolution (PostgreSQL)',
  { skip },
  () => {
    let booted: Booted | undefined;
    before(async () => {
      booted = await boot();
    });
    after(async () => {
      await shut(booted);
    });

    it('shows a lost send as lost with its guard held, releases it only on evidence, keeps the history, and frees the slot', async () => {
      assert.ok(booted !== undefined);
      const { instance, t, ownerSecret } = booted;
      const database = instance.isolated.database;
      // A sign-in of its own, so that the session the evidence is gathered under is exactly this client's.
      const ownerId = (
        await database.client.user.findUniqueOrThrow({ where: { username: 'owner' } })
      ).id;
      const sessions = () =>
        database.client.session.findMany({
          where: { userId: ownerId },
          select: { id: true, credentialEpoch: true },
        });
      const known = new Set((await sessions()).map((row) => row.id));
      const owner = await signInAs(instance, 'owner', ownerSecret);
      const [session, ...more] = (await sessions()).filter((row) => !known.has(row.id));
      assert.ok(session !== undefined);
      assert.deepEqual(more, []);
      const signed: Booted = { ...booted, owner };

      // The send is held by the receiver and its answer never comes: lost, with its guard held.
      const queued = await approvedOverHttp(signed, '/runs/m4a', { idempotencyKey: keyOf(30) }, 31);
      t.emulator.planDeliveries({ delivery: 'held' });
      assert.deepEqual(await turn(t), {
        kind: 'awaiting_input',
        runId: queued.id,
        reason: 'm4a_attempt_lost',
      });
      const lost = await viewOf(owner, queued.id);
      assert.equal(lost.state, 'awaiting_input');
      assert.equal(lost.attempt?.outcome, 'lost');
      assert.notEqual(lost.attempt.uncertainty, null);
      assert.equal(lost.attempt.guard.state, 'held');
      assert.equal(lost.attempt.admission, null);
      assert.equal(lost.resolution, null);
      const lostEvents = await eventsOf(owner, queued.id);
      assert.deepEqual(lostEvents.at(-1)?.data, {
        outcome: 'lost',
        uncertainty: lost.attempt.uncertainty,
        guard: 'held',
        run_state: 'awaiting_input',
      });
      // Nothing more is sent for it, by any turn of the worker: the one create asked is the one still held.
      assert.equal(await turn(t), null);
      assert.equal(t.emulator.mutations().total, 0);
      assert.deepEqual(sendsOf(t, lost.attempt.id), { delivered: 0, waiting: 1 });

      // The approval is revoked and the held send arrives after it: the receiver refuses it for good.
      const [held] = t.emulator.pending();
      assert.ok(held !== undefined);
      const revoked = await owner.post(`/runs/${queued.id}/decisions`, {
        decision: 'revoke',
        idempotencyKey: keyOf(32),
        approvalId: lost.approval?.id,
      });
      assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
      assert.equal(t.emulator.deliver(held.id)?.kind, 'refused');
      t.emulator.clock.advance(SEC);
      // The evidence is gathered outside the command (the POST only names it), under this client's session.
      const prepared = await t.execution.prepareNoEffect(
        queued.id,
        m4aIssueAuthority({
          sessionId: session.id,
          userId: ownerId,
          sessionEpoch: session.credentialEpoch.toString(),
          operation: 'resolve',
          subject: queued.id,
          context: null,
        }),
      );
      assert.ok(prepared.kind === 'prepared', JSON.stringify(prepared));
      await stepUpAgain(instance, owner, ownerSecret);
      const resolved = await owner.post(`/runs/${queued.id}/decisions`, {
        decision: 'resolve_no_effect',
        idempotencyKey: keyOf(33),
        attemptId: lost.attempt.id,
        evidenceId: prepared.evidenceId,
      });
      assert.equal(resolved.status, 200, JSON.stringify(resolved.body));

      // What the person reads: still lost (the outcome is not rewritten), the guard released by the resolution.
      const shown = await viewOf(owner, queued.id);
      assert.equal(shown.state, 'awaiting_input');
      assert.equal(shown.attempt?.outcome, 'lost');
      assert.equal(shown.attempt.uncertainty, lost.attempt.uncertainty);
      assert.equal(shown.attempt.guard.state, 'released');
      assert.equal(shown.resolution?.kind, 'proven_no_effect');
      assert.equal(shown.resolution.attemptId, lost.attempt.id);
      assert.equal(shown.resolution.evidenceId, prepared.evidenceId);
      assert.equal(shown.resolution.stepUp, true);
      const shownEvents = await eventsOf(owner, queued.id);
      // The history before the resolution is what it was; the resolution is appended.
      assert.deepEqual(shownEvents.slice(0, lostEvents.length), lostEvents);
      assert.deepEqual(shownEvents.at(-1)?.data, {
        kind: 'proven_no_effect',
        guard: 'released',
        run_state: 'awaiting_input',
      });
      assert.equal(await turn(t), null);
      assert.equal(t.emulator.mutations().total, 0);
      // Neither the resolution nor the evidence sent anything: the one delivery is the held send, refused.
      assert.deepEqual(sendsOf(t), { delivered: 1, waiting: 0 });

      // The slot is free: a new apply goes through, and the only change to the slot is its create.
      t.snapshot.value = { ...snapshotOf(), takenAt: t.clock() };
      const next = await approvedOverHttp(signed, '/runs/m4a', { idempotencyKey: keyOf(34) }, 35);
      sendTakesASecond(t);
      assert.deepEqual(await turn(t), { kind: 'succeeded', runId: next.id });
      const applied = await viewOf(owner, next.id);
      assert.equal(applied.attempt?.outcome, 'succeeded');
      assert.deepEqual(
        t.emulator.mutations().log.map((change) => [change.kind, change.attemptId]),
        [['create', applied.attempt.id]],
      );
      assert.deepEqual(sendsOf(t, applied.attempt.id), { delivered: 1, waiting: 0 });
      assert.deepEqual(sendsOf(t), { delivered: 2, waiting: 0 });
    });
  },
);

describe(
  'the M4a acceptance over HTTP: the receiver refuses on its own clock (PostgreSQL)',
  { skip },
  () => {
    let booted: Booted | undefined;
    before(async () => {
      booted = await boot();
    });
    after(async () => {
      await shut(booted);
    });

    it('shows a send the receiver refused after the end of the approval, its clock ahead, as a definite rejection', async () => {
      assert.ok(booted !== undefined);
      const { t, owner } = booted;
      const queued = await approvedOverHttp(booted, '/runs/m4a', { idempotencyKey: keyOf(20) }, 21);
      const validUntil = Date.parse(queued.approval?.validUntil ?? '');
      assert.ok(Number.isFinite(validUntil));
      // Five minutes before the end of the approval on the control plane's exact clock; the receiver's clock is three
      // minutes ahead within a bound of three, so the end may already have passed on it.
      t.emulator.clock.advance(validUntil - 5 * MIN - t.clock());
      t.emulator.setClockUncertainty(3 * MIN);
      t.emulator.clock.setSkew(3 * MIN);
      assert.deepEqual(await turn(t), { kind: 'failed', runId: queued.id });

      const view = await viewOf(owner, queued.id);
      assert.equal(view.state, 'failed');
      assert.equal(view.attempt?.outcome, 'failed');
      assert.equal(view.attempt.failure, 'definite_rejection');
      // A claimed send, refused by the receiver: no admission, and the guard released by the refusal it recorded.
      assert.notEqual(view.attempt.dispatchedAt, null);
      assert.equal(view.attempt.admission, null);
      assert.equal(view.attempt.guard.state, 'released');
      const record = t.emulator.ledgerRecord(view.attempt.id);
      assert.equal(record?.state, 'refused');
      assert.deepEqual(record.refusal?.checks, ['approval_too_old']);
      // Sent once, refused, and so not changed; never sent again.
      assert.deepEqual(sendsOf(t, view.attempt.id), { delivered: 1, waiting: 0 });
      assert.equal(await turn(t), null);
      assert.deepEqual(sendsOf(t), { delivered: 1, waiting: 0 });
      assert.equal(t.emulator.mutations().total, 0);
      const events = await eventsOf(owner, queued.id);
      assert.deepEqual(events.at(-1)?.data, {
        outcome: 'failed',
        failure: 'definite_rejection',
        guard: 'released',
        run_state: 'failed',
      });
    });
  },
);
