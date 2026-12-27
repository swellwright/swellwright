import {
  type CreateM4aRunRequest,
  type M4aApprovalView,
  type M4aAttemptView,
  type M4aDecisionRequest,
  type M4aDirection,
  type M4aError,
  type M4aEventPage,
  type M4aObservationView,
  type M4aPlan,
  type M4aRunView,
  type M4aRunState,
  type RequestM4aRollbackRequest,
  M4A_ACTION_FOR_DIRECTION,
  M4A_ERROR_MESSAGES,
  M4A_WORKFLOW_KEYS,
} from './m4a.js';

// Examples of the M4a contract (ADR 0057). Every value is synthetic: identifiers, hashes, times and a fingerprint made up
// for this file, one alias for the target and no address, path or secret anywhere. The emulator, the API tests and the
// first screen start from these; the tests of this package parse every one of them with its schema, so an example
// cannot drift from the contract.

const id = (n: number): string => `0193f5a0-7b3c-7000-8000-${n.toString(16).padStart(12, '0')}`;
const hash = (digit: string): string => digit.repeat(64);

const OWNER = { id: id(0xa1), name: 'owner' };
const OPERATOR = { id: id(0xa2), name: 'operator' };
const HOST_PIN = 'SHA256:abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPA';
const HELPER_DIGEST = hash('9');
const WINDOW = { notBefore: '2026-12-26T10:00:00Z', notAfter: '2026-12-26T11:00:00Z' };

interface Ids {
  readonly run: string;
  readonly attempt: string;
  readonly approval: string;
  readonly observation: string;
  /** The mandatory evidence the plan was admitted on. */
  readonly evidence: string;
  /** The evidence that a resolution of a lost attempt rests on. */
  readonly resolutionEvidence: string;
  readonly planHash: string;
  readonly envelopeHash: string;
}

const applyIds = (n: number, digit: string): Ids => ({
  run: id(n),
  attempt: id(n + 1),
  approval: id(n + 2),
  observation: id(n + 3),
  evidence: id(n + 4),
  resolutionEvidence: id(n + 5),
  planHash: hash(digit),
  envelopeHash: hash(String((Number(digit) + 1) % 10)),
});

function plan(
  direction: M4aDirection,
  ids: Ids,
  options: { readonly rollbackOfAttemptId?: string } = {},
): M4aPlan {
  const apply = direction === 'apply';
  return {
    workflowKey: M4A_WORKFLOW_KEYS[direction],
    workflowVersion: 1,
    planHash: ids.planHash,
    direction,
    action: M4A_ACTION_FOR_DIRECTION[direction],
    mode: 'emulator',
    risk: 'high',
    targetAlias: 'lab-one',
    expectation: apply ? 'marker_absent' : 'marker_owned_by_attempt',
    verification: apply ? 'fresh_observation_marker_owned' : 'fresh_observation_marker_absent',
    inverse: apply ? 'lab.marker.remove.v1' : null,
    exclusions: ['receiver_ledger', 'tombstones', 'audit_history'],
    approvalMaxAgeSeconds: 900,
    binding: {
      envelopeVersion: 1,
      envelopeHash: ids.envelopeHash,
      planHash: ids.planHash,
      direction,
      action: M4A_ACTION_FOR_DIRECTION[direction],
      runId: ids.run,
      attemptId: ids.attempt,
      rollbackOfAttemptId: options.rollbackOfAttemptId ?? null,
      targetEpoch: 3,
      admissionGeneration: 2,
      labSetRevision: 5,
      evidenceId: ids.evidence,
      evidenceExpiresAt: '2026-12-26T10:45:00Z',
      hostPin: HOST_PIN,
      accessRevision: 4,
      destinationRevision: 7,
      helperDigest: HELPER_DIGEST,
      slot: 'lab-marker',
      policyVersion: 1,
      ...WINDOW,
    },
  };
}

function approval(
  ids: Ids,
  state: M4aApprovalView['state'],
  extra: Partial<M4aApprovalView> = {},
): M4aApprovalView {
  const decided = state !== 'pending';
  return {
    id: ids.approval,
    state,
    planHash: ids.planHash,
    envelopeHash: ids.envelopeHash,
    requestedBy: OPERATOR,
    requestedAt: '2026-12-26T10:00:00Z',
    decidedBy: decided ? OWNER : null,
    decidedAt: decided ? '2026-12-26T10:02:00Z' : null,
    selfApproval: false,
    stepUp: decided,
    validUntil: decided ? '2026-12-26T10:17:00Z' : null,
    staleReasons: [],
    reservedAt: null,
    reservedEventSeq: null,
    revocation: null,
    ...extra,
  };
}

/** An approval that its attempt consumed: granted, and reserved once, before anything could be sent. */
function reserved(ids: Ids, extra: Partial<M4aApprovalView> = {}): M4aApprovalView {
  return approval(ids, 'approved', {
    reservedAt: '2026-12-26T10:03:00Z',
    reservedEventSeq: 4,
    ...extra,
  });
}

function observation(
  ids: Ids,
  fields: Partial<M4aObservationView>,
  observationId = ids.observation,
): M4aObservationView {
  return {
    id: observationId,
    attemptId: ids.attempt,
    purpose: 'verify_apply',
    observedAt: '2026-12-26T10:03:30Z',
    targetAlias: 'lab-one',
    targetEpoch: 3,
    accessRevision: 4,
    destinationRevision: 7,
    slot: 'present_owned',
    ownerAttemptId: ids.attempt,
    unrelatedEntries: 'unchanged',
    noLateWriter: 'proven',
    ledger: 'consistent',
    ...fields,
  };
}

function attempt(
  direction: M4aDirection,
  ids: Ids,
  fields: Partial<M4aAttemptView>,
): M4aAttemptView {
  return {
    id: ids.attempt,
    direction,
    action: M4A_ACTION_FOR_DIRECTION[direction],
    approvalId: ids.approval,
    rollbackOfAttemptId: null,
    phase: 'resolved',
    outcome: null,
    failure: null,
    uncertainty: null,
    unverified: [],
    verifiedByObservationId: null,
    guard: { state: 'released', since: '2026-12-26T10:03:00Z', releasedAt: '2026-12-26T10:03:40Z' },
    reservedAt: '2026-12-26T10:03:00Z',
    dispatchedAt: '2026-12-26T10:03:10Z',
    admission: null,
    resolvedAt: '2026-12-26T10:03:40Z',
    ...fields,
  };
}

/** The receiver's record that it admitted the operation, in the order of its own serialized authority. */
const ADMITTED = { admittedAt: '2026-12-26T10:03:12Z', receiverSeq: 3 } as const;

function run(
  direction: M4aDirection,
  ids: Ids,
  state: M4aRunState,
  fields: Partial<M4aRunView> & { readonly planOptions?: Parameters<typeof plan>[2] },
): M4aRunView {
  const { planOptions, ...rest } = fields;
  return {
    id: ids.run,
    direction,
    mode: 'emulator',
    state,
    plan: plan(direction, ids, planOptions),
    approval: null,
    attempt: null,
    observations: [],
    resolution: null,
    cancelRequestedAt: null,
    rollbackOfRunId: null,
    rollbackRunId: null,
    requestedBy: OPERATOR,
    createdAt: '2026-12-26T10:00:00Z',
    finishedAt: null,
    latestEventSeq: 1,
    ...rest,
  };
}

// An apply that went well, and the rollback that undid it.
const okApply = applyIds(0x10, '1');
const okRollback = applyIds(0x20, '3');
// An apply whose outcome nobody can tell.
const lostApply = applyIds(0x30, '5');
// An apply approved, then overtaken by a change of the destination.
const staleApply = applyIds(0x40, '7');
// A rollback that removed the marker and could not prove the rest.
const partialApply = applyIds(0x50, '2');
const partialRollback = applyIds(0x60, '4');

const succeededRun = run('apply', okApply, 'succeeded', {
  approval: reserved(okApply),
  attempt: attempt('apply', okApply, {
    outcome: 'succeeded',
    admission: ADMITTED,
    verifiedByObservationId: okApply.observation,
  }),
  observations: [observation(okApply, {})],
  rollbackRunId: okRollback.run,
  finishedAt: '2026-12-26T10:03:45Z',
  latestEventSeq: 9,
});

const rolledBackRun = run('rollback', okRollback, 'rolled_back', {
  planOptions: { rollbackOfAttemptId: okApply.attempt },
  approval: reserved(okRollback, { requestedBy: OWNER, selfApproval: true }),
  attempt: attempt('rollback', okRollback, {
    rollbackOfAttemptId: okApply.attempt,
    outcome: 'rolled_back',
    admission: ADMITTED,
    verifiedByObservationId: okRollback.observation,
  }),
  observations: [
    observation(okRollback, {
      purpose: 'verify_rollback',
      slot: 'absent',
      ownerAttemptId: null,
    }),
  ],
  rollbackOfRunId: okApply.run,
  requestedBy: OWNER,
  finishedAt: '2026-12-26T10:20:00Z',
  latestEventSeq: 8,
});

const lostRun = run('apply', lostApply, 'awaiting_input', {
  approval: reserved(lostApply),
  attempt: attempt('apply', lostApply, {
    outcome: 'lost',
    uncertainty: 'effect',
    guard: { state: 'held', since: '2026-12-26T10:03:00Z', releasedAt: null },
    resolvedAt: '2026-12-26T10:03:40Z',
  }),
  observations: [
    observation(lostApply, {
      purpose: 'reconcile',
      slot: 'unknown',
      ownerAttemptId: null,
      unrelatedEntries: 'unknown',
      noLateWriter: 'not_proven',
      ledger: 'unreadable',
    }),
  ],
  // A cancel was asked for after the send became possible. It stays visible and changes nothing: the run waits for a person.
  cancelRequestedAt: '2026-12-26T10:03:20Z',
  latestEventSeq: 7,
});

// The same kind of loss, later released by an owner on evidence that the server holds. The outcome stays `lost`.
const resolvedApply = applyIds(0x80, '8');
const lostResolvedRun = run('apply', resolvedApply, 'awaiting_input', {
  approval: reserved(resolvedApply),
  attempt: attempt('apply', resolvedApply, {
    outcome: 'lost',
    uncertainty: 'admission',
    guard: {
      state: 'released',
      since: '2026-12-26T10:03:00Z',
      releasedAt: '2026-12-26T10:40:00Z',
    },
  }),
  observations: [
    observation(resolvedApply, {
      purpose: 'reconcile',
      observedAt: '2026-12-26T10:39:00Z',
      slot: 'absent',
      ownerAttemptId: null,
    }),
  ],
  resolution: {
    id: id(0x86),
    kind: 'proven_no_effect',
    attemptId: resolvedApply.attempt,
    evidenceId: resolvedApply.resolutionEvidence,
    observationId: resolvedApply.observation,
    resolvedBy: OWNER,
    resolvedAt: '2026-12-26T10:40:00Z',
    stepUp: true,
    evidence: {
      sender: 'accounted',
      queuedDelivery: 'accounted',
      receiver: 'accounted',
      noEffect: 'proven',
      noRemainingWriter: 'proven',
      slotOwnership: 'confirmed',
      slotRevision: 'confirmed',
    },
  },
  latestEventSeq: 9,
});

const staleApprovalRun = run('apply', staleApply, 'awaiting_approval', {
  approval: approval(staleApply, 'stale', {
    staleReasons: ['destination_revision_changed', 'approval_age_exceeded'],
    validUntil: '2026-12-26T10:17:00Z',
  }),
  latestEventSeq: 4,
});

const awaitingApprovalRun = run('apply', applyIds(0x70, '6'), 'awaiting_approval', {
  approval: approval(applyIds(0x70, '6'), 'pending'),
  latestEventSeq: 2,
});

const rollbackPartialRun = run('rollback', partialRollback, 'rollback_partial', {
  planOptions: { rollbackOfAttemptId: partialApply.attempt },
  approval: reserved(partialRollback),
  attempt: attempt('rollback', partialRollback, {
    rollbackOfAttemptId: partialApply.attempt,
    outcome: 'rollback_partial',
    // The receiver's terminal answer for this remove: it ran. The writer is proven to have ended and the marker is gone;
    // what is open is whether anything else in the directory changed. (A rollback that cannot even prove the writer ended,
    // or that has no terminal answer, is `lost`, not partial.)
    admission: ADMITTED,
    unverified: ['unrelated_entries_unchanged'],
  }),
  observations: [
    observation(partialRollback, {
      purpose: 'verify_rollback',
      slot: 'absent',
      ownerAttemptId: null,
      unrelatedEntries: 'unknown',
      noLateWriter: 'proven',
    }),
  ],
  rollbackOfRunId: partialApply.run,
  finishedAt: '2026-12-26T10:20:00Z',
  latestEventSeq: 8,
});

// A rollback whose outcome nobody could tell, released by an owner on evidence that the marker is still there: the
// remove did not happen, so the create's marker must still be present and owned by the attempt it should have removed.
const lostRollbackIds = applyIds(0x90, '9');
const lostRollbackResolvedRun = run('rollback', lostRollbackIds, 'awaiting_input', {
  planOptions: { rollbackOfAttemptId: okApply.attempt },
  approval: reserved(lostRollbackIds),
  attempt: attempt('rollback', lostRollbackIds, {
    rollbackOfAttemptId: okApply.attempt,
    outcome: 'lost',
    uncertainty: 'effect',
    guard: {
      state: 'released',
      since: '2026-12-26T10:03:00Z',
      releasedAt: '2026-12-26T10:40:00Z',
    },
  }),
  observations: [
    observation(lostRollbackIds, {
      purpose: 'reconcile',
      observedAt: '2026-12-26T10:39:00Z',
      slot: 'present_owned',
      ownerAttemptId: okApply.attempt,
    }),
  ],
  resolution: {
    id: id(0x96),
    kind: 'proven_no_effect',
    attemptId: lostRollbackIds.attempt,
    evidenceId: lostRollbackIds.resolutionEvidence,
    observationId: lostRollbackIds.observation,
    resolvedBy: OWNER,
    resolvedAt: '2026-12-26T10:40:00Z',
    stepUp: true,
    evidence: {
      sender: 'accounted',
      queuedDelivery: 'accounted',
      receiver: 'accounted',
      noEffect: 'proven',
      noRemainingWriter: 'proven',
      slotOwnership: 'confirmed',
      slotRevision: 'confirmed',
    },
  },
  rollbackOfRunId: okApply.run,
  latestEventSeq: 9,
});

// The approval was reserved by its attempt and the owner revoked it before the receiver admitted anything. The
// revocation is pending first, then effective; only after that was nothing ever sent.
const reservedApply = applyIds(0xa0, '1');
const revocationPendingRun = run('apply', reservedApply, 'queued', {
  approval: reserved(reservedApply, {
    revocation: {
      state: 'pending',
      requestedAt: '2026-12-26T10:03:02Z',
      effectiveAt: null,
      receiverSeq: null,
      recordedEventSeq: null,
    },
  }),
  attempt: attempt('apply', reservedApply, {
    phase: 'reserved',
    guard: { state: 'held', since: '2026-12-26T10:03:00Z', releasedAt: null },
    dispatchedAt: null,
    resolvedAt: null,
  }),
  latestEventSeq: 5,
});
const revokedBeforeAdmissionRun = run('apply', reservedApply, 'failed', {
  approval: reserved(reservedApply, {
    state: 'revoked',
    revocation: {
      state: 'effective',
      requestedAt: '2026-12-26T10:03:02Z',
      effectiveAt: '2026-12-26T10:03:05Z',
      receiverSeq: 4,
      recordedEventSeq: 6,
    },
  }),
  attempt: attempt('apply', reservedApply, {
    outcome: 'failed',
    failure: 'definite_rejection',
    dispatchedAt: null,
    resolvedAt: '2026-12-26T10:03:06Z',
    guard: {
      state: 'released',
      since: '2026-12-26T10:03:00Z',
      releasedAt: '2026-12-26T10:03:06Z',
    },
  }),
  finishedAt: '2026-12-26T10:03:06Z',
  latestEventSeq: 7,
});

// A cancel that took effect before anything could be sent: the run is `cancelled` and the attempt record is kept.
const cancelledApply = applyIds(0xb0, '4');
const cancelledBeforeSendRun = run('apply', cancelledApply, 'cancelled', {
  approval: reserved(cancelledApply),
  attempt: attempt('apply', cancelledApply, {
    outcome: 'failed',
    failure: 'cancelled_before_send',
    dispatchedAt: null,
    resolvedAt: '2026-12-26T10:03:06Z',
    guard: {
      state: 'released',
      since: '2026-12-26T10:03:00Z',
      releasedAt: '2026-12-26T10:03:06Z',
    },
  }),
  cancelRequestedAt: '2026-12-26T10:03:02Z',
  finishedAt: '2026-12-26T10:03:06Z',
  latestEventSeq: 7,
});

const eventsOfLostRun: M4aEventPage = {
  events: [
    { seq: 1, at: '2026-12-26T10:00:00Z', type: 'run.created', data: { risk: 'high' } },
    { seq: 2, at: '2026-12-26T10:00:00Z', type: 'run.request_approval', data: {} },
    { seq: 3, at: '2026-12-26T10:02:00Z', type: 'run.approve', data: { step_up: true } },
    { seq: 4, at: '2026-12-26T10:03:00Z', type: 'm4a.attempt.reserved', data: { guard: 'held' } },
    { seq: 5, at: '2026-12-26T10:03:10Z', type: 'm4a.attempt.dispatched', data: {} },
    { seq: 6, at: '2026-12-26T10:03:20Z', type: 'run.cancel_requested', data: {} },
    {
      seq: 7,
      at: '2026-12-26T10:03:40Z',
      type: 'm4a.attempt.resolved',
      data: { outcome: 'lost', uncertainty: 'effect', guard: 'held', run_state: 'awaiting_input' },
    },
  ],
  nextAfter: 7,
  hasMore: false,
};

/** The message is the one of the server catalogue for the code: nothing a receiver printed can be in it. */
const error = (
  code: M4aError['error']['code'],
  details: M4aError['error']['details'],
): M4aError => ({
  error: { code, message: M4A_ERROR_MESSAGES[code], requestId: 'req-synthetic-0001', details },
});

export const M4A_FIXTURES = {
  requests: {
    create: { idempotencyKey: id(0x101) } satisfies CreateM4aRunRequest,
    rollback: {
      idempotencyKey: id(0x102),
      sourceAttemptId: okApply.attempt,
    } satisfies RequestM4aRollbackRequest,
    approve: {
      decision: 'approve',
      idempotencyKey: id(0x103),
      planHash: okApply.planHash,
      envelopeHash: okApply.envelopeHash,
    } satisfies M4aDecisionRequest,
    approveOwnRequest: {
      decision: 'approve',
      idempotencyKey: id(0x104),
      planHash: okRollback.planHash,
      envelopeHash: okRollback.envelopeHash,
      confirmSelfApproval: true,
    } satisfies M4aDecisionRequest,
    reject: {
      decision: 'reject',
      idempotencyKey: id(0x105),
      planHash: okApply.planHash,
    } satisfies M4aDecisionRequest,
    revoke: {
      decision: 'revoke',
      idempotencyKey: id(0x106),
      approvalId: okApply.approval,
    } satisfies M4aDecisionRequest,
    resolveNoEffect: {
      decision: 'resolve_no_effect',
      idempotencyKey: id(0x107),
      attemptId: resolvedApply.attempt,
      evidenceId: resolvedApply.resolutionEvidence,
    } satisfies M4aDecisionRequest,
  },
  runs: {
    awaitingApproval: awaitingApprovalRun,
    succeeded: succeededRun,
    /** The outcome is unknown: the guard stays, and a cancel, a retry or a mark-done does not change that. */
    lost: lostRun,
    /** Still `lost` and still shown so, but its guard was released by an owner on bound evidence of no effect. */
    lostResolved: lostResolvedRun,
    /** A lost rollback is released only if the create's marker is still there, owned by the attempt it should have removed. */
    lostRollbackResolved: lostRollbackResolvedRun,
    /** Reserved, then revoked: the revocation is only pending here, and the run still waits to be admitted. */
    revocationPending: revocationPendingRun,
    /** Reserved, then revoked before admission: the revocation is effective and nothing was sent. */
    revokedBeforeAdmission: revokedBeforeAdmissionRun,
    /** A cancel that took effect before a send was possible; the attempt record stays. */
    cancelledBeforeSend: cancelledBeforeSendRun,
    /** The approval was given, then the destination changed: it cannot be used, and nothing was sent. */
    staleApproval: staleApprovalRun,
    rolledBack: rolledBackRun,
    /** The writer is proven to have ended and the marker is gone, but unrelated entries could not be verified: not `rolled_back`. */
    rollbackPartial: rollbackPartialRun,
  },
  events: { lost: eventsOfLostRun },
  errors: {
    approvalStale: error('m4a_approval_stale', { staleReasons: ['plan_changed'] }),
    guardHeld: error('m4a_guard_held', { attemptId: lostApply.attempt, runId: lostApply.run }),
    commitUnknown: error('m4a_commit_unknown', { attemptId: okApply.attempt }),
    disabled: error('m4a_disabled', { reason: 'build_disabled' }),
    disarmed: error('m4a_disarmed', { reason: 'disarm_confirmed' }),
    disarmUnconfirmed: error('m4a_disarmed', { reason: 'disarm_unconfirmed' }),
    resolutionRefused: error('m4a_resolution_refused', {
      reason: 'evidence_insufficient',
      attemptId: lostApply.attempt,
    }),
    slotBlocked: error('m4a_slot_blocked', { reason: 'entry_present' }),
    admissionRefused: error('m4a_admission_refused', { reason: 'window_closed' }),
  },
} as const;
