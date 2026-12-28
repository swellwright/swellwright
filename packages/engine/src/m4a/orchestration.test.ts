import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { M4A_WORKFLOW_KEYS } from '@swellwright/contracts';

import { MemoryEngineDatabase, MemoryRunStore } from '../memory-store.js';
import type { RunRecord } from '../store.js';
import { FakeClock } from '../testing/fixtures.js';
import {
  m4aAuthorityFor,
  m4aBoundPlan,
  m4aCommandBound,
  m4aRunIdsOf,
  m4aSessionRow,
  m4aTestPlanner,
  runM4aOrchestrationContract,
} from '../testing/m4a-orchestration-contract.js';
import { m4aClaimOf, m4aIds, m4aPlan, m4aRunBinding } from '../testing/m4a-store-contract.js';
import { InvalidDataError } from '../store.js';
import { MemoryM4aOrchestrationStore, MemoryM4aStore } from './memory-store.js';
import { m4aIssueObservation, m4aUnsealObservation } from './observation-seal.js';
import { m4aIssueNoEffect, m4aUnsealNoEffect, type M4aNoEffectToSeal } from './no-effect-seal.js';
import { m4aIssueRevocationAck, m4aUnsealRevocationAck } from './revocation-seal.js';
import {
  M4aAuthorityError,
  m4aClaimNext,
  m4aIssueAuthority,
  type M4aRunUnit,
} from './orchestration.js';
import { M4A_AUDIT_ACTIONS, M4aRefusedError, type NewM4aObservation } from './records.js';
import { M4aGenericEntryError } from './workflow.js';

const T0 = Date.parse('2026-12-26T10:00:00.000Z');
const MIN = 60_000;
const REQUESTER = { id: '0193f5a0-7b3c-7000-8000-0000000000a2', name: 'operator' } as const;
const REQUESTER_SESSION = '0193f5a0-7b3c-7000-8000-0000000000b2';
const OWNER = { id: '0193f5a0-7b3c-7000-8000-0000000000a1', name: 'owner' } as const;
const OWNER_SESSION = '0193f5a0-7b3c-7000-8000-0000000000b1';

runM4aOrchestrationContract('memory', (options) => {
  const database = new MemoryEngineDatabase({ clock: options.clock });
  const store = new MemoryM4aOrchestrationStore(database, options.planner, {
    audit: () => {
      if (options.failAudit?.() === true) {
        throw new Error('the audit store is down');
      }
    },
    ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
    ...(options.installation === undefined ? {} : { installation: options.installation }),
  });
  return Promise.resolve({
    store,
    runs: new MemoryRunStore(database),
    audit: () =>
      Promise.resolve(
        store.listAudit().map((entry) => ({
          seq: entry.seq,
          action: M4A_AUDIT_ACTIONS[entry.fact.kind],
        })),
      ),
    sessions: {
      put: (row) => {
        database.sessions.set(row.sessionId, structuredClone(row));
        return Promise.resolve();
      },
      remove: (sessionId) => {
        database.sessions.delete(sessionId);
        return Promise.resolve();
      },
    },
  });
});

/** A database with the two owners' sessions, at `T0`. */
function databaseAt(clock = new FakeClock(T0)): MemoryEngineDatabase {
  const database = new MemoryEngineDatabase({ clock: clock.now });
  database.sessions.set(OWNER_SESSION, m4aSessionRow(OWNER_SESSION, OWNER));
  database.sessions.set(REQUESTER_SESSION, m4aSessionRow(REQUESTER_SESSION, REQUESTER));
  return database;
}

const request = (store: MemoryM4aOrchestrationStore, n: number) =>
  store.requestRun({
    request: { idempotencyKey: m4aIds(n).key },
    ids: m4aRunIdsOf(n),
    authority: m4aAuthorityFor('request', m4aIds(n).key, REQUESTER_SESSION, REQUESTER),
  });

/** A run row of an M4a apply in `state`, for a fake unit. */
const rowOf = (id: string, state: RunRecord['state']): RunRecord => ({
  id,
  workflowKey: M4A_WORKFLOW_KEYS.apply,
  params: null,
  plan: { workflowKey: M4A_WORKFLOW_KEYS.apply, params: null, steps: [], locks: [] } as never,
  planHash: 'a'.repeat(64),
  state,
  risk: 'high',
  requestedBy: null,
  createdAt: T0,
  startedAt: null,
  finishedAt: null,
  cancelRequestedAt: null,
  pauseRequestedAt: null,
  workerId: null,
  leaseExpiresAt: null,
  fence: 0,
  waiting: null,
  retryAfter: null,
});

/**
 * A unit of the claim that answers only what the claim may ask, and writes down the order of its locks: the rows of each
 * run, read after read (the last one repeats), and every other call refused.
 */
function claimUnit(
  rows: Readonly<Record<string, readonly RunRecord[]>>,
  options: { readonly afterLocks?: number } = {},
) {
  const calls: string[] = [];
  const reads = new Map<string, number>();
  /** The store's clock: it moves while the claim waits for the resource locks, when a test says so. */
  let time = T0 + MIN;
  const writes: { readonly patch: unknown; readonly at: number | null }[] = [];
  const answer: Record<string, (...args: never[]) => unknown> = {
    readClock: () => time,
    now: () => time,
    claimCandidates: () => Promise.resolve(Object.keys(rows)),
    tryLockRun: (id: string) => {
      calls.push(`tryLockRun ${id}`);
      return Promise.resolve(true);
    },
    runRecord: (id: string) => {
      const n = reads.get(id) ?? 0;
      reads.set(id, n + 1);
      const list = rows[id] ?? [];
      return Promise.resolve(list[Math.min(n, list.length - 1)] ?? null);
    },
    request: () =>
      Promise.resolve({
        direction: 'apply',
        plan: { planHash: 'a'.repeat(64) },
        targetEpoch: 3,
        slot: 'lab-marker',
      }),
    decision: () => Promise.resolve({ decision: 'approved' }),
    lockSlot: () => {
      calls.push('lockSlot');
      return Promise.resolve();
    },
    lockResources: (run: RunRecord) => {
      calls.push(`lockResources ${run.id}`);
      time = options.afterLocks ?? time;
      return Promise.resolve();
    },
    updateRun: (_id: string, patch: unknown) => {
      writes.push({ patch, at: null });
      return Promise.resolve();
    },
    emit: (_id: string, at: number) => {
      writes.push({ patch: null, at });
      return Promise.resolve(1);
    },
    steps: () => Promise.resolve([]),
  };
  const unit = new Proxy({} as M4aRunUnit, {
    get: (_target, name) => {
      if (typeof name !== 'string' || name === 'then') {
        return undefined;
      }
      return answer[name] ?? (() => Promise.reject(new Error(`the claim may not call ${name}`)));
    },
  });
  return { unit, calls, writes };
}

describe('the M4a claim and its locks', () => {
  it('drops a candidate that cannot be taken before any slot or resource lock', async () => {
    const stale = m4aIds(40).run;
    const ended = m4aIds(41).run;
    const { unit, calls } = claimUnit({
      [stale]: [rowOf(stale, 'cancelled')],
      [ended]: [rowOf(ended, 'succeeded')],
    });
    assert.equal(await m4aClaimNext(unit, { workerId: 'm4a-worker-a', leaseMs: 10 * MIN }), null);
    assert.deepEqual(calls, [`tryLockRun ${stale}`, `tryLockRun ${ended}`]);
  });

  it('never goes on to another candidate once it holds the slot and resource locks of one', async () => {
    const first = m4aIds(42).run;
    const other = m4aIds(43).run;
    const { unit, calls } = claimUnit({
      // Claimable at the selection, not at the reading after the locks (which a real store cannot even show).
      [first]: [rowOf(first, 'queued'), rowOf(first, 'cancelled')],
      [other]: [rowOf(other, 'queued')],
    });
    assert.equal(await m4aClaimNext(unit, { workerId: 'm4a-worker-a', leaseMs: 10 * MIN }), null);
    assert.deepEqual(calls, [`tryLockRun ${first}`, 'lockSlot', `lockResources ${first}`]);
  });

  it('gives the lease from the time after the locks, not from the time of the selection', async () => {
    const id = m4aIds(44).run;
    // The claim selects at T0 + 1 min and waits for the resource locks until T0 + 5 min.
    const after = T0 + 5 * MIN;
    const claimed = { ...rowOf(id, 'running'), fence: 1, workerId: 'm4a-worker-a' };
    const { unit, writes } = claimUnit(
      { [id]: [rowOf(id, 'queued'), rowOf(id, 'queued'), claimed] },
      { afterLocks: after },
    );
    const got = await m4aClaimNext(unit, { workerId: 'm4a-worker-a', leaseMs: 10 * MIN });
    assert.equal(got?.kind, 'claimed');
    const [update, event] = writes;
    assert.deepEqual(update?.patch, {
      state: 'running',
      workerId: 'm4a-worker-a',
      leaseExpiresAt: after + 10 * MIN,
      fence: 1,
      waiting: null,
      retryAfter: null,
      startedAt: after,
    });
    assert.equal(event?.at, after);
  });
});

describe('the M4a orchestration in memory', () => {
  it('keeps the record-only writes of PR 3 away from a store that shares the run store’s database', async () => {
    const database = databaseAt();
    const store = m4aCommandBound(new MemoryM4aOrchestrationStore(database, m4aTestPlanner()));
    const ids = m4aIds(30);
    await assert.rejects(store.registerRun(ids.run, m4aRunBinding(30)), M4aGenericEntryError);
    await assert.rejects(store.setRun(ids.run, { state: 'running' }), M4aGenericEntryError);
    await request(store, 30);
    // Every record writer that would leave the run behind, or that only a later slice may call, is refused here.
    const refusals: readonly (() => Promise<unknown>)[] = [
      () =>
        store.recordRequest({
          request: { idempotencyKey: m4aIds(31).key },
          plan: m4aPlan(31),
          approvalId: m4aIds(31).approval,
          requestedBy: null,
        }),
      () =>
        store.recordDecision({
          runId: ids.run,
          request: {
            decision: 'approve',
            idempotencyKey: ids.decisionKey,
            planHash: m4aBoundPlan(30).plan.planHash,
            envelopeHash: ids.envelopeHash,
          },
          actor: OWNER,
          stepUp: true,
        }),
      () =>
        store.requestRevocation({
          runId: ids.run,
          request: {
            decision: 'revoke',
            idempotencyKey: ids.decisionKey,
            approvalId: ids.approval,
          },
          actor: OWNER,
        } as never),
      () =>
        store.recordRevocationEffect({
          approvalId: ids.approval,
          receiverSeq: 1,
          effectiveAt: T0,
        }),
      () => store.reserve({ runId: ids.run, actor: OWNER }),
      () => store.recordEvidence({} as never),
      () => store.recordOutcome({} as never),
      () => store.resolveNoEffect({} as never),
    ];
    for (const refusal of refusals) {
      await assert.rejects(refusal(), M4aGenericEntryError);
    }
    assert.equal(await store.getDecision(ids.run), null);
  });

  it('keeps one set of M4a records per database: a second store sees the first one’s guard and records', async () => {
    const clock = new FakeClock(T0);
    const database = databaseAt(clock);
    const a = m4aCommandBound(new MemoryM4aOrchestrationStore(database, m4aTestPlanner()));
    const b = m4aCommandBound(new MemoryM4aOrchestrationStore(database, m4aTestPlanner()));
    const first = await request(a, 32);
    // The key, the request and its audit are the database's: the other store replays them and writes nothing new.
    const replay = await request(b, 32);
    assert.equal(replay.replayed, true);
    assert.equal(replay.run.id, first.run.id);
    assert.deepEqual(b.listAudit(), a.listAudit());
    assert.equal(a.listAudit().length, 1);
    assert.equal((await b.findRequest(m4aIds(32).key))?.runId, first.run.id);
    // A record-only store over the same database cannot write around them either.
    const records = new MemoryM4aStore({ database });
    await assert.rejects(
      records.reserve({ runId: first.run.id, actor: OWNER }),
      M4aGenericEntryError,
    );
    // The stores read the database's clock: no store keeps a clock of its own over a database.
    assert.throws(() => new MemoryM4aStore({ database, clock: () => T0 - MIN }));
    clock.time = T0 + 5 * MIN;
    const decided = await b.decide({
      runId: first.run.id,
      request: {
        decision: 'reject',
        idempotencyKey: m4aIds(32).decisionKey,
        planHash: m4aBoundPlan(32).plan.planHash,
      },
      authority: m4aAuthorityFor('reject', first.run.id),
    });
    assert.equal(decided.decision.decidedAt, T0 + 5 * MIN);
    assert.equal((await a.getDecision(first.run.id))?.decidedAt, T0 + 5 * MIN);
  });

  it('keeps one guard per slot for every store over a database: a second store cannot reserve while the first holds it', async () => {
    const clock = new FakeClock(T0);
    const database = databaseAt(clock);
    const runs = new MemoryRunStore(database);
    const a = m4aCommandBound(new MemoryM4aOrchestrationStore(database, m4aTestPlanner()));
    const b = m4aCommandBound(new MemoryM4aOrchestrationStore(database, m4aTestPlanner()));
    const approve = async (store: MemoryM4aOrchestrationStore, n: number) => {
      const plan = m4aBoundPlan(n).plan;
      await store.decide({
        runId: m4aIds(n).run,
        request: {
          decision: 'approve',
          idempotencyKey: m4aIds(n).decisionKey,
          planHash: plan.planHash,
          envelopeHash: plan.binding.envelopeHash,
        },
        authority: m4aAuthorityFor('approve', m4aIds(n).run),
      });
    };
    const claimWith = async (store: MemoryM4aOrchestrationStore, worker: string) => {
      const got = await store.claimNextM4a({ workerId: worker, leaseMs: 10 * MIN });
      assert.equal(got?.kind, 'claimed');
      const claim = got.claimed.claim;
      assert.equal((await runs.acquireLocks(claim, { now: clock.time, ttlMs: 10 * MIN })).ok, true);
      return claim;
    };
    // The first store sends run 36 and its outcome is lost: the run waits for a person, the guard of the slot stays held.
    await request(a, 36);
    clock.time = T0 + MIN;
    await approve(a, 36);
    clock.time = T0 + 2 * MIN;
    const first = await claimWith(a, 'm4a-worker-a');
    assert.equal(first.runId, m4aIds(36).run);
    assert.equal((await a.reserveForExecution({ claim: first, actor: OWNER })).kind, 'reserved');
    const sent = await a.claimDispatch(
      m4aClaimOf(36, T0 + 2 * MIN, {
        fence: first.fence,
        envelopeHash: m4aBoundPlan(36).plan.binding.envelopeHash,
      }),
    );
    assert.equal(sent.kind, 'claimed');
    await a.recordSendResult({
      runId: m4aIds(36).run,
      attemptId: m4aIds(36).attempt,
      fence: first.fence,
      sendToken: sent.sendToken,
      answer: null,
    });
    const lost = await a.settle({
      claim: first,
      outcome: {
        attemptId: m4aIds(36).attempt,
        outcome: 'lost',
        failure: null,
        uncertainty: 'admission',
        unverified: [],
        verifiedByObservationId: null,
        confirmation: null,
        terminal: null,
      },
      sendToken: sent.sendToken,
    });
    assert.equal(lost.attempt.release, null);
    // The second store asks for run 37 on the same slot, and its executor holds it with its locks: the guard refuses it.
    clock.time = T0 + 3 * MIN;
    await request(b, 37);
    await approve(b, 37);
    const second = await claimWith(b, 'm4a-worker-b');
    assert.equal(second.runId, m4aIds(37).run);
    await assert.rejects(
      b.reserveForExecution({ claim: second, actor: OWNER }),
      (error: unknown) => {
        assert.ok(error instanceof M4aRefusedError, String(error));
        assert.equal(error.code, 'm4a_guard_held');
        return true;
      },
    );
    assert.equal(await b.getAttempt(m4aIds(37).attempt), null);
  });

  it('names where the request came from on every audit fact of a transaction a person started', async () => {
    const database = databaseAt();
    const store = m4aCommandBound(new MemoryM4aOrchestrationStore(database, m4aTestPlanner()));
    const ids = m4aIds(33);
    await store.requestRun({
      request: { idempotencyKey: ids.key },
      ids: m4aRunIdsOf(33),
      authority: m4aIssueAuthority({
        sessionId: REQUESTER_SESSION,
        userId: REQUESTER.id,
        sessionEpoch: '1',
        operation: 'request',
        subject: ids.key,
        context: { ip: '192.0.2.44', requestId: 'req-33' },
      }),
    });
    const [entry] = store.listAudit();
    assert.deepEqual(entry?.fact.context, { ip: '192.0.2.44', requestId: 'req-33' });
    assert.equal(entry.fact.kind, 'request');
    assert.deepEqual(entry.fact.actor, REQUESTER);
    // The run's timeline is the run store's own, read through it.
    const events = await new MemoryRunStore(database).listEvents(ids.run, 0, 10);
    assert.deepEqual(
      events.map((event) => event.type),
      ['run.created', 'run.request_approval'],
    );
  });

  it('seals an authority over all its fields, and refuses a grant that is not well formed', () => {
    const grant = {
      sessionId: OWNER_SESSION,
      userId: OWNER.id,
      sessionEpoch: '1',
      operation: 'cancel' as const,
      subject: m4aIds(34).run,
      context: null,
    };
    const authority = m4aIssueAuthority(grant);
    assert.match(authority.seal, /^[0-9a-f]{64}$/);
    assert.ok(Object.isFrozen(authority));
    assert.notEqual(m4aIssueAuthority({ ...grant, subject: m4aIds(35).run }).seal, authority.seal);
    for (const bad of [
      { ...grant, sessionId: 'not-a-uuid' },
      { ...grant, sessionEpoch: '-1' },
      { ...grant, sessionEpoch: '01' },
      { ...grant, operation: 'resolve_no_effect' as never },
      { ...grant, subject: '' },
    ]) {
      assert.throws(
        () => m4aIssueAuthority(bad),
        (error: unknown) => !(error instanceof M4aAuthorityError),
      );
    }
  });
});

describe('the issuer of a person’s M4a authority', () => {
  it('is not in the public index of the engine, only behind its own entry', async () => {
    const index: Record<string, unknown> = await import('../index.js');
    assert.equal('m4aIssueAuthority' in index, false);
    const entry = await import('../m4a-authority-issuer.js');
    assert.equal(entry.m4aIssueAuthority, m4aIssueAuthority);
  });
});

describe('the seal of an M4a observation', () => {
  const look = (): NewM4aObservation => ({
    observationId: m4aIds(36).decisionKey,
    runId: m4aIds(36).run,
    attemptId: m4aIds(36).attempt,
    purpose: 'verify_apply',
    observedAt: T0,
    targetAlias: 'lab-one',
    targetEpoch: 3,
    accessRevision: 4,
    destinationRevision: 7,
    slot: 'present_owned',
    ownerAttemptId: m4aIds(36).attempt,
    unrelatedEntries: 'unchanged',
    noLateWriter: 'proven',
    ledger: 'consistent',
  });

  it('is not in the public index of the engine: its issuer is behind its own entry, its check is not exported', async () => {
    const index: Record<string, unknown> = await import('../index.js');
    for (const name of ['m4aIssueObservation', 'm4aUnsealObservation']) {
      assert.equal(name in index, false, name);
    }
    const entry: Record<string, unknown> = await import('../m4a-observation-issuer.js');
    assert.equal(entry['m4aIssueObservation'], m4aIssueObservation);
    assert.deepEqual(Object.keys(entry), ['m4aIssueObservation']);
  });

  const ENVELOPE = 'a'.repeat(64);

  it('covers every field and the envelope, is a frozen copy, and is checked field for field', () => {
    const given = { ...look(), envelopeHash: ENVELOPE };
    const sealed = m4aIssueObservation(given);
    assert.ok(Object.isFrozen(sealed));
    assert.match(sealed.seal, /^[0-9a-f]{64}$/);
    // A change of the caller's object afterwards is not what was sealed.
    (given as { ledger: string }).ledger = 'missing';
    assert.equal(sealed.ledger, 'consistent');
    // The envelope is returned beside the observation, never as one of its recorded fields.
    assert.deepEqual(m4aUnsealObservation(sealed), { observation: look(), envelopeHash: ENVELOPE });
    for (const key of [...Object.keys(look()), 'envelopeHash'] as (keyof typeof sealed)[]) {
      const changed = { ...sealed, [key]: key === 'observedAt' ? T0 + 1 : 'x' };
      assert.throws(() => m4aUnsealObservation(changed), InvalidDataError, key);
    }
    for (const incomplete of [
      { ...look(), envelopeHash: ENVELOPE, ledger: undefined },
      look(),
      { ...look(), envelopeHash: 7 },
    ]) {
      assert.throws(() => m4aIssueObservation(incomplete as never), InvalidDataError);
    }
  });
});

describe('the seal of a receiver’s acknowledgement of a revocation', () => {
  const ack = () => ({
    runId: m4aIds(37).run,
    approvalId: m4aIds(37).approval,
    idempotencyKey: m4aIds(37).decisionKey,
    targetEpoch: 3,
    receiverSeq: 12,
    effectiveAt: '2026-12-26T10:00:00.000Z',
  });

  it('is not in the public index of the engine: its issuer is behind its own entry, its check is not exported', async () => {
    const index: Record<string, unknown> = await import('../index.js');
    for (const name of ['m4aIssueRevocationAck', 'm4aUnsealRevocationAck']) {
      assert.equal(name in index, false, name);
    }
    const entry: Record<string, unknown> = await import('../m4a-revocation-issuer.js');
    assert.equal(entry['m4aIssueRevocationAck'], m4aIssueRevocationAck);
    assert.deepEqual(Object.keys(entry), ['m4aIssueRevocationAck']);
  });

  it('covers every field, is a frozen copy, and is checked field for field', () => {
    const given = ack();
    const sealed = m4aIssueRevocationAck(given);
    assert.ok(Object.isFrozen(sealed));
    assert.match(sealed.seal, /^[0-9a-f]{64}$/);
    // A change of the caller's object afterwards is not what was sealed.
    given.receiverSeq = 1;
    assert.equal(sealed.receiverSeq, 12);
    assert.deepEqual(m4aUnsealRevocationAck(sealed), ack());
    assert.deepEqual(m4aUnsealRevocationAck(structuredClone(sealed)), ack());
    for (const key of Object.keys(ack()) as (keyof ReturnType<typeof ack>)[]) {
      const changed = {
        ...sealed,
        [key]: key === 'targetEpoch' || key === 'receiverSeq' ? sealed[key] + 1 : 'x',
      };
      assert.throws(() => m4aUnsealRevocationAck(changed), InvalidDataError, key);
      const missing = Object.fromEntries(Object.entries(sealed).filter(([name]) => name !== key));
      assert.throws(() => m4aUnsealRevocationAck(missing), InvalidDataError, key);
    }
    // The seal in other letters is not the seal.
    assert.throws(
      () => m4aUnsealRevocationAck({ ...sealed, seal: sealed.seal.toUpperCase() }),
      InvalidDataError,
    );
    for (const incomplete of [
      { ...ack(), receiverSeq: undefined },
      { ...ack(), targetEpoch: '3' },
      { ...ack(), effectiveAt: 12 },
    ]) {
      assert.throws(() => m4aIssueRevocationAck(incomplete as never), InvalidDataError);
    }
  });
});

describe('the seal of the evidence of no effect of a lost attempt', () => {
  const evidence = (): M4aNoEffectToSeal => ({
    evidenceId: m4aIds(38).decisionKey,
    observationId: m4aIds(38).key,
    runId: m4aIds(38).run,
    attemptId: m4aIds(38).attempt,
    purpose: 'reconcile',
    observedAt: T0,
    targetAlias: 'lab-one',
    targetEpoch: 3,
    accessRevision: 4,
    destinationRevision: 7,
    slot: 'absent',
    ownerAttemptId: null,
    unrelatedEntries: 'unchanged',
    noLateWriter: 'proven',
    ledger: 'consistent',
    hostPin: 'SHA256:abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPA',
    envelopeHash: 'a'.repeat(64),
    operation: 'create',
    approvalId: m4aIds(38).approval,
    sourceAttemptId: null,
    refusalSeq: 12,
  });

  it('is not in the public index of the engine: its issuer is behind its own entry, its check is not exported', async () => {
    const index: Record<string, unknown> = await import('../index.js');
    for (const name of ['m4aIssueNoEffect', 'm4aUnsealNoEffect']) {
      assert.equal(name in index, false, name);
    }
    const entry: Record<string, unknown> = await import('../m4a-no-effect-issuer.js');
    assert.equal(entry['m4aIssueNoEffect'], m4aIssueNoEffect);
    assert.deepEqual(Object.keys(entry), ['m4aIssueNoEffect']);
  });

  it('covers every field, is a frozen copy, and is checked field for field', () => {
    const given = evidence();
    const sealed = m4aIssueNoEffect(given);
    assert.ok(Object.isFrozen(sealed));
    assert.match(sealed.seal, /^[0-9a-f]{64}$/);
    // A change of the caller's object afterwards is not what was sealed.
    (given as { refusalSeq: number }).refusalSeq = 1;
    assert.equal(sealed.refusalSeq, 12);
    const {
      evidenceId,
      hostPin,
      envelopeHash,
      operation,
      approvalId,
      sourceAttemptId,
      refusalSeq,
      ...look
    } = evidence();
    assert.deepEqual(m4aUnsealNoEffect(structuredClone(sealed)), {
      evidenceId,
      observation: look,
      hostPin,
      envelopeHash,
      refusal: { operation, approvalId, sourceAttemptId, refusalSeq },
    });
    // A look with no refusal of the attempt is sealed too: every name of a refusal null, and no refusal unsealed.
    const without = m4aIssueNoEffect({
      ...evidence(),
      operation: null,
      approvalId: null,
      sourceAttemptId: null,
      refusalSeq: null,
    });
    assert.deepEqual(m4aUnsealNoEffect(structuredClone(without)), {
      evidenceId,
      observation: look,
      hostPin,
      envelopeHash,
      refusal: null,
    });
    for (const key of Object.keys(evidence()) as (keyof M4aNoEffectToSeal)[]) {
      const value = sealed[key];
      const changed = { ...sealed, [key]: typeof value === 'number' ? value + 1 : 'x' };
      assert.throws(() => m4aUnsealNoEffect(changed), InvalidDataError, key);
      const missing = Object.fromEntries(Object.entries(sealed).filter(([name]) => name !== key));
      assert.throws(() => m4aUnsealNoEffect(missing), InvalidDataError, key);
    }
    assert.throws(() => m4aUnsealNoEffect({ ...sealed, extra: 1 }), InvalidDataError);
    assert.throws(
      () => m4aUnsealNoEffect({ ...sealed, seal: sealed.seal.toUpperCase() }),
      InvalidDataError,
    );
    for (const incomplete of [
      { ...evidence(), refusalSeq: undefined },
      { ...evidence(), approvalId: { id: 'x' } },
    ]) {
      assert.throws(() => m4aIssueNoEffect(incomplete as never), InvalidDataError);
    }
  });
});
