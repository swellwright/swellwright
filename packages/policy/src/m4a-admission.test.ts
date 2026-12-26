import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  M4A_ERROR_MESSAGES,
  M4A_FIXTURES,
  M4A_STALE_REASONS,
  M4aErrorSchema,
  type M4aPlan,
} from '@swellwright/contracts';

import {
  M4A_POLICY_VERSION,
  evaluateM4aAdmission,
  m4aApprovalDeadline,
  type M4aAdmissionInput,
  type M4aAdmissionStageInput,
  type M4aApprovalFact,
  type M4aDispatchStageInput,
  type M4aPlanStageInput,
  type M4aPolicyDecision,
} from './m4a-admission.js';

// The examples of the contract are the starting point: an apply plan whose window is 10:00 to 11:00, whose evidence expires
// at 10:45 and whose approval was decided at 10:02, so the approval ends at 10:17; and the rollback that undid it.
const applyPlan = M4A_FIXTURES.runs.succeeded.plan;
const rollbackPlan = M4A_FIXTURES.runs.rolledBack.plan;
const binding = applyPlan.binding;
const at = (iso: string): number => Date.parse(iso);

const approval = (plan: M4aPlan = applyPlan): M4aApprovalFact => ({
  id: '0193f5a0-7b3c-7000-8000-0000000000f1',
  decision: 'approved',
  planHash: plan.planHash,
  envelopeHash: plan.binding.envelopeHash,
  decidedAt: '2026-12-26T10:02:00Z',
  decidedBy: 'interactive_owner',
  stepUp: true,
  selfApproval: false,
  selfApprovalConfirmed: false,
  revocation: 'none',
});

const current = (plan: M4aPlan = applyPlan): M4aDispatchStageInput['current'] => ({
  planHash: plan.planHash,
  envelopeHash: plan.binding.envelopeHash,
  targetEpoch: plan.binding.targetEpoch,
  admissionGeneration: plan.binding.admissionGeneration,
  hostPin: plan.binding.hostPin,
  accessRevision: plan.binding.accessRevision,
  destinationRevision: plan.binding.destinationRevision,
  helperDigest: plan.binding.helperDigest,
});

const labSet = (plan: M4aPlan = applyPlan): M4aDispatchStageInput['labSet'] => ({
  revision: plan.binding.labSetRevision,
  member: {
    targetAlias: plan.targetAlias,
    targetEpoch: plan.binding.targetEpoch,
    hostPin: plan.binding.hostPin,
    identity: 'verified',
    tag: 'sw-lab',
    scope: ['lab-marker'],
  },
});

const absent = { slot: 'absent', ownerAttemptId: null, ledger: 'consistent' } as const;

const dispatch = (fields: Partial<M4aDispatchStageInput> = {}): M4aDispatchStageInput => {
  const plan = fields.plan ?? applyPlan;
  return {
    stage: 'dispatch',
    mode: 'emulator',
    plan,
    approval: approval(plan),
    guard: { state: 'held', attemptId: plan.binding.attemptId },
    time: { now: at('2026-12-26T10:03:00Z'), uncertaintyMs: 0 },
    current: current(plan),
    labSet: labSet(plan),
    preimage: absent,
    ...fields,
  };
};

const planStage = (fields: Partial<M4aPlanStageInput> = {}): M4aPlanStageInput => ({
  stage: 'plan',
  mode: 'emulator',
  plan: applyPlan,
  approval: null,
  guard: { state: 'free' },
  time: { now: at('2026-12-26T09:30:00Z'), uncertaintyMs: 0 },
  current: current(),
  labSet: labSet(),
  preimage: absent,
  ...fields,
});

const admission = (fields: Partial<M4aAdmissionStageInput> = {}): M4aAdmissionStageInput => ({
  stage: 'admission',
  mode: 'emulator',
  binding,
  targetAlias: applyPlan.targetAlias,
  approval: approval(),
  time: { now: at('2026-12-26T10:03:00Z'), uncertaintyMs: 0 },
  current: current(),
  labSet: labSet(),
  preimage: absent,
  ...fields,
});

const now = (iso: string, uncertaintyMs: number | null = 0): M4aDispatchStageInput['time'] => ({
  now: at(iso),
  uncertaintyMs,
});

const checks = (decision: M4aPolicyDecision): string[] =>
  decision.findings.map((item) => item.check);

/** Every decision of these tests is collected, so one test can show that every error the policy gives is the contract's. */
const seen: M4aPolicyDecision[] = [];
const evaluate = (input: M4aAdmissionInput): M4aPolicyDecision => {
  const decision = evaluateM4aAdmission(input);
  seen.push(decision);
  return decision;
};

const blockedBy = (input: M4aAdmissionInput, check: string): M4aPolicyDecision => {
  const decision = evaluate(input);
  assert.equal(decision.verdict, 'block', `expected a block by ${check}`);
  assert.ok(checks(decision).includes(check), `${check} is among ${checks(decision).join(', ')}`);
  return decision;
};

const withBinding = (plan: M4aPlan, fields: Partial<M4aPlan['binding']>): M4aPlan => ({
  ...plan,
  binding: { ...plan.binding, ...fields },
});

describe('the M4a admission policy', () => {
  it('allows a dispatch inside the window, before the approval ends, with everything current', () => {
    const decision = evaluate(dispatch());
    assert.equal(decision.verdict, 'allow');
    assert.deepEqual(decision.findings, []);
    assert.equal(decision.error, null);
    assert.equal(decision.validUntil, at('2026-12-26T10:17:00Z'));
  });

  it('computes the deadline as the earliest of the approval plus 15 minutes, the window end and the evidence expiry', () => {
    assert.equal(m4aApprovalDeadline('2026-12-26T10:02:00Z', binding), at('2026-12-26T10:17:00Z'));
    assert.equal(m4aApprovalDeadline('2026-12-26T10:40:00Z', binding), at('2026-12-26T10:45:00Z'));
    assert.equal(
      m4aApprovalDeadline('2026-12-26T10:50:00Z', {
        ...binding,
        evidenceExpiresAt: '2026-12-26T12:00:00Z',
      }),
      at('2026-12-26T11:00:00Z'),
    );
  });

  describe('P-001: an approval of its own for each effect', () => {
    it('makes a plan without an approval wait for one, and a plan with one go on', () => {
      const waiting = evaluate(planStage());
      assert.equal(waiting.verdict, 'require_approval');
      assert.deepEqual(checks(waiting), ['approval_required']);
      assert.equal(waiting.error, null);
      assert.equal(evaluate(planStage({ approval: approval() })).verdict, 'allow');
    });

    it('blocks a dispatch or an admission without a granted decision', () => {
      blockedBy(dispatch({ approval: { ...approval(), decision: 'pending' } }), 'approval_missing');
      blockedBy(
        dispatch({ approval: { ...approval(), decision: 'rejected' } }),
        'approval_rejected',
      );
      blockedBy(
        admission({ approval: { ...approval(), decision: 'pending', decidedAt: null } }),
        'approval_missing',
      );
      blockedBy(dispatch({ approval: { ...approval(), decidedAt: null } }), 'approval_missing');
    });

    it('needs an interactive owner with a fresh step-up', () => {
      blockedBy(
        dispatch({ approval: { ...approval(), decidedBy: 'other' } }),
        'approver_not_interactive_owner',
      );
      blockedBy(dispatch({ approval: { ...approval(), stepUp: false } }), 'step_up_missing');
    });

    it('allows a deliberate self-approval and blocks one that was not confirmed', () => {
      blockedBy(
        dispatch({ approval: { ...approval(), selfApproval: true } }),
        'self_approval_unconfirmed',
      );
      assert.equal(
        evaluate(
          dispatch({
            approval: { ...approval(), selfApproval: true, selfApprovalConfirmed: true },
          }),
        ).verdict,
        'allow',
      );
    });

    it('treats a pending revocation as nothing yet and an effective one as the end', () => {
      assert.equal(
        evaluate(dispatch({ approval: { ...approval(), revocation: 'pending' } })).verdict,
        'allow',
      );
      const revoked = blockedBy(
        admission({ approval: { ...approval(), revocation: 'effective' } }),
        'approval_revoked',
      );
      assert.deepEqual(revoked.error, {
        code: 'm4a_admission_refused',
        details: { reason: 'authority_unavailable' },
      });
    });

    it('makes an approval for another plan or envelope stale', () => {
      const other = blockedBy(
        dispatch({ approval: { ...approval(), planHash: 'f'.repeat(64) } }),
        'approval_for_other_plan',
      );
      assert.deepEqual(other.staleReasons, ['plan_changed']);
      const envelope = blockedBy(
        dispatch({ approval: { ...approval(), envelopeHash: 'f'.repeat(64) } }),
        'approval_for_other_envelope',
      );
      assert.deepEqual(envelope.error, {
        code: 'm4a_approval_stale',
        details: { staleReasons: ['envelope_changed'] },
      });
    });

    it('never lets an approval override a block, and keeps the weaker findings', () => {
      blockedBy(dispatch({ labSet: { ...labSet(), member: null } }), 'lab_member_missing');
      const both = evaluate(planStage({ labSet: { ...labSet(), member: null } }));
      assert.equal(both.verdict, 'block');
      assert.deepEqual(checks(both), ['lab_member_missing', 'approval_required']);
    });

    it('blocks an action outside the catalogue and a risk that is not high', () => {
      blockedBy(
        dispatch({ plan: { ...applyPlan, action: 'lab.marker.remove.v1' } }),
        'action_not_in_catalogue',
      );
      blockedBy(
        dispatch({ plan: { ...applyPlan, workflowKey: 'lab.marker.rollback.v1' } }),
        'action_not_in_catalogue',
      );
      blockedBy(
        dispatch({ plan: { ...applyPlan, risk: 'low' } as unknown as M4aPlan }),
        'risk_not_high',
      );
      blockedBy(
        admission({ binding: { ...binding, action: 'lab.marker.remove.v1' } }),
        'binding_invalid',
      );
    });
  });

  describe('P-002: a scoped preimage, the inverse, the exclusions and an independent check', () => {
    it('blocks a plan without its inverse, its exclusions or its post-check', () => {
      const noInverse = blockedBy(
        dispatch({ plan: { ...applyPlan, inverse: null } }),
        'inverse_missing',
      );
      assert.equal(noInverse.findings[0]?.rule, 'P-002');
      blockedBy(
        dispatch({ plan: { ...applyPlan, exclusions: ['receiver_ledger'] } }),
        'exclusions_missing',
      );
      blockedBy(
        dispatch({ plan: { ...applyPlan, verification: 'fresh_observation_marker_absent' } }),
        'post_check_missing',
      );
    });

    it('blocks a create on any entry, and on a slot that could not be captured', () => {
      for (const slot of ['present_owned', 'present_foreign'] as const) {
        const decision = blockedBy(
          dispatch({
            preimage: {
              slot,
              ownerAttemptId: slot === 'present_owned' ? binding.attemptId : null,
              ledger: 'consistent',
            },
          }),
          'entry_present',
        );
        assert.deepEqual(decision.error, {
          code: 'm4a_slot_blocked',
          details: { reason: 'entry_present' },
        });
      }
      blockedBy(dispatch({ preimage: null }), 'preimage_missing');
      blockedBy(
        dispatch({ preimage: { slot: 'unknown', ownerAttemptId: null, ledger: 'restored' } }),
        'preimage_unknown',
      );
      blockedBy(
        dispatch({ preimage: { slot: 'absent', ownerAttemptId: null, ledger: 'inconsistent' } }),
        'preimage_unknown',
      );
    });

    it('lets a remove go on only on the marker of the create attempt it names', () => {
      const source = rollbackPlan.binding.rollbackOfAttemptId;
      assert.ok(source !== null);
      const remove = (preimage: M4aDispatchStageInput['preimage']): M4aDispatchStageInput =>
        dispatch({ plan: rollbackPlan, preimage });
      assert.equal(
        evaluate(remove({ slot: 'present_owned', ownerAttemptId: source, ledger: 'consistent' }))
          .verdict,
        'allow',
      );
      blockedBy(remove(absent), 'expected_entry_missing');
      blockedBy(
        remove({
          slot: 'present_owned',
          ownerAttemptId: '0193f5a0-7b3c-7000-8000-0000000000ff',
          ledger: 'consistent',
        }),
        'entry_not_owned',
      );
      const foreign = blockedBy(
        remove({ slot: 'present_foreign', ownerAttemptId: null, ledger: 'consistent' }),
        'entry_not_owned',
      );
      assert.deepEqual(foreign.error, {
        code: 'm4a_slot_blocked',
        details: { reason: 'entry_unexpected' },
      });
    });
  });

  describe('P-016: the exact target and its whole effect scope in the authorized lab set', () => {
    it('blocks a target that is not a verified member, whatever the alias or the tag says', () => {
      const member = labSet().member;
      assert.ok(member !== null);
      blockedBy(dispatch({ labSet: { revision: 5, member: null } }), 'lab_member_missing');
      blockedBy(
        dispatch({ labSet: { revision: 5, member: { ...member, identity: 'unverified' } } }),
        'lab_identity_unverified',
      );
      blockedBy(
        dispatch({ labSet: { revision: 5, member: { ...member, tag: 'missing' } } }),
        'lab_tag_missing',
      );
      blockedBy(
        dispatch({ labSet: { revision: 5, member: { ...member, scope: [] } } }),
        'lab_scope_incomplete',
      );
      for (const changed of [
        { targetAlias: 'lab-two' },
        { targetEpoch: 4 },
        { hostPin: 'SHA256:ZYXWVUTSRQPONMLKJIHGFEDCBAzyxwvutsrqponmlkjih' },
      ]) {
        blockedBy(
          dispatch({ labSet: { revision: 5, member: { ...member, ...changed } } }),
          'lab_member_mismatch',
        );
      }
    });

    it('accepts a resource without a tag field on its verified identity alone', () => {
      const member = labSet().member;
      assert.ok(member !== null);
      assert.equal(
        evaluate(dispatch({ labSet: { revision: 5, member: { ...member, tag: 'not_taggable' } } }))
          .verdict,
        'allow',
      );
    });

    it('makes the approval stale when the lab set changed', () => {
      const decision = blockedBy(
        dispatch({ labSet: { ...labSet(), revision: 6 } }),
        'lab_set_changed',
      );
      assert.deepEqual(decision.staleReasons, ['lab_set_changed']);
    });
  });

  describe('the window, the approval and the evidence, strictly before the deadline', () => {
    // A decision made before the window opened, so the window and not the decision is what opens it.
    const early = { ...approval(), decidedAt: '2026-12-26T09:58:00Z' };

    it('opens at the start of the window, not before', () => {
      assert.equal(
        evaluate(dispatch({ approval: early, time: now('2026-12-26T10:00:00.000Z') })).verdict,
        'allow',
      );
      blockedBy(dispatch({ time: now('2026-12-26T09:59:59.999Z') }), 'window_not_open');
      blockedBy(admission({ time: now('2026-12-26T09:59:59.999Z') }), 'window_not_open');
    });

    it('ends exactly at the end of the approval', () => {
      assert.equal(evaluate(dispatch({ time: now('2026-12-26T10:16:59.999Z') })).verdict, 'allow');
      const late = blockedBy(
        admission({ time: now('2026-12-26T10:17:00.000Z') }),
        'approval_too_old',
      );
      assert.deepEqual(late.error, {
        code: 'm4a_admission_refused',
        details: { reason: 'approval_too_old' },
      });
      assert.deepEqual(late.staleReasons, ['approval_age_exceeded']);
    });

    it('ends exactly at the expiry of the mandatory evidence', () => {
      const decided = { ...approval(), decidedAt: '2026-12-26T10:40:00Z' };
      assert.equal(
        evaluate(dispatch({ approval: decided, time: now('2026-12-26T10:44:59.999Z') })).verdict,
        'allow',
      );
      const late = blockedBy(
        admission({ approval: decided, time: now('2026-12-26T10:45:00.000Z') }),
        'evidence_expired',
      );
      assert.equal(late.error?.details.reason, 'evidence_expired');
    });

    it('ends exactly at the end of the window', () => {
      const plan = withBinding(applyPlan, { evidenceExpiresAt: '2026-12-26T12:00:00Z' });
      const decided = { ...approval(plan), decidedAt: '2026-12-26T10:50:00Z' };
      assert.equal(
        evaluate(dispatch({ plan, approval: decided, time: now('2026-12-26T10:59:59.999Z') }))
          .verdict,
        'allow',
      );
      const late = blockedBy(
        dispatch({ plan, approval: decided, time: now('2026-12-26T11:00:00.000Z') }),
        'window_closed',
      );
      assert.equal(late.error?.details.reason, 'window_closed');
    });

    it('widens both bounds by the uncertainty of the clock', () => {
      blockedBy(dispatch({ time: now('2026-12-26T10:16:59.500Z', 1000) }), 'approval_too_old');
      blockedBy(
        dispatch({ approval: early, time: now('2026-12-26T10:00:00.500Z', 1000) }),
        'window_not_open',
      );
      assert.equal(
        evaluate(dispatch({ approval: early, time: now('2026-12-26T10:00:01.000Z', 1000) }))
          .verdict,
        'allow',
      );
    });

    it('admits nothing on a clock with no known bound', () => {
      for (const uncertaintyMs of [null, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        blockedBy(
          admission({ time: now('2026-12-26T10:03:00Z', uncertaintyMs) }),
          'clock_unbounded',
        );
      }
      blockedBy(admission({ time: { now: Number.NaN, uncertaintyMs: 0 } }), 'clock_unbounded');
    });

    it('lets a plan be made before its window opens, but not after it closed', () => {
      assert.equal(
        evaluate(planStage({ time: now('2026-12-26T09:00:00Z') })).verdict,
        'require_approval',
      );
      const closed = blockedBy(
        planStage({ time: now('2026-12-26T10:45:00Z') }),
        'evidence_expired',
      );
      assert.equal(closed.error?.code, 'm4a_approval_stale');
    });
  });

  describe('revisions', () => {
    it('makes the approval stale for every revision that changed, in the order of the contract', () => {
      const decision = evaluate(
        dispatch({
          current: {
            ...current(),
            helperDigest: 'a'.repeat(64),
            accessRevision: 9,
            targetEpoch: 4,
            destinationRevision: 8,
            hostPin: 'SHA256:ZYXWVUTSRQPONMLKJIHGFEDCBAzyxwvutsrqponmlkjih',
            planHash: 'b'.repeat(64),
            envelopeHash: 'c'.repeat(64),
            admissionGeneration: 3,
          },
        }),
      );
      assert.equal(decision.verdict, 'block');
      const expected = [
        'plan_changed',
        'envelope_changed',
        'target_epoch_changed',
        'admission_generation_changed',
        'host_pin_changed',
        'access_revision_changed',
        'destination_revision_changed',
        'helper_digest_changed',
      ];
      assert.deepEqual(decision.staleReasons, expected);
      assert.deepEqual(
        decision.staleReasons,
        M4A_STALE_REASONS.filter((reason) => expected.includes(reason)),
      );
      assert.deepEqual(decision.error, {
        code: 'm4a_approval_stale',
        details: { staleReasons: expected },
      });
    });

    it('makes a binding of another policy version stale', () => {
      const plan = withBinding(applyPlan, { policyVersion: M4A_POLICY_VERSION + 1 });
      const decision = blockedBy(dispatch({ plan, approval: approval(plan) }), 'revision_changed');
      assert.deepEqual(decision.staleReasons, ['policy_version_changed']);
    });

    it('has the receiver refuse an older admission generation as its own condition', () => {
      const decision = blockedBy(
        admission({ current: { ...current(), admissionGeneration: 3 } }),
        'generation_stale',
      );
      assert.deepEqual(decision.error, {
        code: 'm4a_admission_refused',
        details: { reason: 'generation_stale' },
      });
      assert.deepEqual(decision.staleReasons, ['admission_generation_changed']);
    });
  });

  describe('the guard', () => {
    it('blocks a plan while an attempt holds the slot, naming that attempt', () => {
      const holder = '0193f5a0-7b3c-7000-8000-000000000031';
      const decision = blockedBy(
        planStage({ guard: { state: 'held', attemptId: holder } }),
        'guard_held',
      );
      assert.deepEqual(decision.error, { code: 'm4a_guard_held', details: { attemptId: holder } });
    });

    it('sends nothing without a reservation that holds the guard for this attempt', () => {
      const free = blockedBy(dispatch({ guard: { state: 'free' } }), 'guard_not_reserved');
      assert.deepEqual(free.error, {
        code: 'm4a_commit_unknown',
        details: { attemptId: binding.attemptId },
      });
      blockedBy(
        dispatch({ guard: { state: 'held', attemptId: '0193f5a0-7b3c-7000-8000-000000000031' } }),
        'guard_held',
      );
    });

    it('is not a fact of the receiver', () => {
      assert.equal(evaluate(admission()).verdict, 'allow');
    });
  });

  describe('the build', () => {
    it('refuses everything in a disabled build, first, and still lists the rest', () => {
      const decision = evaluate(
        dispatch({ mode: 'disabled', labSet: { revision: 5, member: null } }),
      );
      assert.equal(decision.verdict, 'block');
      assert.deepEqual(decision.error, {
        code: 'm4a_disabled',
        details: { reason: 'build_disabled' },
      });
      assert.deepEqual(checks(decision).slice(0, 2), ['build_disabled', 'mode_mismatch']);
      assert.ok(checks(decision).includes('lab_member_missing'));
    });
  });

  describe('closed inputs: only what is named passes', () => {
    it('sends and admits only on a decision that has already happened', () => {
      // The decision is at 10:02; at 10:01 it has not happened yet, on either side of the send.
      blockedBy(dispatch({ time: now('2026-12-26T10:01:00Z') }), 'approval_not_yet_decided');
      blockedBy(admission({ time: now('2026-12-26T10:01:00Z') }), 'approval_not_yet_decided');
      // With the bound of the clock, it must be past beyond doubt.
      blockedBy(
        dispatch({ time: now('2026-12-26T10:02:00.500Z', 1000) }),
        'approval_not_yet_decided',
      );
      assert.equal(
        evaluate(dispatch({ time: now('2026-12-26T10:02:01Z', 1000) })).verdict,
        'allow',
      );
      assert.equal(evaluate(dispatch({ time: now('2026-12-26T10:02:00Z') })).verdict, 'allow');
    });

    it('reads only UTC instants, whatever the time zone of the process', () => {
      const zone = process.env['TZ'];
      try {
        for (const tz of ['UTC', 'Asia/Tokyo', 'America/Los_Angeles']) {
          process.env['TZ'] = tz;
          for (const decidedAt of [
            '2026-12-26T10:02:00',
            '2026-12-26T10:02:00+00:00',
            '2026-12-26T19:02:00+09:00',
            '2026-12-26 10:02:00Z',
            '2026-12-26T10:02Z',
            '2026-02-30T10:02:00Z',
            '2026-12-26T24:00:00Z',
            '2026-12-26T10:02:00.0000Z',
            'Sat, 26 Dec 2026 10:02:00 GMT',
            '1767000000000',
          ]) {
            blockedBy(dispatch({ approval: { ...approval(), decidedAt } }), 'approval_missing');
          }
          const local = withBinding(applyPlan, { notBefore: '2026-12-26T10:00:00' });
          blockedBy(admission({ binding: local.binding }), 'binding_invalid');
          assert.equal(evaluate(dispatch()).verdict, 'allow', tz);
        }
      } finally {
        if (zone === undefined) {
          delete process.env['TZ'];
        } else {
          process.env['TZ'] = zone;
        }
      }
      assert.throws(() => m4aApprovalDeadline('2026-12-26T10:02:00', binding), RangeError);
    });

    it('blocks a guard in any state but the ones it names', () => {
      for (const guard of [
        { state: 'released' },
        { state: 'lost', attemptId: binding.attemptId },
        { state: 'held' },
        { state: 'held', attemptId: 'not-a-uuid' },
        {},
      ]) {
        blockedBy(dispatch({ guard: guard as never }), 'guard_unknown');
        blockedBy(planStage({ guard: guard as never }), 'guard_unknown');
      }
      // A guard held by another attempt in other letters is another attempt.
      blockedBy(
        dispatch({ guard: { state: 'held', attemptId: binding.attemptId.toUpperCase() } }),
        'guard_unknown',
      );
    });

    it('blocks an approval, a member or a mode in any state but the ones it names', () => {
      blockedBy(
        dispatch({ approval: { ...approval(), decision: 'revoked' as never } }),
        'approval_missing',
      );
      blockedBy(
        dispatch({ approval: { ...approval(), revocation: 'requested' as never } }),
        'approval_revoked',
      );
      blockedBy(
        dispatch({ approval: { ...approval(), stepUp: 'yes' as never } }),
        'step_up_missing',
      );
      blockedBy(
        dispatch({
          approval: { ...approval(), selfApproval: 1 as never, selfApprovalConfirmed: false },
        }),
        'self_approval_unconfirmed',
      );
      const member = labSet().member;
      assert.ok(member !== null);
      blockedBy(
        dispatch({ labSet: { revision: 5, member: { ...member, tag: 'other' as never } } }),
        'lab_tag_missing',
      );
      blockedBy(admission({ mode: 'ssh' as never }), 'build_disabled');
    });

    it('reads identifiers only in their canonical form', () => {
      for (const field of ['runId', 'attemptId', 'evidenceId'] as const) {
        const upper = { ...binding, [field]: binding[field].toUpperCase() };
        blockedBy(admission({ binding: upper }), 'binding_invalid');
        blockedBy(dispatch({ plan: { ...applyPlan, binding: upper } }), 'binding_invalid');
      }
    });
  });

  describe('purity', () => {
    it('gives the same decision for the same input and changes nothing in it', () => {
      const input = dispatch({ preimage: null });
      const frozen = structuredClone(input);
      const first = evaluateM4aAdmission(input);
      const second = evaluateM4aAdmission(input);
      assert.deepEqual(first, second);
      assert.deepEqual(input, frozen);
    });

    it('reads no clock and does no I/O', () => {
      const source = readFileSync(new URL('./m4a-admission.js', import.meta.url), 'utf8');
      for (const forbidden of [
        'Date.now',
        'new Date',
        'performance.',
        'process.',
        "from 'node:",
        'require(',
        'fetch(',
        'setTimeout',
      ]) {
        assert.ok(!source.includes(forbidden), `the policy must not use ${forbidden}`);
      }
    });
  });

  // Last, over every decision the tests above made.
  it('gives only errors that the contract accepts, with the catalogue message for the code', () => {
    const errors = seen.flatMap((decision) => (decision.error === null ? [] : [decision.error]));
    assert.ok(errors.length > 30, 'the tests above produced the errors');
    for (const error of errors) {
      const parsed = M4aErrorSchema.safeParse({
        error: {
          code: error.code,
          message: M4A_ERROR_MESSAGES[error.code],
          requestId: 'req-policy-test',
          details: error.details,
        },
      });
      assert.ok(parsed.success, `${error.code} ${JSON.stringify(error.details)}`);
    }
    for (const decision of seen) {
      assert.equal(decision.verdict === 'allow', decision.findings.length === 0);
      assert.equal(decision.verdict === 'block', decision.error !== null);
    }
  });
});
