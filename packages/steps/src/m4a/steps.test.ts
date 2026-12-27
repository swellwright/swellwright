import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  M4A_FIXTURES,
  M4A_WORKFLOW_KEYS,
  M4aBindingSchema,
  M4aObservationViewSchema,
  type M4aBinding,
} from '@swellwright/contracts';
import {
  StepRegistry,
  WorkflowRegistry,
  planHash,
  planRun,
  type PlanContext,
} from '@swellwright/engine';

import { createM4aEmulator, type M4aReceiverEmulator } from '../emulator/receiver.js';
import { MemorySender, at, envelope, id, senderFacts, stepContext } from '../test-util.js';
import {
  M4A_ENVELOPE_FIELDS,
  m4aEnvelopeHash,
  m4aEnvelopeText,
  sealM4aBinding,
} from './envelope.js';
import {
  DISABLED_M4A_RECEIVER,
  M4A_DEFAULT_MODE,
  m4aReceiverFor,
  m4aRefusal,
  type M4aDispatchResult,
  type M4aReceiverPort,
} from './port.js';
import {
  M4A_STEP_KEYS,
  M4aApplyParamsSchema,
  M4aDispatchStepOutputSchema,
  M4aMarkerStepInputSchema,
  M4aObserveStepInputSchema,
  M4aRemoveStepInputSchema,
  M4aRollbackParamsSchema,
  classifyM4aAnswer,
  m4aCreateStep,
  m4aObserveStep,
  m4aRemoveStep,
  registerM4a,
  type M4aStepPorts,
} from './steps.js';

const MARKER = { targetAlias: 'lab-one', slot: 'lab-marker' } as const;

/** The emulator's port, counting the requests handed to the transport. */
function counting(emulator: M4aReceiverEmulator) {
  const calls = { create: 0, remove: 0 };
  const port: M4aReceiverPort = {
    mode: 'emulator',
    dispatchCreate: (request) => {
      calls.create += 1;
      return emulator.port.dispatchCreate(request);
    },
    dispatchRemove: (request) => {
      calls.remove += 1;
      return emulator.port.dispatchRemove(request);
    },
    observe: (request) => emulator.port.observe(request),
  };
  return { port, calls };
}

/** A receiver that answers every dispatch with `answer`, whatever was sent. */
const answering = (emulator: M4aReceiverEmulator, answer: M4aDispatchResult): M4aReceiverPort => ({
  mode: 'emulator',
  dispatchCreate: () => Promise.resolve(answer),
  dispatchRemove: () => Promise.resolve(answer),
  observe: (request) => emulator.port.observe(request),
});

/** A create and its verification, then a remove and its verification, through the steps, on one emulator. */
async function applied() {
  const emulator = createM4aEmulator();
  const sender = new MemorySender();
  const create = envelope(emulator, 'apply', 0x100);
  sender.reserve(senderFacts(emulator, create));
  emulator.clock.advance(60_000);
  const ctx = stepContext(create.binding.runId, emulator.port, sender, () => emulator.clock.now());
  const output = await m4aCreateStep.apply(ctx, MARKER);
  return { emulator, sender, create, ctx, output };
}

describe('the M4a steps', () => {
  it('create the marker once, and a fresh observation shows it owned by the attempt', async () => {
    const { emulator, sender, create, ctx, output } = await applied();
    assert.equal(output.dispatch, 'sent');
    assert.equal(output.attemptId, create.binding.attemptId);
    assert.equal(output.result.kind, 'terminal');
    assert.deepEqual(sender.dispatched, [create.binding.attemptId]);
    assert.equal(emulator.mutations().creates, 1);
    assert.ok(m4aCreateStep.output.parse(output));

    emulator.clock.advance(5_000);
    const seen = await m4aObserveStep.apply(ctx, { ...MARKER, purpose: 'verify_apply' });
    assert.equal(seen.result.kind, 'terminal');
    assert.ok(seen.observation !== null);
    M4aObservationViewSchema.parse(seen.observation);
    assert.equal(seen.observation.slot, 'present_owned');
    assert.equal(seen.observation.ownerAttemptId, create.binding.attemptId);
    assert.equal(seen.observation.noLateWriter, 'proven');
    assert.equal(seen.observation.ledger, 'consistent');
    assert.equal(seen.observation.observedAt, new Date(emulator.clock.now()).toISOString());
    assert.equal(emulator.mutations().total, 1, 'looking changes nothing');
  });

  it('remove exactly the marker of the create attempt, and the slot is empty with the rest unchanged', async () => {
    const { emulator, create } = await applied();
    const sender = new MemorySender();
    const remove = envelope(emulator, 'rollback', 0x200, {
      rollbackOfAttemptId: create.binding.attemptId,
      decidedAt: '2026-12-26T10:01:00Z',
    });
    sender.reserve(senderFacts(emulator, remove));
    const ctx = stepContext(remove.binding.runId, emulator.port, sender, () =>
      emulator.clock.now(),
    );
    const output = await m4aRemoveStep.apply(ctx, {
      ...MARKER,
      rollbackOfAttemptId: create.binding.attemptId,
    });
    assert.ok(output.result.kind === 'terminal');
    assert.equal(output.result.effect, 'removed');
    const seen = await m4aObserveStep.apply(ctx, { ...MARKER, purpose: 'verify_rollback' });
    assert.equal(seen.observation?.slot, 'absent');
    assert.equal(seen.observation.unrelatedEntries, 'unchanged');
    assert.equal(seen.observation.noLateWriter, 'proven');
    assert.deepEqual(
      emulator.mutations().log.map((item) => item.kind),
      ['create', 'remove'],
    );
  });

  it('send nothing when no attempt was reserved for the run, and close nothing', async () => {
    const emulator = createM4aEmulator();
    const sender = new MemorySender();
    const ctx = stepContext(id(0x300), emulator.port, sender, () => emulator.clock.now());
    const output = await m4aCreateStep.apply(ctx, MARKER);
    assert.deepEqual(
      { dispatch: output.dispatch, kind: output.result.kind, attemptId: output.attemptId },
      { dispatch: 'no_attempt', kind: 'unknown', attemptId: null },
    );
    assert.equal(output.senderRefusal?.code, 'm4a_commit_unknown');
    assert.ok(m4aCreateStep.output.parse(output));
    assert.deepEqual(sender.dispatched, []);
    assert.deepEqual(emulator.pending(), []);
    assert.equal(emulator.mutations().total, 0);
  });

  it('close a reservation of another target, slot or attempt to undo without a send', async () => {
    const emulator = createM4aEmulator();
    const create = envelope(emulator, 'apply', 0x310);
    for (const step of ['other target', 'as remove'] as const) {
      const sender = new MemorySender().reserve(senderFacts(emulator, create));
      const ctx = stepContext(create.binding.runId, emulator.port, sender, () =>
        emulator.clock.now(),
      );
      // A create plan does not run for another target, nor as a remove.
      const output =
        step === 'other target'
          ? await m4aCreateStep.apply(ctx, { ...MARKER, targetAlias: 'lab-two' })
          : await m4aRemoveStep.apply(ctx, { ...MARKER, rollbackOfAttemptId: id(0x999) });
      assert.equal(output.dispatch, 'abandoned', step);
      assert.equal(
        output.result.kind === 'refused' && output.result.refusal.cause,
        'binding_mismatch',
      );
      assert.ok(m4aCreateStep.output.parse(output));
      assert.deepEqual(sender.dispatched, []);
      assert.deepEqual(sender.abandoned, [create.binding.attemptId]);
    }
    assert.equal(emulator.mutations().total, 0);
  });

  it('send nothing that the control plane already knows is refused, and close it in the store', async () => {
    const emulator = createM4aEmulator();
    const create = envelope(emulator, 'apply', 0x320);
    const cases = [
      [
        senderFacts(emulator, create, { approval: { ...create.fact, revocation: 'effective' } }),
        'abandoned',
      ],
      // Without the guard the attempt is not the store's to close either: nothing is final.
      [senderFacts(emulator, create, { guard: { state: 'free' } }), 'not_owner'],
      [senderFacts(emulator, create, { clockUncertaintyMs: null }), 'abandoned'],
      [
        senderFacts(emulator, create, {
          preimage: { slot: 'present_foreign', ownerAttemptId: null, ledger: 'consistent' },
        }),
        'abandoned',
      ],
    ] as const;
    for (const [facts, dispatch] of cases) {
      const sender = new MemorySender().reserve(facts);
      const ctx = stepContext(create.binding.runId, emulator.port, sender, () =>
        emulator.clock.now(),
      );
      const output = await m4aCreateStep.apply(ctx, MARKER);
      assert.equal(output.dispatch, dispatch);
      assert.equal(output.senderRefusal?.cause, 'sender_policy');
      assert.equal(output.result.kind, dispatch === 'abandoned' ? 'refused' : 'unknown');
      assert.ok(m4aCreateStep.output.parse(output));
      assert.deepEqual(sender.dispatched, []);
    }
    // Late on the control plane's clock: 10:15 is the end of the approval.
    const sender = new MemorySender().reserve(senderFacts(emulator, create));
    emulator.clock.advance(15 * 60_000);
    const late = await m4aCreateStep.apply(
      stepContext(create.binding.runId, emulator.port, sender, () => emulator.clock.now()),
      MARKER,
    );
    assert.equal(late.dispatch, 'abandoned');
    assert.deepEqual(late.result.kind === 'refused' && late.result.refusal.checks, [
      'approval_too_old',
    ]);
    assert.deepEqual(emulator.pending(), []);
    assert.equal(emulator.mutations().total, 0);
  });

  it('do not call an attempt refused because a later executor finds its approval expired: the first may have sent it', async () => {
    const emulator = createM4aEmulator();
    const create = envelope(emulator, 'apply', 0x500);
    const sender = new MemorySender().reserve(senderFacts(emulator, create));
    const { port, calls } = counting(emulator);
    const ctx = stepContext(create.binding.runId, port, sender, () => emulator.clock.now());
    // The first executor creates the marker, and its answer is lost.
    emulator.planDeliveries({ reply: 'lost' });
    const first = await m4aCreateStep.apply(ctx, MARKER);
    assert.deepEqual([first.dispatch, first.result.kind], ['sent', 'unknown']);
    // The run is taken over after the end of the approval.
    emulator.clock.advance(20 * 60_000);
    sender.setFence(create.binding.runId, 2);
    const second = await m4aCreateStep.apply({ ...ctx, fence: 2 }, MARKER);
    assert.deepEqual([second.dispatch, second.result.kind], ['not_owner', 'unknown']);
    assert.deepEqual(second.senderRefusal?.checks, ['approval_too_old']);
    assert.ok(m4aCreateStep.output.parse(second));
    assert.deepEqual([calls.create, emulator.mutations().creates], [1, 1]);
    assert.equal(sender.state(create.binding.attemptId), 'dispatched');
    assert.deepEqual(sender.abandoned, []);
  });

  it('let no claim succeed once an attempt was abandoned, and no abandonment once it was claimed', async () => {
    const emulator = createM4aEmulator();
    const create = envelope(emulator, 'apply', 0x510);
    const sender = new MemorySender().reserve(senderFacts(emulator, create));
    const { port, calls } = counting(emulator);
    // One executor reads a clock past the end of the approval and closes the attempt; another, in time, would send it.
    const late = await m4aCreateStep.apply(
      stepContext(create.binding.runId, port, sender, () => emulator.clock.now() + 20 * 60_000),
      MARKER,
    );
    assert.equal(late.dispatch, 'abandoned');
    const inTime = await m4aCreateStep.apply(
      stepContext(create.binding.runId, port, sender, () => emulator.clock.now()),
      MARKER,
    );
    assert.deepEqual([inTime.dispatch, inTime.result.kind], ['not_owner', 'unknown']);
    assert.deepEqual([calls.create, emulator.mutations().total], [0, 0]);
    assert.deepEqual(sender.answers, ['abandoned', 'not_owner']);
  });

  it('close an attempt whose approval ended between its own check and the claim, only through the store', async () => {
    const emulator = createM4aEmulator();
    const create = envelope(emulator, 'apply', 0x550);
    const sender = new MemorySender().reserve(senderFacts(emulator, create));
    const { port, calls } = counting(emulator);
    // The step's own look finds the approval usable; at the claim the store's clock is past its end.
    sender.afterRead = () => {
      sender.approvalEnded = true;
    };
    const output = await m4aCreateStep.apply(
      stepContext(create.binding.runId, port, sender, () => emulator.clock.now()),
      MARKER,
    );
    assert.equal(output.dispatch, 'abandoned');
    assert.ok(output.result.kind === 'refused');
    assert.equal(output.result.refusal.cause, 'sender_policy');
    assert.equal(output.result.receiverSeq, null);
    assert.ok(m4aCreateStep.output.parse(output));
    assert.deepEqual(sender.answers, ['approval_unusable', 'abandoned']);
    assert.deepEqual(sender.abandoned, [create.binding.attemptId]);
    assert.deepEqual([calls.create, emulator.mutations().total], [0, 0]);

    // A competitor claims the attempt between the two answers: the abandonment is not this call's, and nothing of the
    // competitor's is touched or called final.
    const other = envelope(emulator, 'apply', 0x560);
    const competing = new MemorySender().reserve(senderFacts(emulator, other));
    competing.approvalEnded = true;
    competing.afterClaim = () => {
      competing.claimByAnother(other.binding.attemptId);
    };
    const lost = await m4aCreateStep.apply(
      stepContext(other.binding.runId, port, competing, () => emulator.clock.now()),
      MARKER,
    );
    assert.deepEqual([lost.dispatch, lost.result.kind], ['not_owner', 'unknown']);
    assert.ok(m4aCreateStep.output.parse(lost));
    assert.equal(competing.state(other.binding.attemptId), 'dispatched');
    assert.deepEqual(competing.abandoned, []);
    assert.deepEqual(competing.answers, ['approval_unusable', 'not_owner']);
    assert.equal(calls.create, 0);
  });

  it('send nothing and close nothing when the guard moves between the read of the facts and the transition', async () => {
    for (const clock of ['in time', 'late'] as const) {
      const emulator = createM4aEmulator();
      const create = envelope(emulator, 'apply', 0x520);
      const sender = new MemorySender().reserve(senderFacts(emulator, create));
      // The facts the step reads say the attempt holds the guard; by the time it acts another attempt holds it.
      sender.afterRead = () => {
        sender.moveGuard(id(0x999));
      };
      const { port, calls } = counting(emulator);
      const skew = clock === 'late' ? 20 * 60_000 : 0;
      const output = await m4aCreateStep.apply(
        stepContext(create.binding.runId, port, sender, () => emulator.clock.now() + skew),
        MARKER,
      );
      assert.deepEqual([output.dispatch, output.result.kind], ['not_owner', 'unknown'], clock);
      assert.deepEqual([calls.create, emulator.mutations().total], [0, 0], clock);
      assert.deepEqual([sender.dispatched, sender.abandoned], [[], []], clock);
    }
  });

  it('take no answer as the outcome of the attempt unless it names this attempt, this envelope and the effect', async () => {
    const emulator = createM4aEmulator();
    const create = envelope(emulator, 'apply', 0x530);
    const admission = { admittedAt: '2026-12-26T10:00:00.000Z', receiverSeq: 1 };
    const bound = {
      attemptId: create.binding.attemptId,
      envelopeHash: create.binding.envelopeHash,
    };
    const refusedBy = m4aRefusal('policy', 'm4a_admission_refused', { reason: 'window_closed' });
    const cases: [M4aDispatchResult, string][] = [
      [{ kind: 'terminal', ...bound, effect: 'removed', admission, replayed: false }, 'effect'],
      [
        {
          kind: 'terminal',
          ...bound,
          attemptId: id(0x999),
          effect: 'created',
          admission,
          replayed: false,
        },
        'admission',
      ],
      [
        {
          kind: 'refused',
          ...bound,
          envelopeHash: 'f'.repeat(64),
          refusal: refusedBy,
          replayed: false,
          receiverSeq: 1,
        },
        'admission',
      ],
      [{ kind: 'rejected', rejection: 'wrong_operation' }, 'admission'],
      // A refusal the receiver could not record (no place in its order): nothing in a ledger makes it final, so the
      // claimed attempt may still be admitted by a later delivery as far as the control plane can tell.
      [
        { kind: 'refused', ...bound, refusal: refusedBy, replayed: false, receiverSeq: null },
        'admission',
      ],
    ];
    for (const [answer, uncertainty] of cases) {
      const sender = new MemorySender().reserve(senderFacts(emulator, create));
      const output = await m4aCreateStep.apply(
        stepContext(create.binding.runId, answering(emulator, answer), sender, () =>
          emulator.clock.now(),
        ),
        MARKER,
      );
      assert.deepEqual(output.result, { kind: 'unknown', uncertainty }, answer.kind);
      assert.deepEqual(output.answer, answer);
      assert.ok(m4aCreateStep.output.parse(output));
    }
    // A refusal no receiver gives (a cause that is the sender's own, a check named twice, an attempt not in its canonical
    // form) is not an answer of the port: it cannot be read, so it proves nothing.
    for (const refusal of [
      m4aRefusal('sender_policy', 'm4a_admission_refused', { reason: 'window_closed' }),
      m4aRefusal('not_reserved', 'm4a_commit_unknown'),
      m4aRefusal('policy', 'm4a_approval_stale', {
        checks: ['revision_changed', 'revision_changed'],
      }),
      m4aRefusal('policy', 'm4a_guard_held', { attemptId: id(0x531).toUpperCase() }),
    ]) {
      const answer = {
        kind: 'refused',
        ...bound,
        refusal,
        replayed: false,
        receiverSeq: 2,
      } as unknown as M4aDispatchResult;
      const sender = new MemorySender().reserve(senderFacts(emulator, create));
      const output = await m4aCreateStep.apply(
        stepContext(create.binding.runId, answering(emulator, answer), sender, () =>
          emulator.clock.now(),
        ),
        MARKER,
      );
      assert.deepEqual(output.result, { kind: 'unknown', uncertainty: 'admission' }, refusal.cause);
      assert.equal(output.answer, null, refusal.cause);
      assert.ok(m4aCreateStep.output.parse(output));
    }
    // The same answers, bound to this attempt, are its outcome.
    for (const answer of [
      { kind: 'terminal', ...bound, effect: 'created', admission, replayed: false },
      { kind: 'refused', ...bound, refusal: refusedBy, replayed: false, receiverSeq: 1 },
    ] as const) {
      const sender = new MemorySender().reserve(senderFacts(emulator, create));
      const output = await m4aCreateStep.apply(
        stepContext(create.binding.runId, answering(emulator, answer), sender, () =>
          emulator.clock.now(),
        ),
        MARKER,
      );
      assert.equal(output.result.kind, answer.kind);
    }
    // Nor does the output schema let a final outcome stand on an answer of another attempt.
    const forged = {
      attemptId: create.binding.attemptId,
      dispatch: 'sent',
      senderRefusal: null,
      answer: { kind: 'rejected', rejection: 'wrong_operation' },
      result: { kind: 'terminal', effect: 'created', admission, replayed: false },
    };
    assert.equal(M4aDispatchStepOutputSchema.safeParse(forged).success, false);
    assert.equal(
      M4aDispatchStepOutputSchema.safeParse({ ...forged, dispatch: 'not_owner', answer: null })
        .success,
      false,
    );
    // Nor a final refusal of a sent attempt on an answer the receiver did not record.
    const unrecorded = {
      kind: 'refused',
      ...bound,
      refusal: refusedBy,
      replayed: false,
      receiverSeq: null,
    } as const;
    assert.equal(
      M4aDispatchStepOutputSchema.safeParse({
        attemptId: create.binding.attemptId,
        dispatch: 'sent',
        senderRefusal: null,
        answer: unrecorded,
        result: { kind: 'refused', refusal: refusedBy, replayed: false, receiverSeq: null },
      }).success,
      false,
    );
    // Nor a refusal, or a place in the receiver order, other than the ones the receiver gave.
    const recorded = { ...unrecorded, receiverSeq: 4 } as const;
    for (const result of [
      {
        kind: 'refused',
        refusal: m4aRefusal('sender_policy', 'm4a_admission_refused', { reason: 'window_closed' }),
        replayed: false,
        receiverSeq: 4,
      },
      { kind: 'refused', refusal: refusedBy, replayed: false, receiverSeq: 5 },
      { kind: 'refused', refusal: refusedBy, replayed: true, receiverSeq: 4 },
    ]) {
      assert.equal(
        M4aDispatchStepOutputSchema.safeParse({
          attemptId: create.binding.attemptId,
          dispatch: 'sent',
          senderRefusal: null,
          answer: recorded,
          result,
        }).success,
        false,
        JSON.stringify(result),
      );
    }
  });

  it('classify an answer with one pure rule, the same the step uses and a recovery will', () => {
    const emulator = createM4aEmulator();
    const create = envelope(emulator, 'apply', 0x570);
    const undo = envelope(emulator, 'rollback', 0x580, {
      rollbackOfAttemptId: create.binding.attemptId,
    });
    const admission = { admittedAt: '2026-12-26T10:00:00.000Z', receiverSeq: 3 };
    const bound = (binding: M4aBinding) => ({
      attemptId: binding.attemptId,
      envelopeHash: binding.envelopeHash,
    });
    const refusedBy = m4aRefusal('policy', 'm4a_admission_refused', { reason: 'window_closed' });
    const created = {
      kind: 'terminal',
      ...bound(create.binding),
      effect: 'created',
      admission,
      replayed: false,
    } as const;
    // No readable answer, an unknown one, a rejected delivery: unknown, whatever the attempt.
    assert.deepEqual(classifyM4aAnswer(null, create.binding, 'apply'), {
      kind: 'unknown',
      uncertainty: 'admission',
    });
    assert.deepEqual(
      classifyM4aAnswer({ kind: 'unknown', uncertainty: 'effect' }, create.binding, 'apply'),
      { kind: 'unknown', uncertainty: 'effect' },
    );
    assert.deepEqual(
      classifyM4aAnswer({ kind: 'rejected', rejection: 'disabled' }, create.binding, 'apply'),
      { kind: 'unknown', uncertainty: 'admission' },
    );
    // The terminal answer of the create is final for the create, and for nothing else: not for the remove of the same
    // marker, not in the other direction.
    assert.deepEqual(classifyM4aAnswer(created, create.binding, 'apply'), {
      kind: 'terminal',
      effect: 'created',
      admission,
      replayed: false,
    });
    assert.deepEqual(classifyM4aAnswer(created, undo.binding, 'rollback'), {
      kind: 'unknown',
      uncertainty: 'admission',
    });
    assert.deepEqual(classifyM4aAnswer(created, create.binding, 'rollback'), {
      kind: 'unknown',
      uncertainty: 'effect',
    });
    // A recorded refusal of this attempt and envelope is final; an unrecorded one is not.
    const refused = {
      kind: 'refused',
      ...bound(undo.binding),
      refusal: refusedBy,
      replayed: true,
      receiverSeq: 9,
    } as const;
    assert.deepEqual(classifyM4aAnswer(refused, undo.binding, 'rollback'), {
      kind: 'refused',
      refusal: refusedBy,
      replayed: true,
      receiverSeq: 9,
    });
    assert.deepEqual(
      classifyM4aAnswer({ ...refused, receiverSeq: null }, undo.binding, 'rollback'),
      { kind: 'unknown', uncertainty: 'admission' },
    );
    // What it returns is its own: changing the answer afterwards changes nothing it gave.
    const answer = structuredClone(created) as { admission: { receiverSeq: number } };
    const result = classifyM4aAnswer(answer as never, create.binding, 'apply');
    answer.admission.receiverSeq = 99;
    assert.equal(result.kind === 'terminal' && result.admission.receiverSeq, 3);
  });

  it('call it unknown when the store does not answer whether it closed the attempt', async () => {
    for (const failAbandon of ['throw', 'commit_then_throw'] as const) {
      const emulator = createM4aEmulator();
      const create = envelope(emulator, 'apply', 0x540);
      const sender = new MemorySender().reserve(senderFacts(emulator, create));
      sender.failAbandon = failAbandon;
      const output = await m4aCreateStep.apply(
        stepContext(
          create.binding.runId,
          emulator.port,
          sender,
          () => emulator.clock.now() + 20 * 60_000,
        ),
        MARKER,
      );
      assert.deepEqual([output.dispatch, output.result.kind], ['abandon_unknown', 'unknown']);
      assert.ok(m4aCreateStep.output.parse(output));
      assert.equal(emulator.mutations().total, 0);
    }
  });

  it('send nothing when the claim fails, and call it unknown, not refused, whether or not it committed', async () => {
    for (const failClaim of ['throw', 'commit_then_throw'] as const) {
      const emulator = createM4aEmulator();
      const create = envelope(emulator, 'apply', 0x330);
      const sender = new MemorySender().reserve(senderFacts(emulator, create));
      sender.failClaim = failClaim;
      const output = await m4aCreateStep.apply(
        stepContext(create.binding.runId, emulator.port, sender, () => emulator.clock.now()),
        MARKER,
      );
      assert.equal(output.dispatch, 'claim_unknown');
      assert.deepEqual(output.result, { kind: 'unknown', uncertainty: 'send' });
      assert.ok(m4aCreateStep.output.parse(output));
      assert.deepEqual(emulator.pending(), []);
      assert.equal(emulator.mutations().total, 0);
      // With no answer of the store there is no send token either: nothing is recorded as this caller's result.
      assert.equal(sender.results.size, 0);
    }
  });

  it('record what came back as the winner’s result, with the token of its claim, before it is called final', async () => {
    const { sender, create, output } = await applied();
    assert.equal(output.result.kind, 'terminal');
    assert.deepEqual(sender.results.get(create.binding.attemptId), output.answer);
  });

  it('call the answer unknown when its record as the winner’s result is refused or its answer is lost', async () => {
    for (const failResult of ['throw', 'refuse'] as const) {
      const emulator = createM4aEmulator();
      const create = envelope(emulator, 'apply', 0x340);
      const sender = new MemorySender().reserve(senderFacts(emulator, create));
      sender.failResult = failResult;
      emulator.clock.advance(60_000);
      const output = await m4aCreateStep.apply(
        stepContext(create.binding.runId, emulator.port, sender, () => emulator.clock.now()),
        MARKER,
      );
      // It was sent once; the receiver's answer is kept as it came, and nothing final rests on it.
      assert.equal(output.dispatch, 'sent');
      assert.equal(output.answer?.kind, 'terminal');
      assert.deepEqual(output.result, { kind: 'unknown', uncertainty: 'admission' });
      assert.ok(m4aCreateStep.output.parse(output));
      assert.equal(emulator.mutations().creates, 1);
    }
  });

  it('send nothing while a cancel is pending, and close the attempt it never sent', async () => {
    const emulator = createM4aEmulator();
    const create = envelope(emulator, 'apply', 0x350);
    const sender = new MemorySender().reserve(senderFacts(emulator, create));
    sender.cancelPending = true;
    const { port, calls } = counting(emulator);
    const output = await m4aCreateStep.apply(
      stepContext(create.binding.runId, port, sender, () => emulator.clock.now()),
      MARKER,
    );
    assert.equal(output.dispatch, 'abandoned');
    assert.ok(output.result.kind === 'refused');
    assert.equal(output.result.refusal.cause, 'sender_policy');
    assert.ok(m4aCreateStep.output.parse(output));
    assert.deepEqual(sender.answers, ['cancel_pending', 'abandoned']);
    assert.deepEqual([calls.create, emulator.mutations().total], [0, 0]);
  });

  it('let exactly one of two executors send; the other sends nothing and records no outcome', async () => {
    const emulator = createM4aEmulator();
    const create = envelope(emulator, 'apply', 0x370);
    const sender = new MemorySender().reserve(senderFacts(emulator, create));
    let transport = 0;
    const counted: M4aReceiverPort = {
      mode: 'emulator',
      dispatchCreate: (request) => {
        transport += 1;
        // The first delivery is still on its way when the second executor asks.
        emulator.planDeliveries({ delivery: 'held' });
        return emulator.port.dispatchCreate(request);
      },
      dispatchRemove: (request) => emulator.port.dispatchRemove(request),
      observe: (request) => emulator.port.observe(request),
    };
    const run = () =>
      m4aCreateStep.apply(
        stepContext(create.binding.runId, counted, sender, () => emulator.clock.now()),
        MARKER,
      );
    const outputs = await Promise.all([run(), run()]);
    assert.equal(transport, 1, 'one transport call');
    assert.deepEqual(sender.answers.sort(), ['claimed', 'not_owner']);
    const loser = outputs.find((output) => output.dispatch !== 'sent');
    assert.ok(loser !== undefined);
    assert.equal(loser.dispatch, 'not_owner');
    assert.deepEqual(loser.result, { kind: 'unknown', uncertainty: 'send' });
    assert.ok(m4aCreateStep.output.parse(loser));
    // A later try of the same run, and a stale executor of it, do not send either.
    sender.setFence(create.binding.runId, 2);
    const stale = await run();
    assert.equal(stale.dispatch, 'not_owner');
    assert.equal(transport, 1);
    assert.equal(emulator.pending().length, 1);
    emulator.deliverAll();
    assert.equal(emulator.mutations().creates, 1);
  });

  it('send nothing as a stale executor whose claim on the run was taken over', async () => {
    const emulator = createM4aEmulator();
    const create = envelope(emulator, 'apply', 0x380);
    const sender = new MemorySender().reserve(senderFacts(emulator, create), 2);
    const output = await m4aCreateStep.apply(
      stepContext(create.binding.runId, emulator.port, sender, () => emulator.clock.now()),
      MARKER,
    );
    assert.equal(output.dispatch, 'not_owner');
    assert.deepEqual(sender.dispatched, []);
    assert.deepEqual(emulator.pending(), []);
  });

  it('date an observation from when it was asked for, so a delayed answer does not look fresh', async () => {
    const { emulator, ctx } = await applied();
    const askedAt = emulator.clock.now();
    const slow: M4aReceiverPort = {
      mode: 'emulator',
      dispatchCreate: (request) => emulator.port.dispatchCreate(request),
      dispatchRemove: (request) => emulator.port.dispatchRemove(request),
      observe: async (request) => {
        const answer = await emulator.port.observe(request);
        // The answer was read now and arrives ten minutes later.
        emulator.clock.advance(10 * 60_000);
        return answer;
      },
    };
    const seen = await m4aObserveStep.apply(
      { ...ctx, ports: { m4a: { ...ctx.ports.m4a, receiver: slow } } },
      { ...MARKER, purpose: 'verify_apply' },
    );
    assert.equal(seen.observation?.observedAt, new Date(askedAt).toISOString());
  });

  it('take no observation of another installation than the attempt was bound to', async () => {
    const { emulator, ctx } = await applied();
    const elsewhere: M4aReceiverPort = {
      ...emulator.port,
      mode: 'emulator',
      observe: async (request) => {
        const answer = await emulator.port.observe(request);
        // A finding that proves no late writer, about an installation of another epoch.
        return answer.kind === 'terminal'
          ? {
              ...answer,
              finding: { ...answer.finding, targetEpoch: answer.finding.targetEpoch + 1 },
            }
          : answer;
      },
    };
    const seen = await m4aObserveStep.apply(
      { ...ctx, ports: { m4a: { ...ctx.ports.m4a, receiver: elsewhere } } },
      { ...MARKER, purpose: 'verify_apply' },
    );
    assert.deepEqual(seen, { result: { kind: 'unknown' }, observation: null });
  });

  it('take no observation from a helper the control plane does not trust', async () => {
    const { emulator, ctx } = await applied();
    emulator.replaceHelper('a'.repeat(64));
    const seen = await m4aObserveStep.apply(ctx, { ...MARKER, purpose: 'verify_apply' });
    assert.equal(seen.observation, null);
    assert.equal(seen.result.kind === 'refused' && seen.result.refusal.cause, 'helper_unverified');
  });

  it('keep an answer that did not come as unknown, never as a failure, even when the effect happened', async () => {
    const emulator = createM4aEmulator();
    const create = envelope(emulator, 'apply', 0x340);
    const sender = new MemorySender().reserve(senderFacts(emulator, create));
    const ctx = stepContext(create.binding.runId, emulator.port, sender, () =>
      emulator.clock.now(),
    );
    emulator.planDeliveries({ reply: 'lost' });
    const lost = await m4aCreateStep.apply(ctx, MARKER);
    assert.deepEqual(lost.result, { kind: 'unknown', uncertainty: 'admission' });
    assert.equal(lost.dispatch, 'sent');
    assert.equal(emulator.mutations().creates, 1, 'the receiver did create it');

    const other = envelope(emulator, 'apply', 0x350);
    const sender2 = new MemorySender().reserve(senderFacts(emulator, other));
    emulator.planDeliveries({ sender: 'crash_after_send', copies: 1 });
    const crashed = await m4aCreateStep.apply(
      stepContext(other.binding.runId, emulator.port, sender2, () => emulator.clock.now()),
      MARKER,
    );
    assert.deepEqual(crashed.result, { kind: 'unknown', uncertainty: 'send' });
    assert.equal(emulator.pending().length, 1, 'the request is on its way');
  });

  it('send nothing in a disabled build, which is the default', async () => {
    assert.equal(M4A_DEFAULT_MODE, 'disabled');
    const emulator = createM4aEmulator();
    const create = envelope(emulator, 'apply', 0x360);
    const sender = new MemorySender().reserve(senderFacts(emulator, create));
    const output = await m4aCreateStep.apply(
      stepContext(create.binding.runId, DISABLED_M4A_RECEIVER, sender, () => emulator.clock.now()),
      MARKER,
    );
    assert.equal(output.dispatch, 'abandoned');
    assert.equal(output.result.kind === 'refused' && output.result.refusal.code, 'm4a_disabled');
    assert.deepEqual(sender.dispatched, []);
  });

  it('take no host, path, command or credential in their inputs or the parameters of the workflows', () => {
    // Without the extra field each input is valid, so a refusal below is the extra field's.
    M4aMarkerStepInputSchema.parse(MARKER);
    M4aRemoveStepInputSchema.parse({ ...MARKER, rollbackOfAttemptId: id(1) });
    M4aObserveStepInputSchema.parse({ ...MARKER, purpose: 'verify_apply' });
    M4aApplyParamsSchema.parse({ targetAlias: 'lab-one' });
    M4aRollbackParamsSchema.parse({ targetAlias: 'lab-one', rollbackOfAttemptId: id(1) });
    const extras = [
      { host: 'lab.example.test' },
      { path: '/var/lib/marker' },
      { command: 'touch marker' },
      { address: '192.0.2.10' },
      { password: 'x' },
    ];
    for (const extra of extras) {
      assert.throws(() => M4aMarkerStepInputSchema.parse({ ...MARKER, ...extra }));
      assert.throws(() =>
        M4aRemoveStepInputSchema.parse({ ...MARKER, rollbackOfAttemptId: id(1), ...extra }),
      );
      assert.throws(() =>
        M4aObserveStepInputSchema.parse({ ...MARKER, purpose: 'verify_apply', ...extra }),
      );
      assert.throws(() => M4aApplyParamsSchema.parse({ targetAlias: 'lab-one', ...extra }));
      assert.throws(() =>
        M4aRollbackParamsSchema.parse({
          targetAlias: 'lab-one',
          rollbackOfAttemptId: id(1),
          ...extra,
        }),
      );
    }
    assert.throws(() =>
      M4aMarkerStepInputSchema.parse({ targetAlias: 'lab.example.test', slot: 'lab-marker' }),
    );
    assert.throws(() => M4aMarkerStepInputSchema.parse({ targetAlias: 'lab-one', slot: '/tmp/x' }));
    assert.throws(() => M4aObserveStepInputSchema.parse({ ...MARKER, purpose: 'inspect' }));
  });

  it('are not repeated by the engine on their own: the create and the remove are not idempotent and do not reconcile', () => {
    assert.equal(m4aCreateStep.idempotent, false);
    assert.equal(m4aRemoveStep.idempotent, false);
    assert.equal(m4aCreateStep.reconcile, undefined);
    assert.equal(m4aRemoveStep.reconcile, undefined);
    assert.equal(m4aObserveStep.idempotent, true);
  });
});

describe('the M4a workflows', () => {
  const ctx: PlanContext<M4aStepPorts> = {
    ports: { m4a: { receiver: DISABLED_M4A_RECEIVER, sender: new MemorySender() } },
    signal: new AbortController().signal,
    now: () => at('2026-12-26T09:00:00Z'),
  };
  const registries = () => {
    const steps = new StepRegistry<M4aStepPorts>();
    const workflows = new WorkflowRegistry<M4aStepPorts>();
    registerM4a(steps, workflows);
    return { steps, workflows };
  };

  it('are registered under the immutable keys of the contract, with their steps', () => {
    const { steps, workflows } = registries();
    assert.deepEqual(workflows.keys(), [M4A_WORKFLOW_KEYS.apply, M4A_WORKFLOW_KEYS.rollback]);
    assert.deepEqual(steps.keys(), [
      M4A_STEP_KEYS.create,
      M4A_STEP_KEYS.observe,
      M4A_STEP_KEYS.remove,
    ]);
    assert.equal(workflows.get(M4A_WORKFLOW_KEYS.apply)?.risk, 'high');
    assert.equal(workflows.get(M4A_WORKFLOW_KEYS.rollback)?.risk, 'high');
  });

  it('plan a create and its check, a remove of one exact attempt and its check, and nothing else', async () => {
    const { steps, workflows } = registries();
    const apply = await planRun({
      workflows,
      steps,
      workflowKey: M4A_WORKFLOW_KEYS.apply,
      params: { targetAlias: 'lab-one' },
      ctx,
    });
    assert.equal(apply.risk, 'high');
    assert.equal(apply.plan.workflowKey, 'lab.marker.apply.v1');
    assert.deepEqual(
      apply.plan.steps.map((step) => step.key),
      ['lab.marker.create.v1', 'lab.marker.observe.v1'],
    );
    assert.deepEqual(apply.plan.locks, ['server:lab-one']);
    assert.deepEqual(apply.plan.steps[0]?.input, { slot: 'lab-marker', targetAlias: 'lab-one' });

    const rollback = await planRun({
      workflows,
      steps,
      workflowKey: M4A_WORKFLOW_KEYS.rollback,
      params: { targetAlias: 'lab-one', rollbackOfAttemptId: id(0x11) },
      ctx,
    });
    assert.deepEqual(
      rollback.plan.steps.map((step) => step.key),
      ['lab.marker.remove.v1', 'lab.marker.observe.v1'],
    );
    assert.deepEqual(rollback.plan.steps[0]?.input, {
      rollbackOfAttemptId: id(0x11),
      slot: 'lab-marker',
      targetAlias: 'lab-one',
    });
    const other = await planRun({
      workflows,
      steps,
      workflowKey: M4A_WORKFLOW_KEYS.rollback,
      params: { targetAlias: 'lab-one', rollbackOfAttemptId: id(0x12) },
      ctx,
    });
    assert.notEqual(
      planHash(other.plan),
      planHash(rollback.plan),
      'the attempt undone is in the hash',
    );
    assert.notEqual(planHash(apply.plan), planHash(rollback.plan));
    // The versioned key is part of the hash: the same steps under another key are another plan.
    assert.notEqual(
      planHash({ ...apply.plan, workflowKey: 'lab.marker.apply.v2' }),
      planHash(apply.plan),
    );
  });
});

describe('the M4a envelope', () => {
  const binding = M4A_FIXTURES.runs.succeeded.plan.binding;

  it('covers every field of the binding except its own hash', () => {
    assert.deepEqual(
      [...M4A_ENVELOPE_FIELDS, 'envelopeHash'].sort(),
      Object.keys(M4aBindingSchema.shape).sort(),
    );
  });

  it('is pinned: a change of format is a new envelope version', () => {
    assert.equal(m4aEnvelopeText(binding).startsWith('{"binding":{"accessRevision":4,'), true);
    assert.equal(m4aEnvelopeHash(binding), GOLDEN_ENVELOPE_HASH);
  });

  it('changes with every field, and seals a binding that the contract accepts', () => {
    const base = m4aEnvelopeHash(binding);
    assert.notEqual(m4aEnvelopeHash({ ...binding, accessRevision: 5 }), base);
    assert.notEqual(m4aEnvelopeHash({ ...binding, notAfter: '2026-12-26T10:59:59Z' }), base);
    const withOtherHash: M4aBinding = { ...binding, envelopeHash: 'f'.repeat(64) };
    assert.equal(m4aEnvelopeHash(withOtherHash), base);
    const sealed = sealM4aBinding(binding);
    M4aBindingSchema.parse(sealed);
    assert.equal(sealed.envelopeHash, base);
  });
});

describe('the receiver of a mode', () => {
  it('is the disabled one for disabled, needs the emulator for emulator, and knows no other mode', async () => {
    assert.equal(m4aReceiverFor('disabled', null), DISABLED_M4A_RECEIVER);
    const emulator = createM4aEmulator();
    assert.equal(m4aReceiverFor('emulator', emulator.port), emulator.port);
    assert.throws(() => m4aReceiverFor('emulator', null));
    assert.throws(() => m4aReceiverFor('emulator', DISABLED_M4A_RECEIVER));
    for (const mode of ['ssh', 'real', 'production', '', undefined]) {
      assert.throws(() => m4aReceiverFor(mode, emulator.port));
    }
    const create = envelope(emulator, 'apply', 0x400);
    const port: M4aReceiverPort = DISABLED_M4A_RECEIVER;
    // It takes no delivery, and has no ledger that could make a refusal of an attempt final.
    for (const answer of [
      await port.dispatchCreate(create.request),
      await port.dispatchRemove(create.request),
    ]) {
      assert.deepEqual(answer, { kind: 'rejected', rejection: 'disabled' });
    }
    const seen = await port.observe({
      targetEpoch: 3,
      attempt: null,
      accessRevision: 4,
      destinationRevision: 7,
      helperDigest: create.binding.helperDigest,
    });
    assert.ok(seen.kind === 'refused');
    assert.equal(seen.refusal.code, 'm4a_disabled');
  });
});

const GOLDEN_ENVELOPE_HASH = '82c133d165d3bcc50176903cca22836d35de678566600a376b69fbe5d2957b2f';
