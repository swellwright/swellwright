import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  M4A_UNVERIFIED,
  M4aEventPageSchema,
  M4aRunViewSchema,
  type M4aRunView,
} from '@swellwright/contracts';

import { SCENARIOS, SCENARIO_EVENTS, scenarioEvents } from '../dev/m4a-scenarios.js';

const entries = Object.entries(SCENARIOS);

/** All of a run's events, read as the preview serves them. */
const log = (run: M4aRunView) => scenarioEvents(run, 0);

const types = (run: M4aRunView): string[] => log(run).events.map((event) => event.type);
const count = (run: M4aRunView, type: string): number =>
  types(run).filter((item) => item === type).length;

describe('the made-up runs of the M4a preview', () => {
  it('are served under one ID each, so no run hides another', () => {
    const ids = entries.map(([, run]) => run.id);
    assert.equal(new Set(ids).size, ids.length, 'two scenarios share an ID');
    assert.notEqual(SCENARIOS['revocationPending']?.id, SCENARIOS['revokedBeforeAdmission']?.id);
    assert.equal(SCENARIO_EVENTS.size, ids.length);
  });

  it('are runs of the contract, and every log is a page of the contract', () => {
    for (const [name, run] of entries) {
      M4aRunViewSchema.parse(run);
      const page = log(run);
      M4aEventPageSchema.parse(page);
      assert.equal(page.events.length, run.latestEventSeq, name);
      assert.equal(page.nextAfter, run.latestEventSeq, name);
      assert.deepEqual(
        page.events.map((event) => event.seq),
        Array.from({ length: run.latestEventSeq }, (_, index) => index + 1),
        name,
      );
    }
  });

  it('give each run the events it has records for, and none it has not', () => {
    for (const [name, run] of entries) {
      const { approval, attempt } = run;
      assert.equal(types(run)[0], 'run.created', name);
      assert.equal(count(run, 'run.request_approval'), approval === null ? 0 : 1, name);
      assert.equal(
        count(run, 'run.approve'),
        approval !== null && approval.decidedAt !== null && approval.state !== 'rejected' ? 1 : 0,
        name,
      );
      assert.equal(count(run, 'run.reject'), approval?.state === 'rejected' ? 1 : 0, name);
      assert.equal(
        count(run, 'm4a.attempt.reserved'),
        approval?.reservedAt === null || approval === null ? 0 : 1,
        name,
      );
      assert.equal(
        count(run, 'm4a.approval.revocation'),
        approval?.revocation === null || approval === null
          ? 0
          : approval.revocation.state === 'effective'
            ? 2
            : 1,
        name,
      );
      assert.equal(
        count(run, 'm4a.attempt.dispatched'),
        attempt?.dispatchedAt === null || attempt === null ? 0 : 1,
        name,
      );
      assert.equal(
        count(run, 'm4a.attempt.resolved'),
        attempt?.outcome === null || attempt === null ? 0 : 1,
        name,
      );
      assert.equal(count(run, 'm4a.observation.recorded'), run.observations.length, name);
      assert.equal(count(run, 'm4a.resolution.recorded'), run.resolution === null ? 0 : 1, name);
      assert.equal(
        count(run, 'run.cancel_requested'),
        run.cancelRequestedAt === null ? 0 : 1,
        name,
      );
    }
  });

  it('point at their events by number: the reservation and the revocation that took effect', () => {
    for (const [name, run] of entries) {
      const { events } = log(run);
      const approval = run.approval;
      if (approval?.reservedEventSeq !== null && approval?.reservedEventSeq !== undefined) {
        assert.equal(
          events.find((event) => event.seq === approval.reservedEventSeq)?.type,
          'm4a.attempt.reserved',
          name,
        );
      }
      const recorded = approval?.revocation?.recordedEventSeq ?? null;
      if (recorded !== null) {
        const event = events.find((item) => item.seq === recorded);
        assert.ok(event !== undefined, name);
        assert.equal(event.type, 'm4a.approval.revocation', name);
        assert.deepEqual(event.data, { state: 'effective' }, name);
      }
    }
  });

  it('follow the rule of the engine for a partial rollback: an open slot is an open guard, held', () => {
    // `m4aPartialUnverified` and the settlement (packages/engine/src/m4a/operations.ts): when the last look does not
    // show the slot empty, `slot_absent` and `guard_retained` are both open and the guard stays held; unrelated entries
    // that are not shown unchanged are open too; the list is in the order of `M4A_UNVERIFIED`.
    const partial = entries.filter(([, run]) => run.attempt?.outcome === 'rollback_partial');
    assert.ok(partial.length >= 2, 'both the slot-empty and the slot-open cases are shown');
    let slotOpenCases = 0;
    for (const [name, run] of partial) {
      const { attempt } = run;
      assert.ok(attempt !== null, name);
      const look = run.observations.at(-1);
      assert.ok(look !== undefined, name);
      const slotOpen = look.slot !== 'absent';
      slotOpenCases += slotOpen ? 1 : 0;
      const expected = M4A_UNVERIFIED.filter(
        (item) =>
          (slotOpen && (item === 'slot_absent' || item === 'guard_retained')) ||
          (item === 'unrelated_entries_unchanged' && look.unrelatedEntries !== 'unchanged'),
      );
      assert.deepEqual(attempt.unverified, expected, name);
      assert.equal(attempt.guard.state, slotOpen ? 'held' : 'released', name);
      assert.equal(attempt.guard.releasedAt === null, slotOpen, name);
      const resolved = log(run).events.find((event) => event.type === 'm4a.attempt.resolved');
      assert.ok(resolved?.type === 'm4a.attempt.resolved', name);
      assert.equal(resolved.data.guard, slotOpen ? 'held' : 'released', name);
    }
    assert.ok(slotOpenCases >= 1);
  });

  it('do not all say the same thing: the log of a run tells what happened to it', () => {
    const shapes = new Set(entries.map(([, run]) => types(run).join(',')));
    assert.ok(shapes.size >= 8, `only ${String(shapes.size)} different logs`);
    for (const [name, run] of entries) {
      if (run.latestEventSeq > 2) {
        assert.ok(new Set(types(run)).size > 2, `${name}: ${types(run).join(',')}`);
      }
    }
    // A lost attempt keeps its guard in its own event, and the later release is an event of its own.
    const lost = SCENARIOS['lostResolved'];
    assert.ok(lost !== undefined);
    const resolved = log(lost).events.find((event) => event.type === 'm4a.attempt.resolved');
    assert.equal(resolved?.type === 'm4a.attempt.resolved' && resolved.data.guard, 'held');
    assert.equal(types(lost).at(-1), 'm4a.resolution.recorded');
  });
});
