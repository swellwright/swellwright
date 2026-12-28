// The send scope, the execution facts and the trusted observation source of M4a (ADR 0057, Delivery slice 4b.1),
// composed by their one factory (`createM4aAdapters`) over the orchestration in memory, the server's planner and the
// emulator of the receiver. Every value is synthetic and no host is contacted. The worker is not connected: these tests
// drive the steps by hand, as an executor of 4b.2 will.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { M4A_SLOT, type M4aPlan } from '@swellwright/contracts';
import {
  FenceLostError,
  InvalidDataError,
  M4aCommitUnknownError,
  M4aRefusedError,
  MemoryEngineDatabase,
  MemoryM4aOrchestrationStore,
  MemoryRunStore,
  StateConflictError,
  type Claim,
  type M4aExecutionRead,
  type M4aStoreHooks,
  type NewM4aOutcome,
} from '@swellwright/engine';
import {
  m4aAuthorityFor,
  m4aCommandBound,
  m4aIds,
  m4aRunIdsOf,
  m4aSessionRow,
} from '@swellwright/engine/testing';
import {
  DISABLED_M4A_RECEIVER,
  M4A_STEP_KEYS,
  m4aRunPlanner,
  type M4aDispatchStepOutput,
  type M4aPlanningFacts,
  type M4aReceiverPort,
  type M4aSenderFacts,
} from '@swellwright/steps';
import { M4A_EMULATOR_DEFAULTS, createM4aEmulator } from '@swellwright/steps/emulator';

import { createM4aAdapters, type M4aAdaptersDeps } from './m4a-adapters.js';
import type { M4aVerification, M4aVerifyRequest } from './m4a-emulator-adapter.js';
import {
  m4aExecutionFacts,
  type M4aExecutionFactsDeps,
  type M4aInstallation,
} from './m4a-execution-facts.js';
import { M4A_RECORD_RETRIES, type M4aSendScope } from './m4a-sender-adapter.js';

const SEC = 1000;
const MIN = 60 * SEC;
const LEASE = 10 * MIN;
const D = M4A_EMULATOR_DEFAULTS;
const T0 = D.startAt;

const OWNER = { id: '0193f5a0-7b3c-7000-8000-0000000000e1', name: 'scope-owner' } as const;
const REQUESTER = { id: '0193f5a0-7b3c-7000-8000-0000000000e2', name: 'scope-operator' } as const;
const OWNER_SESSION = '0193f5a0-7b3c-7000-8000-0000000000f1';
const REQUESTER_SESSION = '0193f5a0-7b3c-7000-8000-0000000000f2';
const EVIDENCE = '0193f5a0-7b3c-7000-8000-0000000005e1';
const OTHER_ID = '0193f5a0-7b3c-7000-8000-0000000005e2';

/** The server's configuration of the lab target, which is the emulator's installation. */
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

/** The stored planning snapshot, taken before anything in a test happens. */
const snapshotOf = (): M4aPlanningFacts => ({
  evidenceId: EVIDENCE,
  labSet: labSet(),
  preimage: { slot: 'absent', ownerAttemptId: null, ledger: 'consistent' },
  takenAt: T0 - MIN,
  evidenceExpiresAt: T0 + 45 * MIN,
  clockUncertaintyMs: 0,
});

interface Fault {
  /** The operation whose commit the next fault hits, and where. */
  operation: string | null;
  phase: 'before' | 'after';
}

type ReadPatch = (read: M4aExecutionRead) => M4aExecutionRead;

/** The orchestration in memory over one database with the run store, its clock the emulator's control plane clock. */
function stand(options: { readonly read?: ReadPatch } = {}) {
  const emulator = createM4aEmulator();
  const clock = (): number => emulator.clock.now();
  const database = new MemoryEngineDatabase({ clock });
  const fault: Fault = { operation: null, phase: 'after' };
  const hit = (phase: Fault['phase']) => (operation: string) => {
    if (fault.operation === operation && fault.phase === phase) {
      fault.operation = null;
      throw new Error('the answer of the store was lost');
    }
  };
  const hooks: M4aStoreHooks = { beforeCommit: hit('before'), afterCommit: hit('after') };
  const installation = { value: installationOf() };
  const snapshot = { value: snapshotOf() };
  /** A change of what the store read, from the moment a test sets it. */
  const patch: { read: ReadPatch | null } = { read: options.read ?? null };
  /** Runs while the stored planning evidence is being read: what changes meanwhile. */
  const whileEvidence: { run: (() => void) | null } = { run: null };
  const evidence = {
    facts: async () => {
      const value = structuredClone(snapshot.value);
      await Promise.resolve();
      whileEvidence.run?.();
      return value;
    },
  };
  const store = m4aCommandBound(
    new MemoryM4aOrchestrationStore(database, m4aRunPlanner(CONFIG, evidence), { hooks }),
  );
  const runs = new MemoryRunStore(database);
  database.sessions.set(OWNER_SESSION, m4aSessionRow(OWNER_SESSION, OWNER));
  database.sessions.set(REQUESTER_SESSION, m4aSessionRow(REQUESTER_SESSION, REQUESTER));
  const factsDeps: M4aExecutionFactsDeps = {
    store: {
      readExecution: async (input) => {
        const read = await store.readExecution(input);
        return patch.read === null ? read : patch.read(read);
      },
    },
    installation: { current: () => Promise.resolve(structuredClone(installation.value)) },
    evidence,
  };
  const facts = m4aExecutionFacts(factsDeps);
  return {
    emulator,
    clock,
    store,
    runs,
    facts,
    installation,
    snapshot,
    fault,
    patch,
    whileEvidence,
  };
}
type Stand = ReturnType<typeof stand>;

/**
 * The n-th apply (or the rollback of the attempt of the run `rollbackOf`, asked for through that run), requested,
 * approved by another owner (or by its own, confirmed), claimed with its locks, reserved.
 */
async function reservedRun(
  t: Stand,
  n: number,
  options: {
    readonly self?: boolean;
    readonly rollbackOf?: { readonly run: string; readonly attempt: string };
  } = {},
) {
  const ids = m4aIds(n);
  const [session, requester] =
    options.self === true ? [OWNER_SESSION, OWNER] : [REQUESTER_SESSION, REQUESTER];
  const written = await t.store.requestRun({
    request:
      options.rollbackOf === undefined
        ? { idempotencyKey: ids.key }
        : { idempotencyKey: ids.key, sourceAttemptId: options.rollbackOf.attempt },
    ...(options.rollbackOf === undefined ? {} : { sourceRunId: options.rollbackOf.run }),
    ids: m4aRunIdsOf(n),
    authority: m4aAuthorityFor('request', ids.key, session, requester),
  });
  const plan: M4aPlan = written.request.plan;
  t.emulator.clock.advance(MIN);
  await t.store.decide({
    runId: ids.run,
    request: {
      decision: 'approve',
      idempotencyKey: ids.decisionKey,
      planHash: plan.planHash,
      envelopeHash: plan.binding.envelopeHash,
      ...(options.self === true ? { confirmSelfApproval: true } : {}),
    },
    authority: m4aAuthorityFor('approve', ids.run, OWNER_SESSION, OWNER),
  });
  t.emulator.clock.advance(MIN);
  const got = await t.store.claimNextM4a({ workerId: 'm4a-worker-a', leaseMs: LEASE });
  assert.equal(got?.kind, 'claimed');
  const claim = got.claimed.claim;
  assert.equal((await t.runs.acquireLocks(claim, { now: t.clock(), ttlMs: LEASE })).ok, true);
  assert.equal((await t.store.reserveForExecution({ claim, actor: OWNER })).kind, 'reserved');
  return { ids, plan, claim };
}

/** The send's own commits, watched: what the store gave and was given, and how often each was asked. */
function watched(t: Stand) {
  const seen = {
    tokens: [] as string[],
    given: [] as string[],
    answers: [] as unknown[],
    claims: 0,
    abandons: 0,
    records: 0,
  };
  const records: M4aAdaptersDeps['records'] = {
    claimDispatch: async (request) => {
      seen.claims += 1;
      const answer = await t.store.claimDispatch(request);
      if (answer.kind === 'claimed') {
        seen.tokens.push(answer.sendToken);
      }
      return answer;
    },
    abandonDispatch: (request) => {
      seen.abandons += 1;
      return t.store.abandonDispatch(request);
    },
    recordSendResult: (request) => {
      seen.records += 1;
      seen.given.push(request.sendToken);
      seen.answers.push(structuredClone(request.answer));
      return t.store.recordSendResult(request);
    },
  };
  return { seen, records };
}

/** A receiver that counts what it is asked, around the emulator's. */
function counted(t: Stand, around: M4aReceiverPort = t.emulator.port) {
  const asked = { creates: 0, observes: 0 };
  const receiver: M4aReceiverPort = {
    ...around,
    dispatchCreate: (request) => {
      asked.creates += 1;
      return around.dispatchCreate(request);
    },
    observe: (request) => {
      asked.observes += 1;
      return around.observe(request);
    },
  };
  return { asked, receiver };
}

/** The one composition of the send and the look, over the stand. */
function adaptersOf(
  t: Stand,
  options: {
    readonly receiver?: M4aReceiverPort;
    readonly records?: M4aAdaptersDeps['records'];
  } = {},
) {
  return createM4aAdapters({
    receiver: options.receiver ?? t.emulator.port,
    facts: t.facts,
    records: options.records ?? t.store,
    orchestration: t.store,
    reads: t.store,
    clock: t.clock,
  });
}

function scopeOf(
  t: Stand,
  claim: Claim,
  plan: M4aPlan,
  options: {
    readonly receiver?: M4aReceiverPort;
    readonly records?: M4aAdaptersDeps['records'];
    readonly attempt?: { readonly attemptId: string; readonly envelopeHash: string };
  } = {},
): M4aSendScope {
  return adaptersOf(t, options).openSendScope(
    claim,
    options.attempt ?? {
      attemptId: plan.binding.attemptId,
      envelopeHash: plan.binding.envelopeHash,
    },
  );
}

/** The run's send step, as an executor runs it through its scope: the scope takes it from the stored plan. */
const create = (scope: M4aSendScope): Promise<M4aDispatchStepOutput> => scope.dispatch();

const verifyOf = (n: number): M4aVerifyRequest => ({
  attemptId: m4aIds(n).attempt,
  purpose: 'verify_apply',
});

const recordedOf = (verification: M4aVerification) => {
  assert.equal(verification.kind, 'recorded', JSON.stringify(verification));
  return verification.observation;
};

/** The create's checkpoint, the verification and its checkpoint, then the success settled through the scope. */
async function verifiedSuccess(
  t: Stand,
  claim: Claim,
  scope: M4aSendScope,
  output: M4aDispatchStepOutput,
  n: number,
) {
  const at = t.clock();
  await t.runs.beginStep(claim, 0, { now: at });
  await t.runs.checkpointStep(claim, 0, { now: at, output, undo: [] });
  t.emulator.clock.advance(SEC);
  const look = recordedOf(await adaptersOf(t).verifyAndRecord(claim, verifyOf(n)));
  await t.runs.beginStep(claim, 1, { now: t.clock() });
  await t.runs.checkpointStep(claim, 1, {
    now: t.clock(),
    output: { observationId: look.observationId },
    undo: [],
  });
  assert.ok(output.answer?.kind === 'terminal');
  const outcome: NewM4aOutcome = {
    attemptId: m4aIds(n).attempt,
    outcome: 'succeeded',
    failure: null,
    uncertainty: null,
    unverified: [],
    verifiedByObservationId: look.observationId,
    confirmation: null,
    terminal: output.answer,
  };
  return scope.settle({ outcome });
}

const lost = (n: number): NewM4aOutcome => ({
  attemptId: m4aIds(n).attempt,
  outcome: 'lost',
  failure: null,
  uncertainty: 'admission',
  unverified: [],
  verifiedByObservationId: null,
  confirmation: null,
  terminal: null,
});

/** Lets the promises that are ready run, until `done` says so (bounded). */
async function until(done: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let turn = 0; !(await done()); turn += 1) {
    assert.ok(turn < 1000, what);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe('the facts an M4a step sends on', () => {
  it('are one read under the hold, with the hashes computed again and the approval of the decision record', async () => {
    const t = stand();
    const { plan, claim } = await reservedRun(t, 1);
    const facts = await t.facts.readReserved(claim, claim.runId);
    assert.ok(facts !== null);
    assert.deepEqual(facts.plan, plan);
    assert.equal(facts.current.planHash, plan.planHash);
    assert.equal(facts.current.envelopeHash, plan.binding.envelopeHash);
    assert.deepEqual(
      {
        decision: facts.approval.decision,
        decidedBy: facts.approval.decidedBy,
        stepUp: facts.approval.stepUp,
        revocation: facts.approval.revocation,
        selfApproval: facts.approval.selfApproval,
        selfApprovalConfirmed: facts.approval.selfApprovalConfirmed,
      },
      {
        decision: 'approved',
        decidedBy: 'interactive_owner',
        stepUp: true,
        revocation: 'none',
        selfApproval: false,
        selfApprovalConfirmed: false,
      },
    );
    assert.deepEqual(facts.guard, { state: 'held', attemptId: plan.binding.attemptId });
    // No look at the slot yet: the stored snapshot that the envelope names.
    assert.deepEqual(facts.preimage, {
      slot: 'absent',
      ownerAttemptId: null,
      ledger: 'consistent',
    });
    assert.equal(facts.clockUncertaintyMs, 0);
    // Only for the run of the claim, and only for its live hold.
    assert.equal(await t.facts.readReserved(claim, m4aIds(2).run), null);
    await assert.rejects(
      t.facts.readReserved({ ...claim, fence: claim.fence + 1 }, claim.runId),
      FenceLostError,
    );
    t.emulator.clock.advance(LEASE);
    await assert.rejects(t.facts.readReserved(claim, claim.runId), FenceLostError);
  });

  it('are nothing while nothing is reserved for the run', async () => {
    const t = stand();
    const ids = m4aIds(3);
    const written = await t.store.requestRun({
      request: { idempotencyKey: ids.key },
      ids: m4aRunIdsOf(3),
      authority: m4aAuthorityFor('request', ids.key, REQUESTER_SESSION, REQUESTER),
    });
    t.emulator.clock.advance(MIN);
    await t.store.decide({
      runId: ids.run,
      request: {
        decision: 'approve',
        idempotencyKey: ids.decisionKey,
        planHash: written.request.plan.planHash,
        envelopeHash: written.request.plan.binding.envelopeHash,
      },
      authority: m4aAuthorityFor('approve', ids.run, OWNER_SESSION, OWNER),
    });
    const got = await t.store.claimNextM4a({ workerId: 'm4a-worker-a', leaseMs: LEASE });
    assert.equal(got?.kind, 'claimed');
    const claim = got.claimed.claim;
    assert.equal((await t.runs.acquireLocks(claim, { now: t.clock(), ttlMs: LEASE })).ok, true);
    assert.equal(await t.facts.readReserved(claim, ids.run), null);
    // Its step sends nothing, and closes nothing it was not given.
    const output = await create(scopeOf(t, claim, written.request.plan));
    assert.deepEqual([output.dispatch, output.attemptId], ['no_attempt', null]);
    assert.equal(await t.store.getAttempt(ids.attempt), null);
    assert.equal(t.emulator.mutations().total, 0);
  });

  it('honour a revocation only with its effect, and make a plan or an envelope changed after planning stale', async () => {
    const revocation =
      (effect: boolean) =>
      (read: M4aExecutionRead): M4aExecutionRead => ({
        ...read,
        revocation: {
          approvalId: read.request.approvalId,
          runId: read.request.runId,
          idempotencyKey: OTHER_ID,
          requestDigest: `v1:${'0'.repeat(64)}`,
          requestedBy: OWNER,
          requestedAt: read.now,
          eventSeq: 1,
          auditSeq: 1,
          effect: effect
            ? {
                receiverSeq: 1,
                effectiveAt: read.now,
                recordedAt: read.now,
                eventSeq: 2,
                auditSeq: 2,
              }
            : null,
        },
      });
    for (const [label, read, check] of [
      ['pending', revocation(false), (f: M4aSenderFacts) => f.approval.revocation === 'pending'],
      ['effective', revocation(true), (f: M4aSenderFacts) => f.approval.revocation === 'effective'],
      [
        'binding',
        (r: M4aExecutionRead): M4aExecutionRead => ({
          ...r,
          request: {
            ...r.request,
            plan: {
              ...r.request.plan,
              binding: { ...r.request.plan.binding, accessRevision: D.accessRevision + 1 },
            },
          },
        }),
        (f: M4aSenderFacts) => f.current.envelopeHash !== f.plan.binding.envelopeHash,
      ],
      [
        'run plan',
        (r: M4aExecutionRead): M4aExecutionRead => ({
          ...r,
          run: { ...r.run, plan: { ...r.run.plan, workflowKey: 'lab.marker.other.v1' } },
        }),
        (f: M4aSenderFacts) => f.current.planHash !== f.plan.planHash,
      ],
    ] as const) {
      const t = stand({ read });
      const { claim } = await reservedRun(t, 4);
      const facts = await t.facts.readReserved(claim, claim.runId);
      assert.ok(facts !== null && check(facts), label);
    }
  });

  it('confirm a self-approval the decision recorded, which it records only when the person confirmed it', async () => {
    // Without the confirmation no decision is written at all.
    const refused = stand();
    const ids = m4aIds(6);
    const written = await refused.store.requestRun({
      request: { idempotencyKey: ids.key },
      ids: m4aRunIdsOf(6),
      authority: m4aAuthorityFor('request', ids.key, OWNER_SESSION, OWNER),
    });
    refused.emulator.clock.advance(MIN);
    await assert.rejects(
      refused.store.decide({
        runId: ids.run,
        request: {
          decision: 'approve',
          idempotencyKey: ids.decisionKey,
          planHash: written.request.plan.planHash,
          envelopeHash: written.request.plan.binding.envelopeHash,
        },
        authority: m4aAuthorityFor('approve', ids.run, OWNER_SESSION, OWNER),
      }),
      (error) => error instanceof M4aRefusedError && error.code === 'm4a_self_approval_unconfirmed',
    );
    assert.equal(await refused.store.getDecision(ids.run), null);
    // With it, the approval is a confirmed self-approval, and the step sends on it.
    const t = stand();
    const { plan, claim } = await reservedRun(t, 6, { self: true });
    const facts = await t.facts.readReserved(claim, claim.runId);
    assert.deepEqual(
      [facts?.approval.selfApproval, facts?.approval.selfApprovalConfirmed],
      [true, true],
    );
    const output = await create(scopeOf(t, claim, plan));
    assert.deepEqual([output.dispatch, output.result.kind], ['sent', 'terminal']);
    assert.equal(t.emulator.mutations().creates, 1);
  });

  it('give the current look at the physical slot as the preimage, and no older one when it is not usable now', async () => {
    const t = stand();
    const { plan, claim, ids } = await reservedRun(t, 5);
    assert.equal((await create(scopeOf(t, claim, plan))).dispatch, 'sent');
    t.emulator.clock.advance(SEC);
    recordedOf(await adaptersOf(t).verifyAndRecord(claim, verifyOf(5)));
    const after = await t.facts.readReserved(claim, claim.runId);
    assert.deepEqual(after?.preimage, {
      slot: 'present_owned',
      ownerAttemptId: ids.attempt,
      ledger: 'consistent',
    });
    // The access changed since that look: the look is not one of this installation as it is now, and neither it nor
    // the older snapshot stands for the slot.
    t.installation.value = { ...installationOf(), accessRevision: D.accessRevision + 1 };
    assert.equal((await t.facts.readReserved(claim, claim.runId))?.preimage, null);
    // A snapshot other than the one the envelope names is not the evidence that was approved.
    t.installation.value = installationOf();
    t.snapshot.value = { ...snapshotOf(), evidenceId: OTHER_ID };
    assert.equal((await t.facts.readReserved(claim, claim.runId))?.preimage, null);
    t.snapshot.value = { ...snapshotOf(), evidenceExpiresAt: T0 + 44 * MIN };
    assert.equal((await t.facts.readReserved(claim, claim.runId))?.preimage, null);
  });

  it('place the snapshot by its time: a look not older decides, an older look is superseded, an unknown time is nothing', async () => {
    const t = stand();
    const { plan, claim } = await reservedRun(t, 7);
    assert.equal((await create(scopeOf(t, claim, plan))).dispatch, 'sent');
    t.emulator.clock.advance(SEC);
    const look = recordedOf(await adaptersOf(t).verifyAndRecord(claim, verifyOf(7)));
    t.emulator.clock.advance(SEC);
    const preimage = async () => (await t.facts.readReserved(claim, claim.runId))?.preimage;
    const ofSnapshot = snapshotOf().preimage;
    const ofLook = {
      slot: 'present_owned',
      ownerAttemptId: look.ownerAttemptId,
      ledger: 'consistent',
    };
    const takenAt = (at: unknown) => {
      t.snapshot.value = { ...snapshotOf(), takenAt: at as number };
    };
    const requestedAt = (await t.store.getRequest(claim.runId))?.requestedAt;
    assert.ok(requestedAt !== undefined && requestedAt < look.observedAt);
    // The snapshot was taken before the look: the look decides; one not usable now is no preimage, and the snapshot does
    // not stand in for it.
    takenAt(requestedAt - MIN);
    assert.deepEqual(await preimage(), ofLook);
    t.installation.value = { ...installationOf(), accessRevision: D.accessRevision + 1 };
    assert.equal(await preimage(), null);
    t.installation.value = installationOf();
    // A snapshot of the same ID taken after the request was made is not the one it was planned on.
    takenAt(requestedAt + 1);
    assert.equal(await preimage(), null);
    // A time that is unknown or not one: nothing stands for the slot.
    for (const at of [undefined, null, Number.NaN, requestedAt - 0.5, '0']) {
      takenAt(at);
      assert.equal(await preimage(), null, String(at));
    }
    // The snapshot against every look at the physical slot: it stands only when strictly newer than the latest time a
    // look was made, whatever order they were recorded in and even when they contradict one another.
    takenAt(requestedAt);
    const looks = (latestAt: number, current: boolean) => {
      t.patch.read = (read) => ({
        ...read,
        slotObservation:
          read.slotObservation === null
            ? null
            : { ...read.slotObservation, observedAt: latestAt - 5 },
        slotObservationCurrent: current,
        slotLatestObservedAt: latestAt,
      });
    };
    looks(requestedAt - 1, false);
    assert.deepEqual(await preimage(), ofSnapshot);
    // Not strictly newer than the latest look (one of the same time, or a newer one recorded before the last): the
    // looks decide, and contradicted ones give nothing.
    looks(requestedAt, false);
    assert.equal(await preimage(), null);
    looks(requestedAt + 1, false);
    assert.equal(await preimage(), null);
  });
});

describe('the send scope of one call of an executor', () => {
  it('runs the registered step itself: sends once, records the answer with a token the step never holds, settles on it', async () => {
    const t = stand();
    const { plan, claim, ids } = await reservedRun(t, 10);
    const { seen, records } = watched(t);
    const scope = scopeOf(t, claim, plan, { records });
    // Nothing of the step's ports is handed out: no sender port, no way to name an answer.
    // `abandon` (slice 4b.2) takes nothing either: it closes the scope's own attempt, instead of running its step.
    assert.deepEqual(Object.keys(scope).sort(), [
      'abandon',
      'close',
      'dispatch',
      'retryRecord',
      'settle',
    ]);
    assert.equal(scope.retryRecord.length, 0);
    assert.equal(scope.abandon.length, 0);
    assert.equal(Object.isFrozen(scope), true);
    const output = await create(scope);
    assert.equal(output.dispatch, 'sent');
    assert.equal(output.result.kind, 'terminal');
    assert.equal(t.emulator.mutations().creates, 1);
    assert.deepEqual([seen.claims, seen.records], [1, 1]);
    const [token] = seen.tokens;
    assert.ok(token !== undefined);
    // The store got its own token back, which the step never saw, and the answer the receiver gave.
    assert.deepEqual(seen.given, [token]);
    assert.deepEqual(seen.answers, [output.answer]);
    // The step runs once per scope.
    await assert.rejects(create(scope), StateConflictError);
    const settled = await verifiedSuccess(t, claim, scope, output, 10);
    assert.equal(settled.run.state, 'succeeded');
    // Nowhere: not in the step output, the run's events and steps, the audit, the attempt, the scope.
    const places: [string, unknown][] = [
      ['output', output],
      ['events', await t.runs.listEvents(ids.run, 0, 1000)],
      ['steps', await t.runs.getSteps(ids.run)],
      ['run', await t.runs.getRun(ids.run)],
      ['audit', t.store.listAudit()],
      ['attempt', await t.store.getAttempt(ids.attempt)],
      ['scope', scope],
      ['settled', settled],
    ];
    for (const [label, value] of places) {
      assert.equal(JSON.stringify(value).includes(token), false, label);
    }
  });

  it('retries the record of the answer it captured, never one its caller names, and only so often', async () => {
    const t = stand();
    const { plan, claim, ids } = await reservedRun(t, 16);
    const { seen, records } = watched(t);
    const scope = scopeOf(t, claim, plan, { records });
    // The step's own write of the answer does not commit: the result is unknown until it is recorded.
    t.fault.operation = 'recordSendResult';
    t.fault.phase = 'before';
    const output = await create(scope);
    assert.deepEqual([output.dispatch, output.result.kind], ['sent', 'unknown']);
    assert.equal((await t.store.getAttempt(ids.attempt))?.sendResult, null);
    const answered = structuredClone(output.answer);
    assert.ok(answered?.kind === 'terminal');
    // What the caller does to the output it holds is not what the scope records.
    Object.assign(output.answer ?? {}, { kind: 'refused', receiverSeq: 99 });
    const retried = await scope.retryRecord();
    assert.ok(retried.kind === 'recorded', JSON.stringify(retried));
    assert.equal(retried.replayed, false);
    assert.equal(retried.result.kind, 'terminal');
    assert.deepEqual(seen.answers, [answered, answered]);
    assert.deepEqual((await t.store.getAttempt(ids.attempt))?.sendResult?.answer, answered);
    // Recorded: a further retry writes nothing.
    assert.deepEqual(await scope.retryRecord(), { ...retried, replayed: true });
    assert.equal(seen.records, 2);
    // The 4b.2 flow: the output kept, the record confirmed, the look and the settlement on the receiver's answer.
    const settled = await verifiedSuccess(t, claim, scope, { ...output, answer: answered }, 16);
    assert.equal(settled.run.state, 'succeeded');
    assert.equal(t.emulator.mutations().creates, 1);

    // A store that never confirms: a bounded number of retries, each passed on as unknown, then no more.
    const u = stand();
    const second = await reservedRun(u, 17);
    const failing = watched(u);
    const failingRecords: M4aAdaptersDeps['records'] = {
      ...failing.records,
      recordSendResult: (request) => {
        failing.seen.records += 1;
        return Promise.reject(
          new M4aCommitUnknownError('recordSendResult', request.runId, request.attemptId),
        );
      },
    };
    const stuck = scopeOf(u, second.claim, second.plan, { records: failingRecords });
    assert.equal((await create(stuck)).result.kind, 'unknown');
    for (let retry = 0; retry < M4A_RECORD_RETRIES; retry += 1) {
      await assert.rejects(stuck.retryRecord(), M4aCommitUnknownError);
    }
    assert.deepEqual(await stuck.retryRecord(), { kind: 'exhausted' });
    assert.equal(failing.seen.records, 1 + M4A_RECORD_RETRIES);
    assert.equal(u.emulator.mutations().creates, 1);
  });

  it('keeps two scopes on one claim apart: the one that lost its answer neither sends, records nor settles', async () => {
    const t = stand();
    const { plan, claim, ids } = await reservedRun(t, 11);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The winner is delayed at the receiver, after its claim committed.
    const delayed: M4aReceiverPort = {
      ...t.emulator.port,
      dispatchCreate: async (request) => {
        await gate;
        return t.emulator.port.dispatchCreate(request);
      },
    };
    const winner = scopeOf(t, claim, plan, { receiver: delayed });
    const loser = scopeOf(t, claim, plan);
    const winning = create(winner);
    // Let the winner's claim commit before the second call claims.
    await until(
      async () => (await t.store.getAttempt(ids.attempt))?.dispatch !== null,
      'the winner never claimed',
    );
    t.fault.operation = 'claimDispatch';
    t.fault.phase = 'after';
    const lostOne = await create(loser);
    assert.equal(lostOne.dispatch, 'claim_unknown');
    assert.equal(lostOne.result.kind, 'unknown');
    // It reads that the attempt is claimed; it has no token, so it records nothing and settles nothing.
    assert.equal((await t.store.getAttempt(ids.attempt))?.dispatch?.kind, 'claimed');
    await assert.rejects(loser.settle({ outcome: lost(11) }), StateConflictError);
    release();
    const won = await winning;
    assert.equal(won.dispatch, 'sent');
    assert.equal(won.result.kind, 'terminal');
    // Even with the winner's result in the store, the loser has nothing to record and cannot settle.
    assert.notEqual((await t.store.getAttempt(ids.attempt))?.sendResult, null);
    assert.deepEqual(await loser.retryRecord(), { kind: 'nothing_to_record' });
    await assert.rejects(loser.settle({ outcome: lost(11) }), StateConflictError);
    assert.equal(t.emulator.mutations().creates, 1);
    assert.equal((await verifiedSuccess(t, claim, winner, won, 11)).run.state, 'succeeded');
  });

  it('refuses what is not its own call without reaching the store, and passes a failure of the store on as unknown', async () => {
    const t = stand();
    const { plan, claim, ids } = await reservedRun(t, 12);
    const { seen, records } = watched(t);
    // Another envelope than the one reserved: refused here, nothing sent, nothing changed.
    const foreign = scopeOf(t, claim, plan, {
      records,
      attempt: { attemptId: ids.attempt, envelopeHash: 'f'.repeat(64) },
    });
    assert.equal((await create(foreign)).dispatch, 'not_owner');
    // Another fence: the facts are refused to it, and the step sends nothing.
    const stale = scopeOf(t, { ...claim, fence: claim.fence + 1 }, plan, { records });
    await assert.rejects(create(stale), FenceLostError);
    assert.deepEqual([seen.claims, seen.abandons, seen.records], [0, 0, 0]);
    assert.equal((await t.store.getAttempt(ids.attempt))?.dispatch, null);
    // A claim whose answer is lost is not a refusal, and the scope makes no other transition after it.
    const failing: M4aAdaptersDeps['records'] = {
      ...records,
      claimDispatch: () =>
        Promise.reject(new M4aCommitUnknownError('claimDispatch', ids.run, ids.attempt)),
    };
    const unknown = scopeOf(t, claim, plan, { records: failing });
    const output = await create(unknown);
    assert.deepEqual([output.dispatch, output.result.kind], ['claim_unknown', 'unknown']);
    await assert.rejects(create(unknown), StateConflictError);
    assert.deepEqual(await unknown.retryRecord(), { kind: 'nothing_to_record' });
    assert.deepEqual([seen.claims, seen.abandons, seen.records], [0, 0, 0]);
    assert.equal(t.emulator.mutations().total, 0);
  });

  it('drops its token when it is closed: nothing runs, records or settles any more', async () => {
    const t = stand();
    const { plan, claim, ids } = await reservedRun(t, 13);
    const { seen, records } = watched(t);
    t.fault.operation = 'recordSendResult';
    t.fault.phase = 'before';
    const scope = scopeOf(t, claim, plan, { records });
    assert.equal((await create(scope)).dispatch, 'sent');
    scope.close();
    await assert.rejects(scope.retryRecord());
    await assert.rejects(scope.settle({ outcome: lost(13) }));
    await assert.rejects(create(scope));
    assert.equal(seen.records, 1);
    assert.equal((await t.store.getAttempt(ids.attempt))?.sendResult, null);
    // Closed before it runs: nothing is read or sent.
    const early = scopeOf(t, claim, plan, { records });
    early.close();
    await assert.rejects(create(early));
    assert.equal(seen.claims, 1);
  });

  it('still reads the attempt after its send, and a second call sends nothing', async () => {
    const t = stand();
    const { plan, claim } = await reservedRun(t, 14);
    assert.equal((await create(scopeOf(t, claim, plan))).dispatch, 'sent');
    const facts = await t.facts.readReserved(claim, claim.runId);
    assert.deepEqual(facts?.plan, plan);
    const second = await create(scopeOf(t, claim, plan));
    assert.deepEqual([second.dispatch, second.result.kind], ['not_owner', 'unknown']);
    assert.equal(t.emulator.mutations().creates, 1);
  });

  it('closes the attempt without a send when a fact changed after planning', async () => {
    type Change = (t: Stand) => void;
    const installed =
      (patch: Partial<M4aInstallation>): Change =>
      (t) => {
        t.installation.value = { ...t.installation.value, ...patch };
      };
    const cases: readonly (readonly [string, Change, ReadPatch?])[] = [
      ['target epoch', installed({ targetEpoch: D.targetEpoch + 1 })],
      // Only the alias of the installation: its lab set still names the plan's target, which is not this one now.
      ['installation alias', installed({ targetAlias: 'lab-other' })],
      ['access revision', installed({ accessRevision: D.accessRevision + 1 })],
      ['helper', installed({ helperDigest: 'e'.repeat(64) })],
      ['lab set', installed({ labSet: { ...labSet(), revision: D.labSetRevision + 1 } })],
      ['clock bound', installed({ clockUncertaintyMs: null })],
      [
        'snapshot',
        (t) => {
          t.snapshot.value = { ...snapshotOf(), evidenceId: OTHER_ID };
        },
      ],
      [
        'guard',
        () => undefined,
        (read) => ({ ...read, slotHead: { attemptId: OTHER_ID, generation: 9, released: false } }),
      ],
    ];
    for (const [label, change, read] of cases) {
      const t = stand(read === undefined ? {} : { read });
      const { plan, claim, ids } = await reservedRun(t, 15);
      change(t);
      const output = await create(scopeOf(t, claim, plan));
      assert.deepEqual([output.dispatch, output.result.kind], ['abandoned', 'refused'], label);
      assert.equal((await t.store.getAttempt(ids.attempt))?.dispatch?.kind, 'abandoned', label);
      assert.equal(t.emulator.mutations().total, 0, label);
    }
  });

  it('keeps the claim it was opened with, whatever the caller does to its object afterwards', async () => {
    const t = stand();
    const { plan, claim, ids } = await reservedRun(t, 18);
    const given = { ...claim };
    const scope = scopeOf(t, given, plan);
    Object.assign(given, { fence: claim.fence + 1, workerId: 'm4a-worker-b' });
    const output = await create(scope);
    assert.equal(output.dispatch, 'sent');
    assert.equal((await t.store.getAttempt(ids.attempt))?.dispatch?.fence, claim.fence);
  });

  it('reads the installation after the evidence: a change while the evidence is read is what the send decides on', async () => {
    const t = stand();
    const { plan, claim, ids } = await reservedRun(t, 28);
    const once = (change: () => void) => {
      t.whileEvidence.run = () => {
        t.whileEvidence.run = null;
        change();
      };
    };
    // One read: the installation it gives is the one after the evidence was read.
    once(() => {
      t.installation.value = { ...installationOf(), hostPin: `SHA256:${'C'.repeat(43)}` };
    });
    const read = await t.facts.readReserved(claim, claim.runId);
    assert.equal(read?.current.hostPin, `SHA256:${'C'.repeat(43)}`);
    t.installation.value = installationOf();
    once(() => {
      t.installation.value = { ...installationOf(), targetEpoch: D.targetEpoch + 1 };
    });
    const output = await create(scopeOf(t, claim, plan));
    assert.deepEqual([output.dispatch, output.result.kind], ['abandoned', 'refused']);
    assert.equal((await t.store.getAttempt(ids.attempt))?.dispatch?.kind, 'abandoned');
    assert.equal(t.emulator.mutations().total, 0);
  });

  it('runs the send step of the stored plan: the caller cannot name another step, place or input', async () => {
    const t = stand();
    const { plan, claim, ids } = await reservedRun(t, 29);
    const scope = scopeOf(t, claim, plan);
    // What an old caller could ask for: the remove of an apply run, at another place, on another input. None of it is
    // read: the create of the plan runs, and the reservation is not abandoned.
    const output = await scope.dispatch({
      stepKey: M4A_STEP_KEYS.remove,
      input: { targetAlias: D.targetAlias, slot: M4A_SLOT, rollbackOfAttemptId: OTHER_ID },
      stepIndex: 7,
      attempt: 3,
    } as never);
    assert.deepEqual([output.dispatch, output.result.kind], ['sent', 'terminal']);
    assert.equal((await t.store.getAttempt(ids.attempt))?.dispatch?.kind, 'claimed');
    assert.equal(t.emulator.mutations().creates, 1);
    // A stored plan without exactly one send step of its direction runs nothing.
    const u = stand({
      read: (read) => ({
        ...read,
        run: {
          ...read.run,
          plan: {
            ...read.run.plan,
            steps: read.run.plan.steps.filter((step) => step.key !== M4A_STEP_KEYS.create),
          },
        },
      }),
    });
    const other = await reservedRun(u, 29);
    await assert.rejects(create(scopeOf(u, other.claim, other.plan)), InvalidDataError);
    assert.equal((await u.store.getAttempt(other.ids.attempt))?.dispatch, null);
  });

  it('claims nothing and asks the receiver nothing once the call is stopped, and a committed claim stays claimed', async () => {
    // Aborted before it began: nothing is read, claimed or asked.
    {
      const t = stand();
      const { plan, claim, ids } = await reservedRun(t, 36);
      const { seen, records } = watched(t);
      const { asked, receiver } = counted(t);
      const controller = new AbortController();
      controller.abort();
      const scope = scopeOf(t, claim, plan, { records, receiver });
      await assert.rejects(scope.dispatch({ signal: controller.signal }));
      assert.deepEqual([seen.claims, seen.abandons, asked.creates], [0, 0, 0]);
      assert.equal((await t.store.getAttempt(ids.attempt))?.dispatch, null);
    }
    // Aborted between the committed claim and the delivery: the receiver is asked nothing, and the attempt stays
    // claimed (unknown), never abandoned. A receiver that was never asked gave no answer, so no result is recorded,
    // not even "no answer".
    {
      const t = stand();
      const { plan, claim, ids } = await reservedRun(t, 37);
      const { seen, records } = watched(t);
      const { asked, receiver } = counted(t);
      const controller = new AbortController();
      const stopping: M4aAdaptersDeps['records'] = {
        ...records,
        claimDispatch: async (request) => {
          const answer = await records.claimDispatch(request);
          controller.abort();
          return answer;
        },
      };
      const output = await scopeOf(t, claim, plan, { records: stopping, receiver }).dispatch({
        signal: controller.signal,
      });
      assert.deepEqual([output.dispatch, output.result.kind], ['sent', 'unknown']);
      assert.equal(asked.creates, 0);
      assert.equal(seen.abandons, 0);
      const attempt = await t.store.getAttempt(ids.attempt);
      assert.equal(attempt?.dispatch?.kind, 'claimed');
      assert.equal(attempt.sendResult, null);
      assert.equal(t.emulator.mutations().total, 0);
    }
    // Closed while the claim was under way: no send, no abandonment, the claim stays.
    {
      const t = stand();
      const { plan, claim, ids } = await reservedRun(t, 38);
      const { asked, receiver } = counted(t);
      const late: { scope: M4aSendScope | null } = { scope: null };
      const closing: M4aAdaptersDeps['records'] = {
        claimDispatch: async (request) => {
          const answer = await t.store.claimDispatch(request);
          late.scope?.close();
          return answer;
        },
        abandonDispatch: (request) => t.store.abandonDispatch(request),
        recordSendResult: (request) => t.store.recordSendResult(request),
      };
      late.scope = scopeOf(t, claim, plan, { records: closing, receiver });
      const output = await late.scope.dispatch();
      assert.equal(output.dispatch, 'claim_unknown');
      assert.equal(asked.creates, 0);
      assert.equal((await t.store.getAttempt(ids.attempt))?.dispatch?.kind, 'claimed');
    }
  });
});

describe('the one composition of the send and the look', () => {
  it('binds one receiver, the facts and the clock when it is built, for the send and the look alike', async () => {
    const t = stand();
    const { plan, claim, ids } = await reservedRun(t, 19);
    const bound = counted(t);
    const other = counted(t);
    const deps: { -readonly [K in keyof M4aAdaptersDeps]: M4aAdaptersDeps[K] } = {
      receiver: bound.receiver,
      facts: t.facts,
      records: t.store,
      orchestration: t.store,
      reads: t.store,
      clock: t.clock,
    };
    const adapters = createM4aAdapters(deps);
    // What the composer does to its object afterwards changes nothing.
    deps.receiver = other.receiver;
    deps.clock = () => 0;
    assert.deepEqual(Object.keys(adapters).sort(), ['openSendScope', 'verifyAndRecord']);
    const scope = adapters.openSendScope(claim, {
      attemptId: plan.binding.attemptId,
      envelopeHash: plan.binding.envelopeHash,
    });
    assert.equal((await create(scope)).dispatch, 'sent');
    t.emulator.clock.advance(SEC);
    const asked = t.clock();
    const look = recordedOf(await adapters.verifyAndRecord(claim, verifyOf(19)));
    assert.equal(look.observedAt, asked);
    assert.deepEqual(bound.asked, { creates: 1, observes: 1 });
    assert.deepEqual(other.asked, { creates: 0, observes: 0 });
    assert.equal(look.attemptId, ids.attempt);
  });
});

describe('the trusted source of an M4a observation', () => {
  it('records the live finding of this call, dated before the receiver was asked', async () => {
    const t = stand();
    const { plan, claim, ids } = await reservedRun(t, 20);
    assert.equal((await create(scopeOf(t, claim, plan))).dispatch, 'sent');
    t.emulator.clock.advance(SEC);
    const asked = t.clock();
    // The answer comes back five seconds after it was asked for.
    const slow: M4aReceiverPort = {
      ...t.emulator.port,
      observe: async (request) => {
        const answer = await t.emulator.port.observe(request);
        t.emulator.clock.advance(5 * SEC);
        return answer;
      },
    };
    const look = recordedOf(
      await adaptersOf(t, { receiver: slow }).verifyAndRecord(claim, verifyOf(20)),
    );
    assert.equal(look.observedAt, asked);
    assert.deepEqual(
      [look.slot, look.ownerAttemptId, look.noLateWriter, look.ledger, look.purpose],
      ['present_owned', ids.attempt, 'proven', 'consistent', 'verify_apply'],
    );
    assert.deepEqual(
      [look.targetEpoch, look.accessRevision, look.destinationRevision],
      [D.targetEpoch, D.accessRevision, D.destinationRevision],
    );
  });

  it('asks nothing and records nothing when the installation or the envelope is not the binding’s now', async () => {
    type Change = (t: Stand) => void;
    const installed =
      (patch: Partial<M4aInstallation>): Change =>
      (t) => {
        t.installation.value = { ...t.installation.value, ...patch };
      };
    const cases: readonly (readonly [string, Change])[] = [
      ['target alias', installed({ targetAlias: 'lab-other' })],
      ['target epoch', installed({ targetEpoch: D.targetEpoch + 1 })],
      ['host pin', installed({ hostPin: `SHA256:${'B'.repeat(43)}` })],
      // Changed while the planning evidence was read: the installation is read after it, last before the look.
      [
        'host pin while the evidence is read',
        (t) => {
          t.whileEvidence.run = () => {
            t.whileEvidence.run = null;
            t.installation.value = { ...installationOf(), hostPin: `SHA256:${'B'.repeat(43)}` };
          };
        },
      ],
      ['helper', installed({ helperDigest: 'e'.repeat(64) })],
      [
        'envelope',
        (t) => {
          t.patch.read = (read) => ({
            ...read,
            request: {
              ...read.request,
              plan: {
                ...read.request.plan,
                binding: { ...read.request.plan.binding, notAfter: new Date(T0).toISOString() },
              },
            },
          });
        },
      ],
    ];
    for (const [label, change] of cases) {
      const t = stand();
      const { plan, claim, ids } = await reservedRun(t, 24);
      assert.equal((await create(scopeOf(t, claim, plan))).dispatch, 'sent', label);
      t.emulator.clock.advance(SEC);
      change(t);
      const { asked, receiver } = counted(t);
      const answer = await adaptersOf(t, { receiver }).verifyAndRecord(claim, verifyOf(24));
      // No look can verify the attempt any more.
      assert.deepEqual(answer, { kind: 'not_current', cause: 'identity' }, label);
      assert.equal(asked.observes, 0, label);
      assert.deepEqual(await t.store.listObservations(ids.run), [], label);
    }
    // A new admission of the same installation is no reason not to look.
    const t = stand();
    const { plan, claim } = await reservedRun(t, 24);
    assert.equal((await create(scopeOf(t, claim, plan))).dispatch, 'sent');
    t.emulator.clock.advance(SEC);
    t.installation.value = { ...installationOf(), admissionGeneration: D.admissionGeneration + 1 };
    recordedOf(await adaptersOf(t).verifyAndRecord(claim, verifyOf(24)));
  });

  it('writes nothing when the installation changed while the receiver was asked', async () => {
    // An identity that left the binding's can never verify the attempt; a revision that moved leaves it to a later look.
    const changes: readonly (readonly [string, Partial<M4aInstallation>, 'identity' | 'moved'])[] =
      [
        ['host pin', { hostPin: `SHA256:${'B'.repeat(43)}` }, 'identity'],
        ['target alias', { targetAlias: 'lab-other' }, 'identity'],
        ['target epoch', { targetEpoch: D.targetEpoch + 1 }, 'identity'],
        ['helper', { helperDigest: 'e'.repeat(64) }, 'identity'],
        ['access revision', { accessRevision: D.accessRevision + 1 }, 'moved'],
        ['destination revision', { destinationRevision: D.destinationRevision + 1 }, 'moved'],
      ];
    for (const [label, change, cause] of changes) {
      const t = stand();
      const { plan, claim, ids } = await reservedRun(t, 39);
      assert.equal((await create(scopeOf(t, claim, plan))).dispatch, 'sent', label);
      t.emulator.clock.advance(SEC);
      const changing: M4aReceiverPort = {
        ...t.emulator.port,
        observe: async (request) => {
          const answer = await t.emulator.port.observe(request);
          t.installation.value = { ...installationOf(), ...change };
          return answer;
        },
      };
      const answer = await adaptersOf(t, { receiver: changing }).verifyAndRecord(
        claim,
        verifyOf(39),
      );
      assert.deepEqual(answer, { kind: 'not_current', cause }, label);
      assert.deepEqual(await t.store.listObservations(ids.run), [], label);
    }
  });

  it('looks with the access current now after a rotation, records it, and the success is settled on that look', async () => {
    const t = stand();
    const { plan, claim, ids } = await reservedRun(t, 40);
    const scope = scopeOf(t, claim, plan);
    const output = await create(scope);
    assert.equal(output.result.kind, 'terminal');
    // The access and the destination rotate between the receiver's terminal answer and the look.
    const rotated = {
      accessRevision: D.accessRevision + 1,
      destinationRevision: D.destinationRevision + 1,
    };
    t.emulator.setAccess(rotated);
    t.installation.value = { ...installationOf(), ...rotated };
    const settled = await verifiedSuccess(t, claim, scope, output, 40);
    assert.equal(settled.run.state, 'succeeded');
    const [look] = await t.store.listObservations(ids.run);
    assert.deepEqual(
      [look?.accessRevision, look?.destinationRevision, look?.slot],
      [rotated.accessRevision, rotated.destinationRevision, 'present_owned'],
    );
  });

  it('takes no finding from a checkpoint, and an attempt the receiver never saw stays not proven', async () => {
    const t = stand();
    const { claim, ids } = await reservedRun(t, 21);
    // A step output, as a checkpoint would carry it, that claims what no receiver said.
    const forged = {
      observationId: OTHER_ID,
      runId: ids.run,
      attemptId: ids.attempt,
      purpose: 'verify_apply',
      observedAt: t.clock(),
      targetAlias: D.targetAlias,
      targetEpoch: D.targetEpoch,
      accessRevision: D.accessRevision,
      destinationRevision: D.destinationRevision,
      slot: 'absent',
      ownerAttemptId: null,
      unrelatedEntries: 'unchanged',
      noLateWriter: 'proven',
      ledger: 'consistent',
    };
    await t.runs.beginStep(claim, 0, { now: t.clock() });
    await t.runs.checkpointStep(claim, 0, {
      now: t.clock(),
      output: { observation: forged },
      undo: [],
    });
    for (const seal of [undefined, 'f'.repeat(64)]) {
      await assert.rejects(
        t.store.recordHeldObservation({
          claim,
          observation: (seal === undefined ? forged : { ...forged, seal }) as never,
        }),
        InvalidDataError,
      );
    }
    assert.deepEqual(await t.store.listObservations(ids.run), []);
    // The adapter looks itself: the receiver never saw this attempt, so no late writer is proven.
    const look = recordedOf(await adaptersOf(t).verifyAndRecord(claim, verifyOf(21)));
    assert.deepEqual([look.slot, look.noLateWriter], ['absent', 'not_proven']);
  });

  it('makes one fresh look per call, under an ID of its own, and reads its own ID back after a lost answer', async () => {
    const t = stand();
    const { plan, claim, ids } = await reservedRun(t, 22);
    assert.equal((await create(scopeOf(t, claim, plan))).dispatch, 'sent');
    const { asked, receiver } = counted(t);
    const adapters = adaptersOf(t, { receiver });
    t.emulator.clock.advance(SEC);
    // Each call asks the receiver and records its own look; an ID the caller names is not read.
    const first = recordedOf(await adapters.verifyAndRecord(claim, verifyOf(22)));
    t.emulator.clock.advance(SEC);
    const second = recordedOf(
      await adapters.verifyAndRecord(claim, {
        ...verifyOf(22),
        observationId: first.observationId,
      } as never),
    );
    assert.equal(asked.observes, 2);
    assert.notEqual(second.observationId, first.observationId);
    assert.ok(second.observedAt > first.observedAt && second.slotSeq > first.slotSeq);
    // The write committed and its answer was lost: this call's own ID is read back, and that is its answer.
    t.emulator.clock.advance(SEC);
    t.fault.operation = 'recordHeldObservation';
    t.fault.phase = 'after';
    const readBack = recordedOf(await adapters.verifyAndRecord(claim, verifyOf(22)));
    assert.equal(asked.observes, 3);
    assert.deepEqual(
      (await t.store.listObservations(ids.run)).map((look) => look.observationId),
      [first.observationId, second.observationId, readBack.observationId],
    );
  });

  it('throws and records nothing when the write of its look fails, and the next call makes a new look of its own', async () => {
    const t = stand();
    const { plan, claim, ids } = await reservedRun(t, 41);
    assert.equal((await create(scopeOf(t, claim, plan))).dispatch, 'sent');
    const { asked, receiver } = counted(t);
    // One composition for every call: nothing of a failed call is kept in it for a later one.
    const adapters = adaptersOf(t, { receiver });
    t.emulator.clock.advance(SEC);
    const firstAsk = t.clock();
    // The write did not commit: nothing is stored under the look's ID, so the failure is passed on and nothing is kept.
    t.fault.operation = 'recordHeldObservation';
    t.fault.phase = 'before';
    await assert.rejects(adapters.verifyAndRecord(claim, verifyOf(41)), M4aCommitUnknownError);
    assert.equal(asked.observes, 1);
    assert.deepEqual(await t.store.listObservations(ids.run), []);
    // A write the store refuses outright is passed on as it came: nothing is stored under the look's ID.
    const refusing = createM4aAdapters({
      receiver,
      facts: t.facts,
      records: t.store,
      orchestration: {
        settle: (input) => t.store.settle(input),
        recordHeldObservation: () => Promise.reject(new InvalidDataError('refused by the store')),
      },
      reads: t.store,
      clock: t.clock,
    });
    await assert.rejects(refusing.verifyAndRecord(claim, verifyOf(41)), /refused by the store/u);
    assert.equal(asked.observes, 2);
    assert.deepEqual(await t.store.listObservations(ids.run), []);
    // Meanwhile the lease runs out and another worker takes the run over. Its call asks the receiver again and
    // records that look, dated at its own ask, under its own fence: the earlier answer is never written.
    t.emulator.clock.advance(LEASE);
    const got = await t.store.claimNextM4a({ workerId: 'm4a-worker-b', leaseMs: LEASE });
    assert.equal(got?.kind, 'claimed');
    const taken = got.claimed.claim;
    assert.ok(taken.fence > claim.fence);
    assert.equal((await t.runs.acquireLocks(taken, { now: t.clock(), ttlMs: LEASE })).ok, true);
    const secondAsk = t.clock();
    const look = recordedOf(await adapters.verifyAndRecord(taken, verifyOf(41)));
    assert.equal(asked.observes, 3);
    assert.ok(secondAsk > firstAsk);
    assert.equal(look.observedAt, secondAsk);
    // The holder that lost the run writes nothing: its look is refused for the fence, and nothing else is stored.
    await assert.rejects(adapters.verifyAndRecord(claim, verifyOf(41)), FenceLostError);
    assert.deepEqual(await t.store.listObservations(ids.run), [look]);
  });

  it('records every answered look as its own: a newer look that saw a change refutes the older one in either write order', async () => {
    for (const order of ['one look', 'older written first', 'newer written first'] as const) {
      const t = stand();
      // The apply of the marker, verified and succeeded; then its rollback, reserved, with the remove sent.
      const apply = await reservedRun(t, 42);
      const applyScope = scopeOf(t, apply.claim, apply.plan);
      const created = await create(applyScope);
      const applied = await verifiedSuccess(t, apply.claim, applyScope, created, 42);
      assert.equal(applied.run.state, 'succeeded', order);
      t.emulator.clock.advance(SEC);
      // The stored snapshot the rollback is planned on: the marker of the apply, taken now.
      t.snapshot.value = {
        ...snapshotOf(),
        preimage: {
          slot: 'present_owned',
          ownerAttemptId: apply.ids.attempt,
          ledger: 'consistent',
        },
        takenAt: t.clock(),
      };
      const { plan, claim, ids } = await reservedRun(t, 43, { rollbackOf: apply.ids });
      const scope = scopeOf(t, claim, plan);
      const removed = await create(scope);
      assert.deepEqual([removed.dispatch, removed.result.kind], ['sent', 'terminal'], order);
      assert.ok(removed.answer?.kind === 'terminal', order);
      await t.runs.beginStep(claim, 0, { now: t.clock() });
      await t.runs.checkpointStep(claim, 0, { now: t.clock(), output: removed, undo: [] });
      // Each verification is held after the receiver answered it, until the test lets its write go.
      const gates: (() => void)[] = [];
      const answered = { count: 0 };
      const held: M4aReceiverPort = {
        ...t.emulator.port,
        observe: async (request) => {
          const answer = await t.emulator.port.observe(request);
          answered.count += 1;
          await new Promise<void>((resolve) => gates.push(resolve));
          return answer;
        },
      };
      const adapters = adaptersOf(t, { receiver: held });
      // A caller that still names one observation ID for both: none is taken from it.
      const asked = {
        attemptId: ids.attempt,
        purpose: 'verify_rollback',
        observationId: OTHER_ID,
      } as never;
      const rolledBack = (observationId: string): NewM4aOutcome => ({
        attemptId: ids.attempt,
        outcome: 'rolled_back',
        failure: null,
        uncertainty: null,
        unverified: [],
        verifiedByObservationId: observationId,
        confirmation: null,
        terminal: removed.answer as NonNullable<NewM4aOutcome['terminal']>,
      });
      const checkpoint = async (observationId: string) => {
        await t.runs.beginStep(claim, 1, { now: t.clock() });
        await t.runs.checkpointStep(claim, 1, {
          now: t.clock(),
          output: { observationId },
          undo: [],
        });
      };
      t.emulator.clock.advance(SEC);
      const older = adapters.verifyAndRecord(claim, asked);
      await until(() => answered.count === 1, 'the older look was never answered');
      if (order === 'one look') {
        // The control: one look, nothing changed meanwhile, and the rollback is settled on it.
        gates[0]?.();
        const look = recordedOf(await older);
        await checkpoint(look.observationId);
        const settled = await scope.settle({ outcome: rolledBack(look.observationId) });
        assert.equal(settled.run.state, 'rolled_back', order);
        continue;
      }
      // Between the two asks an unrelated entry of the directory changes: only the newer look can see it.
      t.emulator.touchUnrelatedEntry('notes');
      t.emulator.clock.advance(SEC);
      const newer = adapters.verifyAndRecord(claim, asked);
      await until(() => answered.count === 2, 'the newer look was never answered');
      const [first, second] = order === 'older written first' ? [0, 1] : [1, 0];
      const [one, other] = order === 'older written first' ? [older, newer] : [newer, older];
      gates[first]?.();
      await one;
      gates[second]?.();
      await other;
      const a = recordedOf(await older);
      const b = recordedOf(await newer);
      assert.notEqual(a.observationId, b.observationId, order);
      assert.deepEqual([a.unrelatedEntries, b.unrelatedEntries], ['unchanged', 'changed'], order);
      assert.ok(b.observedAt > a.observedAt, order);
      assert.deepEqual(
        (await t.store.listObservations(ids.run)).map((look) => look.observationId).sort(),
        [a.observationId, b.observationId].sort(),
        order,
      );
      await checkpoint(a.observationId);
      // Neither is a full rollback: the older one is refuted by the newer look, the newer one shows the change.
      for (const look of [a, b]) {
        await assert.rejects(
          scope.settle({ outcome: rolledBack(look.observationId) }),
          InvalidDataError,
          `${order}: ${look.unrelatedEntries}`,
        );
      }
      assert.equal((await t.store.getAttempt(ids.attempt))?.outcome, null, order);
    }
  });

  it('records under the claim it was called with, whatever the caller does to its object while it looks', async () => {
    const t = stand();
    const { plan, claim, ids } = await reservedRun(t, 27);
    assert.equal((await create(scopeOf(t, claim, plan))).dispatch, 'sent');
    t.emulator.clock.advance(SEC);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let looking = false;
    const delayed: M4aReceiverPort = {
      ...t.emulator.port,
      observe: async (request) => {
        looking = true;
        await gate;
        return t.emulator.port.observe(request);
      },
    };
    const given = { ...claim };
    const verification = adaptersOf(t, { receiver: delayed }).verifyAndRecord(given, verifyOf(27));
    await until(() => looking, 'the look was never asked for');
    // Meanwhile the lease runs out and another worker takes the run over; the caller rewrites its object to that hold.
    t.emulator.clock.advance(LEASE);
    const got = await t.store.claimNextM4a({ workerId: 'm4a-worker-b', leaseMs: LEASE });
    assert.equal(got?.kind, 'claimed');
    const taken = got.claimed.claim;
    assert.equal((await t.runs.acquireLocks(taken, { now: t.clock(), ttlMs: LEASE })).ok, true);
    Object.assign(given, { workerId: taken.workerId, fence: taken.fence });
    release();
    await assert.rejects(verification, FenceLostError);
    assert.deepEqual(await t.store.listObservations(ids.run), []);
  });

  it('records only the verification of the reserved attempt, and nothing in the disabled build', async () => {
    const t = stand();
    const { claim, ids } = await reservedRun(t, 23);
    const adapters = adaptersOf(t);
    for (const request of [
      { attemptId: OTHER_ID, purpose: 'verify_apply' },
      { attemptId: ids.attempt, purpose: 'verify_rollback' },
      { attemptId: ids.attempt, purpose: 'inspect' },
      { attemptId: ids.attempt, purpose: 'toString' },
      { attemptId: 'not-an-id', purpose: 'verify_apply' },
    ] as const) {
      await assert.rejects(adapters.verifyAndRecord(claim, request as never), InvalidDataError);
    }
    await assert.rejects(
      adapters.verifyAndRecord({ ...claim, fence: claim.fence + 1 }, verifyOf(23)),
      FenceLostError,
    );
    const disabled = await adaptersOf(t, { receiver: DISABLED_M4A_RECEIVER }).verifyAndRecord(
      claim,
      verifyOf(23),
    );
    assert.equal(disabled.kind, 'not_observed');
    assert.deepEqual(await t.store.listObservations(ids.run), []);
  });

  it('asks the receiver nothing and writes no look once its call is stopped (slice 4b.2)', async () => {
    const t = stand();
    const { plan, claim, ids } = await reservedRun(t, 61);
    assert.equal((await create(scopeOf(t, claim, plan))).dispatch, 'sent');
    t.emulator.clock.advance(SEC);
    const { asked, receiver } = counted(t);
    // Stopped before: the receiver is not asked.
    const before = new AbortController();
    before.abort();
    const early = await adaptersOf(t, { receiver }).verifyAndRecord(claim, verifyOf(61), {
      signal: before.signal,
    });
    assert.equal(early.kind, 'not_observed');
    assert.equal(asked.observes, 0);
    // Stopped while the receiver answers: its answer is not written.
    const during = new AbortController();
    const stopping: M4aReceiverPort = {
      ...receiver,
      observe: async (request) => {
        const answer = await receiver.observe(request);
        during.abort();
        return answer;
      },
    };
    const late = await adaptersOf(t, { receiver: stopping }).verifyAndRecord(claim, verifyOf(61), {
      signal: during.signal,
    });
    assert.equal(late.kind, 'not_observed');
    assert.equal(asked.observes, 1);
    assert.deepEqual(await t.store.listObservations(ids.run), []);
  });
});

describe('the abandonment of a send scope (slice 4b.2)', () => {
  it('closes its own attempt unsent once, instead of its step, and never after its step', async () => {
    const t = stand();
    const { plan, claim, ids } = await reservedRun(t, 62);
    const { seen, records } = watched(t);
    const scope = scopeOf(t, claim, plan, { records });
    assert.equal((await scope.abandon()).kind, 'abandoned');
    assert.equal((await t.store.getAttempt(ids.attempt))?.dispatch?.kind, 'abandoned');
    // One transition: neither a second abandonment nor the step follows.
    assert.equal((await scope.abandon()).kind, 'not_owner');
    await assert.rejects(create(scope), StateConflictError);
    assert.deepEqual([seen.abandons, seen.claims], [1, 0]);
    assert.equal(t.emulator.mutations().total, 0);

    const other = stand();
    const sent = await reservedRun(other, 63);
    const watching = watched(other);
    const ran = scopeOf(other, sent.claim, sent.plan, { records: watching.records });
    assert.equal((await create(ran)).dispatch, 'sent');
    assert.equal((await ran.abandon()).kind, 'not_owner');
    assert.equal(watching.seen.abandons, 0);
    // A closed scope abandons nothing.
    ran.close();
    await assert.rejects(ran.abandon());
  });
});
