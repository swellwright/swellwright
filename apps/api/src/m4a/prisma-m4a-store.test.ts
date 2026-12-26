import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { AuditAction } from '@swellwright/contracts';
import type { Database, Prisma } from '@swellwright/db';
import { M4aRefusedError, StateConflictError, type M4aStore } from '@swellwright/engine';
import {
  m4aClaimOf,
  m4aHeld,
  m4aIds,
  m4aPlan,
  m4aRunBinding,
  m4aTestId,
  runM4aStoreContract,
  type M4aStoreTestOptions,
  type M4aStoreUnderTest,
} from '@swellwright/engine/testing';

import { AuditService } from '../audit/audit.service.js';
import { RUN_LOCK_NAMESPACE } from '../engine/prisma-run-store.js';
import { createApiFixture, databaseUrl } from '../test-support.js';
import { PrismaM4aStore, type PrismaM4aAuditor } from './prisma-m4a-store.js';

const skip = databaseUrl === undefined ? 'no PostgreSQL test database is configured' : false;
/** The development stand serialises everything on one connection: no second connection, no restart of the pool. */
const stand = process.env['SW_TEST_DATABASE_POOL'] === '1';

/**
 * The audit action the tests write. The store knows only the facts of a record; which actions of the catalogue they
 * become is decided with the API routes, so these tests name one of their own.
 */
const TEST_ACTION = 'm4a.record.test' as string as AuditAction;
const T0 = Date.parse('2026-12-26T10:00:00.000Z');
const OWNER = { id: '0193f5a0-7b3c-7000-8000-0000000000a1', name: 'owner' };

/**
 * The store on the development stand. PGlite runs with `fsync` off, so the store's own check would refuse every write;
 * this subclass skips it only when the connection itself says `fsync` is off, and keeps the real check otherwise.
 */
class StandM4aStore extends PrismaM4aStore {
  protected override async assertDurable(tx: Prisma.TransactionClient): Promise<void> {
    const [setting] = await tx.$queryRaw<{ v: string }[]>`SELECT current_setting('fsync') AS v`;
    if (setting?.v === 'on') {
      await super.assertDurable(tx);
    }
  }
}

function auditorFor(database: Database, options: M4aStoreTestOptions): PrismaM4aAuditor {
  const audit = new AuditService(database);
  return (fact, tx) => {
    if (options.failAudit?.() === true) {
      return Promise.reject(new Error('the audit store is down'));
    }
    return audit.recordSequenced(
      {
        action: TEST_ACTION,
        outcome: 'success',
        actor: fact.actor,
        // The object the database binds the record to: exactly the one the fact names.
        object: fact.object,
        details: { ...fact.details, kind: fact.kind, run_id: fact.runId },
        meta: { ip: '192.0.2.1', requestId: 'req-m4a' },
      },
      tx,
    );
  };
}

async function make(options: M4aStoreTestOptions): Promise<
  M4aStoreUnderTest & {
    readonly schema: string;
    readonly database: Database;
    readonly open: () => Promise<PrismaM4aStore>;
  }
> {
  const isolated = await createApiFixture();
  const client = isolated.database.client;
  const auditor = auditorFor(isolated.database, options);
  const opened: Database[] = [];
  const open = async (): Promise<PrismaM4aStore> => {
    const database = await isolated.openActor();
    opened.push(database);
    return new StandM4aStore(database.client, auditor);
  };
  return {
    store: new StandM4aStore(client, auditor, options.hooks ?? {}),
    schema: isolated.schema,
    database: isolated.database,
    open,
    createRun: async (runId, binding) => {
      await client.run.create({
        data: {
          id: runId,
          workflowKey: binding.workflowKey,
          params: {},
          plan: {},
          planHash: binding.planHash,
          state: 'awaiting_approval',
          risk: 'high',
          createdAt: new Date(T0),
        },
      });
    },
    setRun: async (runId, change) => {
      // As the run store does it: under the advisory lock of the run, in a transaction of its own.
      await client.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${RUN_LOCK_NAMESPACE}::int, hashtext(${runId}))`;
        await tx.run.update({
          where: { id: runId },
          data: {
            ...(change.state === undefined
              ? {}
              : { state: change.state as NonNullable<Prisma.RunUpdateInput['state']> }),
            ...(change.workerId === undefined ? {} : { workerId: change.workerId }),
            ...(change.leaseExpiresAt === undefined
              ? {}
              : {
                  leaseExpiresAt:
                    change.leaseExpiresAt === null ? null : new Date(change.leaseExpiresAt),
                }),
            ...(change.fence === undefined ? {} : { fence: change.fence }),
          },
        });
      });
    },
    eventTypes: async (runId) =>
      (await client.runEvent.findMany({ where: { runId }, orderBy: { seq: 'asc' } })).map(
        (event) => event.type,
      ),
    auditCount: () => client.auditEvent.count(),
    ...(stand ? {} : { reopen: open }),
    close: async () => {
      for (const database of opened) {
        await database.close();
      }
      await isolated.drop();
    },
  };
}

runM4aStoreContract('PostgreSQL', make, { skip });

/** A run with its request and its approval, through the store, held by its executor (fence 0). */
async function approvedRun(
  t: Awaited<ReturnType<typeof make>>,
  n: number,
  targetEpoch = 3,
): Promise<void> {
  const ids = m4aIds(n);
  await t.createRun(ids.run, m4aRunBinding(n));
  await t.setRun(ids.run, m4aHeld('apply'));
  await t.store.recordRequest({
    request: { idempotencyKey: ids.key },
    plan: m4aPlan(n, 'apply', null, targetEpoch),
    approvalId: ids.approval,
    requestedBy: null,
    now: T0,
  });
  await t.store.recordDecision({
    runId: ids.run,
    request: {
      decision: 'approve',
      idempotencyKey: ids.decisionKey,
      planHash: ids.planHash,
      envelopeHash: ids.envelopeHash,
    },
    actor: OWNER,
    stepUp: true,
    now: T0 + 60_000,
  });
}

/** The n-th run as a create that was reserved, sent, admitted and verified as succeeded. */
async function succeededRun(t: Awaited<ReturnType<typeof make>>, n: number): Promise<void> {
  await approvedRun(t, n);
  const ids = m4aIds(n);
  await t.store.reserve({ runId: ids.run, actor: OWNER, now: T0 + 120_000 });
  assert.deepEqual(await t.store.claimDispatch(m4aClaimOf(n, T0 + 120_001)), { kind: 'claimed' });
  const observation = await t.store.recordObservation({
    observationId: m4aTestId(n * 0x100 + 0x41),
    runId: ids.run,
    attemptId: ids.attempt,
    purpose: 'verify_apply',
    observedAt: T0 + 150_000,
    targetAlias: 'lab-one',
    targetEpoch: 3,
    accessRevision: 4,
    destinationRevision: 7,
    slot: 'present_owned',
    ownerAttemptId: ids.attempt,
    unrelatedEntries: 'unchanged',
    noLateWriter: 'proven',
    ledger: 'consistent',
    now: T0 + 150_000,
  });
  await t.store.recordOutcome({
    attemptId: ids.attempt,
    outcome: 'succeeded',
    failure: null,
    uncertainty: null,
    unverified: [],
    verifiedByObservationId: observation.record.observationId,
    confirmation: null,
    admission: { admittedAt: T0 + 120_002, receiverSeq: 10 + n },
    now: T0 + 180_000,
  });
}

/** Requests, for the n-th run, the rollback of the create attempt `source`. */
const requestRollback = (store: M4aStore, n: number, source: string) =>
  store.recordRequest({
    request: { idempotencyKey: m4aIds(n).key, sourceAttemptId: source },
    plan: m4aPlan(n, 'rollback', source),
    approvalId: m4aIds(n).approval,
    requestedBy: null,
    now: T0 + 200_000,
  });

/**
 * An attempt row written past the store, with the request and decision of the run, at the given generation; its audit
 * event is `$2` (by default the decision's, which is not the attempt's own).
 */
const rawAttempt = (schema: string, generation: number, previous: number | null): string => `
  INSERT INTO "${schema}".m4a_attempts (attempt_id, run_id, approval_id, direction, rollback_of_attempt_id,
    target_epoch, slot, decision, decided_at, valid_until, generation, previous_generation, reserved_at,
    reserved_by_id, reserved_by_name, event_seq, audit_seq)
  SELECT r.attempt_id, r.run_id, r.approval_id, r.direction, r.rollback_of_attempt_id, r.target_epoch, r.slot,
         d.decision, d.decided_at, d.valid_until, ${String(generation)}, ${previous === null ? 'NULL' : String(previous)},
         d.decided_at, NULL, NULL, d.event_seq, COALESCE($2::bigint, d.audit_seq)
    FROM "${schema}".m4a_requests r JOIN "${schema}".m4a_decisions d ON d.run_id = r.run_id
   WHERE r.run_id = $1::uuid`;

/**
 * A failed outcome written past the store for the attempt `$1` after its transition of the send (`kind`, at the time of
 * the one recorded), releasing the guard, with or without the receiver's confirmation; its audit event is `$2`.
 */
const rawOutcome = (schema: string, failure: string, kind: string, confirmed: boolean): string => `
  INSERT INTO "${schema}".m4a_outcomes (attempt_id, run_id, direction, outcome, failure, uncertainty,
     open_slot_absent, open_unrelated_entries, open_guard_retained, dispatch_kind, dispatch_at, admitted_at,
     admission_receiver_seq, verified_by_observation_id, confirmation_envelope_hash, confirmation_receiver_seq,
     confirmation_reported_at, removal_of_attempt_id, guard, release_kind, resolved_at, event_seq, audit_seq)
  SELECT a.attempt_id, a.run_id, a.direction, 'failed', '${failure}', NULL, false, false, false,
         '${kind}', COALESCE(d.at, a.reserved_at), NULL, NULL, NULL,
         ${confirmed ? 'r.envelope_hash, 3, COALESCE(d.at, a.reserved_at)' : 'NULL, NULL, NULL'}, NULL,
         'released', 'outcome', COALESCE(d.at, a.reserved_at), a.event_seq, $2::bigint
    FROM "${schema}".m4a_attempts a
    JOIN "${schema}".m4a_requests r ON r.attempt_id = a.attempt_id
    LEFT JOIN "${schema}".m4a_dispatches d ON d.attempt_id = a.attempt_id
   WHERE a.attempt_id = $1::uuid`;

/** Writes an audit event of this object as the auditor would, in `tx`, and answers with its number. */
const auditOf = (
  t: Awaited<ReturnType<typeof make>>,
  tx: Prisma.TransactionClient,
  type: string,
  id: string,
  outcome: 'success' | 'failure' = 'success',
): Promise<bigint> =>
  new AuditService(t.database).recordSequenced(
    {
      action: TEST_ACTION,
      outcome,
      object: { type, id },
      meta: { ip: '192.0.2.1', requestId: 'req-raw' },
    },
    tx,
  );

/** The audit event a raw statement gets: written first (of this object, outcome and place), or one named by number. */
type RawEvent =
  | {
      readonly type: string;
      readonly id: string;
      readonly outcome?: 'success' | 'failure';
      /** Written inside a subtransaction (a block with an exception handler), so its xmin is not the transaction's. */
      readonly savepoint?: boolean;
    }
  | { readonly seq: bigint | null };

/**
 * Runs a raw statement past the store (`$1::uuid` the parameter, `$2::bigint` its audit event) as one DO block: one
 * statement, so one transaction that writes the event and then the record, whose deferred keys are checked when the
 * statement ends. One statement rather than an interactive transaction because the development stand's socket server
 * was seen to answer out of turn after a statement failed inside an interactive transaction. The values are synthetic
 * and inlined (a DO block takes no parameters).
 */
async function rawDo(
  t: Awaited<ReturnType<typeof make>>,
  sql: string,
  param: string,
  event: RawEvent,
): Promise<void> {
  assert.match(param, /^[0-9a-f-]{36}$/);
  const schema = `"${t.schema}"`;
  const body = sql
    .replaceAll('$1::uuid', `'${param}'::uuid`)
    .replaceAll('$2::bigint', 'raw_audit_seq');
  let write: string;
  if ('seq' in event) {
    write = `raw_audit_seq := ${event.seq === null ? 'NULL' : String(event.seq)};`;
  } else {
    assert.match(`${event.type}:${event.id}`, /^[a-z0-9_]+:[0-9a-f-]{36}$/);
    write = `INSERT INTO ${schema}.audit_events (seq, occurred_at, action, outcome, object_type, object_id, details,
               prev_hash, hash)
             SELECT COALESCE(max(seq), 0) + 1, now(), '${TEST_ACTION}', '${event.outcome ?? 'success'}', '${event.type}',
                    '${event.id}', '{}', repeat('0', 64),
                    encode(sha256(convert_to(gen_random_uuid()::text, 'UTF8')), 'hex')
               FROM ${schema}.audit_events RETURNING seq INTO raw_audit_seq;`;
    if (event.savepoint === true) {
      write = `BEGIN ${write} EXCEPTION WHEN others THEN RAISE; END;`;
    }
  }
  await t.database.client.$executeRawUnsafe(
    `DO $m4a$ DECLARE raw_audit_seq bigint; BEGIN ${write} ${body}; END $m4a$`,
  );
}

/** `rawDo` after an audit event of the record the statement writes (the object `type`/`id`). */
const rawWithAudit = (
  t: Awaited<ReturnType<typeof make>>,
  sql: string,
  param: string,
  type: string,
  id: string,
): Promise<void> => rawDo(t, sql, param, { type, id });

/** The SQLSTATE of a failed raw statement, wherever Prisma and its driver adapter put it. */
function sqlState(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  const visit = (value: unknown): string | undefined => {
    if (value === null || typeof value !== 'object' || seen.has(value)) {
      return undefined;
    }
    seen.add(value);
    const record = value as Record<string, unknown>;
    const message = record['message'];
    const quoted =
      typeof message === 'string' ? /Code: `([0-9A-Z]{5})`/.exec(message)?.[1] : undefined;
    if (quoted !== undefined) {
      return quoted;
    }
    for (const key of ['originalCode', 'code']) {
      const code = record[key];
      // A SQLSTATE has five characters; Prisma's own codes (P1xxx to P6xxx) are not one, PostgreSQL's P0xxx are.
      if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) && !/^P[1-9]/.test(code)) {
        return code;
      }
    }
    for (const key of ['meta', 'driverAdapterError', 'cause']) {
      const found = visit(record[key]);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  };
  return visit(error);
}

/** Expects the statement to fail with one of the SQLSTATEs (23505 unique, 23503 key, 23514 CHECK, 42501, P0001). */
async function refusedWith(
  work: Promise<unknown>,
  states: readonly string[],
  label?: string,
): Promise<void> {
  await assert.rejects(work, (error: unknown) => {
    const state = sqlState(error);
    assert.ok(
      state !== undefined && states.includes(state),
      `${label ?? 'statement'}: expected ${states.join(' or ')}, got ${String(state)} (${String(error)})`,
    );
    return true;
  });
}

// What the database holds by itself, whoever writes: a writer that skips the store (or a store with a bug) still cannot
// take a held slot, release a lost guard by an outcome, commit a releasing outcome without its release, or rewrite.
describe('the M4a records in PostgreSQL, past the store', { skip }, () => {
  it('refuse a second holder of a slot and a next generation without a release', async () => {
    const t = await make({});
    try {
      await approvedRun(t, 1);
      await approvedRun(t, 2);
      await t.store.reserve({ runId: m4aIds(1).run, actor: OWNER, now: T0 + 120_000 });
      const client = t.database.client;
      // The same generation: the unique (epoch, slot, generation). The next ones: no release of the one before.
      await refusedWith(
        rawWithAudit(
          t,
          rawAttempt(t.schema, 1, null),
          m4aIds(2).run,
          'm4a_attempt',
          m4aIds(2).attempt,
        ),
        ['23505'],
      );
      await refusedWith(
        rawWithAudit(
          t,
          rawAttempt(t.schema, 2, 1),
          m4aIds(2).run,
          'm4a_attempt',
          m4aIds(2).attempt,
        ),
        ['23503'],
      );
      await refusedWith(
        rawWithAudit(
          t,
          rawAttempt(t.schema, 3, 2),
          m4aIds(2).run,
          'm4a_attempt',
          m4aIds(2).attempt,
        ),
        ['23503'],
      );
      // A generation that skips its predecessor, or claims none: the CHECK of the chain.
      await refusedWith(
        rawWithAudit(
          t,
          rawAttempt(t.schema, 3, 1),
          m4aIds(2).run,
          'm4a_attempt',
          m4aIds(2).attempt,
        ),
        ['23514'],
      );
      await refusedWith(
        rawWithAudit(
          t,
          rawAttempt(t.schema, 2, null),
          m4aIds(2).run,
          'm4a_attempt',
          m4aIds(2).attempt,
        ),
        ['23514'],
      );
      assert.equal(await client.m4aAttempt.count(), 1);
    } finally {
      await t.close?.();
    }
  });

  it('refuse to release a lost guard by an outcome, and an outcome that releases without its release', async () => {
    const t = await make({});
    try {
      await approvedRun(t, 1);
      const ids = m4aIds(1);
      await t.store.reserve({ runId: ids.run, actor: OWNER, now: T0 + 120_000 });
      await t.store.claimDispatch(m4aClaimOf(1, T0 + 120_001));
      const client = t.database.client;
      // A confirmed failure that says the guard is released, written without the release: the commit fails.
      await refusedWith(
        rawWithAudit(
          t,
          rawOutcome(t.schema, 'definite_rejection', 'claimed', true),
          ids.attempt,
          'm4a_outcome',
          ids.attempt,
        ),
        ['23503'],
        'an outcome that releases without its release',
      );
      // The same failure after a claim without the receiver's confirmation: the CHECK.
      await refusedWith(
        rawWithAudit(
          t,
          rawOutcome(t.schema, 'definite_rejection', 'claimed', false),
          ids.attempt,
          'm4a_outcome',
          ids.attempt,
        ),
        ['23514'],
        'a failure after a claim without its confirmation',
      );
      assert.equal(await client.m4aOutcome.count(), 0);
      await t.store.recordOutcome({
        attemptId: ids.attempt,
        outcome: 'lost',
        failure: null,
        uncertainty: 'effect',
        unverified: [],
        verifiedByObservationId: null,
        confirmation: null,
        admission: null,
        now: T0 + 180_000,
      });
      // The release of a lost guard by an outcome: the outcome's guard is `retained`, so the key finds nothing.
      await refusedWith(
        client.$executeRawUnsafe(
          `INSERT INTO "${t.schema}".m4a_guard_releases (attempt_id, target_epoch, slot, generation, kind,
             outcome_guard, resolution_kind, released_at)
           SELECT attempt_id, target_epoch, slot, generation, 'outcome', 'released', NULL, now()
             FROM "${t.schema}".m4a_attempts WHERE attempt_id = $1::uuid`,
          ids.attempt,
        ),
        ['23503'],
        'a release of a lost guard by an outcome',
      );
      // … nor by a resolution that does not exist.
      await refusedWith(
        client.$executeRawUnsafe(
          `INSERT INTO "${t.schema}".m4a_guard_releases (attempt_id, target_epoch, slot, generation, kind,
             outcome_guard, resolution_kind, released_at)
           SELECT attempt_id, target_epoch, slot, generation, 'resolution', NULL, 'proven_no_effect', now()
             FROM "${t.schema}".m4a_attempts WHERE attempt_id = $1::uuid`,
          ids.attempt,
        ),
        ['23503'],
        'a release without its resolution',
      );
      assert.equal(await client.m4aGuardRelease.count(), 0);
      assert.equal((await t.store.slotHead(3, 'lab-marker'))?.released, false);
    } finally {
      await t.close?.();
    }
  });

  it('refuse a second transition of a send, one for another envelope, and an outcome that does not follow it', async () => {
    const t = await make({});
    try {
      await approvedRun(t, 1);
      await approvedRun(t, 2, 4);
      const ids = m4aIds(1);
      await t.store.reserve({ runId: ids.run, actor: OWNER, now: T0 + 120_000 });
      await t.store.reserve({ runId: m4aIds(2).run, actor: OWNER, now: T0 + 120_000 });
      await t.store.claimDispatch(m4aClaimOf(1, T0 + 120_001));
      const client = t.database.client;
      const dispatch = (runId: string, kind: string, envelope: string, event: string) =>
        client.$executeRawUnsafe(
          `INSERT INTO "${t.schema}".m4a_dispatches (attempt_id, run_id, reserved_at, kind, at, envelope_hash, fence, event_seq)
           SELECT attempt_id, run_id, reserved_at, '${kind}', reserved_at, ${envelope}, 0, ${event}
             FROM "${t.schema}".m4a_attempts WHERE run_id = $1::uuid`,
          runId,
        );
      // An abandonment after the claim: one row per attempt.
      await refusedWith(
        dispatch(ids.run, 'abandoned', `'${ids.envelopeHash}'`, 'NULL'),
        ['23505'],
        'a second transition',
      );
      const other = m4aIds(2);
      // A claim of another envelope than the request's, and an abandonment that names a run event.
      await refusedWith(
        dispatch(other.run, 'claimed', `'${'f'.repeat(64)}'`, 'event_seq'),
        ['23503'],
        'another envelope',
      );
      await refusedWith(
        dispatch(other.run, 'abandoned', `'${other.envelopeHash}'`, 'event_seq'),
        ['23514'],
        'an abandonment with an event',
      );
      assert.equal(await client.m4aDispatch.count(), 1);
      const outcome = (failure: string, kind: string, confirmed: boolean) =>
        rawWithAudit(
          t,
          rawOutcome(t.schema, failure, kind, confirmed),
          ids.attempt,
          'm4a_outcome',
          ids.attempt,
        );
      // A cancel before any send of a claimed attempt, an outcome that names an abandonment that never was, and after
      // an abandonment an end that only a send could have (or a confirmation of a send that never was).
      await refusedWith(
        outcome('cancelled_before_send', 'claimed', false),
        ['23514'],
        'a cancel after a claim',
      );
      await refusedWith(
        outcome('definite_rejection', 'abandoned', false),
        ['23503'],
        'no such abandonment',
      );
      await refusedWith(
        outcome('terminal_accounted', 'abandoned', false),
        ['23514'],
        'an accounted end after an abandonment',
      );
      await refusedWith(
        outcome('definite_rejection', 'abandoned', true),
        ['23514'],
        'a confirmation after an abandonment',
      );
      assert.equal(await client.m4aOutcome.count(), 0);
    } finally {
      await t.close?.();
    }
  });

  it('bind every record to its own audit event, written by the same transaction and not inside a savepoint', async () => {
    const t = await make({});
    try {
      await approvedRun(t, 1);
      await approvedRun(t, 2, 4);
      const run = m4aIds(2).run;
      const own = m4aIds(2).attempt;
      await t.store.reserve({ runId: m4aIds(1).run, actor: OWNER, now: T0 + 120_000 });
      const client = t.database.client;
      const sql = rawAttempt(t.schema, 1, null);
      // The event of another record (the decision's), written by another transaction.
      await refusedWith(
        rawDo(t, sql, run, { seq: null }),
        ['23000'],
        'the event of another record',
      );
      // An event of the attempt itself, written ahead of time by an earlier transaction (through the audit service).
      const early = await client.$transaction((tx) => auditOf(t, tx, 'm4a_attempt', own));
      await refusedWith(rawDo(t, sql, run, { seq: early }), ['23000'], 'an earlier event');
      // In the same transaction: an event that failed, of another attempt, or of another type of object.
      for (const [label, event] of [
        ['a failed event', { type: 'm4a_attempt', id: own, outcome: 'failure' }],
        ['the event of another attempt', { type: 'm4a_attempt', id: m4aIds(1).attempt }],
        ['an event of another type of object', { type: 'm4a_request', id: own }],
        // The right event, but written inside a subtransaction: its xmin is not the transaction's own.
        ['an event of a subtransaction', { type: 'm4a_attempt', id: own, savepoint: true }],
      ] as const) {
        await refusedWith(rawDo(t, sql, run, event), ['23000'], label);
      }
      assert.equal(await client.m4aAttempt.count(), 1);
      // The control: its own event, of this transaction.
      await rawWithAudit(t, sql, run, 'm4a_attempt', own);
      assert.equal(await client.m4aAttempt.count(), 2);
    } finally {
      await t.close?.();
    }
  });

  it('keep one owner per idempotency key, and the run row of a request planned as it was', async () => {
    const t = await make({});
    try {
      await approvedRun(t, 1);
      const ids = m4aIds(1);
      const client = t.database.client;
      const key = (idempotencyKey: string, kind: string) =>
        client.$executeRawUnsafe(
          `INSERT INTO "${t.schema}".m4a_idempotency_keys (idempotency_key, kind, run_id, request_digest)
           VALUES ($1::uuid, $2, $3::uuid, 'v1:${'0'.repeat(64)}')`,
          idempotencyKey,
          kind,
          ids.run,
        );
      // The key of the request, again for a decision: the registry has one owner per key.
      await refusedWith(key(ids.key, 'decision'), ['23505'], 'a second owner of a key');
      await refusedWith(key(m4aTestId(0x7001), 'approval'), ['23514'], 'an owner of no known kind');
      // The run row of a request keeps the workflow key and the plan hash it was planned for.
      for (const data of [
        { planHash: 'e'.repeat(64) },
        { workflowKey: 'lab.marker.rollback.v1' },
      ]) {
        await refusedWith(
          client.$executeRawUnsafe(
            `UPDATE "${t.schema}".runs SET ${'planHash' in data ? 'plan_hash' : 'workflow_key'} = $2 WHERE id = $1::uuid`,
            ids.run,
            Object.values(data)[0],
          ),
          ['23503', '42501'],
          JSON.stringify(data),
        );
      }
      assert.equal(
        (await client.run.findUniqueOrThrow({ where: { id: ids.run } })).planHash,
        ids.planHash,
      );
    } finally {
      await t.close?.();
    }
  });

  it('refuse to change or remove a record', async () => {
    const t = await make({});
    try {
      await approvedRun(t, 1);
      await t.store.reserve({ runId: m4aIds(1).run, actor: OWNER, now: T0 + 120_000 });
      const client = t.database.client;
      for (const sql of [
        `UPDATE "${t.schema}".m4a_attempts SET reserved_at = reserved_at`,
        `DELETE FROM "${t.schema}".m4a_attempts`,
        `TRUNCATE "${t.schema}".m4a_guard_releases CASCADE`,
        `UPDATE "${t.schema}".m4a_decisions SET valid_until = valid_until + interval '1 hour'`,
      ]) {
        // The runtime login has no privilege for it (42501); an owner that has meets the trigger (P0001).
        await refusedWith(client.$executeRawUnsafe(sql), ['42501', 'P0001'], sql);
      }
      assert.equal(await client.m4aAttempt.count(), 1);
    } finally {
      await t.close?.();
    }
  });

  it('refuse a rollback request whose source outcome is left NULL', async () => {
    const t = await make({});
    try {
      // A create that succeeded, and a rollback of it requested through the store.
      await succeededRun(t, 1);
      const rollback = m4aIds(2);
      await t.createRun(rollback.run, m4aRunBinding(2, 'rollback'));
      await requestRollback(t.store, 2, m4aIds(1).attempt);
      const client = t.database.client;
      // A copy of the rollback row with its source outcome left NULL. A CHECK passes on NULL, so the rule names it; the
      // CHECK runs before the unique indexes, so the copy is refused by the CHECK and nothing else.
      // The copy has an audit event of its own (of this transaction), so the binding of the audit lets it through.
      const copy = (sourceOutcome: string) => `
        INSERT INTO "${t.schema}".m4a_requests (run_id, idempotency_key, key_kind, request_digest, direction, action,
               workflow_key, mode, plan_hash, envelope_hash, approval_id, attempt_id, rollback_of_run_id,
               rollback_of_attempt_id, source_outcome, target_alias, target_epoch, slot, not_before, not_after,
               evidence_expires_at, plan, requested_by_id, requested_by_name, requested_at, audit_seq)
        SELECT run_id, idempotency_key, key_kind, request_digest, direction, action, workflow_key, mode, plan_hash,
               envelope_hash, approval_id, attempt_id, rollback_of_run_id, rollback_of_attempt_id, ${sourceOutcome},
               target_alias, target_epoch, slot, not_before, not_after, evidence_expires_at, plan, requested_by_id,
               requested_by_name, requested_at, $2::bigint
          FROM "${t.schema}".m4a_requests WHERE run_id = $1::uuid`;
      await refusedWith(
        rawWithAudit(t, copy('NULL'), rollback.run, 'm4a_request', rollback.run),
        ['23514'],
        'a NULL source outcome',
      );
      // The same copy with the source outcome kept passes the CHECK and meets the unique key instead.
      await refusedWith(
        rawWithAudit(t, copy('source_outcome'), rollback.run, 'm4a_request', rollback.run),
        ['23505'],
        'the control',
      );
      assert.equal(await client.m4aRequest.count(), 2);
    } finally {
      await t.close?.();
    }
  });
});

// What only a server that runs transactions side by side can show. The stand (`SW_TEST_DATABASE_POOL=1`) cannot, so
// these are for a disposable PostgreSQL 17 with a pool of several connections.
describe(
  'the M4a store on two connections',
  { skip: skip !== false ? skip : stand ? 'the stand runs one connection' : false },
  () => {
    it('gives a slot that two runs reserve at the same moment to one of them', async () => {
      const t = await make({});
      try {
        await approvedRun(t, 1);
        await approvedRun(t, 2);
        const [a, b] = [await t.open(), await t.open()];
        const results = await Promise.allSettled([
          a.reserve({ runId: m4aIds(1).run, actor: OWNER, now: T0 + 120_000 }),
          b.reserve({ runId: m4aIds(2).run, actor: OWNER, now: T0 + 120_000 }),
        ]);
        const won = results.filter((result) => result.status === 'fulfilled');
        const lostRace = results.filter((result) => result.status === 'rejected');
        assert.equal(won.length, 1);
        assert.equal(lostRace.length, 1);
        const reason: unknown = lostRace[0]?.reason;
        assert.ok(reason instanceof M4aRefusedError);
        assert.equal(reason.code, 'm4a_guard_held');
        assert.equal(await t.database.client.m4aAttempt.count(), 1);
      } finally {
        await t.close?.();
      }
    });

    it('reserves one approval once when two workers reserve it at the same moment', async () => {
      const t = await make({});
      try {
        await approvedRun(t, 1);
        const [a, b] = [await t.open(), await t.open()];
        const [first, second] = await Promise.all([
          a.reserve({ runId: m4aIds(1).run, actor: OWNER, now: T0 + 120_000 }),
          b.reserve({ runId: m4aIds(1).run, actor: OWNER, now: T0 + 120_001 }),
        ]);
        assert.deepEqual(first.record, second.record);
        assert.deepEqual([first.replayed, second.replayed].sort(), [false, true]);
        assert.deepEqual(
          (await t.eventTypes(m4aIds(1).run)).filter((type) => type === 'm4a.attempt.reserved'),
          ['m4a.attempt.reserved'],
        );
      } finally {
        await t.close?.();
      }
    });

    it('links one rollback to a create when two runs request its rollback at the same moment', async () => {
      const t = await make({});
      try {
        await succeededRun(t, 1);
        await t.createRun(m4aIds(2).run, m4aRunBinding(2, 'rollback'));
        await t.createRun(m4aIds(3).run, m4aRunBinding(3, 'rollback'));
        const [a, b] = [await t.open(), await t.open()];
        const results = await Promise.allSettled([
          requestRollback(a, 2, m4aIds(1).attempt),
          requestRollback(b, 3, m4aIds(1).attempt),
        ]);
        assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
        const lostRace = results.find((result) => result.status === 'rejected');
        const reason: unknown = lostRace?.reason;
        // A definite refusal, not an unknown commit: the second waited for the slot and saw the first, which can still
        // remove the marker.
        assert.ok(reason instanceof M4aRefusedError, String(reason));
        assert.equal(reason.code, 'm4a_rollback_unavailable');
        assert.equal(reason.details.reason, 'source_unresolved');
        assert.equal(
          await t.database.client.m4aRequest.count({ where: { direction: 'rollback' } }),
          1,
        );
      } finally {
        await t.close?.();
      }
    });

    it('gives a send to one of several workers that claim it at the same moment', async () => {
      const t = await make({});
      try {
        await approvedRun(t, 1);
        await t.store.reserve({ runId: m4aIds(1).run, actor: OWNER, now: T0 + 120_000 });
        const workers = await Promise.all([1, 2, 3, 4].map(() => t.open()));
        const answers = await Promise.all(
          workers.map((store, i) => store.claimDispatch(m4aClaimOf(1, T0 + 120_001 + i))),
        );
        assert.deepEqual(answers.map((answer) => answer.kind).sort(), [
          'claimed',
          'not_owner',
          'not_owner',
          'not_owner',
        ]);
        assert.equal(await t.database.client.m4aDispatch.count(), 1);
      } finally {
        await t.close?.();
      }
    });

    it('lets one of a claim and an abandonment on two connections win, in both orders', async () => {
      const t = await make({});
      try {
        for (const n of [1, 2]) {
          const ids = m4aIds(n);
          await t.createRun(ids.run, m4aRunBinding(n));
          await t.setRun(ids.run, m4aHeld('apply'));
          await t.store.recordRequest({
            request: { idempotencyKey: ids.key },
            plan: m4aPlan(n, 'apply', null, 3 + n),
            approvalId: ids.approval,
            requestedBy: null,
            now: T0,
          });
          await t.store.recordDecision({
            runId: ids.run,
            request: {
              decision: 'approve',
              idempotencyKey: ids.decisionKey,
              planHash: ids.planHash,
              envelopeHash: ids.envelopeHash,
            },
            actor: OWNER,
            stepUp: true,
            now: T0 + 60_000,
          });
          await t.store.reserve({ runId: ids.run, actor: OWNER, now: T0 + 120_000 });
          const [a, b] = [await t.open(), await t.open()];
          const calls = [
            () => a.claimDispatch(m4aClaimOf(n, T0 + 120_001)),
            () => b.abandonDispatch(m4aClaimOf(n, T0 + 120_001)),
          ];
          const answers = await Promise.all(
            (n === 1 ? calls : calls.reverse()).map((call) => call()),
          );
          const won = answers.filter((answer) => answer.kind !== 'not_owner');
          assert.equal(won.length, 1, JSON.stringify(answers));
          const rows = await t.database.client.m4aDispatch.findMany({
            where: { attemptId: ids.attempt },
          });
          assert.deepEqual(
            rows.map((row) => row.kind),
            [won[0]?.kind],
          );
        }
      } finally {
        await t.close?.();
      }
    });

    it('records one outcome when two workers record different outcomes at the same moment', async () => {
      const t = await make({});
      try {
        await approvedRun(t, 1);
        const ids = m4aIds(1);
        await t.store.reserve({ runId: ids.run, actor: OWNER, now: T0 + 120_000 });
        await t.store.claimDispatch(m4aClaimOf(1, T0 + 120_001));
        const [a, b] = [await t.open(), await t.open()];
        const results = await Promise.allSettled([
          a.recordOutcome({
            attemptId: ids.attempt,
            outcome: 'lost',
            failure: null,
            uncertainty: 'effect',
            unverified: [],
            verifiedByObservationId: null,
            confirmation: null,
            admission: null,
            now: T0 + 180_000,
          }),
          // A definite rejection that the receiver confirmed: valid alone, so only the race decides between the two.
          b.recordOutcome({
            attemptId: ids.attempt,
            outcome: 'failed',
            failure: 'definite_rejection',
            uncertainty: null,
            unverified: [],
            verifiedByObservationId: null,
            confirmation: {
              attemptId: ids.attempt,
              envelopeHash: ids.envelopeHash,
              action: 'lab.marker.create.v1',
              effect: 'none',
              receiverSeq: 3,
              reportedAt: T0 + 170_000,
            },
            admission: null,
            now: T0 + 180_000,
          }),
        ]);
        assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
        const rejected = results.find((result) => result.status === 'rejected');
        assert.ok(rejected?.reason instanceof StateConflictError, String(rejected?.reason));
        assert.equal(await t.database.client.m4aOutcome.count(), 1);
      } finally {
        await t.close?.();
      }
    });
  },
);
