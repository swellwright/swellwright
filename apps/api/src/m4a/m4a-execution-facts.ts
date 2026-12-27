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
//   - the revisions, the installation, the lab set and the clock: they are the installation's now, not the ones the plan
//     was made with (an unknown bound of the clock stays `null`, which the policy refuses);
//   - the preimage: the stored planning snapshot the envelope names, placed by the time it was taken against the latest
//     look at the PHYSICAL slot, whatever run made it. A look not older than the snapshot decides: one that is not usable
//     now (another installation or revision) gives no preimage, never the snapshot or an older look in its place. A look
//     older than the snapshot is superseded by it. Looks that contradict one another on their order, a snapshot of
//     unknown or future time, or a snapshot missing or not the one named give no preimage.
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
   * (`FenceLostError`) or the store does not answer: nothing is decided on then.
   */
  readReserved(claim: Claim, runId: string): Promise<M4aSenderFacts | null>;
  /** The same one read, with the alias of the installation as it is now (what a look is checked against). */
  readInstalled(claim: Claim, runId: string): Promise<M4aInstalledFacts | null>;
}

/** The facts of the reserved attempt and the alias of the installation, from one read. */
export interface M4aInstalledFacts {
  readonly facts: M4aSenderFacts;
  readonly targetAlias: string;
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

async function preimageOf(
  read: M4aExecutionRead,
  installation: M4aInstallation,
  evidence: M4aPlanningFactsSource,
): Promise<SlotFact | null> {
  const { plan } = read.request;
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
  // A snapshot of unknown age cannot be placed against a look: nothing stands for the slot then.
  const takenAt: unknown = snapshot.takenAt;
  if (typeof takenAt !== 'number' || !Number.isSafeInteger(takenAt) || takenAt > read.now) {
    return null;
  }
  const look = read.slotObservation;
  if (look !== null) {
    if (!read.slotObservationCurrent) {
      // The looks disagree on their order: which of them is the newest, and whether it is newer than the snapshot, is
      // not known, so neither a look nor the snapshot stands for the slot.
      return null;
    }
    if (look.observedAt >= takenAt) {
      // A look not older than the snapshot decides, whatever run made it: one that is not usable now is no preimage,
      // and neither the snapshot nor an older look stands in for it.
      return usableLook(look, read, installation);
    }
    // A look older than the snapshot is superseded by it.
  }
  return snapshot.preimage === null ? null : { ...snapshot.preimage };
}

const boundOf = (value: number | null): number | null =>
  value !== null && Number.isSafeInteger(value) && value >= 0 ? value : null;

export function m4aExecutionFacts(deps: M4aExecutionFactsDeps): M4aExecutionFacts {
  const readInstalled = async (given: Claim, runId: string): Promise<M4aInstalledFacts | null> => {
    // The caller's claim is copied before anything is awaited: what it does to its object meanwhile is not the hold.
    const claim: Claim = { runId: given.runId, workerId: given.workerId, fence: given.fence };
    if (runId !== claim.runId) {
      return null;
    }
    const read = structuredClone(await deps.store.readExecution({ claim }));
    const { attempt, request, run } = read;
    if (
      attempt?.runId !== runId ||
      attempt.attemptId !== request.attemptId ||
      request.runId !== runId
    ) {
      return null;
    }
    const plan = request.plan;
    const fields = Object.fromEntries(
      Object.entries(plan.binding).filter(([key]) => key !== 'envelopeHash'),
    ) as unknown as M4aEnvelopeFields;
    const installation = structuredClone(await deps.installation.current());
    const preimage = await preimageOf(read, installation, deps.evidence);
    return {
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
        labSet: installation.labSet,
        preimage,
        guard: guardOf(read),
        clockUncertaintyMs: boundOf(installation.clockUncertaintyMs),
      },
      targetAlias: installation.targetAlias,
    };
  };
  return {
    readInstalled,
    async readReserved(claim, runId) {
      return (await readInstalled(claim, runId))?.facts ?? null;
    },
  };
}

/**
 * Whether a look may be asked for under these facts: the installation as the control plane holds it NOW (its alias,
 * epoch, host pin, access and destination revisions, helper) and the envelope hash computed again are the ones the
 * binding was sealed with. The admission generation may differ (a new admission of the same installation). Pure.
 */
export function m4aLookIsCurrent(installed: M4aInstalledFacts): boolean {
  const { facts, targetAlias } = installed;
  const { plan, current } = facts;
  const binding = plan.binding;
  return (
    targetAlias === plan.targetAlias &&
    current.targetEpoch === binding.targetEpoch &&
    current.hostPin === binding.hostPin &&
    current.accessRevision === binding.accessRevision &&
    current.destinationRevision === binding.destinationRevision &&
    current.helperDigest === binding.helperDigest &&
    current.envelopeHash === binding.envelopeHash
  );
}
