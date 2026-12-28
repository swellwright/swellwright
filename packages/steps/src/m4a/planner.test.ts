import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { M4A_FIXTURES, M4A_SLOT, M4A_WORKFLOW_KEYS, M4aPlanSchema } from '@swellwright/contracts';
import {
  InvalidDataError,
  M4A_AUDIT_ACTIONS,
  M4aRefusedError,
  MemoryEngineDatabase,
  MemoryM4aOrchestrationStore,
  MemoryRunStore,
  canonicalJson,
  planHash,
  runLocksOf,
  type M4aGuardState,
  type M4aRunIds,
} from '@swellwright/engine';
import { m4aIssueAuthority } from '@swellwright/engine/m4a-authority-issuer';

import { id } from '../test-util.js';
import { m4aEnvelopeHash } from './envelope.js';
import {
  m4aRunPlanner,
  type M4aPlannerConfig,
  type M4aPlanningFacts,
  type M4aPlanningFactsSource,
} from './planner.js';

const T0 = Date.parse('2026-12-26T10:00:00.000Z');
const MIN = 60_000;
const FIXTURE = M4A_FIXTURES.runs.succeeded.plan.binding;

const CONFIG: M4aPlannerConfig = {
  mode: 'emulator',
  targetAlias: 'lab-one',
  targetEpoch: 3,
  admissionGeneration: 2,
  labSetRevision: FIXTURE.labSetRevision,
  hostPin: FIXTURE.hostPin,
  accessRevision: FIXTURE.accessRevision,
  destinationRevision: FIXTURE.destinationRevision,
  helperDigest: FIXTURE.helperDigest,
  windowMs: 60 * MIN,
};

const IDS: M4aRunIds = {
  runId: id(0x101),
  attemptId: id(0x102),
  approvalId: id(0x103),
};

/** The stored snapshot the facts are. */
const EVIDENCE = id(0x104);

/** The facts of a target the lab set holds, with an empty slot (or the marker of `owner`). */
function facts(owner: string | null = null): M4aPlanningFacts {
  return {
    evidenceId: EVIDENCE,
    labSet: {
      revision: CONFIG.labSetRevision,
      member: {
        targetAlias: CONFIG.targetAlias,
        targetEpoch: CONFIG.targetEpoch,
        hostPin: CONFIG.hostPin,
        identity: 'verified',
        tag: 'sw-lab',
        scope: [M4A_SLOT],
      },
    },
    preimage:
      owner === null
        ? { slot: 'absent', ownerAttemptId: null, ledger: 'consistent' }
        : { slot: 'present_owned', ownerAttemptId: owner, ledger: 'consistent' },
    takenAt: T0 - MIN,
    evidenceExpiresAt: T0 + 45 * MIN,
    clockUncertaintyMs: 0,
  };
}

function source(
  value: M4aPlanningFacts,
): M4aPlanningFactsSource & { readonly calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    facts: () => {
      calls += 1;
      return Promise.resolve(value);
    },
  };
}

const FREE: M4aGuardState = { state: 'free' };

const refusedWith =
  (code: string) =>
  (error: unknown): boolean => {
    assert.ok(error instanceof M4aRefusedError, String(error));
    assert.equal(error.code, code);
    return true;
  };

describe('the M4a planner of the server', () => {
  it('plans an apply from the registered workflow, with the locks of its steps, a sealed envelope and the ids', async () => {
    const planner = m4aRunPlanner(CONFIG, source(facts()));
    assert.deepEqual(await planner.slotOf({ idempotencyKey: id(0x105) }), {
      targetEpoch: 3,
      slot: M4A_SLOT,
    });
    const planned = await planner.plan({
      request: { idempotencyKey: id(0x105) },
      ids: IDS,
      now: T0,
      guard: FREE,
    });
    assert.equal(planned.runPlan.workflowKey, M4A_WORKFLOW_KEYS.apply);
    assert.equal(planned.risk, 'high');
    assert.ok(planned.runPlan.locks.length > 0);
    assert.equal(
      canonicalJson(runLocksOf(planned.runPlan.steps)),
      canonicalJson(planned.runPlan.locks),
    );
    assert.equal(planned.plan.planHash, planHash(planned.runPlan));
    const binding = planned.plan.binding;
    assert.equal(binding.envelopeHash, m4aEnvelopeHash(binding));
    assert.deepEqual(
      [binding.runId, binding.attemptId, binding.evidenceId, binding.rollbackOfAttemptId],
      [IDS.runId, IDS.attemptId, EVIDENCE, null],
    );
    assert.equal(binding.notBefore, new Date(T0).toISOString());
    assert.equal(binding.notAfter, new Date(T0 + 60 * MIN).toISOString());
    assert.ok(M4aPlanSchema.safeParse(planned.plan).success);
  });

  it('plans a rollback of the named create attempt', async () => {
    const source0 = id(0x99);
    const planner = m4aRunPlanner(CONFIG, source(facts(source0)));
    const planned = await planner.plan({
      request: { idempotencyKey: id(0x105), sourceAttemptId: source0 },
      ids: IDS,
      now: T0,
      guard: FREE,
    });
    assert.equal(planned.runPlan.workflowKey, M4A_WORKFLOW_KEYS.rollback);
    assert.equal(planned.plan.binding.rollbackOfAttemptId, source0);
    assert.equal(planned.plan.direction, 'rollback');
  });

  it('refuses what the policy blocks at the plan: a held guard, an entry in the slot, a target outside the lab set', async () => {
    const planner = m4aRunPlanner(CONFIG, source(facts()));
    await assert.rejects(
      planner.plan({
        request: { idempotencyKey: id(0x105) },
        ids: IDS,
        now: T0,
        guard: { state: 'held', attemptId: id(0x777) },
      }),
      refusedWith('m4a_guard_held'),
    );
    await assert.rejects(
      m4aRunPlanner(CONFIG, source(facts(id(0x778)))).plan({
        request: { idempotencyKey: id(0x105) },
        ids: IDS,
        now: T0,
        guard: FREE,
      }),
      refusedWith('m4a_slot_blocked'),
    );
    await assert.rejects(
      m4aRunPlanner(CONFIG, source({ ...facts(), labSet: { revision: 5, member: null } })).plan({
        request: { idempotencyKey: id(0x105) },
        ids: IDS,
        now: T0,
        guard: FREE,
      }),
      refusedWith('m4a_admission_refused'),
    );
  });

  it('names in the envelope the stored snapshot its facts came from, and plans nothing without one', async () => {
    // Another snapshot, another evidence: the envelope follows the facts, never an ID chosen apart from them.
    const other = id(0x1f4);
    const planned = await m4aRunPlanner(
      CONFIG,
      source({ ...facts(), evidenceId: other, evidenceExpiresAt: T0 + 30 * MIN }),
    ).plan({ request: { idempotencyKey: id(0x105) }, ids: IDS, now: T0, guard: FREE });
    assert.equal(planned.plan.binding.evidenceId, other);
    assert.equal(planned.plan.binding.evidenceExpiresAt, new Date(T0 + 30 * MIN).toISOString());
    for (const evidenceId of [
      undefined,
      '',
      'not-a-uuid',
      other.toUpperCase(),
      IDS.runId,
      IDS.approvalId,
    ]) {
      await assert.rejects(
        m4aRunPlanner(
          CONFIG,
          source({ ...facts(), evidenceId } as unknown as M4aPlanningFacts),
        ).plan({
          request: { idempotencyKey: id(0x105) },
          ids: IDS,
          now: T0,
          guard: FREE,
        }),
        InvalidDataError,
        String(evidenceId),
      );
    }
    // A snapshot of unknown time, or one taken after the plan is made, is no evidence to plan on.
    for (const takenAt of [undefined, Number.NaN, 1.5, T0 + 1]) {
      await assert.rejects(
        m4aRunPlanner(CONFIG, source({ ...facts(), takenAt } as unknown as M4aPlanningFacts)).plan({
          request: { idempotencyKey: id(0x105) },
          ids: IDS,
          now: T0,
          guard: FREE,
        }),
        InvalidDataError,
        String(takenAt),
      );
    }
  });

  it('plans nothing in the disabled build, and reads no facts for it', async () => {
    const facts0 = source(facts());
    const planner = m4aRunPlanner({ ...CONFIG, mode: 'disabled' }, facts0);
    await assert.rejects(
      planner.slotOf({ idempotencyKey: id(0x105) }),
      refusedWith('m4a_disabled'),
    );
    await assert.rejects(
      planner.plan({ request: { idempotencyKey: id(0x105) }, ids: IDS, now: T0, guard: FREE }),
      refusedWith('m4a_disabled'),
    );
    assert.equal(facts0.calls(), 0);
  });
});

describe('the M4a planner of the server in the request transaction', () => {
  const OWNER = { id: id(0xa1), name: 'owner' };
  const SESSION = id(0xb1);

  function setup(config: M4aPlannerConfig) {
    const database = new MemoryEngineDatabase({ clock: () => T0 });
    database.sessions.set(SESSION, {
      sessionId: SESSION,
      userId: OWNER.id,
      actor: OWNER,
      role: 'owner',
      userActive: true,
      stage: 'active',
      expiresAt: T0 + 60 * MIN,
      absoluteExpiresAt: T0 + 120 * MIN,
      elevatedUntil: T0 + 10 * MIN,
      sameEpoch: true,
      credentialEpoch: '1',
    });
    const store = new MemoryM4aOrchestrationStore(database, m4aRunPlanner(config, source(facts())));
    return { store, runs: new MemoryRunStore(database) };
  }

  const request = (store: MemoryM4aOrchestrationStore) =>
    store.requestRun({
      request: { idempotencyKey: id(0x105) },
      ids: IDS,
      authority: m4aIssueAuthority({
        sessionId: SESSION,
        userId: OWNER.id,
        sessionEpoch: '1',
        operation: 'request',
        subject: id(0x105),
        context: null,
        // The exact command, as the API's boundary binds it.
        command: { request: { idempotencyKey: id(0x105) } },
      }),
    });

  it('creates the run its plan was made for, which the transaction checks once more', async () => {
    const { store, runs } = setup(CONFIG);
    const write = await request(store);
    assert.equal(write.run.state, 'awaiting_approval');
    assert.equal(write.request.plan.binding.runId, IDS.runId);
    assert.equal((await runs.getRun(IDS.runId))?.planHash, write.request.plan.planHash);
    assert.deepEqual(
      store.listAudit().map((entry) => M4A_AUDIT_ACTIONS[entry.fact.kind]),
      ['m4a.run.requested'],
    );
  });

  it('writes nothing at all in the disabled build', async () => {
    const { store, runs } = setup({ ...CONFIG, mode: 'disabled' });
    await assert.rejects(request(store), refusedWith('m4a_disabled'));
    assert.equal(await runs.getRun(IDS.runId), null);
    assert.equal(await store.findRequest(id(0x105)), null);
    assert.deepEqual(store.listAudit(), []);
  });
});
