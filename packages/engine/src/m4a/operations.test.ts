// The rules of the dispatch transition on a unit of work of their own, so that each condition is seen alone: a store can
// reach some of them only together with another (an attempt that no longer holds its slot has also been resolved).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { m4aClaimOf, m4aIds, m4aPlan } from '../testing/m4a-store-contract.js';
import { stageDispatch, type M4aUnit } from './operations.js';
import type {
  M4aAttemptRecord,
  M4aDispatchRecord,
  M4aRequestRecord,
  M4aSlotHead,
} from './records.js';

const T0 = Date.parse('2026-12-26T10:00:00.000Z');
const ids = m4aIds(1);

const attempt: M4aAttemptRecord = {
  attemptId: ids.attempt,
  runId: ids.run,
  approvalId: ids.approval,
  direction: 'apply',
  rollbackOfAttemptId: null,
  targetEpoch: 3,
  slot: 'lab-marker',
  generation: 1,
  reservedAt: T0,
  reservedBy: null,
  eventSeq: 2,
  auditSeq: 3,
  dispatch: null,
  outcome: null,
  resolution: null,
  release: null,
};

const request: M4aRequestRecord = {
  runId: ids.run,
  idempotencyKey: ids.key,
  requestDigest: `v1:${'0'.repeat(64)}`,
  direction: 'apply',
  plan: m4aPlan(1),
  approvalId: ids.approval,
  attemptId: ids.attempt,
  rollbackOfRunId: null,
  rollbackOfAttemptId: null,
  targetEpoch: 3,
  slot: 'lab-marker',
  requestedBy: null,
  requestedAt: T0,
  auditSeq: 1,
};

/** A unit that holds one reserved attempt of a held run; `head` says who holds the slot. */
function unitWith(head: M4aSlotHead | null): { unit: M4aUnit; written: M4aDispatchRecord[] } {
  const written: M4aDispatchRecord[] = [];
  const unused = (): Promise<never> => Promise.reject(new Error('not used by the transition'));
  const unit: M4aUnit = {
    lockKey: () => Promise.resolve(),
    lockRun: () => Promise.resolve(),
    lockSlot: () => Promise.resolve(),
    run: () =>
      Promise.resolve({
        workflowKey: request.plan.workflowKey,
        planHash: request.plan.planHash,
        state: 'running',
        workerId: 'worker-a',
        leaseExpiresAt: T0 + 60 * 60_000,
        fence: 0,
      }),
    keyOwner: unused,
    request: () => Promise.resolve(request),
    requestByAttempt: unused,
    rollbacksOf: unused,
    decision: unused,
    revocation: unused,
    attempt: () => Promise.resolve(attempt),
    slotHead: () => Promise.resolve(head),
    observation: unused,
    observationsOf: unused,
    newerObservation: unused,
    evidence: unused,
    evidenceUsed: unused,
    emit: () => Promise.resolve(4),
    audit: unused,
    insertKey: unused,
    insertRequest: unused,
    insertDecision: unused,
    insertRevocation: unused,
    insertRevocationEffect: unused,
    insertAttempt: unused,
    insertDispatch: (_attempt, _request, dispatch) => {
      written.push(dispatch);
      return Promise.resolve();
    },
    insertObservation: unused,
    insertEvidence: unused,
    insertOutcome: unused,
    insertResolution: unused,
  };
  return { unit, written };
}

describe('the dispatch transition on its own unit', () => {
  for (const [name, head] of [
    [
      'another attempt holds the slot',
      { attemptId: m4aIds(2).attempt, generation: 2, released: false },
    ],
    [
      'the guard of the attempt is released',
      { attemptId: ids.attempt, generation: 1, released: true },
    ],
    ['the slot has no holder at all', null],
  ] as const) {
    it(`is not the owner when ${name}, and writes nothing`, async () => {
      for (const kind of ['claimed', 'abandoned'] as const) {
        const { unit, written } = unitWith(head);
        assert.equal(await stageDispatch(unit, m4aClaimOf(1, T0 + 60_000), kind), 'not_owner');
        assert.deepEqual(written, []);
      }
    });
  }

  it('stages the transition when the attempt holds its slot, and never answers claimed itself', async () => {
    for (const kind of ['claimed', 'abandoned'] as const) {
      const { unit, written } = unitWith({
        attemptId: ids.attempt,
        generation: 1,
        released: false,
      });
      // Over a unit that has not committed, the answer is `staged`: no form of it authorizes a send.
      assert.equal(await stageDispatch(unit, m4aClaimOf(1, T0 + 60_000), kind), 'staged');
      assert.deepEqual(written, [
        { kind, at: T0 + 60_000, fence: 0, eventSeq: kind === 'claimed' ? 4 : null },
      ]);
    }
  });
});
