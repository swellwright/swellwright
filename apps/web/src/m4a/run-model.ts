// The model of the M4a screen: a saved run (and its events) turned into labelled facts, with no React and no clock.
//
// Every statement the screen makes about a run comes from one place, so that the honest wording rules of ADR 0057 can
// be held by tests on the contract's own fixtures:
//   - a claim of a send (`dispatchedAt`) is not an admission; only `attempt.admission` is one;
//   - an unknown outcome is never success: only a confirmed `succeeded` or `rolled_back` has the `ok` tone;
//   - staleness is what the server says (`approval.state` and `staleReasons`); the model has no `now` and never
//     compares a time with the clock of the browser;
//   - a revocation that is pending is not in effect, and one in effect does not undo an admission or release a guard;
//   - a `lost` attempt stays `lost` after its guard is released, and the release is not a success;
//   - nothing is derived from the events: they are listed, and the state comes from the run itself.
// Values are returned as `Label`s (a group of the `m4a` texts and a member of a closed list of the contract), so a
// text cannot be forgotten: the type of `label()` refuses a member that the texts lack.
import type {
  M4aAction,
  M4aApprovalView,
  M4aAttemptView,
  M4aEvent,
  M4aObservationView,
  M4aResolutionView,
  M4aRunView,
} from '@swellwright/contracts';
import type { resources } from '@swellwright/i18n';
import type { StatusKind } from '@swellwright/ui';

type Texts = (typeof resources)['en']['m4a'];

/** The groups of the texts that are keyed by a closed list of the contract. */
export type LabelGroups = Pick<
  Texts,
  | 'state'
  | 'direction'
  | 'action'
  | 'mode'
  | 'risk'
  | 'expectation'
  | 'verification'
  | 'exclusion'
  | 'approvalState'
  | 'staleReason'
  | 'revocation'
  | 'phase'
  | 'outcome'
  | 'failure'
  | 'uncertainty'
  | 'unverified'
  | 'guardState'
  | 'purpose'
  | 'slotFinding'
  | 'unrelated'
  | 'lateWriter'
  | 'ledgerFinding'
  | 'resolutionKind'
  | 'evidenceItem'
  | 'evidenceValue'
  | 'yesNo'
  | 'eventType'
>;

/** A value of a closed list, to be shown as `m4a:<group>.<value>`. */
export type Label = {
  [Group in keyof LabelGroups]: {
    readonly group: Group;
    readonly value: keyof LabelGroups[Group] & string;
  };
}[keyof LabelGroups];

export function label<Group extends keyof LabelGroups>(
  group: Group,
  value: keyof LabelGroups[Group] & string,
): Label {
  return { group, value } as Label;
}

/** The key of a label in the `m4a` namespace. */
export const labelKey = (item: Label): string => `${item.group}.${item.value}`;

const yesNo = (flag: boolean): Label => label('yesNo', flag ? 'yes' : 'no');

const ACTION_VALUE = {
  'lab.marker.create.v1': 'create',
  'lab.marker.remove.v1': 'remove',
} as const satisfies Record<M4aAction, keyof Texts['action']>;

const EVENT_VALUE = {
  'run.created': 'runCreated',
  'run.request_approval': 'runRequestApproval',
  'run.approve': 'runApprove',
  'run.reject': 'runReject',
  'run.cancel_requested': 'runCancelRequested',
  'm4a.approval.revocation': 'approvalRevocation',
  'm4a.attempt.reserved': 'attemptReserved',
  'm4a.attempt.dispatched': 'attemptDispatched',
  'm4a.attempt.resolved': 'attemptResolved',
  'm4a.observation.recorded': 'observationRecorded',
  'm4a.resolution.recorded': 'resolutionRecorded',
} as const satisfies Record<M4aEvent['type'], keyof Texts['eventType']>;

// ---------------------------------------------------------------------------------------------------------------
// The statement at the top.

export type HeadlineKey = keyof Texts['headline'];
export interface Headline {
  readonly key: HeadlineKey;
  readonly tone: StatusKind;
}

function headlineOf(run: M4aRunView): Headline {
  const { attempt, approval } = run;
  if (attempt !== null) {
    switch (attempt.outcome) {
      case 'succeeded':
        return { key: 'applySucceeded', tone: 'ok' };
      case 'rolled_back':
        return { key: 'rollbackVerified', tone: 'ok' };
      case 'rollback_partial':
        return { key: 'rollbackPartial', tone: 'warn' };
      case 'failed':
        if (attempt.failure === 'cancelled_before_send') {
          return { key: 'cancelledBeforeSend', tone: 'info' };
        }
        return attempt.failure === 'terminal_accounted'
          ? { key: 'failedAccounted', tone: 'err' }
          : { key: 'failedRejected', tone: 'err' };
      case 'lost':
        // A released guard needs the recorded resolution; without it the slot is still blocked as far as anyone knows.
        return run.resolution !== null && attempt.guard.state === 'released'
          ? { key: 'lostReleased', tone: 'warn' }
          : { key: 'lostHeld', tone: 'warn' };
      case null:
        return attempt.phase === 'dispatched'
          ? { key: 'dispatched', tone: 'info' }
          : { key: 'reserved', tone: 'wait' };
    }
  }
  if (approval?.state === 'rejected') {
    return { key: 'approvalRejected', tone: 'err' };
  }
  if (approval?.state === 'revoked') {
    return { key: 'approvalRevoked', tone: 'err' };
  }
  if (approval?.state === 'stale') {
    return { key: 'approvalStale', tone: 'warn' };
  }
  switch (run.state) {
    case 'planned':
      return { key: 'planned', tone: 'wait' };
    case 'awaiting_approval':
      return { key: 'awaitingApproval', tone: 'wait' };
    case 'queued':
    case 'rollback_requested':
      return { key: 'queued', tone: 'wait' };
    case 'cancelled':
      return { key: 'runCancelled', tone: 'info' };
    default:
      return { key: 'stateOnly', tone: 'info' };
  }
}

export type NoticeKey = keyof Texts['notice'];

function noticesOf(run: M4aRunView): NoticeKey[] {
  const notices: NoticeKey[] = [];
  const revocation = run.approval?.revocation ?? null;
  if (revocation?.state === 'pending') {
    notices.push('revocationPending');
  }
  if (revocation?.state === 'effective') {
    notices.push('revocationEffective');
  }
  if (run.cancelRequestedAt !== null) {
    notices.push('cancelRequested');
  }
  if (run.attempt?.outcome === 'lost' && run.attempt.guard.state === 'held') {
    notices.push('guardHeld');
  }
  if (run.rollbackRunId !== null) {
    notices.push('rollbackFollows');
  }
  if (run.rollbackOfRunId !== null) {
    notices.push('rollbackOf');
  }
  return notices;
}

// ---------------------------------------------------------------------------------------------------------------
// The parts.

export interface PlanFacts {
  readonly mode: Label;
  readonly targetAlias: string;
  readonly action: Label;
  readonly direction: Label;
  readonly risk: Label;
  readonly expectation: Label;
  readonly verification: Label;
  readonly inverse: Label | null;
  readonly exclusions: readonly Label[];
  readonly planHash: string;
  readonly envelopeHash: string;
  readonly notBefore: string;
  readonly notAfter: string;
  readonly evidenceExpiresAt: string;
}

export interface RevocationFacts {
  readonly state: Label;
  /** True only for a revocation that took effect; a pending one is a request and changes nothing. */
  readonly effective: boolean;
  readonly requestedAt: string;
  /** On the clock of the receiver. */
  readonly effectiveAt: string | null;
  readonly receiverSeq: number | null;
}

export interface ApprovalFacts {
  readonly id: string;
  readonly state: Label;
  /** What the server says: the state is `stale`. It is never worked out from `validUntil` and a clock. */
  readonly stale: boolean;
  readonly staleReasons: readonly Label[];
  readonly requestedBy: string | null;
  readonly requestedAt: string;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly selfApproval: boolean;
  readonly stepUp: boolean;
  readonly validUntil: string | null;
  readonly reservedAt: string | null;
  readonly revocation: RevocationFacts | null;
}

export type Admission =
  /** The receiver's record of an admission: the only thing that is one. Its time is the receiver's clock. */
  | { readonly kind: 'recorded'; readonly at: string; readonly receiverSeq: number }
  /** A send became possible, or the attempt ended after one, and the receiver has recorded no admission. */
  | { readonly kind: 'not_confirmed' }
  /** A send never became possible. */
  | { readonly kind: 'not_sent' };

export interface AttemptFacts {
  readonly id: string;
  readonly phase: Label;
  readonly outcome: Label | null;
  /** How the outcome is drawn: `ok` only for an outcome that an observation confirmed; `lost` is never `ok`. */
  readonly outcomeTone: StatusKind | null;
  readonly failure: Label | null;
  readonly uncertainty: Label | null;
  readonly unverified: readonly Label[];
  readonly guard: {
    readonly state: Label;
    readonly held: boolean;
    readonly since: string;
    readonly releasedAt: string | null;
  };
  readonly reservedAt: string;
  /** When a send became possible: a claim, not an admission. */
  readonly sendPossibleAt: string | null;
  readonly admission: Admission;
  readonly resolvedAt: string | null;
  readonly verifiedByObservationId: string | null;
  readonly rollbackOfAttemptId: string | null;
}

export interface ObservationFacts {
  readonly id: string;
  readonly attemptId: string | null;
  readonly purpose: Label;
  readonly observedAt: string;
  readonly slot: Label;
  readonly ownerAttemptId: string | null;
  readonly unrelated: Label;
  readonly lateWriter: Label;
  readonly ledger: Label;
  /** False when something it looked at is unknown or not proven: such a look proves nothing. */
  readonly conclusive: boolean;
  /** It is the observation that confirmed the outcome of the attempt. */
  readonly confirmsOutcome: boolean;
  /** It is the observation that the release of a lost guard rests on. */
  readonly usedAsEvidence: boolean;
}

export interface ResolutionFacts {
  readonly id: string;
  readonly kind: Label;
  readonly attemptId: string;
  readonly evidenceId: string;
  readonly observationId: string;
  readonly resolvedBy: string;
  readonly resolvedAt: string;
  readonly items: readonly { readonly item: Label; readonly value: Label }[];
}

export type ActionKind =
  'requestCreate' | 'requestRollback' | 'approve' | 'reject' | 'revoke' | 'resolveNoEffect';

export interface ActionFact {
  readonly kind: ActionKind;
  /** Always false: this build writes nothing. A control made from this fact is shown off, with its reason. */
  readonly enabled: false;
  /** `resolveNoEffect` also needs a reference to evidence that the server prepared; a read never gives one. */
  readonly needsEvidenceReference: boolean;
}

function actionsOf(run: M4aRunView | null): ActionFact[] {
  const actions: ActionFact[] = [
    { kind: 'requestCreate', enabled: false, needsEvidenceReference: false },
  ];
  if (run === null) {
    return actions;
  }
  const { approval, attempt } = run;
  const unresolved = (attempt?.outcome ?? null) === null;
  if (attempt?.outcome === 'succeeded' && run.rollbackRunId === null) {
    actions.push({ kind: 'requestRollback', enabled: false, needsEvidenceReference: false });
  }
  if (approval?.state === 'pending') {
    actions.push(
      { kind: 'approve', enabled: false, needsEvidenceReference: false },
      { kind: 'reject', enabled: false, needsEvidenceReference: false },
    );
  }
  if (
    approval !== null &&
    (approval.state === 'approved' || approval.state === 'stale') &&
    approval.revocation === null &&
    unresolved
  ) {
    actions.push({ kind: 'revoke', enabled: false, needsEvidenceReference: false });
  }
  if (attempt?.outcome === 'lost' && attempt.guard.state === 'held' && run.resolution === null) {
    actions.push({ kind: 'resolveNoEffect', enabled: false, needsEvidenceReference: true });
  }
  return actions;
}

/** The actions of the screen when no run is open: only the request for a new run, and it is off. */
export const actionsWithoutRun = (): ActionFact[] => actionsOf(null);

export interface RunFacts {
  readonly id: string;
  readonly direction: Label;
  readonly mode: Label;
  readonly state: Label;
  /** The run says it was planned for the emulator, which contacts no host. */
  readonly emulator: boolean;
  readonly headline: Headline;
  readonly notices: readonly NoticeKey[];
  readonly requestedBy: string | null;
  readonly createdAt: string;
  readonly finishedAt: string | null;
  readonly cancelRequestedAt: string | null;
  readonly plan: PlanFacts;
  readonly approval: ApprovalFacts | null;
  readonly attempt: AttemptFacts | null;
  readonly observations: readonly ObservationFacts[];
  readonly resolution: ResolutionFacts | null;
  readonly rollbackOfRunId: string | null;
  readonly rollbackRunId: string | null;
  readonly actions: readonly ActionFact[];
}

function approvalFacts(approval: M4aApprovalView): ApprovalFacts {
  const revocation = approval.revocation;
  return {
    id: approval.id,
    state: label('approvalState', approval.state),
    stale: approval.state === 'stale',
    staleReasons: approval.staleReasons.map((reason) => label('staleReason', reason)),
    requestedBy: approval.requestedBy?.name ?? null,
    requestedAt: approval.requestedAt,
    decidedBy: approval.decidedBy?.name ?? null,
    decidedAt: approval.decidedAt,
    selfApproval: approval.selfApproval,
    stepUp: approval.stepUp,
    validUntil: approval.validUntil,
    reservedAt: approval.reservedAt,
    revocation:
      revocation === null
        ? null
        : {
            state: label('revocation', revocation.state),
            effective: revocation.state === 'effective',
            requestedAt: revocation.requestedAt,
            effectiveAt: revocation.effectiveAt,
            receiverSeq: revocation.receiverSeq,
          },
  };
}

function admissionOf(attempt: M4aAttemptView): Admission {
  if (attempt.admission !== null) {
    return {
      kind: 'recorded',
      at: attempt.admission.admittedAt,
      receiverSeq: attempt.admission.receiverSeq,
    };
  }
  return attempt.dispatchedAt === null ? { kind: 'not_sent' } : { kind: 'not_confirmed' };
}

function outcomeTone(attempt: M4aAttemptView): StatusKind | null {
  switch (attempt.outcome) {
    case null:
      return null;
    case 'succeeded':
    case 'rolled_back':
      return 'ok';
    case 'failed':
      return attempt.failure === 'cancelled_before_send' ? 'info' : 'err';
    case 'lost':
    case 'rollback_partial':
      return 'warn';
  }
}

function attemptFacts(attempt: M4aAttemptView): AttemptFacts {
  return {
    id: attempt.id,
    phase: label('phase', attempt.phase),
    outcome: attempt.outcome === null ? null : label('outcome', attempt.outcome),
    outcomeTone: outcomeTone(attempt),
    failure: attempt.failure === null ? null : label('failure', attempt.failure),
    uncertainty: attempt.uncertainty === null ? null : label('uncertainty', attempt.uncertainty),
    unverified: attempt.unverified.map((item) => label('unverified', item)),
    guard: {
      state: label('guardState', attempt.guard.state),
      held: attempt.guard.state === 'held',
      since: attempt.guard.since,
      releasedAt: attempt.guard.releasedAt,
    },
    reservedAt: attempt.reservedAt,
    sendPossibleAt: attempt.dispatchedAt,
    admission: admissionOf(attempt),
    resolvedAt: attempt.resolvedAt,
    verifiedByObservationId: attempt.verifiedByObservationId,
    rollbackOfAttemptId: attempt.rollbackOfAttemptId,
  };
}

function observationFacts(observation: M4aObservationView, run: M4aRunView): ObservationFacts {
  return {
    id: observation.id,
    attemptId: observation.attemptId,
    purpose: label('purpose', observation.purpose),
    observedAt: observation.observedAt,
    slot: label('slotFinding', observation.slot),
    ownerAttemptId: observation.ownerAttemptId,
    unrelated: label('unrelated', observation.unrelatedEntries),
    lateWriter: label('lateWriter', observation.noLateWriter),
    ledger: label('ledgerFinding', observation.ledger),
    conclusive:
      observation.ledger === 'consistent' &&
      observation.slot !== 'unknown' &&
      observation.unrelatedEntries !== 'unknown' &&
      observation.noLateWriter === 'proven',
    confirmsOutcome: run.attempt?.verifiedByObservationId === observation.id,
    usedAsEvidence: run.resolution?.observationId === observation.id,
  };
}

function resolutionFacts(resolution: M4aResolutionView): ResolutionFacts {
  const { evidence } = resolution;
  return {
    id: resolution.id,
    kind: label('resolutionKind', resolution.kind),
    attemptId: resolution.attemptId,
    evidenceId: resolution.evidenceId,
    observationId: resolution.observationId,
    resolvedBy: resolution.resolvedBy.name,
    resolvedAt: resolution.resolvedAt,
    items: [
      { item: label('evidenceItem', 'sender'), value: label('evidenceValue', evidence.sender) },
      {
        item: label('evidenceItem', 'queuedDelivery'),
        value: label('evidenceValue', evidence.queuedDelivery),
      },
      { item: label('evidenceItem', 'receiver'), value: label('evidenceValue', evidence.receiver) },
      { item: label('evidenceItem', 'noEffect'), value: label('evidenceValue', evidence.noEffect) },
      {
        item: label('evidenceItem', 'noRemainingWriter'),
        value: label('evidenceValue', evidence.noRemainingWriter),
      },
      {
        item: label('evidenceItem', 'slotOwnership'),
        value: label('evidenceValue', evidence.slotOwnership),
      },
      {
        item: label('evidenceItem', 'slotRevision'),
        value: label('evidenceValue', evidence.slotRevision),
      },
    ],
  };
}

function planFacts(run: M4aRunView): PlanFacts {
  const { plan } = run;
  return {
    mode: label('mode', plan.mode),
    targetAlias: plan.targetAlias,
    action: label('action', ACTION_VALUE[plan.action]),
    direction: label('direction', plan.direction),
    risk: label('risk', plan.risk),
    expectation: label('expectation', plan.expectation),
    verification: label('verification', plan.verification),
    inverse: plan.inverse === null ? null : label('action', ACTION_VALUE[plan.inverse]),
    exclusions: plan.exclusions.map((exclusion) => label('exclusion', exclusion)),
    planHash: plan.planHash,
    envelopeHash: plan.binding.envelopeHash,
    notBefore: plan.binding.notBefore,
    notAfter: plan.binding.notAfter,
    evidenceExpiresAt: plan.binding.evidenceExpiresAt,
  };
}

/** The facts of a run, from the run alone. The same view gives the same facts at any time of day. */
export function describeRun(run: M4aRunView): RunFacts {
  return {
    id: run.id,
    direction: label('direction', run.direction),
    mode: label('mode', run.mode),
    state: label('state', run.state),
    emulator: run.mode === 'emulator',
    headline: headlineOf(run),
    notices: noticesOf(run),
    requestedBy: run.requestedBy?.name ?? null,
    createdAt: run.createdAt,
    finishedAt: run.finishedAt,
    cancelRequestedAt: run.cancelRequestedAt,
    plan: planFacts(run),
    approval: run.approval === null ? null : approvalFacts(run.approval),
    attempt: run.attempt === null ? null : attemptFacts(run.attempt),
    observations: run.observations.map((observation) => observationFacts(observation, run)),
    resolution: run.resolution === null ? null : resolutionFacts(run.resolution),
    rollbackOfRunId: run.rollbackOfRunId,
    rollbackRunId: run.rollbackRunId,
    actions: actionsOf(run),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Events: a log, never a source of state.

export type EventField = keyof Texts['eventField'];
export interface EventFacts {
  readonly seq: number;
  readonly at: string;
  readonly type: Label;
  readonly details: readonly { readonly field: EventField; readonly value: Label }[];
}

function eventDetails(event: M4aEvent): EventFacts['details'] {
  switch (event.type) {
    case 'run.created':
      return [{ field: 'risk', value: label('risk', event.data.risk) }];
    case 'run.approve':
      return [{ field: 'stepUp', value: yesNo(event.data.step_up) }];
    case 'm4a.approval.revocation':
      return [{ field: 'revocation', value: label('revocation', event.data.state) }];
    case 'm4a.attempt.reserved':
      return [{ field: 'guard', value: label('guardState', event.data.guard) }];
    case 'm4a.attempt.resolved': {
      const { outcome, uncertainty, failure, guard, run_state: runState } = event.data;
      return [
        { field: 'outcome', value: label('outcome', outcome) },
        ...(uncertainty === undefined
          ? []
          : [{ field: 'uncertainty' as const, value: label('uncertainty', uncertainty) }]),
        ...(failure === undefined
          ? []
          : [{ field: 'failure' as const, value: label('failure', failure) }]),
        { field: 'guard', value: label('guardState', guard) },
        { field: 'runState', value: label('state', runState) },
      ];
    }
    case 'm4a.observation.recorded':
      return [
        { field: 'purpose', value: label('purpose', event.data.purpose) },
        { field: 'slot', value: label('slotFinding', event.data.slot) },
        { field: 'lateWriter', value: label('lateWriter', event.data.no_late_writer) },
        { field: 'ledger', value: label('ledgerFinding', event.data.ledger) },
      ];
    case 'm4a.resolution.recorded':
      return [
        { field: 'resolution', value: label('resolutionKind', event.data.kind) },
        { field: 'guard', value: label('guardState', event.data.guard) },
        { field: 'runState', value: label('state', event.data.run_state) },
      ];
    case 'run.request_approval':
    case 'run.reject':
    case 'run.cancel_requested':
    case 'm4a.attempt.dispatched':
      return [];
  }
}

export function describeEvent(event: M4aEvent): EventFacts {
  return {
    seq: event.seq,
    at: event.at,
    type: label('eventType', EVENT_VALUE[event.type]),
    details: eventDetails(event),
  };
}
