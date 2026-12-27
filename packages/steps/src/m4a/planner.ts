// The server's planner of an M4a request (ADR 0057, Delivery slice 4a): `M4aRunPlanner` of the engine, which the engine's
// request transaction calls under its locks. From the client's intent and the identifiers the server chose, and nothing
// else, it plans the run from the registered workflow of the exact key (so the run locks are the ones its steps declare),
// seals the admission envelope of the binding and asks the policy at its `plan` stage. It writes nothing, makes no network
// call, and in the disabled build plans nothing at all. Nothing in the product constructs it yet (no route, no executor).

import {
  M4A_ACTION_FOR_DIRECTION,
  M4A_APPROVAL_MAX_AGE_SECONDS,
  M4A_ENVELOPE_VERSION,
  M4A_EXCLUSIONS,
  M4A_SLOT,
  M4A_WORKFLOW_KEYS,
  M4A_WORKFLOW_VERSION,
  M4aPlanSchema,
  M4aTargetAliasSchema,
  type CreateM4aRunRequest,
  type M4aDirection,
  type M4aMode,
  type M4aPlan,
  type RequestM4aRollbackRequest,
} from '@swellwright/contracts';
import {
  InvalidDataError,
  M4aRefusedError,
  StepRegistry,
  WorkflowRegistry,
  planHash,
  planRun,
  type M4aPlannedRun,
  type M4aRunPlanner,
  type M4aTargetSlot,
  type PlanContext,
} from '@swellwright/engine';
import {
  M4A_POLICY_VERSION,
  evaluateM4aAdmission,
  type M4aLabSetFact,
  type M4aSlotFact,
} from '@swellwright/policy';

import { sealM4aBinding } from './envelope.js';
import { registerM4a, type M4aStepPorts } from './steps.js';

/** The configured lab target, as the server's configuration names it (never an address, a path or a secret). */
export interface M4aPlannerConfig {
  /** `disabled` (the default of a build) plans nothing; `emulator` is the only mode that may. */
  readonly mode: M4aMode;
  readonly targetAlias: string;
  readonly targetEpoch: number;
  readonly admissionGeneration: number;
  readonly labSetRevision: number;
  readonly hostPin: string;
  readonly accessRevision: number;
  readonly destinationRevision: number;
  readonly helperDigest: string;
  /** How long after its request a plan may be admitted (its window opens when it is planned). */
  readonly windowMs: number;
}

/**
 * What the server holds now of the target, as one stored snapshot: the lab set, the scoped state of the slot, the evidence
 * they are and its clock. The envelope names the snapshot by its own ID and expiry, so what was approved is what was read.
 */
export interface M4aPlanningFacts {
  /** The ID of the stored snapshot these facts are (a canonical UUID): the evidence the envelope names. */
  readonly evidenceId: string;
  readonly labSet: M4aLabSetFact;
  /** `null` when no scoped state is held. */
  readonly preimage: M4aSlotFact | null;
  /**
   * When the snapshot was taken, on the control plane's clock: what places it against a later look at the slot (a look
   * not older than the snapshot decides, an older one is superseded by it). A snapshot of unknown or future time is
   * not planned on.
   */
  readonly takenAt: number;
  /** When the evidence the plan rests on stops being enough, on the control plane's clock. */
  readonly evidenceExpiresAt: number;
  /** How far the control plane's clock may be from true time; `null` when that is not bounded. */
  readonly clockUncertaintyMs: number | null;
}

/**
 * The facts of a request. They are read inside the request's transaction, so a source reads stored state and the
 * configuration only: it never makes a network call (an observation of the slot is made, and stored, before).
 */
export interface M4aPlanningFactsSource {
  facts(input: {
    readonly direction: M4aDirection;
    readonly rollbackOfAttemptId: string | null;
    readonly now: number;
  }): Promise<M4aPlanningFacts>;
}

const unusable = (): Promise<never> =>
  Promise.reject(new Error('Planning an M4a run never reaches the receiver or the sender.'));

/** The ports a plan is made with: none of them may be used, so planning cannot reach a host or the store. */
const PLANNING_PORTS: M4aStepPorts = {
  m4a: {
    receiver: {
      mode: 'disabled',
      dispatchCreate: unusable,
      dispatchRemove: unusable,
      observe: unusable,
    },
    sender: {
      reserved: unusable,
      claimDispatch: unusable,
      abandonDispatch: unusable,
      recordSendResult: unusable,
    },
  },
};

const iso = (ms: number): string => new Date(ms).toISOString();

/** A lower-case canonical UUID, the only form the records accept. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

function directionOf(request: CreateM4aRunRequest | RequestM4aRollbackRequest): {
  readonly direction: M4aDirection;
  readonly rollbackOfAttemptId: string | null;
} {
  return 'sourceAttemptId' in request
    ? { direction: 'rollback', rollbackOfAttemptId: request.sourceAttemptId }
    : { direction: 'apply', rollbackOfAttemptId: null };
}

/** The disabled build refuses before anything is planned, read or written. */
function assertEnabled(config: M4aPlannerConfig): void {
  if (config.mode !== 'emulator') {
    throw new M4aRefusedError('m4a_disabled', { reason: 'build_disabled' });
  }
}

/**
 * The planner of the server over its own registries of the M4a steps and workflows (`registerM4a`): a plan is only ever
 * made by the registered definition of the exact key.
 */
export function m4aRunPlanner(
  config: M4aPlannerConfig,
  source: M4aPlanningFactsSource,
): M4aRunPlanner {
  const parsedAlias = M4aTargetAliasSchema.safeParse(config.targetAlias);
  if (!parsedAlias.success || !Number.isSafeInteger(config.windowMs) || config.windowMs <= 0) {
    throw new InvalidDataError('The M4a target is not configured as a planner needs it.');
  }
  const steps = new StepRegistry<M4aStepPorts>();
  const workflows = new WorkflowRegistry<M4aStepPorts>();
  registerM4a(steps, workflows);

  return {
    slotOf: () => {
      try {
        assertEnabled(config);
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
      const slot: M4aTargetSlot = { targetEpoch: config.targetEpoch, slot: M4A_SLOT };
      return Promise.resolve(slot);
    },

    plan: async ({ request, ids, now, guard }): Promise<M4aPlannedRun> => {
      assertEnabled(config);
      const { direction, rollbackOfAttemptId } = directionOf(request);
      const workflowKey = M4A_WORKFLOW_KEYS[direction];
      const ctx: PlanContext<M4aStepPorts> = {
        ports: PLANNING_PORTS,
        signal: new AbortController().signal,
        now: () => now,
      };
      let planned: Awaited<ReturnType<typeof planRun>>;
      try {
        planned = await planRun({
          workflows,
          steps,
          workflowKey,
          params:
            rollbackOfAttemptId === null
              ? { targetAlias: config.targetAlias }
              : { targetAlias: config.targetAlias, rollbackOfAttemptId },
          ctx,
        });
      } catch {
        // A registered definition that cannot plan this request is a refusal: nothing was written.
        throw new InvalidDataError('The registered M4a workflow does not plan this request.');
      }
      const facts = await source.facts({ direction, rollbackOfAttemptId, now });
      // The evidence the envelope names is the snapshot the facts came from, or nothing is planned.
      if (
        typeof facts.evidenceId !== 'string' ||
        !UUID.test(facts.evidenceId) ||
        [ids.runId, ids.attemptId, ids.approvalId].includes(facts.evidenceId) ||
        !Number.isSafeInteger(facts.evidenceExpiresAt) ||
        !Number.isSafeInteger(facts.takenAt) ||
        facts.takenAt > now
      ) {
        throw new InvalidDataError(
          'The facts of the plan name no stored evidence snapshot of their own.',
        );
      }
      const hash = planHash(planned.plan);
      const binding = sealM4aBinding({
        envelopeVersion: M4A_ENVELOPE_VERSION,
        planHash: hash,
        direction,
        action: M4A_ACTION_FOR_DIRECTION[direction],
        runId: ids.runId,
        attemptId: ids.attemptId,
        rollbackOfAttemptId,
        targetEpoch: config.targetEpoch,
        admissionGeneration: config.admissionGeneration,
        labSetRevision: config.labSetRevision,
        evidenceId: facts.evidenceId,
        evidenceExpiresAt: iso(facts.evidenceExpiresAt),
        hostPin: config.hostPin,
        accessRevision: config.accessRevision,
        destinationRevision: config.destinationRevision,
        helperDigest: config.helperDigest,
        slot: M4A_SLOT,
        policyVersion: M4A_POLICY_VERSION,
        notBefore: iso(now),
        notAfter: iso(now + config.windowMs),
      });
      const apply = direction === 'apply';
      const parsed = M4aPlanSchema.safeParse({
        workflowKey,
        workflowVersion: M4A_WORKFLOW_VERSION,
        planHash: hash,
        direction,
        action: binding.action,
        mode: config.mode,
        risk: 'high',
        targetAlias: config.targetAlias,
        expectation: apply ? 'marker_absent' : 'marker_owned_by_attempt',
        verification: apply ? 'fresh_observation_marker_owned' : 'fresh_observation_marker_absent',
        inverse: apply ? M4A_ACTION_FOR_DIRECTION.rollback : null,
        exclusions: [...M4A_EXCLUSIONS],
        approvalMaxAgeSeconds: M4A_APPROVAL_MAX_AGE_SECONDS,
        binding,
      } satisfies M4aPlan);
      if (!parsed.success) {
        throw new InvalidDataError('The M4a plan of this request is not a plan of the contract.');
      }
      const plan = parsed.data;
      // The policy at the plan: everything but the approval, which is still to come. A block refuses the request.
      const decision = evaluateM4aAdmission({
        stage: 'plan',
        mode: config.mode,
        plan,
        approval: null,
        guard,
        time: { now, uncertaintyMs: facts.clockUncertaintyMs },
        current: {
          planHash: hash,
          envelopeHash: binding.envelopeHash,
          targetEpoch: config.targetEpoch,
          admissionGeneration: config.admissionGeneration,
          hostPin: config.hostPin,
          accessRevision: config.accessRevision,
          destinationRevision: config.destinationRevision,
          helperDigest: config.helperDigest,
        },
        labSet: facts.labSet,
        preimage: facts.preimage,
      });
      if (decision.error !== null) {
        throw new M4aRefusedError(decision.error.code, decision.error.details);
      }
      if (planned.risk !== 'high') {
        throw new InvalidDataError('An M4a workflow is high risk.');
      }
      return { runPlan: planned.plan, risk: planned.risk, plan };
    },
  };
}
