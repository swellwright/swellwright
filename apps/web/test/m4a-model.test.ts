import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

import { M4A_FIXTURES, M4aRunViewSchema, type M4aRunView } from '@swellwright/contracts';
import { resources } from '@swellwright/i18n';

import {
  accountedAttempt,
  dispatchedRun,
  disabledModeRun,
  must,
  queuedRun,
  rejectedRun,
  staleWithPendingRevocationRun as staleWithPendingRevocation,
  succeededWithoutRollbackRun,
} from '../dev/m4a-scenarios.js';
import {
  actionsWithoutRun,
  describeEvent,
  describeRun,
  labelKey,
  type ActionKind,
  type Label,
  type RunFacts,
} from '../src/m4a/run-model.js';

const { runs, events } = M4A_FIXTURES;

/** A view the tests build must still be one the contract accepts: they cannot test a state nobody can send. */
function valid(view: M4aRunView): M4aRunView {
  return M4aRunViewSchema.parse(view);
}

const facts = (view: M4aRunView): RunFacts => describeRun(valid(view));

/** Every label inside a value, wherever it is. */
function labelsIn(value: unknown): Label[] {
  if (Array.isArray(value)) {
    return value.flatMap(labelsIn);
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record['group'] === 'string' && typeof record['value'] === 'string') {
      return [record as unknown as Label];
    }
    return Object.values(record).flatMap(labelsIn);
  }
  return [];
}

describe('the facts of an M4a run', () => {
  it('describes every fixture run with a text in both languages for every label', () => {
    for (const [name, view] of Object.entries(runs)) {
      const described = facts(view);
      const found = labelsIn(described);
      assert.ok(found.length > 0, name);
      for (const language of ['en', 'ru'] as const) {
        const group = resources[language].m4a as unknown as Record<string, Record<string, string>>;
        for (const item of found) {
          assert.equal(
            typeof group[item.group]?.[item.value],
            'string',
            `${language}: ${name} needs ${labelKey(item)}`,
          );
        }
        assert.equal(
          typeof (resources[language].m4a.headline as Record<string, string>)[
            described.headline.key
          ],
          'string',
          `${language}: ${name} needs headline.${described.headline.key}`,
        );
      }
    }
  });

  it('is the same at any time of day: no clock is read', () => {
    const now = mock.method(Date, 'now', () => Date.parse('2001-01-01T00:00:00Z'));
    const early = Object.values(runs).map(facts);
    now.mock.mockImplementation(() => Date.parse('2999-01-01T00:00:00Z'));
    const late = Object.values(runs).map(facts);
    now.mock.restore();
    assert.deepEqual(early, late);
    assert.equal(describeRun.length, 1, 'a run alone is the input: no events, no clock');
  });

  it('says whether the run was planned for the emulator, and only then', () => {
    assert.equal(facts(runs.succeeded).emulator, true);
    const disabled = facts(disabledModeRun);
    assert.equal(disabled.emulator, false);
    assert.equal(disabled.mode.value, 'disabled');
  });
});

describe('the wording rules of ADR 0057', () => {
  it('a claimed send is not an admission: only the receiver record is', () => {
    const claimed = facts(dispatchedRun);
    assert.equal(claimed.headline.key, 'dispatched');
    assert.notEqual(claimed.headline.tone, 'ok');
    const attempt = must(claimed.attempt);
    assert.notEqual(attempt.sendPossibleAt, null);
    assert.deepEqual(attempt.admission, { kind: 'not_confirmed' });

    const admissions = Object.entries(runs).map(([name, view]) => [
      name,
      must(facts(view).attempt ?? { admission: { kind: 'none' } }).admission.kind,
    ]);
    assert.deepEqual(Object.fromEntries(admissions), {
      awaitingApproval: 'none',
      succeeded: 'recorded',
      lost: 'not_confirmed',
      lostResolved: 'not_confirmed',
      lostRollbackResolved: 'not_confirmed',
      revocationPending: 'not_sent',
      revokedBeforeAdmission: 'not_sent',
      cancelledBeforeSend: 'not_sent',
      staleApproval: 'none',
      rolledBack: 'recorded',
      rollbackPartial: 'recorded',
    });
    const recorded = facts(runs.succeeded).attempt?.admission;
    assert.deepEqual(recorded, {
      kind: 'recorded',
      at: must(runs.succeeded.attempt?.admission).admittedAt,
      receiverSeq: must(runs.succeeded.attempt?.admission).receiverSeq,
    });
  });

  it('a reserved or queued run has sent nothing that is known', () => {
    assert.equal(facts(queuedRun).headline.key, 'queued');
    assert.equal(facts(runs.revocationPending).headline.key, 'reserved');
    assert.equal(facts(runs.awaitingApproval).headline.key, 'awaitingApproval');
    for (const view of [queuedRun, runs.revocationPending, runs.awaitingApproval]) {
      assert.notEqual(facts(view).headline.tone, 'ok');
      assert.equal(facts(view).attempt?.sendPossibleAt ?? null, null);
    }
  });

  it('an unknown outcome is never drawn as success', () => {
    for (const view of [runs.lost, runs.lostResolved, runs.lostRollbackResolved]) {
      const described = facts(view);
      const attempt = must(described.attempt);
      assert.equal(attempt.outcome?.value, 'lost');
      assert.equal(attempt.outcomeTone, 'warn');
      assert.equal(described.headline.tone, 'warn');
      assert.equal(described.state.value, 'awaiting_input');
    }
    assert.equal(facts(runs.lost).headline.key, 'lostHeld');
    // `ok` belongs to an outcome that a fresh observation confirmed, and to nothing else.
    for (const [name, view] of Object.entries(runs)) {
      const described = facts(view);
      const outcome = described.attempt?.outcome?.value;
      const confirmed = outcome === 'succeeded' || outcome === 'rolled_back';
      assert.equal(described.headline.tone === 'ok', confirmed, name);
      assert.equal(described.attempt?.outcomeTone === 'ok', confirmed, name);
      if (confirmed) {
        assert.ok(
          described.observations.some((item) => item.confirmsOutcome),
          name,
        );
      }
    }
  });

  it('a partial rollback names what is still open and is not a success', () => {
    const described = facts(runs.rollbackPartial);
    assert.equal(described.headline.key, 'rollbackPartial');
    assert.equal(described.headline.tone, 'warn');
    assert.deepEqual(
      must(described.attempt).unverified.map((item) => item.value),
      ['unrelated_entries_unchanged'],
    );
    assert.equal(must(described.observations[0]).conclusive, false);
  });

  it('staleness is what the server says, never worked out from a time', () => {
    const stale = facts(runs.staleApproval);
    assert.equal(must(stale.approval).stale, true);
    assert.deepEqual(
      must(stale.approval).staleReasons.map((reason) => reason.value),
      ['destination_revision_changed', 'approval_age_exceeded'],
    );
    assert.equal(stale.headline.key, 'approvalStale');

    // Approved and long past its deadline by any clock: the server did not say stale, so the screen does not.
    const past: M4aRunView = {
      ...queuedRun,
      approval: { ...must(queuedRun.approval), validUntil: '2026-12-26T10:00:30Z' },
    };
    const approval = must(facts(past).approval);
    assert.equal(approval.stale, false);
    assert.equal(approval.state.value, 'approved');
    assert.equal(facts(past).headline.key, 'queued');
  });

  it('a stale approval can still carry a pending revocation, and both are shown', () => {
    const described = facts(staleWithPendingRevocation);
    const approval = must(described.approval);
    assert.equal(approval.stale, true);
    assert.equal(approval.state.value, 'stale');
    assert.equal(must(approval.revocation).effective, false);
    assert.ok(described.notices.includes('revocationPending'));
  });

  it('a pending revocation is not an effective one', () => {
    const pending = facts(runs.revocationPending);
    const approval = must(pending.approval);
    assert.equal(must(approval.revocation).effective, false);
    assert.equal(must(approval.revocation).state.value, 'pending');
    assert.equal(approval.state.value, 'approved', 'a request changes no state');
    assert.deepEqual(pending.notices, ['revocationPending']);
    assert.equal(must(approval.revocation).effectiveAt, null);

    const effective = facts(runs.revokedBeforeAdmission);
    const revoked = must(effective.approval);
    assert.equal(must(revoked.revocation).effective, true);
    assert.equal(revoked.state.value, 'revoked');
    assert.deepEqual(effective.notices, ['revocationEffective']);
    // An effective revocation ends the attempt that had not been admitted; it is said as a refusal, not as "undone".
    assert.equal(effective.headline.key, 'failedRejected');
    assert.equal(must(effective.attempt).admission.kind, 'not_sent');
  });

  it('a lost attempt stays lost after its guard is released, and the release is not a success', () => {
    for (const view of [runs.lostResolved, runs.lostRollbackResolved]) {
      const described = facts(view);
      const attempt = must(described.attempt);
      assert.equal(attempt.outcome?.value, 'lost');
      assert.equal(attempt.guard.held, false);
      assert.equal(must(attempt.guard.releasedAt) > attempt.guard.since, true);
      assert.equal(must(described.resolution).kind.value, 'proven_no_effect');
      assert.equal(described.headline.key, 'lostReleased');
      assert.equal(described.headline.tone, 'warn');
      assert.equal(
        described.state.value,
        'awaiting_input',
        'the release does not continue the run',
      );
      assert.ok(described.observations.some((item) => item.usedAsEvidence));
      assert.equal(
        described.actions.some((action) => action.kind === 'resolveNoEffect'),
        false,
        'it is resolved already',
      );
    }
    const held = facts(runs.lost);
    assert.equal(must(held.attempt).guard.held, true);
    assert.equal(held.resolution, null);
    assert.ok(held.notices.includes('guardHeld'));
    assert.ok(
      held.notices.includes('cancelRequested'),
      'a cancel request stays visible and changes nothing',
    );
    assert.equal(held.state.value, 'awaiting_input');
  });

  it('shows a failed attempt, a rejected approval and a cancel before a send apart', () => {
    const keys = {
      refused: facts(runs.revokedBeforeAdmission).headline.key,
      cancelled: facts(runs.cancelledBeforeSend).headline.key,
      rejected: facts(rejectedRun).headline.key,
      accounted: describeRun({ ...runs.revokedBeforeAdmission, attempt: accountedAttempt }).headline
        .key,
      lost: facts(runs.lost).headline.key,
    };
    assert.deepEqual(keys, {
      refused: 'failedRejected',
      cancelled: 'cancelledBeforeSend',
      rejected: 'approvalRejected',
      accounted: 'failedAccounted',
      lost: 'lostHeld',
    });
    assert.equal(new Set(Object.values(keys)).size, 5);
  });

  it('shows a rollback as its own run, linked to the one it undoes', () => {
    const rollback = facts(runs.rolledBack);
    assert.equal(rollback.rollbackOfRunId, runs.succeeded.id);
    assert.ok(rollback.notices.includes('rollbackOf'));
    assert.equal(rollback.headline.key, 'rollbackVerified');
    assert.equal(rollback.direction.value, 'rollback');
    const original = facts(runs.succeeded);
    assert.equal(original.rollbackRunId, runs.rolledBack.id);
    assert.ok(original.notices.includes('rollbackFollows'));
    assert.equal(original.headline.key, 'applySucceeded');
    assert.equal(
      original.actions.some((action) => action.kind === 'requestRollback'),
      false,
      'a rollback exists already',
    );
  });
});

describe('the controls of the screen', () => {
  const kinds = (view: M4aRunView): ActionKind[] =>
    facts(view).actions.map((action) => action.kind);

  it('are all off in this build, whatever the run', () => {
    for (const view of [...Object.values(runs), dispatchedRun, queuedRun, rejectedRun]) {
      for (const action of describeRun(view).actions) {
        assert.equal(action.enabled, false, action.kind);
      }
    }
    assert.deepEqual(
      actionsWithoutRun().map((action) => action.kind),
      ['requestCreate'],
    );
  });

  it('offer no way to unblock, retry or mark done: those do not exist', () => {
    const allowed: ActionKind[] = [
      'requestCreate',
      'requestRollback',
      'approve',
      'reject',
      'revoke',
      'resolveNoEffect',
    ];
    for (const view of [...Object.values(runs), dispatchedRun, queuedRun, rejectedRun]) {
      for (const kind of kinds(view)) {
        assert.ok(allowed.includes(kind), kind);
      }
    }
  });

  it('follow the state the server shows', () => {
    assert.deepEqual(kinds(runs.awaitingApproval), ['requestCreate', 'approve', 'reject']);
    assert.deepEqual(kinds(succeededWithoutRollbackRun), ['requestCreate', 'requestRollback']);
    assert.deepEqual(kinds(runs.succeeded), ['requestCreate']);
    assert.deepEqual(kinds(runs.revocationPending), ['requestCreate']);
    assert.deepEqual(kinds(queuedRun), ['requestCreate', 'revoke']);
    assert.deepEqual(kinds(runs.staleApproval), ['requestCreate', 'revoke']);
    assert.deepEqual(kinds(runs.lost), ['requestCreate', 'resolveNoEffect']);
    assert.deepEqual(kinds(rejectedRun), ['requestCreate']);
  });

  it('say that resolving a lost attempt also needs evidence that a read does not give', () => {
    const resolve = must(
      facts(runs.lost).actions.find((action) => action.kind === 'resolveNoEffect'),
    );
    assert.equal(resolve.needsEvidenceReference, true);
    for (const action of facts(runs.succeeded).actions) {
      assert.equal(action.needsEvidenceReference, false);
    }
  });
});

describe('the observations and the events', () => {
  it('marks a look that proves nothing', () => {
    const observation = must(facts(runs.lost).observations[0]);
    assert.equal(observation.conclusive, false);
    assert.equal(observation.slot.value, 'unknown');
    assert.equal(observation.ledger.value, 'unreadable');
    const confirmed = must(facts(runs.succeeded).observations[0]);
    assert.equal(confirmed.conclusive, true);
    assert.equal(confirmed.confirmsOutcome, true);
  });

  it('lists the events with only the facts their kind declares', () => {
    const described = events.lost.events.map(describeEvent);
    assert.deepEqual(
      described.map((event) => event.type.value),
      [
        'runCreated',
        'runRequestApproval',
        'runApprove',
        'attemptReserved',
        'attemptDispatched',
        'runCancelRequested',
        'attemptResolved',
      ],
    );
    const resolved = must(described[6]);
    assert.deepEqual(
      resolved.details.map((detail) => `${detail.field}=${labelKey(detail.value)}`),
      [
        'outcome=outcome.lost',
        'uncertainty=uncertainty.effect',
        'guard=guardState.held',
        'runState=state.awaiting_input',
      ],
    );
    assert.deepEqual(must(described[4]).details, []);
  });

  it('never takes the state of the run from the events', () => {
    // The events of the lost run end with `run_state: awaiting_input`; the run itself, not they, says what is shown.
    const described = facts(runs.lost);
    const last = must(events.lost.events.at(-1));
    assert.equal(last.type, 'm4a.attempt.resolved');
    assert.equal(described.state.value, 'awaiting_input');
    assert.equal(described.headline.key, 'lostHeld');
  });
});
