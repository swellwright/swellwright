// What an M4a step decides on just before it sends, and when it looks (ADR 0057, Delivery slice 4b): the facts of the
// sender port (`M4aSenderFacts`), built from ONE consistent read of the store under the live hold of the run
// (`readExecution`: the run, its request, the decision, a revocation, the attempt, the head of the guard chain and the
// latest look at the physical slot, at the store's clock after the locks), the current state of the installation as the
// control plane holds it, and the stored planning evidence that the envelope names. It writes nothing, calls no receiver
// and takes no fact from the caller of a step or from a step checkpoint.
//
// What it does not take on trust:
//   - the hashes: the plan hash is computed again from the run's own plan and the envelope hash from the stored binding,
//     so a plan or a binding that was changed after it was approved is stale for the policy;
//   - the approval: only the decision record says it was approved, and only a revocation with its receiver effect ends it
//     (one that is only asked for leaves the approval as it was); an approved self-approval is confirmed, because the
//     orchestration's decision writes one only with the person's confirmation (`m4aDecide`);
//   - the revisions, the installation, the lab set and the clock: they are the installation's now, read last (after the
//     evidence), not the ones the plan was made with (an unknown bound of the clock stays `null`, which the policy
//     refuses); a lab set member of another alias than the installation's is no member;
//   - the preimage: the stored planning snapshot the envelope names, taken no later than the request was made, stands
//     for the slot only when it is strictly newer than every look at the PHYSICAL slot, whatever run made them and
//     whatever order they were recorded in. Otherwise the latest look decides, and only when it is current and usable
//     now (this installation and its revisions); a contradicted or unusable one gives no preimage, never the snapshot
//     or an older look in its place. A snapshot of unknown time, or one missing or not the one named, gives none.
// Without a fresh fact there is no admission: what is missing makes the policy refuse, and a step closes the attempt.
// Nothing in the product constructs it yet (no executor, no route, slice 4b.2).

import {
  planHash,
  type Claim,
  type M4aExecutionRead,
  type M4aObservationRecord,
  type M4aOrchestrationStore,
} from '@swellwright/engine';
import {
  m4aEnvelopeHash,
  type M4aEnvelopeFields,
  type M4aPlanningFactsSource,
  type M4aSenderFacts,
} from '@swellwright/steps';

/** The state of the installation of the lab target as the control plane holds it now. */
export interface M4aInstallation {
  readonly targetAlias: string;
  readonly targetEpoch: number;
  readonly admissionGeneration: number;
  readonly hostPin: string;
  readonly accessRevision: number;
  readonly destinationRevision: number;
  readonly helperDigest: string;
  readonly labSet: M4aSenderFacts['labSet'];
  /** How far the control plane's clock may be from true time; `null` when that is not bounded. */
  readonly clockUncertaintyMs: number | null;
}

/** Where the current state of the installation comes from: server configuration and stored state, never a receiver. */
export interface M4aInstallationSource {
  current(): Promise<M4aInstallation>;
}

export interface M4aExecutionFactsDeps {
  /** The orchestration's one consistent read under a live hold. */
  readonly store: Pick<M4aOrchestrationStore, 'readExecution'>;
  readonly installation: M4aInstallationSource;
  /** The stored planning snapshot, the same source the planner reads (`createPrismaM4aOrchestration({ facts })`). */
  readonly evidence: M4aPlanningFactsSource;
}

export interface M4aExecutionFacts {
  /**
   * The facts of the attempt reserved for the run of `claim`, for the step of that run (`runId`); `null` when nothing is
   * reserved for it, or when `runId` is not the run of the claim. Throws when the claim is not the live hold of the run
   * (`FenceLostError`) or the store does not answer: nothing is decided on then. With `signal`, each of its calls (the
   * store's read, the evidence, the installation) starts only while it is not aborted.
   */
  readReserved(claim: Claim, runId: string, signal?: AbortSignal): Promise<M4aSenderFacts | null>;
  /**
   * The same one read, with the installation it was made with (read last, after the evidence) and the stored plan of
   * the run (what a scope derives its step from).
   */
  readInstalled(
    claim: Claim,
    runId: string,
    signal?: AbortSignal,
  ): Promise<M4aInstalledFacts | null>;
  /** The installation as the control plane holds it now, read again (a look checks it after the receiver answered). */
  installation(signal?: AbortSignal): Promise<M4aInstallation>;
  /**
   * Proves that `claim` is the live hold of its run now: one fresh read under it, which throws `FenceLostError` when the
   * lease ran out or another holder took the run (a send checks it immediately before the receiver is asked). Answers
   * the end of the lease as read (`until`, on the store's clock) and how long it still ran then (`leftMs`: that end less
   * the store's clock of the read).
   */
  holds(claim: Claim, signal?: AbortSignal): Promise<M4aHold>;
}

/** A hold as one read proved it: the end of its lease and how long it still ran at that read. */
export interface M4aHold {
  readonly until: number;
  readonly leftMs: number;
}

/** The facts of the reserved attempt, the installation and the stored plan of the run, from one read. */
export interface M4aInstalledFacts {
  /** Null while nothing is reserved for the run. */
  readonly facts: M4aSenderFacts | null;
  /** The direction of the run's request. */
  readonly direction: M4aSenderFacts['plan']['direction'];
  readonly installation: M4aInstallation;
  readonly runPlan: M4aExecutionRead['run']['plan'];
}

type ApprovalFact = M4aSenderFacts['approval'];
type SlotFact = NonNullable<M4aSenderFacts['preimage']>;
type GuardFact = M4aSenderFacts['guard'];

const iso = (ms: number): string => new Date(ms).toISOString();

function approvalOf(read: M4aExecutionRead): ApprovalFact {
  const { request, decision, revocation } = read;
  const binding = request.plan.binding;
  const ended =
    revocation?.approvalId !== request.approvalId
      ? 'none'
      : revocation.effect === null
        ? 'pending'
        : 'effective';
  if (decision?.approvalId !== request.approvalId || decision.runId !== request.runId) {
    return {
      id: request.approvalId,
      decision: 'pending',
      planHash: binding.planHash,
      envelopeHash: binding.envelopeHash,
      decidedAt: null,
      decidedBy: null,
      stepUp: false,
      selfApproval: false,
      selfApprovalConfirmed: false,
      revocation: ended,
    };
  }
  return {
    id: decision.approvalId,
    decision: decision.decision,
    planHash: decision.planHash,
    envelopeHash: decision.envelopeHash,
    decidedAt: iso(decision.decidedAt),
    // Only the orchestration's decision writes this record, and only for a live owner session with its step-up.
    decidedBy: 'interactive_owner',
    stepUp: decision.stepUp,
    selfApproval: decision.selfApproval,
    // The orchestration's decision writes an approved self-approval only when the person confirmed it
    // (`confirmSelfApproval`, `m4aDecide`): a recorded one was confirmed. Nothing else is.
    selfApprovalConfirmed: decision.decision === 'approved' && decision.selfApproval,
    revocation: ended,
  };
}

function guardOf(read: M4aExecutionRead): GuardFact {
  const head = read.slotHead;
  return head === null || head.released
    ? { state: 'free' }
    : { state: 'held', attemptId: head.attemptId };
}

/** A look that says what the slot is now, for this installation as it is now; otherwise nothing. */
function usableLook(
  look: M4aObservationRecord,
  read: M4aExecutionRead,
  installation: M4aInstallation,
): SlotFact | null {
  if (
    !read.slotObservationCurrent ||
    look.observedAt > read.now ||
    look.targetEpoch !== installation.targetEpoch ||
    look.targetAlias !== read.request.plan.targetAlias ||
    look.accessRevision !== installation.accessRevision ||
    look.destinationRevision !== installation.destinationRevision
  ) {
    return null;
  }
  return { slot: look.slot, ownerAttemptId: look.ownerAttemptId, ledger: look.ledger };
}

/** The planning snapshot the envelope names and its time, when it may stand for the slot at all; otherwise null. */
interface NamedSnapshot {
  readonly takenAt: number;
  readonly preimage: SlotFact | null;
}

async function namedSnapshotOf(
  read: M4aExecutionRead,
  evidence: M4aPlanningFactsSource,
): Promise<NamedSnapshot | null> {
  const { plan, requestedAt } = read.request;
  const snapshot = await evidence.facts({
    direction: plan.direction,
    rollbackOfAttemptId: plan.binding.rollbackOfAttemptId,
    now: read.now,
  });
  // The evidence the envelope names, or no preimage: a snapshot taken since, or none, is not what was approved.
  if (
    snapshot.evidenceId !== plan.binding.evidenceId ||
    !Number.isSafeInteger(snapshot.evidenceExpiresAt) ||
    iso(snapshot.evidenceExpiresAt) !== plan.binding.evidenceExpiresAt
  ) {
    return null;
  }
  // A snapshot of unknown time cannot be placed against a look, and one taken after the request was made is not the
  // one the request was planned on, whatever ID it carries: nothing stands for the slot then.
  const takenAt: unknown = snapshot.takenAt;
  if (typeof takenAt !== 'number' || !Number.isSafeInteger(takenAt) || takenAt > requestedAt) {
    return null;
  }
  return { takenAt, preimage: snapshot.preimage === null ? null : { ...snapshot.preimage } };
}

/**
 * The preimage, placed by time: the snapshot stands for the slot only when it is strictly newer than every look at the
 * physical slot (the latest time a look was made, whatever order they were recorded in). Otherwise the latest look
 * decides, and only when it is current and usable now; a contradicted or unusable one gives no preimage, never the
 * snapshot or an older look in its place. Pure.
 */
function preimageOf(
  read: M4aExecutionRead,
  installation: M4aInstallation,
  snapshot: NamedSnapshot | null,
): SlotFact | null {
  if (snapshot === null) {
    return null;
  }
  const latestAt = read.slotLatestObservedAt;
  if (latestAt === null || snapshot.takenAt > latestAt) {
    return snapshot.preimage;
  }
  const look = read.slotObservation;
  return look === null ? null : usableLook(look, read, installation);
}

/**
 * One call to the store or a source, started only while `signal` is not aborted: a stop that comes while an earlier
 * call of the same read is on its way starts no later one (nothing is read after a stop).
 */
const gated = <T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> =>
  signal?.aborted === true
    ? Promise.reject(new Error('The M4a read was stopped: nothing more is read.'))
    : work();

const boundOf = (value: number | null): number | null =>
  value !== null && Number.isSafeInteger(value) && value >= 0 ? value : null;

export function m4aExecutionFacts(deps: M4aExecutionFactsDeps): M4aExecutionFacts {
  const readInstalled = async (
    given: Claim,
    runId: string,
    signal?: AbortSignal,
  ): Promise<M4aInstalledFacts | null> => {
    // The caller's claim is copied before anything is awaited: what it does to its object meanwhile is not the hold.
    const claim: Claim = { runId: given.runId, workerId: given.workerId, fence: given.fence };
    if (runId !== claim.runId) {
      return null;
    }
    const read = structuredClone(await gated(signal, () => deps.store.readExecution({ claim })));
    const { attempt, request, run } = read;
    const plan = request.plan;
    if (
      attempt?.runId !== runId ||
      attempt.attemptId !== request.attemptId ||
      request.runId !== runId
    ) {
      // Nothing is reserved for the run: no facts to send on, only which step its plan has.
      return {
        facts: null,
        direction: plan.direction,
        runPlan: run.plan,
        installation: structuredClone(await gated(signal, () => deps.installation.current())),
      };
    }
    const fields = Object.fromEntries(
      Object.entries(plan.binding).filter(([key]) => key !== 'envelopeHash'),
    ) as unknown as M4aEnvelopeFields;
    const snapshot = await gated(signal, () => namedSnapshotOf(read, deps.evidence));
    // The installation is read last, after every other await: what a step decides on is the installation as it is
    // just before it acts, not as it was before the evidence was read.
    const installation = structuredClone(await gated(signal, () => deps.installation.current()));
    const preimage = preimageOf(read, installation, snapshot);
    // The lab set says something of this target only for the installation it was held for: a member of another alias
    // than the installation's now is no member here (the policy refuses then).
    const labSet: M4aSenderFacts['labSet'] =
      installation.labSet.member?.targetAlias === installation.targetAlias
        ? installation.labSet
        : { revision: installation.labSet.revision, member: null };
    return {
      installation,
      direction: plan.direction,
      runPlan: run.plan,
      facts: {
        plan,
        approval: approvalOf(read),
        current: {
          // Computed again, never read back: a stored plan or binding that changed is stale for the policy.
          planHash: planHash(run.plan),
          envelopeHash: m4aEnvelopeHash(fields),
          targetEpoch: installation.targetEpoch,
          admissionGeneration: installation.admissionGeneration,
          hostPin: installation.hostPin,
          accessRevision: installation.accessRevision,
          destinationRevision: installation.destinationRevision,
          helperDigest: installation.helperDigest,
        },
        labSet,
        preimage,
        guard: guardOf(read),
        clockUncertaintyMs: boundOf(installation.clockUncertaintyMs),
      },
    };
  };
  return {
    readInstalled,
    async readReserved(claim, runId, signal) {
      return (await readInstalled(claim, runId, signal))?.facts ?? null;
    },
    async installation(signal) {
      return structuredClone(await gated(signal, () => deps.installation.current()));
    },
    async holds(given, signal) {
      const read = await gated(signal, () =>
        deps.store.readExecution({
          claim: { runId: given.runId, workerId: given.workerId, fence: given.fence },
        }),
      );
      const until = read.run.leaseExpiresAt ?? read.now;
      return { until, leftMs: Math.max(0, until - read.now) };
    },
  };
}

/**
 * Whether a look may be asked for under these facts: the identity of the installation as the control plane holds it
 * NOW (alias, epoch, host pin, helper) and the envelope hash computed again are the ones the binding was sealed with.
 * The access and destination revisions are the ones current now, not the admission's (ADR 0057: evidence uses the
 * access that is current), and the admission generation may differ. Pure.
 */
export function m4aLookIsCurrent(facts: M4aSenderFacts, installation: M4aInstallation): boolean {
  return (
    m4aIsBindingInstallation(facts.plan, installation) &&
    facts.current.envelopeHash === facts.plan.binding.envelopeHash
  );
}

/** Whether the identity of the installation (alias, epoch, host pin, helper) is the one the plan was bound to. Pure. */
export function m4aIsBindingInstallation(
  plan: Pick<M4aSenderFacts['plan'], 'targetAlias' | 'binding'>,
  installation: M4aInstallation,
): boolean {
  const binding = plan.binding;
  return (
    installation.targetAlias === plan.targetAlias &&
    installation.targetEpoch === binding.targetEpoch &&
    installation.hostPin === binding.hostPin &&
    installation.helperDigest === binding.helperDigest
  );
}

/** Whether the installation is still the one a look was made with: its identity and its current revisions. Pure. */
export function m4aSameLookInstallation(a: M4aInstallation, b: M4aInstallation): boolean {
  return (
    a.targetAlias === b.targetAlias &&
    a.targetEpoch === b.targetEpoch &&
    a.hostPin === b.hostPin &&
    a.helperDigest === b.helperDigest &&
    a.accessRevision === b.accessRevision &&
    a.destinationRevision === b.destinationRevision
  );
}
