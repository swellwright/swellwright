// The steps and workflows of M4a (ADR 0057): create the marker, remove it, and look at the slot.
//
// The workflows have the immutable keys of the contract, `lab.marker.apply.v1` (create, then a fresh observation that verifies
// it) and `lab.marker.rollback.v1` (remove the marker of one exact create attempt, then a fresh observation). What a step is
// given is in the plan and in its hash: the alias of the configured target, the fixed slot, and for a remove the create
// attempt it undoes; never a host, a path, a command or a credential.
//
// A step sends only what the control plane reserved for its run (`M4aSenderPort.reserved`), asks the policy once more just
// before it sends, wins the one atomic claim of the attempt, and then sends once. It never sends again: the create and the
// remove are not idempotent and declare no reconcile, so an interrupted step waits for a person (ADR 0048).
//
// Its output keeps apart what this call did (`dispatch`, `answer`) and what is known about the attempt (`result`). The
// attempt has a final outcome only when the store closed it without a send (`abandonDispatch`), or when the receiver
// answered this call for this attempt, this envelope and the expected effect; a refusal of the sender that the store did not
// make final, a lost claim, a rejected delivery or any other answer leaves it `unknown`. The outcome of the attempt and the
// guard are the store's and the orchestration's (ADR 0057, slices 3 and 4); nothing registers these workflows in a build.

import { z } from 'zod';

import {
  M4A_SLOT,
  M4A_WORKFLOW_KEYS,
  M4aAdmissionSchema,
  M4aObservationViewSchema,
  M4aTargetAliasSchema,
  M4aUncertaintySchema,
  type M4aDirection,
  type M4aObservationView,
  type M4aPlan,
} from '@swellwright/contracts';
import {
  callStep,
  canonicalJson,
  defineStep,
  serverResource,
  uuidv7,
  type StepContext,
  type StepRegistry,
  type Workflow,
  type WorkflowRegistry,
} from '@swellwright/engine';
import {
  evaluateM4aAdmission,
  type M4aApprovalFact,
  type M4aGuardFact,
  type M4aLabSetFact,
  type M4aRevisionFacts,
  type M4aSlotFact,
} from '@swellwright/policy';

import {
  M4A_EFFECTS,
  M4aDispatchResultSchema,
  M4aIdSchema,
  M4aObserveResultSchema,
  M4aRefusalSchema,
  m4aPolicyRefusal,
  m4aRefusal,
  type M4aApprovalClaim,
  type M4aDispatchResult,
  type M4aEffect,
  type M4aObserveResult,
  type M4aReceiverPort,
  type M4aRefusal,
} from './port.js';

/** The registry keys of the steps. The create and the remove have the keys of their actions. */
export const M4A_STEP_KEYS = {
  create: 'lab.marker.create.v1',
  remove: 'lab.marker.remove.v1',
  observe: 'lab.marker.observe.v1',
} as const;

/**
 * What the control plane holds for the attempt that was reserved for a run, as the policy reads it. The store builds it;
 * the step never reads the database.
 */
export interface M4aSenderFacts {
  readonly plan: M4aPlan;
  readonly approval: M4aApprovalFact;
  readonly current: M4aRevisionFacts;
  readonly labSet: M4aLabSetFact;
  readonly preimage: M4aSlotFact | null;
  readonly guard: M4aGuardFact;
  /** How far the clock of the control plane may be from true time; `null` when that is not known. */
  readonly clockUncertaintyMs: number | null;
}

/**
 * What an executor asks for when it is about to send an attempt, or to close it without a send. Both transitions take the
 * same request.
 */
export interface M4aDispatchClaimRequest {
  readonly runId: string;
  readonly attemptId: string;
  /** The envelope the executor would send; a reservation of another envelope is not this one. */
  readonly envelopeHash: string;
  /** The fence of the executor's claim on the run (ADR 0048): a stale executor is not the owner. */
  readonly fence: number;
  /** When the call was made, on the clock of the control plane. */
  readonly at: string;
}
export type M4aDispatchAbandonRequest = M4aDispatchClaimRequest;

/**
 * The answer of the one durable transition of an attempt from `reserved` to `dispatched`.
 *   - `claimed`: this call made the transition, now, and recorded that a send became possible. The caller sends exactly once,
 *     and records what came back with the send token of this answer (`recordSendResult`): the store makes the token in
 *     the committed transaction and gives it to nobody else, so only this caller can say what the send did.
 *   - `not_owner`: the transition was refused to this call and nothing changed: the attempt left `reserved` before (it was
 *     claimed or abandoned, by another executor or an earlier try), the caller's fence or envelope is not the reservation's,
 *     or the guard of the slot is not held by this attempt now. The caller sends nothing and records nothing about the
 *     attempt: the delivery of whoever claimed it may be in flight.
 *   - `approval_unusable`: the attempt is still reserved and this caller's (run, envelope, fence and guard), but its
 *     approval can no longer be used on the store's clock (the deadline passed, or a revocation took effect). Nothing
 *     changed and nothing is sent. The caller closes the attempt through `abandonDispatch`, and the attempt is closed
 *     only when that answers `abandoned`; this answer by itself is not an outcome.
 *   - `cancel_pending`: as `approval_unusable`, but a person asked to cancel the run first: nothing is sent, and the caller
 *     closes the attempt through `abandonDispatch`.
 *   - `not_reserved`: the store holds no reservation of this attempt for this run. The caller sends nothing; it is not an
 *     outcome of the attempt either (it contradicts the facts the store gave), so the answer is unknown.
 * A call that throws has an unknown outcome (the transition may have committed): the caller sends nothing, the answer is
 * unknown, the guard stays held, and the attempt is read back by its original ID, never sent again. It has no send token,
 * so it can never record a result either.
 */
export type M4aDispatchClaim =
  | { readonly kind: 'claimed'; readonly sendToken: string }
  | { readonly kind: 'not_owner' }
  | { readonly kind: 'approval_unusable' }
  | { readonly kind: 'cancel_pending' }
  | { readonly kind: 'not_reserved' };

/** What the winner of a claim records about its send: the receiver's answer as it was read, or null for none. */
export interface M4aSendResultRequest {
  readonly runId: string;
  readonly attemptId: string;
  readonly fence: number;
  /** The token of this caller's `claimed` answer. */
  readonly sendToken: string;
  readonly answer: M4aDispatchResult | null;
}

/** `recorded` (or exactly this was recorded before: `replayed`), or `not_owner`: nothing was written. */
export type M4aSendResultWrite =
  { readonly kind: 'recorded'; readonly replayed: boolean } | { readonly kind: 'not_owner' };

/**
 * The answer of the one durable transition of an attempt from `reserved` to `abandoned`: closed for good without a send.
 *   - `abandoned`: this call made the transition, now. No claim of the attempt can succeed afterwards, so nothing was or will
 *     be sent under it, and the refusal of the sender is the outcome of the attempt.
 *   - `not_owner` and `not_reserved`: as for a claim. Nothing changed, and nothing is known about the attempt.
 * A call that throws has an unknown outcome: the attempt may or may not be closed, and the answer is unknown.
 */
export type M4aDispatchAbandon =
  | { readonly kind: 'abandoned' }
  | { readonly kind: 'not_owner' }
  | { readonly kind: 'not_reserved' };

/** The control plane, as a step reaches it. The store implements it (ADR 0057, slice 3). */
export interface M4aSenderPort {
  /** The attempt reserved for this run, with its approval and the current facts; `null` when nothing is reserved. */
  reserved(runId: string): Promise<M4aSenderFacts | null>;
  /**
   * One atomic compare-and-set, in one transaction: from `reserved` (this run, this attempt, this envelope, this fence, and
   * the guard of the slot held by this attempt, read in the same transaction) to `dispatched`, recording `at`. Of any number
   * of concurrent callers of `claimDispatch` and `abandonDispatch` on one attempt exactly one makes a transition; every
   * other caller, then and later, gets `not_owner`.
   */
  claimDispatch(request: M4aDispatchClaimRequest): Promise<M4aDispatchClaim>;
  /**
   * The same compare-and-set from `reserved` to `abandoned`, under the same conditions, and exclusive with
   * `claimDispatch`: only an attempt that was never claimed can be abandoned, and once it is no claim ever succeeds.
   */
  abandonDispatch(request: M4aDispatchAbandonRequest): Promise<M4aDispatchAbandon>;
  /**
   * The winner's record of what its send did, once, under its live hold. An outcome after a send stands only on it: the
   * hold that claimed settles nothing before it, and a later holder may record `lost` but never another answer.
   */
  recordSendResult(request: M4aSendResultRequest): Promise<M4aSendResultWrite>;
}

export interface M4aStepPorts {
  readonly m4a: {
    readonly receiver: M4aReceiverPort;
    readonly sender: M4aSenderPort;
  };
}

const AttemptId = M4aIdSchema;

export const M4aMarkerStepInputSchema = z.strictObject({
  targetAlias: M4aTargetAliasSchema,
  slot: z.literal(M4A_SLOT),
});
export type M4aMarkerStepInput = z.infer<typeof M4aMarkerStepInputSchema>;

export const M4aRemoveStepInputSchema = z.strictObject({
  targetAlias: M4aTargetAliasSchema,
  slot: z.literal(M4A_SLOT),
  /** The exact successful create attempt that the remove undoes. */
  rollbackOfAttemptId: AttemptId,
});
export type M4aRemoveStepInput = z.infer<typeof M4aRemoveStepInputSchema>;

export const M4aObserveStepInputSchema = z.strictObject({
  targetAlias: M4aTargetAliasSchema,
  slot: z.literal(M4A_SLOT),
  purpose: z.enum(['verify_apply', 'verify_rollback']),
});
export type M4aObserveStepInput = z.infer<typeof M4aObserveStepInputSchema>;

/**
 * What this call of the step did, which is not what happened to the attempt:
 *   - `no_attempt`: the store gave no attempt for the run; nothing was sent.
 *   - `abandoned`: this call closed the attempt in the store without a send (`abandonDispatch` answered `abandoned`).
 *   - `not_reserved`, `not_owner`: the store refused this call its transition; nothing was sent.
 *   - `claim_unknown`, `abandon_unknown`: the store's answer is unknown; nothing was sent by this call.
 *   - `sent`: this call claimed the attempt and handed the request to the receiver once. What came back is final only
 *     once the store recorded it as this winner's result: when that write is refused or its answer is unknown, the result
 *     is `unknown` (the receiver's answer is still kept in `answer`).
 */
export const M4A_DISPATCH_STATES = [
  'no_attempt',
  'abandoned',
  'not_reserved',
  'not_owner',
  'claim_unknown',
  'abandon_unknown',
  'sent',
] as const;
export type M4aDispatchState = (typeof M4A_DISPATCH_STATES)[number];

/**
 * What is known about the outcome of the attempt. `refused` and `terminal` are final, and only two things make them so: the
 * store closed the attempt without a send (`abandoned`), or the receiver answered this call for this attempt, this envelope
 * and the effect the attempt was for (a refusal only with its place in the receiver order: one the receiver could not record
 * is not final). Everything else is `unknown`.
 */
export const M4aAttemptResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('refused'),
    refusal: M4aRefusalSchema,
    replayed: z.boolean(),
    receiverSeq: z.number().int().min(1).nullable(),
  }),
  z.strictObject({
    kind: z.literal('terminal'),
    effect: z.enum(M4A_EFFECTS),
    admission: M4aAdmissionSchema,
    replayed: z.boolean(),
  }),
  z.strictObject({ kind: z.literal('unknown'), uncertainty: M4aUncertaintySchema }),
]);
export type M4aAttemptResult = z.infer<typeof M4aAttemptResultSchema>;

export const M4aDispatchStepOutputSchema = z
  .strictObject({
    /** The attempt the store gave for the run, `null` when it gave none. */
    attemptId: AttemptId.nullable(),
    /** What this call did. */
    dispatch: z.enum(M4A_DISPATCH_STATES),
    /** Why this call decided not to send, when it did; it is the outcome of the attempt only when the attempt was abandoned. */
    senderRefusal: M4aRefusalSchema.nullable(),
    /** What the receiver answered this call, as it came; `null` when nothing was sent or nothing readable came back. */
    answer: M4aDispatchResultSchema.nullable(),
    /** What is known about the attempt. */
    result: M4aAttemptResultSchema,
  })
  .superRefine((output, ctx) => {
    const issue = (path: string, message: string) => {
      ctx.addIssue({ code: 'custom', path: [path], message });
    };
    if ((output.dispatch === 'no_attempt') !== (output.attemptId === null)) {
      issue('attemptId', 'Only a call that was given no attempt names none.');
    }
    if (output.dispatch !== 'sent' && output.answer !== null) {
      issue('answer', 'Only a call that sent has an answer of the receiver.');
    }
    if (output.dispatch === 'abandoned') {
      if (
        output.senderRefusal === null ||
        output.result.kind !== 'refused' ||
        canonicalJson(output.result.refusal) !== canonicalJson(output.senderRefusal)
      ) {
        issue('result', 'An abandoned attempt is refused, for the reason of the sender.');
      }
      return;
    }
    if (output.result.kind === 'unknown') {
      return;
    }
    // Final, and not abandoned: only a bound answer of the receiver to this call.
    const answer = output.answer;
    if (
      output.dispatch !== 'sent' ||
      answer?.kind !== output.result.kind ||
      answer.attemptId !== output.attemptId
    ) {
      issue('result', 'Only the store or a bound answer of the receiver makes an outcome final.');
    }
    if (output.result.kind === 'refused' && output.result.receiverSeq === null) {
      issue('result', 'A refusal of a sent attempt is final only when the receiver recorded it.');
    }
    // And it is that answer's refusal, at that answer's place in the receiver order, and nothing else.
    if (
      output.result.kind === 'refused' &&
      answer?.kind === 'refused' &&
      (canonicalJson(output.result.refusal) !== canonicalJson(answer.refusal) ||
        output.result.replayed !== answer.replayed ||
        output.result.receiverSeq !== answer.receiverSeq)
    ) {
      issue('result', 'A final refusal is the one the receiver gave, as it gave it.');
    }
  });
export type M4aDispatchStepOutput = z.infer<typeof M4aDispatchStepOutputSchema>;

export const M4aObserveStepOutputSchema = z.strictObject({
  result: M4aObserveResultSchema,
  /** The observation as the API shows it, when the receiver answered. */
  observation: M4aObservationViewSchema.nullable(),
});
export type M4aObserveStepOutput = z.infer<typeof M4aObserveStepOutputSchema>;

const iso = (ms: number): string => new Date(ms).toISOString();

/** This call sent nothing and knows nothing final about the attempt. */
const nothingSent = (
  attemptId: string | null,
  dispatch: Exclude<M4aDispatchState, 'abandoned' | 'sent'>,
  senderRefusal: M4aRefusal | null = null,
): M4aDispatchStepOutput => ({
  attemptId,
  dispatch,
  senderRefusal,
  answer: null,
  result: { kind: 'unknown', uncertainty: 'send' },
});

const EXPECTED_EFFECT: Readonly<Record<M4aDirection, M4aEffect>> = {
  apply: 'created',
  rollback: 'removed',
};

/**
 * What a receiver's answer to a dispatch says about the attempt of `binding`, the one rule that the step and the recovery
 * of an executor share (ADR 0057, "What a receiver answer proves"). Pure: it reads nothing but its arguments. `null` is a
 * send whose answer could not be read: unknown. A refusal or a terminal answer is final only when it names this attempt and
 * this envelope (a refusal only with its place in the receiver order), and a terminal one the effect of `direction`;
 * anything else, a rejected delivery included, is unknown.
 */
export function classifyM4aAnswer(
  answer: M4aDispatchResult | null,
  binding: M4aPlan['binding'],
  direction: M4aDirection,
): M4aAttemptResult {
  if (answer === null) {
    return { kind: 'unknown', uncertainty: 'admission' };
  }
  if (answer.kind === 'unknown') {
    return { kind: 'unknown', uncertainty: answer.uncertainty };
  }
  if (answer.kind === 'rejected') {
    // One delivery was not taken; the attempt is not closed by that.
    return { kind: 'unknown', uncertainty: 'admission' };
  }
  if (answer.attemptId !== binding.attemptId || answer.envelopeHash !== binding.envelopeHash) {
    return { kind: 'unknown', uncertainty: 'admission' };
  }
  if (answer.kind === 'refused') {
    const { refusal, replayed, receiverSeq } = answer;
    if (receiverSeq === null) {
      // The receiver could not record the refusal: no ledger entry makes it final, so a claimed attempt is not known to
      // have had no effect (the store keeps its guard; the attempt is lost).
      return { kind: 'unknown', uncertainty: 'admission' };
    }
    // A copy: what the caller does to its answer afterwards is not in the result.
    return { kind: 'refused', refusal: structuredClone(refusal), replayed, receiverSeq };
  }
  if (answer.effect !== EXPECTED_EFFECT[direction]) {
    return { kind: 'unknown', uncertainty: 'effect' };
  }
  const { effect, admission, replayed } = answer;
  return { kind: 'terminal', effect, admission: { ...admission }, replayed };
}

/** The claim the receiver is given. `null` when the fact is not a granted decision (the policy refused it already). */
function approvalClaim(fact: M4aApprovalFact): M4aApprovalClaim | null {
  if (
    fact.decision !== 'approved' ||
    fact.decidedAt === null ||
    fact.decidedBy !== 'interactive_owner' ||
    !fact.stepUp
  ) {
    return null;
  }
  return {
    id: fact.id,
    planHash: fact.planHash,
    envelopeHash: fact.envelopeHash,
    decidedAt: fact.decidedAt,
    decidedBy: 'interactive_owner',
    stepUp: true,
    selfApproval: fact.selfApproval,
    selfApprovalConfirmed: fact.selfApprovalConfirmed,
  };
}

/** Whether the reserved plan is the one this step of this run was planned for. */
function belongs(
  ctx: StepContext<M4aStepPorts>,
  plan: M4aPlan,
  direction: M4aDirection,
  input: { readonly targetAlias: string; readonly slot: string },
  rollbackOfAttemptId: string | null,
): boolean {
  return (
    plan.binding.runId === ctx.runId &&
    plan.direction === direction &&
    plan.targetAlias === input.targetAlias &&
    plan.binding.slot === input.slot &&
    plan.binding.rollbackOfAttemptId === rollbackOfAttemptId
  );
}

async function dispatch(
  ctx: StepContext<M4aStepPorts>,
  direction: M4aDirection,
  input: M4aMarkerStepInput,
  rollbackOfAttemptId: string | null,
): Promise<M4aDispatchStepOutput> {
  const { receiver, sender } = ctx.ports.m4a;
  const facts = await sender.reserved(ctx.runId);
  if (facts === null) {
    return nothingSent(null, 'no_attempt', m4aRefusal('not_reserved', 'm4a_commit_unknown', {}));
  }
  const { plan } = facts;
  const attemptId = plan.binding.attemptId;
  if (plan.binding.runId !== ctx.runId) {
    // The store gave an attempt of another run: this call has nothing of its own to send or to close.
    return nothingSent(
      null,
      'no_attempt',
      m4aRefusal('binding_mismatch', 'm4a_unsupported_action'),
    );
  }
  const transition = {
    runId: ctx.runId,
    attemptId,
    envelopeHash: plan.binding.envelopeHash,
    fence: ctx.fence,
  };
  /**
   * The call decided not to send. That is the outcome of the attempt only if the store closes the attempt now, atomically
   * and exclusively with any claim: a first executor may have sent it, with its answer lost, and the reason this call has
   * (an approval that ran out meanwhile) says nothing about that delivery.
   */
  const close = async (refusal: M4aRefusal): Promise<M4aDispatchStepOutput> => {
    let closed: M4aDispatchAbandon;
    try {
      closed = await sender.abandonDispatch({ ...transition, at: iso(ctx.now()) });
    } catch {
      return nothingSent(attemptId, 'abandon_unknown', refusal);
    }
    if (closed.kind !== 'abandoned') {
      return nothingSent(attemptId, closed.kind, refusal);
    }
    return {
      attemptId,
      dispatch: 'abandoned',
      senderRefusal: refusal,
      answer: null,
      result: { kind: 'refused', refusal, replayed: false, receiverSeq: null },
    };
  };
  if (!belongs(ctx, plan, direction, input, rollbackOfAttemptId)) {
    return close(m4aRefusal('binding_mismatch', 'm4a_unsupported_action'));
  }
  // The last look of the sender. It is not proof of anything at the receiver (a sender can pause after it), only a reason
  // not to send what is already known to be refused.
  const decision = evaluateM4aAdmission({
    stage: 'dispatch',
    mode: receiver.mode,
    plan,
    approval: facts.approval,
    guard: facts.guard,
    time: { now: ctx.now(), uncertaintyMs: facts.clockUncertaintyMs },
    current: facts.current,
    labSet: facts.labSet,
    preimage: facts.preimage,
  });
  const approval = approvalClaim(facts.approval);
  if (decision.error !== null || approval === null) {
    return close(
      decision.error === null
        ? m4aRefusal('sender_policy', 'm4a_admission_refused', { reason: 'authority_unavailable' })
        : m4aPolicyRefusal('sender_policy', decision),
    );
  }
  // The one transition that decides who sends. Losing it, or not knowing whether it was won, is not a refusal: the attempt
  // may be on its way under another executor's claim.
  let claim: M4aDispatchClaim;
  try {
    claim = await sender.claimDispatch({ ...transition, at: iso(ctx.now()) });
  } catch {
    return nothingSent(attemptId, 'claim_unknown');
  }
  if (claim.kind === 'approval_unusable' || claim.kind === 'cancel_pending') {
    // The approval ended between this call's own look and the claim, on the store's clock, or a person asked to cancel
    // the run first: either way the approval no longer authorizes a send. The attempt is still this call's and was never
    // sent: it closes it, and only an `abandoned` answer of the store makes that so.
    return close(
      m4aRefusal('sender_policy', 'm4a_admission_refused', { reason: 'authority_unavailable' }),
    );
  }
  if (claim.kind !== 'claimed') {
    return nothingSent(attemptId, claim.kind);
  }
  let answer: M4aDispatchResult | null;
  let result: M4aAttemptResult;
  try {
    const request = { binding: plan.binding, approval };
    const raw =
      direction === 'apply'
        ? await receiver.dispatchCreate(request)
        : await receiver.dispatchRemove(request);
    const parsed = M4aDispatchResultSchema.safeParse(raw);
    // An answer that cannot be read proves nothing about what happened.
    answer = parsed.success ? parsed.data : null;
    result = classifyM4aAnswer(answer, plan.binding, direction);
  } catch {
    answer = null;
    result = { kind: 'unknown', uncertainty: 'send' };
  }
  // What came back is this winner's to record, with the token only its committed claim gave it. Without that record no
  // outcome may stand on the answer, so a refused or unknown write leaves the result unknown.
  let recorded: M4aSendResultWrite | null;
  try {
    recorded = await sender.recordSendResult({
      runId: ctx.runId,
      attemptId,
      fence: ctx.fence,
      sendToken: claim.sendToken,
      answer,
    });
  } catch {
    recorded = null;
  }
  if (recorded?.kind !== 'recorded' && result.kind !== 'unknown') {
    result = { kind: 'unknown', uncertainty: 'admission' };
  }
  return { attemptId, dispatch: 'sent', senderRefusal: null, answer, result };
}

const markerPlan = (input: M4aMarkerStepInput, kind: string, summary: string) =>
  Promise.resolve([{ kind, target: `${input.targetAlias}:${input.slot}`, summary }]);

export const m4aCreateStep = defineStep<M4aMarkerStepInput, M4aDispatchStepOutput, M4aStepPorts>({
  key: M4A_STEP_KEYS.create,
  title: (_, input) => `Create the marker on ${input.targetAlias}`,
  estimateSeconds: () => 5,
  locks: (_, input) => [serverResource(input.targetAlias)],
  plan: (_, input) =>
    markerPlan(
      input,
      'lab.marker.create',
      'Create the marker in the empty slot; any entry already there blocks it.',
    ),
  apply: (ctx, input) => dispatch(ctx, 'apply', input, null),
  // Never sent again by the engine: an interrupted create waits for a person.
  idempotent: false,
  input: M4aMarkerStepInputSchema,
  output: M4aDispatchStepOutputSchema,
});

export const m4aRemoveStep = defineStep<M4aRemoveStepInput, M4aDispatchStepOutput, M4aStepPorts>({
  key: M4A_STEP_KEYS.remove,
  title: (_, input) => `Remove the marker of one create attempt on ${input.targetAlias}`,
  estimateSeconds: () => 5,
  locks: (_, input) => [serverResource(input.targetAlias)],
  plan: (_, input) =>
    markerPlan(
      input,
      'lab.marker.remove',
      'Remove the marker that the named create attempt made, and nothing else.',
    ),
  apply: (ctx, input) =>
    dispatch(
      ctx,
      'rollback',
      { targetAlias: input.targetAlias, slot: input.slot },
      input.rollbackOfAttemptId,
    ),
  idempotent: false,
  input: M4aRemoveStepInputSchema,
  output: M4aDispatchStepOutputSchema,
});

async function observe(
  ctx: StepContext<M4aStepPorts>,
  input: M4aObserveStepInput,
): Promise<M4aObserveStepOutput> {
  const { receiver, sender } = ctx.ports.m4a;
  const facts = await sender.reserved(ctx.runId);
  const direction: M4aDirection = input.purpose === 'verify_apply' ? 'apply' : 'rollback';
  if (facts === null) {
    return {
      result: { kind: 'refused', refusal: m4aRefusal('not_reserved', 'm4a_commit_unknown') },
      observation: null,
    };
  }
  const { plan, current } = facts;
  if (!belongs(ctx, plan, direction, input, plan.binding.rollbackOfAttemptId)) {
    return {
      result: {
        kind: 'refused',
        refusal: m4aRefusal('binding_mismatch', 'm4a_unsupported_action'),
      },
      observation: null,
    };
  }
  // The reading is dated when it was asked for, not when its answer arrived: the receiver read the slot somewhere between
  // the two, and an answer that was delayed must not look fresher than it is.
  const askedAt = ctx.now();
  let result: M4aObserveResult;
  try {
    const answer = await receiver.observe({
      targetEpoch: plan.binding.targetEpoch,
      attempt: { binding: plan.binding },
      accessRevision: current.accessRevision,
      destinationRevision: current.destinationRevision,
      helperDigest: current.helperDigest,
    });
    const parsed = M4aObserveResultSchema.safeParse(answer);
    result = parsed.success ? parsed.data : { kind: 'unknown' };
  } catch {
    result = { kind: 'unknown' };
  }
  if (result.kind !== 'terminal') {
    return { result, observation: null };
  }
  if (
    result.finding.targetEpoch !== plan.binding.targetEpoch ||
    (result.finding.envelopeHash !== null &&
      result.finding.envelopeHash !== plan.binding.envelopeHash)
  ) {
    // A finding about another installation, or another envelope, says nothing about this attempt.
    return { result: { kind: 'unknown' }, observation: null };
  }
  const view: M4aObservationView = {
    id: uuidv7(askedAt),
    attemptId: plan.binding.attemptId,
    purpose: input.purpose,
    observedAt: iso(askedAt),
    targetAlias: plan.targetAlias,
    targetEpoch: result.finding.targetEpoch,
    accessRevision: current.accessRevision,
    destinationRevision: current.destinationRevision,
    slot: result.finding.slot,
    ownerAttemptId: result.finding.ownerAttemptId,
    unrelatedEntries: result.finding.unrelatedEntries,
    noLateWriter: result.finding.noLateWriter,
    ledger: result.finding.ledger,
  };
  const checked = M4aObservationViewSchema.safeParse(view);
  // A finding that contradicts itself (an owned slot on a ledger that is not consistent) is no observation.
  return checked.success
    ? { result, observation: checked.data }
    : { result: { kind: 'unknown' }, observation: null };
}

export const m4aObserveStep = defineStep<M4aObserveStepInput, M4aObserveStepOutput, M4aStepPorts>({
  key: M4A_STEP_KEYS.observe,
  title: (_, input) => `Look at the slot on ${input.targetAlias}`,
  estimateSeconds: () => 2,
  locks: (_, input) => [serverResource(input.targetAlias)],
  plan: () => Promise.resolve([]),
  apply: observe,
  // Read only: looking again changes nothing.
  idempotent: true,
  input: M4aObserveStepInputSchema,
  output: M4aObserveStepOutputSchema,
});

export const M4aApplyParamsSchema = z.strictObject({ targetAlias: M4aTargetAliasSchema });
export type M4aApplyParams = z.infer<typeof M4aApplyParamsSchema>;

export const M4aRollbackParamsSchema = z.strictObject({
  targetAlias: M4aTargetAliasSchema,
  rollbackOfAttemptId: AttemptId,
});
export type M4aRollbackParams = z.infer<typeof M4aRollbackParamsSchema>;

export const m4aApplyWorkflow: Workflow<M4aApplyParams, M4aStepPorts> = {
  key: M4A_WORKFLOW_KEYS.apply,
  risk: 'high',
  params: M4aApplyParamsSchema,
  steps: (_, params) =>
    Promise.resolve([
      callStep(m4aCreateStep, { targetAlias: params.targetAlias, slot: M4A_SLOT }),
      callStep(m4aObserveStep, {
        targetAlias: params.targetAlias,
        slot: M4A_SLOT,
        purpose: 'verify_apply',
      }),
    ]),
};

export const m4aRollbackWorkflow: Workflow<M4aRollbackParams, M4aStepPorts> = {
  key: M4A_WORKFLOW_KEYS.rollback,
  risk: 'high',
  params: M4aRollbackParamsSchema,
  steps: (_, params) =>
    Promise.resolve([
      callStep(m4aRemoveStep, {
        targetAlias: params.targetAlias,
        slot: M4A_SLOT,
        rollbackOfAttemptId: params.rollbackOfAttemptId,
      }),
      callStep(m4aObserveStep, {
        targetAlias: params.targetAlias,
        slot: M4A_SLOT,
        purpose: 'verify_rollback',
      }),
    ]),
};

/** Puts the three steps and the two workflows into the given registries. No build calls it yet. */
export function registerM4a(
  steps: StepRegistry<M4aStepPorts>,
  workflows: WorkflowRegistry<M4aStepPorts>,
): void {
  steps.register(m4aCreateStep).register(m4aRemoveStep).register(m4aObserveStep);
  workflows.register(m4aApplyWorkflow).register(m4aRollbackWorkflow);
}
