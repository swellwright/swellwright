import { z } from 'zod';

import { M4A_APPROVAL_MAX_AGE_SECONDS } from './m4a.js';
import { DestinationRevisionSchema, FingerprintSchema } from './servers.js';

// The right to ONE send of the first enrollment of a clean server, without any sender (ADR 0061, block 2, package 2A).
//
// This file holds only what the foundation uses: the closed lists and the records of a plan, an approval and a recorded
// `READY`, the reasons the deadline arithmetic of `@swellwright/policy` refuses with, and the reasons the guard and the
// restore interlock refuse with. There is no route: nothing in this build opens a channel to a server, sends a `GO` or
// places a file, and nothing exposes these records over HTTP yet. They are not registered in the OpenAPI document.

/** The lifetime of the approval (decision C): the 15 minutes of ADR 0054, the same value the M4a admission uses. */
export const ENROLLMENT_APPROVAL_MAX_AGE_SECONDS = M4A_APPROVAL_MAX_AGE_SECONDS;

/** The `boot_id` of Linux: a lower-case UUID. */
export const ENROLLMENT_BOOT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/**
 * Why the deadline at `READY` is refused, in the order they are listed. A refusal lists every reason that applies once
 * the inputs can be read at all; the first four stop the computation by themselves.
 */
export const ENROLLMENT_DEADLINE_REFUSALS = [
  'time_unreadable',
  'clock_bound_unknown',
  'limits_invalid',
  'evidence_missing',
  'window_invalid',
  'boot_id_invalid',
  'uptime_invalid',
  'ready_not_after_approval',
  'approval_expired',
  'window_closed',
  'evidence_expired',
  'delta_not_positive',
  'overflow',
] as const;
export type EnrollmentDeadlineRefusal = (typeof ENROLLMENT_DEADLINE_REFUSALS)[number];

/** Why the time checks of the dispatch decision refuse, in the order they are listed. */
export const ENROLLMENT_DISPATCH_TIME_REFUSALS = [
  'deadline_invalid',
  'time_unreadable',
  'clock_bound_unknown',
  'overflow',
  'boot_changed',
  'clock_jump',
  'window_not_open',
  'approval_expired',
  'window_closed',
  'evidence_expired',
  'budget_exhausted',
] as const;
export type EnrollmentDispatchTimeRefusal = (typeof ENROLLMENT_DISPATCH_TIME_REFUSALS)[number];

/** Why the rule the program on the host keeps before every write refuses. */
export const ENROLLMENT_HOST_WRITE_REFUSALS = [
  'deadline_invalid',
  'uptime_invalid',
  'boot_changed',
  'deadline_reached',
] as const;
export type EnrollmentHostWriteRefusal = (typeof ENROLLMENT_HOST_WRITE_REFUSALS)[number];

/** Where the time a deadline ends comes from: the approval, the window or the freshness of the evidence. */
export const ENROLLMENT_EXPIRY_BOUNDS = ['approval', 'window', 'evidence'] as const;
/** What limits the time left after `READY`: the install limit of the policy, or the expiry minus the margin. */
export const ENROLLMENT_DELTA_BOUNDS = ['install_limit', 'expiry'] as const;

/** One UTC instant as the product writes it: `2026-12-28T10:00:00.000Z` (the form is checked by `m4aInstantMs`). */
const InstantSchema = z.iso.datetime();
const UptimeMsSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const ClockBoundSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/**
 * The three numbers of a version of the deadline policy. There is no default for any: they come from the plan, which
 * is hashed, so they cannot change after the approval.
 */
export const EnrollmentStagePolicySchema = z
  .object({
    version: z.number().int().min(1),
    installLimitMs: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    marginMs: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    evidenceMaxAgeMs: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export type EnrollmentStagePolicy = z.infer<typeof EnrollmentStagePolicySchema>;

/** One mandatory evidence of the plan and the bound on the error of the clock that observed it. */
export const EnrollmentStageEvidenceSchema = z
  .object({
    kind: z.enum(['preflight']),
    id: z.uuid(),
    observedAt: InstantSchema,
    clockUncertaintyMs: ClockBoundSchema,
  })
  .strict();
export type EnrollmentStageEvidence = z.infer<typeof EnrollmentStageEvidenceSchema>;

/** What the narrow read of the server before the plan showed (ADR 0061: identity of the installation, boot, parent). */
export const EnrollmentStageHostFactsSchema = z
  .object({
    installId: z.string().min(1).max(64),
    bootId: z.string().regex(ENROLLMENT_BOOT_ID_PATTERN),
    parent: z.string().min(1).max(200),
    filesystem: z.string().min(1).max(32),
    nameAbsent: z.literal(true),
  })
  .strict();
export type EnrollmentStageHostFacts = z.infer<typeof EnrollmentStageHostFactsSchema>;

/**
 * Everything a plan is made of; its SHA-256 over the canonical form is `planHash`. A plan is never changed: a changed
 * fact is a new plan.
 */
export const EnrollmentStagePlanBodySchema = z
  .object({
    serverId: z.uuid(),
    accessId: z.uuid(),
    destinationRevision: DestinationRevisionSchema,
    fingerprintSha256: FingerprintSchema,
    secretId: z.uuid(),
    secretRevision: z.number().int().min(1),
    preflightAttemptId: z.uuid(),
    artifactVersion: z.string().min(1).max(40),
    artifactSha256: z.string().regex(/^[0-9a-f]{64}$/u),
    window: z.object({ notBefore: InstantSchema, notAfter: InstantSchema }).strict(),
    evidence: z.array(EnrollmentStageEvidenceSchema).min(1).max(8),
    policy: EnrollmentStagePolicySchema,
    hostFacts: EnrollmentStageHostFactsSchema,
  })
  .strict();
export type EnrollmentStagePlanBody = z.infer<typeof EnrollmentStagePlanBodySchema>;

/** What the person says to approve: the plan they saw, an ID of their own choosing, and the self-approval spelled out. */
export const EnrollmentStageApproveRequestSchema = z
  .object({
    planId: z.uuid(),
    planHash: z.string().regex(/^[0-9a-f]{64}$/u),
    requestId: z.uuid(),
    confirmSelfApproval: z.literal(true),
  })
  .strict();
export type EnrollmentStageApproveRequest = z.infer<typeof EnrollmentStageApproveRequestSchema>;

/** What the receiver of the control plane took of the program's `READY`. */
export const EnrollmentStageReadyInputSchema = z
  .object({
    /** The challenge of the plan: the installation the program answers for must be the one the plan read (`hostFacts`). */
    installId: z.string().min(1).max(64),
    bootId: z.string().regex(ENROLLMENT_BOOT_ID_PATTERN),
    /** The lower bound of the uptime the program read before it wrote `READY`, in whole milliseconds. */
    uptimeMs: UptimeMsSchema,
    receivedAt: InstantSchema,
    clockUncertaintyMs: ClockBoundSchema,
  })
  .strict();
export type EnrollmentStageReadyInput = z.infer<typeof EnrollmentStageReadyInputSchema>;

/** The deadline fixed once at `READY`, as it is recorded; it is never replaced. */
export const EnrollmentStageDeadlineSchema = z
  .object({
    expiresAt: InstantSchema,
    expiryBound: z.enum(ENROLLMENT_EXPIRY_BOUNDS),
    deltaMs: z.number().int().min(1),
    deltaBound: z.enum(ENROLLMENT_DELTA_BOUNDS),
    bootDeadlineMs: z.number().int().min(1),
  })
  .strict();
export type EnrollmentStageDeadline = z.infer<typeof EnrollmentStageDeadlineSchema>;

/**
 * The body of the `ready` event: the reading, the deadline it gave, and the launch of the application that recorded it. The
 * `dispatch` of a launch other than that one is refused: a `READY` does not survive a restart and a new permission.
 */
export const EnrollmentStageReadyBodySchema = EnrollmentStageReadyInputSchema.extend({
  launchId: z.uuid(),
  deadline: EnrollmentStageDeadlineSchema,
}).strict();
export type EnrollmentStageReadyBody = z.infer<typeof EnrollmentStageReadyBodySchema>;

/**
 * The kinds of event of an attempt. `dispatch` and `abandon` are the one choice of the attempt (the database allows one
 * of them, once). `quarantine_resolution` is reserved for the release of a partial installation by ADR 0058: nothing in
 * this build writes it.
 */
export const ENROLLMENT_STAGE_EVENT_KINDS = [
  'decision',
  'ready',
  'dispatch',
  'abandon',
  'observation',
  'lost',
  'quarantine_resolution',
] as const;
export type EnrollmentStageEventKind = (typeof ENROLLMENT_STAGE_EVENT_KINDS)[number];

/**
 * Where an attempt is. `reserved`: the guard is held and the decision recorded. `ready`: the program answered and the
 * deadline is fixed. `dispatch_committed`: the one choice was made to send; whoever held the right is the only one that
 * may have sent. `refused_before_send`: the choice was to abandon, nothing was sent and the guard was released. `lost`:
 * a send may have happened and the outcome is not known; the guard stays.
 */
export const ENROLLMENT_STAGE_STATES = [
  'reserved',
  'ready',
  'dispatch_committed',
  'refused_before_send',
  'lost',
] as const;
export type EnrollmentStageState = (typeof ENROLLMENT_STAGE_STATES)[number];

/** Why the store refuses; each reason is a test. */
export const ENROLLMENT_STAGE_REFUSALS = [
  'plan_unknown',
  'plan_hash_mismatch',
  'plan_expired',
  'request_mismatch',
  'target_not_designated',
  'target_alias_conflict',
  'target_quarantined',
  'guard_held',
  'attempt_unknown',
  'attempt_not_ready',
  'attempt_has_choice',
  'ready_recorded',
  'deadline_refused',
  'interlock_disarmed',
  'ledger_failed',
  'ledger_not_ready',
  'designation_changed',
  'ready_other_launch',
  'outcome_unknown',
] as const;
export type EnrollmentStageRefusal = (typeof ENROLLMENT_STAGE_REFUSALS)[number];

/** Why the restore interlock is not armed, in the order they are decided. */
export const ENROLLMENT_INTERLOCK_REASONS = [
  'control_dir_missing',
  'control_dir_damaged',
  'control_dir_not_durable',
  'operator_dir_writable',
  'second_instance',
  'database_session_lost',
  'cluster_unreadable',
  'database_not_durable',
  'designation_missing',
  'designation_damaged',
  'ledger_uninitialised',
  'ledger_damaged',
  'slot_pin_mismatch',
  'ledger_database_mismatch',
  'ledger_failed',
  'permission_absent',
  'permission_damaged',
  'permission_other_launch',
  'permission_other_generation',
  'permission_other_cluster',
  'permission_other_designation',
] as const;
export type EnrollmentInterlockReason = (typeof ENROLLMENT_INTERLOCK_REASONS)[number];
