/**
 * The M4a screen (apps/web/src/m4a). It only reads a saved run. The groups that are keyed by a closed list of the
 * contract (`state`, `outcome`, `slotFinding`, ...) must hold every member of that list: a test in apps/web checks it.
 * No text here says "delivered", "configured" or "unblocked": a claim is not an admission, an unknown outcome is not a
 * success, and a released guard does not turn a lost attempt into anything else (ADR 0057).
 */
export const m4a = {
  signInAgain: 'Sign in again to continue.',
  readForbidden: 'Your role may not read M4a runs.',

  header: {
    title: 'M4a lab marker',
    description:
      'One reversible action on a disposable lab target. This screen only reads saved runs.',
  },

  banner: {
    disabledTitle: 'Execution is disabled in this build',
    disabledText:
      'This screen reads saved runs. It cannot ask for, approve, reject, revoke or resolve anything, and it sends no write request.',
    emulatorTitle: 'Emulator — no host contacted',
    emulatorText:
      'This run was planned for the test emulator of the receiver. Nothing on this screen says anything about a real server.',
  },

  open: {
    title: 'Open a run',
    subtitle:
      'Enter the ID of a saved run. This screen has no list of runs, so it cannot tell whether any exist.',
    label: 'Run ID',
    button: 'Open run',
    invalid: 'This is not a run ID. Use 36 characters: digits, letters a–f and hyphens.',
  },

  load: {
    failedTitle: 'The run could not be loaded',
    notFoundTitle: 'Run not found',
    notFound: 'No run with this ID can be read. It may not exist, or it may not be an M4a run.',
    forbiddenTitle: 'Not allowed',
    stale: 'The last refresh failed. What is shown may be out of date.',
    invalidFeed: 'The server answered with data that does not fit the contract. It was not used.',
    timeout: 'The server did not answer in time.',
  },

  /** The one statement at the top of a run. Keyed by `HeadlineKey` of the model. */
  headline: {
    planned: 'Planned. No approval has been requested yet.',
    awaitingApproval: 'Waiting for an approval. Nothing has been sent.',
    approvalStale:
      'The approval is out of date and cannot be used. Nothing was sent under it; a new request needs a new decision.',
    approvalRejected: 'The approval was rejected by a person. Nothing was sent.',
    approvalRevoked: 'The approval was revoked. No new send can be admitted under it.',
    queued: 'Approved and queued. Nothing has been sent yet.',
    reserved: 'The approval is reserved for an attempt. Nothing is known to have been sent.',
    dispatched:
      'A send became possible. The receiver has not confirmed that it admitted the operation.',
    applySucceeded: 'Creation of the marker is confirmed by a fresh observation.',
    rollbackVerified: 'Removal of the marker is confirmed by a fresh observation.',
    rollbackPartial:
      'The rollback is only partly confirmed. The conditions that are not confirmed are listed below.',
    failedRejected: 'The attempt failed: it was refused before it could have any effect.',
    failedAccounted: 'The attempt failed. Everything it did is accounted for.',
    cancelledBeforeSend: 'Cancelled before anything could be sent.',
    runCancelled: 'The run was cancelled. Nothing was sent.',
    lostHeld: 'The outcome of the attempt is unknown. The slot stays blocked.',
    lostReleased:
      'The outcome is still recorded as lost. An owner released the block on evidence that the attempt had no effect. This is not a success, and it does not let the run continue.',
    stateOnly: 'The run is {{state}}. The facts are below.',
  },

  /** Notes that are true next to the headline. Keyed by `NoticeKey` of the model. */
  notice: {
    cancelRequested:
      'A cancel was requested. It is only a request: it does not show that anything stopped, and it does not change a lost outcome.',
    revocationPending: 'A revocation was asked for. It is not confirmed as in effect.',
    revocationEffective:
      'The revocation took effect. It forbids any new admission; it does not undo an operation that was already admitted, and it does not release the slot.',
    guardHeld:
      'The slot is blocked until an owner resolves the attempt on evidence. Waiting, cancelling or restarting does not release it.',
    rollbackFollows: 'A rollback run is linked to this run.',
    rollbackOf:
      'This run is linked to a source run. Nothing here shows that the source run was changed.',
  },

  state: {
    planned: 'Planned',
    awaiting_approval: 'Waiting for approval',
    queued: 'Queued',
    running: 'Running',
    paused: 'Paused',
    awaiting_input: 'Waiting for a person',
    succeeded: 'Succeeded',
    failed: 'Failed',
    cancelled: 'Cancelled',
    rollback_requested: 'Rollback requested',
    rolling_back: 'Rolling back',
    rolled_back: 'Rolled back',
    rollback_partial: 'Rollback only partly confirmed',
  },

  direction: {
    apply: 'Create',
    rollback: 'Remove (rollback)',
  },

  action: {
    create: 'Create the lab marker',
    remove: 'Remove the lab marker',
  },

  mode: {
    disabled: 'Disabled',
    emulator: 'Emulator',
  },

  expectation: {
    marker_absent: 'The slot is empty',
    marker_owned_by_attempt: 'The slot holds the marker of the create attempt',
  },

  verification: {
    fresh_observation_marker_owned: 'A fresh observation shows the marker, owned by this attempt',
    fresh_observation_marker_absent: 'A fresh observation shows the slot empty',
  },

  exclusion: {
    receiver_ledger: 'The receiver ledger',
    tombstones: 'Tombstones of consumed attempts',
    audit_history: 'The audit history',
  },

  approvalState: {
    pending: 'Waiting for a decision',
    approved: 'Approved',
    rejected: 'Rejected',
    revoked: 'Revoked',
    stale: 'Out of date',
  },

  staleReason: {
    plan_changed: 'The plan changed',
    envelope_changed: 'The admission envelope changed',
    target_epoch_changed: 'The installation of the target changed',
    admission_generation_changed: 'The receiver admission generation changed',
    lab_set_changed: 'The lab set changed',
    host_pin_changed: 'The pinned host key changed',
    access_revision_changed: 'The access changed',
    destination_revision_changed: 'The destination changed',
    helper_digest_changed: 'The helper changed',
    policy_version_changed: 'The policy changed',
    approval_age_exceeded: 'The approval is older than 15 minutes',
    window_closed: 'The window is closed',
    evidence_expired: 'The evidence expired',
  },

  revocation: {
    pending: 'Asked for; not confirmed as in effect',
    effective: 'In effect',
  },

  phase: {
    reserved: 'Reserved: nothing is known to have been sent',
    dispatched: 'A send became possible',
    resolved: 'Outcome recorded',
  },

  outcome: {
    succeeded: 'Succeeded, confirmed by an observation',
    failed: 'Failed',
    lost: 'Lost: the outcome is unknown',
    rolled_back: 'Rolled back, confirmed by an observation',
    rollback_partial: 'Rollback only partly confirmed',
  },

  failure: {
    definite_rejection: 'Refused before any possible effect',
    terminal_accounted: 'Ended, and everything it did is accounted for',
    cancelled_before_send: 'Cancelled before a send was possible',
  },

  uncertainty: {
    send: 'Whether a send happened is unknown',
    admission: 'Whether the receiver admitted it is unknown',
    effect: 'Whether it had an effect is unknown',
    writer_termination: 'Whether the writer has ended is unknown',
  },

  unverified: {
    slot_absent: 'That the slot is empty',
    unrelated_entries_unchanged: 'That unrelated entries are unchanged',
    guard_retained: 'That the guard is retained',
  },

  guardState: {
    held: 'Held: the slot is blocked',
    released: 'Released',
  },

  purpose: {
    verify_apply: 'Verify the creation',
    verify_rollback: 'Verify the removal',
    reconcile: 'Reconcile an unknown outcome',
    inspect: 'Look at the slot',
  },

  slotFinding: {
    absent: 'Empty',
    present_owned: 'Holds the marker of the attempt',
    present_foreign: 'Holds an entry of someone else',
    unknown: 'Unknown',
  },

  unrelated: {
    unchanged: 'Unchanged',
    changed: 'Changed',
    unknown: 'Unknown',
  },

  lateWriter: {
    proven: 'Proven that no late writer remains',
    not_proven: 'Not proven',
  },

  ledgerFinding: {
    consistent: 'Consistent',
    missing: 'Missing',
    restored: 'Restored',
    inconsistent: 'Inconsistent',
    unreadable: 'Unreadable',
  },

  resolutionKind: {
    proven_no_effect: 'Proven to have had no effect',
  },

  evidenceItem: {
    sender: 'Sender',
    queuedDelivery: 'Queued delivery',
    receiver: 'Receiver',
    noEffect: 'No effect',
    noRemainingWriter: 'No remaining writer',
    slotOwnership: 'Slot ownership',
    slotRevision: 'Slot revision',
  },

  evidenceValue: {
    accounted: 'Accounted for',
    proven: 'Proven',
    confirmed: 'Confirmed',
  },

  yesNo: {
    yes: 'Yes',
    no: 'No',
  },

  eventType: {
    runCreated: 'Run created',
    runRequestApproval: 'Approval requested',
    runApprove: 'Approved',
    runReject: 'Rejected',
    runCancelRequested: 'Cancel requested',
    approvalRevocation: 'Revocation',
    attemptReserved: 'Approval reserved for an attempt',
    attemptDispatched: 'A send became possible',
    attemptResolved: 'Outcome recorded',
    observationRecorded: 'Observation recorded',
    resolutionRecorded: 'Slot guard released',
  },

  eventField: {
    risk: 'Risk',
    stepUp: 'Step-up',
    revocation: 'Revocation',
    guard: 'Guard',
    outcome: 'Outcome',
    uncertainty: 'Uncertain',
    failure: 'Failure',
    runState: 'Run state',
    purpose: 'Purpose',
    slot: 'Slot',
    lateWriter: 'Late writer',
    ledger: 'Ledger',
    resolution: 'Guard release',
  },

  risk: {
    high: 'High',
  },

  plan: {
    title: 'Plan',
    subtitle: 'What the server planned and what a person approves.',
    mode: 'Mode',
    target: 'Target',
    action: 'Action',
    direction: 'Direction',
    risk: 'Risk',
    expectation: 'Expects',
    verification: 'Checked by',
    inverse: 'Inverse action',
    none: 'None: this plan is itself the inverse action',
    exclusions: 'Left alone on purpose',
    planHash: 'Plan hash',
    envelopeHash: 'Envelope hash',
    window: 'Window',
    evidenceUntil: 'Evidence valid until',
  },

  approval: {
    title: 'Approval',
    subtitle:
      'The decision of a person. A revocation that is only asked for is not confirmed as in effect.',
    none: 'No approval has been requested yet.',
    state: 'State',
    staleReasons: 'Why it is out of date',
    requestedBy: 'Requested by',
    requestedAt: 'Requested at',
    decidedBy: 'Decided by',
    decidedAt: 'Decided at',
    selfApproval: 'Self-approval',
    selfApprovalYes: 'Yes: the person who decided is the one who asked',
    stepUp: 'Fresh step-up verified',
    validUntil: 'Valid until',
    reservedAt: 'Reserved for an attempt at',
    revocation: 'Revocation',
    revocationRequestedAt: 'Revocation requested at',
    revocationEffectiveAt: 'Revocation in effect at (receiver clock)',
    revocationSeq: 'Place in the receiver order',
  },

  attempt: {
    title: 'Attempt and slot guard',
    subtitle: 'The one attempt of the run. Its outcome is recorded once and never rewritten.',
    none: 'No attempt yet: the approval has not been reserved.',
    id: 'Attempt',
    phase: 'Phase',
    outcome: 'Outcome',
    failure: 'Kind of failure',
    uncertainty: 'What is unknown',
    unverified: 'Conditions not confirmed',
    guard: 'Slot guard',
    guardSince: 'Guard held since',
    guardReleasedAt: 'Guard released at',
    reservedAt: 'Reserved at',
    sendPossibleAt: 'A send became possible at',
    admission: 'Admission by the receiver',
    admissionRecorded: 'Recorded at {{at}} (receiver clock), place {{seq}} in the receiver order',
    admissionNotConfirmed: 'Not confirmed',
    admissionNotSent: 'Nothing was sent',
    resolvedAt: 'Outcome recorded at',
    verifiedBy: 'Confirmed by observation',
    rollbackOf: 'Linked source attempt',
  },

  observations: {
    title: 'Observations',
    subtitle:
      'Separate read-only looks at the slot, oldest first. A finding that is not conclusive proves nothing.',
    none: 'No observation has been recorded.',
    purpose: 'Purpose',
    observedAt: 'Observed at',
    slot: 'Slot',
    owner: 'Marker made by attempt',
    unrelated: 'Unrelated entries',
    lateWriter: 'Late writer',
    ledger: 'Receiver ledger',
    ofAttempt: 'Of attempt',
    confirmsOutcome: 'Confirms the outcome of the attempt',
    usedAsEvidence: 'Evidence for the release of the guard',
    notConclusive: 'Not conclusive',
  },

  resolution: {
    title: 'Release of the slot guard',
    subtitle:
      'An owner released the guard on evidence that the server holds. The attempt stays lost.',
    kind: 'Decision',
    by: 'Released by',
    at: 'Released at',
    evidenceId: 'Evidence record',
    observation: 'Observation it rests on',
    items: 'What was established',
  },

  links: {
    title: 'Linked runs',
    rollbackOf: 'Linked source run',
    rollbackRun: 'Linked rollback run',
    open: 'Open this run',
  },

  actions: {
    title: 'Actions',
    subtitle: 'Shown so that the next step is visible. Every one of them is off in this build.',
    reason:
      'Not available in this build: execution is disabled, and this screen sends no write request.',
    evidenceReference:
      'Resolving also needs a reference to evidence that the server prepared. Reading a run does not give one.',
    requestCreate: 'Request creation',
    requestRollback: 'Request rollback',
    approve: 'Approve',
    reject: 'Reject',
    revoke: 'Revoke the approval',
    resolveNoEffect: 'Resolve as no effect',
  },

  events: {
    title: 'Events',
    subtitle:
      'The public events of the run, oldest first. They are a log; the state above comes from the run itself.',
    none: 'No events yet.',
    seq: 'No. {{seq}}',
  },

  field: {
    id: 'ID',
    state: 'Run state',
    direction: 'Direction',
    requestedBy: 'Requested by',
    createdAt: 'Created at',
    finishedAt: 'Finished at',
    cancelRequestedAt: 'Cancel requested at',
  },
} as const;
