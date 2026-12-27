// The M4a steps over a real store (ADR 0057): the emulator's own answers, through the create step, into a store of the
// engine, whose trusted clock is the emulator's (every time the store decides on or keeps is read from it). Both the
// store in memory (this package's tests) and the one over PostgreSQL (`apps/api`) run them, so what a receiver really
// answers is what the store must take as the outcome of an attempt. Synthetic values only.
//
// Usage: `runM4aStepStoreScenarios('memory', (clock) => Promise.resolve({ ... }))` inside a test file.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { M4A_FIXTURES, M4A_SLOT } from '@swellwright/contracts';
import {
  InvalidDataError,
  type M4aFailureConfirmation,
  type M4aStore,
  type NewM4aOutcome,
} from '@swellwright/engine';

import { createM4aEmulator, type M4aReceiverEmulator } from '../emulator/receiver.js';
import type { M4aDispatchStepOutput, M4aSenderPort } from '../m4a/steps.js';
import { m4aCreateStep } from '../m4a/steps.js';
import { envelope, id, senderFacts, stepContext } from '../test-util.js';

export interface M4aStepStoreUnderTest {
  readonly store: M4aStore;
  /** Makes the row of the run, as the run store would, awaiting approval and unheld. */
  readonly createRun: (
    runId: string,
    binding: { readonly workflowKey: string; readonly planHash: string },
  ) => Promise<void>;
  /** Changes the row of the run as the run store would (a claim of the run by its executor). */
  readonly setRun: (
    runId: string,
    change: {
      readonly state?: string;
      readonly workerId?: string | null;
      readonly leaseExpiresAt?: number | null;
      readonly fence?: number;
    },
  ) => Promise<void>;
  readonly close?: () => Promise<void>;
}

/** Makes a store whose trusted clock is `clock` (the emulator's true time: the clock of the control plane). */
export type MakeM4aStepStore = (clock: () => number) => Promise<M4aStepStoreUnderTest>;

const OWNER = { id: '0193f5a0-7b3c-7000-8000-0000000000a1', name: 'owner' };
/** The revisions every envelope of these scenarios is planned with (`envelope` of the test utilities). */
const PLANNED = M4A_FIXTURES.runs.succeeded.plan.binding;

/**
 * What a caller records for the attempt from the create step's output. Only a refusal the receiver recorded (it has a
 * place in the receiver order) is offered as the confirmation of no effect; anything else is `lost`, and the guard stays.
 */
function outcomeOf(output: M4aDispatchStepOutput, attemptId: string): NewM4aOutcome {
  if (output.dispatch === 'abandoned') {
    // The store closed the attempt without a send: the sender's refusal is its outcome, and there is no answer to name.
    return {
      attemptId,
      outcome: 'failed',
      failure: 'definite_rejection',
      uncertainty: null,
      unverified: [],
      verifiedByObservationId: null,
      terminal: null,
      confirmation: null,
    };
  }
  const recorded =
    output.answer?.kind === 'refused' && output.answer.receiverSeq !== null ? output.answer : null;
  return {
    attemptId,
    outcome: recorded !== null ? 'failed' : 'lost',
    failure: recorded !== null ? 'definite_rejection' : null,
    uncertainty: recorded !== null ? null : 'admission',
    unverified: [],
    verifiedByObservationId: null,
    terminal: null,
    confirmation: recorded,
  };
}

/** An approved, reserved apply on the emulator's target, held by its executor, and the create step run against it. */
async function sent(
  t: M4aStepStoreUnderTest,
  emulator: M4aReceiverEmulator,
  n: number,
  before: (emulator: M4aReceiverEmulator) => void,
  beforeClaim: (emulator: M4aReceiverEmulator) => void = () => undefined,
) {
  const sealed = envelope(emulator, 'apply', n);
  const runId = sealed.binding.runId;
  const now = () => emulator.clock.now();
  await t.createRun(runId, {
    workflowKey: sealed.plan.workflowKey,
    planHash: sealed.plan.planHash,
  });
  await t.store.recordRequest({
    request: { idempotencyKey: id(n + 0x10) },
    plan: sealed.plan,
    approvalId: sealed.claim.id,
    requestedBy: null,
  });
  await t.store.recordDecision({
    runId,
    request: {
      decision: 'approve',
      idempotencyKey: id(n + 0x11),
      planHash: sealed.plan.planHash,
      envelopeHash: sealed.binding.envelopeHash,
    },
    actor: OWNER,
    stepUp: true,
  });
  await t.store.reserve({ runId, actor: OWNER });
  await t.setRun(runId, {
    state: 'running',
    workerId: 'worker-a',
    leaseExpiresAt: now() + 60 * 60_000,
    fence: 1,
  });
  emulator.clock.advance(60_000);
  before(emulator);
  // The facts the policy reads come from the reservation; the one transition of the send is the store's own.
  const sender: M4aSenderPort = {
    reserved: () => Promise.resolve(senderFacts(emulator, sealed)),
    // `beforeClaim` runs after the step's own check and before the store's transition.
    claimDispatch: (request) => {
      beforeClaim(emulator);
      return t.store.claimDispatch(request);
    },
    abandonDispatch: (request) => t.store.abandonDispatch(request),
    recordSendResult: (request) => t.store.recordSendResult(request),
  };
  const ctx = stepContext(runId, emulator.port, sender, now);
  const output = await m4aCreateStep.apply(ctx, {
    targetAlias: sealed.plan.targetAlias,
    slot: M4A_SLOT,
  });
  emulator.clock.advance(1_000);
  return { sealed, output, attemptId: sealed.binding.attemptId };
}

export function runM4aStepStoreScenarios(
  label: string,
  make: MakeM4aStepStore,
  options: { readonly skip?: string | false } = {},
): void {
  describe(`the M4a create step over the store (${label})`, { skip: options.skip ?? false }, () => {
    it('ends the attempt failed and releases its guard on a refusal the receiver recorded', async () => {
      const emulator = createM4aEmulator();
      const t = await make(() => emulator.clock.now());
      try {
        const { output, attemptId, sealed } = await sent(t, emulator, 0x700, (e) => {
          e.setAuthorityAvailable(false);
        });
        assert.equal(output.dispatch, 'sent');
        assert.ok(output.answer?.kind === 'refused');
        assert.notEqual(output.answer.receiverSeq, null);
        const write = await t.store.recordOutcome(outcomeOf(output, attemptId));
        assert.equal(write.record.outcome?.outcome, 'failed');
        assert.equal(write.record.outcome.guard, 'released');
        assert.deepEqual(write.record.outcome.confirmation, output.answer);
        assert.equal(write.record.release?.kind, 'outcome');
        assert.deepEqual(await t.store.slotHead(sealed.binding.targetEpoch, M4A_SLOT), {
          attemptId,
          generation: 1,
          released: true,
        });
      } finally {
        await t.close?.();
      }
    });

    it('ends the attempt succeeded on the receiver’s terminal answer for it, and on no other answer', async () => {
      const emulator = createM4aEmulator();
      const t = await make(() => emulator.clock.now());
      try {
        const { output, attemptId, sealed } = await sent(t, emulator, 0xa00, () => undefined);
        assert.equal(output.dispatch, 'sent');
        assert.ok(output.answer?.kind === 'terminal');
        assert.equal(output.result.kind, 'terminal');
        const answer = output.answer;
        const look = await t.store.recordObservation({
          observationId: id(0xa20),
          runId: sealed.binding.runId,
          attemptId,
          purpose: 'verify_apply',
          observedAt: emulator.clock.now(),
          targetAlias: sealed.plan.targetAlias,
          targetEpoch: sealed.binding.targetEpoch,
          accessRevision: sealed.binding.accessRevision,
          destinationRevision: sealed.binding.destinationRevision,
          slot: 'present_owned',
          ownerAttemptId: attemptId,
          unrelatedEntries: 'unchanged',
          noLateWriter: 'proven',
          ledger: 'consistent',
        });
        emulator.clock.advance(1_000);
        const offer = (terminal: NewM4aOutcome['terminal']): NewM4aOutcome => ({
          attemptId,
          outcome: 'succeeded',
          failure: null,
          uncertainty: null,
          unverified: [],
          verifiedByObservationId: look.record.observationId,
          confirmation: null,
          terminal,
        });
        // The receiver's answer with the effect of a remove, or for another attempt, is not this create's answer.
        for (const bad of [
          { ...answer, effect: 'removed' as const },
          { ...answer, attemptId: id(0xa30) },
        ]) {
          await assert.rejects(t.store.recordOutcome(offer(bad)), InvalidDataError);
        }
        assert.equal((await t.store.getAttempt(attemptId))?.outcome, null);
        // The answer exactly as the port gave it is what the store takes, and keeps.
        const write = await t.store.recordOutcome(offer(answer));
        assert.equal(write.record.outcome?.outcome, 'succeeded');
        assert.equal(write.record.outcome.guard, 'released');
        assert.deepEqual(write.record.outcome.terminal, {
          ...answer,
          admission: {
            admittedAt: Date.parse(answer.admission.admittedAt),
            receiverSeq: answer.admission.receiverSeq,
          },
        });
      } finally {
        await t.close?.();
      }
    });

    it('keeps the guard of an attempt whose refusal the receiver could not record', async () => {
      const emulator = createM4aEmulator();
      const t = await make(() => emulator.clock.now());
      try {
        const { output, attemptId, sealed } = await sent(t, emulator, 0x800, (e) => {
          e.failLedgerWrites();
        });
        assert.equal(output.dispatch, 'sent');
        assert.ok(output.answer?.kind === 'refused');
        assert.equal(output.answer.receiverSeq, null);
        // Neither the step nor the store takes an unrecorded refusal as final: the attempt is unknown, then lost.
        assert.deepEqual(output.result, { kind: 'unknown', uncertainty: 'admission' });
        const offered = {
          ...outcomeOf(output, attemptId),
          outcome: 'failed' as const,
          failure: 'definite_rejection' as const,
          uncertainty: null,
          confirmation: output.answer as unknown as M4aFailureConfirmation,
        };
        await assert.rejects(t.store.recordOutcome(offered), InvalidDataError);
        assert.equal((await t.store.getAttempt(attemptId))?.outcome, null);
        const lost = await t.store.recordOutcome(outcomeOf(output, attemptId));
        assert.equal(lost.record.outcome?.outcome, 'lost');
        assert.equal(lost.record.outcome.guard, 'retained');
        assert.equal(lost.record.release, null);
        assert.equal(
          (await t.store.slotHead(sealed.binding.targetEpoch, M4A_SLOT))?.released,
          false,
        );
      } finally {
        await t.close?.();
      }
    });

    it('keeps the refusal of an attempt whose access and destination both changed, and releases its guard', async () => {
      const emulator = createM4aEmulator();
      const t = await make(() => emulator.clock.now());
      try {
        const { output, attemptId, sealed } = await sent(t, emulator, 0x900, (e) => {
          // The control plane's facts still carry the envelope's revisions; the receiver has newer ones of both.
          e.setAccess({
            accessRevision: PLANNED.accessRevision + 1,
            destinationRevision: PLANNED.destinationRevision + 1,
          });
        });
        assert.equal(output.dispatch, 'sent');
        assert.ok(output.answer?.kind === 'refused');
        assert.deepEqual(output.answer.refusal.checks, ['revision_changed']);
        assert.deepEqual(output.answer.refusal.staleReasons, [
          'access_revision_changed',
          'destination_revision_changed',
        ]);
        assert.equal(output.result.kind, 'refused');
        const write = await t.store.recordOutcome(outcomeOf(output, attemptId));
        assert.equal(write.record.outcome?.outcome, 'failed');
        assert.equal(write.record.outcome.guard, 'released');
        assert.deepEqual(write.record.outcome.confirmation, output.answer);
        assert.equal(
          (await t.store.slotHead(sealed.binding.targetEpoch, M4A_SLOT))?.released,
          true,
        );
      } finally {
        await t.close?.();
      }
    });

    it('closes an attempt whose approval ends between the step’s check and the claim, and sends nothing', async () => {
      const emulator = createM4aEmulator();
      const t = await make(() => emulator.clock.now());
      try {
        const { output, attemptId, sealed } = await sent(
          t,
          emulator,
          0xa00,
          () => undefined,
          (e) => {
            // The step judged the approval at 10:01; the store's clock is past its end (10:15) at the claim.
            e.clock.advance(15 * 60_000);
          },
        );
        assert.equal(output.dispatch, 'abandoned');
        assert.equal(output.answer, null);
        assert.ok(output.result.kind === 'refused');
        assert.equal(output.result.refusal.cause, 'sender_policy');
        assert.equal(emulator.mutations().total, 0);
        assert.deepEqual(emulator.pending(), []);
        const attempt = await t.store.getAttempt(attemptId);
        assert.equal(attempt?.dispatch?.kind, 'abandoned');
        const write = await t.store.recordOutcome(outcomeOf(output, attemptId));
        assert.equal(write.record.outcome?.guard, 'released');
        assert.equal(
          (await t.store.slotHead(sealed.binding.targetEpoch, M4A_SLOT))?.released,
          true,
        );
      } finally {
        await t.close?.();
      }
    });
  });
}
