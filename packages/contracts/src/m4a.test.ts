import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { z } from 'zod';

import {
  AUDIT_ACTIONS,
  buildOpenApi,
  CreateM4aRunRequestSchema,
  ERROR_CODES,
  M4A_ACTION_FOR_DIRECTION,
  M4A_ACTIONS,
  M4A_ERROR_CODES,
  M4A_ERROR_MESSAGES,
  M4A_ERROR_REASONS,
  M4A_ERROR_STATUS,
  M4A_EVENTS_PAGE_MAX,
  M4A_KEPT_ERROR_CODES,
  M4A_WRITE_UNKNOWN_MESSAGE,
  M4A_FIXTURES,
  M4A_MODES,
  M4A_RUN_STATES,
  M4A_UNVERIFIED,
  M4aApprovalViewSchema,
  M4aAttemptViewSchema,
  M4aDecisionRequestSchema,
  type M4aErrorCode,
  M4aErrorSchema,
  M4aEventPageSchema,
  M4aEventSchema,
  M4aEventsQuerySchema,
  M4aKeptErrorCodeSchema,
  M4aObservationViewSchema,
  M4aPlanSchema,
  M4aReceiverRefusalSchema,
  M4aRefusalSchema,
  M4aRunViewSchema,
  RequestM4aRollbackRequestSchema,
  routes,
  M4aAdmissionSchema,
} from './index.js';

const REMOVE = Symbol('remove');
type Edit = readonly [path: readonly (string | number)[], value: unknown];
type Node = Record<string | number, unknown>;

/** A deep copy of a fixture with some places changed (or removed): the way each negative test builds its input. */
function changed(base: unknown, ...edits: Edit[]): unknown {
  const copy = structuredClone(base) as Node;
  for (const [path, value] of edits) {
    let node = copy;
    for (const key of path.slice(0, -1)) {
      node = node[key] as Node;
    }
    const last = path[path.length - 1];
    if (last === undefined) {
      throw new Error('An edit needs a path.');
    }
    if (value === REMOVE) {
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
      delete node[last];
    } else {
      node[last] = value;
    }
  }
  return copy;
}

/** Refused, and refused at the place the test is about: a typo elsewhere in the input must not pass for the check. */
function refused(schema: z.ZodType, value: unknown, where: string): void {
  const result = schema.safeParse(value);
  assert.equal(result.success, false, `expected a refusal at ${where}`);
  const paths = result.error.issues.map((issue) => issue.path.join('.'));
  assert.ok(
    paths.some((path) => path === where || path.startsWith(`${where}.`)),
    `refused at ${paths.join(' | ')}, not at ${where}`,
  );
}

function accepted(schema: z.ZodType, value: unknown): void {
  const result = schema.safeParse(value);
  assert.ok(result.success, JSON.stringify(result.error?.issues));
}

const { requests, runs, events, errors } = M4A_FIXTURES;

describe('M4a fixtures', () => {
  it('parse with their schemas, so an example cannot drift from the contract', () => {
    accepted(CreateM4aRunRequestSchema, requests.create);
    accepted(RequestM4aRollbackRequestSchema, requests.rollback);
    for (const request of [
      requests.approve,
      requests.approveOwnRequest,
      requests.reject,
      requests.revoke,
      requests.resolveNoEffect,
    ]) {
      accepted(M4aDecisionRequestSchema, request);
    }
    for (const run of Object.values(runs)) {
      accepted(M4aRunViewSchema, run);
    }
    accepted(M4aEventPageSchema, events.lost);
    for (const error of Object.values(errors)) {
      accepted(M4aErrorSchema, error);
    }
  });

  it('show the cases ADR 0057 cares about', () => {
    const lost = runs.lost.attempt;
    const partial = runs.rollbackPartial.attempt;
    const stale = runs.staleApproval.approval;
    assert.ok(lost && partial && stale);
    assert.equal(lost.outcome, 'lost');
    assert.equal(lost.guard.state, 'held');
    assert.equal(partial.outcome, 'rollback_partial');
    assert.ok(partial.unverified.length > 0);
    // A partial rollback proves the writer ended; a rollback that cannot is `lost`.
    assert.equal(runs.rollbackPartial.observations[0]?.noLateWriter, 'proven');
    assert.equal(
      runs.lostResolved.attempt?.outcome,
      'lost',
      'a resolution keeps the original outcome',
    );
    assert.equal(runs.lostResolved.resolution?.kind, 'proven_no_effect');
    assert.ok(runs.lostResolved.attempt.guard.releasedAt);
    assert.equal(runs.lost.cancelRequestedAt !== null, true, 'a pending cancel stays visible');
    assert.equal(runs.lost.state, 'awaiting_input');
    for (const run of Object.values(runs)) {
      assert.equal(run.plan.risk, 'high');
    }
    assert.equal(stale.state, 'stale');
    assert.ok(stale.staleReasons.length > 0);
    assert.equal(runs.staleApproval.attempt, null, 'a stale approval sent nothing');
    assert.equal(runs.rolledBack.approval?.selfApproval, true);
    assert.equal(runs.succeeded.rollbackRunId, runs.rolledBack.id);
    assert.equal(runs.rolledBack.rollbackOfRunId, runs.succeeded.id);
    assert.equal(
      runs.rolledBack.attempt?.rollbackOfAttemptId,
      runs.succeeded.attempt?.id,
      'a rollback names the exact create attempt',
    );
  });

  it('never carry a host, an address, a path, a command or a credential', () => {
    const forbiddenKeys = new Set([
      'host',
      'hostname',
      'address',
      'ip',
      'port',
      'path',
      'file',
      'filename',
      'directory',
      'dir',
      'command',
      'cmd',
      'argv',
      'args',
      'script',
      'executable',
      'payload',
      'body',
      'content',
      'credential',
      'secret',
      'password',
      'token',
      'privateKey',
      'output',
      'stdout',
      'stderr',
    ]);
    const walk = (node: unknown, where: string): void => {
      if (typeof node === 'string') {
        assert.ok(!/[\\/]/u.test(node), `${where} looks like a path: ${node}`);
        assert.ok(!/\b\d{1,3}(?:\.\d{1,3}){3}\b/u.test(node), `${where} looks like an address`);
      } else if (Array.isArray(node)) {
        node.forEach((item, index) => {
          walk(item, `${where}[${String(index)}]`);
        });
      } else if (node !== null && typeof node === 'object') {
        for (const [key, value] of Object.entries(node)) {
          assert.ok(!forbiddenKeys.has(key), `${where}.${key} is a forbidden field`);
          walk(value, `${where}.${key}`);
        }
      }
    };
    walk(M4A_FIXTURES, 'fixtures');
  });
});

describe('M4a requests', () => {
  const forbidden = [
    'host',
    'address',
    'path',
    'command',
    'script',
    'executable',
    'payload',
    'credential',
    'secret',
    'target',
    'targetAlias',
    'action',
    'slot',
  ];

  it('say nothing but an idempotency key (and what a decision or a rollback refers to)', () => {
    assert.deepEqual(Object.keys(CreateM4aRunRequestSchema.shape), ['idempotencyKey']);
    assert.deepEqual(Object.keys(RequestM4aRollbackRequestSchema.shape).sort(), [
      'idempotencyKey',
      'sourceAttemptId',
    ]);
  });

  it('refuse a host, a path, a command, a credential, a payload or an executable, whatever they are called', () => {
    const bases: [z.ZodType, unknown][] = [
      [CreateM4aRunRequestSchema, requests.create],
      [RequestM4aRollbackRequestSchema, requests.rollback],
      [M4aDecisionRequestSchema, requests.approve],
      [M4aDecisionRequestSchema, requests.reject],
      [M4aDecisionRequestSchema, requests.revoke],
    ];
    for (const [schema, base] of bases) {
      for (const name of [...forbidden, 'anythingElse']) {
        const result = schema.safeParse({ ...(base as object), [name]: '/var/lib/x' });
        assert.equal(result.success, false, `${name} must be refused`);
      }
    }
  });

  it('refuse a missing key, a malformed one and a missing reference', () => {
    refused(CreateM4aRunRequestSchema, {}, 'idempotencyKey');
    refused(CreateM4aRunRequestSchema, { idempotencyKey: 'not-a-uuid' }, 'idempotencyKey');
    refused(
      RequestM4aRollbackRequestSchema,
      changed(requests.rollback, [['sourceAttemptId'], REMOVE]),
      'sourceAttemptId',
    );
    refused(
      M4aDecisionRequestSchema,
      changed(requests.approve, [['envelopeHash'], REMOVE]),
      'envelopeHash',
    );
    refused(
      M4aDecisionRequestSchema,
      changed(requests.approve, [['planHash'], 'A'.repeat(64)]),
      'planHash',
    );
    refused(
      M4aDecisionRequestSchema,
      changed(requests.revoke, [['approvalId'], REMOVE]),
      'approvalId',
    );
    refused(
      M4aDecisionRequestSchema,
      changed(requests.approve, [['confirmSelfApproval'], 'yes']),
      'confirmSelfApproval',
    );
    refused(
      M4aDecisionRequestSchema,
      changed(requests.approve, [['decision'], 'force']),
      'decision',
    );
  });

  it('do not let one decision carry the fields of another', () => {
    refused(M4aDecisionRequestSchema, { ...requests.reject, envelopeHash: 'a'.repeat(64) }, '');
    refused(M4aDecisionRequestSchema, { ...requests.revoke, planHash: 'a'.repeat(64) }, '');
  });
});

describe('M4a plan', () => {
  const base = runs.awaitingApproval.plan;
  const rollback = runs.rolledBack.plan;

  it('ties the action to the direction and the preimage to the action', () => {
    accepted(M4aPlanSchema, base);
    accepted(M4aPlanSchema, rollback);
    assert.deepEqual(
      [...M4A_ACTIONS],
      [M4A_ACTION_FOR_DIRECTION.apply, M4A_ACTION_FOR_DIRECTION.rollback],
    );
    refused(M4aPlanSchema, changed(base, [['action'], 'lab.marker.remove.v1']), 'action');
    refused(
      M4aPlanSchema,
      changed(base, [['expectation'], 'marker_owned_by_attempt']),
      'expectation',
    );
    refused(
      M4aPlanSchema,
      changed(base, [['verification'], 'fresh_observation_marker_absent']),
      'verification',
    );
    refused(M4aPlanSchema, changed(base, [['inverse'], null]), 'inverse');
    refused(M4aPlanSchema, changed(rollback, [['inverse'], 'lab.marker.create.v1']), 'inverse');
  });

  it('refuses an action outside the catalogue and a mode that could reach a real host', () => {
    refused(M4aPlanSchema, changed(base, [['action'], 'lab.marker.create.v2']), 'action');
    refused(M4aPlanSchema, changed(base, [['mode'], 'ssh']), 'mode');
    assert.deepEqual([...M4A_MODES], ['disabled', 'emulator']);
  });

  it('refuses a binding that names another plan, direction or action', () => {
    refused(
      M4aPlanSchema,
      changed(base, [['binding', 'planHash'], 'f'.repeat(64)]),
      'binding.planHash',
    );
    refused(
      M4aPlanSchema,
      changed(base, [['binding', 'direction'], 'rollback']),
      'binding.direction',
    );
    refused(
      M4aPlanSchema,
      changed(base, [['binding', 'action'], 'lab.marker.remove.v1']),
      'binding.action',
    );
  });

  it('needs the attempt a rollback undoes, and only a rollback has one', () => {
    refused(
      M4aPlanSchema,
      changed(rollback, [['binding', 'rollbackOfAttemptId'], null]),
      'binding.rollbackOfAttemptId',
    );
    refused(
      M4aPlanSchema,
      changed(base, [['binding', 'rollbackOfAttemptId'], runs.succeeded.id]),
      'binding.rollbackOfAttemptId',
    );
    refused(
      M4aPlanSchema,
      changed(rollback, [['binding', 'rollbackOfAttemptId'], rollback.binding.attemptId]),
      'binding.rollbackOfAttemptId',
    );
  });

  it('refuses a window that ends before it starts, and a slot or an alias that could be a place', () => {
    refused(
      M4aPlanSchema,
      changed(base, [['binding', 'notAfter'], base.binding.notBefore]),
      'binding.notAfter',
    );
    refused(M4aPlanSchema, changed(base, [['binding', 'slot'], '/srv/marker']), 'binding.slot');
    for (const alias of ['203.0.113.7', 'lab.example.net', '/lab', 'Lab', '']) {
      refused(M4aPlanSchema, changed(base, [['targetAlias'], alias]), 'targetAlias');
    }
  });

  it('requires the three declared exclusions, once each', () => {
    refused(
      M4aPlanSchema,
      changed(base, [['exclusions'], ['receiver_ledger', 'tombstones']]),
      'exclusions',
    );
    refused(M4aPlanSchema, changed(base, [['exclusions'], []]), 'exclusions');
    refused(
      M4aPlanSchema,
      changed(base, [
        ['exclusions'],
        ['receiver_ledger', 'tombstones', 'audit_history', 'tombstones'],
      ]),
      'exclusions',
    );
    refused(
      M4aPlanSchema,
      changed(base, [['exclusions'], ['receiver_ledger', 'tombstones', 'tmp_files']]),
      'exclusions.2',
    );
  });

  it('names one of the two immutable workflow keys, with the version that the key carries', () => {
    assert.equal(base.workflowKey, 'lab.marker.apply.v1');
    assert.equal(rollback.workflowKey, 'lab.marker.rollback.v1');
    refused(
      M4aPlanSchema,
      changed(base, [['workflowKey'], 'lab.marker.rollback.v1']),
      'workflowKey',
    );
    refused(M4aPlanSchema, changed(base, [['workflowKey'], 'lab.marker.apply']), 'workflowKey');
    refused(M4aPlanSchema, changed(base, [['workflowKey'], 'lab.marker.apply.v2']), 'workflowKey');
    refused(
      M4aPlanSchema,
      changed(rollback, [['workflowKey'], 'lab.marker.apply.v1']),
      'workflowKey',
    );
    refused(M4aPlanSchema, changed(base, [['workflowVersion'], 2]), 'workflowVersion');
  });

  it('is high risk in every case: the contract has no lower level to offer', () => {
    for (const risk of ['low', 'medium', 'critical']) {
      refused(M4aPlanSchema, changed(base, [['risk'], risk]), 'risk');
      refused(M4aPlanSchema, changed(rollback, [['risk'], risk]), 'risk');
    }
  });

  it('binds the admission generation, the lab set and the evidence with its expiry', () => {
    for (const field of [
      'admissionGeneration',
      'labSetRevision',
      'evidenceId',
      'evidenceExpiresAt',
    ]) {
      refused(M4aPlanSchema, changed(base, [['binding', field], REMOVE]), `binding.${field}`);
    }
    refused(
      M4aPlanSchema,
      changed(base, [['binding', 'admissionGeneration'], 0]),
      'binding.admissionGeneration',
    );
    refused(
      M4aPlanSchema,
      changed(base, [['binding', 'evidenceId'], 'not-a-uuid']),
      'binding.evidenceId',
    );
    refused(
      M4aPlanSchema,
      changed(base, [['binding', 'evidenceExpiresAt'], base.binding.notBefore]),
      'binding.evidenceExpiresAt',
    );
    // The generation is not the epoch: they are two fields.
    assert.notEqual(
      Object.keys(base.binding).indexOf('admissionGeneration'),
      Object.keys(base.binding).indexOf('targetEpoch'),
    );
  });

  it('holds the approval age at 15 minutes', () => {
    refused(
      M4aPlanSchema,
      changed(base, [['approvalMaxAgeSeconds'], 3600]),
      'approvalMaxAgeSeconds',
    );
  });
});

describe('M4a approval', () => {
  const pending = runs.awaitingApproval.approval;
  const reserved = runs.succeeded.approval;
  const stale = runs.staleApproval.approval;

  it('accepts the examples', () => {
    for (const approval of [pending, reserved, stale, runs.rolledBack.approval]) {
      accepted(M4aApprovalViewSchema, approval);
    }
  });

  it('lists the reasons of a stale approval, and only of a stale one', () => {
    refused(M4aApprovalViewSchema, changed(stale, [['staleReasons'], []]), 'staleReasons');
    refused(
      M4aApprovalViewSchema,
      changed(reserved, [['staleReasons'], ['plan_changed']]),
      'staleReasons',
    );
    refused(
      M4aApprovalViewSchema,
      changed(stale, [['staleReasons'], ['plan_changed', 'plan_changed']]),
      'staleReasons',
    );
    refused(
      M4aApprovalViewSchema,
      changed(stale, [['staleReasons'], ['the_moon']]),
      'staleReasons.0',
    );
  });

  it('keeps a pending approval free of any decision', () => {
    refused(
      M4aApprovalViewSchema,
      changed(pending, [['decidedBy'], runs.succeeded.approval?.decidedBy]),
      'decidedAt',
    );
    refused(M4aApprovalViewSchema, changed(pending, [['stepUp'], true]), 'state');
    refused(
      M4aApprovalViewSchema,
      changed(pending, [['validUntil'], '2026-12-26T10:10:00Z']),
      'state',
    );
  });

  it('gives a granted approval a deadline of 15 minutes at most', () => {
    refused(M4aApprovalViewSchema, changed(reserved, [['validUntil'], null]), 'validUntil');
    refused(
      M4aApprovalViewSchema,
      changed(reserved, [['validUntil'], '2026-12-26T10:17:01Z']),
      'validUntil',
    );
    accepted(M4aApprovalViewSchema, changed(reserved, [['validUntil'], '2026-12-26T10:17:00Z']));
  });

  it('records self-approval exactly when the person who decided is the one who asked', () => {
    refused(M4aApprovalViewSchema, changed(reserved, [['selfApproval'], true]), 'selfApproval');
    refused(
      M4aApprovalViewSchema,
      changed(runs.rolledBack.approval, [['selfApproval'], false]),
      'selfApproval',
    );
  });

  it('needs a person behind a rejection, a revocation or a grant', () => {
    for (const state of ['approved', 'rejected', 'revoked']) {
      refused(
        M4aApprovalViewSchema,
        changed(
          reserved,
          [['state'], state],
          [['decidedBy'], null],
          [['decidedAt'], null],
          [['selfApproval'], false],
        ),
        'decidedBy',
      );
    }
  });

  it('keeps reservation apart from the decision: a reserved approval can still be revoked or go stale', () => {
    const pendingRevocation = runs.revocationPending.approval;
    const revoked = runs.revokedBeforeAdmission.approval;
    assert.ok(pendingRevocation && revoked);
    accepted(M4aApprovalViewSchema, pendingRevocation);
    accepted(M4aApprovalViewSchema, revoked);
    assert.equal(
      pendingRevocation.state,
      'approved',
      'a pending revocation is not yet a revocation',
    );
    assert.equal(revoked.state, 'revoked');
    assert.notEqual(
      revoked.reservedAt,
      null,
      'the reservation stays on record after the revocation',
    );
    assert.equal(
      M4aApprovalViewSchema.safeParse({ ...reserved, state: 'reserved' }).success,
      false,
    );
    accepted(
      M4aApprovalViewSchema,
      changed(reserved, [['state'], 'stale'], [['staleReasons'], ['destination_revision_changed']]),
    );
    // Never report pending as effective: the state turns to `revoked` only with an effective revocation, and back.
    refused(M4aApprovalViewSchema, changed(pendingRevocation, [['state'], 'revoked']), 'state');
    refused(
      M4aApprovalViewSchema,
      changed(pendingRevocation, [['revocation', 'effectiveAt'], '2026-12-26T10:03:05Z']),
      'revocation.effectiveAt',
    );
    refused(M4aApprovalViewSchema, changed(revoked, [['state'], 'approved']), 'state');
    refused(
      M4aApprovalViewSchema,
      changed(revoked, [['revocation', 'effectiveAt'], null]),
      'revocation.effectiveAt',
    );
    refused(M4aApprovalViewSchema, changed(revoked, [['revocation'], null]), 'state');
    // `effectiveAt` is the receiver's clock and `requestedAt` the control plane's: the two are not compared, so a
    // receiver that runs behind can still acknowledge a revocation that was asked for a moment before.
    accepted(
      M4aApprovalViewSchema,
      changed(revoked, [['revocation', 'effectiveAt'], '2026-12-26T10:03:01Z']),
    );
    // A revocation needs a grant to revoke, and a reservation needs one to consume.
    refused(
      M4aApprovalViewSchema,
      changed(pending, [
        ['revocation'],
        {
          state: 'pending',
          requestedAt: '2026-12-26T10:01:00Z',
          effectiveAt: null,
          receiverSeq: null,
          recordedEventSeq: null,
        },
      ]),
      'revocation',
    );
    refused(
      M4aApprovalViewSchema,
      changed(pending, [['reservedAt'], '2026-12-26T10:03:00Z']),
      'reservedAt',
    );
    refused(
      M4aApprovalViewSchema,
      changed(reserved, [['reservedAt'], '2026-12-26T10:01:00Z']),
      'reservedAt',
    );
    refused(
      M4aApprovalViewSchema,
      changed(reserved, [['reservedAt'], '2026-12-26T10:17:00Z']),
      'reservedAt',
    );
    refused(
      M4aApprovalViewSchema,
      changed(reserved, [['state'], 'rejected'], [['validUntil'], null]),
      'reservedAt',
    );
  });
});

describe('M4a approval, revocation independent of expiry and of reservation', () => {
  const granted = runs.succeeded.approval;
  const stale = runs.staleApproval.approval;
  const revoked = runs.revokedBeforeAdmission.approval;
  const pendingRevocation = {
    state: 'pending',
    requestedAt: '2026-12-26T10:05:00Z',
    effectiveAt: null,
    receiverSeq: null,
    recordedEventSeq: null,
  };

  it('keeps a pending revocation on an approval that has gone stale, as on one that has not', () => {
    accepted(M4aApprovalViewSchema, changed(granted, [['revocation'], pendingRevocation]));
    accepted(M4aApprovalViewSchema, changed(stale, [['revocation'], pendingRevocation]));
    // Reserved, stale and asked to be revoked, all at once.
    accepted(
      M4aApprovalViewSchema,
      changed(
        granted,
        [['state'], 'stale'],
        [['staleReasons'], ['destination_revision_changed']],
        [['revocation'], pendingRevocation],
      ),
    );
    // A pending revocation never turns the state into `revoked`, whichever state it is on.
    refused(
      M4aApprovalViewSchema,
      changed(stale, [['revocation'], pendingRevocation], [['state'], 'revoked']),
      'state',
    );
  });

  it('orders a reservation and a revocation by the record of the store, never by a timestamp', () => {
    assert.ok(revoked);
    assert.equal(revoked.reservedEventSeq, 4);
    assert.equal(revoked.revocation?.recordedEventSeq, 6);
    accepted(M4aApprovalViewSchema, revoked);
    // Reserved before the revocation was recorded (event 4 against event 6): fine whatever the clocks say. The same
    // millisecond, or a receiver clock that runs behind, makes no difference.
    for (const at of ['2026-12-26T10:03:05Z', '2026-12-26T10:03:30Z']) {
      accepted(
        M4aApprovalViewSchema,
        changed(revoked, [['reservedAt'], at], [['reservedEventSeq'], 5]),
      );
    }
    // Reserved after it was recorded (event 6 or later): refused even when the timestamps would say the reverse.
    for (const seq of [6, 7, 40]) {
      refused(
        M4aApprovalViewSchema,
        changed(revoked, [['reservedEventSeq'], seq]),
        'reservedEventSeq',
      );
    }
    // The two come together: a reservation has its place in the record, and so has an effective revocation.
    refused(
      M4aApprovalViewSchema,
      changed(revoked, [['reservedEventSeq'], null]),
      'reservedEventSeq',
    );
    refused(
      M4aApprovalViewSchema,
      changed(runs.staleApproval.approval, [['reservedEventSeq'], 5]),
      'reservedEventSeq',
    );
    refused(
      M4aApprovalViewSchema,
      changed(revoked, [['revocation', 'recordedEventSeq'], null]),
      'revocation.recordedEventSeq',
    );
    refused(
      M4aApprovalViewSchema,
      changed(granted, [['revocation'], { ...pendingRevocation, recordedEventSeq: 6 }]),
      'revocation.recordedEventSeq',
    );
    // Effective means the receiver authority acknowledged it in its own order; pending has no place in that order.
    refused(
      M4aApprovalViewSchema,
      changed(revoked, [['revocation', 'receiverSeq'], null]),
      'revocation.receiverSeq',
    );
    refused(
      M4aApprovalViewSchema,
      changed(granted, [['revocation'], { ...pendingRevocation, receiverSeq: 4 }]),
      'revocation.receiverSeq',
    );
  });
});

describe('M4a attempt', () => {
  const succeeded = runs.succeeded.attempt;
  const lost = runs.lost.attempt;
  const partial = runs.rollbackPartial.attempt;
  const rolledBack = runs.rolledBack.attempt;

  it('accepts the examples', () => {
    for (const attempt of [succeeded, lost, partial, rolledBack]) {
      accepted(M4aAttemptViewSchema, attempt);
    }
  });

  it('allows each direction only its own outcomes', () => {
    refused(M4aAttemptViewSchema, changed(succeeded, [['outcome'], 'rolled_back']), 'outcome');
    refused(M4aAttemptViewSchema, changed(succeeded, [['outcome'], 'rollback_partial']), 'outcome');
    refused(M4aAttemptViewSchema, changed(rolledBack, [['outcome'], 'succeeded']), 'outcome');
    refused(
      M4aAttemptViewSchema,
      changed(rolledBack, [['action'], 'lab.marker.create.v1']),
      'action',
    );
  });

  it('allows an outcome only in the phase `resolved`, and the phase only with an outcome', () => {
    refused(
      M4aAttemptViewSchema,
      changed(succeeded, [['phase'], 'dispatched'], [['resolvedAt'], null]),
      'outcome',
    );
    refused(M4aAttemptViewSchema, changed(succeeded, [['outcome'], null]), 'outcome');
    refused(M4aAttemptViewSchema, changed(succeeded, [['resolvedAt'], null]), 'outcome');
    refused(M4aAttemptViewSchema, changed(succeeded, [['phase'], 'reserved']), 'dispatchedAt');
    refused(
      M4aAttemptViewSchema,
      changed(
        succeeded,
        [['phase'], 'dispatched'],
        [['outcome'], null],
        [['resolvedAt'], null],
        [['verifiedByObservationId'], null],
        [['dispatchedAt'], null],
      ),
      'dispatchedAt',
    );
  });

  it('keeps the guard on an attempt that has no outcome yet', () => {
    refused(
      M4aAttemptViewSchema,
      changed(
        succeeded,
        [['phase'], 'dispatched'],
        [['outcome'], null],
        [['resolvedAt'], null],
        [['verifiedByObservationId'], null],
      ),
      'guard',
    );
    refused(
      M4aAttemptViewSchema,
      changed(lost, [['guard', 'releasedAt'], '2026-12-26T10:30:00Z']),
      'guard.releasedAt',
    );
  });

  it('says what is uncertain for a lost attempt, which kind of failure for a failed one', () => {
    refused(M4aAttemptViewSchema, changed(lost, [['uncertainty'], null]), 'uncertainty');
    refused(M4aAttemptViewSchema, changed(succeeded, [['uncertainty'], 'send']), 'uncertainty');
    refused(M4aAttemptViewSchema, changed(lost, [['dispatchedAt'], null]), 'dispatchedAt');
    refused(M4aAttemptViewSchema, changed(succeeded, [['outcome'], 'failed']), 'failure');
    refused(
      M4aAttemptViewSchema,
      changed(succeeded, [['failure'], 'definite_rejection']),
      'failure',
    );
    accepted(
      M4aAttemptViewSchema,
      changed(
        succeeded,
        [['outcome'], 'failed'],
        [['failure'], 'definite_rejection'],
        [['verifiedByObservationId'], null],
        [['admission'], null],
      ),
    );
  });

  it('does not call a create succeeded, or a remove rolled back, without the observation that verified it', () => {
    refused(
      M4aAttemptViewSchema,
      changed(succeeded, [['verifiedByObservationId'], null]),
      'verifiedByObservationId',
    );
    refused(
      M4aAttemptViewSchema,
      changed(rolledBack, [['verifiedByObservationId'], null]),
      'verifiedByObservationId',
    );
    refused(
      M4aAttemptViewSchema,
      changed(lost, [['verifiedByObservationId'], runs.succeeded.id]),
      'verifiedByObservationId',
    );
    // A failure accounted for at its end names the observation that showed no effect; another failure names none.
    accepted(
      M4aAttemptViewSchema,
      changed(succeeded, [['outcome'], 'failed'], [['failure'], 'terminal_accounted']),
    );
    refused(
      M4aAttemptViewSchema,
      changed(succeeded, [['outcome'], 'failed'], [['failure'], 'definite_rejection']),
      'verifiedByObservationId',
    );
  });

  it('lists what a partial rollback left open, and nothing else lists it', () => {
    refused(M4aAttemptViewSchema, changed(partial, [['unverified'], []]), 'unverified');
    refused(
      M4aAttemptViewSchema,
      changed(rolledBack, [['unverified'], ['slot_absent']]),
      'unverified',
    );
    refused(
      M4aAttemptViewSchema,
      changed(partial, [['unverified'], ['slot_absent', 'slot_absent']]),
      'unverified',
    );
    refused(
      M4aAttemptViewSchema,
      changed(partial, [['verifiedByObservationId'], runs.rolledBack.id]),
      'verifiedByObservationId',
    );
  });

  it('ends a cancel before any possible send as a failure of its own kind, with the record kept', () => {
    const cancelled = runs.cancelledBeforeSend.attempt;
    assert.ok(cancelled);
    accepted(M4aAttemptViewSchema, cancelled);
    assert.equal(cancelled.outcome, 'failed');
    assert.equal(cancelled.failure, 'cancelled_before_send');
    assert.equal(cancelled.dispatchedAt, null);
    // Once a send was possible a cancel is a request and the outcome is not "cancelled before send".
    refused(
      M4aAttemptViewSchema,
      changed(cancelled, [['dispatchedAt'], '2026-12-26T10:03:02Z']),
      'dispatchedAt',
    );
    refused(
      M4aAttemptViewSchema,
      changed(succeeded, [['outcome'], 'failed'], [['failure'], 'cancelled_before_send']),
      'dispatchedAt',
    );
  });

  it('needs a possible send for every outcome that rests on one, in an order that makes sense', () => {
    for (const attempt of [succeeded, partial, rolledBack, lost]) {
      refused(M4aAttemptViewSchema, changed(attempt, [['dispatchedAt'], null]), 'dispatchedAt');
    }
    refused(
      M4aAttemptViewSchema,
      changed(succeeded, [['dispatchedAt'], '2026-12-26T10:02:59Z']),
      'dispatchedAt',
    );
    refused(
      M4aAttemptViewSchema,
      changed(succeeded, [['resolvedAt'], '2026-12-26T10:03:09Z']),
      'resolvedAt',
    );
  });

  it('needs the receiver admission record for a result that ran, and has none for one that did not', () => {
    const cancelled = runs.cancelledBeforeSend.attempt;
    assert.ok(succeeded && rolledBack && cancelled && partial);
    assert.ok(succeeded.admission);
    // What a receiver answer proves (ADR 0057): a success, a rollback and a partial rollback each stand on the
    // receiver's terminal answer for this very operation, its record of the admission. A partial rollback without one is
    // a remove that may never have run: it is `lost`, not partial.
    for (const attempt of [succeeded, rolledBack, partial]) {
      refused(M4aAttemptViewSchema, changed(attempt, [['admission'], null]), 'admission');
    }
    // An uncertain outcome has none (the receiver may never have answered), and a refused attempt was not admitted.
    accepted(M4aAttemptViewSchema, lost);
    assert.equal(lost?.admission, null);
    refused(M4aAttemptViewSchema, changed(lost, [['admission'], succeeded.admission]), 'admission');
    refused(
      M4aAttemptViewSchema,
      changed(
        succeeded,
        [['outcome'], 'failed'],
        [['failure'], 'definite_rejection'],
        [['verifiedByObservationId'], null],
      ),
      'admission',
    );
    refused(
      M4aAttemptViewSchema,
      changed(cancelled, [['admission'], succeeded.admission]),
      'admission',
    );
    // The admission time is the receiver's clock and the send time the control plane's: a receiver that runs behind
    // still admitted, and its record is not turned away for showing an earlier time.
    accepted(
      M4aAttemptViewSchema,
      changed(succeeded, [['admission', 'admittedAt'], '2026-12-26T10:03:09Z']),
    );
    refused(
      M4aAttemptViewSchema,
      changed(succeeded, [['admission', 'receiverSeq'], 0]),
      'admission.receiverSeq',
    );
    refused(
      M4aAttemptViewSchema,
      changed(succeeded, [['admission', 'admittedAt'], REMOVE]),
      'admission.admittedAt',
    );
  });

  it('releases the guard only at or after the outcome that was recorded', () => {
    for (const attempt of [succeeded, partial, rolledBack]) {
      // Before the send was possible, while it was in flight, and one moment before the outcome.
      for (const at of ['2026-12-26T10:03:05Z', '2026-12-26T10:03:20Z', '2026-12-26T10:03:39Z']) {
        refused(
          M4aAttemptViewSchema,
          changed(attempt, [['guard', 'releasedAt'], at]),
          'guard.releasedAt',
        );
      }
      accepted(
        M4aAttemptViewSchema,
        changed(attempt, [['guard', 'releasedAt'], '2026-12-26T10:03:40Z']),
      );
      // A release after the outcome is a separate, later record; the view only shows when it happened.
      accepted(
        M4aAttemptViewSchema,
        changed(attempt, [['guard', 'releasedAt'], '2026-12-26T10:30:00Z']),
      );
    }
  });

  it('never leaves the reappearance of a create open on a partial rollback', () => {
    assert.ok(partial);
    assert.ok(!(M4A_UNVERIFIED as readonly string[]).includes('no_create_can_reappear'));
    refused(
      M4aAttemptViewSchema,
      changed(partial, [['unverified'], ['no_create_can_reappear']]),
      'unverified.0',
    );
    refused(
      M4aAttemptViewSchema,
      changed(partial, [['unverified'], ['unrelated_entries_unchanged', 'no_create_can_reappear']]),
      'unverified.1',
    );
  });

  it('ties a rollback to the attempt it undoes', () => {
    refused(
      M4aAttemptViewSchema,
      changed(rolledBack, [['rollbackOfAttemptId'], null]),
      'rollbackOfAttemptId',
    );
    refused(
      M4aAttemptViewSchema,
      changed(succeeded, [['rollbackOfAttemptId'], runs.lost.id]),
      'rollbackOfAttemptId',
    );
  });
});

describe('M4a observation', () => {
  const owned = runs.succeeded.observations[0];
  const absent = runs.rolledBack.observations[0];

  it('accepts the examples', () => {
    accepted(M4aObservationViewSchema, owned);
    accepted(M4aObservationViewSchema, absent);
    accepted(M4aObservationViewSchema, runs.lost.observations[0]);
  });

  it('names the owner exactly when the entry is owned', () => {
    refused(M4aObservationViewSchema, changed(owned, [['ownerAttemptId'], null]), 'ownerAttemptId');
    refused(
      M4aObservationViewSchema,
      changed(absent, [['ownerAttemptId'], runs.succeeded.id]),
      'ownerAttemptId',
    );
    refused(
      M4aObservationViewSchema,
      changed(owned, [['slot'], 'present_foreign']),
      'ownerAttemptId',
    );
  });

  it('proves nothing from a ledger that is missing, restored, inconsistent or unreadable', () => {
    for (const ledger of ['missing', 'restored', 'inconsistent', 'unreadable']) {
      refused(M4aObservationViewSchema, changed(absent, [['ledger'], ledger]), 'noLateWriter');
      refused(M4aObservationViewSchema, changed(absent, [['ledger'], ledger]), 'slot');
    }
  });

  it('names the target by its alias, so evidence cannot belong to another target', () => {
    refused(M4aObservationViewSchema, changed(owned, [['targetAlias'], REMOVE]), 'targetAlias');
    refused(
      M4aObservationViewSchema,
      changed(owned, [['targetAlias'], 'lab.example']),
      'targetAlias',
    );
    refused(M4aObservationViewSchema, changed(owned, [['targetAlias'], 'Lab One']), 'targetAlias');
  });

  it('has no field for text that the receiver printed', () => {
    // A view drops what it does not declare, so a receiver's text cannot ride along through a parse.
    const parsed = M4aObservationViewSchema.parse({ ...(owned as object), stdout: 'ok' });
    assert.equal('stdout' in parsed, false);
    const shape = JSON.stringify(Object.keys(M4aObservationViewSchema.shape));
    assert.ok(!/stdout|stderr|output|text|message|path/u.test(shape));
  });
});

describe('M4a run', () => {
  it('accepts every example', () => {
    for (const run of Object.values(runs)) {
      accepted(M4aRunViewSchema, run);
    }
  });

  it('parks a run whose writer is unresolved at `awaiting_input`, open, whatever was asked for meanwhile', () => {
    // The cancel in the example is pending and the run is still `awaiting_input`: a request is not a result.
    assert.notEqual(runs.lost.cancelRequestedAt, null);
    for (const state of [
      'cancelled',
      'succeeded',
      'failed',
      'rolled_back',
      'rollback_partial',
      'running',
      'queued',
      'paused',
      'rollback_requested',
      'rolling_back',
    ]) {
      refused(M4aRunViewSchema, changed(runs.lost, [['state'], state]), 'state');
    }
    // It is not a finished run either.
    refused(
      M4aRunViewSchema,
      changed(runs.lost, [['finishedAt'], '2026-12-26T10:05:00Z']),
      'finishedAt',
    );
    // A rollback attempt that is lost parks in the same way.
    const lostRollback = changed(
      runs.rolledBack,
      [['attempt', 'outcome'], 'lost'],
      [['attempt', 'uncertainty'], 'writer_termination'],
      [['attempt', 'verifiedByObservationId'], null],
      [['attempt', 'admission'], null],
      [['attempt', 'guard'], { state: 'held', since: '2026-12-26T10:03:00Z', releasedAt: null }],
      [['state'], 'awaiting_input'],
      [['finishedAt'], null],
    );
    accepted(M4aRunViewSchema, lostRollback);
    // A lost attempt shows no admission: its outcome stands on no answer of the receiver.
    refused(
      M4aRunViewSchema,
      changed(lostRollback, [['attempt', 'admission'], runs.rolledBack.attempt?.admission]),
      'attempt.admission',
    );
    refused(M4aRunViewSchema, changed(lostRollback, [['state'], 'rolled_back']), 'state');
  });

  it('releases the guard of a lost attempt only with a recorded resolution that rests on bound evidence', () => {
    const resolved = runs.lostResolved;
    assert.equal(resolved.attempt?.outcome, 'lost');
    // Without the resolution the released guard is refused, and a held guard with a resolution is too.
    refused(M4aRunViewSchema, changed(resolved, [['resolution'], null]), 'attempt.guard');
    refused(
      M4aRunViewSchema,
      changed(runs.lost, [['resolution'], resolved.resolution]),
      'resolution',
    );
    refused(
      M4aRunViewSchema,
      changed(resolved, [['attempt', 'guard', 'releasedAt'], '2026-12-26T10:41:00Z']),
      'resolution.resolvedAt',
    );
    refused(
      M4aRunViewSchema,
      changed(resolved, [['resolution', 'attemptId'], runs.lost.id]),
      'resolution.attemptId',
    );
    // The evidence is the observation: no marker alone is not enough, it must also show no late writer and a good ledger.
    for (const edit of [
      [['observations', 0, 'slot'], 'present_foreign'],
      [['observations', 0, 'noLateWriter'], 'not_proven'],
      [['observations', 0, 'attemptId'], runs.lost.id],
    ] as const) {
      refused(
        M4aRunViewSchema,
        changed(resolved, [[...edit[0]], edit[1]], [['observations', 0, 'ownerAttemptId'], null]),
        'resolution.observationId',
      );
    }
    refused(
      M4aRunViewSchema,
      changed(
        resolved,
        [['observations', 0, 'ledger'], 'restored'],
        [['observations', 0, 'noLateWriter'], 'not_proven'],
        [['observations', 0, 'slot'], 'unknown'],
      ),
      'resolution.observationId',
    );
    // A resolution is an evidence-bound decision, not a claim: every item of the evidence has to hold.
    for (const item of [
      'sender',
      'queuedDelivery',
      'receiver',
      'noEffect',
      'noRemainingWriter',
      'slotOwnership',
      'slotRevision',
    ]) {
      refused(
        M4aRunViewSchema,
        changed(resolved, [['resolution', 'evidence', item], 'unproven']),
        `resolution.evidence.${item}`,
      );
      refused(
        M4aRunViewSchema,
        changed(resolved, [['resolution', 'evidence', item], REMOVE]),
        `resolution.evidence.${item}`,
      );
    }
    refused(
      M4aRunViewSchema,
      changed(resolved, [['resolution', 'stepUp'], false]),
      'resolution.stepUp',
    );
    refused(
      M4aRunViewSchema,
      changed(resolved, [['resolution', 'kind'], 'force_unlock']),
      'resolution.kind',
    );
  });

  it('leaves a run with a resolved loss at `awaiting_input` and nowhere else, `failed` and `cancelled` included', () => {
    const final = new Set(['succeeded', 'failed', 'cancelled', 'rolled_back', 'rollback_partial']);
    for (const resolved of [runs.lostResolved, runs.lostRollbackResolved]) {
      accepted(M4aRunViewSchema, resolved);
      assert.equal(resolved.state, 'awaiting_input');
      for (const state of M4A_RUN_STATES.filter((candidate) => candidate !== 'awaiting_input')) {
        refused(
          M4aRunViewSchema,
          // The finish time is set exactly for a final state, so the state itself is what is refused.
          changed(
            resolved,
            [['state'], state],
            [['finishedAt'], final.has(state) ? '2026-12-26T10:41:00Z' : null],
          ),
          'state',
        );
      }
    }
  });

  it('resolves nothing but a lost attempt', () => {
    const resolved = runs.lostResolved;
    refused(
      M4aRunViewSchema,
      changed(runs.succeeded, [['resolution'], resolved.resolution]),
      'resolution',
    );
    refused(
      M4aRunViewSchema,
      changed(runs.staleApproval, [['resolution'], resolved.resolution]),
      'resolution',
    );
  });

  it('keeps each direction to its own states, and a result to the attempt that has it', () => {
    for (const state of ['rollback_requested', 'rolling_back', 'rolled_back', 'rollback_partial']) {
      refused(M4aRunViewSchema, changed(runs.awaitingApproval, [['state'], state]), 'state');
    }
    for (const state of ['queued', 'running', 'paused', 'succeeded']) {
      refused(M4aRunViewSchema, changed(runs.rolledBack, [['state'], state]), 'state');
    }
    refused(M4aRunViewSchema, changed(runs.succeeded, [['state'], 'failed']), 'state');
    refused(M4aRunViewSchema, changed(runs.rolledBack, [['state'], 'rollback_partial']), 'state');
    refused(M4aRunViewSchema, changed(runs.rollbackPartial, [['state'], 'rolled_back']), 'state');
    refused(
      M4aRunViewSchema,
      changed(runs.succeeded, [['attempt'], null], [['approval', 'state'], 'approved']),
      'state',
    );
    // An attempt with no outcome yet is not a final run.
    refused(
      M4aRunViewSchema,
      changed(
        runs.succeeded,
        [['attempt', 'phase'], 'dispatched'],
        [['attempt', 'outcome'], null],
        [['attempt', 'resolvedAt'], null],
        [['attempt', 'verifiedByObservationId'], null],
        [['attempt', 'guard'], { state: 'held', since: '2026-12-26T10:03:00Z', releasedAt: null }],
      ),
      'state',
    );
    // A final state comes with a finish time and only a final state does.
    refused(M4aRunViewSchema, changed(runs.succeeded, [['finishedAt'], null]), 'finishedAt');
    refused(
      M4aRunViewSchema,
      changed(runs.awaitingApproval, [['finishedAt'], '2026-12-26T10:05:00Z']),
      'finishedAt',
    );
  });

  it('does not call a result what the observations do not show', () => {
    // A create is `succeeded` only when a fresh observation of that attempt shows its own entry.
    refused(
      M4aRunViewSchema,
      changed(
        runs.succeeded,
        [['observations', 0, 'slot'], 'absent'],
        [['observations', 0, 'ownerAttemptId'], null],
      ),
      'attempt.verifiedByObservationId',
    );
    refused(
      M4aRunViewSchema,
      changed(runs.succeeded, [['observations'], []]),
      'attempt.verifiedByObservationId',
    );
    refused(
      M4aRunViewSchema,
      changed(runs.succeeded, [['observations', 0, 'noLateWriter'], 'not_proven']),
      'attempt.verifiedByObservationId',
    );
    // A remove is `rolled_back` only when the slot is absent and nothing else changed.
    refused(
      M4aRunViewSchema,
      changed(runs.rolledBack, [['observations', 0, 'unrelatedEntries'], 'unknown']),
      'attempt.verifiedByObservationId',
    );
    refused(
      M4aRunViewSchema,
      changed(
        runs.rolledBack,
        [['observations', 0, 'slot'], 'present_foreign'],
        [['observations', 0, 'ownerAttemptId'], null],
      ),
      'attempt.verifiedByObservationId',
    );
  });

  it('calls a rollback partial only after proof that no late writer remains', () => {
    const partial = runs.rollbackPartial;
    const seen = partial.observations[0];
    assert.ok(seen);
    assert.equal(seen.noLateWriter, 'proven');
    assert.equal(seen.unrelatedEntries, 'unknown');
    refused(
      M4aRunViewSchema,
      changed(partial, [['observations', 0, 'noLateWriter'], 'not_proven']),
      'observations',
    );
    refused(M4aRunViewSchema, changed(partial, [['observations'], []]), 'observations');
    refused(
      M4aRunViewSchema,
      changed(
        partial,
        [['observations', 0, 'ledger'], 'inconsistent'],
        [['observations', 0, 'slot'], 'unknown'],
      ),
      'observations',
    );
  });

  it('never makes a run its own rollback or the rollback of itself', () => {
    refused(
      M4aRunViewSchema,
      changed(runs.rolledBack, [['rollbackOfRunId'], runs.rolledBack.id]),
      'rollbackOfRunId',
    );
    refused(
      M4aRunViewSchema,
      changed(runs.succeeded, [['rollbackRunId'], runs.succeeded.id]),
      'rollbackRunId',
    );
  });

  it('ends an approval no later than the window and the mandatory evidence', () => {
    refused(
      M4aRunViewSchema,
      changed(runs.succeeded, [['plan', 'binding', 'evidenceExpiresAt'], '2026-12-26T10:10:00Z']),
      'approval.validUntil',
    );
    refused(
      M4aRunViewSchema,
      changed(runs.succeeded, [['approval', 'envelopeHash'], 'd'.repeat(64)]),
      'approval.envelopeHash',
    );
  });

  it('links a rollback to the run it undoes, and an apply to nothing', () => {
    refused(
      M4aRunViewSchema,
      changed(runs.rolledBack, [['rollbackOfRunId'], null]),
      'rollbackOfRunId',
    );
    refused(
      M4aRunViewSchema,
      changed(runs.succeeded, [['rollbackOfRunId'], runs.lost.id]),
      'rollbackOfRunId',
    );
    refused(
      M4aRunViewSchema,
      changed(runs.rolledBack, [['rollbackRunId'], runs.lost.id]),
      'rollbackRunId',
    );
  });

  it('keeps the plan, the approval and the attempt about one thing', () => {
    refused(
      M4aRunViewSchema,
      changed(runs.succeeded, [['plan', 'binding', 'runId'], runs.lost.id]),
      'plan.binding.runId',
    );
    refused(
      M4aRunViewSchema,
      changed(runs.succeeded, [['approval', 'planHash'], 'e'.repeat(64)]),
      'approval.planHash',
    );
    refused(
      M4aRunViewSchema,
      changed(runs.succeeded, [['attempt', 'id'], runs.lost.id]),
      'attempt.id',
    );
    refused(
      M4aRunViewSchema,
      changed(runs.succeeded, [['attempt', 'approvalId'], runs.lost.id]),
      'attempt.approvalId',
    );
    refused(M4aRunViewSchema, changed(runs.succeeded, [['mode'], 'disabled']), 'plan.mode');
    refused(
      M4aRunViewSchema,
      changed(runs.succeeded, [['direction'], 'rollback']),
      'plan.direction',
    );
  });

  it('reserves the approval for the attempt that used it, and only then', () => {
    const { succeeded, staleApproval } = runs;
    assert.equal(succeeded.approval?.state, 'approved', 'the reservation is not a state');
    assert.equal(succeeded.approval.reservedAt, succeeded.attempt?.reservedAt);
    refused(
      M4aRunViewSchema,
      changed(succeeded, [['approval', 'reservedAt'], null]),
      'approval.reservedAt',
    );
    refused(
      M4aRunViewSchema,
      changed(succeeded, [['approval', 'reservedAt'], '2026-12-26T10:03:01Z']),
      'approval.reservedAt',
    );
    refused(M4aRunViewSchema, changed(succeeded, [['attempt'], null]), 'approval.reservedAt');
    refused(
      M4aRunViewSchema,
      changed(staleApproval, [['approval', 'reservedAt'], '2026-12-26T10:03:00Z']),
      'approval.reservedAt',
    );
  });

  it('shows a revocation between the reservation and the admission, pending and then effective', () => {
    const pending = runs.revocationPending;
    const effective = runs.revokedBeforeAdmission;
    assert.ok(pending.attempt && effective.attempt && pending.approval && effective.approval);
    // The same approval and the same attempt, first with a revocation that is only asked for, then in force.
    assert.equal(pending.approval.id, effective.approval.id);
    assert.equal(pending.attempt.id, effective.attempt.id);
    assert.equal(pending.approval.revocation?.state, 'pending');
    assert.equal(pending.approval.state, 'approved', 'a pending revocation changes nothing yet');
    assert.equal(effective.approval.revocation?.state, 'effective');
    assert.equal(effective.approval.state, 'revoked');
    assert.equal(effective.attempt.dispatchedAt, null, 'nothing was ever sent');
    assert.equal(effective.attempt.failure, 'definite_rejection');
    accepted(M4aRunViewSchema, pending);
    accepted(M4aRunViewSchema, effective);
    // Neither a revocation nor the reservation it follows may be dropped from the view.
    refused(
      M4aRunViewSchema,
      changed(effective, [['approval', 'reservedAt'], null]),
      'approval.reservedAt',
    );
    refused(M4aRunViewSchema, changed(effective, [['attempt'], null]), 'approval.reservedAt');
  });

  it('does not call a result successful unless the receiver admitted it before the deadline and before any revocation', () => {
    const sent = runs.succeeded;
    assert.equal(sent.approval?.validUntil, '2026-12-26T10:17:00Z');
    // The receiver order decides, not the time a send first became possible: the admission has its own sequence number.
    const revoke = (receiverSeq: number, effectiveAt = '2026-12-26T10:03:20Z'): unknown =>
      changed(
        sent,
        [['approval', 'state'], 'revoked'],
        [
          ['approval', 'revocation'],
          {
            state: 'effective',
            requestedAt: '2026-12-26T10:03:01Z',
            effectiveAt,
            receiverSeq,
            recordedEventSeq: 6,
          },
        ],
      );
    // Admitted at sequence 3. A revocation that took effect at 4 or later came after it; at 3 or earlier it came first.
    accepted(M4aRunViewSchema, revoke(4));
    for (const seq of [3, 2, 1]) {
      refused(M4aRunViewSchema, revoke(seq), 'attempt.admission.receiverSeq');
    }
    // The clock does not stand in for the order: an earlier time with a later sequence is still after the admission.
    accepted(M4aRunViewSchema, revoke(4, '2026-12-26T10:03:05Z'));
    refused(M4aRunViewSchema, revoke(2, '2026-12-26T10:03:30Z'), 'attempt.admission.receiverSeq');
    // An effective revocation with no admission at all stops a send that never happened, and nothing is called successful.
    refused(
      M4aRunViewSchema,
      changed(revoke(4), [['attempt', 'admission'], null]),
      'attempt.admission',
    );
    // A run that was never admitted, and has a revocation in force, is not a success; it can be a failure.
    accepted(M4aRunViewSchema, runs.revokedBeforeAdmission);

    // The deadline is the end of the approval, on the clock of the control plane (as are `validUntil` and the time a send
    // first became possible). The receiver checks it on its own clock, and writes down only that it admitted.
    // So a send that first became possible strictly before the deadline is consistent with an admission whatever the
    // receiver clock says: ahead of the control plane (after the deadline) or behind it (before the send).
    for (const admittedAt of [
      '2026-12-26T10:17:30Z',
      '2026-12-26T10:03:00Z',
      '2026-12-26T10:17:00Z',
    ]) {
      accepted(
        M4aRunViewSchema,
        changed(sent, [['attempt', 'admission', 'admittedAt'], admittedAt]),
      );
      accepted(
        M4aRunViewSchema,
        changed(runs.rolledBack, [['attempt', 'admission', 'admittedAt'], admittedAt]),
      );
    }
    // A send that first became possible at or after the deadline cannot have been admitted in time; that is the same clock.
    const lateSend = (at: string): unknown =>
      changed(
        sent,
        [['attempt', 'dispatchedAt'], at],
        [['attempt', 'resolvedAt'], '2026-12-26T10:19:40Z'],
        [['attempt', 'guard', 'releasedAt'], '2026-12-26T10:19:40Z'],
        [['observations', 0, 'observedAt'], '2026-12-26T10:19:30Z'],
      );
    accepted(M4aRunViewSchema, lateSend('2026-12-26T10:16:59Z'));
    for (const at of ['2026-12-26T10:17:00Z', '2026-12-26T10:17:01Z', '2026-12-26T10:18:00Z']) {
      refused(M4aRunViewSchema, lateSend(at), 'attempt.dispatchedAt');
    }
    // The rollback is held to the same rule.
    refused(
      M4aRunViewSchema,
      changed(runs.rolledBack, [['attempt', 'dispatchedAt'], '2026-12-26T10:17:00Z']),
      'attempt.dispatchedAt',
    );
  });

  it('keeps an attempt out of the states that come before it, and a send out of the states that wait for one', () => {
    for (const state of ['planned', 'awaiting_approval']) {
      refused(M4aRunViewSchema, changed(runs.revocationPending, [['state'], state]), 'state');
    }
    // A planned run has no approval yet, and a reservation needs the attempt that consumed it.
    refused(M4aRunViewSchema, changed(runs.awaitingApproval, [['state'], 'planned']), 'state');
    // Before the send the run may be waiting in the queue, once a send was possible it may not.
    const sending = changed(
      runs.revocationPending,
      [['approval', 'revocation'], null],
      [['attempt', 'phase'], 'dispatched'],
      [['attempt', 'dispatchedAt'], '2026-12-26T10:03:10Z'],
    );
    refused(M4aRunViewSchema, sending, 'state');
    for (const state of ['running', 'paused']) {
      accepted(M4aRunViewSchema, changed(sending, [['state'], state]));
    }
    accepted(M4aRunViewSchema, changed(runs.revocationPending, [['approval', 'revocation'], null]));
    // A rollback is claimed from `rollback_requested`: also not after a possible send.
    refused(
      M4aRunViewSchema,
      changed(
        runs.rolledBack,
        [['state'], 'rollback_requested'],
        [['finishedAt'], null],
        [['attempt', 'phase'], 'dispatched'],
        [['attempt', 'outcome'], null],
        [['attempt', 'resolvedAt'], null],
        [['attempt', 'verifiedByObservationId'], null],
        [['attempt', 'guard'], { state: 'held', since: '2026-12-26T10:03:00Z', releasedAt: null }],
      ),
      'state',
    );
  });

  it('calls a rollback partial only when a send was possible', () => {
    refused(
      M4aRunViewSchema,
      changed(runs.rollbackPartial, [['attempt', 'dispatchedAt'], null]),
      'attempt.dispatchedAt',
    );
    refused(
      M4aRunViewSchema,
      changed(runs.rollbackPartial, [['attempt', 'unverified'], ['no_create_can_reappear']]),
      'attempt.unverified',
    );
  });

  it('shows a cancel before any possible send as `cancelled`, with the attempt kept', () => {
    const cancelled = runs.cancelledBeforeSend;
    assert.equal(cancelled.state, 'cancelled');
    assert.notEqual(cancelled.attempt, null, 'the record of the attempt stays');
    // It needs the cancel that was asked for, and is not a plain failure.
    refused(
      M4aRunViewSchema,
      changed(cancelled, [['cancelRequestedAt'], null]),
      'cancelRequestedAt',
    );
    refused(M4aRunViewSchema, changed(cancelled, [['state'], 'failed']), 'state');
    refused(
      M4aRunViewSchema,
      changed(runs.revokedBeforeAdmission, [['state'], 'cancelled']),
      'state',
    );
    // After a send was possible nothing turns into `cancelled`: it is `lost`, with the request still visible.
    refused(M4aRunViewSchema, changed(runs.lost, [['state'], 'cancelled']), 'state');
    refused(M4aRunViewSchema, changed(runs.succeeded, [['state'], 'cancelled']), 'state');
  });

  it('releases a lost remove only while the create marker is still there, owned by the attempt it should have removed', () => {
    const resolved = runs.lostRollbackResolved;
    const undone = resolved.attempt?.rollbackOfAttemptId;
    assert.ok(undone);
    accepted(M4aRunViewSchema, resolved);
    assert.equal(resolved.observations[0]?.slot, 'present_owned');
    assert.equal(resolved.observations[0].ownerAttemptId, undone);
    // An absent marker is compatible with a removal that was performed: it cannot release a lost remove.
    refused(
      M4aRunViewSchema,
      changed(
        resolved,
        [['observations', 0, 'slot'], 'absent'],
        [['observations', 0, 'ownerAttemptId'], null],
      ),
      'resolution.observationId',
    );
    // The entry is another attempt's or foreign: not what the remove was about.
    refused(
      M4aRunViewSchema,
      changed(resolved, [['observations', 0, 'ownerAttemptId'], runs.lost.id]),
      'resolution.observationId',
    );
    refused(
      M4aRunViewSchema,
      changed(
        resolved,
        [['observations', 0, 'slot'], 'present_foreign'],
        [['observations', 0, 'ownerAttemptId'], null],
      ),
      'resolution.observationId',
    );
    // The other way round for a lost create: a marker of its own means the create may have happened.
    const create = runs.lostResolved;
    refused(
      M4aRunViewSchema,
      changed(
        create,
        [['observations', 0, 'slot'], 'present_owned'],
        [['observations', 0, 'ownerAttemptId'], create.attempt?.id],
      ),
      'resolution.observationId',
    );
  });

  describe('binds the evidence of an outcome to this attempt, this target and this installation', () => {
    const resolved = runs.lostResolved;
    const observed = (at: string): unknown =>
      changed(resolved, [['observations', 0, 'observedAt'], at]);

    it('for a resolution, in time', () => {
      accepted(M4aRunViewSchema, observed('2026-12-26T10:35:00Z'));
      // Made before the approval was reserved, or before a send could happen: it cannot show what a send did.
      for (const at of ['2026-12-26T10:02:00Z', '2026-12-26T10:03:05Z', '2026-12-26T10:03:09Z']) {
        refused(M4aRunViewSchema, observed(at), 'resolution.observationId');
      }
      // Made after the resolution, or too long before it.
      for (const at of ['2026-12-26T10:40:01Z', '2026-12-26T10:34:59Z', '2026-12-26T10:30:00Z']) {
        refused(M4aRunViewSchema, observed(at), 'resolution.observationId');
      }
      // The release cannot come before the loss it releases.
      refused(
        M4aRunViewSchema,
        changed(
          resolved,
          [['observations', 0, 'observedAt'], '2026-12-26T10:03:20Z'],
          [['resolution', 'resolvedAt'], '2026-12-26T10:03:35Z'],
          [['attempt', 'guard', 'releasedAt'], '2026-12-26T10:03:35Z'],
        ),
        'resolution.resolvedAt',
      );
    });

    it('for a resolution, in place and installation', () => {
      refused(
        M4aRunViewSchema,
        changed(resolved, [['observations', 0, 'targetEpoch'], 2]),
        'resolution.observationId',
      );
      refused(
        M4aRunViewSchema,
        changed(resolved, [['observations', 0, 'targetAlias'], 'lab-two']),
        'resolution.observationId',
      );
      // An observation is made with the access that is current now, not the access the plan was admitted on.
      accepted(
        M4aRunViewSchema,
        changed(
          resolved,
          [['observations', 0, 'accessRevision'], 9],
          [['observations', 0, 'destinationRevision'], 11],
        ),
      );
    });

    it('for a verified outcome and a partial one', () => {
      for (const run of [runs.succeeded, runs.rolledBack, runs.rollbackPartial]) {
        const where =
          run.attempt?.outcome === 'rollback_partial'
            ? 'observations'
            : 'attempt.verifiedByObservationId';
        accepted(
          M4aRunViewSchema,
          changed(
            run,
            [['observations', 0, 'accessRevision'], 9],
            [['observations', 0, 'destinationRevision'], 11],
          ),
        );
        for (const edit of [
          [['observations', 0, 'observedAt'], '2026-12-26T10:02:00Z'],
          [['observations', 0, 'observedAt'], '2026-12-26T10:03:05Z'],
          [['observations', 0, 'observedAt'], '2026-12-26T10:03:41Z'],
          [['observations', 0, 'targetEpoch'], 2],
          [['observations', 0, 'targetAlias'], 'lab-two'],
        ] as const) {
          refused(M4aRunViewSchema, changed(run, [[...edit[0]], edit[1]]), where);
        }
        // Too old for the moment the attempt was resolved.
        refused(
          M4aRunViewSchema,
          changed(run, [['attempt', 'resolvedAt'], '2026-12-26T10:09:00Z']),
          where,
        );
      }
    });
  });

  it('needs a fresh step-up for every granted approval, because both actions are high risk', () => {
    refused(
      M4aRunViewSchema,
      changed(runs.succeeded, [['approval', 'stepUp'], false]),
      'approval.stepUp',
    );
    refused(
      M4aRunViewSchema,
      changed(runs.rolledBack, [['approval', 'stepUp'], false]),
      'approval.stepUp',
    );
  });
});

describe('M4a events', () => {
  const page = events.lost;

  it('are numbered without gaps and say where to ask next', () => {
    refused(M4aEventPageSchema, changed(page, [['events', 3, 'seq'], 9]), 'events.3.seq');
    refused(M4aEventPageSchema, changed(page, [['nextAfter'], 5]), 'nextAfter');
    refused(
      M4aEventPageSchema,
      changed(page, [['events'], []], [['nextAfter'], 0], [['hasMore'], true]),
      'hasMore',
    );
    accepted(
      M4aEventPageSchema,
      changed(page, [['events'], []], [['nextAfter'], 6], [['hasMore'], false]),
    );
    refused(M4aEventPageSchema, changed(page, [['events', 0, 'seq'], 0]), 'events.0.seq');
  });

  it('carry, for each kind, only the facts and the values that kind declares', () => {
    const resolved = page.events[6];
    assert.ok(resolved);
    accepted(M4aEventSchema, resolved);
    // An address, a path, a command, a line of receiver output: never as a value, never as a fact of their own.
    for (const value of [
      '192.0.2.17',
      '2001:db8::1',
      'lab-host.example.org',
      '/var/lib/lab/marker',
      'rm -rf x',
      'line one\nline two',
      'permission denied (publickey)',
      '$(id)',
      '',
    ]) {
      for (const key of ['outcome', 'uncertainty', 'guard', 'run_state']) {
        refused(M4aEventSchema, changed(resolved, [['data', key], value]), `data.${key}`);
      }
    }
    for (const fact of [
      { receiver_message: 'permission denied (publickey)' },
      { remote_address: '192.0.2.17' },
      { note: 'ok' },
      { exit_status: 1 },
    ]) {
      refused(M4aEventSchema, changed(resolved, [['data'], { ...resolved.data, ...fact }]), 'data');
    }
    // A value of the right kind but not from the list of the kind is refused too, and so is a missing fact.
    refused(M4aEventSchema, changed(resolved, [['data', 'outcome'], 'cancelled']), 'data.outcome');
    refused(M4aEventSchema, changed(resolved, [['data', 'guard'], 'maybe']), 'data.guard');
    refused(M4aEventSchema, changed(resolved, [['data', 'outcome'], REMOVE]), 'data.outcome');
    refused(M4aEventSchema, changed(resolved, [['data', 'run_state'], 7]), 'data.run_state');
    // Another kind's facts do not fit this kind.
    refused(M4aEventSchema, changed(page.events[3], [['data'], { risk: 'high' }]), 'data');
    refused(M4aEventSchema, changed(page.events[0], [['data'], { step_up: true }]), 'data');
  });

  it('allow, for each outcome, only the guard and the run state that go with it', () => {
    const lostEvent = page.events[6];
    assert.ok(lostEvent);
    const resolved = (data: Record<string, unknown>): unknown =>
      changed(lostEvent, [['data'], data]);
    const lostData = {
      outcome: 'lost',
      uncertainty: 'effect',
      guard: 'held',
      run_state: 'awaiting_input',
    };
    accepted(M4aEventSchema, resolved(lostData));
    // A lost attempt keeps its guard and parks the run: the guard is never released here, and a cancel is no result.
    refused(M4aEventSchema, resolved({ ...lostData, guard: 'released' }), 'data.guard');
    for (const state of M4A_RUN_STATES.filter((candidate) => candidate !== 'awaiting_input')) {
      refused(M4aEventSchema, resolved({ ...lostData, run_state: state }), 'data.run_state');
    }
    refused(
      M4aEventSchema,
      resolved({ outcome: 'lost', guard: 'held', run_state: 'awaiting_input' }),
      'data.uncertainty',
    );
    // The other outcomes go with their own state, and carry an uncertainty or a failure kind only where it belongs.
    const right: [string, string, Record<string, string>][] = [
      ['succeeded', 'succeeded', {}],
      ['rolled_back', 'rolled_back', {}],
      ['rollback_partial', 'rollback_partial', {}],
      ['failed', 'failed', { failure: 'definite_rejection' }],
      ['failed', 'failed', { failure: 'terminal_accounted' }],
      ['failed', 'cancelled', { failure: 'cancelled_before_send' }],
    ];
    for (const [outcome, state, extra] of right) {
      accepted(
        M4aEventSchema,
        resolved({ outcome, guard: 'released', run_state: state, ...extra }),
      );
      for (const other of M4A_RUN_STATES.filter((candidate) => candidate !== state)) {
        refused(
          M4aEventSchema,
          resolved({ outcome, guard: 'released', run_state: other, ...extra }),
          'data.run_state',
        );
      }
      refused(
        M4aEventSchema,
        resolved({ outcome, guard: 'released', run_state: state, ...extra, uncertainty: 'send' }),
        'data.uncertainty',
      );
    }
    // A failure names its kind, and only a failure does; a plain failure is not a cancel.
    refused(
      M4aEventSchema,
      resolved({ outcome: 'failed', guard: 'released', run_state: 'failed' }),
      'data.failure',
    );
    refused(
      M4aEventSchema,
      resolved({
        outcome: 'succeeded',
        guard: 'released',
        run_state: 'succeeded',
        failure: 'terminal_accounted',
      }),
      'data.failure',
    );
    refused(
      M4aEventSchema,
      resolved({
        outcome: 'failed',
        guard: 'released',
        run_state: 'cancelled',
        failure: 'definite_rejection',
      }),
      'data.run_state',
    );
  });

  it('records a resolution only with the run at `awaiting_input`', () => {
    const resolution = {
      seq: 8,
      at: '2026-12-26T10:40:00Z',
      type: 'm4a.resolution.recorded',
      data: { kind: 'proven_no_effect', guard: 'released', run_state: 'awaiting_input' },
    };
    accepted(M4aEventSchema, resolution);
    for (const state of M4A_RUN_STATES.filter((candidate) => candidate !== 'awaiting_input')) {
      refused(
        M4aEventSchema,
        changed(resolution, [['data', 'run_state'], state]),
        'data.run_state',
      );
    }
    refused(M4aEventSchema, changed(resolution, [['data', 'guard'], 'held']), 'data.guard');
  });

  it('name one of the kinds of the list, in the form of the engine timeline', () => {
    refused(
      M4aEventPageSchema,
      changed(page, [['events', 0, 'type'], 'Run Created']),
      'events.0.type',
    );
    refused(M4aEventPageSchema, changed(page, [['events', 0, 'type'], 'created']), 'events.0.type');
    // A kind in the right form that the contract does not list carries nothing at all yet.
    refused(
      M4aEventPageSchema,
      changed(page, [['events', 0, 'type'], 'm4a.receiver.output']),
      'events.0.type',
    );
  });

  it('are asked for by `after=<seq>` as text and by a bounded page size', () => {
    assert.deepEqual(M4aEventsQuerySchema.parse({ after: '12', limit: '50' }), {
      after: 12,
      limit: 50,
    });
    assert.deepEqual(M4aEventsQuerySchema.parse({}), {});
    for (const query of [
      { after: '-1' },
      { after: '1.5' },
      { limit: '0' },
      { limit: String(M4A_EVENTS_PAGE_MAX + 1) },
    ]) {
      assert.equal(M4aEventsQuerySchema.safeParse(query).success, false, JSON.stringify(query));
    }
  });
});

describe('M4a errors', () => {
  const stale = errors.approvalStale;

  it('give every code with a reason one of its own reasons', () => {
    for (const [code, reasons] of Object.entries(M4A_ERROR_REASONS)) {
      for (const reason of reasons) {
        accepted(
          M4aErrorSchema,
          changed(
            errors.disabled,
            [['error', 'code'], code],
            [['error', 'message'], M4A_ERROR_MESSAGES[code as M4aErrorCode]],
            // A refused resolution names the attempt it was about.
            [
              ['error', 'details'],
              code === 'm4a_resolution_refused' ? { reason, attemptId: runs.lost.id } : { reason },
            ],
          ),
        );
      }
    }
    // A disarmed receiver says whether the lock was acknowledged or could not be confirmed, and nothing about a restore.
    assert.deepEqual(
      [...M4A_ERROR_REASONS.m4a_disarmed],
      ['disarm_confirmed', 'disarm_unconfirmed'],
    );
    refused(
      M4aErrorSchema,
      changed(errors.disarmed, [['error', 'details', 'reason'], 'database_restored']),
      'error.details.reason',
    );
    refused(
      M4aErrorSchema,
      changed(errors.resolutionRefused, [
        ['error', 'details'],
        { reason: 'evidence_insufficient' },
      ]),
      'error.details.attemptId',
    );
    refused(
      M4aErrorSchema,
      changed(errors.disabled, [['error', 'details', 'reason'], 'window_closed']),
      'error.details.reason',
    );
    refused(
      M4aErrorSchema,
      changed(errors.disabled, [['error', 'details'], {}]),
      'error.details.reason',
    );
    refused(
      M4aErrorSchema,
      changed(errors.slotBlocked, [['error', 'details', 'reason'], 'build_disabled']),
      'error.details.reason',
    );
  });

  it('give a code with no reasons none', () => {
    refused(
      M4aErrorSchema,
      changed(
        errors.guardHeld,
        [['error', 'code'], 'm4a_decision_conflict'],
        [['error', 'message'], M4A_ERROR_MESSAGES.m4a_decision_conflict],
        [['error', 'details'], { reason: 'entry_present' }],
      ),
      'error.details.reason',
    );
    accepted(
      M4aErrorSchema,
      changed(
        errors.guardHeld,
        [['error', 'code'], 'm4a_decision_conflict'],
        [['error', 'message'], M4A_ERROR_MESSAGES.m4a_decision_conflict],
        [['error', 'details'], {}],
      ),
    );
    accepted(
      M4aErrorSchema,
      changed(
        errors.guardHeld,
        [['error', 'code'], 'm4a_idempotency_mismatch'],
        [['error', 'message'], M4A_ERROR_MESSAGES.m4a_idempotency_mismatch],
        [['error', 'details'], {}],
      ),
    );
  });

  it('say what the server catalogue says for the code, never text from a receiver', () => {
    assert.deepEqual(Object.keys(M4A_ERROR_MESSAGES).sort(), [...M4A_ERROR_CODES].sort());
    for (const error of Object.values(errors)) {
      assert.equal(error.error.message, M4A_ERROR_MESSAGES[error.error.code]);
    }
    for (const message of [
      'Permission denied (publickey) for 192.0.2.17 port 22',
      'helper exited with status 3: /var/lib/lab/marker exists',
      'The slot is not empty.',
      '',
      M4A_ERROR_MESSAGES.m4a_disabled,
    ]) {
      // The last one is the right text for another code: the code and the text go together.
      refused(
        M4aErrorSchema,
        changed(errors.slotBlocked, [['error', 'message'], message]),
        'error.message',
      );
    }
    refused(
      M4aErrorSchema,
      changed(errors.slotBlocked, [
        ['error', 'message'],
        M4A_ERROR_MESSAGES.m4a_slot_blocked + ' ' + 'x'.repeat(400),
      ]),
      'error.message',
    );
    // The request ID is one the server made: no text, no spaces.
    refused(
      M4aErrorSchema,
      changed(errors.slotBlocked, [['error', 'requestId'], 'denied for 192.0.2.17']),
      'error.requestId',
    );
    accepted(M4aErrorSchema, errors.slotBlocked);
  });

  it('say why an approval is stale, and which attempt to look up', () => {
    refused(
      M4aErrorSchema,
      changed(stale, [['error', 'details'], {}]),
      'error.details.staleReasons',
    );
    refused(
      M4aErrorSchema,
      changed(stale, [['error', 'details', 'staleReasons'], []]),
      'error.details.staleReasons',
    );
    refused(
      M4aErrorSchema,
      changed(errors.disabled, [['error', 'details', 'staleReasons'], ['plan_changed']]),
      'error.details.staleReasons',
    );
    refused(
      M4aErrorSchema,
      changed(errors.guardHeld, [['error', 'details'], {}]),
      'error.details.attemptId',
    );
    refused(
      M4aErrorSchema,
      changed(errors.commitUnknown, [['error', 'details'], {}]),
      'error.details.attemptId',
    );
  });

  it('refuse a code or a detail they do not know', () => {
    refused(M4aErrorSchema, changed(stale, [['error', 'code'], 'm4a_unknown']), 'error.code');
    refused(M4aErrorSchema, changed(stale, [['error', 'details', 'path'], '/x']), 'error.details');
  });

  it('take the request IDs the server keeps from a request, a dot included', () => {
    // The request context keeps an incoming `x-request-id` of `[A-Za-z0-9._-]{1,64}` (apps/api `http.ts`).
    for (const requestId of ['trace.0193f5a0', 'a', 'x'.repeat(64), 'A-b_c.9']) {
      accepted(M4aErrorSchema, changed(errors.slotBlocked, [['error', 'requestId'], requestId]));
    }
    for (const requestId of ['', 'x'.repeat(65), 'a/b', 'a b', 'a:b']) {
      refused(
        M4aErrorSchema,
        changed(errors.slotBlocked, [['error', 'requestId'], requestId]),
        'error.requestId',
      );
    }
  });

  it('have one HTTP status each: 400, 409 or 503', () => {
    assert.deepEqual(Object.keys(M4A_ERROR_STATUS).sort(), [...M4A_ERROR_CODES].sort());
    assert.deepEqual(
      M4A_ERROR_CODES.filter((code) => M4A_ERROR_STATUS[code] === 503),
      ['m4a_disabled', 'm4a_disarmed', 'm4a_commit_unknown'],
    );
    assert.deepEqual(
      M4A_ERROR_CODES.filter((code) => M4A_ERROR_STATUS[code] === 400),
      ['m4a_unsupported_action', 'm4a_self_approval_unconfirmed'],
    );
    // An unconfirmed self-approval names the field the owner must send. It is refused before anything is written, so
    // it is no code of a kept refusal: those are exactly the list the database checks.
    assert.match(M4A_ERROR_MESSAGES.m4a_self_approval_unconfirmed, /confirmSelfApproval/u);
    assert.deepEqual(
      M4A_ERROR_CODES.filter((code) => !(M4A_KEPT_ERROR_CODES as readonly string[]).includes(code)),
      ['m4a_self_approval_unconfirmed'],
    );
    assert.equal(M4aKeptErrorCodeSchema.safeParse('m4a_self_approval_unconfirmed').success, false);
    // The text of an unknown commit of a command says nothing of a send: that is the reservation's code.
    assert.ok(!/sent/iu.test(M4A_WRITE_UNKNOWN_MESSAGE));
    assert.match(M4A_ERROR_MESSAGES.m4a_commit_unknown, /Nothing was sent/u);
  });
});

describe('M4a and the registry', () => {
  it('lists the states of a run as the engine does (checked against `@swellwright/engine` in its tests)', () => {
    assert.equal(M4A_RUN_STATES.length, 13);
    assert.equal(new Set(M4A_RUN_STATES).size, 13);
  });

  it('registers exactly the two reads (PR 5a) and the three commands (PR 5b), and the codes of M4a among the error codes; the API document names M4a only there and among the audit actions', () => {
    const own = routes.filter(
      (route) =>
        /m4a|marker/iu.test(`${route.operationId} ${route.path}`) ||
        /^\/runs(?:\/|$)/u.test(route.path),
    );
    assert.deepEqual(
      own.map((route) => `${route.method} ${route.path} ${route.operationId}`),
      [
        'get /runs/{id} getM4aRun',
        'get /runs/{id}/events listM4aRunEvents',
        'post /runs/m4a createM4aRun',
        'post /runs/{id}/rollback requestM4aRollback',
        'post /runs/{id}/decisions decideM4aRun',
      ],
    );
    // A run is read by whoever may read runs, a session or a token that carries the grant; neither asks for a code. A
    // command is the owner's, with a cookie session; only an approval and a resolution ask for a fresh code.
    const shapes = own.map((route) => {
      const def = route as {
        readonly auth: string;
        readonly permission?: string;
        readonly stepUp?: unknown;
        readonly ownerOnly?: unknown;
        readonly stepUpWhen?: unknown;
        readonly request?: { readonly body?: unknown };
        readonly responses: Readonly<Record<string, { readonly schema?: unknown }>>;
      };
      return {
        auth: def.auth,
        permission: def.permission,
        stepUp: 'stepUp' in def,
        ownerOnly: def.ownerOnly === true,
        stepUpWhen: def.stepUpWhen ?? null,
        body: def.request?.body ?? null,
        statuses: Object.keys(def.responses),
        schemas: Object.values(def.responses).map((response) => response.schema),
      };
    });
    const read = { auth: 'any', permission: 'runs:read', stepUp: false, ownerOnly: false };
    const command = { auth: 'session', permission: 'runs:execute', stepUp: false, ownerOnly: true };
    assert.deepEqual(
      shapes.map(({ auth, permission, stepUp, ownerOnly, stepUpWhen, body, statuses }) => ({
        auth,
        permission,
        stepUp,
        ownerOnly,
        stepUpWhen,
        body,
        statuses,
      })),
      [
        { ...read, stepUpWhen: null, body: null, statuses: ['200'] },
        { ...read, stepUpWhen: null, body: null, statuses: ['200'] },
        { ...command, stepUpWhen: null, body: CreateM4aRunRequestSchema, statuses: ['200', '201'] },
        {
          ...command,
          stepUpWhen: null,
          body: RequestM4aRollbackRequestSchema,
          statuses: ['200', '201'],
        },
        {
          ...command,
          stepUpWhen: { field: 'decision', values: ['approve', 'resolve_no_effect'] },
          body: M4aDecisionRequestSchema,
          statuses: ['200'],
        },
      ],
    );
    assert.deepEqual(shapes[0]?.schemas, [M4aRunViewSchema]);
    assert.deepEqual(shapes[1]?.schemas, [M4aEventPageSchema]);
    for (const shape of shapes.slice(2)) {
      assert.ok(shape.schemas.every((schema) => schema === M4aRunViewSchema));
    }
    // Every code of M4a is an error code of the API, once; a write whose commit is unknown has its own, general code.
    for (const code of M4A_ERROR_CODES) {
      assert.equal(ERROR_CODES.filter((known) => known === code).length, 1, code);
    }
    assert.ok((ERROR_CODES as readonly string[]).includes('write_unknown'));
    // The executor writes the first M4a records of the product (slice 4b.2): their audit actions are in the catalogue.
    const actions = AUDIT_ACTIONS.filter((action) => action.startsWith('m4a.'));
    assert.deepEqual([...actions].sort(), [
      'm4a.approval.granted',
      'm4a.approval.rejected',
      'm4a.attempt.reserved',
      'm4a.attempt.resolved',
      'm4a.resolution.recorded',
      'm4a.revocation.effective',
      'm4a.revocation.requested',
      'm4a.run.cancel_requested',
      'm4a.run.requested',
    ]);
    const openApi = buildOpenApi() as {
      components: { schemas: Record<string, unknown> };
      paths: Record<string, unknown>;
      tags: { name: string }[];
    };
    assert.deepEqual(openApi.components.schemas['AuditAction'], {
      type: 'string',
      enum: [...AUDIT_ACTIONS],
    });
    assert.deepEqual(openApi.components.schemas['ErrorCode'], {
      type: 'string',
      enum: [...ERROR_CODES],
    });
    // Anywhere else than the five routes, their schemas, the error codes and their tag, the document does not mention M4a.
    const others = Object.fromEntries(
      Object.entries(openApi.components.schemas).filter(
        ([name]) => !['AuditAction', 'ErrorCode'].includes(name) && !name.includes('M4a'),
      ),
    );
    const M4A_PATHS = ['/runs/{id}', '/runs/{id}/events', '/runs/m4a', '/runs/{id}/rollback'];
    const paths = Object.fromEntries(
      Object.entries(openApi.paths).filter(
        ([path]) => !M4A_PATHS.includes(path) && path !== '/runs/{id}/decisions',
      ),
    );
    const rest = JSON.stringify({
      ...openApi,
      paths,
      tags: openApi.tags.filter((tag) => tag.name !== 'runs'),
      components: { ...openApi.components, schemas: others },
    });
    assert.ok(!/m4a/iu.test(rest), 'the API document names M4a only where its routes are');
    // The commands are marked for a reader and a generated client: the owner only, and the step-up of two decisions.
    const commands = openApi.paths as Record<string, Record<string, Record<string, unknown>>>;
    for (const path of ['/runs/m4a', '/runs/{id}/rollback', '/runs/{id}/decisions']) {
      const op = commands[path]?.['post'];
      assert.equal(op?.['x-sw-owner-only'], true, path);
      assert.equal(op['x-sw-permission'], 'runs:execute', path);
      assert.equal(op['x-sw-step-up'], undefined, path);
    }
    assert.deepEqual(commands['/runs/{id}/decisions']?.['post']?.['x-sw-step-up-when'], {
      field: 'decision',
      values: ['approve', 'resolve_no_effect'],
    });
    assert.equal(commands['/runs/m4a']?.['post']?.['x-sw-step-up-when'], undefined);
    // What the two routes reach is the contract's own: the run view and the page of events, by reference.
    assert.ok('M4aRunView' in openApi.components.schemas);
    assert.ok('M4aEventPage' in openApi.components.schemas);
  });
});

describe('M4a refusals', () => {
  const refusal = {
    cause: 'policy',
    code: 'm4a_approval_stale',
    reason: null,
    staleReasons: ['access_revision_changed', 'destination_revision_changed'],
    checks: ['revision_changed'],
    attemptId: null,
  };

  it('take one schema for the policy, the receiver port, the steps and the store', () => {
    assert.ok(M4aReceiverRefusalSchema.safeParse(refusal).success);
    assert.ok(
      M4aReceiverRefusalSchema.safeParse({
        ...refusal,
        attemptId: '0193f5a0-7b3c-7000-8000-0000000000a1',
      }).success,
    );
    // A sender's cause is a refusal, but never the receiver's.
    const sender = { ...refusal, cause: 'sender_policy' };
    assert.ok(M4aRefusalSchema.safeParse(sender).success);
    refused(M4aReceiverRefusalSchema, sender, 'cause');
  });

  it('name each check and stale reason once, the attempt in its canonical form, and nothing else', () => {
    for (const schema of [M4aRefusalSchema, M4aReceiverRefusalSchema]) {
      refused(schema, { ...refusal, checks: ['revision_changed', 'revision_changed'] }, 'checks');
      refused(
        schema,
        { ...refusal, staleReasons: ['window_closed', 'window_closed'] },
        'staleReasons',
      );
      refused(
        schema,
        { ...refusal, attemptId: '0193F5A0-7B3C-7000-8000-0000000000A1' },
        'attemptId',
      );
      refused(schema, { ...refusal, code: 'm4a_unknown' }, 'code');
      refused(schema, { ...refusal, reason: 'because' }, 'reason');
      refused(schema, { ...refusal, note: 'free text' }, '');
    }
  });
});

describe('M4a instants', () => {
  it('are UTC with Z and not finer than a millisecond, the precision the store keeps', () => {
    const parses = (admittedAt: string): boolean =>
      M4aAdmissionSchema.safeParse({ admittedAt, receiverSeq: 1 }).success;
    for (const ok of ['2026-12-26T10:00:00Z', '2026-12-26T10:00:00.1Z', '2026-12-26T10:00:00.123Z'])
      assert.equal(parses(ok), true, ok);
    for (const refused of [
      '2026-12-26T10:00:00.1234Z',
      '2026-12-26T10:00:00.123456Z',
      '2026-12-26T10:00:00+00:00',
    ])
      assert.equal(parses(refused), false, refused);
  });
});
