// The sender scope, the execution facts and the trusted observation source of M4a (ADR 0057, Delivery slice 4b.1),
// over the orchestration in memory, the server's planner and the emulator of the receiver. Every value is synthetic and
// no host is contacted. The worker is not connected: these tests drive the steps by hand, as an executor of 4b.2 will.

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
  type StepContext,
} from '@swellwright/engine';
import { m4aAuthorityFor, m4aIds, m4aRunIdsOf, m4aSessionRow } from '@swellwright/engine/testing';
import {
  DISABLED_M4A_RECEIVER,
  m4aCreateStep,
  m4aRunPlanner,
  type M4aDispatchStepOutput,
  type M4aPlanningFacts,
  type M4aReceiverPort,
  type M4aSenderFacts,
  type M4aSenderPort,
  type M4aStepPorts,
} from '@swellwright/steps';
import { M4A_EMULATOR_DEFAULTS, createM4aEmulator } from '@swellwright/steps/emulator';

import { createM4aEmulatorAdapter, type M4aVerification } from './m4a-emulator-adapter.js';
import {
  m4aExecutionFacts,
  type M4aExecutionFactsDeps,
  type M4aInstallation,
} from './m4a-execution-facts.js';
import {
  openM4aSendScope,
  type M4aSendScope,
  type M4aSendScopeDeps,
} from './m4a-sender-adapter.js';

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

const snapshotOf = (): M4aPlanningFacts => ({
  evidenceId: EVIDENCE,
  labSet: labSet(),
  preimage: { slot: 'absent', ownerAttemptId: null, ledger: 'consistent' },
  evidenceExpiresAt: T0 + 45 * MIN,
  clockUncertaintyMs: 0,
});

interface Fault {
  /** The operation whose commit the next fault hits, and where. */
  operation: string | null;
  phase: 'before' | 'after';
}

/** The orchestration in memory over one database with the run store, its clock the emulator's control plane clock. */
function stand(options: { readonly read?: (read: M4aExecutionRead) => M4aExecutionRead } = {}) {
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
        return options.read === undefined ? read : options.read(read);
      },
    },
    installation: { current: () => Promise.resolve(structuredClone(installation.value)) },
    evidence,
  };
  const facts = m4aExecutionFacts(factsDeps);
  return { emulator, clock, store, runs, facts, installation, snapshot, fault };
}
type Stand = ReturnType<typeof stand>;

/** The n-th apply, requested, approved by another owner, claimed with its locks and reserved. */
async function reservedRun(t: Stand, n: number) {
  const ids = m4aIds(n);
  const written = await t.store.requestRun({
    request: { idempotencyKey: ids.key },
    ids: m4aRunIdsOf(n),
    authority: m4aAuthorityFor('request', ids.key, REQUESTER_SESSION, REQUESTER),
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
    claims: 0,
    abandons: 0,
    records: 0,
  };
  const records: M4aSendScopeDeps['records'] = {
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
      return t.store.recordSendResult(request);
    },
  };
  return { seen, records };
}

function scopeOf(
  t: Stand,
  claim: Claim,
  plan: M4aPlan,
  records: M4aSendScopeDeps['records'] = t.store,
  attempt = { attemptId: plan.binding.attemptId, envelopeHash: plan.binding.envelopeHash },
): M4aSendScope {
  return openM4aSendScope(claim, attempt, { records, orchestration: t.store, facts: t.facts });
}

function ctxOf(
  t: Stand,
  claim: Claim,
  sender: M4aSenderPort,
  receiver: M4aReceiverPort = t.emulator.port,
): StepContext<M4aStepPorts> {
  return {
    ports: { m4a: { receiver, sender } },
    signal: new AbortController().signal,
    now: t.clock,
    runId: claim.runId,
    stepIndex: 0,
    attempt: 1,
    fence: claim.fence,
    remoteId: claim.runId,
  };
}

const create = (
  t: Stand,
  claim: Claim,
  scope: M4aSendScope,
  receiver?: M4aReceiverPort,
): Promise<M4aDispatchStepOutput> =>
  m4aCreateStep.apply(ctxOf(t, claim, scope.sender, receiver), {
    targetAlias: D.targetAlias,
    slot: M4A_SLOT,
  });

function adapterOf(t: Stand, receiver: M4aReceiverPort = t.emulator.port) {
  return createM4aEmulatorAdapter({ receiver, facts: t.facts, store: t.store, clock: t.clock });
}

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
  await t.runs.checkpointStep(claim, 0, {
    now: at,
    output,
    undo: [],
  });
  t.emulator.clock.advance(SEC);
  const look = recordedOf(
    await adapterOf(t).verifyAndRecord(claim, {
      attemptId: m4aIds(n).attempt,
      purpose: 'verify_apply',
      observationId: m4aIds(n).decisionKey,
    }),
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
        selfApprovalConfirmed: facts.approval.selfApprovalConfirmed,
      },
      {
        decision: 'approved',
        decidedBy: 'interactive_owner',
        stepUp: true,
        revocation: 'none',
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
    const output = await create(t, claim, scopeOf(t, claim, written.request.plan));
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

  it('give the current look at the physical slot as the preimage, and no older one when it is not usable now', async () => {
    const t = stand();
    const { plan, claim, ids } = await reservedRun(t, 5);
    const scope = scopeOf(t, claim, plan);
    assert.equal((await create(t, claim, scope)).dispatch, 'sent');
    t.emulator.clock.advance(SEC);
    recordedOf(
      await adapterOf(t).verifyAndRecord(claim, {
        attemptId: ids.attempt,
        purpose: 'verify_apply',
        observationId: OTHER_ID,
      }),
    );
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
});

describe('the send scope of one call of an executor', () => {
  it('sends once, records the answer with a token the step never holds, and settles on it', async () => {
    const t = stand();
    const { plan, claim, ids } = await reservedRun(t, 10);
    const { seen, records } = watched(t);
    const scope = scopeOf(t, claim, plan, records);
    const output = await create(t, claim, scope);
    assert.equal(output.dispatch, 'sent');
    assert.equal(output.result.kind, 'terminal');
    assert.equal(t.emulator.mutations().creates, 1);
    assert.deepEqual([seen.claims, seen.records], [1, 1]);
    const [token] = seen.tokens;
    assert.ok(token !== undefined);
    // The store got its own token back, which the step never saw.
    assert.deepEqual(seen.given, [token]);
    const attempt = await t.store.getAttempt(ids.attempt);
    assert.ok(attempt?.sendResult !== null);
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
    assert.deepEqual(Object.keys(scope).sort(), ['close', 'sender', 'settle']);
  });

  it('keeps two scopes on one claim apart: the one that lost its answer neither sends nor settles, the winner does', async () => {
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
    const winner = scopeOf(t, claim, plan);
    const loser = scopeOf(t, claim, plan);
    const winning = create(t, claim, winner, delayed);
    // Let the winner's claim commit before the second call claims.
    for (let turn = 0; (await t.store.getAttempt(ids.attempt))?.dispatch === null; turn += 1) {
      assert.ok(turn < 1000, 'the winner never claimed');
      await new Promise((resolve) => setImmediate(resolve));
    }
    t.fault.operation = 'claimDispatch';
    t.fault.phase = 'after';
    const lostOne = await create(t, claim, loser);
    assert.equal(lostOne.dispatch, 'claim_unknown');
    assert.equal(lostOne.result.kind, 'unknown');
    // It reads that the attempt is claimed; it has no token, so it records nothing and settles nothing.
    assert.equal((await t.store.getAttempt(ids.attempt))?.dispatch?.kind, 'claimed');
    await assert.rejects(loser.settle({ outcome: lost(11) }), StateConflictError);
    release();
    const won = await winning;
    assert.equal(won.dispatch, 'sent');
    assert.equal(won.result.kind, 'terminal');
    // Even with the winner's result in the store, the loser can neither record nor settle.
    assert.notEqual((await t.store.getAttempt(ids.attempt))?.sendResult, null);
    assert.deepEqual(
      await loser.sender.recordSendResult({
        runId: ids.run,
        attemptId: ids.attempt,
        fence: claim.fence,
        sendToken: 'anything',
        answer: won.answer,
      }),
      { kind: 'not_owner' },
    );
    await assert.rejects(loser.settle({ outcome: lost(11) }), StateConflictError);
    assert.equal(t.emulator.mutations().creates, 1);
    assert.equal((await verifiedSuccess(t, claim, winner, won, 11)).run.state, 'succeeded');
  });

  it('refuses what is not its own call without reaching the store, and passes a failure of the store on as unknown', async () => {
    const t = stand();
    const { plan, claim, ids } = await reservedRun(t, 12);
    const { seen, records } = watched(t);
    // Another envelope than the one reserved: refused here, nothing sent, nothing changed.
    const foreign = scopeOf(t, claim, plan, records, {
      attemptId: ids.attempt,
      envelopeHash: 'f'.repeat(64),
    });
    assert.equal((await create(t, claim, foreign)).dispatch, 'not_owner');
    // Another fence: the facts are refused to it, and the step sends nothing.
    const stale = scopeOf(t, { ...claim, fence: claim.fence + 1 }, plan, records);
    await assert.rejects(create(t, { ...claim, fence: claim.fence + 1 }, stale), FenceLostError);
    assert.deepEqual([seen.claims, seen.abandons, seen.records], [0, 0, 0]);
    assert.equal((await t.store.getAttempt(ids.attempt))?.dispatch, null);
    // A claim whose answer is lost is not a refusal, and the scope makes no other transition after it.
    const failing: M4aSendScopeDeps['records'] = {
      ...records,
      claimDispatch: () =>
        Promise.reject(new M4aCommitUnknownError('claimDispatch', ids.run, ids.attempt)),
    };
    const unknown = scopeOf(t, claim, plan, failing);
    const output = await create(t, claim, unknown);
    assert.deepEqual([output.dispatch, output.result.kind], ['claim_unknown', 'unknown']);
    const request = {
      runId: ids.run,
      attemptId: ids.attempt,
      envelopeHash: plan.binding.envelopeHash,
      fence: claim.fence,
      at: new Date(t.clock()).toISOString(),
    };
    assert.deepEqual(await unknown.sender.abandonDispatch(request), { kind: 'not_owner' });
    assert.deepEqual(await unknown.sender.claimDispatch(request), { kind: 'not_owner' });
    assert.deepEqual([seen.claims, seen.abandons], [0, 0]);
    assert.equal(t.emulator.mutations().total, 0);
  });

  it('drops its token when it is closed, and its handle is not the token', async () => {
    const t = stand();
    const { plan, claim, ids } = await reservedRun(t, 13);
    const { seen, records } = watched(t);
    const scope = scopeOf(t, claim, plan, records);
    const request = {
      runId: ids.run,
      attemptId: ids.attempt,
      envelopeHash: plan.binding.envelopeHash,
      fence: claim.fence,
      at: new Date(t.clock()).toISOString(),
    };
    const answer = await scope.sender.claimDispatch(request);
    assert.ok(answer.kind === 'claimed');
    const [token] = seen.tokens;
    assert.ok(token !== undefined && answer.sendToken !== token);
    const result = { ...request, sendToken: token, answer: null };
    // The store's own token is no key to the scope.
    assert.deepEqual(await scope.sender.recordSendResult(result), { kind: 'not_owner' });
    scope.close();
    assert.deepEqual(
      await scope.sender.recordSendResult({ ...result, sendToken: answer.sendToken }),
      { kind: 'not_owner' },
    );
    await assert.rejects(scope.sender.reserved(ids.run));
    await assert.rejects(scope.settle({ outcome: lost(13) }));
    assert.equal(seen.records, 0);
    assert.equal(t.emulator.mutations().total, 0);
  });

  it('still reads the attempt after its send, and a second call sends nothing', async () => {
    const t = stand();
    const { plan, claim } = await reservedRun(t, 14);
    assert.equal((await create(t, claim, scopeOf(t, claim, plan))).dispatch, 'sent');
    const again = scopeOf(t, claim, plan);
    const facts = await again.sender.reserved(claim.runId);
    assert.deepEqual(facts?.plan, plan);
    const second = await create(t, claim, again);
    assert.deepEqual([second.dispatch, second.result.kind], ['not_owner', 'unknown']);
    assert.equal(t.emulator.mutations().creates, 1);
  });

  it('closes the attempt without a send when a fact changed after planning', async () => {
    type Change = (t: Stand) => void;
    type Read = (read: M4aExecutionRead) => M4aExecutionRead;
    const installed =
      (patch: Partial<M4aInstallation>): Change =>
      (t) => {
        t.installation.value = { ...t.installation.value, ...patch };
      };
    const cases: readonly (readonly [string, Change, Read?])[] = [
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
      const output = await create(t, claim, scopeOf(t, claim, plan));
      assert.deepEqual([output.dispatch, output.result.kind], ['abandoned', 'refused'], label);
      assert.equal((await t.store.getAttempt(ids.attempt))?.dispatch?.kind, 'abandoned', label);
      assert.equal(t.emulator.mutations().total, 0, label);
    }
  });
});

describe('the trusted source of an M4a observation', () => {
  it('records the live finding of this call, dated before the receiver was asked', async () => {
    const t = stand();
    const { plan, claim, ids } = await reservedRun(t, 20);
    assert.equal((await create(t, claim, scopeOf(t, claim, plan))).dispatch, 'sent');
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
      await adapterOf(t, slow).verifyAndRecord(claim, {
        attemptId: ids.attempt,
        purpose: 'verify_apply',
        observationId: OTHER_ID,
      }),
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
    const look = recordedOf(
      await adapterOf(t).verifyAndRecord(claim, {
        attemptId: ids.attempt,
        purpose: 'verify_apply',
        observationId: OTHER_ID,
      }),
    );
    assert.deepEqual([look.slot, look.noLateWriter], ['absent', 'not_proven']);
  });

  it('reads the record back by its one ID after a lost answer, and writes the same look again, never a new one', async () => {
    const t = stand();
    const { plan, claim, ids } = await reservedRun(t, 22);
    assert.equal((await create(t, claim, scopeOf(t, claim, plan))).dispatch, 'sent');
    let looks = 0;
    const counting: M4aReceiverPort = {
      ...t.emulator.port,
      observe: (request) => {
        looks += 1;
        return t.emulator.port.observe(request);
      },
    };
    const adapter = adapterOf(t, counting);
    const request = {
      attemptId: ids.attempt,
      purpose: 'verify_apply',
      observationId: OTHER_ID,
    } as const;
    // The write committed and its answer was lost: the record is read back by its ID.
    t.emulator.clock.advance(SEC);
    t.fault.operation = 'recordHeldObservation';
    t.fault.phase = 'after';
    const first = await adapter.verifyAndRecord(claim, request);
    assert.equal(first.kind === 'recorded' && first.replayed, true);
    // The write did not commit: nothing is found, the failure is passed on, and the next call writes the same sealed
    // look (its time too), without asking the receiver again.
    const second = { ...request, observationId: m4aIds(22).decisionKey };
    t.emulator.clock.advance(SEC);
    const asked = t.clock();
    t.fault.operation = 'recordHeldObservation';
    t.fault.phase = 'before';
    await assert.rejects(adapter.verifyAndRecord(claim, second), M4aCommitUnknownError);
    t.emulator.clock.advance(SEC);
    const again = recordedOf(await adapter.verifyAndRecord(claim, second));
    assert.equal(again.observedAt, asked);
    assert.equal(looks, 2);
    assert.equal((await t.store.listObservations(ids.run)).length, 2);
    // The same ID for another verification is refused.
    await assert.rejects(
      adapter.verifyAndRecord(claim, { ...second, purpose: 'verify_rollback' }),
      InvalidDataError,
    );
  });

  it('records only the verification of the reserved attempt, and nothing in the disabled build', async () => {
    const t = stand();
    const { claim, ids } = await reservedRun(t, 23);
    const adapter = adapterOf(t);
    for (const request of [
      { attemptId: OTHER_ID, purpose: 'verify_apply', observationId: OTHER_ID },
      { attemptId: ids.attempt, purpose: 'verify_rollback', observationId: OTHER_ID },
      { attemptId: ids.attempt, purpose: 'inspect', observationId: OTHER_ID },
      { attemptId: ids.attempt, purpose: 'verify_apply', observationId: 'not-an-id' },
    ] as const) {
      await assert.rejects(adapter.verifyAndRecord(claim, request as never), InvalidDataError);
    }
    await assert.rejects(
      adapter.verifyAndRecord(
        { ...claim, fence: claim.fence + 1 },
        { attemptId: ids.attempt, purpose: 'verify_apply', observationId: OTHER_ID },
      ),
      FenceLostError,
    );
    const disabled = await adapterOf(t, DISABLED_M4A_RECEIVER).verifyAndRecord(claim, {
      attemptId: ids.attempt,
      purpose: 'verify_apply',
      observationId: OTHER_ID,
    });
    assert.equal(disabled.kind, 'not_observed');
    assert.deepEqual(await t.store.listObservations(ids.run), []);
  });
});
