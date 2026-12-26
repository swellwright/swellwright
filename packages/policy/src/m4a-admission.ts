// The admission policy of M4a (ADR 0057, "Plan, authority, and intent"; ADR 0054, "Policy decisions").
//
// One pure function decides whether the one action of M4a may go on at a boundary, and why not. It reads no clock, no
// database and no network: every fact it needs is an argument, so the control plane (when it plans and just before it sends)
// and the receiver (when it admits) can ask the same question about facts each of them holds. It answers `allow`,
// `require_approval` or `block`, with every finding that applies (a stricter verdict does not hide the others) and, for a
// block, the error of the contract that a client is shown.
//
// What it decides is only what ADR 0057 maps onto three rules of ADR 0054, and the window:
//   - P-001: the action is in the catalogue (`lab.marker.create.v1`, `lab.marker.remove.v1`), high risk, and each effect
//     needs an approval of its own, given by an interactive owner with a fresh step-up, for this plan and this envelope,
//     not revoked (a revocation that is only pending changes nothing), a self-approval only when it was confirmed.
//   - P-002: the plan declares the inverse (or, for the inverse, its restoration post-check), the exclusions and the
//     independent check, and the scoped preimage is current: an empty slot for a create, the marker of the named create
//     attempt for a remove. A state that cannot be captured blocks.
//   - P-016: the exact target and its whole effect scope are verified members of the authorized lab set of the bound
//     revision: identity verified, the `sw-lab` tag where the target can carry one, every slot of the effect covered. An
//     alias, a tag or a lab mode alone is not membership.
//   - The window: the operation is admitted inside it and strictly before the earliest of the approval plus 15 minutes, the
//     end of the window and the expiry of the mandatory evidence, with a bounded clock (the bound widens each side).
//
// What it does not decide: whether this delivery was seen before, whether a revocation took its place in the receiver order
// first, whether the ledger is usable. Those are the receiver's (`@swellwright/steps`, its emulator) and the store's.

import {
  M4A_APPROVAL_MAX_AGE_SECONDS,
  M4A_STALE_REASONS,
  M4aBindingSchema,
  M4aPlanSchema,
  type M4A_LEDGER_FINDINGS,
  type M4A_SLOT_FINDINGS,
  type M4aBinding,
  type M4aErrorCode,
  type M4aErrorDetails,
  type M4aErrorReason,
  type M4aMode,
  type M4aPlan,
  type M4aStaleReason,
} from '@swellwright/contracts';

/** The version of these rules. A binding names the version it was admitted under; another version makes it stale. */
export const M4A_POLICY_VERSION = 1;

/**
 * Where the question is asked. `plan`: the server builds the plan or a person decides on it; an approval may not exist yet.
 * `dispatch`: the control plane is about to send, after the approval was reserved for the attempt. `admission`: the receiver
 * admits the operation; the guard of the control plane is not a fact it holds.
 */
export const M4A_POLICY_STAGES = ['plan', 'dispatch', 'admission'] as const;
export type M4aPolicyStage = (typeof M4A_POLICY_STAGES)[number];

export const M4A_POLICY_VERDICTS = ['allow', 'require_approval', 'block'] as const;
export type M4aPolicyVerdict = (typeof M4A_POLICY_VERDICTS)[number];

/** The rule a finding belongs to. `catalogue`, `mode`, `window`, `revision` and `guard` are ADR 0057's own conditions. */
export const M4A_POLICY_RULES = [
  'mode',
  'catalogue',
  'P-001',
  'P-002',
  'P-016',
  'revision',
  'window',
  'guard',
] as const;
export type M4aPolicyRule = (typeof M4A_POLICY_RULES)[number];

/** Every check this policy makes, by name, so a test or an audit entry can say which one refused. */
export const M4A_POLICY_CHECKS = [
  'build_disabled',
  'mode_mismatch',
  'plan_invalid',
  'binding_invalid',
  'action_not_in_catalogue',
  'risk_not_high',
  'inverse_missing',
  'post_check_missing',
  'exclusions_missing',
  'lab_set_changed',
  'lab_member_missing',
  'lab_member_mismatch',
  'lab_identity_unverified',
  'lab_tag_missing',
  'lab_scope_incomplete',
  'approval_required',
  'approval_missing',
  'approval_rejected',
  'approval_for_other_plan',
  'approval_for_other_envelope',
  'approver_not_interactive_owner',
  'step_up_missing',
  'self_approval_unconfirmed',
  'approval_revoked',
  'approval_not_yet_decided',
  'revision_changed',
  'generation_stale',
  'clock_unbounded',
  'window_not_open',
  'window_closed',
  'approval_too_old',
  'evidence_expired',
  'preimage_missing',
  'preimage_unknown',
  'entry_present',
  'expected_entry_missing',
  'entry_not_owned',
  'guard_held',
  'guard_not_reserved',
  'guard_unknown',
] as const;
export type M4aPolicyCheck = (typeof M4A_POLICY_CHECKS)[number];

type SlotFinding = (typeof M4A_SLOT_FINDINGS)[number];
type LedgerFinding = (typeof M4A_LEDGER_FINDINGS)[number];

/** A time as the boundary reads it, and how far its clock may be from true time. `null` is a clock with no known bound. */
export interface M4aTimeFact {
  /** Milliseconds since the epoch, on the clock of the boundary that asks. */
  readonly now: number;
  readonly uncertaintyMs: number | null;
}

/** The values that are current at the boundary, to compare with what the binding was admitted against. */
export interface M4aRevisionFacts {
  readonly planHash: string;
  readonly envelopeHash: string;
  readonly targetEpoch: number;
  readonly admissionGeneration: number;
  readonly hostPin: string;
  readonly accessRevision: number;
  readonly destinationRevision: number;
  readonly helperDigest: string;
}

/** What is known of the approval at the boundary. The state is the decision; a revocation is a separate fact. */
export interface M4aApprovalFact {
  readonly id: string;
  readonly decision: 'pending' | 'approved' | 'rejected';
  readonly planHash: string;
  readonly envelopeHash: string;
  /** On the clock of the control plane, which made the decision. */
  readonly decidedAt: string | null;
  readonly decidedBy: 'interactive_owner' | 'other' | null;
  readonly stepUp: boolean;
  readonly selfApproval: boolean;
  readonly selfApprovalConfirmed: boolean;
  /** `pending` is a request and leaves the approval granted; `effective` ends it. */
  readonly revocation: 'none' | 'pending' | 'effective';
}

/** One verified member of the authorized lab set: the target, its identity and what its effects may touch. */
export interface M4aLabMember {
  readonly targetAlias: string;
  readonly targetEpoch: number;
  readonly hostPin: string;
  readonly identity: 'verified' | 'unverified';
  /** `not_taggable` is a resource with no tag field: membership then rests on the verified identity alone. */
  readonly tag: 'sw-lab' | 'missing' | 'not_taggable';
  /** The slots the membership covers. */
  readonly scope: readonly string[];
}

export interface M4aLabSetFact {
  readonly revision: number;
  /** The membership of the target, or `null` when the set does not hold it. */
  readonly member: M4aLabMember | null;
}

/** The scoped state of the slot as the boundary captured it. */
export interface M4aSlotFact {
  readonly slot: SlotFinding;
  readonly ownerAttemptId: string | null;
  readonly ledger: LedgerFinding;
}

/** The product guard of the slot, as the control plane holds it. */
export type M4aGuardFact =
  { readonly state: 'free' } | { readonly state: 'held'; readonly attemptId: string };

interface CommonInput {
  readonly mode: M4aMode;
  readonly time: M4aTimeFact;
  readonly current: M4aRevisionFacts;
  readonly labSet: M4aLabSetFact;
  /** `null` when no scoped state could be captured. */
  readonly preimage: M4aSlotFact | null;
}

export interface M4aPlanStageInput extends CommonInput {
  readonly stage: 'plan';
  readonly plan: M4aPlan;
  readonly approval: M4aApprovalFact | null;
  readonly guard: M4aGuardFact;
}

export interface M4aDispatchStageInput extends CommonInput {
  readonly stage: 'dispatch';
  readonly plan: M4aPlan;
  readonly approval: M4aApprovalFact;
  readonly guard: M4aGuardFact;
}

export interface M4aAdmissionStageInput extends CommonInput {
  readonly stage: 'admission';
  /** The receiver is given the binding, not the plan: the plan-level declarations were checked before the send. */
  readonly binding: M4aBinding;
  /** The alias the receiver knows itself by. */
  readonly targetAlias: string;
  readonly approval: M4aApprovalFact;
}

export type M4aAdmissionInput = M4aPlanStageInput | M4aDispatchStageInput | M4aAdmissionStageInput;

export interface M4aPolicyFinding {
  readonly rule: M4aPolicyRule;
  readonly check: M4aPolicyCheck;
  readonly verdict: 'block' | 'require_approval';
  /** The code a client would be given for this finding alone. */
  readonly code: M4aErrorCode;
  readonly reason: M4aErrorReason | null;
  /** What it makes stale in an approval, if anything. */
  readonly staleReason: M4aStaleReason | null;
  /** The attempt a client should look up, for the codes that name one. */
  readonly attemptId: string | null;
}

export interface M4aPolicyError {
  readonly code: M4aErrorCode;
  readonly details: M4aErrorDetails;
}

export interface M4aPolicyDecision {
  readonly verdict: M4aPolicyVerdict;
  /** Every finding, in the order the checks run; empty exactly when the verdict is `allow`. */
  readonly findings: readonly M4aPolicyFinding[];
  /** What would make an approval stale, once each, in the order of the contract. */
  readonly staleReasons: readonly M4aStaleReason[];
  /** For a block, the error of the first blocking finding (a stale one lists every stale reason). Otherwise `null`. */
  readonly error: M4aPolicyError | null;
  /** The deadline of the approval in milliseconds, when an approval was decided and the binding is readable. */
  readonly validUntil: number | null;
}

/** `YYYY-MM-DDTHH:MM:SS[.fff]Z`: a UTC instant and nothing else. A local time or an offset is not read as one. */
const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/u;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

/**
 * The milliseconds of a UTC instant, or `NaN` for anything else: a time without a zone (which `Date.parse` reads in the
 * zone of the process), an offset, another format, or a date that does not exist. Every time the policy compares is read
 * through it, so the decision does not depend on where it runs.
 */
export function m4aInstantMs(value: unknown): number {
  if (typeof value !== 'string') {
    return Number.NaN;
  }
  const match = INSTANT.exec(value);
  if (match === null) {
    return Number.NaN;
  }
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const millis = Number((match[7] ?? '').padEnd(3, '0'));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = month === 2 && leap ? 29 : (DAYS_IN_MONTH[month - 1] ?? 0);
  if (year < 1970 || day < 1 || day > days || hour > 23 || minute > 59 || second > 59) {
    return Number.NaN;
  }
  return Date.UTC(year, month - 1, day, hour, minute, second, millis);
}

const ms = m4aInstantMs;
const valid = (value: number): boolean => Number.isFinite(value);

/**
 * The deadline of an approval decided at `decidedAt`: the earliest of the decision plus 15 minutes, the end of the window and
 * the expiry of the mandatory evidence. An admission must come strictly before it. Throws on anything but UTC instants.
 */
export function m4aApprovalDeadline(
  decidedAt: string,
  binding: Pick<M4aBinding, 'notAfter' | 'evidenceExpiresAt'>,
): number {
  const times = [ms(decidedAt), ms(binding.notAfter), ms(binding.evidenceExpiresAt)];
  if (!times.every(valid)) {
    throw new RangeError('An approval deadline is computed from UTC instants only.');
  }
  const [decided = Number.NaN, notAfter = Number.NaN, evidence = Number.NaN] = times;
  return Math.min(decided + M4A_APPROVAL_MAX_AGE_SECONDS * 1000, notAfter, evidence);
}

const finding = (
  rule: M4aPolicyRule,
  check: M4aPolicyCheck,
  code: M4aErrorCode,
  fields: {
    readonly reason?: M4aErrorReason;
    readonly staleReason?: M4aStaleReason;
    readonly attemptId?: string;
    readonly verdict?: 'block' | 'require_approval';
  } = {},
): M4aPolicyFinding => ({
  rule,
  check,
  verdict: fields.verdict ?? 'block',
  code,
  reason: fields.reason ?? null,
  staleReason: fields.staleReason ?? null,
  attemptId: fields.attemptId ?? null,
});

const refused = (reason: M4aErrorReason): { readonly reason: M4aErrorReason } => ({ reason });

/** The plan as the catalogue reads it: which field of the schema refused it says which rule it breaks. */
function catalogueFindings(plan: M4aPlan): M4aPolicyFinding[] {
  const parsed = M4aPlanSchema.safeParse(plan);
  if (parsed.success) {
    return [];
  }
  const found = new Map<M4aPolicyCheck, M4aPolicyFinding>();
  for (const issue of parsed.error.issues) {
    const field = String(issue.path[0] ?? '');
    const [rule, check]: readonly [M4aPolicyRule, M4aPolicyCheck] =
      field === 'inverse'
        ? ['P-002', 'inverse_missing']
        : field === 'verification'
          ? ['P-002', 'post_check_missing']
          : field === 'exclusions'
            ? ['P-002', 'exclusions_missing']
            : field === 'risk'
              ? ['P-001', 'risk_not_high']
              : ['action', 'workflowKey', 'direction', 'workflowVersion'].includes(field)
                ? ['catalogue', 'action_not_in_catalogue']
                : ['catalogue', 'plan_invalid'];
    if (!found.has(check)) {
      found.set(check, finding(rule, check, 'm4a_unsupported_action'));
    }
  }
  return [...found.values()];
}

function labSetFindings(
  binding: M4aBinding,
  targetAlias: string,
  labSet: M4aLabSetFact,
): M4aPolicyFinding[] {
  const out: M4aPolicyFinding[] = [];
  if (labSet.revision !== binding.labSetRevision) {
    out.push(
      finding('P-016', 'lab_set_changed', 'm4a_approval_stale', {
        staleReason: 'lab_set_changed',
      }),
    );
  }
  const member = labSet.member;
  const noAuthority = refused('authority_unavailable');
  if (member === null) {
    out.push(finding('P-016', 'lab_member_missing', 'm4a_admission_refused', noAuthority));
    return out;
  }
  if (
    member.targetAlias !== targetAlias ||
    member.targetEpoch !== binding.targetEpoch ||
    member.hostPin !== binding.hostPin
  ) {
    out.push(finding('P-016', 'lab_member_mismatch', 'm4a_admission_refused', noAuthority));
  }
  if (member.identity !== 'verified') {
    out.push(finding('P-016', 'lab_identity_unverified', 'm4a_admission_refused', noAuthority));
  }
  if (member.tag !== 'sw-lab' && member.tag !== 'not_taggable') {
    out.push(finding('P-016', 'lab_tag_missing', 'm4a_admission_refused', noAuthority));
  }
  if (!member.scope.includes(binding.slot)) {
    out.push(finding('P-016', 'lab_scope_incomplete', 'm4a_admission_refused', noAuthority));
  }
  return out;
}

function approvalFindings(
  stage: M4aPolicyStage,
  binding: M4aBinding,
  approval: M4aApprovalFact | null,
): M4aPolicyFinding[] {
  const noAuthority = refused('authority_unavailable');
  if (approval === null || approval.decision === 'pending') {
    // At the plan the run waits for a person; anywhere later a missing decision is a block.
    return stage === 'plan'
      ? [
          finding('P-001', 'approval_required', 'm4a_admission_refused', {
            ...noAuthority,
            verdict: 'require_approval',
          }),
        ]
      : [finding('P-001', 'approval_missing', 'm4a_admission_refused', noAuthority)];
  }
  if (approval.decision === 'rejected') {
    return [finding('P-001', 'approval_rejected', 'm4a_admission_refused', noAuthority)];
  }
  // The fact as it arrives, not as its type says it must be: a value the policy does not name grants nothing.
  const raw: {
    readonly decision?: unknown;
    readonly stepUp?: unknown;
    readonly selfApproval?: unknown;
    readonly selfApprovalConfirmed?: unknown;
  } = approval;
  if (raw.decision !== 'approved') {
    // A decision this policy does not name grants nothing.
    return [finding('P-001', 'approval_missing', 'm4a_admission_refused', noAuthority)];
  }
  const out: M4aPolicyFinding[] = [];
  if (!valid(ms(approval.decidedAt))) {
    out.push(finding('P-001', 'approval_missing', 'm4a_admission_refused', noAuthority));
  }
  if (approval.planHash !== binding.planHash) {
    out.push(
      finding('P-001', 'approval_for_other_plan', 'm4a_approval_stale', {
        staleReason: 'plan_changed',
      }),
    );
  }
  if (approval.envelopeHash !== binding.envelopeHash) {
    out.push(
      finding('P-001', 'approval_for_other_envelope', 'm4a_approval_stale', {
        staleReason: 'envelope_changed',
      }),
    );
  }
  if (approval.decidedBy !== 'interactive_owner') {
    out.push(
      finding('P-001', 'approver_not_interactive_owner', 'm4a_admission_refused', noAuthority),
    );
  }
  if (raw.stepUp !== true) {
    out.push(finding('P-001', 'step_up_missing', 'm4a_admission_refused', noAuthority));
  }
  if (raw.selfApproval !== false && raw.selfApprovalConfirmed !== true) {
    out.push(finding('P-001', 'self_approval_unconfirmed', 'm4a_admission_refused', noAuthority));
  }
  // Only `none` and a request that has not taken effect (`pending`) leave it granted; anything else ends it.
  if (approval.revocation !== 'none' && approval.revocation !== 'pending') {
    out.push(finding('P-001', 'approval_revoked', 'm4a_admission_refused', noAuthority));
  }
  return out;
}

function revisionFindings(
  stage: M4aPolicyStage,
  binding: M4aBinding,
  current: M4aRevisionFacts,
): M4aPolicyFinding[] {
  const compared: readonly (readonly [boolean, M4aStaleReason])[] = [
    [binding.planHash === current.planHash, 'plan_changed'],
    [binding.envelopeHash === current.envelopeHash, 'envelope_changed'],
    [binding.targetEpoch === current.targetEpoch, 'target_epoch_changed'],
    [binding.hostPin === current.hostPin, 'host_pin_changed'],
    [binding.accessRevision === current.accessRevision, 'access_revision_changed'],
    [binding.destinationRevision === current.destinationRevision, 'destination_revision_changed'],
    [binding.helperDigest === current.helperDigest, 'helper_digest_changed'],
    [binding.policyVersion === M4A_POLICY_VERSION, 'policy_version_changed'],
  ];
  const out = compared
    .filter(([same]) => !same)
    .map(([, reason]) =>
      finding('revision', 'revision_changed', 'm4a_approval_stale', { staleReason: reason }),
    );
  if (binding.admissionGeneration !== current.admissionGeneration) {
    // The receiver refuses an older generation as its own condition; before the send it makes the approval stale.
    out.push(
      stage === 'admission'
        ? finding('revision', 'generation_stale', 'm4a_admission_refused', {
            reason: 'generation_stale',
            staleReason: 'admission_generation_changed',
          })
        : finding('revision', 'generation_stale', 'm4a_approval_stale', {
            staleReason: 'admission_generation_changed',
          }),
    );
  }
  return out;
}

function windowFindings(
  stage: M4aPolicyStage,
  binding: M4aBinding,
  approval: M4aApprovalFact | null,
  time: M4aTimeFact,
): M4aPolicyFinding[] {
  const { now, uncertaintyMs } = time;
  if (
    uncertaintyMs === null ||
    !Number.isFinite(uncertaintyMs) ||
    uncertaintyMs < 0 ||
    !Number.isFinite(now)
  ) {
    return [
      finding(
        'window',
        'clock_unbounded',
        'm4a_admission_refused',
        refused('authority_unavailable'),
      ),
    ];
  }
  // The bound of the clock widens each side: the earliest the time can be is `now - u`, the latest `now + u`.
  const earliest = now - uncertaintyMs;
  const latest = now + uncertaintyMs;
  const out: M4aPolicyFinding[] = [];
  const notBefore = ms(binding.notBefore);
  const notAfter = ms(binding.notAfter);
  const evidence = ms(binding.evidenceExpiresAt);
  if (![notBefore, notAfter, evidence].every(valid)) {
    // A window that cannot be read is no window: nothing is inside it.
    return [finding('catalogue', 'binding_invalid', 'm4a_unsupported_action')];
  }
  // At the plan the window may still be ahead; a send or an admission needs it open.
  if (stage !== 'plan' && earliest < notBefore) {
    out.push(
      finding('window', 'window_not_open', 'm4a_admission_refused', refused('window_closed')),
    );
  }
  const late = (
    check: M4aPolicyCheck,
    reason: M4aErrorReason,
    staleReason: M4aStaleReason,
  ): M4aPolicyFinding =>
    stage === 'plan'
      ? finding('window', check, 'm4a_approval_stale', { staleReason })
      : finding('window', check, 'm4a_admission_refused', { reason, staleReason });
  if (latest >= notAfter) {
    out.push(late('window_closed', 'window_closed', 'window_closed'));
  }
  const decided = approval?.decision === 'approved' ? approval.decidedAt : null;
  if (decided !== null) {
    const decidedAt = ms(decided);
    // An unreadable time is `approval_missing` above.
    if (valid(decidedAt)) {
      if (latest >= decidedAt + M4A_APPROVAL_MAX_AGE_SECONDS * 1000) {
        out.push(late('approval_too_old', 'approval_too_old', 'approval_age_exceeded'));
      }
      // A send or an admission needs a decision that has happened beyond doubt on this clock (at the plan nothing is
      // sent on it yet).
      if (stage !== 'plan' && earliest < decidedAt) {
        out.push(
          finding(
            'P-001',
            'approval_not_yet_decided',
            'm4a_admission_refused',
            refused('authority_unavailable'),
          ),
        );
      }
    }
  }
  if (latest >= evidence) {
    out.push(late('evidence_expired', 'evidence_expired', 'evidence_expired'));
  }
  return out;
}

function preimageFindings(binding: M4aBinding, preimage: M4aSlotFact | null): M4aPolicyFinding[] {
  const unusable = refused('ledger_unavailable');
  if (preimage === null) {
    return [finding('P-002', 'preimage_missing', 'm4a_admission_refused', unusable)];
  }
  if (preimage.ledger !== 'consistent' || preimage.slot === 'unknown') {
    return [finding('P-002', 'preimage_unknown', 'm4a_admission_refused', unusable)];
  }
  if (binding.direction === 'apply') {
    // Any entry blocks a create, the marker of this very attempt too: matching bytes are never adopted.
    return preimage.slot === 'absent'
      ? []
      : [finding('P-002', 'entry_present', 'm4a_slot_blocked', refused('entry_present'))];
  }
  if (preimage.slot === 'absent') {
    return [
      finding('P-002', 'expected_entry_missing', 'm4a_slot_blocked', refused('entry_unexpected')),
    ];
  }
  if (
    preimage.slot !== 'present_owned' ||
    preimage.ownerAttemptId !== binding.rollbackOfAttemptId
  ) {
    return [finding('P-002', 'entry_not_owned', 'm4a_slot_blocked', refused('entry_unexpected'))];
  }
  return [];
}

/** A canonical (lower-case) UUID: the only form an identifier is compared in. */
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/**
 * The guard as the policy names it: `free` or `held` by a canonical attempt. Any other value, however it came to be, is
 * read as unknown and blocks, at the plan and at the send.
 */
function guardFindings(
  stage: 'plan' | 'dispatch',
  binding: M4aBinding,
  guard: M4aGuardFact,
): M4aPolicyFinding[] {
  const unknown = finding('guard', 'guard_unknown', 'm4a_commit_unknown', {
    attemptId: binding.attemptId,
  });
  const fact: { readonly state?: unknown; readonly attemptId?: unknown } = guard;
  if (fact.state === 'free') {
    // Nothing durable says this attempt holds the slot: a reservation that did not commit grants no send.
    return stage === 'plan'
      ? []
      : [
          finding('guard', 'guard_not_reserved', 'm4a_commit_unknown', {
            attemptId: binding.attemptId,
          }),
        ];
  }
  if (
    fact.state !== 'held' ||
    typeof fact.attemptId !== 'string' ||
    !CANONICAL_UUID.test(fact.attemptId)
  ) {
    return [unknown];
  }
  if (stage === 'dispatch' && fact.attemptId === binding.attemptId) {
    return [];
  }
  return [finding('guard', 'guard_held', 'm4a_guard_held', { attemptId: fact.attemptId })];
}

const STALE_ORDER = new Map(M4A_STALE_REASONS.map((reason, index) => [reason, index]));

function decide(
  findings: readonly M4aPolicyFinding[],
  validUntil: number | null,
): M4aPolicyDecision {
  const staleReasons = [
    ...new Set(findings.flatMap((item) => (item.staleReason === null ? [] : [item.staleReason]))),
  ].sort((a, b) => (STALE_ORDER.get(a) ?? 0) - (STALE_ORDER.get(b) ?? 0));
  const first = findings.find((item) => item.verdict === 'block');
  const verdict: M4aPolicyVerdict =
    first !== undefined ? 'block' : findings.length > 0 ? 'require_approval' : 'allow';
  let error: M4aPolicyError | null = null;
  if (first !== undefined) {
    const details: {
      reason?: M4aErrorReason;
      staleReasons?: M4aStaleReason[];
      attemptId?: string;
    } = {};
    if (first.reason !== null) {
      details.reason = first.reason;
    }
    if (first.code === 'm4a_approval_stale') {
      details.staleReasons = staleReasons;
    }
    if (first.attemptId !== null) {
      details.attemptId = first.attemptId;
    }
    error = { code: first.code, details };
  }
  return { verdict, findings, staleReasons, error, validUntil };
}

/**
 * Decides whether the M4a action may go on at this boundary. Pure: the same input gives the same decision, and nothing is
 * read or written. A block is never overridden by an approval: every check runs whatever the approval says.
 */
export function evaluateM4aAdmission(input: M4aAdmissionInput): M4aPolicyDecision {
  const findings: M4aPolicyFinding[] = [];
  // `emulator` is the only mode that may act; `disabled` and anything that is not a mode refuse.
  if (input.mode !== 'emulator') {
    findings.push(finding('mode', 'build_disabled', 'm4a_disabled', refused('build_disabled')));
  }

  let binding: M4aBinding;
  let targetAlias: string;
  if (input.stage === 'admission') {
    const parsed = M4aBindingSchema.safeParse(input.binding);
    if (!parsed.success) {
      findings.push(finding('catalogue', 'binding_invalid', 'm4a_unsupported_action'));
      return decide(findings, null);
    }
    // The values as given are compared below, not what the schema made of them.
    binding = input.binding;
    targetAlias = input.targetAlias;
  } else {
    const catalogue = catalogueFindings(input.plan);
    if (catalogue.length > 0) {
      findings.push(...catalogue);
      return decide(findings, null);
    }
    if (input.plan.mode !== input.mode) {
      findings.push(finding('mode', 'mode_mismatch', 'm4a_unsupported_action'));
    }
    binding = input.plan.binding;
    targetAlias = input.plan.targetAlias;
  }
  // Identifiers are compared as strings, so only their canonical form is read: the same UUID in other letters would be
  // another key everywhere it is looked up.
  const ids = [binding.runId, binding.attemptId, binding.evidenceId, binding.rollbackOfAttemptId];
  if (!ids.every((value) => value === null || CANONICAL_UUID.test(value))) {
    findings.push(finding('catalogue', 'binding_invalid', 'm4a_unsupported_action'));
    return decide(findings, null);
  }

  findings.push(...labSetFindings(binding, targetAlias, input.labSet));
  findings.push(...approvalFindings(input.stage, binding, input.approval));
  findings.push(...revisionFindings(input.stage, binding, input.current));
  findings.push(...windowFindings(input.stage, binding, input.approval, input.time));
  findings.push(...preimageFindings(binding, input.preimage));
  if (input.stage !== 'admission') {
    findings.push(...guardFindings(input.stage, binding, input.guard));
  }

  const decidedAt = input.approval?.decidedAt ?? null;
  const readable =
    decidedAt !== null &&
    [decidedAt, binding.notAfter, binding.evidenceExpiresAt].every((value) => valid(ms(value)));
  const validUntil =
    input.approval?.decision === 'approved' && readable
      ? m4aApprovalDeadline(decidedAt, binding)
      : null;
  return decide(findings, validUntil);
}
