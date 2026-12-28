import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { M4aDispatchResultSchema, type M4aDispatchResult } from '../m4a/port.js';
import { at, envelope, type Envelope, type EnvelopeOptions } from '../test-util.js';
import { createM4aEmulator, type M4aReceiverEmulator } from './receiver.js';

// The acceptance of slice 7 at the receiver (ADR 0057, Delivery slice 7): the receiver refuses an operation before the
// start of the window, after its end, after the end of the approval and after the expiry of the evidence, each on its
// own clock, with the clock skewed in both directions within the bound it declares; and it records an admission in its
// ledger, with its place in the receiver order, before it makes the effect and before it answers. Both operations, a
// create and the remove of a create, are held to the same table.
//
// A case is chosen so that it fails if the rule it names is removed: a clock ahead refuses where true time would still
// admit (a receiver deciding on true time instead of its own clock admits it), and a clock behind refuses only through
// its bound (a receiver reading its clock without the bound admits it). Every value is synthetic.

const MIN = 60_000;

type Operation = 'create' | 'remove';
type Boundary = 'window_start' | 'window_end' | 'approval_end' | 'evidence_expiry';

/** The envelope of each boundary: that boundary is the earliest one that can refuse. */
const ENVELOPES: Readonly<Record<Boundary, EnvelopeOptions>> = {
  // Decided before the window opens; the approval ends at 10:13, the window opens at 10:00.
  window_start: { decidedAt: '2026-12-26T09:58:00Z' },
  // The window ends at 10:20, before the approval (10:25) and the evidence (10:45).
  window_end: { notAfter: '2026-12-26T10:20:00Z', decidedAt: '2026-12-26T10:10:00Z' },
  // The approval ends at 10:15, before the window (11:00) and the evidence (10:45).
  approval_end: {},
  // The evidence expires at 10:20, before the approval (10:25) and the window (11:00).
  evidence_expiry: { evidenceExpiresAt: '2026-12-26T10:20:00Z', decidedAt: '2026-12-26T10:10:00Z' },
};

/** The check of the policy that refuses at each boundary, and only it. */
const CHECK: Readonly<Record<Boundary, string>> = {
  window_start: 'window_not_open',
  window_end: 'window_closed',
  approval_end: 'approval_too_old',
  evidence_expiry: 'evidence_expired',
};

interface ClockCase {
  readonly boundary: Boundary;
  readonly skew: 'ahead' | 'behind';
  /** The skew of the receiver's clock and the bound it declares, in milliseconds. */
  readonly skewMs: number;
  readonly uncertaintyMs: number;
  /** True time when the delivery arrives. */
  readonly refusedAt: string;
  /** How far true time moves while the receiver stalls between its first check and its record. */
  readonly stallMs: number;
  /** True time of an in-time delivery with the same clock: admitted. */
  readonly admittedAt: string;
}

const CASES: readonly ClockCase[] = [
  // Ahead by 1 minute with a bound of 4: its clock says 10:03, and the time may still be 09:59.
  {
    boundary: 'window_start',
    skew: 'ahead',
    skewMs: MIN,
    uncertaintyMs: 4 * MIN,
    refusedAt: '2026-12-26T10:02:00.000Z',
    stallMs: 0,
    admittedAt: '2026-12-26T10:04:00.000Z',
  },
  // Behind by 2 minutes: true time is past the start, its own clock (10:01) less its bound is not.
  {
    boundary: 'window_start',
    skew: 'behind',
    skewMs: -2 * MIN,
    uncertaintyMs: 2 * MIN,
    refusedAt: '2026-12-26T10:03:00.000Z',
    stallMs: 0,
    admittedAt: '2026-12-26T10:05:00.000Z',
  },
  // Ahead: true time (10:17) is inside the window, its own clock (10:19) and its bound are not.
  {
    boundary: 'window_end',
    skew: 'ahead',
    skewMs: 2 * MIN,
    uncertaintyMs: 2 * MIN,
    refusedAt: '2026-12-26T10:17:00.000Z',
    stallMs: 0,
    admittedAt: '2026-12-26T10:15:00.000Z',
  },
  // Behind: the end passes while it stalls; its own clock reads 10:18, only its bound reaches the end.
  {
    boundary: 'window_end',
    skew: 'behind',
    skewMs: -2 * MIN,
    uncertaintyMs: 2 * MIN,
    refusedAt: '2026-12-26T10:19:59.500Z',
    stallMs: 1000,
    admittedAt: '2026-12-26T10:19:59.000Z',
  },
  {
    boundary: 'approval_end',
    skew: 'ahead',
    skewMs: 2 * MIN,
    uncertaintyMs: 2 * MIN,
    refusedAt: '2026-12-26T10:12:00.000Z',
    stallMs: 0,
    admittedAt: '2026-12-26T10:10:00.000Z',
  },
  {
    boundary: 'approval_end',
    skew: 'behind',
    skewMs: -2 * MIN,
    uncertaintyMs: 2 * MIN,
    refusedAt: '2026-12-26T10:14:59.500Z',
    stallMs: 1000,
    admittedAt: '2026-12-26T10:14:59.000Z',
  },
  {
    boundary: 'evidence_expiry',
    skew: 'ahead',
    skewMs: 2 * MIN,
    uncertaintyMs: 2 * MIN,
    refusedAt: '2026-12-26T10:17:00.000Z',
    stallMs: 0,
    admittedAt: '2026-12-26T10:15:00.000Z',
  },
  {
    boundary: 'evidence_expiry',
    skew: 'behind',
    skewMs: -2 * MIN,
    uncertaintyMs: 2 * MIN,
    refusedAt: '2026-12-26T10:19:59.500Z',
    stallMs: 1000,
    admittedAt: '2026-12-26T10:19:59.000Z',
  },
];

const parsed = (answer: M4aDispatchResult): M4aDispatchResult => {
  // Every answer is one the port allows.
  M4aDispatchResultSchema.parse(answer);
  return answer;
};

/**
 * A receiver at true time `when`, its clock skewed as the case says. For a remove it first admitted and finished the
 * create the remove undoes, at 09:50 on an exact clock, so the slot holds that create's marker.
 */
async function receiverFor(
  operation: Operation,
  clock: ClockCase,
  when: string,
): Promise<{
  readonly emulator: M4aReceiverEmulator;
  readonly sealed: Envelope;
  readonly send: () => Promise<M4aDispatchResult>;
}> {
  const emulator = createM4aEmulator({ startAt: at('2026-12-26T09:50:00Z') });
  let source: Envelope | null = null;
  if (operation === 'remove') {
    source = envelope(emulator, 'apply', 0x10, {
      notBefore: '2026-12-26T09:50:00Z',
      decidedAt: '2026-12-26T09:50:00Z',
    });
    const made = parsed(await emulator.port.dispatchCreate(source.request));
    assert.equal(made.kind, 'terminal');
  }
  emulator.clock.advance(at(when) - emulator.clock.now());
  emulator.setClockUncertainty(clock.uncertaintyMs);
  emulator.clock.setSkew(clock.skewMs);
  const options = ENVELOPES[clock.boundary];
  const sealed =
    source === null
      ? envelope(emulator, 'apply', 0x20, options)
      : envelope(emulator, 'rollback', 0x20, {
          ...options,
          rollbackOfAttemptId: source.binding.attemptId,
        });
  const send = async () =>
    parsed(
      operation === 'create'
        ? await emulator.port.dispatchCreate(sealed.request)
        : await emulator.port.dispatchRemove(sealed.request),
    );
  return { emulator, sealed, send };
}

const label = (operation: Operation, clock: ClockCase): string =>
  `${operation}: ${clock.boundary.replaceAll('_', ' ')}, its clock ${clock.skew} by ${String(
    Math.abs(clock.skewMs) / MIN,
  )} min within a bound of ${String(clock.uncertaintyMs / MIN)} min`;

describe('the M4a receiver on its own clock (slice 7)', () => {
  for (const operation of ['create', 'remove'] as const) {
    for (const clock of CASES) {
      it(`refuses ${label(operation, clock)}, records the refusal in its order and changes nothing`, async () => {
        const { emulator, sealed, send } = await receiverFor(operation, clock, clock.refusedAt);
        const before = emulator.mutations();
        const slot = emulator.slotView();
        if (clock.stallMs > 0) {
          emulator.planDeliveries({
            pauseAfterCheck: (e) => {
              e.clock.advance(clock.stallMs);
            },
          });
        }
        const answer = await send();
        assert.ok(answer.kind === 'refused', JSON.stringify(answer));
        // The policy names the boundary and nothing else: the receiver refused for its window on its own clock.
        assert.deepEqual(answer.refusal.checks, [CHECK[clock.boundary]]);
        assert.equal(answer.refusal.cause, 'policy');
        assert.equal(answer.replayed, false);
        // A recorded refusal, with its place in the receiver order: final for this attempt.
        assert.ok(answer.receiverSeq !== null && answer.receiverSeq > 0);
        const record = emulator.ledgerRecord(sealed.binding.attemptId);
        assert.equal(record?.state, 'refused');
        assert.equal(record.refusalSeq, answer.receiverSeq);
        assert.equal(record.admission, null);
        // No change to the slot, and none recorded as made.
        assert.deepEqual(emulator.mutations(), before);
        assert.deepEqual(emulator.slotView(), slot);
        assert.ok(
          !emulator
            .journal()
            .some(
              (entry) =>
                entry.attemptId === sealed.binding.attemptId &&
                (entry.event === 'admission_recorded' || entry.event === 'effect_applied'),
            ),
        );
        // A later delivery of the same attempt is the recorded refusal again, whatever the time is then.
        emulator.clock.setSkew(0);
        const again = await send();
        assert.ok(again.kind === 'refused' && again.replayed);
        assert.deepEqual(emulator.mutations(), before);
      });

      it(`admits ${label(operation, clock)} while in time, records the admission before the effect and the answer`, async () => {
        const { emulator, sealed, send } = await receiverFor(operation, clock, clock.admittedAt);
        const attemptId = sealed.binding.attemptId;
        const before = emulator.mutations().total;
        const slot = emulator.slotView();
        const seen: {
          state?: string | undefined;
          admission?: unknown;
          mutations?: number;
          slot?: unknown;
        } = {};
        emulator.planDeliveries({
          // The writer is admitted and has not acted yet: what is durable now is the admission alone.
          pauseAfterAdmission: (e) => {
            const record = e.ledgerRecord(attemptId);
            seen.state = record?.state;
            seen.admission = record?.admission;
            seen.mutations = e.mutations().total;
            seen.slot = e.slotView();
          },
        });
        const answer = await send();
        assert.ok(answer.kind === 'terminal', JSON.stringify(answer));
        assert.equal(answer.effect, operation === 'create' ? 'created' : 'removed');
        // The admission is the receiver's own: its time is its own clock, skew included, never true time.
        assert.deepEqual(answer.admission, {
          admittedAt: new Date(at(clock.admittedAt) + clock.skewMs).toISOString(),
          receiverSeq: answer.admission.receiverSeq,
        });
        // Before the effect: the ledger already held exactly that admission, and the slot was as it had been.
        assert.equal(seen.state, 'admitted');
        assert.deepEqual(seen.admission, answer.admission);
        assert.equal(seen.mutations, before);
        assert.deepEqual(seen.slot, slot);
        // In the journal: the admission, then the effect, then the answer, all at the admission's place in the order.
        const events = emulator
          .journal()
          .filter((entry) => entry.attemptId === attemptId && entry.receiverSeq !== null);
        assert.deepEqual(
          events.map((entry) => entry.event),
          ['admission_recorded', 'effect_applied', 'terminal_recorded', 'replied'],
        );
        assert.ok(events.every((entry) => entry.receiverSeq === answer.admission.receiverSeq));
        // One change, by this attempt, at that place.
        assert.equal(emulator.mutations().total, before + 1);
        assert.deepEqual(emulator.mutations().log.at(-1), {
          kind: operation,
          attemptId,
          receiverSeq: answer.admission.receiverSeq,
        });
      });
    }
  }
});
