// An emulator of the M4a receiver (ADR 0057, "Receiver contract", "Late dispatch", "Restore and trust").
//
// It stands behind `M4aReceiverPort` where a real receiver would: a helper on one disposable host that alone may write one
// marker slot and its ledger. Everything it has is in memory and of its own: a clock (true time plus a skew, with the bound it
// declares), an installation epoch, an admission generation, a durable ledger (records of attempts, the receiver order,
// revocations, tombstones) next to a sealed counter that tells a restored ledger, a delivery queue between the sender and the
// receiver, the digest of the helper it runs, the slot and the other entries of its private directory. Faults are switches a
// test turns: held, delayed, duplicated and lost deliveries and replies, a crash of the sender before or after the send and of
// the receiver on each side of each durable write, a pause between the check and the record and a pause of a living writer
// after its admission, revocations and revision changes (revisions only grow), disarm and re-arm, a missing, unreadable, restored or unwritable ledger, clock skew, a replaced or unverifiable
// helper, foreign entries in the slot and changes to unrelated entries. It counts every change it makes to the slot.
//
// It cannot reach anything else. It has no option for a host, an address, a path, a command or a credential (unknown options
// are refused), it imports no file system, network or process module, and its mode is `emulator`. What it proves is the
// behaviour of the engine, the store and the policy against a receiver that keeps the contract; it proves nothing about a
// server (ADR 0057, "Consequences").

import { z } from 'zod';

import {
  DestinationRevisionSchema,
  FingerprintSchema,
  M4A_FIXTURES,
  M4A_SLOT,
  M4aTargetAliasSchema,
  Sha256Schema,
  type M4A_LEDGER_FINDINGS,
  type M4A_SLOT_FINDINGS,
  type M4aAdmission,
} from '@swellwright/contracts';
import { canonicalJson, sha256Hex } from '@swellwright/engine';
import {
  evaluateM4aAdmission,
  type M4aApprovalFact,
  type M4aLabMember,
  type M4aLabSetFact,
  type M4aSlotFact,
} from '@swellwright/policy';

import { m4aEnvelopeHash } from '../m4a/envelope.js';
import {
  M4aDispatchRequestSchema,
  M4aObserveRequestSchema,
  m4aPolicyRefusal,
  m4aRefusal,
  type M4aApprovalClaim,
  type M4aDispatchRequest,
  type M4aDispatchResult,
  type M4aObservationFinding,
  type M4aObserveRequest,
  type M4aObserveResult,
  type M4aReceiverPort,
  type M4aReceiverRefusal,
  type M4aRejection,
} from '../m4a/port.js';

type SlotFinding = (typeof M4A_SLOT_FINDINGS)[number];
type LedgerFinding = (typeof M4A_LEDGER_FINDINGS)[number];

const PositiveInt = z.number().int().min(1).max(2_147_483_647);
/** The name of another entry of the private directory: no dot and no separator, so it is neither a path nor a host. */
const ENTRY_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/u;

/**
 * What an emulator is made of. There is deliberately no field for a destination: no host, address, port, path, command,
 * user or credential, and an unknown field is refused.
 */
export const M4aEmulatorOptionsSchema = z.strictObject({
  targetAlias: M4aTargetAliasSchema,
  targetEpoch: PositiveInt,
  admissionGeneration: PositiveInt,
  /** The digest of the helper that is installed; the binding must name the same one. */
  helperDigest: Sha256Schema,
  hostPin: FingerprintSchema,
  /** True time at the start, in milliseconds. The control plane of a test reads `clock.now()`. */
  startAt: z
    .number()
    .int()
    .min(0)
    .max(2 ** 47),
  /** How far the receiver says its clock may be from true time. */
  clockUncertaintyMs: z.number().int().min(0).max(600_000),
  accessRevision: DestinationRevisionSchema,
  destinationRevision: DestinationRevisionSchema,
  labSetRevision: DestinationRevisionSchema,
  unrelatedEntries: z.array(z.string().regex(ENTRY_NAME)).max(16),
});
export type M4aEmulatorOptions = z.infer<typeof M4aEmulatorOptionsSchema>;

const FIXTURE = M4A_FIXTURES.runs.succeeded.plan.binding;

/** The emulator of the examples of the contract: the same target, epoch, generation, revisions, pin and helper. */
export const M4A_EMULATOR_DEFAULTS: M4aEmulatorOptions = Object.freeze({
  targetAlias: M4A_FIXTURES.runs.succeeded.plan.targetAlias,
  targetEpoch: FIXTURE.targetEpoch,
  admissionGeneration: FIXTURE.admissionGeneration,
  helperDigest: FIXTURE.helperDigest,
  hostPin: FIXTURE.hostPin,
  startAt: Date.parse(FIXTURE.notBefore),
  clockUncertaintyMs: 0,
  accessRevision: FIXTURE.accessRevision,
  destinationRevision: FIXTURE.destinationRevision,
  labSetRevision: FIXTURE.labSetRevision,
  unrelatedEntries: ['notes', 'keep-me'],
});

/** The places where the receiver can die, on each side of each durable write. */
export const M4A_RECEIVER_CRASH_POINTS = [
  'before_admission_record',
  'after_admission_record',
  'after_effect',
  'after_terminal_record',
] as const;
export type M4aReceiverCrashPoint = (typeof M4A_RECEIVER_CRASH_POINTS)[number];

/** What happens to the next dispatch. Every field is optional; the default is one copy, delivered at once, answered. */
export interface M4aDeliveryPlan {
  /** `held`: the request is queued and the sender gives up waiting (`unknown`); a test delivers it later. */
  readonly delivery?: 'immediate' | 'held';
  /** How many copies of the request the transport delivers (1 to 5). */
  readonly copies?: number;
  /** `lost`: the receiver answers, and the answer never reaches the sender. */
  readonly reply?: 'delivered' | 'lost';
  /** Which copy's answer the sender gets. */
  readonly replyFrom?: 'first' | 'last';
  /** The sender dies before the request is handed to the transport, or after. */
  readonly sender?: 'ok' | 'crash_before_send' | 'crash_after_send';
  /** The receiver dies at this point while it handles the first copy. */
  readonly receiverCrash?: M4aReceiverCrashPoint;
  /** Called between the receiver's first check and the record of the admission (a stalled receiver). */
  readonly pauseAfterCheck?: (emulator: M4aReceiverEmulator) => void;
  /**
   * Called after the admission is recorded and before the effect: the writer is alive and stalls. What arrives meanwhile
   * (a revocation, a disarm, a change of the authority, another delivery) waits for it; an observation may look.
   */
  readonly pauseAfterAdmission?: (emulator: M4aReceiverEmulator) => void;
}

/** A process of the emulator that died: thrown to the sender that crashed. */
export class M4aEmulatedCrash extends Error {
  constructor(readonly point: 'sender_before_send' | 'sender_after_send') {
    super(`The emulated sender died (${point}).`);
    this.name = 'M4aEmulatedCrash';
  }
}

class ReceiverCrash extends Error {
  constructor(readonly point: M4aReceiverCrashPoint) {
    super(`The emulated receiver died (${point}).`);
    this.name = 'ReceiverCrash';
  }
}

/** The operation in hand belonged to a life of the receiver that has ended. */
class OperationAborted extends Error {
  constructor() {
    super('The emulated receiver died during the operation.');
    this.name = 'OperationAborted';
  }
}

/** The ledger does not take a write: it is not the one the sealed counter describes, was lost, or is not writable. */
class LedgerUnavailable extends Error {
  constructor() {
    super('The ledger of the emulated receiver takes no write.');
    this.name = 'LedgerUnavailable';
  }
}

/** An identifier in its canonical, lower-case form; anything that is not a UUID is refused. */
function canonicalId(value: unknown): string {
  return z.uuid().parse(value).toLowerCase();
}

type Operation = 'create' | 'remove';
type RecordState = 'admitted' | 'terminal' | 'refused' | 'quarantined';

/** One attempt as the ledger holds it. */
export interface M4aLedgerRecord {
  readonly attemptId: string;
  readonly operation: Operation;
  readonly approvalId: string;
  /** The digest of the binding and the approval claim it came with: a changed delivery of the same attempt is not this one. */
  readonly digest: string;
  /** The envelope the attempt was delivered with. */
  readonly envelopeHash: string;
  readonly state: RecordState;
  readonly admission: M4aAdmission | null;
  readonly refusal: M4aReceiverRefusal | null;
  readonly refusalSeq: number | null;
  readonly effect: 'created' | 'removed' | null;
  readonly sourceAttemptId: string | null;
  /** For a create, the entry it made (its identity, not its bytes). */
  readonly markerInode: number | null;
  /** The digest of the unrelated entries when the attempt was admitted or refused. */
  readonly unrelatedDigest: string;
}

interface LedgerState {
  /** Every write grows it; the sealed counter outside the ledger follows it, so a ledger put back from a copy is seen. */
  writes: number;
  /** The receiver order: admissions, refusals, revocations, revision changes, disarm and re-arm. */
  seq: number;
  records: Map<string, M4aLedgerRecord>;
  /** The attempt each approval was presented for, once. */
  approvals: Map<string, string>;
  revocations: Map<string, { readonly receiverSeq: number; readonly effectiveAt: string }>;
  /** The create attempts whose marker was removed: absence never re-arms a create. */
  removed: Set<string>;
}

/**
 * A copy of the ledger as it was, for a test that puts an old ledger back. It is a handle: the copy stays inside the
 * emulator that took it, so a test can put back only a ledger that really was, never write one of its own.
 */
export interface M4aLedgerSnapshot {
  readonly kind: 'm4a-emulator-ledger';
  readonly writes: number;
}

type SlotEntry =
  | {
      readonly kind: 'marker';
      readonly inode: number;
      readonly claimsAttemptId: string;
      readonly protocolVersion: 1;
    }
  | { readonly kind: 'file'; readonly inode: number }
  | { readonly kind: 'link'; readonly inode: number };

export interface M4aSlotView {
  readonly kind: 'empty' | 'marker' | 'file' | 'link';
  /** The attempt a marker names in its content; matching bytes are not ownership. */
  readonly claimsAttemptId: string | null;
}

export interface M4aMutation {
  readonly kind: 'create' | 'remove';
  readonly attemptId: string;
  readonly receiverSeq: number;
}

export const M4A_EMULATOR_EVENTS = [
  'delivered',
  'rejected',
  'refused',
  'replayed',
  'admission_recorded',
  'effect_applied',
  'terminal_recorded',
  'replied',
  'crashed',
  'restarted',
  'quarantined',
  'revocation_effective',
  'access_changed',
  'lab_set_changed',
  'disarmed',
  'rearmed',
  'observed',
] as const;
export type M4aEmulatorEvent = (typeof M4A_EMULATOR_EVENTS)[number];

export interface M4aJournalEntry {
  readonly event: M4aEmulatorEvent;
  readonly attemptId: string | null;
  readonly receiverSeq: number | null;
  /** The receiver's clock. */
  readonly at: number;
}

export interface M4aQueuedDelivery {
  readonly id: number;
  readonly operation: Operation;
  readonly attemptId: string | null;
}

export type M4aRevocationAck =
  | { readonly state: 'pending' }
  /** The receiver did not write it: the request is for an installation that is not this receiver's. */
  | { readonly state: 'refused' }
  | {
      readonly state: 'effective';
      /** The approval the acknowledgement is about, in its canonical form: the receiver's word, not the caller's. */
      readonly approvalId: string;
      readonly receiverSeq: number;
      readonly effectiveAt: string;
    };

/** What the control plane asks the revoker: the approval, and the installation the request was bound to. */
export interface M4aRevocationRequest {
  readonly approvalId: string;
  readonly targetEpoch: number;
  readonly hostPin: string;
}

/** What a planned request of the control plane meets (`M4aReceiverEmulator.planRevocations`). */
export type M4aRevocationFault = 'request_lost' | 'ack_lost' | 'transport_error';

interface Delivery {
  readonly id: number;
  readonly operation: Operation;
  readonly request: unknown;
  readonly crash: M4aReceiverCrashPoint | null;
  readonly pause: ((emulator: M4aReceiverEmulator) => void) | null;
  readonly pauseAfterAdmission: ((emulator: M4aReceiverEmulator) => void) | null;
}

/** The clock of the emulator: true time, which the control plane of a test reads, and the receiver's, which may be skewed. */
export class M4aEmulatorClock {
  private trueNow: number;
  private skew = 0;

  constructor(start: number) {
    this.trueNow = start;
  }

  /** True time, which is also the clock of the control plane in a test. */
  now(): number {
    return this.trueNow;
  }

  /** What the receiver reads. */
  receiverNow(): number {
    return this.trueNow + this.skew;
  }

  get skewMs(): number {
    return this.skew;
  }

  advance(ms: number): void {
    if (!Number.isSafeInteger(ms) || ms < 0) {
      throw new RangeError('Time only goes forward, in whole milliseconds.');
    }
    this.trueNow += ms;
  }

  /** Puts the receiver's clock `ms` ahead of true time (behind, when negative). */
  setSkew(ms: number): void {
    if (!Number.isSafeInteger(ms)) {
      throw new RangeError('A skew is a whole number of milliseconds.');
    }
    this.skew = ms;
  }
}

const iso = (ms: number): string => new Date(ms).toISOString();

const copyLedger = (state: Readonly<LedgerState>): LedgerState => ({
  writes: state.writes,
  seq: state.seq,
  records: new Map(state.records),
  approvals: new Map(state.approvals),
  revocations: new Map(state.revocations),
  removed: new Set(state.removed),
});

const emptyLedger = (): LedgerState => ({
  writes: 0,
  seq: 0,
  records: new Map(),
  approvals: new Map(),
  revocations: new Map(),
  removed: new Set(),
});

/**
 * What the control plane asks the receiver about a lost attempt (slice 4c.2): the look it would make of the slot for the
 * attempt (the installation it expects, the sealed binding, the access current now and the helper it trusts), and what
 * the attempt was sent as: its operation and its approval.
 */
export interface M4aRefusalInspection {
  /** An observe request that names the attempt (`attempt` not null). */
  readonly look: M4aObserveRequest;
  readonly operation: Operation;
  readonly approvalId: string;
}

/**
 * The receiver's answer to an inspection of a lost attempt, from ONE turn of the receiver: what its look found of the slot
 * then (always, whatever it shows: a later look that no longer supports earlier evidence must be recorded too), and its
 * final refusal of exactly the inspected attempt when it holds one, or null. The names are the receiver's (its
 * installation, its ledger record), never copied from the request: the caller compares them with what it holds.
 */
export interface M4aRefusalProof {
  /** The finding of the look made in the same turn, as `observe` would have answered it. */
  readonly finding: M4aObservationFinding;
  /** The installation of the receiver that answered: its epoch and its host key. */
  readonly receiver: { readonly targetEpoch: number; readonly hostPin: string };
  readonly refused: {
    /** The installation of the receiver that holds the record: its epoch and its host key. */
    readonly targetEpoch: number;
    readonly hostPin: string;
    readonly attemptId: string;
    /** The envelope the refused attempt was delivered with. */
    readonly envelopeHash: string;
    readonly operation: Operation;
    readonly approvalId: string;
    /** For a remove, the create it was to undo; null for a create. */
    readonly sourceAttemptId: string | null;
    /** The place of the refusal in the receiver order: a refusal without one is not final. */
    readonly refusalSeq: number;
  } | null;
}

/**
 * What the control plane asks of the receiver authority behind a port besides the steps' three operations (ADR 0057,
 * Delivery slices 4c.1 and 4c.2): the revocation of an approval in its order, and a read-only inspection of the record of
 * a lost attempt. The steps never get it: their port has three operations only.
 */
export interface M4aEmulatorRevoker {
  /**
   * Asks once for the revocation of an approval, for the installation the request was bound to: the receiver's answer,
   * nothing more. It is written, when its turn comes, only if that installation is the receiver's.
   */
  revoke(request: M4aRevocationRequest): M4aRevocationAck;
  /**
   * What the receiver finds of the slot for this attempt and whether it durably refused exactly this attempt (slice
   * 4c.2), read in one turn and writing nothing (no dispatch, no ledger write). Null only when the receiver cannot answer
   * at all: it is down, the request is not readable or names the wrong operation, or the look would not be answered
   * (another installation, another host key, a helper it cannot identify or that is not the trusted one, access that is
   * not current, a binding that does not hash to itself). Otherwise the finding, with `refused` null unless its ledger is
   * consistent, no operation is in hand, and its record of the attempt is a recorded refusal (`state` `refused`, a
   * refusal with its place in the order, no admission, no effect) of this envelope, this operation, this approval and this
   * source. An attempt the receiver never saw, one it refused without recording, one it admitted (whatever the slot shows
   * now), and a revocation of its approval have no refusal.
   */
  inspectRefusal(request: M4aRefusalInspection): M4aRefusalProof | null;
}

/** The revoker of each emulator, by the frozen port it gave out: no other object has one. */
const REVOKERS = new WeakMap<object, M4aEmulatorRevoker>();

/**
 * The revoker of the emulator whose own port this is, or null for any other object (a disabled port, a wrapper around a
 * port, a copy of one). A revocation is ordered by the same receiver that admits what the port sends, or by none: a
 * revoker is never given beside a port. Only the composition of the executor names it (`m4a-trusted-sources.test.ts`).
 */
export function m4aRevokerOf(port: unknown): M4aEmulatorRevoker | null {
  return typeof port === 'object' && port !== null ? (REVOKERS.get(port) ?? null) : null;
}

export class M4aReceiverEmulator {
  readonly mode = 'emulator' as const;
  /** It never contacts a host; the screen of a later slice says so. */
  readonly contactsHost = false as const;
  readonly clock: M4aEmulatorClock;
  /** What the steps are given. */
  readonly port: M4aReceiverPort;

  private readonly targetAlias: string;
  private readonly targetEpoch: number;
  private readonly hostPin: string;
  private generation: number;
  private armed = true;
  /** Sealed: the last disarm was acknowledged with no unresolved writer (ready for a restore), not merely applied. */
  private disarmConfirmed = false;
  private uncertainty: number | null;
  private installedHelper: string;
  private helperVerifiable = true;
  private authorityAvailable = true;
  private accessRevision: number;
  private destinationRevision: number;
  private labSet: M4aLabSetFact;
  /**
   * The revisions as the authority has them, which a change waiting for the operation in hand has already moved: a later
   * change is checked against these, so no revision goes back even while one waits.
   */
  private authority: {
    readonly accessRevision: number;
    readonly destinationRevision: number;
    readonly labSetRevision: number;
  };

  private ledger: LedgerState = emptyLedger();
  private ledgerStatus: 'present' | 'missing' | 'unreadable' = 'present';
  private ledgerWritable = true;
  /**
   * Outside the ledger, sealed: the number of writes the receiver made, which a restored ledger cannot match. It only grows,
   * and only through `persist`, which writes nothing unless the ledger is the one that counter describes.
   */
  private sealedWrites = 0;
  /**
   * Sealed and sticky: the ledger was lost once (gone, unreadable, unwritable or put back after that). Under this
   * installation it is never trusted again, so a refusal given while it was lost stays final.
   */
  private ledgerLost = false;
  /** Sealed and sticky: a copy of the ledger was put back after its history moved on, or after it was lost. */
  private ledgerRestored = false;
  private readonly snapshots = new WeakMap<M4aLedgerSnapshot, LedgerState>();

  private slot: SlotEntry | null = null;
  private inodes = 0;
  private readonly unrelated: Map<string, number>;

  private down = false;
  private busy = false;
  /** Grows at every death of the receiver: an operation that began in an earlier life is aborted, never finished. */
  private incarnation = 0;
  /**
   * What waits for the operation in hand. A `request` (a revocation, a disarm) lives in the receiver's memory and dies with
   * it; an `authority` change happened at the authority and holds whatever the receiver does.
   */
  private readonly deferred: {
    readonly kind: 'request' | 'authority';
    readonly run: () => void;
  }[] = [];
  private readonly queue = new Map<number, Delivery>();
  private deliveries = 0;
  private readonly plans: M4aDeliveryPlan[] = [];
  /** What the next requests of the control plane's revoker meet, in order. */
  private readonly revocationFaults: M4aRevocationFault[] = [];
  /** How many requests the control plane's revoker made. */
  private asked = 0;
  /** How many inspections of a lost attempt the control plane's revoker made (slice 4c.2). */
  private inspected = 0;
  private readonly mutationLog: M4aMutation[] = [];
  private readonly events: M4aJournalEntry[] = [];

  constructor(options: Partial<M4aEmulatorOptions> = {}) {
    const parsed = M4aEmulatorOptionsSchema.parse({ ...M4A_EMULATOR_DEFAULTS, ...options });
    this.targetAlias = parsed.targetAlias;
    this.targetEpoch = parsed.targetEpoch;
    this.hostPin = parsed.hostPin;
    this.generation = parsed.admissionGeneration;
    this.uncertainty = parsed.clockUncertaintyMs;
    this.installedHelper = parsed.helperDigest;
    this.accessRevision = parsed.accessRevision;
    this.destinationRevision = parsed.destinationRevision;
    this.labSet = {
      revision: parsed.labSetRevision,
      member: {
        targetAlias: parsed.targetAlias,
        targetEpoch: parsed.targetEpoch,
        hostPin: parsed.hostPin,
        identity: 'verified',
        tag: 'sw-lab',
        scope: [M4A_SLOT],
      },
    };
    this.authority = {
      accessRevision: parsed.accessRevision,
      destinationRevision: parsed.destinationRevision,
      labSetRevision: parsed.labSetRevision,
    };
    this.unrelated = new Map(parsed.unrelatedEntries.map((name) => [name, 1]));
    this.clock = new M4aEmulatorClock(parsed.startAt);
    this.port = Object.freeze({
      mode: 'emulator' as const,
      dispatchCreate: (request: M4aDispatchRequest) => this.dispatch('create', request),
      dispatchRemove: (request: M4aDispatchRequest) => this.dispatch('remove', request),
      observe: (request: M4aObserveRequest) => this.observe(request),
    });
    // The revoker reaches the ledger only through `#order`, a private operation of this object that nothing can replace:
    // not through `revoke`, which is a method a test may reassign.
    REVOKERS.set(
      this.port,
      Object.freeze({
        revoke: (request: M4aRevocationRequest): M4aRevocationAck => {
          this.asked += 1;
          const fault = this.revocationFaults.shift() ?? 'none';
          if (fault === 'transport_error') {
            throw new Error('The transport failed before the request reached the receiver.');
          }
          return this.#order(request, fault);
        },
        inspectRefusal: (request: M4aRefusalInspection): M4aRefusalProof | null => {
          this.inspected += 1;
          return this.#inspect(request);
        },
      }),
    );
  }

  // -----------------------------------------------------------------------------------------------------------------
  // What a test reads.

  get epoch(): number {
    return this.targetEpoch;
  }

  get admissionGeneration(): number {
    return this.generation;
  }

  get isArmed(): boolean {
    return this.armed;
  }

  get isDown(): boolean {
    return this.down;
  }

  /** Every change the receiver made to the slot, in order. Nothing else it does changes the slot or the directory. */
  mutations(): {
    readonly total: number;
    readonly creates: number;
    readonly removes: number;
    readonly log: readonly M4aMutation[];
  } {
    const log = [...this.mutationLog];
    return {
      total: log.length,
      creates: log.filter((item) => item.kind === 'create').length,
      removes: log.filter((item) => item.kind === 'remove').length,
      log,
    };
  }

  ledgerRecords(): readonly M4aLedgerRecord[] {
    return [...this.ledger.records.values()];
  }

  ledgerRecord(attemptId: string): M4aLedgerRecord | undefined {
    return this.ledger.records.get(attemptId);
  }

  revocation(approvalId: string): M4aRevocationAck {
    const key = canonicalId(approvalId);
    const found = this.ledger.revocations.get(key);
    return found === undefined
      ? { state: 'pending' }
      : { state: 'effective', approvalId: key, ...found };
  }

  slotView(): M4aSlotView {
    const entry = this.slot;
    if (entry === null) {
      return { kind: 'empty', claimsAttemptId: null };
    }
    return {
      kind: entry.kind,
      claimsAttemptId: entry.kind === 'marker' ? entry.claimsAttemptId : null,
    };
  }

  unrelatedEntries(): ReadonlyMap<string, number> {
    return new Map(this.unrelated);
  }

  journal(): readonly M4aJournalEntry[] {
    return [...this.events];
  }

  pending(): readonly M4aQueuedDelivery[] {
    return [...this.queue.values()].map((item) => ({
      id: item.id,
      operation: item.operation,
      attemptId: attemptIdOf(item.request),
    }));
  }

  // -----------------------------------------------------------------------------------------------------------------
  // The transport.

  /** What the next dispatches meet, in order: one plan for each. */
  planDeliveries(...plans: readonly M4aDeliveryPlan[]): void {
    this.plans.push(...plans);
  }

  /**
   * What the next requests of the control plane's revoker meet, in order (a test's own `revoke` meets none):
   * `request_lost`, it never reaches the receiver; `ack_lost`, it is ordered and the answer is lost; `transport_error`,
   * the call fails before it reaches the receiver.
   */
  planRevocations(...faults: readonly M4aRevocationFault[]): void {
    this.revocationFaults.push(...faults);
  }

  /** How many requests the control plane's revoker made, whatever became of them. */
  revocationsAsked(): number {
    return this.asked;
  }

  /** How many inspections of a lost attempt the control plane's revoker made, whatever they answered (slice 4c.2). */
  inspectionsAsked(): number {
    return this.inspected;
  }

  /** Delivers a queued request now. Returns the receiver's answer, which goes nowhere, or `null` if the receiver died. */
  deliver(id: number): M4aDispatchResult | null {
    if (this.busy) {
      throw new Error('The receiver handles one operation at a time.');
    }
    const delivery = this.queue.get(id);
    if (delivery === undefined) {
      throw new Error(`No delivery ${String(id)} is queued.`);
    }
    if (this.down) {
      return null;
    }
    this.queue.delete(id);
    return this.handle(delivery);
  }

  /** Delivers every queued request, oldest first, until the receiver dies. */
  deliverAll(): (M4aDispatchResult | null)[] {
    const answers: (M4aDispatchResult | null)[] = [];
    for (const id of [...this.queue.keys()]) {
      if (this.down) {
        break;
      }
      answers.push(this.deliver(id));
    }
    return answers;
  }

  /** The transport loses a queued request: it never arrives. */
  drop(id: number): void {
    this.queue.delete(id);
  }

  // -----------------------------------------------------------------------------------------------------------------
  // The receiver's authority, serialized with admission.

  /**
   * Revokes an approval in the receiver order. `request_lost`: it never reaches the receiver. `ack_lost`: it takes effect and
   * the answer is lost. A revocation that arrives while the receiver is handling an admission waits for it, and comes after
   * it in the order. Only an answer `effective` may be reported as effective. This is a test's own request, for this
   * receiver's installation; the control plane asks through the revoker behind the port (`m4aRevokerOf`), which does not
   * call this method.
   */
  revoke(
    approvalId: string,
    fault: 'none' | 'request_lost' | 'ack_lost' = 'none',
  ): M4aRevocationAck {
    // A test's own request: for this receiver's installation.
    return this.#order({ approvalId, targetEpoch: this.targetEpoch, hostPin: this.hostPin }, fault);
  }

  /** The one way a revocation reaches the ledger (see `revoke`): its request is read once, here. */
  #order(
    request: M4aRevocationRequest,
    fault: 'none' | 'request_lost' | 'ack_lost',
  ): M4aRevocationAck {
    // The same approval in other letters is the same approval: the key is its canonical form.
    const key = canonicalId(request.approvalId);
    const expected = { targetEpoch: request.targetEpoch, hostPin: request.hostPin };
    if (fault === 'request_lost' || this.down) {
      return { state: 'pending' };
    }
    if (this.busy) {
      // Written when its turn comes, and only if the ledger and the installation are still the ones it was sent to then.
      this.deferred.push({
        kind: 'request',
        run: () => {
          this.#apply(key, expected);
        },
      });
      return { state: 'pending' };
    }
    const ack = this.#apply(key, expected);
    return fault === 'ack_lost' ? { state: 'pending' } : ack;
  }

  /**
   * The inspection of a lost attempt (see `M4aEmulatorRevoker.inspectRefusal`): one synchronous turn, so the look, the
   * ledger record and the installation it names are of one moment. Its request is read once, here; anything it cannot
   * read is no proof. It writes nothing but the journal entry of the look.
   */
  #inspect(given: unknown): M4aRefusalProof | null {
    let look: unknown;
    let operation: unknown;
    let approvalId: unknown;
    try {
      ({ look, operation, approvalId } = structuredClone(given) as M4aRefusalInspection);
    } catch {
      return null;
    }
    const request = M4aObserveRequestSchema.safeParse(look);
    const approval = z.uuid().safeParse(approvalId);
    if (
      !request.success ||
      request.data.attempt === null ||
      (operation !== 'create' && operation !== 'remove') ||
      !approval.success ||
      approval.data !== approval.data.toLowerCase()
    ) {
      return null;
    }
    const binding = request.data.attempt.binding;
    if ((operation === 'create') !== (binding.direction === 'apply')) {
      return null;
    }
    const seen = this.look(request.data);
    if (seen.kind !== 'terminal' || binding.hostPin !== this.hostPin) {
      return null;
    }
    const answer = (refused: NonNullable<M4aRefusalProof['refused']> | null): M4aRefusalProof =>
      Object.freeze({
        finding: Object.freeze({ ...seen.finding }),
        receiver: Object.freeze({ targetEpoch: this.targetEpoch, hostPin: this.hostPin }),
        refused,
      });
    // An operation in hand may change the slot within this turn: what the look shows is answered, and no refusal.
    if (
      this.busy ||
      seen.finding.ledger !== 'consistent' ||
      seen.finding.noLateWriter !== 'proven' ||
      seen.finding.envelopeHash !== binding.envelopeHash ||
      seen.finding.targetEpoch !== this.targetEpoch
    ) {
      return answer(null);
    }
    const known = this.ledger.records.get(binding.attemptId);
    if (
      known?.state !== 'refused' ||
      known.refusal === null ||
      known.refusalSeq === null ||
      !Number.isSafeInteger(known.refusalSeq) ||
      known.refusalSeq < 1 ||
      known.admission !== null ||
      known.effect !== null ||
      known.markerInode !== null ||
      known.attemptId !== binding.attemptId ||
      known.envelopeHash !== binding.envelopeHash ||
      known.operation !== operation ||
      known.approvalId !== approval.data ||
      known.sourceAttemptId !== binding.rollbackOfAttemptId
    ) {
      return answer(null);
    }
    return answer(
      Object.freeze({
        targetEpoch: this.targetEpoch,
        hostPin: this.hostPin,
        attemptId: known.attemptId,
        envelopeHash: known.envelopeHash,
        operation: known.operation,
        approvalId: known.approvalId,
        sourceAttemptId: known.sourceAttemptId,
        refusalSeq: known.refusalSeq,
      }),
    );
  }

  /**
   * The access the control plane has now: an admission or an observation bound to other revisions is refused. A revision
   * never goes back (a `RangeError` otherwise): an old value again would admit a delivery that waited for it.
   */
  setAccess(revisions: {
    readonly accessRevision: number;
    readonly destinationRevision: number;
  }): void {
    const access = DestinationRevisionSchema.parse(revisions.accessRevision);
    const destination = DestinationRevisionSchema.parse(revisions.destinationRevision);
    const latest = this.authority;
    if (access < latest.accessRevision || destination < latest.destinationRevision) {
      throw new RangeError('A revision of the access only grows.');
    }
    this.authority = { ...latest, accessRevision: access, destinationRevision: destination };
    this.authorityChange(() => {
      this.accessRevision = access;
      this.destinationRevision = destination;
      this.record('access_changed', null);
    });
  }

  /**
   * The authorized lab set as the receiver's authority holds it. Every change has a new, greater revision (a `RangeError`
   * otherwise): a set that changed never keeps a revision it had, and an old revision never comes back. The member is
   * copied and frozen at the call, before any deferred apply: what the caller later does to its own object changes nothing
   * here, so a set never changes without a new revision. (Every other setter takes plain values, parsed at the call.)
   */
  setLabSet(revision: number, member: M4aLabMember | null): void {
    const next = DestinationRevisionSchema.parse(revision);
    if (next <= this.authority.labSetRevision) {
      throw new RangeError('A change of the lab set has a new, greater revision.');
    }
    const copy: M4aLabMember | null =
      member === null
        ? null
        : Object.freeze({
            targetAlias: member.targetAlias,
            targetEpoch: member.targetEpoch,
            hostPin: member.hostPin,
            identity: member.identity,
            tag: member.tag,
            scope: Object.freeze([...member.scope]),
          });
    this.authority = { ...this.authority, labSetRevision: next };
    this.authorityChange(() => {
      this.labSet = Object.freeze({ revision: next, member: copy });
      this.record('lab_set_changed', null);
    });
  }

  /** Whether the receiver can reach its current authority at all. */
  setAuthorityAvailable(available: boolean): void {
    this.authorityAvailable = available;
  }

  /**
   * Disarms new admissions before a restore of the database. Every queued delivery will be refused. The answer is
   * `confirmed` only when the receiver acknowledged and no admitted writer is unresolved; `lost` loses the acknowledgement.
   */
  disarm(ack: 'delivered' | 'lost' = 'delivered'): 'confirmed' | 'unconfirmed' {
    if (this.down) {
      return 'unconfirmed';
    }
    if (this.busy) {
      this.deferred.push({
        kind: 'request',
        run: () => {
          this.applyDisarm();
        },
      });
      return 'unconfirmed';
    }
    this.applyDisarm();
    // Without a ledger it can trust the receiver cannot tell whether an admitted writer is unresolved: it cannot confirm.
    const answer =
      ack === 'lost' || !this.ledgerUsable() || this.unresolved() !== undefined
        ? 'unconfirmed'
        : 'confirmed';
    this.disarmConfirmed = answer === 'confirmed';
    return answer;
  }

  /** A separate operator action after reconciliation: a new admission generation. It never clears a quarantine. */
  rearm(): void {
    if (this.armed || this.down) {
      throw new Error('Only a disarmed receiver that is running can be re-armed.');
    }
    this.generation += 1;
    this.armed = true;
    this.disarmConfirmed = false;
    this.record('rearmed', null, this.tryNextSeq());
  }

  // -----------------------------------------------------------------------------------------------------------------
  // Faults of the receiver.

  /**
   * The receiver dies now. Whatever it had not written is gone, the operation in hand is aborted where it stands and a
   * request that waited for it dies too; its ledger, its sealed state and changes of its authority stay.
   */
  crash(): void {
    this.down = true;
    this.incarnation += 1;
    for (const item of this.deferred.splice(0)) {
      if (item.kind === 'authority') {
        item.run();
      }
    }
    this.record('crashed', null);
  }

  /**
   * The receiver starts again. An attempt that was admitted and never finished is quarantined: the pending mutation is not
   * resumed, and the slot is held until a person reconciles. A restart does not re-arm a disarmed receiver.
   */
  restart(): void {
    this.down = false;
    this.record('restarted', null);
    if (!this.ledgerUsable()) {
      return;
    }
    const unfinished = [...this.ledger.records.values()].filter(
      (item) => item.state === 'admitted',
    );
    if (unfinished.length === 0) {
      return;
    }
    // One atomic write for every interval that was not finished.
    this.persist((ledger) => {
      for (const item of unfinished) {
        ledger.records.set(item.attemptId, frozenRecord({ ...item, state: 'quarantined' }));
      }
    });
    for (const item of unfinished) {
      this.record('quarantined', item.attemptId);
    }
  }

  /** The ledger is gone. Under this installation nothing is admitted again. */
  removeLedger(): void {
    this.ledgerStatus = 'missing';
    this.ledgerLost = true;
  }

  /** The ledger cannot be read. */
  corruptLedger(): void {
    this.ledgerStatus = 'unreadable';
    this.ledgerLost = true;
  }

  /** The ledger cannot be made durable any more. What it holds can still be read. */
  failLedgerWrites(): void {
    this.ledgerWritable = false;
    this.ledgerLost = true;
  }

  snapshotLedger(): M4aLedgerSnapshot {
    const handle: M4aLedgerSnapshot = Object.freeze({
      kind: 'm4a-emulator-ledger',
      writes: this.ledger.writes,
    });
    this.snapshots.set(handle, copyLedger(this.ledger));
    return handle;
  }

  /**
   * Puts an old copy of the ledger back, as a restore of the host would. The sealed counter tells an older copy, and a copy
   * put back after the ledger was lost is never trusted, whatever its length: what was refused meanwhile stays refused.
   */
  restoreLedger(snapshot: M4aLedgerSnapshot): void {
    const state = this.snapshots.get(snapshot);
    if (state === undefined) {
      throw new Error('Only a snapshot this emulator took can be put back.');
    }
    if (this.ledgerLost || state.writes < this.sealedWrites) {
      this.ledgerLost = true;
      this.ledgerRestored = true;
    }
    this.ledger = copyLedger(state);
    this.ledgerStatus = 'present';
  }

  /** Another helper is installed in place of the reviewed one. */
  replaceHelper(digest: string): void {
    this.installedHelper = Sha256Schema.parse(digest);
  }

  /** The receiver cannot establish which helper it runs. */
  setHelperVerifiable(verifiable: boolean): void {
    this.helperVerifiable = verifiable;
  }

  /**
   * The bound the receiver declares for its clock; `null` when it has none. The bound is trusted only while it holds: a
   * skew beyond it (see `clock.setSkew`) is a clock that lost its calibration, and then the receiver admits nothing and
   * proves nothing from its clock. The emulator stands for a receiver that knows when that happens; a real one must show how
   * it knows (ADR 0057, "Late dispatch").
   */
  setClockUncertainty(ms: number | null): void {
    this.uncertainty = ms === null ? null : z.number().int().min(0).parse(ms);
  }

  // -----------------------------------------------------------------------------------------------------------------
  // What someone else does in the private directory. None of it is a change by the receiver.

  /**
   * Puts an entry in the slot that the receiver did not make: a file, a link, or a marker whose content claims an attempt
   * (forged, or the same bytes as one the receiver wrote). It replaces what was there.
   */
  placeForeignEntry(kind: 'file' | 'link' | 'marker', claimsAttemptId?: string): void {
    this.inodes += 1;
    this.slot =
      kind === 'marker'
        ? {
            kind,
            inode: this.inodes,
            claimsAttemptId: canonicalId(claimsAttemptId),
            protocolVersion: 1,
          }
        : { kind, inode: this.inodes };
  }

  /** Someone deletes whatever is in the slot. */
  clearSlotExternally(): void {
    this.slot = null;
  }

  /** Someone changes an unrelated entry of the directory. */
  touchUnrelatedEntry(name: string): void {
    this.unrelated.set(name, (this.unrelated.get(name) ?? 0) + 1);
  }

  // -----------------------------------------------------------------------------------------------------------------
  // The sender side of the port.

  private dispatch(operation: Operation, request: unknown): Promise<M4aDispatchResult> {
    const plan = this.plans.shift() ?? {};
    if (plan.sender === 'crash_before_send') {
      return Promise.reject(new M4aEmulatedCrash('sender_before_send'));
    }
    const copies = plan.copies ?? 1;
    if (!Number.isInteger(copies) || copies < 1 || copies > 5) {
      return Promise.reject(new RangeError('A request is delivered one to five times.'));
    }
    // What the sender handed over is what arrives, however often: a copy that later changes in the sender's hands is not it.
    const bytes = JSON.stringify(request);
    const ids: number[] = [];
    for (let index = 0; index < copies; index += 1) {
      this.deliveries += 1;
      const id = this.deliveries;
      this.queue.set(id, {
        id,
        operation,
        request: JSON.parse(bytes) as unknown,
        crash: index === 0 ? (plan.receiverCrash ?? null) : null,
        pause: index === 0 ? (plan.pauseAfterCheck ?? null) : null,
        pauseAfterAdmission: index === 0 ? (plan.pauseAfterAdmission ?? null) : null,
      });
      ids.push(id);
    }
    if (plan.sender === 'crash_after_send') {
      return Promise.reject(new M4aEmulatedCrash('sender_after_send'));
    }
    // A receiver that is down, or busy with another operation, does not take it now: it waits in the transport.
    if (plan.delivery === 'held' || this.down || this.busy) {
      return Promise.resolve({ kind: 'unknown', uncertainty: 'send' });
    }
    const answers = ids.map((id) => (this.down || !this.queue.has(id) ? null : this.deliver(id)));
    const answer = plan.replyFrom === 'last' ? answers[answers.length - 1] : answers[0];
    if (plan.reply === 'lost' || answer === null || answer === undefined) {
      return Promise.resolve({ kind: 'unknown', uncertainty: 'admission' });
    }
    return Promise.resolve(answer);
  }

  private observe(request: unknown): Promise<M4aObserveResult> {
    return Promise.resolve(this.look(request));
  }

  // -----------------------------------------------------------------------------------------------------------------
  // The receiver.

  private handle(delivery: Delivery): M4aDispatchResult | null {
    this.busy = true;
    const life = this.incarnation;
    try {
      this.record('delivered', attemptIdOf(delivery.request));
      return this.admit(delivery, life);
    } catch (error) {
      if (error instanceof ReceiverCrash) {
        this.busy = false;
        this.crash();
        return null;
      }
      if (error instanceof OperationAborted || error instanceof LedgerUnavailable) {
        // The process that ran it died, or a write it needed could not be made: what it did not write did not happen,
        // and whatever it did write is quarantined at the next start. The sender learns nothing.
        return null;
      }
      throw error;
    } finally {
      this.busy = false;
      // What waited for the operation (a revocation, a disarm, a change of the authority) comes after it in the order. A
      // death of the receiver has already dropped the requests among them. Each write is checked against the ledger now
      // (`persist`): a request the ledger no longer takes stays pending, and nothing is written to another ledger.
      for (const item of this.deferred.splice(0)) {
        item.run();
      }
    }
  }

  /** Aborts the operation in hand if the receiver died while it waited (in a pause), even if it started again since. */
  private stillAlive(life: number): void {
    if (this.down || this.incarnation !== life) {
      throw new OperationAborted();
    }
  }

  private admit(delivery: Delivery, life: number): M4aDispatchResult {
    const parsed = M4aDispatchRequestSchema.safeParse(delivery.request);
    const operation = delivery.operation;
    // What is wrong with this delivery, not with the attempt, is answered before anything is read or recorded: the same
    // attempt may still arrive well formed, for its operation, at its installation.
    if (
      !parsed.success ||
      parsed.data.binding.envelopeHash !== m4aEnvelopeHash(parsed.data.binding)
    ) {
      // A request it does not read, or a binding that does not hash to its own name: not the envelope of any attempt.
      return this.reject(null, 'request_invalid');
    }
    const { binding, approval } = parsed.data;
    const attemptId = binding.attemptId;
    if ((operation === 'create') !== (binding.direction === 'apply')) {
      return this.reject(attemptId, 'wrong_operation');
    }
    if (binding.hostPin !== this.hostPin || binding.targetEpoch !== this.targetEpoch) {
      // Addressed to another host or another installation: this receiver is not the one to refuse it, nor to speak of it.
      return this.reject(attemptId, 'other_installation');
    }
    if (!this.historyReadable()) {
      // Whether this attempt was admitted before (its first answer may have been lost) cannot be read: a refusal would say
      // there was no effect, and there may have been one.
      this.record('refused', attemptId);
      return { kind: 'unknown', uncertainty: 'admission' };
    }
    const digest = sha256Hex(canonicalJson({ binding, approval }));
    const known = this.ledger.records.get(attemptId);
    if (known !== undefined) {
      return this.replay(known, digest);
    }
    if (!this.ledgerUsable()) {
      // Its history says it was never admitted, and a lost ledger is never trusted again under this installation (it is
      // sticky), so this refusal is final although it cannot be written down.
      return this.refuseUnrecorded(
        binding,
        m4aRefusal('ledger_unusable', 'm4a_admission_refused', { reason: 'ledger_unavailable' }),
      );
    }
    const before = this.gate(operation, parsed.data);
    if (before !== null) {
      return this.refuseRecorded(parsed.data, operation, digest, before);
    }
    delivery.pause?.(this);
    this.stillAlive(life);
    // The linearization point. What the pause may have changed (the time above all) is read again, and the admission is
    // written in the same turn: nothing that is serialized with admission can come between this check and the record.
    if (!this.ledgerUsable()) {
      // The history read above, before the pause, said this attempt was never admitted; the lost ledger is never trusted
      // again, so nothing can admit it later.
      return this.refuseUnrecorded(
        binding,
        m4aRefusal('ledger_unusable', 'm4a_admission_refused', { reason: 'ledger_unavailable' }),
      );
    }
    const atCommit = this.gate(operation, parsed.data);
    if (atCommit !== null) {
      return this.refuseRecorded(parsed.data, operation, digest, atCommit);
    }
    this.crashAt(delivery, 'before_admission_record');
    // One atomic write: the place in the order, the record of the admission and the use of the approval.
    const {
      seq,
      value: { record, admission },
    } = this.persistOrdered((ledger, place) => {
      const admission: M4aAdmission = {
        admittedAt: iso(this.clock.receiverNow()),
        receiverSeq: place,
      };
      const record = frozenRecord({
        attemptId,
        operation,
        approvalId: approval.id,
        digest,
        envelopeHash: binding.envelopeHash,
        state: 'admitted',
        admission,
        refusal: null,
        refusalSeq: null,
        effect: null,
        sourceAttemptId: binding.rollbackOfAttemptId,
        markerInode: null,
        unrelatedDigest: this.unrelatedDigest(),
      });
      ledger.records.set(attemptId, record);
      ledger.approvals.set(approval.id, attemptId);
      return { record, admission };
    });
    this.record('admission_recorded', attemptId, seq);
    this.crashAt(delivery, 'after_admission_record');
    // A writer that is alive and stalls here was admitted in time: it may finish its one declared operation, and nothing
    // that arrives meanwhile is admitted before it ends (`busy`). If the receiver dies meanwhile, it is aborted.
    delivery.pauseAfterAdmission?.(this);
    this.stillAlive(life);
    // The effect is conditional on the slot as it is now, not as the gate saw it: a no-replace create of an absent entry,
    // and a remove of exactly the entry the source create made. Anything else there (an entry that appeared, a swapped
    // marker with the same bytes, an entry someone deleted) is left as it is; the admitted interval is quarantined for a
    // person, and nothing is reported as done.
    if (!this.effectStillApplies(operation, binding.rollbackOfAttemptId)) {
      const quarantined = frozenRecord({ ...record, state: 'quarantined' });
      this.persist((ledger) => {
        ledger.records.set(attemptId, quarantined);
      });
      this.record('quarantined', attemptId, seq);
      return { kind: 'unknown', uncertainty: 'effect' };
    }

    let markerInode: number | null = null;
    if (operation === 'create') {
      // An exclusive create relative to the trusted directory: the slot is empty, checked just above in this same turn.
      this.inodes += 1;
      markerInode = this.inodes;
      this.slot = {
        kind: 'marker',
        inode: markerInode,
        claimsAttemptId: attemptId,
        protocolVersion: 1,
      };
    } else {
      this.slot = null;
    }
    this.mutationLog.push({ kind: operation, attemptId, receiverSeq: seq });
    this.record('effect_applied', attemptId, seq);
    this.crashAt(delivery, 'after_effect');

    const effect = operation === 'create' ? 'created' : 'removed';
    // One atomic write: the end of the writer and, for a remove, the tombstone of the create it undid.
    const finished = frozenRecord({ ...record, state: 'terminal', effect, markerInode });
    this.persist((ledger) => {
      ledger.records.set(attemptId, finished);
      if (operation === 'remove' && binding.rollbackOfAttemptId !== null) {
        ledger.removed.add(binding.rollbackOfAttemptId);
      }
    });
    this.record('terminal_recorded', attemptId, seq);
    this.crashAt(delivery, 'after_terminal_record');
    this.record('replied', attemptId, seq);
    return {
      kind: 'terminal',
      attemptId,
      envelopeHash: binding.envelopeHash,
      effect,
      admission,
      replayed: false,
    };
  }

  /**
   * Whether the one declared mutation can be made on the slot as it is at this moment: a create only into an absent slot,
   * a remove only of the very entry (its inode, and the attempt it names) that the source create made.
   */
  private effectStillApplies(operation: Operation, sourceAttemptId: string | null): boolean {
    const entry = this.slot;
    if (operation === 'create') {
      return entry === null;
    }
    const source = sourceAttemptId === null ? undefined : this.ledger.records.get(sourceAttemptId);
    return (
      entry?.kind === 'marker' &&
      source?.operation === 'create' &&
      source.state === 'terminal' &&
      source.markerInode === entry.inode &&
      entry.claimsAttemptId === source.attemptId
    );
  }

  /** Every condition of an admission, read now. `null` when it may be admitted. */
  private gate(
    operation: Operation,
    { binding, approval }: M4aDispatchRequest,
  ): M4aReceiverRefusal | null {
    const noAuthority = { reason: 'authority_unavailable' } as const;
    if (!this.armed) {
      // Blocked either way; it is called confirmed only if the disarm was acknowledged with no unresolved writer and the
      // ledger still says so now.
      const confirmed =
        this.disarmConfirmed && this.ledgerUsable() && this.unresolved() === undefined;
      return m4aRefusal('disarmed', 'm4a_disarmed', {
        reason: confirmed ? 'disarm_confirmed' : 'disarm_unconfirmed',
      });
    }
    if (!this.helperVerifiable) {
      return m4aRefusal('helper_unverified', 'm4a_admission_refused', noAuthority);
    }
    if (!this.authorityAvailable) {
      return m4aRefusal('authority_unavailable', 'm4a_admission_refused', noAuthority);
    }
    const usedBy = this.ledger.approvals.get(approval.id);
    if (usedBy !== undefined && usedBy !== binding.attemptId) {
      return m4aRefusal('approval_consumed', 'm4a_admission_refused', noAuthority);
    }
    const unresolved = this.unresolved();
    if (unresolved !== undefined) {
      return m4aRefusal('slot_quarantined', 'm4a_guard_held', {
        attemptId: unresolved.attemptId,
      });
    }
    if (operation === 'remove') {
      const sourceId = binding.rollbackOfAttemptId;
      const source = sourceId === null ? undefined : this.ledger.records.get(sourceId);
      if (source?.operation !== 'create' || source.state === 'refused') {
        return m4aRefusal('source_unknown', 'm4a_rollback_unavailable', {
          reason: 'source_not_succeeded',
        });
      }
      if (source.state !== 'terminal') {
        return m4aRefusal('source_unresolved', 'm4a_rollback_unavailable', {
          reason: 'source_unresolved',
        });
      }
      if (this.ledger.removed.has(source.attemptId)) {
        return m4aRefusal('source_removed', 'm4a_rollback_unavailable', {
          reason: 'already_rolled_back',
        });
      }
    }
    const decision = evaluateM4aAdmission({
      stage: 'admission',
      mode: this.mode,
      binding,
      targetAlias: this.targetAlias,
      approval: this.approvalFact(approval),
      // A clock that lost its calibration has no bound: the policy then admits nothing.
      time: { now: this.clock.receiverNow(), uncertaintyMs: this.trustedUncertainty() },
      current: {
        planHash: binding.planHash,
        // The receiver computes the hash of what it was given; a binding that does not hash to its own name is not it.
        envelopeHash: m4aEnvelopeHash(binding),
        targetEpoch: this.targetEpoch,
        admissionGeneration: this.generation,
        hostPin: this.hostPin,
        accessRevision: this.accessRevision,
        destinationRevision: this.destinationRevision,
        helperDigest: this.installedHelper,
      },
      labSet: this.labSet,
      preimage: this.slotFact(),
    });
    return decision.error === null ? null : m4aPolicyRefusal('policy', decision);
  }

  private approvalFact(claim: M4aApprovalClaim): M4aApprovalFact {
    return {
      id: claim.id,
      decision: 'approved',
      planHash: claim.planHash,
      envelopeHash: claim.envelopeHash,
      decidedAt: claim.decidedAt,
      decidedBy: claim.decidedBy,
      stepUp: claim.stepUp,
      selfApproval: claim.selfApproval,
      selfApprovalConfirmed: claim.selfApprovalConfirmed,
      // Only the receiver's own order says whether it was revoked; a revocation that has not reached it does not exist here.
      revocation: this.ledger.revocations.has(claim.id) ? 'effective' : 'none',
    };
  }

  private replay(known: M4aLedgerRecord, digest: string): M4aDispatchResult {
    if (known.digest !== digest) {
      // The same attempt with another envelope: it is not this request, and nothing this request could learn is safe.
      return { kind: 'unknown', uncertainty: 'admission' };
    }
    this.record('replayed', known.attemptId);
    const bound = { attemptId: known.attemptId, envelopeHash: known.envelopeHash };
    if (known.state === 'refused' && known.refusal !== null) {
      return {
        kind: 'refused',
        ...bound,
        refusal: known.refusal,
        replayed: true,
        receiverSeq: known.refusalSeq,
      };
    }
    if (known.state === 'terminal' && known.admission !== null && known.effect !== null) {
      return {
        kind: 'terminal',
        ...bound,
        effect: known.effect,
        admission: known.admission,
        replayed: true,
      };
    }
    return { kind: 'unknown', uncertainty: 'writer_termination' };
  }

  private refuseRecorded(
    { binding, approval }: M4aDispatchRequest,
    operation: Operation,
    digest: string,
    refusal: M4aReceiverRefusal,
  ): M4aDispatchResult {
    // One atomic write: the place in the order, the refusal that burns the attempt, and the first use of the approval.
    const { seq } = this.persistOrdered((ledger, place) => {
      ledger.records.set(
        binding.attemptId,
        frozenRecord({
          attemptId: binding.attemptId,
          operation,
          approvalId: approval.id,
          digest,
          envelopeHash: binding.envelopeHash,
          state: 'refused',
          admission: null,
          refusal,
          refusalSeq: place,
          effect: null,
          sourceAttemptId: binding.rollbackOfAttemptId,
          markerInode: null,
          unrelatedDigest: this.unrelatedDigest(),
        }),
      );
      if (!ledger.approvals.has(approval.id)) {
        ledger.approvals.set(approval.id, binding.attemptId);
      }
    });
    this.record('refused', binding.attemptId, seq);
    return {
      kind: 'refused',
      attemptId: binding.attemptId,
      envelopeHash: binding.envelopeHash,
      refusal,
      replayed: false,
      receiverSeq: seq,
    };
  }

  private refuseUnrecorded(
    binding: M4aDispatchRequest['binding'],
    refusal: M4aReceiverRefusal,
  ): M4aDispatchResult {
    this.record('refused', binding.attemptId);
    return {
      kind: 'refused',
      attemptId: binding.attemptId,
      envelopeHash: binding.envelopeHash,
      refusal,
      replayed: false,
      receiverSeq: null,
    };
  }

  /** This delivery is not taken, and nothing is recorded: what it says about its attempt is nothing. */
  private reject(attemptId: string | null, rejection: M4aRejection): M4aDispatchResult {
    this.record('rejected', attemptId);
    return { kind: 'rejected', rejection };
  }

  private look(raw: unknown): M4aObserveResult {
    const parsed = M4aObserveRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return { kind: 'refused', refusal: m4aRefusal('request_invalid', 'm4a_unsupported_action') };
    }
    if (this.down) {
      return { kind: 'unknown' };
    }
    // An observation only reads, so it may run while an operation is in hand: it then sees that operation unresolved.
    const request = parsed.data;
    const binding = request.attempt?.binding ?? null;
    if (
      request.targetEpoch !== this.targetEpoch ||
      (binding !== null &&
        (binding.hostPin !== this.hostPin || binding.targetEpoch !== this.targetEpoch))
    ) {
      // Another installation, or an attempt addressed to one: nothing this receiver holds is evidence about it.
      return {
        kind: 'refused',
        refusal: m4aRefusal('other_installation', 'm4a_admission_refused', {
          reason: 'epoch_unknown',
        }),
      };
    }
    const noAuthority = { reason: 'authority_unavailable' } as const;
    // What a helper the receiver cannot identify reports is not evidence, nor is what another helper than the one the
    // control plane trusts reports; and without its authority the receiver cannot tell whether the caller's access is the
    // current one.
    if (!this.helperVerifiable || this.installedHelper !== request.helperDigest) {
      return {
        kind: 'refused',
        refusal: m4aRefusal('helper_unverified', 'm4a_admission_refused', noAuthority),
      };
    }
    if (!this.authorityAvailable) {
      return {
        kind: 'refused',
        refusal: m4aRefusal('authority_unavailable', 'm4a_admission_refused', noAuthority),
      };
    }
    if (
      request.accessRevision !== this.accessRevision ||
      request.destinationRevision !== this.destinationRevision
    ) {
      return {
        kind: 'refused',
        refusal: m4aRefusal('access_not_current', 'm4a_admission_refused', noAuthority),
      };
    }
    if (binding !== null && binding.envelopeHash !== m4aEnvelopeHash(binding)) {
      // A binding that does not hash to its own name is not the envelope of any attempt; no deadline is taken from it.
      return { kind: 'refused', refusal: m4aRefusal('request_invalid', 'm4a_unsupported_action') };
    }
    this.record('observed', binding?.attemptId ?? null);
    const ledger = this.ledgerFinding();
    if (ledger !== 'consistent') {
      return {
        kind: 'terminal',
        finding: {
          targetEpoch: this.targetEpoch,
          envelopeHash: null,
          slot: 'unknown',
          ownerAttemptId: null,
          unrelatedEntries: 'unknown',
          noLateWriter: 'not_proven',
          ledger,
        },
      };
    }
    const live = this.liveSlot();
    const known = binding === null ? undefined : this.ledger.records.get(binding.attemptId);
    if (known !== undefined && binding !== null && known.envelopeHash !== binding.envelopeHash) {
      // The receiver knows this attempt under another envelope: the caller's binding is not the one that was delivered.
      return { kind: 'refused', refusal: m4aRefusal('request_invalid', 'm4a_unsupported_action') };
    }
    return {
      kind: 'terminal',
      finding: {
        targetEpoch: this.targetEpoch,
        // The envelope the finding speaks for: the one this attempt was delivered with, and none for an attempt never seen.
        envelopeHash: known?.envelopeHash ?? null,
        slot: live.slot,
        ownerAttemptId: live.ownerAttemptId,
        unrelatedEntries:
          known === undefined
            ? 'unknown'
            : known.unrelatedDigest === this.unrelatedDigest()
              ? 'unchanged'
              : 'changed',
        noLateWriter: this.noLateWriter(known),
        ledger,
      },
    };
  }

  /**
   * Only an attempt the receiver has a final record of has no late writer: it was refused for good, or admitted and its
   * writer ended. For an attempt it never saw it proves nothing. The attempt has no binding to one envelope that the
   * receiver could check (another envelope of the same attempt, consistent with itself, may still be queued with a later
   * end), and its clock is not evidence of what a delivery it never received would meet. A guard of such an attempt is
   * held until something else than this observation shows that no delivery of it can still be admitted.
   */
  private noLateWriter(known: M4aLedgerRecord | undefined): 'proven' | 'not_proven' {
    if (known === undefined) {
      return 'not_proven';
    }
    return known.state === 'terminal' || known.state === 'refused' ? 'proven' : 'not_proven';
  }

  // -----------------------------------------------------------------------------------------------------------------
  // The ledger and the slot.

  /**
   * Whether what the ledger holds is its whole history: it is there, it can be read, it is not a copy put back, and the
   * sealed counter outside it says it has every write. It may still be unwritable.
   */
  private historyReadable(): boolean {
    return (
      this.ledgerStatus === 'present' &&
      !this.ledgerRestored &&
      this.ledger.writes === this.sealedWrites
    );
  }

  /** Whether the ledger can take a durable write: its whole history is there, it was never lost, and it is writable. */
  private ledgerUsable(): boolean {
    return this.historyReadable() && !this.ledgerLost && this.ledgerWritable;
  }

  private ledgerFinding(): LedgerFinding {
    if (this.ledgerStatus === 'missing') {
      return 'missing';
    }
    if (this.ledgerStatus === 'unreadable') {
      return 'unreadable';
    }
    if (this.ledgerRestored || this.ledger.writes !== this.sealedWrites) {
      return 'restored';
    }
    // A ledger that cannot be made durable, or that was lost once, is not one an observation can rest on.
    if (!this.ledgerUsable() || this.unresolved() !== undefined || !this.ledgerAgreesWithSlot()) {
      return 'inconsistent';
    }
    return 'consistent';
  }

  /** The bound of the receiver's clock if it can be trusted: declared, and the clock still within it. */
  private trustedUncertainty(): number | null {
    if (this.uncertainty === null || Math.abs(this.clock.skewMs) > this.uncertainty) {
      return null;
    }
    return this.uncertainty;
  }

  /** The create whose marker should be in the slot, if any: the ledger and the directory must say the same. */
  private ledgerAgreesWithSlot(): boolean {
    const live = [...this.ledger.records.values()].filter(
      (item) =>
        item.operation === 'create' &&
        item.state === 'terminal' &&
        !this.ledger.removed.has(item.attemptId),
    );
    if (live.length > 1) {
      return false;
    }
    const owner = live[0];
    if (owner === undefined) {
      // No marker of the receiver should be there; a foreign entry is foreign, not a disagreement.
      return true;
    }
    return this.slot?.kind === 'marker' && this.slot.inode === owner.markerInode;
  }

  private liveSlot(): { readonly slot: SlotFinding; readonly ownerAttemptId: string | null } {
    const entry = this.slot;
    if (entry === null) {
      return { slot: 'absent', ownerAttemptId: null };
    }
    if (entry.kind === 'marker') {
      const owner = this.ledger.records.get(entry.claimsAttemptId);
      // Ownership is the ledger's record of the very entry the receiver made, never the bytes of the entry.
      if (
        owner?.operation === 'create' &&
        owner.state === 'terminal' &&
        owner.markerInode === entry.inode &&
        !this.ledger.removed.has(owner.attemptId)
      ) {
        return { slot: 'present_owned', ownerAttemptId: owner.attemptId };
      }
    }
    // A file, a link (never followed) or a marker the receiver did not make.
    return { slot: 'present_foreign', ownerAttemptId: null };
  }

  private slotFact(): M4aSlotFact {
    const ledger = this.ledgerFinding();
    if (ledger !== 'consistent') {
      return { slot: 'unknown', ownerAttemptId: null, ledger };
    }
    return { ...this.liveSlot(), ledger };
  }

  private unresolved(): M4aLedgerRecord | undefined {
    return [...this.ledger.records.values()].find(
      (item) => item.state === 'admitted' || item.state === 'quarantined',
    );
  }

  private unrelatedDigest(): string {
    return sha256Hex(canonicalJson(Object.fromEntries([...this.unrelated.entries()].sort())));
  }

  /**
   * The one way into the ledger, and one call is one atomic write: everything `change` does lands together or not at all
   * (it is synchronous and does not fail), and an interruption can only fall between two calls. Those places are the crash
   * points of `M4A_RECEIVER_CRASH_POINTS` and the pauses, and each is tested. It checks, at the moment of the write, that
   * the ledger is the one the sealed counter describes, then writes and moves both counters on by one: the sealed counter
   * only grows, and nothing is ever written to a ledger that was restored, lost or cannot be made durable. A write that was
   * queued earlier is checked now, not then.
   */
  private persist<T>(change: (ledger: LedgerState) => T): T {
    if (!this.ledgerUsable()) {
      throw new LedgerUnavailable();
    }
    const value = change(this.ledger);
    this.ledger.writes += 1;
    this.sealedWrites += 1;
    return value;
  }

  /** One atomic write that also takes the next place in the receiver order, and hands that place to `change`. */
  private persistOrdered<T>(change: (ledger: LedgerState, seq: number) => T): {
    readonly seq: number;
    readonly value: T;
  } {
    return this.persist((ledger) => {
      ledger.seq += 1;
      return { seq: ledger.seq, value: change(ledger, ledger.seq) };
    });
  }

  private nextSeq(): number {
    return this.persistOrdered(() => null).seq;
  }

  /** A place in the receiver order if the ledger takes it, `null` if it does not. */
  private tryNextSeq(): number | null {
    try {
      return this.nextSeq();
    } catch (error) {
      if (error instanceof LedgerUnavailable) {
        return null;
      }
      throw error;
    }
  }

  #apply(
    approvalId: string,
    expected: { readonly targetEpoch: number; readonly hostPin: string },
  ): M4aRevocationAck {
    // At the moment of the write: a request for another installation is refused, and nothing is written.
    if (expected.targetEpoch !== this.targetEpoch || expected.hostPin !== this.hostPin) {
      return { state: 'refused' };
    }
    const known = this.ledger.revocations.get(approvalId);
    if (known !== undefined && this.historyReadable()) {
      return { state: 'effective', approvalId, ...known };
    }
    let written: { readonly receiverSeq: number; readonly effectiveAt: string };
    try {
      // One atomic write: the place in the order and the revocation that holds it.
      written = this.persistOrdered((ledger, receiverSeq) => {
        const entry = Object.freeze({ receiverSeq, effectiveAt: iso(this.clock.receiverNow()) });
        ledger.revocations.set(approvalId, entry);
        return entry;
      }).value;
    } catch (error) {
      if (error instanceof LedgerUnavailable) {
        // The ledger does not take it: the revocation is not in the receiver order, so it is not effective.
        return { state: 'pending' };
      }
      throw error;
    }
    this.record('revocation_effective', null, written.receiverSeq);
    return { state: 'effective', approvalId, ...written };
  }

  private applyDisarm(): void {
    // Disarmed is sealed state outside the ledger: it holds even when the ledger takes no record of it. It blocks new
    // admissions at once; whether it is also confirmed for a restore is a separate fact (`disarmConfirmed`).
    this.armed = false;
    this.disarmConfirmed = false;
    this.record('disarmed', null, this.tryNextSeq());
  }

  private authorityChange(change: () => void): void {
    if (this.busy) {
      this.deferred.push({ kind: 'authority', run: change });
      return;
    }
    change();
  }

  private crashAt(delivery: Delivery, point: M4aReceiverCrashPoint): void {
    if (delivery.crash === point) {
      throw new ReceiverCrash(point);
    }
  }

  private record(
    event: M4aEmulatorEvent,
    attemptId: string | null,
    receiverSeq: number | null = null,
  ): void {
    this.events.push({ event, attemptId, receiverSeq, at: this.clock.receiverNow() });
  }
}

/** What a test reads is the record itself: frozen, so reading cannot change the ledger. */
function frozenRecord(item: M4aLedgerRecord): M4aLedgerRecord {
  if (item.refusal !== null) {
    Object.freeze(item.refusal.checks);
    Object.freeze(item.refusal.staleReasons);
    Object.freeze(item.refusal);
  }
  if (item.admission !== null) {
    Object.freeze(item.admission);
  }
  return Object.freeze(item);
}

function attemptIdOf(request: unknown): string | null {
  if (typeof request !== 'object' || request === null) {
    return null;
  }
  const binding = (request as { readonly binding?: unknown }).binding;
  if (typeof binding !== 'object' || binding === null) {
    return null;
  }
  const attemptId = (binding as { readonly attemptId?: unknown }).attemptId;
  return typeof attemptId === 'string' ? attemptId : null;
}

/** An emulator of the receiver. `options` may only name what `M4aEmulatorOptionsSchema` lists. */
export function createM4aEmulator(options: Partial<M4aEmulatorOptions> = {}): M4aReceiverEmulator {
  return new M4aReceiverEmulator(options);
}
