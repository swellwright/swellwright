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
  MemoryEngineDatabase,
  MemoryM4aOrchestrationStore,
  MemoryRunStore,
  StateConflictError,
  type Claim,
  type M4aExecutionRead,
  type M4aStoreHooks,
  type NewM4aOutcome,
} from '@swellwright/engine';
import { m4aAuthorityFor, m4aIds, m4aRunIdsOf, m4aSessionRow } from '@swellwright/engine/testing';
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
  const evidence = { facts: () => Promise.resolve(structuredClone(snapshot.value)) };
  const store = new MemoryM4aOrchestrationStore(database, m4aRunPlanner(CONFIG, evidence), {
    hooks,
  });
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
  return { emulator, clock, store, runs, facts, installation, snapshot, fault, patch };
}
type Stand = ReturnType<typeof stand>;

/** The n-th apply, requested, approved by another owner (or by its own, confirmed), claimed with its locks, reserved. */
async function reservedRun(t: Stand, n: number, options: { readonly self?: boolean } = {}) {
  const ids = m4aIds(n);
  const [session, requester] =
    options.self === true ? [OWNER_SESSION, OWNER] : [REQUESTER_SESSION, REQUESTER];
  const written = await t.store.requestRun({
    request: { idempotencyKey: ids.key },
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

/** The run's create step, as an executor runs it through its scope. */
const create = (scope: M4aSendScope): Promise<M4aDispatchStepOutput> =>
  scope.dispatch({
    stepKey: M4A_STEP_KEYS.create,
    input: { targetAlias: D.targetAlias, slot: M4A_SLOT },
    stepIndex: 0,
    attempt: 1,
  });

const verifyOf = (n: number, observationId = OTHER_ID): M4aVerifyRequest => ({
  attemptId: m4aIds(n).attempt,
  purpose: 'verify_apply',
  observationId,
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
  const look = recordedOf(
    await adaptersOf(t).verifyAndRecord(claim, verifyOf(n, m4aIds(n).decisionKey)),
  );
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
      InvalidDataError,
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
    // The snapshot was taken before the look: the look decides.
    takenAt(look.observedAt - 1);
    assert.deepEqual(await preimage(), ofLook);
    // The snapshot was taken after the look: it supersedes the look, even one that is not usable now.
    takenAt(look.observedAt + 1);
    assert.deepEqual(await preimage(), ofSnapshot);
    t.installation.value = { ...installationOf(), accessRevision: D.accessRevision + 1 };
    assert.deepEqual(await preimage(), ofSnapshot);
    // At the same time the look decides: one that is not usable now is no preimage, and the snapshot does not stand in.
    takenAt(look.observedAt);
    assert.equal(await preimage(), null);
    t.installation.value = installationOf();
    assert.deepEqual(await preimage(), ofLook);
    // A time that is unknown, not one, or later than now: nothing stands for the slot.
    for (const at of [undefined, null, Number.NaN, look.observedAt + 0.5, '0', t.clock() + 1]) {
      takenAt(at);
      assert.equal(await preimage(), null, String(at));
    }
    // Looks that disagree on their order: neither one of them nor the snapshot.
    takenAt(look.observedAt + 1);
    t.patch.read = (read) => ({ ...read, slotObservationCurrent: false });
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
    assert.deepEqual(Object.keys(scope).sort(), ['close', 'dispatch', 'retryRecord', 'settle']);
    assert.equal(scope.retryRecord.length, 0);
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
    // Another step than the registered create or remove, or an input of another shape: nothing runs.
    for (const run of [
      { stepKey: M4A_STEP_KEYS.observe, input: { targetAlias: D.targetAlias, slot: M4A_SLOT } },
      { stepKey: M4A_STEP_KEYS.create, input: { targetAlias: D.targetAlias } },
    ]) {
      await assert.rejects(
        scopeOf(t, claim, plan, { records }).dispatch({ ...run, stepIndex: 0, attempt: 1 }),
        InvalidDataError,
      );
    }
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
      ['access revision', installed({ accessRevision: D.accessRevision + 1 })],
      ['destination revision', installed({ destinationRevision: D.destinationRevision + 1 })],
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
      assert.deepEqual(answer, { kind: 'not_current' }, label);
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

  it('looks once per observation ID: after its answer, after a lost answer, in another adapter, and for concurrent calls', async () => {
    const t = stand();
    const { plan, claim, ids } = await reservedRun(t, 22);
    assert.equal((await create(scopeOf(t, claim, plan))).dispatch, 'sent');
    const { asked, receiver } = counted(t);
    const adapters = adaptersOf(t, { receiver });
    t.emulator.clock.advance(SEC);
    // After its answer: the record is the answer, and nothing is asked again.
    const first = recordedOf(await adapters.verifyAndRecord(claim, verifyOf(22)));
    t.emulator.clock.advance(SEC);
    const again = await adapters.verifyAndRecord(claim, verifyOf(22));
    assert.deepEqual(again, { kind: 'recorded', observation: first, replayed: true });
    assert.equal(asked.observes, 1);
    // In a new composition, with nothing in its memory: the stored record, never a new look.
    const fresh = await adaptersOf(t, { receiver }).verifyAndRecord(claim, verifyOf(22));
    assert.deepEqual(fresh, { kind: 'recorded', observation: first, replayed: true });
    assert.equal(asked.observes, 1);
    // The write committed and its answer was lost: the record is read back by its ID, and the next call asks nothing.
    const lostId = m4aIds(22).decisionKey;
    t.fault.operation = 'recordHeldObservation';
    t.fault.phase = 'after';
    const readBack = await adapters.verifyAndRecord(claim, verifyOf(22, lostId));
    assert.equal(readBack.kind === 'recorded' && readBack.replayed, true);
    assert.equal(asked.observes, 2);
    recordedOf(await adapters.verifyAndRecord(claim, verifyOf(22, lostId)));
    assert.equal(asked.observes, 2);
    // The write did not commit: the failure is passed on, and the next call writes the same sealed look (its time
    // too), without asking the receiver again.
    const unconfirmedId = m4aIds(22).key;
    t.emulator.clock.advance(SEC);
    const askedAt = t.clock();
    t.fault.operation = 'recordHeldObservation';
    t.fault.phase = 'before';
    await assert.rejects(
      adapters.verifyAndRecord(claim, verifyOf(22, unconfirmedId)),
      M4aCommitUnknownError,
    );
    t.emulator.clock.advance(SEC);
    const rewritten = recordedOf(
      await adapters.verifyAndRecord(claim, verifyOf(22, unconfirmedId)),
    );
    assert.equal(rewritten.observedAt, askedAt);
    assert.equal(asked.observes, 3);
    // Two calls at once for one ID: one look, one record, the same answer for both.
    const concurrentId = m4aIds(22).run;
    const [a, b] = await Promise.all([
      adapters.verifyAndRecord(claim, verifyOf(22, concurrentId)),
      adapters.verifyAndRecord(claim, verifyOf(22, concurrentId)),
    ]);
    assert.deepEqual(recordedOf(a), recordedOf(b));
    assert.equal(asked.observes, 4);
    assert.equal((await t.store.listObservations(ids.run)).length, 4);
    // The same ID for another verification is a conflict, and nothing is asked for it.
    await assert.rejects(
      adapters.verifyAndRecord(claim, { ...verifyOf(22), purpose: 'verify_rollback' }),
      StateConflictError,
    );
    await assert.rejects(
      adapters.verifyAndRecord(claim, { ...verifyOf(22, concurrentId), attemptId: OTHER_ID }),
      StateConflictError,
    );
    assert.equal(asked.observes, 4);
  });

  it('refuses an observation ID of another run before it looks', async () => {
    const t = stand();
    const { plan, claim } = await reservedRun(t, 25);
    assert.equal((await create(scopeOf(t, claim, plan))).dispatch, 'sent');
    t.emulator.clock.advance(SEC);
    recordedOf(await adaptersOf(t).verifyAndRecord(claim, verifyOf(25)));
    // The same ID asked for by the holder of another run: the record of the first run is not its look.
    const { asked, receiver } = counted(t);
    await assert.rejects(
      adaptersOf(t, { receiver }).verifyAndRecord(
        { ...claim, runId: m4aIds(26).run },
        verifyOf(26),
      ),
      StateConflictError,
    );
    assert.equal(asked.observes, 0);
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
      { attemptId: OTHER_ID, purpose: 'verify_apply', observationId: OTHER_ID },
      { attemptId: ids.attempt, purpose: 'verify_rollback', observationId: OTHER_ID },
      { attemptId: ids.attempt, purpose: 'inspect', observationId: OTHER_ID },
      { attemptId: ids.attempt, purpose: 'toString', observationId: OTHER_ID },
      { attemptId: ids.attempt, purpose: 'verify_apply', observationId: 'not-an-id' },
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
});
