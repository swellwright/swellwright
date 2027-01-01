// The deadline of the first enrollment of a clean host (ADR 0058 steps 3 to 5; ADR 0061, block 2, package 2A).
//
// Three pure functions, one per moment, each reading only its arguments (no clock, no database, no network):
//   - at `READY`, `computeEnrollmentDeadline` fixes the deadline once:
//       E      = min(C.decidedAt - uC + 15 min, window end, every observedAt - uE + evidence lifetime)
//       delta  = min(installLimit, E - (T_ready + u) - margin)
//       Dboot  = U0 + delta                                                                (uptime of that boot)
//     Every `u` is the declared bound on the absolute error of the control plane's clock at that reading (decision C,
//     each evidence observation, `T_ready`). Each anchor of `E` is taken at the earliest its true time can be and
//     `T_ready` at the latest, so a correction of the clock between two readings cannot stretch the 15 minutes or the
//     lifetime of evidence. The formula of ADR 0058 is `E - T_ready - margin`; this only makes delta smaller;
//   - at the dispatch decision, `checkEnrollmentDispatchTime` computes the deadline again from its immutable inputs and
//     refuses unless it is exactly the recorded one (the recorded deadline is never replaced); then the window has
//     opened (`now - u >= window start`), `E` has not come (`now + u < E`, each of its three bounds by name), the
//     budget since `T_ready` is not spent, the channel is of the same boot, and the clock did not jump outside its
//     confirmed bound between `READY` and now;
//   - on the host, before every write, `checkEnrollmentHostWrite` is the rule the program keeps: the same `boot_id`
//     and an upper bound of the uptime strictly below `Dboot`. The wall clock of the host is never read.
//
// Every value is an integer number of milliseconds. A value that is not a non-negative safe integer refuses, a sum
// that leaves the safe integers refuses (`overflow`), and every comparison is taken in the direction that refuses:
// equality with a deadline refuses, an unknown clock bound refuses, a margin or a delta that is not positive refuses.
// Each refusal has its own reason from the closed lists of the contract. Nothing here has a default for the install
// limit, the margin or the evidence lifetime: they come from the version of the policy that the plan names. What this
// does not do: it does not close the pause after the last check (ADR 0054), and it cannot know how fast the host's
// uptime runs.

import {
  ENROLLMENT_APPROVAL_MAX_AGE_SECONDS,
  ENROLLMENT_BOOT_ID_PATTERN,
  ENROLLMENT_DEADLINE_REFUSALS,
  ENROLLMENT_DISPATCH_TIME_REFUSALS,
  ENROLLMENT_HOST_WRITE_REFUSALS,
  type EnrollmentDeadlineRefusal,
  type EnrollmentDispatchTimeRefusal,
  type EnrollmentHostWriteRefusal,
  type EnrollmentStageDeadline,
  type EnrollmentStagePlanBody,
} from '@swellwright/contracts';

import { m4aInstantMs } from './m4a-admission.js';

/** The lifetime of decision C in milliseconds: the 15 minutes of ADR 0054. */
export const ENROLLMENT_APPROVAL_MAX_AGE_MS = ENROLLMENT_APPROVAL_MAX_AGE_SECONDS * 1000;

/** The three numbers of a version of the deadline policy. There is no default for any. */
export interface EnrollmentDeadlineLimits {
  readonly installLimitMs: number;
  readonly marginMs: number;
  /** How long a mandatory evidence lasts after the earliest true time of its observation. */
  readonly evidenceMaxAgeMs: number;
}

/**
 * A reading of the control plane's clock and the declared bound on its absolute error at that reading: the true time
 * is within `uncertaintyMs` of `atMs`. `null` is a reading with no known bound; it refuses.
 */
export interface EnrollmentClockReading {
  readonly atMs: number;
  readonly uncertaintyMs: number | null;
}

/** A reading whose time and bound are both whole non-negative milliseconds. */
interface KnownReading {
  readonly atMs: number;
  readonly uncertaintyMs: number;
}

export interface EnrollmentDeadlineInput {
  /** `C.decidedAt` and its clock bound, recorded with decision C. */
  readonly approvalDecidedAt: EnrollmentClockReading;
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  /** The observation of every mandatory evidence of the plan, each with its clock bound. An empty list refuses. */
  readonly evidenceObservedAt: readonly EnrollmentClockReading[];
  readonly limits: EnrollmentDeadlineLimits;
  readonly ready: {
    /** `T_ready`: when the trusted receiver of the control plane took the `READY`, with the clock's bound. */
    readonly receivedAt: EnrollmentClockReading;
    readonly bootId: string;
    /** `U0`: the lower bound of the uptime the program read before it wrote `READY` (`enrollmentUptimeMs(text, 'lower')`). */
    readonly uptimeMs: number;
  };
}

/** The deadline fixed at `READY`, with everything the dispatch decision checks again. */
export interface EnrollmentDeadlineFacts {
  readonly approvalEndsAtMs: number;
  readonly windowStartsAtMs: number;
  readonly windowEndsAtMs: number;
  /** The earliest expiry of the mandatory evidence. */
  readonly evidenceExpiresAtMs: number;
  /** `E`. */
  readonly expiresAtMs: number;
  readonly expiryBound: EnrollmentStageDeadline['expiryBound'];
  readonly readyAtMs: number;
  readonly readyUncertaintyMs: number;
  readonly bootId: string;
  readonly uptimeAtReadyMs: number;
  readonly deltaMs: number;
  readonly deltaBound: EnrollmentStageDeadline['deltaBound'];
  /** `Dboot`. */
  readonly bootDeadlineMs: number;
}

export type EnrollmentDeadlineResult =
  | { readonly ok: true; readonly deadline: EnrollmentDeadlineFacts }
  | { readonly ok: false; readonly reasons: readonly EnrollmentDeadlineRefusal[] };

export interface EnrollmentDispatchTimeInput {
  /** The immutable inputs the deadline was fixed from: the plan, decision C and the `READY` record. */
  readonly inputs: EnrollmentDeadlineInput;
  /** The deadline recorded at `READY`. It must be exactly the one its inputs give, and it is never replaced. */
  readonly recorded: EnrollmentStageDeadline;
  /** The control plane's clock at the dispatch decision, read after its locks. */
  readonly now: EnrollmentClockReading;
  /** The time since `T_ready` on a monotonic clock of the process that took the `READY` and holds the channel. */
  readonly elapsedSinceReadyMs: number;
  /** The boot the open channel answered for. */
  readonly channelBootId: string;
}

export type EnrollmentDispatchTimeResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reasons: readonly EnrollmentDispatchTimeRefusal[] };

export interface EnrollmentHostWriteInput {
  /** The boot and deadline the `GO` is bound to. */
  readonly boundBootId: string;
  readonly bootDeadlineMs: number;
  /**
   * What the host reads now: its `boot_id` and the upper bound of its uptime reading
   * (`enrollmentUptimeMs(text, 'upper')`), which the true uptime is strictly below.
   */
  readonly bootId: string;
  readonly uptimeMs: number;
}

export type EnrollmentHostWriteResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reasons: readonly EnrollmentHostWriteRefusal[] };

/** A non-negative safe integer: the only number this module reads. */
const isMs = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** A sum that stays a safe integer, or `NaN`. Both terms are safe integers, so a safe result is exact. */
const sum = (a: number, b: number): number => {
  const result = a + b;
  return Number.isSafeInteger(result) ? result : Number.NaN;
};

const known = (reading: EnrollmentClockReading): reading is KnownReading =>
  isMs(reading.uncertaintyMs);

const isBootId = (value: unknown): value is string =>
  typeof value === 'string' && ENROLLMENT_BOOT_ID_PATTERN.test(value);

function ordered<T extends string>(order: readonly T[], found: ReadonlySet<T>): T[] {
  return order.filter((reason) => found.has(reason));
}

const refuseDeadline = (
  ...reasons: EnrollmentDeadlineRefusal[]
): { readonly ok: false; readonly reasons: readonly EnrollmentDeadlineRefusal[] } => ({
  ok: false,
  reasons: ordered(ENROLLMENT_DEADLINE_REFUSALS, new Set(reasons)),
});

/**
 * The deadline of one `READY`, fixed once (ADR 0058, step 3). Refuses with every reason that applies once the inputs
 * can be read; an unreadable time, an unknown clock bound, invalid limits, no evidence or an empty window stop it at
 * once, since nothing after them can be computed.
 */
export function computeEnrollmentDeadline(
  input: EnrollmentDeadlineInput,
): EnrollmentDeadlineResult {
  const { approvalDecidedAt: decided, windowStartMs, windowEndMs, limits, ready } = input;
  const observations = input.evidenceObservedAt;
  const received = ready.receivedAt;
  const readings = [decided, received, ...observations];
  if (![windowStartMs, windowEndMs, ...readings.map((reading) => reading.atMs)].every(isMs)) {
    return refuseDeadline('time_unreadable');
  }
  if (!known(decided) || !known(received) || !observations.every(known)) {
    return refuseDeadline('clock_bound_unknown');
  }
  // Every limit is positive: a margin of zero leaves nothing for a stalled sender or a host uptime that runs slow.
  if (
    !isMs(limits.installLimitMs) ||
    limits.installLimitMs < 1 ||
    !isMs(limits.marginMs) ||
    limits.marginMs < 1 ||
    !isMs(limits.evidenceMaxAgeMs) ||
    limits.evidenceMaxAgeMs < 1
  ) {
    return refuseDeadline('limits_invalid');
  }
  if (observations.length === 0) {
    return refuseDeadline('evidence_missing');
  }
  if (windowEndMs <= windowStartMs) {
    return refuseDeadline('window_invalid');
  }

  const found = new Set<EnrollmentDeadlineRefusal>();
  if (!isBootId(ready.bootId)) {
    found.add('boot_id_invalid');
  }
  if (!isMs(ready.uptimeMs)) {
    found.add('uptime_invalid');
  }
  const readyAt = received.atMs;
  const uncertainty = received.uncertaintyMs;
  if (readyAt <= decided.atMs) {
    found.add('ready_not_after_approval');
  }
  // Each anchor at the earliest its true time can be, `READY` at the latest: a correction of the clock between two
  // readings, inside their declared bounds, cannot make the approval or an evidence last longer.
  const approvalEnd = sum(decided.atMs - decided.uncertaintyMs, ENROLLMENT_APPROVAL_MAX_AGE_MS);
  const evidenceEnds = observations.map((observation) =>
    sum(observation.atMs - observation.uncertaintyMs, limits.evidenceMaxAgeMs),
  );
  const latestReady = sum(readyAt, uncertainty);
  if ([approvalEnd, latestReady, ...evidenceEnds].some(Number.isNaN)) {
    return refuseDeadline(...found, 'overflow');
  }
  const evidenceEnd = Math.min(...evidenceEnds);
  if (latestReady >= approvalEnd) {
    found.add('approval_expired');
  }
  if (latestReady >= windowEndMs) {
    found.add('window_closed');
  }
  if (latestReady >= evidenceEnd) {
    found.add('evidence_expired');
  }
  if (found.size > 0) {
    return refuseDeadline(...found);
  }

  const expiresAt = Math.min(approvalEnd, windowEndMs, evidenceEnd);
  const expiryBound: EnrollmentStageDeadline['expiryBound'] =
    expiresAt === approvalEnd ? 'approval' : expiresAt === windowEndMs ? 'window' : 'evidence';
  const expiryDelta = expiresAt - latestReady - limits.marginMs;
  const deltaMs = Math.min(limits.installLimitMs, expiryDelta);
  if (deltaMs <= 0) {
    return refuseDeadline('delta_not_positive');
  }
  const bootDeadlineMs = sum(ready.uptimeMs, deltaMs);
  if (Number.isNaN(bootDeadlineMs)) {
    return refuseDeadline('overflow');
  }
  return {
    ok: true,
    deadline: {
      approvalEndsAtMs: approvalEnd,
      windowStartsAtMs: windowStartMs,
      windowEndsAtMs: windowEndMs,
      evidenceExpiresAtMs: evidenceEnd,
      expiresAtMs: expiresAt,
      expiryBound,
      readyAtMs: readyAt,
      readyUncertaintyMs: uncertainty,
      bootId: ready.bootId,
      uptimeAtReadyMs: ready.uptimeMs,
      deltaMs,
      deltaBound: limits.installLimitMs < expiryDelta ? 'install_limit' : 'expiry',
      bootDeadlineMs,
    },
  };
}

/**
 * The deadline its immutable inputs give, if it is exactly the recorded one; `null` otherwise. A recorded deadline that
 * was changed, made up or inflated consistently (a larger delta with a matching `Dboot`) is refused, and the recorded
 * one is never replaced by the computed one.
 */
function recomputedDeadline(
  inputs: EnrollmentDeadlineInput,
  recorded: EnrollmentStageDeadline,
): EnrollmentDeadlineFacts | null {
  const fixed = computeEnrollmentDeadline(inputs);
  if (!fixed.ok) {
    return null;
  }
  const facts = fixed.deadline;
  const same =
    m4aInstantMs(recorded.expiresAt) === facts.expiresAtMs &&
    recorded.expiryBound === facts.expiryBound &&
    recorded.deltaMs === facts.deltaMs &&
    recorded.deltaBound === facts.deltaBound &&
    recorded.bootDeadlineMs === facts.bootDeadlineMs;
  return same ? facts : null;
}

const refuseDispatch = (
  ...reasons: EnrollmentDispatchTimeRefusal[]
): { readonly ok: false; readonly reasons: readonly EnrollmentDispatchTimeRefusal[] } => ({
  ok: false,
  reasons: ordered(ENROLLMENT_DISPATCH_TIME_REFUSALS, new Set(reasons)),
});

/**
 * The time checks of the dispatch decision (ADR 0058, step 4), made inside the one `reserved -> dispatched`
 * transition. The deadline is computed again from its immutable inputs and must be exactly the one recorded at `READY`;
 * the recorded one is never replaced. Refuses with every reason that applies.
 */
export function checkEnrollmentDispatchTime(
  input: EnrollmentDispatchTimeInput,
): EnrollmentDispatchTimeResult {
  const { now, elapsedSinceReadyMs: elapsed } = input;
  const deadline = recomputedDeadline(input.inputs, input.recorded);
  if (deadline === null) {
    return refuseDispatch('deadline_invalid');
  }
  if (!isMs(now.atMs) || !isMs(elapsed)) {
    return refuseDispatch('time_unreadable');
  }
  const uncertainty = now.uncertaintyMs;
  if (!isMs(uncertainty)) {
    return refuseDispatch('clock_bound_unknown');
  }
  const found = new Set<EnrollmentDispatchTimeRefusal>();
  if (input.channelBootId !== deadline.bootId) {
    found.add('boot_changed');
  }
  // The two clocks may disagree by the two confirmed bounds together, and no more.
  const tolerance = sum(deadline.readyUncertaintyMs, uncertainty);
  const latest = sum(now.atMs, uncertainty);
  if (Number.isNaN(tolerance) || Number.isNaN(latest)) {
    return refuseDispatch(...found, 'overflow');
  }
  const wallElapsed = now.atMs - deadline.readyAtMs;
  if (Math.abs(wallElapsed - elapsed) > tolerance) {
    found.add('clock_jump');
  }
  const earliest = now.atMs - uncertainty;
  if (earliest < deadline.windowStartsAtMs) {
    found.add('window_not_open');
  }
  if (latest >= deadline.approvalEndsAtMs) {
    found.add('approval_expired');
  }
  if (latest >= deadline.windowEndsAtMs) {
    found.add('window_closed');
  }
  if (latest >= deadline.evidenceExpiresAtMs) {
    found.add('evidence_expired');
  }
  // The budget since `READY`, by whichever clock says more time has passed.
  if (Math.max(elapsed, wallElapsed) >= deadline.deltaMs) {
    found.add('budget_exhausted');
  }
  return found.size > 0 ? refuseDispatch(...found) : { ok: true };
}

/**
 * The rule the program on the host keeps before every write (ADR 0058, step 5): the boot the `GO` is bound to and an
 * uptime strictly below `Dboot`. The host's wall clock is not an input.
 */
export function checkEnrollmentHostWrite(
  input: EnrollmentHostWriteInput,
): EnrollmentHostWriteResult {
  const refuse = (
    ...reasons: EnrollmentHostWriteRefusal[]
  ): { readonly ok: false; readonly reasons: readonly EnrollmentHostWriteRefusal[] } => ({
    ok: false,
    reasons: ordered(ENROLLMENT_HOST_WRITE_REFUSALS, new Set(reasons)),
  });
  if (!isMs(input.bootDeadlineMs) || input.bootDeadlineMs < 1 || !isBootId(input.boundBootId)) {
    return refuse('deadline_invalid');
  }
  if (!isMs(input.uptimeMs)) {
    return refuse('uptime_invalid');
  }
  const found: EnrollmentHostWriteRefusal[] = [];
  if (input.bootId !== input.boundBootId) {
    found.push('boot_changed');
  }
  if (input.uptimeMs >= input.bootDeadlineMs) {
    found.push('deadline_reached');
  }
  return found.length > 0 ? refuse(...found) : { ok: true };
}

const UPTIME = /^(\d{1,12})(?:\.(\d{1,9}))?$/u;

/**
 * The first field of `/proc/uptime` (seconds with a fraction) as a bound in whole milliseconds, or `null` for anything
 * else. The kernel prints the uptime truncated to its last digit (to 10 ms, with the usual two), so the true uptime is
 * at least the printed value and strictly below the printed value plus one unit of its last digit:
 *   - `lower` is the printed value, rounded down to a millisecond: `U0` (a smaller `Dboot`);
 *   - `upper` is the printed value plus the whole step of its last digit (1 s without a fraction, 10 ms for two digits,
 *     1 ms for three or more): the uptime a write is checked with, which the true uptime is strictly below. `12.34` is
 *     `12340` as `lower` and `12350` as `upper`, so a true 12 349 ms never passes a `Dboot` of 12 345.
 */
export function enrollmentUptimeMs(text: string, bound: 'lower' | 'upper'): number | null {
  const match = UPTIME.exec(text);
  if (match === null) {
    return null;
  }
  const fraction = match[2] ?? '';
  const lower = Number(match[1]) * 1000 + Number(fraction.slice(0, 3).padEnd(3, '0'));
  const step = fraction.length >= 3 ? 1 : 10 ** (3 - fraction.length);
  const ms = bound === 'upper' ? lower + step : lower;
  return Number.isSafeInteger(ms) ? ms : null;
}

/**
 * The input of `computeEnrollmentDeadline` from the records: the plan, decision C, the `READY` message and the
 * control plane's reading at `T_ready`. A time that is not a UTC instant becomes `NaN`, which refuses as unreadable.
 */
export function enrollmentDeadlineInputOf(
  plan: Pick<EnrollmentStagePlanBody, 'window' | 'evidence' | 'policy'>,
  decision: { readonly decidedAt: string; readonly clockUncertaintyMs: number | null },
  message: { readonly bootId: string; readonly uptimeMs: number },
  receivedAt: EnrollmentClockReading,
): EnrollmentDeadlineInput {
  return {
    approvalDecidedAt: {
      atMs: m4aInstantMs(decision.decidedAt),
      uncertaintyMs: decision.clockUncertaintyMs,
    },
    windowStartMs: m4aInstantMs(plan.window.notBefore),
    windowEndMs: m4aInstantMs(plan.window.notAfter),
    evidenceObservedAt: plan.evidence.map((item) => ({
      atMs: m4aInstantMs(item.observedAt),
      uncertaintyMs: item.clockUncertaintyMs,
    })),
    limits: {
      installLimitMs: plan.policy.installLimitMs,
      marginMs: plan.policy.marginMs,
      evidenceMaxAgeMs: plan.policy.evidenceMaxAgeMs,
    },
    ready: { receivedAt, bootId: message.bootId, uptimeMs: message.uptimeMs },
  };
}

/** The part of the facts the record of `READY` keeps. */
export function toEnrollmentDeadline(facts: EnrollmentDeadlineFacts): EnrollmentStageDeadline {
  return {
    expiresAt: new Date(facts.expiresAtMs).toISOString(),
    expiryBound: facts.expiryBound,
    deltaMs: facts.deltaMs,
    deltaBound: facts.deltaBound,
    bootDeadlineMs: facts.bootDeadlineMs,
  };
}
