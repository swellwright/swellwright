// The read side of the M4a runs without a database (ADR 0057, Delivery PR 5a): the projection of stored rows into the
// contract's view, the dense numbers of the public events, and the one read-only RepeatableRead transaction a read is
// made in. Every value is synthetic (the contract's examples). The snapshot itself, against a writer that commits between
// two reads, is proven over PostgreSQL in `m4a-reads.test.ts`.

import 'reflect-metadata';

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { NotFoundException, type LoggerService } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  ApiErrorSchema,
  M4A_FIXTURES,
  M4aEventPageSchema,
  M4aEventSchema,
  M4aRunViewSchema,
  type M4aEventPage,
  type M4aRunView,
} from '@swellwright/contracts';
import { Prisma } from '@swellwright/db';
import { ZodError } from 'zod';

import { createApp } from '../bootstrap.js';
import { loadConfig } from '../config.js';
import { API_PREFIX } from '../contract-route.js';
import { ApiExceptionFilter, ContractRequestInterceptor, requestContext } from '../http.js';
import { M4aReadController } from './m4a-read.controller.js';
import {
  M4A_PUBLIC_EVENT_TYPES,
  M4aReadError,
  M4aReadModel,
  projectM4aEventPage,
  projectM4aRun,
} from './m4a-read-model.js';
import {
  FakeDatabase,
  normalized,
  observationRow,
  publicCount,
  rowsOf,
  seed,
  storedHistory,
  type RunRows,
} from './m4a-read.test.support.js';

const runs = M4A_FIXTURES.runs;
/** Before the examples' approvals run out (10:17), after every reservation of them. */
const NOW = Date.parse('2026-12-26T10:05:00Z');
/** A stored value that no field of the contract accepts, and that must not show up in an answer. */
const BROKEN_VALUE = 'SW_BROKEN_VALUE 7f3a';
const at = (iso: string): number => Date.parse(iso);

const refusedAsBroken = (error: unknown): boolean => {
  assert.ok(error instanceof M4aReadError, String(error));
  assert.ok(!(error instanceof ZodError));
  return true;
};

const project = (rows: RunRows, now = NOW): M4aRunView => projectM4aRun(rows, now);

/** `count` looks of the slot that prove nothing, one a second from `start`, recorded from the event `from` on. */
const inspections = (count: number, from: number, start = '2026-12-26T11:00:00Z') =>
  Array.from({ length: count }, (_, index) =>
    observationRow(
      {
        id: `0193f5a0-7b3c-7000-8000-${(0xc000 + index).toString(16).padStart(12, '0')}`,
        attemptId: null,
        purpose: 'inspect',
        observedAt: new Date(Date.parse(start) + index * 1000).toISOString(),
        targetAlias: 'lab-one',
        targetEpoch: 3,
        accessRevision: 4,
        destinationRevision: 7,
        slot: 'unknown',
        ownerAttemptId: null,
        unrelatedEntries: 'unknown',
        noLateWriter: 'not_proven',
        ledger: 'unreadable',
      },
      from + index,
    ),
  );

describe('the view of a stored M4a run', () => {
  it('gives back each example of the contract from the rows it was stored as', () => {
    const examples = Object.entries(runs).filter(([name]) => name !== 'staleApproval');
    assert.ok(examples.length >= 10);
    for (const [name, view] of examples) {
      // The instants of columns come back with their milliseconds; the plan comes back as it was stored.
      assert.deepEqual(project(rowsOf(view)), { ...normalized(view), plan: view.plan }, name);
    }
  });

  it('returns what the contract parsed, not the object it built', () => {
    const view = project(rowsOf(runs.succeeded));
    assert.deepEqual(view, M4aRunViewSchema.parse(view));
  });

  it('shows the mode of the stored plan, and refuses a plan for another mode than its request', () => {
    const rows = rowsOf(runs.awaitingApproval);
    assert.equal(project(rows).mode, 'emulator');
    rows.request = { ...rows.request, mode: 'disabled' };
    assert.throws(() => project(rows), refusedAsBroken);
  });

  describe('the approval', () => {
    it('stays pending without a decision, however late it is', () => {
      const view = project(rowsOf(runs.awaitingApproval), at('2026-12-27T00:00:00Z'));
      assert.equal(view.approval?.state, 'pending');
      assert.deepEqual(view.approval.staleReasons, []);
    });

    it('is stale, with the reasons of the reservation, once its time ran out before a send was possible', () => {
      const rows = rowsOf(runs.revocationPending);
      rows.revocation = null;
      const reasonsAt = (iso: string) => project(rows, at(iso)).approval;
      assert.equal(reasonsAt('2026-12-26T10:16:59.999Z')?.state, 'approved');
      assert.deepEqual(reasonsAt('2026-12-26T10:17:00Z')?.staleReasons, ['approval_age_exceeded']);
      assert.deepEqual(reasonsAt('2026-12-26T10:46:00Z')?.staleReasons, [
        'approval_age_exceeded',
        'evidence_expired',
      ]);
      const late = reasonsAt('2026-12-26T11:00:00Z');
      assert.equal(late?.state, 'stale');
      assert.deepEqual(late.staleReasons, [
        'approval_age_exceeded',
        'window_closed',
        'evidence_expired',
      ]);
      // Reserved and stale: the reservation is its own fact and stays shown.
      assert.notEqual(late.reservedAt, null);
    });

    it('is stale with a pending revocation too; a revocation that is only asked for changes nothing', () => {
      const rows = rowsOf(runs.revocationPending);
      assert.equal(project(rows).approval?.state, 'approved');
      assert.equal(project(rows).approval?.revocation?.state, 'pending');
      const late = project(rows, at('2026-12-26T12:00:00Z')).approval;
      assert.equal(late?.state, 'stale');
      assert.equal(late.revocation?.state, 'pending');
    });

    // ADR 0057, "Late dispatch": reservation and the claim of a send are not admission; only the receiver's record of
    // one ends the time in which the approval can still go stale.
    const LATE = at('2026-12-27T00:00:00Z');
    const LATE_REASONS = ['approval_age_exceeded', 'window_closed', 'evidence_expired'];
    /** A send was claimed and the receiver answered for it: refused (no admission), or admitted and then failed. */
    const failedAfterClaim = (admitted: boolean): RunRows => {
      const rows = rowsOf(runs.succeeded);
      rows.run = { ...rows.run, state: 'failed' };
      rows.outcome = rows.outcome && {
        ...rows.outcome,
        outcome: 'failed',
        failure: admitted ? 'terminal_accounted' : 'definite_rejection',
        admittedAt: admitted ? rows.outcome.admittedAt : null,
        admissionReceiverSeq: admitted ? rows.outcome.admissionReceiverSeq : null,
        verifiedByObservationId: null,
      };
      rows.required = [];
      rows.requiredIds = [];
      return rows;
    };
    const claimedOnly = (): RunRows => {
      const rows = rowsOf(runs.revocationPending);
      rows.revocation = null;
      rows.run = { ...rows.run, state: 'running' };
      rows.dispatch = { kind: 'claimed', at: new Date('2026-12-26T10:03:10Z') };
      return rows;
    };

    it('goes stale after its deadline while no admission is proven, a claimed send included', () => {
      for (const [name, rows] of [
        ['claimed, no outcome', claimedOnly()],
        ['refused after the claim', failedAfterClaim(false)],
        ['lost', rowsOf(runs.lost)],
        ['lost and resolved', rowsOf(runs.lostResolved)],
      ] as const) {
        assert.equal(project(rows).approval?.state, 'approved', `${name}, in time`);
        const late = project(rows, LATE);
        assert.equal(late.approval?.state, 'stale', name);
        assert.deepEqual(late.approval.staleReasons, LATE_REASONS, name);
        assert.equal(late.attempt?.admission, null, name);
        assert.notEqual(late.attempt.dispatchedAt, null, name);
      }
    });

    it('stays approved after its deadline once an admission is proven', () => {
      for (const [name, rows] of [
        ['succeeded', rowsOf(runs.succeeded)],
        ['rolled back', rowsOf(runs.rolledBack)],
        ['partly rolled back', rowsOf(runs.rollbackPartial)],
        ['admitted, then failed', failedAfterClaim(true)],
      ] as const) {
        const late = project(rows, LATE);
        assert.equal(late.approval?.state, 'approved', name);
        assert.deepEqual(late.approval.staleReasons, [], name);
        assert.notEqual(late.attempt?.admission, null, name);
      }
    });

    it('is stale after a send was abandoned: nothing used it in time', () => {
      const late = project(rowsOf(runs.cancelledBeforeSend), at('2026-12-26T12:00:00Z'));
      assert.equal(late.approval?.state, 'stale');
      assert.equal(late.attempt?.dispatchedAt, null);
    });

    it('is revoked only by an effective revocation, which releases no guard', () => {
      const rows = rowsOf(runs.lost);
      rows.revocation = {
        approvalId: rows.request.approvalId,
        requestedAt: new Date('2026-12-26T10:03:30Z'),
      };
      rows.effect = { receiverSeq: 9, effectiveAt: new Date('2026-12-26T10:03:50Z'), eventSeq: 0 };
      rows.revokedEventSeq = 8;
      rows.latestEventSeq = 8;
      const view = project(rows);
      assert.equal(view.approval?.state, 'revoked');
      assert.equal(view.approval.revocation?.recordedEventSeq, 8);
      assert.equal(view.attempt?.outcome, 'lost');
      assert.deepEqual(view.attempt.guard, {
        state: 'held',
        since: '2026-12-26T10:03:00.000Z',
        releasedAt: null,
      });
      assert.equal(view.resolution, null);
      assert.equal(view.state, 'awaiting_input');
    });
  });

  describe('the attempt', () => {
    it('shows a committed claim as the time a send became possible, and nothing as admitted', () => {
      const rows = rowsOf(runs.revocationPending);
      rows.revocation = null;
      rows.run = { ...rows.run, state: 'running' };
      rows.dispatch = { kind: 'claimed', at: new Date('2026-12-26T10:03:10Z') };
      const attempt = project(rows, at('2026-12-26T12:00:00Z')).attempt;
      assert.equal(attempt?.phase, 'dispatched');
      assert.equal(attempt.dispatchedAt, '2026-12-26T10:03:10.000Z');
      assert.equal(attempt.admission, null);
      assert.equal(attempt.outcome, null);
      assert.equal(attempt.guard.state, 'held');
    });

    it('shows an admission only from the outcome that recorded it, with its place in the receiver order', () => {
      const attempt = project(rowsOf(runs.succeeded)).attempt;
      assert.deepEqual(attempt?.admission, {
        admittedAt: '2026-12-26T10:03:12.000Z',
        receiverSeq: 3,
      });
      const rows = rowsOf(runs.succeeded);
      rows.outcome = rows.outcome && { ...rows.outcome, admissionReceiverSeq: null };
      assert.throws(() => project(rows), refusedAsBroken);
    });

    it('keeps a lost run waiting with its guard, a cancel asked for being only a request', () => {
      const view = project(rowsOf(runs.lost));
      assert.equal(view.state, 'awaiting_input');
      assert.equal(view.cancelRequestedAt, '2026-12-26T10:03:20.000Z');
      assert.equal(view.attempt?.guard.state, 'held');
      // A store that said the lost run was cancelled is not believed: the view refuses it rather than show it.
      const rows = rowsOf(runs.lost);
      rows.run = { ...rows.run, state: 'cancelled', finishedAt: new Date('2026-12-26T10:04:00Z') };
      assert.throws(() => project(rows), refusedAsBroken);
    });

    it('lists what a partial rollback leaves open in the order of the contract', () => {
      const rows = rowsOf(runs.rollbackPartial);
      rows.outcome = rows.outcome && {
        ...rows.outcome,
        openGuardRetained: true,
        openUnrelatedEntries: true,
        openSlotAbsent: true,
      };
      // Open slot and kept guard: the guard is retained, so the outcome released nothing.
      rows.outcome = rows.outcome && { ...rows.outcome, guard: 'retained' };
      rows.release = null;
      rows.newest = rows.newest.map((row) => ({ ...row, slotFinding: 'unknown' as const }));
      rows.required = rows.newest;
      const view = project(rows);
      assert.deepEqual(view.attempt?.unverified, [
        'slot_absent',
        'unrelated_entries_unchanged',
        'guard_retained',
      ]);
    });

    it('refuses a guard released otherwise than its records say', () => {
      const byOutcome = rowsOf(runs.succeeded);
      byOutcome.outcome = byOutcome.outcome && { ...byOutcome.outcome, guard: 'retained' };
      assert.throws(() => project(byOutcome), refusedAsBroken);
      const noResolution = rowsOf(runs.lostResolved);
      noResolution.resolution = null;
      noResolution.evidence = null;
      assert.throws(() => project(noResolution), refusedAsBroken);
      const noRelease = rowsOf(runs.lostResolved);
      noRelease.release = null;
      assert.throws(() => project(noRelease), refusedAsBroken);
    });

    it('refuses an outcome that follows another transition of the send than the stored one', () => {
      const rows = rowsOf(runs.succeeded);
      rows.dispatch = rows.dispatch && { ...rows.dispatch, kind: 'abandoned' };
      assert.throws(() => project(rows), refusedAsBroken);
    });
  });

  describe('the observations', () => {
    it('shows at most 50, oldest first, and always the one a resolution rests on', () => {
      const rows = rowsOf(runs.lostResolved);
      const later = inspections(60, 200);
      // The snapshot reads the newest 50 of the run, and the ones its records name.
      rows.newest = [...later].reverse().slice(0, 50);
      const view = project(rows);
      assert.equal(view.observations.length, 50);
      assert.equal(view.observations[0]?.id, runs.lostResolved.resolution?.observationId);
      // The others are the newest 49, in their order.
      assert.deepEqual(
        view.observations.slice(1).map((seen) => seen.id),
        later.slice(11).map((row) => row.observationId),
      );
    });

    it('keeps the proof of a partial rollback and of a verified outcome among them', () => {
      for (const view of [runs.rollbackPartial, runs.succeeded]) {
        const rows = rowsOf(view);
        rows.newest = [...inspections(50, 200)].reverse();
        const shown = project(rows).observations;
        assert.equal(shown.length, 50);
        assert.equal(shown[0]?.id, view.observations[0]?.id);
      }
    });

    it('shows them oldest first by when they were made, and picks the newest 50 by their records', () => {
      const rows = rowsOf(runs.lostResolved);
      // Recorded in one order, made in the opposite one (a look is dated from when it was asked for).
      const later = inspections(60, 200).map((row, index) => ({
        ...row,
        observedAt: new Date(Date.parse('2026-12-26T12:00:00Z') - index * 1000),
      }));
      rows.newest = [...later].reverse().slice(0, 50);
      const view = project(rows);
      assert.equal(view.observations.length, 50);
      const kept = later.slice(11);
      assert.deepEqual(
        view.observations.map((seen) => seen.id),
        [
          runs.lostResolved.resolution?.observationId,
          ...[...kept].reverse().map((row) => row.observationId),
        ],
      );
      // At the same time, the record decides.
      const tied = rowsOf(runs.lostResolved);
      tied.newest = inspections(3, 200).map((row) => ({
        ...row,
        observedAt: new Date('2026-12-26T12:00:00Z'),
      }));
      assert.deepEqual(
        project(tied)
          .observations.slice(1)
          .map((seen) => seen.id),
        tied.newest.map((row) => row.observationId),
      );
    });

    it('refuses a record that rests on an observation the run does not have', () => {
      const rows = rowsOf(runs.succeeded);
      rows.required = [];
      assert.throws(() => project(rows), refusedAsBroken);
    });
  });

  describe('a run that the records do not support', () => {
    it('is refused when it waits to be claimed without a granted approval', () => {
      const rows = rowsOf(runs.awaitingApproval);
      rows.run = { ...rows.run, state: 'queued' };
      assert.throws(() => project(rows), refusedAsBroken);
      const rollback = rowsOf(runs.rolledBack);
      Object.assign(rollback, {
        attempt: null,
        dispatch: null,
        outcome: null,
        release: null,
        newest: [],
        required: [],
        requiredIds: [],
        reservedEventSeq: null,
      });
      rollback.run = { ...rollback.run, state: 'rollback_requested', finishedAt: null };
      rollback.decision = rollback.decision && { ...rollback.decision, decision: 'rejected' };
      assert.throws(() => project(rollback), refusedAsBroken);
      rollback.decision = null;
      assert.throws(() => project(rollback), refusedAsBroken);
    });

    it('is refused when it still waits for a decision that was recorded', () => {
      const rows = rowsOf(runs.revocationPending);
      Object.assign(rows, {
        attempt: null,
        dispatch: null,
        revocation: null,
        reservedEventSeq: null,
      });
      rows.run = { ...rows.run, state: 'awaiting_approval' };
      assert.throws(() => project(rows), refusedAsBroken);
    });

    it('is refused, without showing what was stored, when a record does not match the contract', () => {
      const rows = rowsOf(runs.succeeded);
      rows.request = {
        ...rows.request,
        plan: { ...runs.succeeded.plan, targetAlias: BROKEN_VALUE },
      };
      assert.throws(
        () => project(rows),
        (error: unknown) => refusedAsBroken(error) && !String(error).includes(BROKEN_VALUE),
      );
      const seen = rowsOf(runs.succeeded);
      seen.newest = seen.newest.map((row) => ({ ...row, purpose: 'cat /etc/shadow' }));
      seen.required = seen.newest;
      assert.throws(
        () => project(seen),
        (error: unknown) => refusedAsBroken(error) && !String(error).includes('shadow'),
      );
    });

    it('is refused when a resolution rests on evidence that does not hold, or a person is named in part', () => {
      const rows = rowsOf(runs.lostResolved);
      rows.evidence = rows.evidence && { ...rows.evidence, receiverAccounted: false };
      assert.throws(() => project(rows), refusedAsBroken);
      const half = rowsOf(runs.succeeded);
      half.request = { ...half.request, requestedByName: null };
      assert.throws(() => project(half), refusedAsBroken);
    });
  });
});

describe('the events of a stored M4a run', () => {
  const page = (rows: Parameters<typeof projectM4aEventPage>[0], after = 0, limit = 100) =>
    projectM4aEventPage(rows, after, limit);
  const stored = (type: string, data: unknown, iso = '2026-12-26T10:00:00Z') => ({
    at: new Date(iso),
    type,
    data,
  });

  it('names exactly the kinds of the contract as public', () => {
    const kinds = (
      M4aEventSchema as unknown as {
        options: readonly { shape: { type: { value: string } } }[];
      }
    ).options.map((option) => option.shape.type.value);
    assert.deepEqual([...M4A_PUBLIC_EVENT_TYPES].sort(), [...kinds].sort());
  });

  it('shows each kind with only its facts: the risk of the run for its creation, nothing for a cancel', () => {
    const lost = M4A_FIXTURES.events.lost;
    const rows = {
      risk: 'high',
      rows: [
        stored('run.created', {
          workflowKey: 'lab.marker.apply.v1',
          planHash: 'a'.repeat(64),
          steps: 2,
        }),
        stored('run.request_approval', { from: 'planned', to: 'awaiting_approval' }),
        stored('run.approve', { step_up: true }, '2026-12-26T10:02:00Z'),
        stored('m4a.attempt.reserved', { guard: 'held' }, '2026-12-26T10:03:00Z'),
        stored('m4a.attempt.dispatched', {}, '2026-12-26T10:03:10Z'),
        stored('run.cancel_requested', { auditSeq: 17 }, '2026-12-26T10:03:20Z'),
        stored(
          'm4a.attempt.resolved',
          { outcome: 'lost', uncertainty: 'effect', guard: 'held', run_state: 'awaiting_input' },
          '2026-12-26T10:03:40Z',
        ),
      ],
    };
    assert.deepEqual(page(rows), normalized(lost));
  });

  it('drops a fact that the kind does not declare', () => {
    const shown = page({
      risk: 'high',
      rows: [
        stored('m4a.observation.recorded', {
          purpose: 'inspect',
          slot: 'absent',
          no_late_writer: 'proven',
          ledger: 'consistent',
          printed: 'whatever the receiver said',
          fence: 4,
        }),
      ],
    });
    assert.deepEqual(shown.events[0]?.data, {
      purpose: 'inspect',
      slot: 'absent',
      no_late_writer: 'proven',
      ledger: 'consistent',
    });
    assert.ok(!JSON.stringify(shown).includes('receiver said'));
  });

  it('refuses an event of the engine, an event whose facts do not fit, and a run that is not high risk', () => {
    for (const rows of [
      { risk: 'high', rows: [stored('run.claim', { fence: 1 })] },
      { risk: 'high', rows: [stored('run.approve', 'yes')] },
      { risk: 'high', rows: [stored('run.approve', { step_up: 'yes' })] },
      { risk: 'high', rows: [stored('m4a.attempt.resolved', { outcome: 'lost' })] },
      { risk: 'low', rows: [stored('run.created', {})] },
    ]) {
      assert.throws(() => page(rows), refusedAsBroken);
    }
  });

  it('numbers a page from the one after `after`, and says whether more follow', () => {
    const rows = {
      risk: 'high',
      rows: Array.from({ length: 3 }, () => stored('m4a.attempt.dispatched', {})),
    };
    const shown = page(rows, 3, 2);
    assert.deepEqual(
      shown.events.map((event) => event.seq),
      [4, 5],
    );
    assert.equal(shown.nextAfter, 5);
    assert.equal(shown.hasMore, true);
    assert.deepEqual(page({ risk: 'high', rows: [] }, 9, 2), {
      events: [],
      nextAfter: 9,
      hasMore: false,
    });
  });
});

describe('a read of an M4a run', () => {
  const read = (db: FakeDatabase, hooks = {}) => new M4aReadModel(db.database, () => NOW, hooks);
  const walk = async (
    model: M4aReadModel,
    id: string,
    limit: number,
  ): Promise<M4aEventPage['events']> => {
    const seen: M4aEventPage['events'] = [];
    let after = 0;
    for (let pages = 0; pages < 100; pages += 1) {
      const got = await model.events(id, { after, limit });
      seen.push(...got.events);
      if (!got.hasMore) {
        return seen;
      }
      after = got.nextAfter;
    }
    throw new Error('The pages did not end.');
  };

  it('is one RepeatableRead transaction, made read-only before its first read, that only reads', async () => {
    const db = new FakeDatabase();
    seed(db, runs.succeeded);
    await read(db).run(runs.succeeded.id);
    await read(db).events(runs.succeeded.id, {});
    // The bounds of the stores' transactions: Prisma's default of 5 s is not enough for a read over a slow link.
    const envelope = { isolationLevel: 'RepeatableRead', maxWait: 10_000, timeout: 30_000 };
    assert.deepEqual(db.transactions, [envelope, envelope]);
    const statements = db.calls.filter((call) => call.startsWith('SET'));
    assert.deepEqual(statements, ['SET TRANSACTION READ ONLY', 'SET TRANSACTION READ ONLY']);
    assert.equal(db.calls[0], 'SET TRANSACTION READ ONLY');
    assert.ok(
      db.calls.every((call) =>
        /^(SET TRANSACTION READ ONLY|\w+\.(findUnique|findFirst|findMany|count))$/u.test(call),
      ),
    );
    assert.deepEqual(db.refused, []);
  });

  it('runs the seam of a test inside the snapshot, after the first read', async () => {
    const db = new FakeDatabase();
    seed(db, runs.awaitingApproval);
    const marks: number[] = [];
    const model = read(db, {
      between: () => {
        marks.push(db.calls.length);
        return Promise.resolve();
      },
    });
    await model.run(runs.awaitingApproval.id);
    await model.events(runs.awaitingApproval.id, {});
    assert.equal(marks.length, 2);
    assert.deepEqual(db.calls.slice(0, 2), ['SET TRANSACTION READ ONLY', 'm4aRequest.findUnique']);
    assert.equal(marks[0], 2);
  });

  it('starts both reads from the request, so an unknown run and a run of the engine take the same calls', async () => {
    const db = new FakeDatabase();
    seed(db, runs.succeeded);
    const engineRun = { ...rowsOf(runs.awaitingApproval).run, workflowKey: 'other.workflow.v1' };
    db.tables.run.push(engineRun);
    const callsOf = async (read: (model: M4aReadModel) => Promise<unknown>) => {
      const one = new FakeDatabase();
      one.tables.run.push(...db.tables.run);
      one.tables.m4aRequest.push(...db.tables.m4aRequest);
      await assert.rejects(read(new M4aReadModel(one.database, () => NOW)), NotFoundException);
      return one.calls;
    };
    for (const read of [
      (id: string) => (model: M4aReadModel) => model.run(id),
      (id: string) => (model: M4aReadModel) => model.events(id, {}),
    ]) {
      const unknown = await callsOf(read('0193f5a0-7b3c-7000-8000-00000000dead'));
      const engine = await callsOf(read(engineRun.id));
      assert.deepEqual(engine, unknown);
      assert.deepEqual(unknown, ['SET TRANSACTION READ ONLY', 'm4aRequest.findUnique']);
    }
  });

  it('looks for the proof of a partial rollback among the observations of its run, by the index of the run', async () => {
    const db = new FakeDatabase();
    seed(db, runs.rollbackPartial);
    await read(db).run(runs.rollbackPartial.id);
    const looks = db.reads.filter(({ call }) => call.startsWith('m4aObservation.'));
    assert.ok(looks.length > 0);
    for (const { call, args } of looks) {
      assert.equal(args.where?.['runId'], runs.rollbackPartial.id, call);
    }
    const basis = looks.find(({ call }) => call === 'm4aObservation.findFirst');
    assert.deepEqual(basis?.args.orderBy, { eventSeq: 'desc' });
  });

  it('refuses an effective revocation whose event does not say it is effective', async () => {
    const db = new FakeDatabase();
    const rows = seed(db, runs.revokedBeforeAdmission);
    const shown = await read(db).run(runs.revokedBeforeAdmission.id);
    assert.equal(shown.approval?.revocation?.state, 'effective');
    const event = db.tables.runEvent.find(
      (row) =>
        row['seq'] === rows.effect?.eventSeq && row['runId'] === runs.revokedBeforeAdmission.id,
    );
    assert.ok(event !== undefined);
    assert.deepEqual(event['data'], { state: 'effective' });
    for (const data of [{ state: 'pending' }, {}, null]) {
      event['data'] = data;
      await assert.rejects(read(db).run(runs.revokedBeforeAdmission.id), refusedAsBroken);
    }
  });

  it('keeps the observation a verified outcome or a resolution rests on, when it is older than the newest 50', async () => {
    for (const [view, kept] of [
      [runs.succeeded, runs.succeeded.attempt?.verifiedByObservationId],
      [runs.lostResolved, runs.lostResolved.resolution?.observationId],
    ] as const) {
      assert.ok(typeof kept === 'string');
      const db = new FakeDatabase();
      seed(db, view);
      const later = inspections(60, 500);
      db.tables.m4aObservation.push(...later.map((row) => ({ ...row, runId: view.id })));
      const shown = await read(db).run(view.id);
      assert.equal(shown.observations.length, 50, view.id);
      assert.equal(shown.observations[0]?.id, kept, view.id);
      // The others are the newest 49 by their records, oldest first.
      assert.deepEqual(
        shown.observations.slice(1).map((seen) => seen.id),
        later.slice(11).map((row) => row.observationId),
        view.id,
      );
    }
  });

  it('numbers the public events from 1 without gaps, whatever the engine wrote between them', async () => {
    for (const view of [
      runs.succeeded,
      runs.revokedBeforeAdmission,
      runs.lostResolved,
      runs.rollbackPartial,
    ]) {
      const db = new FakeDatabase();
      seed(db, view);
      const { events } = storedHistory(view);
      const model = read(db);
      const one = await walk(model, view.id, 1);
      assert.deepEqual(
        one.map((event) => event.seq),
        Array.from({ length: publicCount(events) }, (_, index) => index + 1),
        view.id,
      );
      assert.ok(
        one.every((event) => (M4A_PUBLIC_EVENT_TYPES as readonly string[]).includes(event.type)),
      );
      assert.ok(publicCount(events) < events.length, 'the history has events of the engine');
      assert.deepEqual(await walk(model, view.id, 200), one);
      assert.deepEqual(await walk(model, view.id, 3), one);
      // The view counts on the same scale: its last event, its reservation, its effective revocation.
      const shown = await model.run(view.id);
      assert.equal(shown.latestEventSeq, one.length);
      const reserved = one.find((event) => event.type === 'm4a.attempt.reserved');
      assert.equal(shown.approval?.reservedEventSeq, reserved?.seq);
      const effective = one.find(
        (event) => event.type === 'm4a.approval.revocation' && event.data.state === 'effective',
      );
      assert.equal(shown.approval?.revocation?.recordedEventSeq ?? undefined, effective?.seq);
      // Past the end: an empty page that keeps the place.
      for (const after of [one.length, one.length + 5]) {
        assert.deepEqual(await model.events(view.id, { after }), {
          events: [],
          nextAfter: after,
          hasMore: false,
        });
      }
    }
  });

  it('reads a page of 100 by default', async () => {
    const db = new FakeDatabase();
    seed(db, runs.awaitingApproval);
    for (let n = 0; n < 150; n += 1) {
      db.tables.runEvent.push({
        runId: runs.awaitingApproval.id,
        seq: 10 + n * 2,
        at: new Date('2026-12-26T10:01:00Z'),
        type: n % 2 === 0 ? 'step.defer' : 'run.cancel_requested',
        data: {},
      });
    }
    const first = await read(db).events(runs.awaitingApproval.id, {});
    assert.equal(first.events.length, 77);
    assert.equal(first.hasMore, false);
    for (let n = 0; n < 100; n += 1) {
      db.tables.runEvent.push({
        runId: runs.awaitingApproval.id,
        seq: 1000 + n,
        at: new Date('2026-12-26T10:02:00Z'),
        type: 'run.cancel_requested',
        data: {},
      });
    }
    const full = await read(db).events(runs.awaitingApproval.id, {});
    assert.equal(full.events.length, 100);
    assert.equal(full.hasMore, true);
    assert.equal(full.nextAfter, 100);
  });

  it('reads the proof of a partial rollback before its outcome, not a later look', async () => {
    const db = new FakeDatabase();
    const rows = seed(db, runs.rollbackPartial);
    const proof = runs.rollbackPartial.observations[0];
    assert.ok(proof !== undefined);
    // Fifty inspections of the attempt after its outcome: newer, and no proof of what was settled before them. They push
    // the proof out of the newest 50, so only a read of the look before the outcome keeps it in the view.
    for (let n = 0; n < 50; n += 1) {
      db.tables.m4aObservation.push({
        ...observationRow(
          {
            ...proof,
            id: `0193f5a0-7b3c-7000-8000-${(0xd000 + n).toString(16).padStart(12, '0')}`,
            purpose: 'inspect',
            observedAt: new Date(Date.parse('2026-12-26T10:30:00Z') + n * 1000).toISOString(),
            slot: 'unknown',
            ownerAttemptId: null,
            noLateWriter: 'not_proven',
            ledger: 'unreadable',
          },
          (rows.outcome?.eventSeq ?? 0) + 1 + n,
        ),
        runId: runs.rollbackPartial.id,
      });
    }
    const view = await read(db).run(runs.rollbackPartial.id);
    assert.equal(view.observations.length, 50);
    assert.equal(view.observations[0]?.id, proof.id);
    assert.equal(view.attempt?.outcome, 'rollback_partial');
  });

  it('answers the same 404 for an unknown run, a run of the engine and an ID in upper case', async () => {
    const db = new FakeDatabase();
    seed(db, runs.succeeded);
    db.tables.run.push({
      ...rowsOf(runs.awaitingApproval).run,
      workflowKey: 'other.workflow.v1',
    });
    const model = read(db);
    const refusals: string[] = [];
    for (const id of [
      '0193f5a0-7b3c-7000-8000-00000000dead',
      runs.awaitingApproval.id,
      runs.succeeded.id.toUpperCase(),
    ]) {
      for (const call of [() => model.run(id), () => model.events(id, {})]) {
        await assert.rejects(call(), (error: unknown) => {
          assert.ok(error instanceof NotFoundException);
          refusals.push(error.message);
          return true;
        });
      }
    }
    assert.equal(new Set(refusals).size, 1);
    // The upper-case ID was not looked up at all.
    assert.equal(db.transactions.length, 4);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Over HTTP, with the contract's validation and the error envelope (no authentication: these are the reads alone).

const config = loadConfig({ SW_LOG_LEVEL: 'silent', NODE_ENV: 'test' }, '0.0.0-test');

/** A logger that keeps every line it is given, whatever its level. */
function capturingLogger(): { logger: LoggerService; lines: string[] } {
  const lines: string[] = [];
  const keep = (...parts: unknown[]): void => {
    lines.push(
      parts.map((part) => (part instanceof Error ? (part.stack ?? '') : String(part))).join(' '),
    );
  };
  return {
    lines,
    logger: { log: keep, error: keep, warn: keep, debug: keep, verbose: keep, fatal: keep },
  };
}

async function readsApp(
  db: FakeDatabase,
  logger: LoggerService | false = false,
): Promise<{ base: string; close: () => Promise<void> }> {
  const app = await NestFactory.create<NestExpressApplication>(
    {
      module: class ReadsModule {},
      controllers: [M4aReadController],
      providers: [{ provide: M4aReadModel, useValue: new M4aReadModel(db.database, () => NOW) }],
    },
    // Nest declares its options as classes and documents a plain object as the way to pass them.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
    { logger },
  );
  app.use(requestContext);
  app.setGlobalPrefix(API_PREFIX);
  app.useGlobalFilters(new ApiExceptionFilter());
  // Without the response check, which a production build leaves off (`validateResponses`): the model checks its answer.
  app.useGlobalInterceptors(new ContractRequestInterceptor());
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as { port: number };
  return { base: `http://127.0.0.1:${String(port)}/${API_PREFIX}`, close: () => app.close() };
}

describe('the reads of an M4a run over HTTP', () => {
  it('answers the view and the page of the contract', async () => {
    const db = new FakeDatabase();
    seed(db, runs.succeeded);
    const app = await readsApp(db);
    try {
      const run = await fetch(`${app.base}/runs/${runs.succeeded.id}`);
      assert.equal(run.status, 200);
      const view = M4aRunViewSchema.parse(await run.json());
      assert.equal(view.state, 'succeeded');
      const events = await fetch(`${app.base}/runs/${runs.succeeded.id}/events?after=1&limit=2`);
      assert.equal(events.status, 200);
      const shown = M4aEventPageSchema.parse(await events.json());
      assert.deepEqual(
        shown.events.map((event) => event.seq),
        [2, 3],
      );
    } finally {
      await app.close();
    }
  });

  it('answers 500 without the stored value or the issues of the check when a record is broken', async () => {
    const db = new FakeDatabase();
    seed(db, runs.succeeded);
    const request = db.tables.m4aRequest[0] ?? {};
    request['plan'] = { ...runs.succeeded.plan, targetAlias: BROKEN_VALUE };
    db.tables.runEvent.push({
      runId: runs.succeeded.id,
      seq: 9999,
      at: new Date('2026-12-26T11:00:00Z'),
      type: 'run.approve',
      data: { step_up: BROKEN_VALUE },
    });
    const app = await readsApp(db);
    try {
      // The history of the example has 7 public events: the broken one is the 8th.
      for (const path of [
        `/runs/${runs.succeeded.id}`,
        `/runs/${runs.succeeded.id}/events?after=7`,
      ]) {
        const res = await fetch(`${app.base}${path}`);
        assert.equal(res.status, 500, path);
        const text = await res.text();
        const body = ApiErrorSchema.parse(JSON.parse(text));
        assert.equal(body.error.code, 'internal_error');
        assert.equal(body.error.message, 'Internal error.');
        assert.equal(body.error.details, undefined);
        assert.ok(!text.includes(BROKEN_VALUE), path);
      }
    } finally {
      await app.close();
    }
  });

  it('answers 500 with the fixed text, and logs nothing of the driver but its class and code, when the database fails', async () => {
    const MARK = 'sw-marker-7f3a';
    const view = `/runs/${runs.succeeded.id}`;
    const page = `/runs/${runs.succeeded.id}/events`;
    const known = (): Error => {
      const error = new Prisma.PrismaClientKnownRequestError(`Transaction expired: ${MARK}`, {
        code: 'P2028',
        clientVersion: '0.0.0-test',
        meta: { detail: MARK },
      });
      error.stack = `PrismaClientKnownRequestError: ${MARK}\n    at driver (${MARK}:1:1)`;
      return error;
    };
    const plain = (): Error => {
      const error = new Error(`driver: connection to ${MARK} reset`);
      error.stack = `Error: ${MARK}\n    at socket (${MARK}:1:1)`;
      return error;
    };
    const cases: [string, () => Error, string, string[]][] = [
      ['m4aRequest.findUnique', known, 'PrismaClientKnownRequestError P2028', [view, page]],
      ['m4aAttempt.findUnique', plain, 'Error', [view]],
      ['runEvent.findMany', known, 'PrismaClientKnownRequestError P2028', [page]],
    ];
    for (const [call, make, kept, paths] of cases) {
      const db = new FakeDatabase();
      seed(db, runs.succeeded);
      db.failing = { call, error: make() };
      const { logger, lines } = capturingLogger();
      const app = await readsApp(db, logger);
      try {
        for (const path of paths) {
          lines.length = 0;
          const res = await fetch(`${app.base}${path}`);
          assert.equal(res.status, 500, `${call} ${path}`);
          const text = await res.text();
          const body = ApiErrorSchema.parse(JSON.parse(text));
          assert.deepEqual(
            { code: body.error.code, message: body.error.message, details: body.error.details },
            { code: 'internal_error', message: 'Internal error.', details: undefined },
          );
          assert.ok(!text.includes('sw-marker') && !text.includes('driver'), `${call} ${path}`);
          const log = lines.join('\n');
          assert.ok(log.length > 0, 'the failure is logged');
          assert.ok(!log.includes('sw-marker'), log);
          assert.ok(
            log.includes(`The database failed during a read of an M4a run (${kept}).`),
            log,
          );
        }
      } finally {
        await app.close();
      }
    }
  });

  it('passes a broken record and a missing run through unchanged', async () => {
    const db = new FakeDatabase();
    seed(db, runs.succeeded);
    const request = db.tables.m4aRequest[0] ?? {};
    request['plan'] = { not: 'a plan' };
    const { logger, lines } = capturingLogger();
    const app = await readsApp(db, logger);
    try {
      const broken = await fetch(`${app.base}/runs/${runs.succeeded.id}`);
      assert.equal(broken.status, 500);
      assert.ok(
        lines.join('\n').includes('A stored M4a run does not match the contract: the plan'),
      );
      const missing = await fetch(`${app.base}/runs/0193f5a0-7b3c-7000-8000-00000000dead`);
      assert.equal(missing.status, 404);
      assert.equal(
        ApiErrorSchema.parse(await missing.json()).error.message,
        'There is no such run.',
      );
    } finally {
      await app.close();
    }
  });

  it('answers one 404 for what it does not show, and 400 for a path or a query out of the contract', async () => {
    const db = new FakeDatabase();
    seed(db, runs.succeeded);
    const app = await readsApp(db);
    try {
      const bodies: unknown[] = [];
      for (const path of [
        '/runs/0193f5a0-7b3c-7000-8000-00000000dead',
        `/runs/${runs.succeeded.id.toUpperCase()}`,
        `/runs/${runs.succeeded.id.toUpperCase()}/events`,
      ]) {
        const res = await fetch(`${app.base}${path}`);
        assert.equal(res.status, 404, path);
        const body = ApiErrorSchema.parse(await res.json());
        bodies.push({ ...body.error, requestId: null });
      }
      assert.equal(new Set(bodies.map((body) => JSON.stringify(body))).size, 1);
      assert.deepEqual(bodies[0], {
        code: 'not_found',
        message: 'There is no such run.',
        requestId: null,
      });
      const before = db.transactions.length;
      for (const path of [
        '/runs/not-a-run',
        `/runs/${runs.succeeded.id}/events?limit=0`,
        `/runs/${runs.succeeded.id}/events?limit=201`,
        `/runs/${runs.succeeded.id}/events?after=-1`,
        `/runs/${runs.succeeded.id}/events?after=first`,
        `/runs/${runs.succeeded.id}/events?after=1.5`,
      ]) {
        const res = await fetch(`${app.base}${path}`);
        assert.equal(res.status, 400, path);
        assert.equal(ApiErrorSchema.parse(await res.json()).error.code, 'validation_failed');
      }
      assert.equal(db.transactions.length, before, 'a request out of the contract reads nothing');
    } finally {
      await app.close();
    }
  });
});

describe('the reads in the application', () => {
  it('are served and refuse a caller without a session or a token', async () => {
    const app = await createApp(config, { readinessChecks: [] });
    await app.listen(0, '127.0.0.1');
    const { port } = app.getHttpServer().address() as { port: number };
    const base = `http://127.0.0.1:${String(port)}/${API_PREFIX}`;
    try {
      for (const path of [`/runs/${runs.succeeded.id}`, `/runs/${runs.succeeded.id}/events`]) {
        for (const headers of [{}, { authorization: 'Basic b3duZXI6b3duZXI=' }]) {
          const res = await fetch(`${base}${path}`, { headers });
          assert.equal(res.status, 401, path);
          assert.equal(ApiErrorSchema.parse(await res.json()).error.code, 'unauthorized');
        }
      }
    } finally {
      await app.close();
    }
  });
});
