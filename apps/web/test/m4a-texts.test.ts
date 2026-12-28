import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  M4A_ACTIONS,
  M4A_APPROVAL_STATES,
  M4A_ATTEMPT_PHASES,
  M4A_DIRECTIONS,
  M4A_EXCLUSIONS,
  M4A_EXPECTATIONS,
  M4A_FAILURE_KINDS,
  M4A_GUARD_STATES,
  M4A_LEDGER_FINDINGS,
  M4A_MODES,
  M4A_OBSERVATION_PURPOSES,
  M4A_OUTCOMES,
  M4A_REVOCATION_STATES,
  M4A_RUN_STATES,
  M4A_SLOT_FINDINGS,
  M4A_STALE_REASONS,
  M4A_UNCERTAINTIES,
  M4A_UNVERIFIED,
  M4A_VERIFICATIONS,
} from '@swellwright/contracts';
import { LANGUAGES, resources } from '@swellwright/i18n';

/** What each group of the texts must hold: every member of the list of the contract that it is keyed by. */
const GROUPS: Record<string, readonly string[]> = {
  state: M4A_RUN_STATES,
  direction: M4A_DIRECTIONS,
  action: ['create', 'remove'],
  mode: M4A_MODES,
  risk: ['high'],
  expectation: M4A_EXPECTATIONS,
  verification: M4A_VERIFICATIONS,
  exclusion: M4A_EXCLUSIONS,
  approvalState: M4A_APPROVAL_STATES,
  staleReason: M4A_STALE_REASONS,
  revocation: M4A_REVOCATION_STATES,
  phase: M4A_ATTEMPT_PHASES,
  outcome: M4A_OUTCOMES,
  failure: M4A_FAILURE_KINDS,
  uncertainty: M4A_UNCERTAINTIES,
  unverified: M4A_UNVERIFIED,
  guardState: M4A_GUARD_STATES,
  purpose: M4A_OBSERVATION_PURPOSES,
  slotFinding: M4A_SLOT_FINDINGS,
  unrelated: ['unchanged', 'changed', 'unknown'],
  lateWriter: ['proven', 'not_proven'],
  ledgerFinding: M4A_LEDGER_FINDINGS,
  resolutionKind: ['proven_no_effect'],
  evidenceItem: [
    'sender',
    'queuedDelivery',
    'receiver',
    'noEffect',
    'noRemainingWriter',
    'slotOwnership',
    'slotRevision',
  ],
  evidenceValue: ['accounted', 'proven', 'confirmed'],
  yesNo: ['yes', 'no'],
  eventType: [
    'runCreated',
    'runRequestApproval',
    'runApprove',
    'runReject',
    'runCancelRequested',
    'approvalRevocation',
    'attemptReserved',
    'attemptDispatched',
    'attemptResolved',
    'observationRecorded',
    'resolutionRecorded',
  ],
};

const texts = (language: (typeof LANGUAGES)[number]): Record<string, Record<string, string>> =>
  resources[language].m4a as unknown as Record<string, Record<string, string>>;

describe('the texts of the M4a screen', () => {
  it('hold every member of every closed list of the contract, in both languages', () => {
    assert.equal(M4A_ACTIONS.length, 2, 'the two actions are `create` and `remove`');
    for (const language of LANGUAGES) {
      for (const [group, members] of Object.entries(GROUPS)) {
        assert.deepEqual(
          Object.keys(texts(language)[group] ?? {}).sort(),
          [...members].sort(),
          `${language}: ${group}`,
        );
      }
    }
  });

  it('say, for each headline, only what the model can know', () => {
    // A claim is not an admission, an unknown outcome is not a success, a released guard is not a continuation.
    const banned: Record<(typeof LANGUAGES)[number], RegExp> = {
      en: /\b(delivered|configured|unblock\w*|retr(y|ied)|mark(ed)? (as )?done|set up|completed successfully)\b/iu,
      ru: /(доставлен|настроен|разблокир|повторн\w+ отправ|отмечен\w* (как )?готов|успешно заверш)/iu,
    };
    for (const language of LANGUAGES) {
      const pool = resources[language].m4a;
      for (const group of [pool.headline, pool.notice, pool.banner, pool.actions] as const) {
        for (const [key, text] of Object.entries(group)) {
          assert.doesNotMatch(text, banned[language], `${language}: ${key}`);
        }
      }
    }
  });

  it('keep the headline of each uncertain state free of the words of success', () => {
    const en = resources.en.m4a.headline;
    const uncertain = [en.dispatched, en.reserved, en.queued, en.lostHeld, en.approvalStale];
    for (const text of uncertain) {
      assert.doesNotMatch(text, /\b(succe\w*|done|ready|complete\w*)\b/iu, text);
    }
    // The statements that a send happened or that the receiver took it are only made as denials.
    assert.match(en.dispatched, /has not confirmed/u);
    assert.match(en.reserved, /Nothing is known to have been sent/u);
    assert.match(en.lostReleased, /still recorded as lost/u);
    assert.match(en.lostReleased, /not a success/u);
    const ru = resources.ru.m4a.headline;
    assert.match(ru.dispatched, /не подтвердил/u);
    assert.match(ru.lostReleased, /по-прежнему записан как потерянный/u);
    assert.match(ru.lostReleased, /не успех/u);
  });

  it('say of a revocation that it neither undoes an admission nor releases the slot', () => {
    assert.match(resources.en.m4a.notice.revocationEffective, /does not undo/u);
    assert.match(resources.en.m4a.notice.revocationEffective, /does not release the slot/u);
    assert.match(resources.ru.m4a.notice.revocationEffective, /не отменяет/u);
    assert.match(resources.ru.m4a.notice.revocationEffective, /не освобождает/u);
  });

  it('say of a pending revocation only that it was asked for and is not confirmed, and never that the approval holds', () => {
    // An approval with a pending revocation can be out of date at once, so a claim that it stays in force would
    // contradict the state shown beside it.
    const claimsApprovalHolds: Record<(typeof LANGUAGES)[number], RegExp> = {
      en: /\b(in force|still valid|stays? (valid|approved|usable)|remains? (valid|approved|usable)|still approved|still usable)\b/iu,
      ru: /(в силе|остаётся (действующ|одобрен|в силе)|по-прежнему (действует|одобрен))/iu,
    };
    const pending = {
      en: [
        resources.en.m4a.notice.revocationPending,
        resources.en.m4a.revocation.pending,
        resources.en.m4a.approval.subtitle,
      ],
      ru: [
        resources.ru.m4a.notice.revocationPending,
        resources.ru.m4a.revocation.pending,
        resources.ru.m4a.approval.subtitle,
      ],
    };
    for (const language of LANGUAGES) {
      for (const text of pending[language]) {
        assert.doesNotMatch(text, claimsApprovalHolds[language], `${language}: ${text}`);
      }
    }
    assert.match(resources.en.m4a.notice.revocationPending, /asked for/u);
    assert.match(resources.en.m4a.notice.revocationPending, /not confirmed as in effect/u);
    assert.match(resources.ru.m4a.notice.revocationPending, /запрошен/u);
    assert.match(resources.ru.m4a.notice.revocationPending, /не подтверждено/u);
    // What the effective revocation does say is a label of its own, not a claim for the pending one.
    assert.equal(resources.ru.m4a.revocation.effective, 'В силе');
  });

  it('claim no effect of a rollback that the record does not confirm', () => {
    // `rollback_partial` is the outcome in which something stayed unverified, the slot being empty included.
    const undoes: Record<(typeof LANGUAGES)[number], RegExp> = {
      en: /\b(undo\w*|is gone|was removed|has been removed|rolled back)\b/iu,
      ru: /(отменя\w+|метки нет|удалена|откатан\w*)/iu,
    };
    for (const language of LANGUAGES) {
      const pool = resources[language].m4a;
      for (const [name, text] of [
        ['headline.rollbackPartial', pool.headline.rollbackPartial],
        ['outcome.rollback_partial', pool.outcome.rollback_partial],
        ['state.rollback_partial', pool.state.rollback_partial],
        ['notice.rollbackOf', pool.notice.rollbackOf],
        ['notice.rollbackFollows', pool.notice.rollbackFollows],
        ['links.rollbackOf', pool.links.rollbackOf],
        ['links.rollbackRun', pool.links.rollbackRun],
        ['attempt.rollbackOf', pool.attempt.rollbackOf],
        ['plan.inverse', pool.plan.inverse],
      ] as const) {
        assert.doesNotMatch(text, undoes[language], `${language}: ${name}: ${text}`);
      }
    }
    assert.match(resources.en.m4a.headline.rollbackPartial, /only partly confirmed/u);
    assert.match(resources.en.m4a.headline.rollbackPartial, /not confirmed are listed below/u);
    assert.equal(resources.en.m4a.outcome.rollback_partial, 'Rollback only partly confirmed');
    assert.match(resources.ru.m4a.headline.rollbackPartial, /лишь частично/u);
    assert.match(
      resources.ru.m4a.headline.rollbackPartial,
      /Неподтверждённые условия перечислены ниже/u,
    );
    // A check can be made and fail: the headline says what is not confirmed, never that a check was not possible.
    assert.doesNotMatch(
      resources.en.m4a.headline.rollbackPartial,
      /could not|couldn't|cannot|unable|not possible/iu,
    );
    assert.doesNotMatch(
      resources.ru.m4a.headline.rollbackPartial,
      /не удалось|невозможн|не могл/iu,
    );
    // The list the headline points at is drawn under this label.
    assert.equal(resources.en.m4a.attempt.unverified, 'Conditions not confirmed');
    assert.equal(resources.ru.m4a.attempt.unverified, 'Неподтверждённые условия');
    assert.match(resources.en.m4a.links.rollbackOf, /^Linked source run$/u);
    assert.match(resources.ru.m4a.links.rollbackOf, /^Связанный исходный запуск$/u);
  });

  it('call a lost attempt neither completed nor resolved, and name the release as the release of the guard', () => {
    const finished: Record<(typeof LANGUAGES)[number], RegExp> = {
      en: /\b(complet\w*|finish\w*|resolved)\b/iu,
      ru: /(заверш\w*|разрешён\w*|разрешен\w*)/iu,
    };
    for (const language of LANGUAGES) {
      const pool = resources[language].m4a;
      for (const [name, text] of [
        ['phase.resolved', pool.phase.resolved],
        ['attempt.resolvedAt', pool.attempt.resolvedAt],
        ['eventType.attemptResolved', pool.eventType.attemptResolved],
      ] as const) {
        assert.doesNotMatch(text, finished[language], `${language}: ${name}: ${text}`);
      }
    }
    assert.equal(resources.en.m4a.phase.resolved, 'Outcome recorded');
    assert.equal(resources.en.m4a.eventType.attemptResolved, 'Outcome recorded');
    assert.match(resources.en.m4a.attempt.resolvedAt, /^Outcome recorded/u);
    assert.equal(resources.ru.m4a.phase.resolved, 'Исход записан');
    assert.equal(resources.ru.m4a.eventType.attemptResolved, 'Исход записан');
    assert.match(resources.ru.m4a.attempt.resolvedAt, /^Исход записан/u);

    // The resolution releases the guard of the slot; it does not release or resolve the attempt.
    assert.match(resources.en.m4a.eventType.resolutionRecorded, /guard released/iu);
    assert.doesNotMatch(resources.en.m4a.eventType.resolutionRecorded, /attempt/iu);
    assert.match(resources.en.m4a.resolution.title, /guard/iu);
    assert.doesNotMatch(resources.en.m4a.resolution.title, /attempt/iu);
    assert.match(resources.ru.m4a.eventType.resolutionRecorded, /блокировк/iu);
    assert.doesNotMatch(resources.ru.m4a.eventType.resolutionRecorded, /попытк/iu);
    assert.match(resources.ru.m4a.resolution.title, /блокировк/iu);
    assert.doesNotMatch(resources.ru.m4a.resolution.title, /попытк/iu);
  });

  it('say that an emulator contacted no host, and that this build does not execute', () => {
    assert.equal(resources.en.m4a.banner.emulatorTitle, 'Emulator — no host contacted');
    assert.equal(resources.en.m4a.banner.disabledTitle, 'Execution is disabled in this build');
    assert.equal(resources.ru.m4a.banner.disabledTitle, 'В этой сборке выполнение отключено');
    assert.match(resources.ru.m4a.banner.emulatorTitle, /ни один хост не затронут/u);
  });

  it('name no control that unblocks, retries or marks done', () => {
    for (const language of LANGUAGES) {
      assert.deepEqual(Object.keys(resources[language].m4a.actions).sort(), [
        'approve',
        'evidenceReference',
        'reason',
        'reject',
        'requestCreate',
        'requestRollback',
        'resolveNoEffect',
        'revoke',
        'subtitle',
        'title',
      ]);
    }
  });
});
