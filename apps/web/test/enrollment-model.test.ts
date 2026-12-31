import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  ENROLLMENT_CHECK_CODES,
  ENROLLMENT_CHECK_IDS,
  ENROLLMENT_CHECK_STATUSES,
  type EnrollmentCheck,
  type EnrollmentReport,
  type EnrollmentState,
  type HostKeyScan,
} from '@swellwright/contracts';
import { resources } from '@swellwright/i18n';

import { ApiRequestError, ApiUnreachableError, StepUpCancelledError } from '../src/api.js';
import {
  AttemptIds,
  checkBlock,
  confirmRequestOf,
  defaultEntry,
  eligibleEntries,
  isCurrentScan,
  isStaleReport,
  orderedChecks,
  preflightAction,
  sentenceValues,
} from '../src/enrollment/enrollment-model.js';
import { refreshAfterDestinationReview } from '../src/fleet/ssh-destination-review.js';

const SERVER = '00000000-0000-4000-8000-000000000001';
const ENTRY = '00000000-0000-4000-8000-000000000002';
const OTHER = '00000000-0000-4000-8000-000000000003';

function state(overrides: Partial<EnrollmentState> = {}): EnrollmentState {
  return {
    serverId: SERVER,
    destinationRevision: 3,
    hostKeyConfirmation: {
      serverId: SERVER,
      destinationRevision: 3,
      algorithm: 'ssh-ed25519',
      fingerprintSha256: `SHA256:${'A'.repeat(43)}`,
      confirmedBy: 'owner',
      confirmedAt: '2026-12-31T10:00:00.000Z',
    },
    accessCandidates: [
      { accessId: ENTRY, username: 'root', method: 'password', eligible: true, approved: true },
      { accessId: OTHER, username: 'deploy', method: 'password', eligible: false, approved: true },
    ],
    lastAttempt: null,
    lastReport: null,
    ...overrides,
  };
}

const check = (
  id: EnrollmentCheck['id'],
  status: EnrollmentCheck['status'],
  code: EnrollmentCheck['code'] = 'root',
  values: EnrollmentCheck['values'] = {},
): EnrollmentCheck => ({ id, status, code, values });

describe('what stands between the person and the check', () => {
  it('lets the check start only when the key is confirmed and the password is approved', () => {
    assert.equal(checkBlock(state(), ENTRY, true), null);
    assert.equal(checkBlock(state(), ENTRY, false), 'forbidden');
    assert.equal(checkBlock(state({ hostKeyConfirmation: null }), ENTRY, true), 'confirmation');
    assert.equal(checkBlock(state(), null, true), 'entry');
    assert.equal(checkBlock(state(), OTHER, true), 'entry', 'a login that is not root by password');
    const unapproved = state({
      accessCandidates: [
        { accessId: ENTRY, username: 'root', method: 'password', eligible: true, approved: false },
      ],
    });
    assert.equal(checkBlock(unapproved, ENTRY, true), 'approval');
  });

  it('chooses an entry by itself only when there is exactly one usable', () => {
    assert.deepEqual(
      eligibleEntries(state()).map((entry) => entry.accessId),
      [ENTRY],
    );
    assert.equal(defaultEntry(state()), ENTRY);
    assert.equal(defaultEntry(state({ accessCandidates: [] })), null);
    const two = state({
      accessCandidates: [
        { accessId: ENTRY, username: 'root', method: 'password', eligible: true, approved: true },
        { accessId: OTHER, username: 'root', method: 'password', eligible: true, approved: true },
      ],
    });
    assert.equal(defaultEntry(two), null);
  });
});

describe('the report', () => {
  const report = (checks: EnrollmentCheck[], revision = 3): EnrollmentReport =>
    ({ destinationRevision: revision, checks }) as unknown as EnrollmentReport;

  it('reads what stops the installation first and what is fine last, in a stable order', () => {
    const ordered = orderedChecks(
      report([
        check('identity', 'ok'),
        check('memory', 'warning'),
        check('os', 'blocks'),
        check('docker', 'ok'),
        check('disk', 'unchecked'),
        check('time_sync', 'will_fix'),
        check('ports', 'blocks'),
      ]),
    );
    assert.deepEqual(
      ordered.map((entry) => `${entry.status}:${entry.id}`),
      [
        'blocks:os',
        'blocks:ports',
        'unchecked:disk',
        'warning:memory',
        'will_fix:time_sync',
        'ok:identity',
        'ok:docker',
      ],
    );
  });

  it('writes the values of a check as text for its sentence', () => {
    assert.deepEqual(
      sentenceValues(check('memory', 'ok', 'memory_enough', { mb: 1987, flag: true, name: 'x' })),
      { mb: '1987', flag: 'true', name: 'x' },
    );
  });

  it('does not take a report for another destination as current', () => {
    assert.equal(isStaleReport(report([], 3), state()), false);
    assert.equal(isStaleReport(report([], 2), state()), true);
  });
});

/** A store of the tab that outlives an `AttemptIds`, as `sessionStorage` outlives a reload of the page. */
function tabStore() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
}

describe('the ID of an attempt', () => {
  const UUID_1 = '10000000-0000-4000-8000-000000000001';
  const UUID_2 = '10000000-0000-4000-8000-000000000002';
  const makeIds = () => {
    let n = 0;
    return () => `10000000-0000-4000-8000-00000000000${String(++n)}`;
  };

  it('stays the same while no final answer came, and is new after one', () => {
    const ids = new AttemptIds(makeIds(), 'slot', tabStore());
    assert.equal(ids.next('k'), UUID_1);
    assert.equal(ids.next('k'), UUID_1);
    ids.settle(new ApiUnreachableError());
    assert.equal(ids.next('k'), UUID_1, 'the connection broke: the same request is repeated');
    assert.equal(ids.pending, true);
    ids.settle(undefined);
    assert.equal(ids.pending, false);
    assert.equal(ids.next('k'), UUID_2, 'a report arrived: the next attempt is a new one');
    ids.settle(new ApiRequestError(409, 'enrollment_outcome_unknown', 'lost', undefined));
    assert.equal(ids.pending, false, 'an error that is a final answer for the request');
    assert.equal(ids.next('k'), '10000000-0000-4000-8000-000000000003');
    ids.settle(new ApiUnreachableError());
    assert.notEqual(ids.next('other'), '10000000-0000-4000-8000-000000000003');
  });

  it('spends the ID of a request the server recorded as refused, even when a newer attempt hides it', () => {
    const ids = new AttemptIds(makeIds(), 'slot', tabStore());
    assert.equal(ids.next('k'), UUID_1);
    ids.settle(new ApiUnreachableError());
    // Another operator's attempt is the last one, so `reconcile` cannot end this one: the answer itself must.
    ids.settle(new ApiRequestError(409, 'enrollment_request_refused', 'refused', undefined));
    assert.equal(ids.pending, false);
    assert.equal(ids.next('k'), UUID_2);
  });

  it('keeps the ID when the server said a check is under way, and when the code was refused', () => {
    const ids = new AttemptIds(makeIds(), 'slot', tabStore());
    assert.equal(ids.next('k'), UUID_1);
    ids.settle(new ApiRequestError(409, 'enrollment_busy', 'busy', undefined));
    assert.equal(ids.pending, true, 'the busy attempt may be this very request');
    assert.equal(ids.next('k'), UUID_1);
    ids.settle(new StepUpCancelledError());
    assert.equal(
      ids.next('k'),
      UUID_1,
      'nothing was sent now: an earlier unanswered request stays',
    );
  });

  it('survives a reload of the page: the same request is asked again with the same ID', () => {
    const store = tabStore();
    const make = makeIds();
    const before = new AttemptIds(make, 'slot', store);
    assert.equal(before.next('server|entry|3'), UUID_1);
    before.settle(new ApiUnreachableError());
    // The page was reloaded: a new object, the same store.
    const after = new AttemptIds(make, 'slot', store);
    assert.equal(after.pending, true);
    assert.equal(after.next('server|entry|3'), UUID_1);
    // Another request (entry, revision) never takes it over.
    assert.notEqual(after.next('server|entry|4'), UUID_1);
    // A slot of another server is its own.
    assert.equal(new AttemptIds(makeIds(), 'other-slot', store).pending, false);
  });

  it('forgets a spent ID: after a report, and when the server shows the attempt ended', () => {
    const store = tabStore();
    const ids = new AttemptIds(makeIds(), 'slot', store);
    ids.next('k');
    ids.settle(new ApiRequestError(409, 'enrollment_busy', 'busy', undefined));
    assert.equal(store.map.size, 1);
    const attempt = (state: 'reserved' | 'checked' | 'lost', requestId: string) =>
      ({ requestId, state }) as unknown as EnrollmentState['lastAttempt'];
    ids.reconcile(attempt('reserved', UUID_1));
    assert.equal(ids.pending, true, 'still under way');
    ids.reconcile(attempt('checked', UUID_2));
    assert.equal(ids.pending, true, 'the ended attempt is another request');
    ids.reconcile(attempt('checked', UUID_1.toUpperCase()));
    assert.equal(ids.pending, false);
    assert.equal(store.map.size, 0, 'nothing is left in the store');
    const again = new AttemptIds(makeIds(), 'slot', store);
    assert.equal(again.pending, false);
  });

  it('makes one login for a lost answer, a busy answer and a reload: every repeat carries the same ID', () => {
    // The server of the made-up exchange: it logs in once per request ID and says "busy" while that attempt runs.
    const logins = new Map<string, 'running' | 'checked'>();
    const ask = (id: string): 'busy' | 'report' | 'lost-answer' => {
      const known = logins.get(id);
      if (known === 'running') return 'busy';
      if (known === 'checked') return 'report';
      logins.set(id, 'running');
      return 'lost-answer';
    };
    const store = tabStore();
    const make = makeIds();
    const key = 'server|entry|3';
    const sent: string[] = [];
    const press = (ids: AttemptIds): ReturnType<typeof ask> => {
      const id = ids.next(key);
      sent.push(id);
      const reply = ask(id);
      if (reply === 'lost-answer') ids.settle(new ApiUnreachableError());
      else if (reply === 'busy') {
        ids.settle(new ApiRequestError(409, 'enrollment_busy', 'busy', undefined));
      } else ids.settle(undefined);
      return reply;
    };
    let ids = new AttemptIds(make, 'slot', store);
    assert.equal(
      press(ids),
      'lost-answer',
      'the first press: the login happened, the answer did not arrive',
    );
    assert.equal(press(ids), 'busy', 'a second press while the attempt runs');
    ids = new AttemptIds(make, 'slot', store); // the page was reloaded
    assert.equal(press(ids), 'busy');
    // The server finishes the attempt; the page reads the state and spends the ID.
    logins.set(UUID_1, 'checked');
    ids.reconcile({
      requestId: UUID_1,
      state: 'checked',
    } as unknown as EnrollmentState['lastAttempt']);
    assert.equal(ids.pending, false);
    assert.deepEqual(sent, [UUID_1, UUID_1, UUID_1], 'one ID for every repeat');
    assert.equal(logins.size, 1, 'exactly one login was ever made');
    // A press after the end is a new attempt with a new ID.
    assert.notEqual(ids.next(key), UUID_1);
  });

  it('keeps the ID on every error but the two that end the request: a lost answer, then a 429, then a reload', () => {
    const store = tabStore();
    const make = makeIds();
    const ids = new AttemptIds(make, 'slot', store);
    assert.equal(ids.next('k'), UUID_1);
    ids.settle(new ApiUnreachableError());
    // The 429 is raised before the server looks the request up: it says nothing about the attempt that was made.
    ids.settle(new ApiRequestError(429, 'rate_limited', 'slow down', undefined));
    assert.equal(ids.pending, true);
    const after = new AttemptIds(make, 'slot', store);
    assert.equal(after.next('k'), UUID_1, 'the same request after the reload');
    for (const [status, code] of [
      [409, 'destination_changed'],
      [409, 'secret_destination_unapproved'],
      [502, 'ssh_connect_failed'],
      [500, 'internal_error'],
      [403, 'forbidden'],
      [429, 'rate_limited'],
    ] as const) {
      after.settle(new ApiRequestError(status, code, 'no', undefined));
      assert.equal(after.pending, true, code);
      assert.equal(after.next('k'), UUID_1, code);
    }
    after.settle(new Error('not an API error at all'));
    assert.equal(after.pending, true);
    // The two ends: the server's own record that this request's end was lost, and a report.
    after.settle(new ApiRequestError(409, 'enrollment_outcome_unknown', 'lost', undefined));
    assert.equal(after.pending, false);
    assert.equal(after.next('k'), UUID_2);
    after.settle(undefined);
    assert.equal(after.pending, false);
  });

  it('takes the request ID once, before the code is asked for: a refresh while the dialog is open changes nothing', async () => {
    const ids = new AttemptIds(makeIds(), 'slot', tabStore());
    const sent: { accessId: string; expectedRevision: number; requestId: string }[] = [];
    let step: 'needs code' | 'accepted' = 'needs code';
    // What the step-up dialog does: the call is made, refused for want of a code, and made again after the code.
    const send = (request: (typeof sent)[number]): Promise<string> => {
      sent.push(request);
      if (step === 'needs code') {
        return Promise.reject(new ApiRequestError(403, 'step_up_required', 'code', undefined));
      }
      return Promise.resolve('report');
    };
    const action = preflightAction(
      ids,
      'server|entry|3',
      { accessId: ENTRY, expectedRevision: 3 },
      send,
    );
    // The state of the server is read again while the dialog is open: the key of the next press is another one.
    assert.notEqual(ids.next('server|entry|4'), UUID_1);
    await assert.rejects(action(), { code: 'step_up_required' });
    step = 'accepted';
    assert.equal(await action(), 'report');
    assert.deepEqual(
      sent.map((request) => request.requestId),
      [UUID_1, UUID_1],
      'the repeat after the code is the same request',
    );
    assert.deepEqual(sent[0], sent[1]);
  });

  it('is called by the screen before the step-up, not inside it', async () => {
    const { readFile } = await import('node:fs/promises');
    const source = await readFile(
      new URL('../../src/enrollment/enrollment-section.tsx', import.meta.url),
      'utf8',
    );
    const call = source.indexOf('preflightAction(');
    const run = source.indexOf('step.run(', call);
    assert.ok(call > 0 && run > call, 'the action is built before step.run');
    assert.ok(!source.includes('step.run(() =>'), 'no request ID is made inside the retried call');
  });

  it('does not trust what the store holds: garbage is no ID', () => {
    for (const raw of [
      '',
      'null',
      '[]',
      '{"id":"not-a-uuid","key":"k"}',
      `{"id":"${UUID_1}"}`,
      '{{',
    ]) {
      const store = tabStore();
      store.map.set('slot', raw);
      assert.equal(new AttemptIds(makeIds(), 'slot', store).pending, false, raw);
    }
    const refusing = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
      removeItem: () => {
        throw new Error('blocked');
      },
    };
    const ids = new AttemptIds(makeIds(), 'slot', refusing);
    assert.equal(ids.next('k'), UUID_1, 'a store that refuses costs the reload, not the check');
  });
});

describe('the key that is confirmed', () => {
  const scan = (revision: number): HostKeyScan =>
    ({
      status: 'new',
      algorithm: 'ssh-ed25519',
      fingerprintSha256: `SHA256:${'B'.repeat(43)}`,
      sshDestinationRevision: revision,
    }) as unknown as HostKeyScan;

  it('asks for the revision the key was read at, not the one the page has by now', () => {
    assert.deepEqual(confirmRequestOf(scan(3), false), {
      fingerprintSha256: `SHA256:${'B'.repeat(43)}`,
      expectedRevision: 3,
    });
    assert.deepEqual(confirmRequestOf(scan(3), true), {
      fingerprintSha256: `SHA256:${'B'.repeat(43)}`,
      expectedRevision: 3,
      replace: true,
    });
  });

  it('does not take a scan of an earlier revision for the current one', () => {
    assert.equal(isCurrentScan(scan(3), state()), true);
    assert.equal(isCurrentScan(scan(2), state()), false);
    assert.equal(isCurrentScan(scan(4), state()), false);
  });
});

describe('what an approval makes stale', () => {
  it('refreshes the list of the approvals and the first steps of connecting the server', async () => {
    const seen: (readonly unknown[])[] = [];
    await refreshAfterDestinationReview(
      {
        invalidateQueries: (filters) => {
          seen.push(filters.queryKey);
          assert.equal(filters.exact, true);
          return Promise.resolve();
        },
      },
      SERVER,
    );
    assert.deepEqual(seen, [
      ['vault', 'ssh-destinations', SERVER],
      ['server', SERVER, 'enrollment'],
    ]);
  });
});
describe('the texts of the check', () => {
  const lacking = (language: 'en' | 'ru'): string[] => {
    const connect = resources[language].connect.check as unknown as {
      codes: Record<string, string>;
      checks: Record<string, string>;
      statuses: Record<string, string>;
    };
    return [
      ...ENROLLMENT_CHECK_CODES.filter((code) => !(code in connect.codes)).map((c) => `code ${c}`),
      ...ENROLLMENT_CHECK_IDS.filter((id) => !(id in connect.checks)).map((id) => `check ${id}`),
      ...ENROLLMENT_CHECK_STATUSES.filter((s) => !(s in connect.statuses)).map(
        (s) => `status ${s}`,
      ),
    ];
  };

  for (const language of ['en', 'ru'] as const) {
    it(`has a sentence for every code, check and status of the contract (${language})`, () => {
      assert.deepEqual(lacking(language), []);
    });
  }

  for (const language of ['en', 'ru'] as const) {
    it(`shows no markup characters on the screen: no backtick in any text (${language})`, () => {
      const found: string[] = [];
      const walk = (node: unknown, path: string): void => {
        if (typeof node === 'string') {
          if (node.includes('`')) found.push(path);
        } else if (typeof node === 'object' && node !== null) {
          for (const [key, value] of Object.entries(node)) walk(value, `${path}.${key}`);
        }
      };
      walk(resources[language].connect, 'connect');
      assert.deepEqual(found, []);
    });
  }

  it('names the same values in both languages', () => {
    const codes = resources.en.connect.check.codes as Record<string, string>;
    const ru = resources.ru.connect.check.codes as Record<string, string>;
    for (const code of ENROLLMENT_CHECK_CODES) {
      const names = (text: string | undefined) =>
        [...(text ?? '').matchAll(/\{\{(\w+)\}\}/gu)].map((match) => match[1]).sort();
      assert.deepEqual(names(ru[code]), names(codes[code]), code);
    }
  });
});
