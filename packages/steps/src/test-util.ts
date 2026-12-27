// What the tests of this package share: plans and envelopes for the emulator's target, a control plane in memory and the
// context a step is given. Synthetic values only. Not part of the package (`files` leaves it out).

import {
  M4A_FIXTURES,
  M4A_SLOT,
  M4A_WORKFLOW_KEYS,
  type M4aBinding,
  type M4aDirection,
  type M4aPlan,
} from '@swellwright/contracts';
import { sha256Hex, type StepContext } from '@swellwright/engine';
import type { M4aApprovalFact } from '@swellwright/policy';

import type { M4aReceiverEmulator } from './emulator/receiver.js';
import { sealM4aBinding } from './m4a/envelope.js';
import type { M4aApprovalClaim, M4aDispatchRequest, M4aReceiverPort } from './m4a/port.js';
import type {
  M4aDispatchAbandon,
  M4aDispatchAbandonRequest,
  M4aDispatchClaim,
  M4aDispatchClaimRequest,
  M4aSendResultRequest,
  M4aSendResultWrite,
  M4aSenderFacts,
  M4aSenderPort,
  M4aStepPorts,
} from './m4a/steps.js';

export const id = (n: number): string =>
  `0193f5a0-7b3c-7000-8000-${n.toString(16).padStart(12, '0')}`;

const FIXTURE = M4A_FIXTURES.runs.succeeded.plan;

export interface Envelope {
  readonly plan: M4aPlan;
  readonly binding: M4aBinding;
  readonly claim: M4aApprovalClaim;
  readonly fact: M4aApprovalFact;
  readonly request: M4aDispatchRequest;
}

export interface EnvelopeOptions {
  /** The window and the evidence. The defaults are 10:00 to 11:00 and 10:45, as in the examples of the contract. */
  readonly notBefore?: string;
  readonly notAfter?: string;
  readonly evidenceExpiresAt?: string;
  /** When the approval was decided; 10:00 by default, so it ends at 10:15. */
  readonly decidedAt?: string;
  readonly admissionGeneration?: number;
  readonly targetEpoch?: number;
  readonly accessRevision?: number;
  readonly destinationRevision?: number;
  readonly labSetRevision?: number;
  readonly helperDigest?: string;
  /** Another approval than the attempt's own (to present one approval for two attempts). */
  readonly approvalId?: string;
  readonly selfApproval?: boolean;
  readonly selfApprovalConfirmed?: boolean;
}

/**
 * An envelope for attempt `n` of the emulator's target: run `id(n)`, attempt `id(n + 1)`, evidence `id(n + 2)`, approval
 * `id(n + 3)`. A rollback names the create attempt it undoes.
 */
export function envelope(
  emulator: M4aReceiverEmulator,
  direction: M4aDirection,
  n: number,
  options: EnvelopeOptions & { readonly rollbackOfAttemptId?: string } = {},
): Envelope {
  const apply = direction === 'apply';
  const planHash = sha256Hex(`synthetic plan ${String(n)}`);
  const binding = sealM4aBinding({
    envelopeVersion: 1,
    planHash,
    direction,
    action: apply ? 'lab.marker.create.v1' : 'lab.marker.remove.v1',
    runId: id(n),
    attemptId: id(n + 1),
    rollbackOfAttemptId: apply ? null : (options.rollbackOfAttemptId ?? null),
    targetEpoch: options.targetEpoch ?? emulator.epoch,
    admissionGeneration: options.admissionGeneration ?? emulator.admissionGeneration,
    labSetRevision: options.labSetRevision ?? FIXTURE.binding.labSetRevision,
    evidenceId: id(n + 2),
    evidenceExpiresAt: options.evidenceExpiresAt ?? '2026-12-26T10:45:00Z',
    hostPin: FIXTURE.binding.hostPin,
    accessRevision: options.accessRevision ?? FIXTURE.binding.accessRevision,
    destinationRevision: options.destinationRevision ?? FIXTURE.binding.destinationRevision,
    helperDigest: options.helperDigest ?? FIXTURE.binding.helperDigest,
    slot: M4A_SLOT,
    policyVersion: 1,
    notBefore: options.notBefore ?? '2026-12-26T10:00:00Z',
    notAfter: options.notAfter ?? '2026-12-26T11:00:00Z',
  });
  const plan: M4aPlan = {
    ...FIXTURE,
    workflowKey: M4A_WORKFLOW_KEYS[direction],
    planHash,
    direction,
    action: binding.action,
    expectation: apply ? 'marker_absent' : 'marker_owned_by_attempt',
    verification: apply ? 'fresh_observation_marker_owned' : 'fresh_observation_marker_absent',
    inverse: apply ? 'lab.marker.remove.v1' : null,
    targetAlias: FIXTURE.targetAlias,
    binding,
  };
  const claim: M4aApprovalClaim = {
    id: options.approvalId ?? id(n + 3),
    planHash,
    envelopeHash: binding.envelopeHash,
    decidedAt: options.decidedAt ?? '2026-12-26T10:00:00Z',
    decidedBy: 'interactive_owner',
    stepUp: true,
    selfApproval: options.selfApproval ?? false,
    selfApprovalConfirmed: options.selfApprovalConfirmed ?? false,
  };
  const fact: M4aApprovalFact = { ...claim, decision: 'approved', revocation: 'none' };
  return { plan, binding, claim, fact, request: { binding, approval: claim } };
}

/** What the control plane holds for the attempt: everything current, the guard held for it. */
export function senderFacts(
  emulator: M4aReceiverEmulator,
  sealed: Envelope,
  fields: Partial<M4aSenderFacts> = {},
): M4aSenderFacts {
  const { binding } = sealed;
  return {
    plan: sealed.plan,
    approval: sealed.fact,
    current: {
      planHash: binding.planHash,
      envelopeHash: binding.envelopeHash,
      targetEpoch: emulator.epoch,
      admissionGeneration: emulator.admissionGeneration,
      hostPin: binding.hostPin,
      accessRevision: binding.accessRevision,
      destinationRevision: binding.destinationRevision,
      helperDigest: binding.helperDigest,
    },
    labSet: {
      revision: binding.labSetRevision,
      member: {
        targetAlias: sealed.plan.targetAlias,
        targetEpoch: binding.targetEpoch,
        hostPin: binding.hostPin,
        identity: 'verified',
        tag: 'sw-lab',
        scope: [M4A_SLOT],
      },
    },
    preimage:
      binding.direction === 'apply'
        ? { slot: 'absent', ownerAttemptId: null, ledger: 'consistent' }
        : {
            slot: 'present_owned',
            ownerAttemptId: binding.rollbackOfAttemptId,
            ledger: 'consistent',
          },
    guard: { state: 'held', attemptId: binding.attemptId },
    clockUncertaintyMs: 0,
    ...fields,
  };
}

type StoreFault = 'no' | 'throw' | 'commit_then_throw';

/**
 * The control plane in memory: what is reserved for which run, which attempt holds the guard of the slot, and every
 * transition it made. A claim and an abandonment are one compare-and-set each, from `reserved` to `dispatched` or to
 * `abandoned`, that also reads the fence and the guard: as the store must make them, in one transaction (ADR 0057, slice 3).
 */
export class MemorySender implements M4aSenderPort {
  /** The attempts whose claim was granted, in order: each send that became possible. */
  readonly dispatched: string[] = [];
  /** The attempts closed without a send, in order. */
  readonly abandoned: string[] = [];
  /** Every answer it gave, in order. */
  readonly answers: (M4aDispatchClaim['kind'] | M4aDispatchAbandon['kind'])[] = [];
  /** `throw`: the store fails before the transition; `commit_then_throw`: it commits and the answer is lost. */
  failClaim: StoreFault = 'no';
  failAbandon: StoreFault = 'no';
  /** Called after each read of the facts, before the step acts on them: what changes meanwhile is not in what it read. */
  afterRead: (() => void) | null = null;
  /** Called after each claim's answer, before the step acts on it. */
  afterClaim: (() => void) | null = null;
  /**
   * The approval can no longer be used at the store's clock (its deadline passed, or a revocation took effect): a claim
   * by the owner of a reserved attempt answers `approval_unusable`; an abandonment needs no usable approval.
   */
  approvalEnded = false;
  /** A person asked to cancel the run first: a claim by the owner of a reserved attempt answers `cancel_pending`. */
  cancelPending = false;
  /** `throw`: the record of the send's result fails; `refuse`: the store answers `not_owner`. */
  failResult: 'no' | 'throw' | 'refuse' = 'no';
  /** The results recorded, by attempt. */
  readonly results = new Map<string, M4aSendResultRequest['answer']>();
  /** The token of each winning claim, by attempt: only that answer gave it out. */
  private readonly tokens = new Map<string, string>();
  private readonly reservedFor = new Map<string, M4aSenderFacts>();
  private readonly fences = new Map<string, number>();
  private readonly states = new Map<string, 'reserved' | 'dispatched' | 'abandoned'>();
  /** The attempt that holds the guard of the slot now; `null` when nobody does. */
  private guardHolder: string | null = null;

  reserve(facts: M4aSenderFacts, fence = 1): this {
    const { runId, attemptId } = facts.plan.binding;
    this.reservedFor.set(runId, facts);
    this.fences.set(runId, fence);
    if (!this.states.has(attemptId)) {
      this.states.set(attemptId, 'reserved');
    }
    if (facts.guard.state === 'held') {
      this.guardHolder = facts.guard.attemptId;
    }
    return this;
  }

  /** The run was taken over: only a transition with the new fence is the owner's. */
  setFence(runId: string, fence: number): void {
    this.fences.set(runId, fence);
  }

  /** The guard of the slot moves to another attempt, or is released. */
  moveGuard(attemptId: string | null): void {
    this.guardHolder = attemptId;
  }

  /** Another executor claims the attempt (its own transition, outside this caller's). */
  claimByAnother(attemptId: string): void {
    this.states.set(attemptId, 'dispatched');
    this.dispatched.push(attemptId);
  }

  state(attemptId: string): 'reserved' | 'dispatched' | 'abandoned' | undefined {
    return this.states.get(attemptId);
  }

  reserved(runId: string): Promise<M4aSenderFacts | null> {
    const facts = this.reservedFor.get(runId) ?? null;
    this.afterRead?.();
    return Promise.resolve(facts);
  }

  async claimDispatch(request: M4aDispatchClaimRequest): Promise<M4aDispatchClaim> {
    try {
      return await this.run<M4aDispatchClaim>(this.failClaim, () => {
        const refused = this.refuse(request);
        if (refused !== null) {
          return refused;
        }
        // Only the owner of the reserved attempt hears that its approval ended: it may then close what it never sent.
        if (this.approvalEnded) {
          return { kind: 'approval_unusable' };
        }
        if (this.cancelPending) {
          return { kind: 'cancel_pending' };
        }
        this.states.set(request.attemptId, 'dispatched');
        this.dispatched.push(request.attemptId);
        const sendToken = id(0xf000 + this.dispatched.length);
        this.tokens.set(request.attemptId, sendToken);
        return { kind: 'claimed', sendToken };
      });
    } finally {
      this.afterClaim?.();
    }
  }

  abandonDispatch(request: M4aDispatchAbandonRequest): Promise<M4aDispatchAbandon> {
    return this.run(this.failAbandon, () => {
      const refused = this.refuse(request);
      if (refused !== null) {
        return refused;
      }
      this.states.set(request.attemptId, 'abandoned');
      this.abandoned.push(request.attemptId);
      return { kind: 'abandoned' } as const;
    });
  }

  recordSendResult(request: M4aSendResultRequest): Promise<M4aSendResultWrite> {
    if (this.failResult === 'throw') {
      return Promise.reject(new Error('the store is down'));
    }
    if (
      this.failResult === 'refuse' ||
      this.tokens.get(request.attemptId) !== request.sendToken ||
      this.fences.get(request.runId) !== request.fence ||
      this.results.has(request.attemptId)
    ) {
      return Promise.resolve({ kind: 'not_owner' });
    }
    this.results.set(request.attemptId, structuredClone(request.answer));
    return Promise.resolve({ kind: 'recorded', replayed: false });
  }

  private run<T extends M4aDispatchClaim | M4aDispatchAbandon>(
    fault: StoreFault,
    transition: () => T,
  ): Promise<T> {
    if (fault === 'throw') {
      return Promise.reject(new Error('the store is down'));
    }
    // Synchronous, so nothing comes between the reads and the write: one transaction.
    const answer = transition();
    this.answers.push(answer.kind);
    if (fault === 'commit_then_throw') {
      return Promise.reject(new Error('the answer of the store was lost'));
    }
    return Promise.resolve(answer);
  }

  /** Why this transition is not this caller's, read in the transaction that would make it; `null` when it is. */
  private refuse(
    request: M4aDispatchClaimRequest,
  ): { readonly kind: 'not_owner' } | { readonly kind: 'not_reserved' } | null {
    const facts = this.reservedFor.get(request.runId);
    if (facts?.plan.binding.attemptId !== request.attemptId) {
      return { kind: 'not_reserved' };
    }
    if (
      this.states.get(request.attemptId) !== 'reserved' ||
      facts.plan.binding.envelopeHash !== request.envelopeHash ||
      this.fences.get(request.runId) !== request.fence ||
      this.guardHolder !== request.attemptId
    ) {
      return { kind: 'not_owner' };
    }
    return null;
  }
}

/** The context the engine gives a step, with the emulator's true time as the clock of the control plane. */
export function stepContext(
  runId: string,
  receiver: M4aReceiverPort,
  sender: M4aSenderPort,
  now: () => number,
): StepContext<M4aStepPorts> {
  return {
    runId,
    stepIndex: 0,
    attempt: 1,
    fence: 1,
    remoteId: `${runId}-0`,
    ports: { m4a: { receiver, sender } },
    signal: new AbortController().signal,
    now,
  };
}

export const at = (iso: string): number => Date.parse(iso);
