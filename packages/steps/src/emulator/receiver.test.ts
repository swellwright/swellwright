import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { M4A_ERROR_MESSAGES, M4aErrorSchema, type M4aErrorDetails } from '@swellwright/contracts';

import {
  M4aDispatchResultSchema,
  M4aObserveResultSchema,
  type M4aDispatchResult,
  type M4aObserveResult,
  type M4aRefusal,
} from '../m4a/port.js';
import { sealM4aBinding } from '../m4a/envelope.js';
import { at, envelope, id, type Envelope, type EnvelopeOptions } from '../test-util.js';
import {
  M4A_EMULATOR_DEFAULTS,
  M4A_RECEIVER_CRASH_POINTS,
  M4aEmulatedCrash,
  createM4aEmulator,
  m4aRevokerOf,
  type M4aEmulatorOptions,
  type M4aReceiverEmulator,
  type M4aRefusalProof,
} from './receiver.js';

// The receiver contract of ADR 0057 and its negative cases, against the emulator. Every answer of every test is collected
// and checked against the port's schemas and the contract's errors at the end.
//
// The default envelope: window 10:00 to 11:00, evidence until 10:45, approval decided at 10:00, so it ends at 10:15. The
// emulator starts at 10:00 with a clock that it says is exact.

const answers: (M4aDispatchResult | M4aObserveResult)[] = [];
const keep = <T extends M4aDispatchResult | M4aObserveResult>(answer: T): T => {
  answers.push(answer);
  return answer;
};

const make = (options: Partial<M4aEmulatorOptions> = {}): M4aReceiverEmulator =>
  createM4aEmulator(options);

const create = async (emulator: M4aReceiverEmulator, sealed: Envelope) =>
  keep(await emulator.port.dispatchCreate(sealed.request));
const remove = async (emulator: M4aReceiverEmulator, sealed: Envelope) =>
  keep(await emulator.port.dispatchRemove(sealed.request));

const look = async (emulator: M4aReceiverEmulator, sealed: Envelope | null) =>
  keep(
    await emulator.port.observe({
      targetEpoch: emulator.epoch,
      attempt: sealed === null ? null : { binding: sealed.binding },
      accessRevision: 4,
      destinationRevision: 7,
      helperDigest: M4A_EMULATOR_DEFAULTS.helperDigest,
    }),
  );

const finding = (answer: M4aObserveResult) => {
  if (answer.kind !== 'terminal') {
    assert.fail(`expected a finding, got ${JSON.stringify(answer)}`);
  }
  return answer.finding;
};

const refusal = (answer: M4aDispatchResult | null): M4aRefusal => {
  assert.ok(answer !== null);
  keep(answer);
  if (answer.kind !== 'refused') {
    assert.fail(`expected a refusal, got ${JSON.stringify(answer)}`);
  }
  return answer.refusal;
};

const terminal = (answer: M4aDispatchResult | null) => {
  assert.ok(answer !== null);
  keep(answer);
  if (answer.kind !== 'terminal') {
    assert.fail(`expected a terminal answer, got ${JSON.stringify(answer)}`);
  }
  return answer;
};

const minutes = (n: number): number => n * 60_000;

/** The control plane's request to revoke an approval, for the installation the emulator has unless `extra` names another. */
const revocationOf = (
  approvalId: string,
  extra: { readonly targetEpoch?: number; readonly hostPin?: string } = {},
) => ({
  approvalId,
  targetEpoch: M4A_EMULATOR_DEFAULTS.targetEpoch,
  hostPin: M4A_EMULATOR_DEFAULTS.hostPin,
  ...extra,
});

/** An emulator, a create attempt and its remove, both done. */
async function createdAndRemoved(options: EnvelopeOptions = {}) {
  const emulator = make();
  const made = envelope(emulator, 'apply', 0x10, options);
  emulator.clock.advance(minutes(1));
  terminal(await create(emulator, made));
  const undo = envelope(emulator, 'rollback', 0x20, {
    ...options,
    rollbackOfAttemptId: made.binding.attemptId,
    decidedAt: '2026-12-26T10:01:00Z',
  });
  emulator.clock.advance(minutes(1));
  terminal(await remove(emulator, undo));
  return { emulator, made, undo };
}

describe('the M4a receiver emulator', () => {
  describe('admission', () => {
    it('admits a create in the window, and records the admission in its order before it answers', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      emulator.clock.advance(minutes(1));
      const answer = terminal(await create(emulator, made));
      assert.deepEqual(answer.admission, {
        admittedAt: '2026-12-26T10:01:00.000Z',
        receiverSeq: 1,
      });
      assert.equal(answer.replayed, false);
      assert.equal(answer.effect, 'created');
      // The answer names the attempt and the envelope it is the record of.
      assert.deepEqual(
        [answer.attemptId, answer.envelopeHash],
        [made.binding.attemptId, made.binding.envelopeHash],
      );
      assert.equal(emulator.ledgerRecord(made.binding.attemptId)?.state, 'terminal');
      assert.deepEqual(
        emulator.journal().map((entry) => entry.event),
        ['delivered', 'admission_recorded', 'effect_applied', 'terminal_recorded', 'replied'],
      );
      assert.deepEqual(emulator.slotView(), {
        kind: 'marker',
        claimsAttemptId: made.binding.attemptId,
      });
      assert.deepEqual(emulator.mutations().log, [
        { kind: 'create', attemptId: made.binding.attemptId, receiverSeq: 1 },
      ]);
    });

    it('refuses before the start of the window and admits at its start, on its own clock', async () => {
      const early = make({ startAt: at('2026-12-26T09:59:59.999Z') });
      // Decided before the window opens, so only the window refuses.
      const decided = { decidedAt: '2026-12-26T09:59:00Z' };
      const refused = refusal(await create(early, envelope(early, 'apply', 0x10, decided)));
      assert.deepEqual(refused.checks, ['window_not_open']);
      assert.equal(refused.reason, 'window_closed');
      assert.equal(early.mutations().total, 0);

      const onTime = make({ startAt: at('2026-12-26T10:00:00.000Z') });
      terminal(await create(onTime, envelope(onTime, 'apply', 0x10)));
    });

    it('refuses exactly at the end of the approval and admits a millisecond before', async () => {
      const before = make({ startAt: at('2026-12-26T10:14:59.999Z') });
      terminal(await create(before, envelope(before, 'apply', 0x10)));
      const atEnd = make({ startAt: at('2026-12-26T10:15:00.000Z') });
      const refused = refusal(await create(atEnd, envelope(atEnd, 'apply', 0x10)));
      assert.deepEqual(refused.checks, ['approval_too_old']);
      assert.deepEqual(refused.staleReasons, ['approval_age_exceeded']);
      assert.equal(atEnd.mutations().total, 0);
    });

    it('refuses exactly at the end of the window and at the expiry of the evidence', async () => {
      const window = {
        evidenceExpiresAt: '2026-12-26T12:00:00Z',
        decidedAt: '2026-12-26T10:50:00Z',
      };
      const before = make({ startAt: at('2026-12-26T10:59:59.999Z') });
      terminal(await create(before, envelope(before, 'apply', 0x10, window)));
      const atEnd = make({ startAt: at('2026-12-26T11:00:00.000Z') });
      assert.deepEqual(
        refusal(await create(atEnd, envelope(atEnd, 'apply', 0x10, window))).checks,
        ['window_closed'],
      );

      const evidence = { decidedAt: '2026-12-26T10:40:00Z' };
      const expired = make({ startAt: at('2026-12-26T10:45:00.000Z') });
      assert.deepEqual(
        refusal(await create(expired, envelope(expired, 'apply', 0x10, evidence))).checks,
        ['evidence_expired'],
      );
      assert.equal(expired.mutations().total + atEnd.mutations().total, 0);
    });

    it('decides on its own clock: a clock ahead refuses what true time would still admit', async () => {
      const emulator = make({
        startAt: at('2026-12-26T10:12:30Z'),
        clockUncertaintyMs: minutes(2),
      });
      emulator.clock.setSkew(minutes(2));
      // Its clock says 10:14:30; with its bound the time may already be 10:16:30, past the end of the approval.
      assert.deepEqual(refusal(await create(emulator, envelope(emulator, 'apply', 0x10))).checks, [
        'approval_too_old',
      ]);
      const early = make({ startAt: at('2026-12-26T09:59:00Z') });
      early.clock.setSkew(minutes(2));
      early.setClockUncertainty(minutes(2));
      // Its clock says 10:01, but with its bound the time may still be 09:59.
      const decided = { decidedAt: '2026-12-26T09:58:00Z' };
      assert.deepEqual(
        refusal(await create(early, envelope(early, 'apply', 0x10, decided))).checks,
        ['window_not_open'],
      );
    });

    it('with a bound that covers a clock behind, refuses at the true deadline', async () => {
      const late = make({ startAt: at('2026-12-26T10:16:00Z'), clockUncertaintyMs: minutes(2) });
      late.clock.setSkew(-minutes(2));
      assert.deepEqual(refusal(await create(late, envelope(late, 'apply', 0x10))).checks, [
        'approval_too_old',
      ]);
      const inTime = make({ startAt: at('2026-12-26T10:12:59Z'), clockUncertaintyMs: minutes(2) });
      inTime.clock.setSkew(-minutes(2));
      terminal(await create(inTime, envelope(inTime, 'apply', 0x10)));
    });

    it('admits nothing on a clock without a bound', async () => {
      const emulator = make();
      emulator.setClockUncertainty(null);
      assert.deepEqual(refusal(await create(emulator, envelope(emulator, 'apply', 0x10))).checks, [
        'clock_unbounded',
      ]);
      assert.equal(emulator.mutations().total, 0);
    });

    it('does not take a request that carries anything the contract does not name, and records nothing', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      for (const request of [
        { ...made.request, path: '/var/lib/marker' },
        { ...made.request, binding: { ...made.binding, host: 'lab.example.test' } },
        { ...made.request, approval: { ...made.claim, command: 'rm -rf /' } },
        { binding: made.binding },
        null,
      ]) {
        const answer = keep(
          await emulator.port.dispatchCreate(request as unknown as Envelope['request']),
        );
        assert.deepEqual(answer, { kind: 'rejected', rejection: 'request_invalid' });
      }
      // A create sent as a remove is not a remove.
      assert.deepEqual(await remove(emulator, made), {
        kind: 'rejected',
        rejection: 'wrong_operation',
      });
      assert.equal(emulator.mutations().total, 0);
      assert.equal(emulator.ledgerRecord(made.binding.attemptId), undefined);
      // None of it burned the attempt: the well-formed create is admitted.
      terminal(await create(emulator, made));
    });

    it('does not take a binding whose hash is not its own, and the real envelope is still admitted', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      const forged = { ...made.binding, accessRevision: 5 };
      const answer = await emulator.port.dispatchCreate({
        binding: forged,
        approval: made.claim,
      });
      assert.deepEqual(keep(answer), { kind: 'rejected', rejection: 'request_invalid' });
      assert.equal(emulator.ledgerRecord(made.binding.attemptId), undefined);
      terminal(await create(emulator, made));
      assert.equal(emulator.mutations().total, 1);
    });
  });

  describe('single use', () => {
    it('does a duplicated delivery once and answers every copy with the recorded result', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      emulator.planDeliveries({ copies: 3, replyFrom: 'last' });
      const answer = terminal(await create(emulator, made));
      assert.equal(answer.replayed, true);
      assert.equal(answer.admission.receiverSeq, 1);
      assert.equal(emulator.mutations().total, 1);
      assert.equal(emulator.ledgerRecords().length, 1);
      assert.equal(emulator.journal().filter((entry) => entry.event === 'replayed').length, 2);
    });

    it('never admits a refused attempt later, when what refused it has changed back', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      emulator.setAuthorityAvailable(false);
      const refused = refusal(await create(emulator, made));
      assert.equal(refused.cause, 'authority_unavailable');
      emulator.setAuthorityAvailable(true);
      const again = await create(emulator, made);
      assert.equal(refusal(again).cause, 'authority_unavailable');
      assert.equal(again.kind === 'refused' && again.replayed, true);
      assert.equal(emulator.mutations().total, 0);
    });

    it('does not let one approval admit two attempts', async () => {
      const emulator = make();
      const first = envelope(emulator, 'apply', 0x10);
      const second = envelope(emulator, 'apply', 0x30, { approvalId: first.claim.id });
      terminal(await create(emulator, first));
      emulator.clearSlotExternally();
      const refused = refusal(await create(emulator, second));
      assert.equal(refused.cause, 'approval_consumed');
      assert.equal(emulator.mutations().total, 1);
    });

    it('answers a changed delivery of a known attempt as unknown and does nothing', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      terminal(await create(emulator, made));
      const changed = await emulator.port.dispatchCreate({
        binding: made.binding,
        approval: { ...made.claim, selfApproval: true, selfApprovalConfirmed: true },
      });
      assert.deepEqual(keep(changed), { kind: 'unknown', uncertainty: 'admission' });
      assert.equal(emulator.mutations().total, 1);
    });
  });

  describe('stale revisions and authority', () => {
    it('refuses for every revision of the authority that changed since the plan', async () => {
      const cases: [string, (emulator: M4aReceiverEmulator) => void, string][] = [
        [
          'access',
          (e) => {
            e.setAccess({ accessRevision: 4, destinationRevision: 8 });
          },
          'destination_revision_changed',
        ],
        [
          'lab set',
          (e) => {
            e.setLabSet(6, null);
          },
          'lab_set_changed',
        ],
        [
          'helper',
          (e) => {
            e.replaceHelper('a'.repeat(64));
          },
          'helper_digest_changed',
        ],
      ];
      for (const [, change, reason] of cases) {
        const emulator = make();
        change(emulator);
        const refused = refusal(await create(emulator, envelope(emulator, 'apply', 0x10)));
        assert.ok(
          refused.staleReasons.includes(reason as never),
          `${reason} in ${refused.staleReasons.join()}`,
        );
        assert.equal(emulator.mutations().total, 0);
      }
    });

    it('names a check that refused once, with every stale reason, when several revisions changed', async () => {
      const emulator = make();
      emulator.setAccess({ accessRevision: 5, destinationRevision: 8 });
      const answer = await create(emulator, envelope(emulator, 'apply', 0x10));
      // A refusal a store can keep: each check once (the store refuses a check named twice), both reasons kept.
      assert.ok(M4aDispatchResultSchema.safeParse(answer).success);
      const refused = refusal(answer);
      assert.deepEqual(refused.checks, ['revision_changed']);
      assert.deepEqual(refused.staleReasons, [
        'access_revision_changed',
        'destination_revision_changed',
      ]);
      assert.equal(emulator.mutations().total, 0);
    });

    it('refuses a target that left the lab set, or whose helper or authority cannot be established', async () => {
      const left = make();
      left.setLabSet(6, null);
      assert.deepEqual(
        refusal(await create(left, envelope(left, 'apply', 0x10, { labSetRevision: 6 }))).checks,
        ['lab_member_missing'],
      );
      const unverified = make();
      unverified.setHelperVerifiable(false);
      assert.equal(
        refusal(await create(unverified, envelope(unverified, 'apply', 0x10))).cause,
        'helper_unverified',
      );
      const cut = make();
      cut.setAuthorityAvailable(false);
      assert.equal(
        refusal(await create(cut, envelope(cut, 'apply', 0x10))).cause,
        'authority_unavailable',
      );
      assert.equal(
        left.mutations().total + unverified.mutations().total + cut.mutations().total,
        0,
      );
    });

    it('observes nothing without its authority or with a helper it cannot identify', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      terminal(await create(emulator, made));
      emulator.setAuthorityAvailable(false);
      const cut = await look(emulator, made);
      assert.equal(cut.kind === 'refused' && cut.refusal.cause, 'authority_unavailable');
      emulator.setAuthorityAvailable(true);
      emulator.setHelperVerifiable(false);
      const unverified = await look(emulator, made);
      assert.equal(unverified.kind === 'refused' && unverified.refusal.cause, 'helper_unverified');
      emulator.setHelperVerifiable(true);
      // With old access it is refused too: an observation uses the access that is current now.
      emulator.setAccess({ accessRevision: 5, destinationRevision: 7 });
      const stale = await look(emulator, made);
      assert.equal(stale.kind === 'refused' && stale.refusal.cause, 'access_not_current');
      assert.equal(emulator.mutations().total, 1);
    });
  });

  describe('inspection of a lost attempt (slice 4c.2)', () => {
    /** The control plane's inspection of `sealed`, as the composition asks it, with what may be changed. */
    const inspectionOf = (
      emulator: M4aReceiverEmulator,
      sealed: Envelope,
      extra: {
        readonly operation?: 'create' | 'remove';
        readonly approvalId?: string;
        readonly targetEpoch?: number;
        readonly accessRevision?: number;
        readonly helperDigest?: string;
        readonly binding?: Envelope['binding'];
      } = {},
    ) => ({
      look: {
        targetEpoch: extra.targetEpoch ?? emulator.epoch,
        attempt: { binding: extra.binding ?? sealed.binding },
        accessRevision: extra.accessRevision ?? 4,
        destinationRevision: 7,
        helperDigest: extra.helperDigest ?? M4A_EMULATOR_DEFAULTS.helperDigest,
      },
      operation: extra.operation ?? (sealed.binding.direction === 'apply' ? 'create' : 'remove'),
      approvalId: extra.approvalId ?? sealed.claim.id,
    });
    const inspector = (emulator: M4aReceiverEmulator) => {
      const found = m4aRevokerOf(emulator.port);
      assert.ok(found !== null);
      return found;
    };
    /** An answer with the finding of the look and no refusal (the receiver could answer, and holds none). */
    const answeredWithout = (
      proof: M4aRefusalProof | null,
      label = 'an answer with no refusal',
    ): M4aRefusalProof => {
      assert.ok(proof !== null, label);
      assert.equal(proof.refused, null, label);
      assert.deepEqual(
        proof.receiver,
        { targetEpoch: M4A_EMULATOR_DEFAULTS.targetEpoch, hostPin: M4A_EMULATOR_DEFAULTS.hostPin },
        label,
      );
      return proof;
    };
    /** The ledger's writes and the slot's mutations: an inspection changes neither. */
    const untouched = (emulator: M4aReceiverEmulator) => ({
      writes: emulator.snapshotLedger().writes,
      mutations: emulator.mutations().total,
      delivered: emulator.journal().filter((entry) => entry.event === 'delivered').length,
    });

    it('proves a recorded refusal of exactly this create, naming the receiver’s own record, and writes nothing', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      emulator.revoke(made.claim.id);
      const refused = await create(emulator, made);
      assert.ok(refused.kind === 'refused' && refused.receiverSeq !== null);
      const before = untouched(emulator);
      const proof = inspector(emulator).inspectRefusal(inspectionOf(emulator, made));
      assert.ok(proof !== null);
      assert.deepEqual(proof.refused, {
        targetEpoch: emulator.epoch,
        hostPin: made.binding.hostPin,
        attemptId: made.binding.attemptId,
        envelopeHash: made.binding.envelopeHash,
        operation: 'create',
        approvalId: made.claim.id,
        sourceAttemptId: null,
        refusalSeq: refused.receiverSeq,
      });
      assert.deepEqual(proof.finding, {
        targetEpoch: emulator.epoch,
        envelopeHash: made.binding.envelopeHash,
        slot: 'absent',
        ownerAttemptId: null,
        unrelatedEntries: 'unchanged',
        noLateWriter: 'proven',
        ledger: 'consistent',
      });
      assert.ok(Object.isFrozen(proof) && Object.isFrozen(proof.refused));
      assert.deepEqual(proof.receiver, {
        targetEpoch: emulator.epoch,
        hostPin: made.binding.hostPin,
      });
      assert.deepEqual(untouched(emulator), before);
      // A delivery of the same attempt that was still queued meets the burned record: refused again, no effect.
      emulator.planDeliveries({ delivery: 'held' });
      await create(emulator, made);
      const [late] = emulator.deliverAll();
      assert.equal(late?.kind, 'refused');
      assert.equal(emulator.mutations().total, 0);
    });

    it('proves a recorded refusal of a remove of exactly its source create, the marker still the source’s', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      emulator.clock.advance(minutes(1));
      terminal(await create(emulator, made));
      const undo = envelope(emulator, 'rollback', 0x20, {
        rollbackOfAttemptId: made.binding.attemptId,
        decidedAt: '2026-12-26T10:01:00Z',
      });
      emulator.revoke(undo.claim.id);
      refusal(await remove(emulator, undo));
      const proof = inspector(emulator).inspectRefusal(inspectionOf(emulator, undo));
      assert.ok(proof?.refused != null);
      assert.equal(proof.refused.operation, 'remove');
      assert.equal(proof.refused.sourceAttemptId, made.binding.attemptId);
      assert.equal(proof.finding.slot, 'present_owned');
      assert.equal(proof.finding.ownerAttemptId, made.binding.attemptId);
      assert.equal(emulator.mutations().total, 1);
    });

    it('proves nothing for an attempt it never saw, even after a revocation of its approval took effect', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      // It answers what it finds (an empty slot, no late writer proven), and has no refusal.
      const first = answeredWithout(
        inspector(emulator).inspectRefusal(inspectionOf(emulator, made)),
      );
      assert.equal(first.finding.slot, 'absent');
      assert.equal(first.finding.noLateWriter, 'not_proven');
      assert.equal(emulator.revoke(made.claim.id).state, 'effective');
      answeredWithout(inspector(emulator).inspectRefusal(inspectionOf(emulator, made)));
      // A delivery held in the transport is not seen either: still nothing.
      emulator.planDeliveries({ delivery: 'held' });
      await create(emulator, made);
      answeredWithout(inspector(emulator).inspectRefusal(inspectionOf(emulator, made)));
      assert.equal(emulator.mutations().total, 0);
    });

    it('proves nothing for a create it admitted, even once the slot is empty again', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      emulator.clock.advance(minutes(1));
      terminal(await create(emulator, made));
      emulator.clearSlotExternally();
      // Its ledger names the effect the slot no longer shows: the look is answered, it proves nothing of the slot.
      const seen = answeredWithout(
        inspector(emulator).inspectRefusal(inspectionOf(emulator, made)),
      );
      assert.notEqual(seen.finding.ledger, 'consistent');
      assert.equal(seen.finding.slot, 'unknown');
      assert.equal(emulator.mutations().creates, 1);
    });

    it('proves nothing for a refusal it could not record, or with a ledger that is not consistent', async () => {
      const unrecorded = make();
      const made = envelope(unrecorded, 'apply', 0x10);
      unrecorded.failLedgerWrites();
      const answer = await create(unrecorded, made);
      assert.ok(answer.kind === 'refused' && answer.receiverSeq === null);
      answeredWithout(inspector(unrecorded).inspectRefusal(inspectionOf(unrecorded, made)));
      for (const fault of ['remove', 'corrupt', 'restore'] as const) {
        const emulator = make();
        const sealed = envelope(emulator, 'apply', 0x10);
        const snapshot = emulator.snapshotLedger();
        emulator.revoke(sealed.claim.id);
        refusal(await create(emulator, sealed));
        if (fault === 'remove') emulator.removeLedger();
        if (fault === 'corrupt') emulator.corruptLedger();
        if (fault === 'restore') emulator.restoreLedger(snapshot);
        // The finding is answered (a later look that no longer supports earlier evidence is recorded), no refusal.
        const seen = answeredWithout(
          inspector(emulator).inspectRefusal(inspectionOf(emulator, sealed)),
          fault,
        );
        assert.notEqual(seen.finding.ledger, 'consistent', fault);
        assert.equal(seen.finding.slot, 'unknown', fault);
      }
    });

    it('proves nothing for another envelope, operation, approval, installation, helper or access, or while down or busy', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      const otherApproval = envelope(emulator, 'apply', 0x10, { approvalId: id(0x777) });
      emulator.revoke(made.claim.id);
      refusal(await create(emulator, made));
      const asked = inspector(emulator);
      const other = envelope(emulator, 'apply', 0x10, { notAfter: '2026-12-26T10:50:00Z' });
      // Not answered at all: another envelope of a known attempt, the wrong operation, another installation, helper or
      // access.
      for (const extra of [
        { binding: other.binding },
        { operation: 'remove' as const },
        { targetEpoch: emulator.epoch + 1 },
        { helperDigest: 'f'.repeat(64) },
        { accessRevision: 5 },
      ]) {
        assert.equal(
          asked.inspectRefusal(inspectionOf(emulator, made, extra)),
          null,
          JSON.stringify(extra),
        );
      }
      // Answered, with no refusal: another approval.
      answeredWithout(
        asked.inspectRefusal(inspectionOf(emulator, made, { approvalId: otherApproval.claim.id })),
      );
      // What is not a request at all is no proof either.
      for (const value of [
        null,
        'x',
        { look: null },
        { ...inspectionOf(emulator, made), approvalId: 'A' },
      ]) {
        assert.equal(asked.inspectRefusal(value as never), null);
      }
      // The installation of another receiver does not hold its record.
      answeredWithout(inspector(make()).inspectRefusal(inspectionOf(emulator, made)));
      // Busy with an operation in hand: the slot may change in this turn.
      let during: ReturnType<typeof asked.inspectRefusal> | undefined;
      const next = envelope(emulator, 'apply', 0x30);
      emulator.planDeliveries({
        pauseAfterCheck: () => {
          during = asked.inspectRefusal(inspectionOf(emulator, made));
        },
      });
      await create(emulator, next);
      answeredWithout(during ?? null);
      emulator.crash();
      assert.equal(asked.inspectRefusal(inspectionOf(emulator, made)), null);
      emulator.restart();
      assert.notEqual(asked.inspectRefusal(inspectionOf(emulator, made))?.refused ?? null, null);
    });
  });

  describe('revocation', () => {
    it('is reached beside the port only through the emulator’s own port, and asks the emulator itself', () => {
      const emulator = make();
      const other = make({ targetEpoch: M4A_EMULATOR_DEFAULTS.targetEpoch + 1 });
      const revoker = m4aRevokerOf(emulator.port);
      assert.ok(revoker !== null);
      assert.ok(Object.isFrozen(revoker));
      assert.deepEqual(Object.keys(revoker), ['revoke', 'inspectRefusal']);
      assert.notEqual(m4aRevokerOf(other.port), null);
      assert.notEqual(m4aRevokerOf(other.port), revoker);
      // A copy of the port, a wrapper around it, the emulator itself or anything else has none.
      for (const value of [
        { ...emulator.port },
        Object.create(emulator.port) as object,
        emulator,
        null,
        'port',
      ]) {
        assert.equal(m4aRevokerOf(value), null);
      }
      // The steps' port has its three operations only.
      assert.deepEqual(Object.keys(emulator.port).sort(), [
        'dispatchCreate',
        'dispatchRemove',
        'mode',
        'observe',
      ]);
      // It orders the revocation in the emulator's own ledger, and its answer names the approval it is about.
      const made = envelope(emulator, 'apply', 0x10);
      const ack = revoker.revoke(revocationOf(made.claim.id));
      assert.deepEqual(ack, emulator.revocation(made.claim.id));
      assert.ok(ack.state === 'effective');
      assert.equal(ack.approvalId, made.claim.id);
      assert.deepEqual(revoker.revoke(revocationOf(made.claim.id)), ack);
      assert.equal(other.revocation(made.claim.id).state, 'pending');
    });

    it('orders through its own ledger operation, never through a method of the emulator that can be replaced', async () => {
      const emulator = make();
      const revoker = m4aRevokerOf(emulator.port);
      assert.ok(revoker !== null);
      const stale = emulator.revoke(id(0x998));
      assert.ok(stale.state === 'effective');
      // A replaced method that answers with the acknowledgement of another approval is never asked.
      let replaced = 0;
      emulator.revoke = () => {
        replaced += 1;
        return stale;
      };
      const made = envelope(emulator, 'apply', 0x10);
      const ack = revoker.revoke(revocationOf(made.claim.id));
      assert.equal(replaced, 0);
      assert.ok(ack.state === 'effective');
      assert.equal(ack.approvalId, made.claim.id);
      assert.ok(ack.receiverSeq > stale.receiverSeq);
      assert.deepEqual(emulator.revocation(made.claim.id), ack);
      assert.deepEqual(refusal(await create(emulator, made)).checks, ['approval_revoked']);
    });

    it('refuses an installation that is not its own when it writes, a revocation that waited included', async () => {
      const foreign = 'SHA256:ZYXWVUTSRQPONMLKJIHGFEDCBAzyxwvutsrqponmlkA';
      for (const expected of [
        { hostPin: foreign },
        { targetEpoch: M4A_EMULATOR_DEFAULTS.targetEpoch + 1 },
      ]) {
        const emulator = make();
        const revoker = m4aRevokerOf(emulator.port);
        assert.ok(revoker !== null);
        const made = envelope(emulator, 'apply', 0x10);
        assert.deepEqual(revoker.revoke(revocationOf(made.claim.id, expected)), {
          state: 'refused',
        });
        // One that waits for an admission in hand is checked when its turn comes: it writes nothing then either.
        let during: ReturnType<typeof revoker.revoke> | null = null;
        emulator.planDeliveries({
          pauseAfterCheck: () => {
            during = revoker.revoke(revocationOf(made.claim.id, expected));
          },
        });
        terminal(await create(emulator, made));
        assert.deepEqual(during, { state: 'pending' });
        assert.equal(emulator.revocation(made.claim.id).state, 'pending');
        assert.equal(
          emulator.journal().some((entry) => entry.event === 'revocation_effective'),
          false,
        );
        assert.equal(emulator.mutations().creates, 1);
      }
    });

    it('meets the planned faults of the control plane’s requests, and counts every request', () => {
      const emulator = make();
      const revoker = m4aRevokerOf(emulator.port);
      assert.ok(revoker !== null);
      const made = envelope(emulator, 'apply', 0x10);
      emulator.planRevocations('request_lost', 'transport_error', 'ack_lost');
      assert.deepEqual(revoker.revoke(revocationOf(made.claim.id)), { state: 'pending' });
      assert.equal(emulator.revocation(made.claim.id).state, 'pending');
      assert.throws(() => revoker.revoke(revocationOf(made.claim.id)), /transport/u);
      assert.equal(emulator.revocation(made.claim.id).state, 'pending');
      // The answer is lost, and the revocation took its place in the order all the same.
      assert.deepEqual(revoker.revoke(revocationOf(made.claim.id)), { state: 'pending' });
      const placed = emulator.revocation(made.claim.id);
      assert.equal(placed.state, 'effective');
      assert.deepEqual(revoker.revoke(revocationOf(made.claim.id)), placed);
      assert.equal(emulator.revocationsAsked(), 4);
      // A test's own call is not the control plane's request.
      emulator.revoke(made.claim.id);
      assert.equal(emulator.revocationsAsked(), 4);
    });

    it('refuses after a revocation that took its place in the order first', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      emulator.planDeliveries({ delivery: 'held' });
      assert.deepEqual(await create(emulator, made), { kind: 'unknown', uncertainty: 'send' });
      const ack = emulator.revoke(made.claim.id);
      const [answer] = emulator.deliverAll();
      const refused = refusal(answer ?? null);
      assert.deepEqual(refused.checks, ['approval_revoked']);
      assert.ok(answer?.kind === 'refused' && ack.state === 'effective');
      assert.ok((answer.receiverSeq ?? 0) > ack.receiverSeq);
      assert.equal(emulator.mutations().total, 0);
    });

    it('keeps an admission that came first; the revocation after it ends nothing that was admitted', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      emulator.planDeliveries({ copies: 2, replyFrom: 'first' });
      const admitted = terminal(await create(emulator, made));
      const ack = emulator.revoke(made.claim.id);
      assert.ok(ack.state === 'effective');
      assert.ok(admitted.admission.receiverSeq < ack.receiverSeq);
      const again = terminal(await create(emulator, made));
      assert.equal(again.replayed, true);
      assert.equal(emulator.mutations().total, 1);
    });

    it('orders a revocation that arrives during an admission after it', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      let during: ReturnType<M4aReceiverEmulator['revoke']> | null = null;
      emulator.planDeliveries({
        pauseAfterCheck: (e) => {
          during = e.revoke(made.claim.id);
        },
      });
      const admitted = terminal(await create(emulator, made));
      assert.deepEqual(during, { state: 'pending' });
      const after = emulator.revocation(made.claim.id);
      assert.ok(after.state === 'effective');
      assert.equal(after.receiverSeq, admitted.admission.receiverSeq + 1);
    });

    it('never reports a revocation as effective unless the receiver acknowledged it', async () => {
      const lostRequest = make();
      const first = envelope(lostRequest, 'apply', 0x10);
      assert.deepEqual(lostRequest.revoke(first.claim.id, 'request_lost'), { state: 'pending' });
      // A pending revocation is only a request: what is admitted meanwhile stays admitted.
      terminal(await create(lostRequest, first));

      const lostAck = make();
      const second = envelope(lostAck, 'apply', 0x10);
      assert.deepEqual(lostAck.revoke(second.claim.id, 'ack_lost'), { state: 'pending' });
      // It did take effect at the receiver: the order decides, not the answer the control plane got.
      assert.deepEqual(refusal(await create(lostAck, second)).checks, ['approval_revoked']);
      assert.equal(lostAck.mutations().total, 0);
    });

    it('refuses a delivery of the old queue after a restart, before any change of generation, as revoked', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      emulator.planDeliveries({ delivery: 'held' });
      assert.deepEqual(await create(emulator, made), { kind: 'unknown', uncertainty: 'send' });
      const ack = emulator.revoke(made.claim.id);
      assert.ok(ack.state === 'effective');
      // The receiver dies and starts again; the delivery is still in the transport, and nothing re-armed anything.
      emulator.crash();
      emulator.restart();
      assert.equal(emulator.admissionGeneration, M4A_EMULATOR_DEFAULTS.admissionGeneration);
      assert.deepEqual(emulator.revocation(made.claim.id), ack);
      const [answer] = emulator.deliverAll();
      const refused = refusal(answer ?? null);
      // Refused for the revocation and for nothing else: not for the restart, not for a generation.
      assert.deepEqual([refused.cause, refused.checks], ['policy', ['approval_revoked']]);
      assert.ok(answer?.kind === 'refused' && (answer.receiverSeq ?? 0) > ack.receiverSeq);
      assert.equal(emulator.mutations().total, 0);
    });

    it('keeps a revocation effective, at its place in the order, through a disarm and a re-arm', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      const ack = emulator.revoke(made.claim.id);
      assert.ok(ack.state === 'effective');
      assert.equal(emulator.disarm(), 'confirmed');
      emulator.crash();
      emulator.restart();
      emulator.rearm();
      assert.equal(emulator.admissionGeneration, M4A_EMULATOR_DEFAULTS.admissionGeneration + 1);
      // The re-arm is a new generation, not a new ledger: the revocation and its receiver order stay.
      assert.deepEqual(emulator.revocation(made.claim.id), ack);
      // The same attempt and approval, sealed for the new generation: still revoked.
      const again = envelope(emulator, 'apply', 0x10);
      assert.equal(again.claim.id, made.claim.id);
      assert.deepEqual(refusal(await create(emulator, again)).checks, ['approval_revoked']);
      // And an attempt it never admitted is still not proven to have no late writer.
      const unseen = envelope(emulator, 'apply', 0x40);
      assert.equal(finding(await look(emulator, unseen)).noLateWriter, 'not_proven');
      assert.equal(emulator.mutations().total, 0);
    });
  });

  describe('late and lost delivery', () => {
    it('refuses a first delivery that arrives after the deadline, and its attempt has no late writer', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      emulator.planDeliveries({ delivery: 'held' });
      assert.deepEqual(await create(emulator, made), { kind: 'unknown', uncertainty: 'send' });
      emulator.clock.advance(minutes(20));
      const [answer] = emulator.deliverAll();
      assert.deepEqual(refusal(answer ?? null).checks, ['approval_too_old']);
      assert.equal(emulator.mutations().total, 0);
      const seen = finding(await look(emulator, made));
      assert.equal(seen.slot, 'absent');
      assert.equal(seen.noLateWriter, 'proven');
    });

    it('admits a delayed first delivery once if it is still in time', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      emulator.planDeliveries({ delivery: 'held', copies: 2 });
      await create(emulator, made);
      emulator.clock.advance(minutes(5));
      const [first, second] = emulator.deliverAll();
      assert.equal(terminal(first ?? null).replayed, false);
      assert.equal(terminal(second ?? null).replayed, true);
      assert.equal(emulator.mutations().total, 1);
    });

    it('never says that no late writer remains for an attempt it never saw, however late it is', async () => {
      const emulator = make({ clockUncertaintyMs: 1000 });
      const made = envelope(emulator, 'apply', 0x10, { decidedAt: '2026-12-26T09:59:00Z' });
      emulator.planDeliveries({ delivery: 'held' });
      await create(emulator, made);
      const [queued] = emulator.pending();
      assert.ok(queued !== undefined);
      // Past the end of the approval, and past the end of the window and the evidence: still nothing it can prove.
      for (const step of [minutes(20), minutes(60)]) {
        emulator.clock.advance(step);
        const seen = finding(await look(emulator, made));
        assert.deepEqual([seen.noLateWriter, seen.envelopeHash], ['not_proven', null]);
      }
      // Once the delivery arrives it is refused and recorded: of that attempt, and that envelope, it can speak.
      assert.deepEqual(refusal(emulator.deliver(queued.id)).checks, [
        'window_closed',
        'approval_too_old',
        'evidence_expired',
      ]);
      const seen = finding(await look(emulator, made));
      assert.deepEqual(
        [seen.noLateWriter, seen.envelopeHash],
        ['proven', made.binding.envelopeHash],
      );
      assert.equal(emulator.mutations().total, 0);
    });

    it('takes no deadline for a proof from the caller: a binding that is not its own envelope proves nothing', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      emulator.planDeliveries({ delivery: 'held' });
      await create(emulator, made);
      emulator.clock.advance(minutes(1));
      // The caller moves the end of the window into the past, and keeps the hash: the receiver computes it again.
      const early = { ...made.binding, notAfter: '2026-12-26T10:00:30Z' };
      const answer = keep(
        await emulator.port.observe({
          targetEpoch: emulator.epoch,
          attempt: { binding: early },
          accessRevision: 4,
          destinationRevision: 7,
          helperDigest: M4A_EMULATOR_DEFAULTS.helperDigest,
        }),
      );
      assert.ok(answer.kind === 'refused');
      assert.equal(answer.refusal.cause, 'request_invalid');
      // A request that names a deadline of its own is not a request of the port at all.
      const named = keep(
        await emulator.port.observe({
          targetEpoch: emulator.epoch,
          attempt: { binding: made.binding, validUntil: '2026-12-26T10:00:30Z' },
          accessRevision: 4,
          destinationRevision: 7,
          helperDigest: M4A_EMULATOR_DEFAULTS.helperDigest,
        } as never),
      );
      assert.equal(named.kind === 'refused' && named.refusal.cause, 'request_invalid');
      // The queued create is still in time, and it is admitted once.
      terminal(emulator.deliverAll()[0] ?? null);
      assert.equal(emulator.mutations().total, 1);
    });

    it('does not speak for an attempt it knows under another envelope', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      terminal(await create(emulator, made));
      const other = envelope(emulator, 'apply', 0x10, { notAfter: '2026-12-26T10:50:00Z' });
      assert.equal(other.binding.attemptId, made.binding.attemptId);
      assert.notEqual(other.binding.envelopeHash, made.binding.envelopeHash);
      const answer = await look(emulator, other);
      assert.equal(answer.kind === 'refused' && answer.refusal.cause, 'request_invalid');
    });

    it('refuses on time even when the receiver stalls between its check and its record', async () => {
      const emulator = make({ startAt: at('2026-12-26T10:14:59Z') });
      const made = envelope(emulator, 'apply', 0x10);
      emulator.planDeliveries({
        pauseAfterCheck: (e) => {
          e.clock.advance(2000);
        },
      });
      const refused = refusal(await create(emulator, made));
      assert.deepEqual(refused.checks, ['approval_too_old']);
      assert.equal(emulator.ledgerRecord(made.binding.attemptId)?.state, 'refused');
      assert.equal(emulator.mutations().total, 0);
      assert.ok(!emulator.journal().some((entry) => entry.event === 'admission_recorded'));
    });

    it('keeps an answer that is lost as unknown, although the effect happened once', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      emulator.planDeliveries({ reply: 'lost' });
      assert.deepEqual(await create(emulator, made), { kind: 'unknown', uncertainty: 'admission' });
      assert.equal(emulator.mutations().creates, 1);
      const seen = finding(await look(emulator, made));
      assert.equal(seen.slot, 'present_owned');
      assert.equal(seen.noLateWriter, 'proven');
    });
  });

  describe('undo', () => {
    it('removes exactly the marker of the create, and never brings it back', async () => {
      const { emulator, made, undo } = await createdAndRemoved();
      assert.deepEqual(emulator.slotView(), { kind: 'empty', claimsAttemptId: null });
      // The old create arrives again after the undo: it is answered from the ledger, and nothing is created.
      emulator.planDeliveries({ copies: 2 });
      const old = terminal(await create(emulator, made));
      assert.equal(old.replayed, true);
      assert.deepEqual(emulator.slotView(), { kind: 'empty', claimsAttemptId: null });
      assert.deepEqual(
        emulator.mutations().log.map((item) => [item.kind, item.attemptId]),
        [
          ['create', made.binding.attemptId],
          ['remove', undo.binding.attemptId],
        ],
      );
      const seen = finding(await look(emulator, undo));
      assert.deepEqual(
        { slot: seen.slot, unrelated: seen.unrelatedEntries, writer: seen.noLateWriter },
        { slot: 'absent', unrelated: 'unchanged', writer: 'proven' },
      );
      assert.deepEqual(
        emulator.unrelatedEntries(),
        new Map([
          ['notes', 1],
          ['keep-me', 1],
        ]),
      );
    });

    it('creates nothing from a copy of the create that was still queued when the undo was done', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      emulator.planDeliveries({ delivery: 'held', copies: 2 });
      await create(emulator, made);
      const [first, late] = emulator.pending();
      assert.ok(first !== undefined && late !== undefined);
      terminal(emulator.deliver(first.id));
      const undo = envelope(emulator, 'rollback', 0x20, {
        rollbackOfAttemptId: made.binding.attemptId,
      });
      terminal(await remove(emulator, undo));
      // The copy that waited in the transport arrives after the undo, still inside the window.
      const answer = terminal(emulator.deliver(late.id));
      assert.equal(answer.replayed, true);
      assert.deepEqual(emulator.slotView(), { kind: 'empty', claimsAttemptId: null });
      assert.deepEqual(
        emulator.mutations().log.map((item) => item.kind),
        ['create', 'remove'],
      );
    });

    it('refuses a second remove of the same create, and a remove of what was never created', async () => {
      const { emulator, made } = await createdAndRemoved();
      const again = envelope(emulator, 'rollback', 0x40, {
        rollbackOfAttemptId: made.binding.attemptId,
        decidedAt: '2026-12-26T10:02:00Z',
      });
      const refused = refusal(await remove(emulator, again));
      assert.equal(refused.reason, 'already_rolled_back');
      const never = envelope(emulator, 'rollback', 0x50, {
        rollbackOfAttemptId: id(0x999),
        decidedAt: '2026-12-26T10:02:00Z',
      });
      assert.equal(refusal(await remove(emulator, never)).reason, 'source_not_succeeded');
      assert.equal(emulator.mutations().total, 2);
    });

    it('refuses to remove the marker of a create that was refused', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      emulator.setLabSet(6, null);
      refusal(await create(emulator, made));
      emulator.setLabSet(7, {
        targetAlias: 'lab-one',
        targetEpoch: 3,
        hostPin: made.binding.hostPin,
        identity: 'verified',
        tag: 'sw-lab',
        scope: ['lab-marker'],
      });
      const undo = envelope(emulator, 'rollback', 0x20, {
        rollbackOfAttemptId: made.binding.attemptId,
      });
      assert.equal(refusal(await remove(emulator, undo)).cause, 'source_unknown');
      assert.equal(emulator.mutations().total, 0);
    });

    it('sees a check that fails after the remove: an unrelated entry that changed', async () => {
      const { emulator, undo } = await createdAndRemoved();
      emulator.touchUnrelatedEntry('notes');
      const seen = finding(await look(emulator, undo));
      assert.equal(seen.slot, 'absent');
      assert.equal(seen.unrelatedEntries, 'changed');
      assert.equal(emulator.mutations().total, 2, 'the change was not the receiver');
    });
  });

  describe('foreign and pre-existing entries', () => {
    it('refuses a create on any entry it did not make, and removes nothing it did not make', async () => {
      for (const kind of ['file', 'link', 'marker'] as const) {
        const emulator = make();
        const made = envelope(emulator, 'apply', 0x10);
        // A marker with the very bytes this attempt would write is still not this attempt's.
        emulator.placeForeignEntry(kind, made.binding.attemptId);
        const refused = refusal(await create(emulator, made));
        assert.deepEqual(refused.checks, ['entry_present']);
        assert.equal(refused.reason, 'entry_present');
        const undo = envelope(emulator, 'rollback', 0x20, {
          rollbackOfAttemptId: made.binding.attemptId,
        });
        refusal(await remove(emulator, undo));
        assert.equal(emulator.slotView().kind, kind);
        assert.equal(emulator.mutations().total, 0);
        const seen = finding(await look(emulator, null));
        assert.equal(seen.slot, 'present_foreign');
      }
    });

    it('does not remove a marker that replaced the one it made, even with the same content', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      terminal(await create(emulator, made));
      emulator.placeForeignEntry('marker', made.binding.attemptId);
      const undo = envelope(emulator, 'rollback', 0x20, {
        rollbackOfAttemptId: made.binding.attemptId,
      });
      const refused = refusal(await remove(emulator, undo));
      assert.deepEqual(refused.checks, ['preimage_unknown']);
      assert.equal(emulator.slotView().kind, 'marker');
      assert.equal(emulator.mutations().total, 1);
      assert.equal(finding(await look(emulator, made)).ledger, 'inconsistent');
    });
  });

  describe('the ledger', () => {
    it('admits nothing without its ledger, does not call it a refusal, and an observation says so', async () => {
      for (const [fault, ledger] of [
        ['missing', 'missing'],
        ['unreadable', 'unreadable'],
      ] as const) {
        const emulator = make();
        if (fault === 'missing') {
          emulator.removeLedger();
        } else {
          emulator.corruptLedger();
        }
        const made = envelope(emulator, 'apply', 0x10);
        // Whether this attempt was admitted before cannot be read, so the answer is unknown, never a refusal.
        assert.deepEqual(await create(emulator, made), {
          kind: 'unknown',
          uncertainty: 'admission',
        });
        assert.deepEqual(emulator.revoke(made.claim.id), { state: 'pending' });
        const seen = finding(await look(emulator, made));
        assert.deepEqual(
          { slot: seen.slot, ledger: seen.ledger, writer: seen.noLateWriter },
          { slot: 'unknown', ledger, writer: 'not_proven' },
        );
        assert.equal(emulator.mutations().total, 0);
      }
    });

    it('refuses when the ledger cannot be made durable', async () => {
      const emulator = make();
      emulator.failLedgerWrites();
      assert.equal(
        refusal(await create(emulator, envelope(emulator, 'apply', 0x10))).cause,
        'ledger_unusable',
      );
      assert.equal(emulator.mutations().total, 0);
    });

    it('tells a restored ledger, and an old create delivered after the undo creates nothing', async () => {
      const emulator = make();
      const before = emulator.snapshotLedger();
      const made = envelope(emulator, 'apply', 0x10);
      terminal(await create(emulator, made));
      const undo = envelope(emulator, 'rollback', 0x20, {
        rollbackOfAttemptId: made.binding.attemptId,
      });
      terminal(await remove(emulator, undo));
      emulator.restoreLedger(before);
      assert.deepEqual(await create(emulator, made), { kind: 'unknown', uncertainty: 'admission' });
      assert.deepEqual(emulator.slotView(), { kind: 'empty', claimsAttemptId: null });
      assert.equal(emulator.mutations().total, 2);
      assert.equal(finding(await look(emulator, made)).ledger, 'restored');
      // A restored ledger cannot confirm a disarm: it does not know which writers it admitted.
      assert.equal(emulator.disarm(), 'unconfirmed');
    });

    it('puts back only a ledger that really was, and its records cannot be changed by reading them', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      const snapshot = emulator.snapshotLedger();
      assert.throws(() => {
        emulator.restoreLedger({ kind: 'm4a-emulator-ledger', writes: 1_000_000 });
      });
      assert.throws(() => {
        make().restoreLedger(snapshot);
      });
      emulator.setAuthorityAvailable(false);
      refusal(await create(emulator, made));
      const record = emulator.ledgerRecord(made.binding.attemptId);
      assert.ok(record !== undefined);
      assert.throws(() => {
        (record as { state: string }).state = 'terminal';
      }, TypeError);
      assert.throws(() => {
        (record.refusal?.checks as string[]).push('window_closed');
      }, TypeError);
      assert.equal(emulator.ledgerRecord(made.binding.attemptId)?.state, 'refused');
      assert.equal(emulator.mutations().total, 0);
    });
  });

  describe('crashes on each side of each durable boundary', () => {
    const expected = {
      before_admission_record: { mutations: 0, record: undefined, afterRestart: undefined },
      after_admission_record: { mutations: 0, record: 'admitted', afterRestart: 'quarantined' },
      after_effect: { mutations: 1, record: 'admitted', afterRestart: 'quarantined' },
      after_terminal_record: { mutations: 1, record: 'terminal', afterRestart: 'terminal' },
    } as const;

    for (const point of M4A_RECEIVER_CRASH_POINTS) {
      it(`does not do twice what it began before dying ${point.replaceAll('_', ' ')}`, async () => {
        const emulator = make();
        const made = envelope(emulator, 'apply', 0x10);
        emulator.planDeliveries({ copies: 2, receiverCrash: point });
        assert.deepEqual(await create(emulator, made), {
          kind: 'unknown',
          uncertainty: 'admission',
        });
        assert.equal(emulator.isDown, true);
        assert.equal(emulator.mutations().total, expected[point].mutations);
        assert.equal(emulator.ledgerRecord(made.binding.attemptId)?.state, expected[point].record);
        assert.deepEqual(await look(emulator, made), { kind: 'unknown' });

        emulator.restart();
        assert.equal(
          emulator.ledgerRecord(made.binding.attemptId)?.state,
          expected[point].afterRestart,
        );
        // The copy still in the transport arrives now.
        const [copy] = emulator.deliverAll();
        if (point === 'before_admission_record') {
          // Nothing was written: this is its first admission, and it is the only one.
          terminal(copy ?? null);
          assert.equal(emulator.mutations().total, 1);
        } else if (point === 'after_terminal_record') {
          assert.equal(terminal(copy ?? null).replayed, true);
          assert.equal(finding(await look(emulator, made)).slot, 'present_owned');
        } else {
          // An interval that was not finished is quarantined: not resumed, not done again, and it holds the slot.
          assert.deepEqual(copy, { kind: 'unknown', uncertainty: 'writer_termination' });
          const seen = finding(await look(emulator, made));
          assert.deepEqual(
            { slot: seen.slot, ledger: seen.ledger, writer: seen.noLateWriter },
            { slot: 'unknown', ledger: 'inconsistent', writer: 'not_proven' },
          );
          const next = envelope(emulator, 'apply', 0x30);
          const held = refusal(await create(emulator, next));
          assert.equal(held.code, 'm4a_guard_held');
          assert.equal(held.attemptId, made.binding.attemptId);
          const undo = envelope(emulator, 'rollback', 0x40, {
            rollbackOfAttemptId: made.binding.attemptId,
          });
          assert.equal(refusal(await remove(emulator, undo)).code, 'm4a_guard_held');
          assert.equal(emulator.disarm(), 'unconfirmed');
        }
        assert.ok(emulator.mutations().total <= 1);
      });
    }

    for (const point of M4A_RECEIVER_CRASH_POINTS) {
      it(`does not remove twice, nor bring back, when it dies ${point.replaceAll('_', ' ')} of a remove`, async () => {
        const emulator = make();
        const made = envelope(emulator, 'apply', 0x10);
        terminal(await create(emulator, made));
        const undo = envelope(emulator, 'rollback', 0x20, {
          rollbackOfAttemptId: made.binding.attemptId,
        });
        emulator.planDeliveries({ copies: 2, receiverCrash: point });
        assert.deepEqual(await remove(emulator, undo), {
          kind: 'unknown',
          uncertainty: 'admission',
        });
        emulator.restart();
        const [copy] = emulator.deliverAll();
        const removes = emulator.mutations().removes;
        if (point === 'before_admission_record') {
          assert.equal(terminal(copy ?? null).replayed, false);
          assert.equal(removes, 1);
        } else if (point === 'after_terminal_record') {
          assert.equal(terminal(copy ?? null).replayed, true);
          assert.equal(removes, 1);
        } else {
          assert.deepEqual(copy, { kind: 'unknown', uncertainty: 'writer_termination' });
          assert.equal(removes, point === 'after_effect' ? 1 : 0);
          // The quarantined remove holds the slot: neither a create nor another remove is admitted.
          assert.equal(
            refusal(await create(emulator, envelope(emulator, 'apply', 0x30))).code,
            'm4a_guard_held',
          );
          const again = envelope(emulator, 'rollback', 0x40, {
            rollbackOfAttemptId: made.binding.attemptId,
          });
          assert.equal(refusal(await remove(emulator, again)).code, 'm4a_guard_held');
        }
        assert.equal(emulator.mutations().creates, 1, 'the marker is never made again');
        // The old create, delivered again now, is answered from the ledger.
        const old = await create(emulator, made);
        assert.ok(old.kind !== 'terminal' || old.replayed);
        assert.equal(emulator.mutations().creates, 1);
      });
    }

    it('sends nothing when the sender dies before the send, and the request once when it dies after', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      emulator.planDeliveries({ sender: 'crash_before_send' });
      await assert.rejects(emulator.port.dispatchCreate(made.request), M4aEmulatedCrash);
      assert.deepEqual(emulator.pending(), []);
      emulator.planDeliveries({ sender: 'crash_after_send' });
      await assert.rejects(emulator.port.dispatchCreate(made.request), M4aEmulatedCrash);
      assert.equal(emulator.pending().length, 1);
      emulator.deliverAll();
      assert.equal(emulator.mutations().total, 1);
    });
  });

  describe('disarm and restore', () => {
    it('refuses while disarmed, also after a restart, and an old generation after a re-arm', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      emulator.planDeliveries({ delivery: 'held' });
      await create(emulator, made);
      assert.equal(emulator.disarm(), 'confirmed');
      // A delivery that was queued before the disarm is refused too.
      const [queued] = emulator.deliverAll();
      const refused = refusal(queued ?? null);
      assert.deepEqual([refused.code, refused.reason], ['m4a_disarmed', 'disarm_confirmed']);
      emulator.crash();
      emulator.restart();
      assert.equal(emulator.isArmed, false, 'a restart does not re-arm');
      assert.equal(
        refusal(await create(emulator, envelope(emulator, 'apply', 0x30))).code,
        'm4a_disarmed',
      );
      emulator.rearm();
      assert.equal(emulator.admissionGeneration, M4A_EMULATOR_DEFAULTS.admissionGeneration + 1);
      // The restored database still says enabled and holds envelopes of the old generation.
      const old = envelope(emulator, 'apply', 0x50, { admissionGeneration: 2 });
      const stale = refusal(await create(emulator, old));
      assert.deepEqual([stale.code, stale.reason], ['m4a_admission_refused', 'generation_stale']);
      terminal(await create(emulator, envelope(emulator, 'apply', 0x60)));
      assert.equal(emulator.mutations().total, 1);
    });

    it('does not confirm a disarm whose acknowledgement was lost', () => {
      const emulator = make();
      assert.equal(emulator.disarm('lost'), 'unconfirmed');
      assert.equal(emulator.isArmed, false);
      assert.throws(() => {
        make().rearm();
      });
    });
  });

  describe('configuration', () => {
    it('cannot be given a destination', () => {
      for (const extra of [
        { host: 'lab.example.test' },
        { address: '192.0.2.10' },
        { port: 22 },
        { path: '/var/lib/swellwright' },
        { directory: '/tmp' },
        { command: 'sh' },
        { user: 'root' },
        { privateKey: 'x' },
        { password: 'x' },
      ]) {
        assert.throws(() => createM4aEmulator(extra as unknown as Partial<M4aEmulatorOptions>));
      }
      assert.throws(() => createM4aEmulator({ targetAlias: 'lab.example.test' }));
      assert.throws(() => createM4aEmulator({ unrelatedEntries: ['../etc'] }));
      const emulator = make();
      assert.equal(emulator.mode, 'emulator');
      assert.equal(emulator.port.mode, 'emulator');
      assert.equal(emulator.contactsHost, false);
    });

    it('reaches no file system, network or process', () => {
      for (const file of ['./receiver.js', './index.js']) {
        const source = readFileSync(new URL(file, import.meta.url), 'utf8');
        const imports = [...source.matchAll(/from '([^']+)'/gu)].map((match) => match[1]);
        for (const name of imports) {
          assert.ok(
            [
              'zod',
              '@swellwright/contracts',
              '@swellwright/engine',
              '@swellwright/policy',
            ].includes(name ?? '') || (name ?? '').startsWith('.'),
            `the emulator imports ${String(name)}`,
          );
        }
        for (const forbidden of [
          /\bnode:[a-z]/u,
          /\brequire\(/u,
          /\bimport\(/u,
          /\bprocess\./u,
          /\bfetch\(/u,
          /\bglobalThis\b/u,
        ]) {
          assert.ok(!forbidden.test(source), `the emulator uses ${String(forbidden)}`);
        }
      }
    });
  });

  describe('the review of the second slice: what history cannot prove is never final', () => {
    it('keeps a restored ledger restored when a revocation that waited is written after the restore', async () => {
      const emulator = make();
      const before = emulator.snapshotLedger();
      const made = envelope(emulator, 'apply', 0x10);
      terminal(await create(emulator, made));
      const undo = envelope(emulator, 'rollback', 0x20, {
        rollbackOfAttemptId: made.binding.attemptId,
      });
      terminal(await remove(emulator, undo));
      const other = envelope(emulator, 'apply', 0x30);
      emulator.planDeliveries({
        pauseAfterCheck: (e) => {
          // The revocation waits for the admission in hand; the old ledger is put back meanwhile.
          e.revoke(other.claim.id);
          e.restoreLedger(before);
        },
      });
      const during = await create(emulator, other);
      assert.notEqual(during.kind, 'terminal');
      // The old create of the undone attempt arrives again: it must not create the marker a second time.
      const again = await create(emulator, made);
      assert.notEqual(again.kind, 'terminal');
      assert.equal(finding(await look(emulator, made)).ledger, 'restored');
      assert.equal(emulator.revocation(other.claim.id).state, 'pending');
      assert.equal(emulator.mutations().creates, 1);
      assert.equal(emulator.mutations().total, 2);
    });

    it('writes nothing that waited once the ledger it waited on is gone, and no counter goes back', async () => {
      for (const fault of ['restore', 'remove', 'corrupt', 'unwritable'] as const) {
        const emulator = make();
        const before = emulator.snapshotLedger();
        // Something is written after the copy, so the copy is older than the ledger.
        assert.equal(emulator.revoke(id(0x999)).state, 'effective');
        const made = envelope(emulator, 'apply', 0x10);
        emulator.planDeliveries({
          pauseAfterCheck: (e) => {
            e.revoke(made.claim.id);
            e.disarm();
            e.setAccess({ accessRevision: 4, destinationRevision: 7 });
            if (fault === 'restore') {
              e.restoreLedger(before);
            } else if (fault === 'remove') {
              e.removeLedger();
            } else if (fault === 'corrupt') {
              e.corruptLedger();
            } else {
              e.failLedgerWrites();
            }
          },
        });
        const answer = await create(emulator, made);
        assert.notEqual(answer.kind, 'terminal', fault);
        assert.equal(emulator.revocation(made.claim.id).state, 'pending', fault);
        emulator.crash();
        emulator.restart();
        assert.notEqual(finding(await look(emulator, null)).ledger, 'consistent', fault);
        assert.equal(emulator.mutations().total, 0, fault);
      }
    });

    it('does not call an attempt refused when it cannot read whether it was admitted before', async () => {
      for (const fault of ['remove', 'corrupt', 'restore'] as const) {
        const emulator = make();
        const before = emulator.snapshotLedger();
        const made = envelope(emulator, 'apply', 0x10);
        // The first delivery is admitted and done; its answer is lost.
        emulator.planDeliveries({ reply: 'lost' });
        assert.deepEqual(await create(emulator, made), {
          kind: 'unknown',
          uncertainty: 'admission',
        });
        if (fault === 'remove') {
          emulator.removeLedger();
        } else if (fault === 'corrupt') {
          emulator.corruptLedger();
        } else {
          emulator.restoreLedger(before);
        }
        // The second delivery: a refusal would say there was no effect, and there was one.
        const second = await create(emulator, made);
        assert.equal(second.kind, 'unknown', `${fault}: ${JSON.stringify(second)}`);
        assert.equal(emulator.mutations().creates, 1);
      }
      // A ledger it can still read but no longer write answers from what it read.
      const unwritable = make();
      const made = envelope(unwritable, 'apply', 0x10);
      unwritable.planDeliveries({ reply: 'lost' });
      await create(unwritable, made);
      unwritable.failLedgerWrites();
      assert.equal(terminal(await create(unwritable, made)).replayed, true);
      const fresh = envelope(unwritable, 'apply', 0x30);
      assert.equal(refusal(await create(unwritable, fresh)).reason, 'ledger_unavailable');
      assert.equal(unwritable.mutations().creates, 1);
    });

    it('never makes a ledger usable again once it was lost, even with a copy of the same length', async () => {
      for (const fault of ['remove', 'corrupt', 'unwritable'] as const) {
        const emulator = make();
        const copy = emulator.snapshotLedger();
        const made = envelope(emulator, 'apply', 0x10);
        if (fault === 'remove') {
          emulator.removeLedger();
        } else if (fault === 'corrupt') {
          emulator.corruptLedger();
        } else {
          emulator.failLedgerWrites();
        }
        const lost = await create(emulator, made);
        assert.notEqual(lost.kind, 'terminal');
        emulator.restoreLedger(copy);
        const again = await create(emulator, made);
        assert.notEqual(again.kind, 'terminal', fault);
        assert.notEqual(finding(await look(emulator, made)).ledger, 'consistent', fault);
        assert.equal(emulator.mutations().total, 0, fault);
      }
    });

    it('compares identifiers only in their canonical form', async () => {
      // A revocation of the approval in other letters revokes it.
      const revoked = make();
      const made = envelope(revoked, 'apply', 0x10);
      assert.equal(revoked.revoke(made.claim.id.toUpperCase()).state, 'effective');
      assert.deepEqual(refusal(await create(revoked, made)).checks, ['approval_revoked']);
      assert.equal(revoked.mutations().total, 0);

      // An approval used once cannot be used again in other letters.
      const consumed = make();
      const first = envelope(consumed, 'apply', 0x10);
      terminal(await create(consumed, first));
      consumed.clearSlotExternally();
      const second = envelope(consumed, 'apply', 0x30, {
        approvalId: first.claim.id.toUpperCase(),
      });
      assert.notEqual((await create(consumed, second)).kind, 'terminal');
      assert.equal(consumed.mutations().total, 1);

      // A refused attempt is not admitted later in other letters.
      const burned = make();
      const attempt = envelope(burned, 'apply', 0x10);
      burned.setAuthorityAvailable(false);
      refusal(await create(burned, attempt));
      burned.setAuthorityAvailable(true);
      const upper = sealM4aBinding({
        ...attempt.binding,
        attemptId: attempt.binding.attemptId.toUpperCase(),
      });
      const answer = await burned.port.dispatchCreate({
        binding: upper,
        approval: { ...attempt.claim, envelopeHash: upper.envelopeHash },
      });
      assert.notEqual(keep(answer).kind, 'terminal');
      assert.equal(burned.mutations().total, 0);
    });

    it('admits nothing and proves nothing once its clock has lost its calibration', async () => {
      // Behind: true time 10:16 is past the deadline, the clock reads 10:14 and claims to be exact.
      const behind = make({ startAt: at('2026-12-26T10:16:00Z') });
      behind.clock.setSkew(-minutes(2));
      assert.deepEqual(refusal(await create(behind, envelope(behind, 'apply', 0x10))).checks, [
        'clock_unbounded',
      ]);
      // Ahead, with a first delivery still held: nothing it says about the time is evidence.
      const ahead = make();
      const made = envelope(ahead, 'apply', 0x10);
      ahead.planDeliveries({ delivery: 'held' });
      await create(ahead, made);
      ahead.clock.setSkew(minutes(90));
      assert.equal(finding(await look(ahead, made)).noLateWriter, 'not_proven');
      assert.deepEqual(refusal(ahead.deliverAll()[0] ?? null).checks, ['clock_unbounded']);
      assert.equal(behind.mutations().total + ahead.mutations().total, 0);
    });

    it('does not prove for an attempt it never saw from an envelope it cannot tie to that attempt', async () => {
      const emulator = make();
      const real = envelope(emulator, 'apply', 0x10);
      emulator.planDeliveries({ delivery: 'held' });
      await create(emulator, real);
      // Another envelope of the same attempt, consistent with itself, whose window ended at 10:05.
      const other = envelope(emulator, 'apply', 0x10, {
        notAfter: '2026-12-26T10:05:00Z',
        evidenceExpiresAt: '2026-12-26T10:05:00Z',
      });
      assert.equal(other.binding.attemptId, real.binding.attemptId);
      emulator.clock.advance(minutes(10));
      assert.equal(finding(await look(emulator, other)).noLateWriter, 'not_proven');
      assert.equal(finding(await look(emulator, real)).noLateWriter, 'not_proven');
      // The real delivery was a writer still to come.
      terminal(emulator.deliverAll()[0] ?? null);
      assert.equal(emulator.mutations().creates, 1);
      // What it has seen it can speak for, and only for the envelope it saw.
      assert.equal(finding(await look(emulator, real)).noLateWriter, 'proven');
      assert.equal((await look(emulator, other)).kind, 'refused');
    });

    it('aborts the operation in hand when it dies during it', async () => {
      for (const restart of [false, true]) {
        const emulator = make();
        const made = envelope(emulator, 'apply', 0x10);
        emulator.planDeliveries({
          pauseAfterCheck: (e) => {
            e.crash();
            if (restart) {
              e.restart();
            }
          },
        });
        assert.deepEqual(await create(emulator, made), {
          kind: 'unknown',
          uncertainty: 'admission',
        });
        assert.equal(emulator.mutations().total, 0, `restart ${String(restart)}`);
        assert.equal(emulator.ledgerRecord(made.binding.attemptId), undefined);
        if (!restart) {
          emulator.restart();
        }
        // Nothing of the dead operation was written: the next delivery is the one admission.
        assert.equal(terminal(await create(emulator, made)).replayed, false);
        assert.equal(emulator.mutations().total, 1);
      }
    });
  });

  describe('the second review: what one delivery did is not what the attempt did', () => {
    it('does not close an attempt because one delivery of it was malformed or went the wrong way', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      emulator.planDeliveries({ delivery: 'held' });
      await create(emulator, made);
      // The same attempt, sent as a remove, and in a form the port does not read.
      const wrongWay = keep(await emulator.port.dispatchRemove(made.request));
      assert.notEqual(wrongWay.kind, 'refused');
      assert.notEqual(wrongWay.kind, 'terminal');
      const malformed = keep(
        await emulator.port.dispatchCreate({
          ...made.request,
          path: '/x',
        } as unknown as Envelope['request']),
      );
      assert.notEqual(malformed.kind, 'refused');
      // The delivery that was held is the attempt, and it is admitted once.
      terminal(emulator.deliverAll()[0] ?? null);
      assert.equal(emulator.mutations().creates, 1);
    });

    it('never goes back to an old revision, so a queued first delivery is not admitted after a change and back', async () => {
      const access = make();
      const made = envelope(access, 'apply', 0x10);
      access.planDeliveries({ delivery: 'held' });
      await create(access, made);
      access.setAccess({ accessRevision: 5, destinationRevision: 7 });
      assert.throws(() => {
        access.setAccess({ accessRevision: 4, destinationRevision: 7 });
      }, RangeError);
      assert.throws(() => {
        access.setAccess({ accessRevision: 5, destinationRevision: 6 });
      }, RangeError);
      assert.deepEqual(refusal(access.deliverAll()[0] ?? null).staleReasons, [
        'access_revision_changed',
      ]);

      const lab = make();
      const other = envelope(lab, 'apply', 0x10);
      lab.planDeliveries({ delivery: 'held' });
      await create(lab, other);
      lab.setLabSet(6, null);
      const member = {
        targetAlias: 'lab-one',
        targetEpoch: 3,
        hostPin: other.binding.hostPin,
        identity: 'verified',
        tag: 'sw-lab',
        scope: ['lab-marker'],
      } as const;
      assert.throws(() => {
        lab.setLabSet(5, member);
      }, RangeError);
      // A set that changed does not keep the revision it had.
      assert.throws(() => {
        lab.setLabSet(6, member);
      }, RangeError);
      assert.ok(refusal(lab.deliverAll()[0] ?? null).checks.includes('lab_set_changed'));
      assert.equal(access.mutations().total + lab.mutations().total, 0);
    });

    it('records nothing and proves nothing for an envelope of another target', async () => {
      const mine = make();
      const theirs = make({ hostPin: `SHA256:${'B'.repeat(42)}A` });
      assert.equal(mine.epoch, theirs.epoch);
      // An envelope for the first installation, delivered to the second.
      const made = envelope(mine, 'apply', 0x10);
      const answer = await create(theirs, made);
      assert.notEqual(answer.kind, 'refused');
      assert.notEqual(answer.kind, 'terminal');
      assert.equal(theirs.ledgerRecord(made.binding.attemptId), undefined);
      const seen = await look(theirs, made);
      assert.equal(seen.kind, 'refused');
      // Another epoch is another installation too.
      const later = envelope(mine, 'apply', 0x30, { targetEpoch: 4 });
      assert.notEqual((await create(mine, later)).kind, 'refused');
      assert.equal(mine.ledgerRecord(later.binding.attemptId), undefined);
      assert.equal(mine.mutations().total + theirs.mutations().total, 0);
    });

    it('lets a living writer that stalls after its admission finish once, and orders what came meanwhile after it', async () => {
      const emulator = make({ startAt: at('2026-12-26T10:14:00Z') });
      const made = envelope(emulator, 'apply', 0x10);
      const other = envelope(emulator, 'apply', 0x30, { decidedAt: '2026-12-26T10:10:00Z' });
      const meanwhile: {
        revoked?: ReturnType<M4aReceiverEmulator['revoke']>;
        disarmed?: ReturnType<M4aReceiverEmulator['disarm']>;
        seen?: Promise<M4aObserveResult>;
        duplicate?: Promise<M4aDispatchResult>;
        second?: Promise<M4aDispatchResult>;
      } = {};
      emulator.planDeliveries({
        pauseAfterAdmission: (e) => {
          // Long enough for the approval, the window and the evidence to end.
          e.clock.advance(minutes(60));
          meanwhile.revoked = e.revoke(made.claim.id);
          meanwhile.disarmed = e.disarm();
          meanwhile.seen = look(e, made);
          meanwhile.duplicate = e.port.dispatchCreate(made.request);
          meanwhile.second = e.port.dispatchCreate(other.request);
        },
      });
      const answer = terminal(await create(emulator, made));
      assert.equal(answer.admission.admittedAt, '2026-12-26T10:14:00.000Z');
      assert.deepEqual(
        [meanwhile.revoked, meanwhile.disarmed],
        [{ state: 'pending' }, 'unconfirmed'],
      );
      // While the writer was alive, an observation saw it unresolved and proved nothing.
      assert.ok(meanwhile.seen !== undefined);
      const during = finding(await meanwhile.seen);
      assert.deepEqual(
        { slot: during.slot, ledger: during.ledger, writer: during.noLateWriter },
        { slot: 'unknown', ledger: 'inconsistent', writer: 'not_proven' },
      );
      // What arrived meanwhile waited, and comes after the admission in the order.
      assert.deepEqual(await meanwhile.duplicate, { kind: 'unknown', uncertainty: 'send' });
      assert.deepEqual(await meanwhile.second, { kind: 'unknown', uncertainty: 'send' });
      const ack = emulator.revocation(made.claim.id);
      assert.ok(ack.state === 'effective' && ack.receiverSeq > answer.admission.receiverSeq);
      assert.equal(emulator.isArmed, false);
      const [again, next] = emulator.deliverAll();
      assert.equal(terminal(again ?? null).replayed, true);
      assert.equal(refusal(next ?? null).code, 'm4a_disarmed');
      assert.deepEqual(emulator.mutations().log, [
        { kind: 'create', attemptId: made.binding.attemptId, receiverSeq: 1 },
      ]);
      assert.equal(finding(await look(emulator, made)).noLateWriter, 'proven');
    });

    it('aborts a writer that stalls after its admission when the receiver dies meanwhile, and quarantines it', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      emulator.planDeliveries({
        pauseAfterAdmission: (e) => {
          e.crash();
          e.restart();
        },
      });
      assert.deepEqual(await create(emulator, made), { kind: 'unknown', uncertainty: 'admission' });
      assert.equal(emulator.mutations().total, 0);
      assert.equal(emulator.ledgerRecord(made.binding.attemptId)?.state, 'quarantined');
      assert.deepEqual(await create(emulator, made), {
        kind: 'unknown',
        uncertainty: 'writer_termination',
      });
      assert.equal(emulator.mutations().total, 0);
    });
  });

  describe('the third review: what holds at the moment of the effect', () => {
    it('creates nothing over an entry that appeared while an admitted writer stalled', async () => {
      for (const kind of ['file', 'link', 'marker'] as const) {
        const emulator = make();
        const made = envelope(emulator, 'apply', 0x10);
        emulator.planDeliveries({
          pauseAfterAdmission: (e) => {
            e.placeForeignEntry(kind, made.binding.attemptId);
          },
        });
        const answer = await create(emulator, made);
        assert.notEqual(answer.kind, 'terminal', kind);
        assert.equal(emulator.slotView().kind, kind);
        assert.equal(emulator.mutations().total, 0, kind);
        assert.notEqual(emulator.ledgerRecord(made.binding.attemptId)?.state, 'terminal', kind);
        assert.equal(finding(await look(emulator, made)).noLateWriter, 'not_proven', kind);
      }
    });

    it('removes nothing but the very entry its create made, even when a swapped one has the same bytes', async () => {
      for (const swap of ['marker', 'file', 'gone'] as const) {
        const emulator = make();
        const made = envelope(emulator, 'apply', 0x10);
        terminal(await create(emulator, made));
        const undo = envelope(emulator, 'rollback', 0x20, {
          rollbackOfAttemptId: made.binding.attemptId,
        });
        emulator.planDeliveries({
          pauseAfterAdmission: (e) => {
            if (swap === 'gone') {
              e.clearSlotExternally();
            } else {
              e.placeForeignEntry(swap, made.binding.attemptId);
            }
          },
        });
        const answer = await remove(emulator, undo);
        assert.notEqual(answer.kind, 'terminal', swap);
        assert.equal(emulator.slotView().kind, swap === 'gone' ? 'empty' : swap, swap);
        assert.equal(emulator.mutations().removes, 0, swap);
        assert.notEqual(emulator.ledgerRecord(undo.binding.attemptId)?.state, 'terminal', swap);
      }
    });

    it('keeps the lab set it was given, whatever the caller does to its copy afterwards', async () => {
      for (const when of ['now', 'deferred'] as const) {
        const emulator = make();
        const member = {
          targetAlias: 'lab-one',
          targetEpoch: 3,
          hostPin: M4A_EMULATOR_DEFAULTS.hostPin,
          identity: 'verified' as const,
          tag: 'sw-lab' as const,
          scope: ['other-slot'],
        };
        if (when === 'now') {
          emulator.setLabSet(6, member);
          member.scope.push('lab-marker');
        } else {
          // Set while another operation is in hand: it is applied after it, from the copy taken at the call.
          emulator.planDeliveries({
            pauseAfterCheck: (e) => {
              e.setLabSet(6, member);
              member.scope.push('lab-marker');
              e.setAuthorityAvailable(false);
            },
          });
          refusal(await create(emulator, envelope(emulator, 'apply', 0x10)));
          emulator.setAuthorityAvailable(true);
        }
        // The caller's array now names the slot, under the same revision: the receiver's set does not.
        const second = envelope(emulator, 'apply', 0x30, { labSetRevision: 6 });
        assert.deepEqual(
          refusal(await create(emulator, second)).checks,
          ['lab_scope_incomplete'],
          when,
        );
        assert.equal(emulator.mutations().total, 0, when);
      }
    });

    it('blocks new admissions after a disarm it could not confirm, and does not call that confirmed', async () => {
      const emulator = make();
      const made = envelope(emulator, 'apply', 0x10);
      emulator.planDeliveries({ receiverCrash: 'after_admission_record' });
      await create(emulator, made);
      emulator.restart();
      // An interval is unresolved: the receiver is disarmed, but not ready for a restore.
      assert.equal(emulator.disarm(), 'unconfirmed');
      const refused = refusal(await create(emulator, envelope(emulator, 'apply', 0x30)));
      assert.deepEqual([refused.code, refused.reason], ['m4a_disarmed', 'disarm_unconfirmed']);
      const lost = make();
      assert.equal(lost.disarm('lost'), 'unconfirmed');
      assert.equal(
        refusal(await create(lost, envelope(lost, 'apply', 0x10))).reason,
        'disarm_unconfirmed',
      );
      assert.equal(emulator.mutations().total + lost.mutations().total, 0);
    });
  });

  // Last, over every answer the tests above got.
  it('answers only what the port and the contract allow', () => {
    assert.ok(answers.length > 60);
    for (const answer of answers) {
      const dispatched = M4aDispatchResultSchema.safeParse(answer);
      const observed = M4aObserveResultSchema.safeParse(answer);
      assert.ok(dispatched.success || observed.success, JSON.stringify(answer));
      if (answer.kind !== 'refused') {
        continue;
      }
      const { code, reason, staleReasons, attemptId } = answer.refusal;
      const details: { -readonly [K in keyof M4aErrorDetails]: M4aErrorDetails[K] } = {};
      if (reason !== null) {
        details.reason = reason;
      }
      if (code === 'm4a_approval_stale') {
        details.staleReasons = [...staleReasons];
      }
      if (attemptId !== null) {
        details.attemptId = attemptId;
      }
      const parsed = M4aErrorSchema.safeParse({
        error: { code, message: M4A_ERROR_MESSAGES[code], requestId: 'req-emulator', details },
      });
      assert.ok(parsed.success, `${code} ${JSON.stringify(details)}`);
    }
  });
});
