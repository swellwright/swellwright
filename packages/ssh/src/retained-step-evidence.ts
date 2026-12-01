interface AttemptBinding {
  readonly attemptId: string;
  readonly expectedSha256: string;
  readonly scope: 'root' | 'sudo';
  readonly loginUid: number;
  readonly effectiveUid: number;
  readonly destinationId: string;
  readonly destinationRevision: number;
  readonly accessId: string;
  readonly accessRevision: number;
}

interface HostIdentity {
  readonly bootId: string;
  readonly invocationId: string;
  /** Opaque retained object identity, not a cgroup path or a reusable process ID. */
  readonly groupId: string;
}

interface EvidenceBinding {
  readonly binding: AttemptBinding;
  readonly host: HostIdentity;
}

export interface RetainedStepContext extends EvidenceBinding {
  /** Exact original synthetic input identity, not a path. */
  readonly inputId: string;
}

export type StepObservation =
  | {
      readonly kind:
        // A positively identified member and positive recursive population.
        | 'member-populated'
        | 'populated'
        | 'admission-closed'
        | 'recursive-empty'
        | 'group-unavailable'
        // A signal observed in the remaining group proves neither the original process outcome nor emptiness.
        | 'group-signal-observed'
        | 'journal-disconnected'
        | 'stop-requested'
        | 'late-output';
    }
  // A positive terminal SIGKILL outcome for the original process only.
  | { readonly kind: 'kill-observed' }
  | { readonly kind: 'exit-observed'; readonly code: number }
  // Recheck positively observes closed admission, recursive empty and the exact original input.
  | { readonly kind: 'cleanup-recheck'; readonly inputId: string }
  // Positive acknowledgement of removal, not a missing-input observation.
  | { readonly kind: 'cleanup-ack'; readonly inputId: string; readonly recheckSequence: number };

export interface RetainedStepEvidence extends EvidenceBinding {
  /** Stable observation order, not transport arrival order. Gaps are allowed; do not renumber. */
  readonly sequence: number;
  readonly observation: StepObservation;
}

type ProcessOutcome =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'exit'; readonly code: number }
  | { readonly kind: 'signal_kill' };

interface Assessment {
  readonly outcome: ProcessOutcome;
  readonly quiescenceProved: boolean;
  /** Evidence only: does not authorize or dispatch cleanup or stop. */
  readonly cleanupEligible: boolean;
  readonly cleanupConfirmed: boolean;
  readonly blocked: boolean;
}

function isNonempty(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function complete({ binding, host, inputId }: Partial<RetainedStepContext>): boolean {
  if (!binding || !host) return false;
  return (
    isNonempty(binding.attemptId) &&
    /^[0-9a-f]{64}$/u.test(binding.expectedSha256) &&
    binding.effectiveUid === 0 &&
    ((binding.scope === 'root' && binding.loginUid === 0) ||
      (binding.scope === 'sudo' &&
        isPositiveInteger(binding.loginUid) &&
        binding.loginUid < 0xffffffff)) &&
    isNonempty(binding.destinationId) &&
    isPositiveInteger(binding.destinationRevision) &&
    isNonempty(binding.accessId) &&
    isPositiveInteger(binding.accessRevision) &&
    isNonempty(host.bootId) &&
    isNonempty(host.invocationId) &&
    isNonempty(host.groupId) &&
    isNonempty(inputId)
  );
}

function sameAuthority(expected: EvidenceBinding, actual: Partial<EvidenceBinding>): boolean {
  const { binding: a, host: ah } = expected;
  const { binding: b, host: bh } = actual;
  if (!b || !bh) return false;
  return (
    a.attemptId === b.attemptId &&
    a.expectedSha256 === b.expectedSha256 &&
    a.scope === b.scope &&
    a.loginUid === b.loginUid &&
    a.effectiveUid === b.effectiveUid &&
    a.destinationId === b.destinationId &&
    a.destinationRevision === b.destinationRevision &&
    a.accessId === b.accessId &&
    a.accessRevision === b.accessRevision &&
    ah.bootId === bh.bootId &&
    ah.invocationId === bh.invocationId &&
    ah.groupId === bh.groupId
  );
}

function observationKey(
  observation: StepObservation | undefined,
  sequence: number,
  inputId: string,
): string | undefined {
  switch (observation?.kind) {
    case 'member-populated':
    case 'populated':
    case 'admission-closed':
    case 'recursive-empty':
    case 'group-unavailable':
    case 'group-signal-observed':
    case 'journal-disconnected':
    case 'stop-requested':
    case 'late-output':
    case 'kill-observed':
      return observation.kind;
    case 'exit-observed':
      return Number.isInteger(observation.code) && observation.code >= 0 && observation.code <= 255
        ? `exit-observed:${String(observation.code)}`
        : undefined;
    case 'cleanup-recheck':
      return observation.inputId === inputId ? observation.kind : undefined;
    case 'cleanup-ack':
      return observation.inputId === inputId &&
        isPositiveInteger(observation.recheckSequence) &&
        observation.recheckSequence < sequence
        ? `cleanup-ack:${String(observation.recheckSequence)}`
        : undefined;
    default:
      return undefined;
  }
}

/**
 * Assess normalized observations of one pre-bound attempt in delivery order.
 * Exact repeats do nothing; a first-seen stale record cannot add proof. A newly
 * learned loss of continuity clears pending proof and rechecks, even if they had
 * higher sequence numbers. Historical facts already established are retained.
 * Gaps by themselves carry no evidence: the caller must establish the identities
 * and report known discontinuities. No authentication, host access, or effects.
 * Local breaks occur before the record at their zero-based delivery position
 * (including the end cursor). They are not journal records or sequence numbers.
 */
export function reduceRetainedStepEvidence(
  expected: RetainedStepContext,
  journal: readonly RetainedStepEvidence[],
  localBreaks: ReadonlySet<number> = new Set(),
): Assessment {
  let outcome: ProcessOutcome = { kind: 'unknown' };
  // A stale terminal read constrains compatibility but cannot establish an outcome.
  let observedTerminalKey: string | undefined;
  let group: 'unseen' | 'member' | 'closed' = 'unseen';
  let quiescenceSequence: number | undefined;
  const cleanupRechecks = new Set<number>();
  let cleanupConfirmed = false;
  let blocked = !complete(expected);
  let latest = 0;
  const seen = new Map<number, string>();

  function resetPendingProof(): void {
    group = 'unseen';
    cleanupRechecks.clear();
  }

  for (const [position, event] of journal.entries()) {
    if (blocked) break;
    if (localBreaks.has(position)) resetPendingProof();
    const { sequence, observation } = event;
    const key = observationKey(observation, sequence, expected.inputId);
    if (!isPositiveInteger(sequence) || !sameAuthority(expected, event) || key === undefined) {
      blocked = true;
      break;
    }
    const previous = seen.get(sequence);
    if (previous !== undefined) {
      if (previous !== key) blocked = true;
      continue;
    }
    seen.set(sequence, key);
    const fresh = sequence > latest;
    if (fresh) latest = sequence;

    switch (observation.kind) {
      case 'member-populated':
      case 'populated':
        if (quiescenceSequence !== undefined) {
          if (sequence > quiescenceSequence) blocked = true;
        } else if (fresh && group === 'unseen' && observation.kind === 'member-populated') {
          group = 'member';
        }
        break;
      case 'admission-closed':
        if (fresh && group === 'member') group = 'closed';
        break;
      case 'recursive-empty':
        if (fresh && group === 'closed') quiescenceSequence ??= sequence;
        break;
      case 'group-unavailable':
      case 'journal-disconnected':
        resetPendingProof();
        break;
      case 'exit-observed':
      case 'kill-observed':
        if (observedTerminalKey !== undefined && observedTerminalKey !== key) {
          blocked = true;
        } else {
          observedTerminalKey = key;
          if (fresh && outcome.kind === 'unknown') {
            outcome =
              observation.kind === 'exit-observed'
                ? { kind: 'exit', code: observation.code }
                : { kind: 'signal_kill' };
          }
        }
        break;
      case 'cleanup-recheck':
        if (fresh && quiescenceSequence !== undefined && !cleanupConfirmed) {
          cleanupRechecks.add(sequence);
        }
        break;
      case 'cleanup-ack':
        if (fresh && cleanupRechecks.has(observation.recheckSequence)) {
          cleanupConfirmed = true;
          cleanupRechecks.clear();
        }
        break;
      case 'stop-requested':
      case 'late-output':
      case 'group-signal-observed':
        break;
    }
  }

  if (localBreaks.has(journal.length)) resetPendingProof();
  return {
    outcome,
    quiescenceProved: quiescenceSequence !== undefined,
    cleanupEligible: !blocked && cleanupRechecks.size > 0,
    cleanupConfirmed,
    blocked,
  };
}
