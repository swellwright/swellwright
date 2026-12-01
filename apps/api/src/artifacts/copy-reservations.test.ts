import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { type Database } from '@swellwright/db';
import { type ApplicationFixture } from '@swellwright/db/testing';

import { AuditService } from '../audit/audit.service.js';
import { createApiFixture, databaseUrl } from '../test-support.js';
import {
  ArtifactCopyReservations,
  type CopyBinding,
  type CopyReservationHooks,
  CopyReservationUnknownError,
  reservationAuditDetails,
  reservationBindingDigest,
} from './copy-reservations.js';
import {
  actor,
  counts,
  footprint,
  freshSeq,
  isCheckViolation,
  isForeignKeyViolation,
  isUniqueViolation,
  meta,
  rawInsert,
  refused,
  request,
  type Seed,
  seed,
  StandStore,
} from './copy-reservations.test.support.js';

const incoherent = (error: unknown): boolean =>
  error instanceof CopyReservationUnknownError && error.reason === 'incoherent';
const outcomeUnknown = (error: unknown): boolean =>
  error instanceof CopyReservationUnknownError && error.reason === 'outcome_unknown';

const skip = databaseUrl ? false : 'no PostgreSQL test database is configured';

describe('durable copy intent store', { skip }, () => {
  let fixture: ApplicationFixture;
  let db: Database['client'];
  let audit: AuditService;
  let store: ArtifactCopyReservations;
  let seeded: Seed;

  const storeOver = (
    database: Database,
    hooks: CopyReservationHooks = {},
    auditor: Pick<AuditService, 'record' | 'recordSequenced'> = new AuditService(database),
  ) => new StandStore(database, auditor, hooks);

  before(async () => {
    fixture = await createApiFixture();
    db = fixture.database.client;
    audit = new AuditService(fixture.database);
    store = storeOver(fixture.database);
    seeded = await seed(db);
  });
  after(async () => {
    await fixture.drop();
  });

  it('writes the attempt, both held entries, the receipt and one strict audit event bound to the full binding, and returns data only', async () => {
    const before = await counts(db);
    const asked = request(seeded);
    const result = await store.reserve(actor, asked, meta);
    assert.deepEqual(Object.keys(result).sort(), ['binding', 'id', 'reservedAt']);
    assert.deepEqual(result.binding, asked);
    assert.equal(result.id, asked.attemptId);
    // A description, not a capability: nothing callable, nothing mutable.
    for (const value of [result, result.binding, result.binding.access]) {
      assert.ok(value !== null && Object.isFrozen(value));
      for (const member of Object.values(value)) assert.notEqual(typeof member, 'function');
    }
    assert.deepEqual(await counts(db), {
      attempts: before.attempts + 1,
      holds: before.holds + 2,
      receipts: before.receipts + 1,
      events: before.events + 1,
    });
    const holds = await db.artifactCopyHold.findMany({
      where: { attemptId: result.id },
      orderBy: { role: 'asc' },
    });
    assert.deepEqual(
      holds.map(({ role, namespace, entryKey }) => [role, namespace, entryKey]),
      [
        ['final', asked.namespace, asked.finalKey],
        ['witness', asked.namespace, asked.witnessKey],
      ],
    );
    // The receipt names the exact event by its sequence number, and both carry the digest of the whole binding.
    const receipt = await db.artifactCopyReceipt.findUniqueOrThrow({
      where: { attemptId: result.id },
    });
    const event = await db.auditEvent.findUniqueOrThrow({ where: { seq: receipt.auditSeq } });
    const digest = reservationBindingDigest(asked);
    assert.match(digest, /^v1:[0-9a-f]{64}$/u);
    assert.equal(receipt.bindingDigest, digest);
    assert.equal(event.action, 'artifact.copy.reserved');
    assert.equal(event.objectId, asked.serverId);
    assert.deepEqual(JSON.parse(event.details), reservationAuditDetails(asked));
    assert.equal((JSON.parse(event.details) as { binding_digest?: string }).binding_digest, digest);
    // No path, key or credential reaches the audit chain.
    assert.ok(!event.details.includes(asked.finalKey));
    assert.ok(!event.details.includes(asked.namespace));
  });

  it('digests every field of the original binding, so any change of one is another digest', () => {
    const base = request(seeded);
    const digest = reservationBindingDigest(base);
    const changes: Partial<CopyBinding>[] = [
      { actionId: randomUUID() },
      { attemptId: randomUUID() },
      { serverId: randomUUID() },
      { sshDestinationRevision: 2 },
      { destination: 'system', access: null, expectedUid: 0 },
      { access: { id: randomUUID(), bindingRevision: 1 } },
      { access: { id: base.access?.id ?? '', bindingRevision: 2 } },
      { expectedUid: 1001 },
      { name: 'other-tool' },
      { version: '9.9.9' },
      { file: 'other.sh' },
      { mode: 0o644 },
      { size: 11 },
      { sha256: `${base.sha256.slice(0, 63)}b` },
      { namespace: '/synthetic/other' },
      { finalKey: `${base.finalKey}x` },
      { witnessKey: `${base.witnessKey}x` },
      { finalKey: base.witnessKey, witnessKey: base.finalKey },
    ];
    for (const change of changes) {
      assert.notEqual(
        reservationBindingDigest({ ...base, ...change }),
        digest,
        JSON.stringify(change),
      );
    }
    // The same binding in another spelling of its UUIDs is the same digest: one canonical form.
    assert.equal(
      reservationBindingDigest({ ...base, actionId: base.actionId.toUpperCase() }),
      digest,
    );
  });

  it('reads the original back for the same action and binding and writes nothing', async () => {
    const asked = request(seeded);
    const first = await store.reserve(actor, asked, meta);
    const before = await counts(db);
    // Even after the server moved on: a retry reads the original and does not look at the present.
    await db.server.update({
      where: { id: seeded.serverId },
      data: { sshDestinationRevision: { increment: 1 } },
    });
    try {
      const again = await store.reserve(actor, asked, meta);
      assert.deepEqual(again, first);
      assert.equal(again.id, first.id);
      assert.deepEqual(await store.recover(first.id), first);
      assert.deepEqual(await store.recover(first.id, asked), first);
      assert.deepEqual(await counts(db), before);
    } finally {
      await db.server.update({
        where: { id: seeded.serverId },
        data: { sshDestinationRevision: 1 },
      });
    }
  });

  it('refuses the same action with any other binding and leaves the original alone', async () => {
    const asked = request(seeded);
    const first = await store.reserve(actor, asked, meta);
    const other = request(seeded);
    const changes: Partial<CopyBinding>[] = [
      { attemptId: randomUUID() },
      { serverId: seeded.otherServerId, access: { id: seeded.otherAccessId, bindingRevision: 1 } },
      { sshDestinationRevision: 2 },
      { access: { id: seeded.accessId, bindingRevision: 2 } },
      { expectedUid: 1001 },
      { name: 'another-tool' },
      { version: '9.9.9' },
      { file: 'other.sh' },
      { mode: 0o644 },
      { size: 11 },
      { sha256: 'b'.repeat(64) },
      { namespace: '/synthetic/other' },
      { finalKey: other.finalKey },
      { witnessKey: other.witnessKey },
      { finalKey: asked.witnessKey, witnessKey: asked.finalKey },
    ];
    const before = await counts(db);
    for (const change of changes) {
      await refused(store.reserve(actor, { ...asked, ...change }, meta), 'action_reused');
      await refused(store.recover(first.id, { ...asked, ...change }), 'action_reused');
    }
    assert.deepEqual(await counts(db), before);
    assert.deepEqual(await store.recover(first.id), first);
  });

  it('refuses another action over a held logical slot, final, witness or either role of the other', async () => {
    const asked = request(seeded);
    await store.reserve(actor, asked, meta);
    const before = await counts(db);
    await refused(
      store.reserve(actor, request(seeded, { name: asked.name, version: asked.version }), meta),
      'logical_slot_held',
    );
    for (const clash of [
      { finalKey: asked.finalKey },
      { witnessKey: asked.witnessKey },
      { finalKey: asked.witnessKey },
      { witnessKey: asked.finalKey },
    ]) {
      await refused(store.reserve(actor, { ...request(seeded), ...clash }, meta), 'entry_held');
    }
    assert.deepEqual(await counts(db), before);
    // Nothing overlaps: both may be held. The same key in another namespace is another physical entry.
    await store.reserve(actor, request(seeded), meta);
    await store.reserve(
      actor,
      { ...request(seeded), namespace: '/synthetic/elsewhere', finalKey: asked.finalKey },
      meta,
    );
  });

  it('writes nothing when the second held entry is already taken', async () => {
    const taken = request(seeded);
    await store.reserve(actor, taken, meta);
    const loser = request(seeded, {
      finalKey: `0-free-${randomUUID()}`,
      witnessKey: taken.finalKey,
    });
    assert.ok(loser.finalKey < loser.witnessKey);
    const before = await counts(db);
    await refused(store.reserve(actor, loser, meta), 'entry_held');
    assert.deepEqual(await counts(db), before);
    assert.equal(await db.artifactCopyAttempt.count({ where: { actionId: loser.actionId } }), 0);
    assert.equal(await db.artifactCopyHold.count({ where: { entryKey: loser.finalKey } }), 0);
    await store.reserve(actor, { ...loser, witnessKey: `free-second-${randomUUID()}` }, meta);
  });

  it('rolls everything back when the strict audit event fails or a step stops before the commit', async () => {
    const failing: Pick<AuditService, 'record' | 'recordSequenced'> = {
      record: () => Promise.reject(new Error('audit store unavailable')),
      recordSequenced: () => Promise.reject(new Error('audit store unavailable')),
    };
    const before = await counts(db);
    const a = request(seeded);
    await assert.rejects(
      storeOver(fixture.database, {}, failing).reserve(actor, a, meta),
      outcomeUnknown,
    );
    const b = request(seeded);
    await assert.rejects(
      storeOver(fixture.database, {
        afterFirstHold() {
          throw new Error('stopped after the first entry');
        },
      }).reserve(actor, b, meta),
      outcomeUnknown,
    );
    const c = request(seeded);
    await assert.rejects(
      storeOver(fixture.database, {
        beforeCommit() {
          throw new Error('stopped before the commit');
        },
      }).reserve(actor, c, meta),
      outcomeUnknown,
    );
    assert.deepEqual(await counts(db), before);
    for (const again of [a, b, c]) await store.reserve(actor, again, meta);
  });

  it('refuses a baseline that is no longer the one admitted and writes nothing', async () => {
    const before = await counts(db);
    await refused(
      store.reserve(actor, request(seeded, { sshDestinationRevision: 7 }), meta),
      'destination_changed',
    );
    await refused(
      store.reserve(
        actor,
        request(seeded, { access: { id: seeded.accessId, bindingRevision: 7 } }),
        meta,
      ),
      'access_changed',
    );
    await refused(
      store.reserve(
        actor,
        request(seeded, { access: { id: seeded.otherAccessId, bindingRevision: 1 } }),
        meta,
      ),
      'access_changed',
    );
    await refused(
      store.reserve(actor, request(seeded, { serverId: randomUUID() }), meta),
      'server_missing',
    );
    assert.deepEqual(await counts(db), before);
  });

  it('conflicts with a copy that predates the record instead of adopting it, and a system copy needs no access', async () => {
    const asked = request(seeded, { destination: 'system', access: null, expectedUid: 0 });
    await db.serverArtifact.create({
      data: {
        serverId: asked.serverId,
        name: asked.name,
        version: asked.version,
        sha256: asked.sha256,
        size: asked.size,
        destination: 'system',
        remotePath: '/opt/legacy',
        pushedAt: new Date(),
      },
    });
    const before = await counts(db);
    await refused(store.reserve(actor, asked, meta), 'copy_exists');
    assert.deepEqual(await counts(db), before);
    const system = request(seeded, { destination: 'system', access: null, expectedUid: 0 });
    const reserved = await store.reserve(actor, system, meta);
    assert.equal(reserved.binding.access, null);
    assert.equal(reserved.binding.destination, 'system');
  });

  it('takes the attempt ID from the caller, tells an ID clash from a binding clash and canonicalizes UUIDs', async () => {
    const asked = request(seeded);
    const first = await store.reserve(actor, asked, meta);
    assert.equal(first.id, asked.attemptId);
    assert.equal((await store.reserve(actor, asked, meta)).id, asked.attemptId);
    const before = await counts(db);
    await refused(
      store.reserve(actor, { ...asked, attemptId: randomUUID() }, meta),
      'action_reused',
    );
    const freeFirst = `0-free-${randomUUID()}`;
    const clash = request(seeded, { attemptId: asked.attemptId, finalKey: freeFirst });
    await refused(store.reserve(actor, clash, meta), 'attempt_id_reused');
    assert.equal(await db.artifactCopyHold.count({ where: { entryKey: freeFirst } }), 0);
    assert.deepEqual(await counts(db), before);
    const lower = request(seeded);
    const upper: CopyBinding = {
      ...lower,
      actionId: lower.actionId.toUpperCase(),
      attemptId: lower.attemptId.toUpperCase(),
      serverId: lower.serverId.toUpperCase(),
      access: { id: seeded.accessId.toUpperCase(), bindingRevision: 1 },
    };
    const written = await store.reserve(actor, upper, meta);
    assert.equal(written.id, lower.attemptId);
    assert.deepEqual(written.binding, lower);
    assert.deepEqual(await store.reserve(actor, lower, meta), written);
    assert.deepEqual(await store.reserve(actor, upper, meta), written);
    assert.deepEqual(await store.recover(lower.attemptId.toUpperCase(), upper), written);
    assert.equal(await db.artifactCopyAttempt.count({ where: { actionId: lower.actionId } }), 1);
  });

  it('reads without writing: recovering a present or an absent ID changes no row, no audit event and no xmin', async () => {
    const asked = request(seeded);
    await store.reserve(actor, asked, meta);
    const before = await footprint(fixture.database);
    assert.equal((await store.recover(asked.attemptId, asked))?.id, asked.attemptId);
    assert.equal(await store.recover(randomUUID(), asked), null);
    assert.equal(await store.recover(randomUUID()), null);
    assert.deepEqual(await footprint(fixture.database), before);
  });

  // --- the database invariant: no parent without exactly its two entries and its receipt -------------------------

  it('lets the database refuse a parent without its exact entries and receipt, whoever writes it', async () => {
    const good = request(seeded);
    const before = await counts(db);
    // The control: all three parts, properly shaped, are accepted by the same raw statement.
    const proper = { seq: freshSeq(), digest: reservationBindingDigest(good) };
    await rawInsert(fixture.database, good, { receipt: proper });
    assert.equal((await counts(db)).attempts, before.attempts + 1);
    const cases: [string, CopyBinding, Parameters<typeof rawInsert>[2]][] = (() => {
      const make = () => request(seeded);
      const a = make();
      const b = make();
      const c = make();
      const d = make();
      const e = make();
      const f = make();
      const ok = (x: CopyBinding) => ({ seq: freshSeq(), digest: reservationBindingDigest(x) });
      return [
        ['a parent alone', a, { holds: [] }],
        ['a parent and its entries but no receipt', b, {}],
        [
          'a parent, a receipt and only the final entry',
          c,
          { holds: [{ role: 'final', key: c.finalKey }], receipt: ok(c) },
        ],
        [
          'a parent, a receipt and only the witness entry',
          d,
          { holds: [{ role: 'witness', key: d.witnessKey }], receipt: ok(d) },
        ],
        [
          'entries of the right keys in the wrong roles',
          e,
          {
            holds: [
              { role: 'witness', key: e.finalKey },
              { role: 'final', key: e.witnessKey },
            ],
            receipt: ok(e),
          },
        ],
        [
          'a witness entry of another key',
          f,
          {
            holds: [
              { role: 'final', key: f.finalKey },
              { role: 'witness', key: `${f.witnessKey}-other` },
            ],
            receipt: ok(f),
          },
        ],
      ];
    })();
    for (const [label, binding, parts] of cases) {
      await assert.rejects(
        rawInsert(fixture.database, binding, parts),
        (error: unknown) => {
          assert.ok(isForeignKeyViolation(error), `${label}: ${String(error)}`);
          return true;
        },
        label,
      );
      assert.equal(
        await db.artifactCopyAttempt.count({ where: { id: binding.attemptId } }),
        0,
        label,
      );
      assert.equal(
        await db.artifactCopyHold.count({ where: { attemptId: binding.attemptId } }),
        0,
        label,
      );
    }
    assert.equal((await counts(db)).attempts, before.attempts + 1);
  });

  it('lets the database refuse a second claim of a held physical key in either role, and a childless parent for it', async () => {
    const held = request(seeded);
    await store.reserve(actor, held, meta);
    const before = await counts(db);
    for (const [label, over] of [
      ['its witness as a final', { finalKey: held.witnessKey }],
      ['its final as a witness', { witnessKey: held.finalKey }],
      ['its final as a final', { finalKey: held.finalKey }],
    ] as const) {
      const rival = request(seeded, over);
      // With its own entries the second hold of the key is refused by the one registry of physical keys...
      await assert.rejects(
        rawInsert(fixture.database, rival, {
          receipt: { seq: freshSeq(), digest: reservationBindingDigest(rival) },
        }),
        (error: unknown) => {
          assert.ok(isUniqueViolation(error), `${label}: ${String(error)}`);
          return true;
        },
        label,
      );
      // ...and without entries the parent cannot commit, whoever holds the key meanwhile.
      await assert.rejects(
        rawInsert(fixture.database, rival, {
          holds: [],
          receipt: { seq: freshSeq(), digest: reservationBindingDigest(rival) },
        }),
        (error: unknown) => {
          assert.ok(isForeignKeyViolation(error), `${label}: ${String(error)}`);
          return true;
        },
        label,
      );
    }
    assert.deepEqual(await counts(db), before);
  });

  it('keeps every row of a reservation undeletable', async () => {
    const asked = request(seeded);
    await store.reserve(actor, asked, meta);
    const refusedDelete = async (work: Promise<unknown>) =>
      assert.rejects(work, (error: unknown) => isForeignKeyViolation(error));
    await fixture.withOwner(async (owner) => {
      await refusedDelete(
        owner.artifactCopyHold.deleteMany({
          where: { attemptId: asked.attemptId, role: 'witness' },
        }),
      );
      await refusedDelete(
        owner.artifactCopyHold.deleteMany({ where: { attemptId: asked.attemptId } }),
      );
      await refusedDelete(
        owner.artifactCopyReceipt.deleteMany({ where: { attemptId: asked.attemptId } }),
      );
      await refusedDelete(owner.artifactCopyAttempt.deleteMany({ where: { id: asked.attemptId } }));
    });
    assert.deepEqual(
      await store.recover(asked.attemptId, asked),
      await store.reserve(actor, asked, meta),
    );
  });

  it('names a privileged bypass as outside what it protects, in a schema of its own', async () => {
    // Outside the trust boundary: an owner who drops the constraint itself can damage a record. The store then
    // neither repairs it nor returns it as an original, nor lets the same action be reserved again. The damage
    // is permanent, and on a real server the runtime readiness probe refuses a schema whose constraint is gone,
    // so it must not share a schema with the tests that open another runtime connection after it.
    const lone = await createApiFixture();
    try {
      const loneStore = storeOver(lone.database);
      const loneSeed = await seed(lone.database.client);
      const asked = request(loneSeed);
      await loneStore.reserve(actor, asked, meta);
      const schema = `"${lone.schema}"`;
      await lone.withOwner(async (owner) => {
        await owner.$executeRawUnsafe(
          `ALTER TABLE ${schema}."artifact_copy_attempts" DROP CONSTRAINT "artifact_copy_attempts_witness_hold_fkey"`,
        );
        await owner.artifactCopyHold.deleteMany({
          where: { attemptId: asked.attemptId, role: 'witness' },
        });
      });
      await assert.rejects(loneStore.recover(asked.attemptId), incoherent);
      await assert.rejects(loneStore.reserve(actor, asked, meta), incoherent);
    } finally {
      await lone.drop();
    }
  });

  it('accepts only an original whose receipt, audit event and digest agree with every field of the record', async () => {
    const asked = request(seeded);
    await store.reserve(actor, asked, meta);
    assert.equal((await store.recover(asked.attemptId, asked))?.id, asked.attemptId);
    const receipt = await db.artifactCopyReceipt.findUniqueOrThrow({
      where: { attemptId: asked.attemptId },
    });
    const other = await audit.recordSequenced(
      {
        action: 'artifact.copy.reserved',
        outcome: 'success',
        actor,
        object: { type: 'server', id: asked.serverId },
        details: { note: 'unrelated' },
        meta,
      },
      db,
    );
    const mutations: [
      string,
      (owner: Database['client']) => Promise<unknown>,
      (owner: Database['client']) => Promise<unknown>,
    ][] = [
      [
        'a receipt digest of another binding',
        (o) =>
          o.artifactCopyReceipt.update({
            where: { attemptId: asked.attemptId },
            data: { bindingDigest: reservationBindingDigest({ ...asked, size: 11 }) },
          }),
        (o) =>
          o.artifactCopyReceipt.update({
            where: { attemptId: asked.attemptId },
            data: { bindingDigest: receipt.bindingDigest },
          }),
      ],
      [
        'a receipt that names another event',
        (o) =>
          o.artifactCopyReceipt.update({
            where: { attemptId: asked.attemptId },
            data: { auditSeq: other },
          }),
        (o) =>
          o.artifactCopyReceipt.update({
            where: { attemptId: asked.attemptId },
            data: { auditSeq: receipt.auditSeq },
          }),
      ],
      [
        'a receipt that names no event',
        (o) =>
          o.artifactCopyReceipt.update({
            where: { attemptId: asked.attemptId },
            data: { auditSeq: 9_000_000n },
          }),
        (o) =>
          o.artifactCopyReceipt.update({
            where: { attemptId: asked.attemptId },
            data: { auditSeq: receipt.auditSeq },
          }),
      ],
      ...(
        [
          ['size', { size: 11 }, { size: asked.size }],
          ['mode', { mode: 0o644 }, { mode: asked.mode }],
          ['sha256', { sha256: 'c'.repeat(64) }, { sha256: asked.sha256 }],
          ['expected uid', { expectedUid: 1001 }, { expectedUid: asked.expectedUid }],
          ['file', { file: 'other.sh' }, { file: asked.file }],
          [
            'SSH revision',
            { sshDestinationRevision: 2 },
            { sshDestinationRevision: asked.sshDestinationRevision },
          ],
        ] as const
      ).map(
        ([field, bad, good]): [
          string,
          (o: Database['client']) => Promise<unknown>,
          (o: Database['client']) => Promise<unknown>,
        ] => [
          `a changed ${field} of the attempt`,
          (o) => o.artifactCopyAttempt.update({ where: { id: asked.attemptId }, data: bad }),
          (o) => o.artifactCopyAttempt.update({ where: { id: asked.attemptId }, data: good }),
        ],
      ),
    ];
    for (const [label, damage, restore] of mutations) {
      await fixture.withOwner(damage);
      try {
        await assert.rejects(store.recover(asked.attemptId), incoherent, label);
        await assert.rejects(store.reserve(actor, asked, meta), incoherent, label);
      } finally {
        await fixture.withOwner(restore);
      }
    }
    assert.equal((await store.recover(asked.attemptId, asked))?.id, asked.attemptId);
  });

  it('does not take as the original a record whose receipt points at an event that is not its reservation', async () => {
    // The record is complete as far as the database can tell (entries, receipt), and still not an original: nothing
    // in the chain says this attempt was reserved. A writer with arbitrary access as the runtime principal could
    // append a matching event too; that is outside what the record proves (ADR 0055).
    const planted = request(seeded);
    const seq = await audit.recordSequenced(
      {
        action: 'artifact.copy.reserved',
        outcome: 'success',
        actor,
        object: { type: 'server', id: planted.serverId },
        details: { note: 'another record' },
        meta,
      },
      db,
    );
    await rawInsert(fixture.database, planted, {
      receipt: { seq, digest: reservationBindingDigest(planted) },
    });
    await assert.rejects(store.recover(planted.attemptId), incoherent);
    await assert.rejects(store.reserve(actor, planted, meta), incoherent);
    // An event whose details are exactly right is still not the reservation when anything else about it differs.
    const decoy = async (
      label: string,
      over: Partial<Parameters<AuditService['recordSequenced']>[0]>,
    ) => {
      const other = request(seeded);
      const decoySeq = await audit.recordSequenced(
        {
          action: 'artifact.copy.reserved',
          outcome: 'success',
          actor,
          object: { type: 'server', id: other.serverId },
          details: reservationAuditDetails(other),
          meta,
          ...over,
        },
        db,
      );
      await rawInsert(fixture.database, other, {
        receipt: { seq: decoySeq, digest: reservationBindingDigest(other) },
      });
      await assert.rejects(store.recover(other.attemptId), incoherent, label);
    };
    await decoy('another action', { action: 'artifact.removed' });
    await decoy('another actor', { actor: { id: randomUUID(), name: 'someone else' } });
    await decoy('another server', { object: { type: 'server', id: seeded.otherServerId } });
    await decoy('a failure', { outcome: 'failure' });
    const before = await counts(db);
    await assert.rejects(store.recover(planted.attemptId), incoherent);
    await assert.rejects(store.reserve(actor, planted, meta), incoherent);
    // Its entries and its slot are held all the same.
    await refused(
      store.reserve(actor, request(seeded, { name: planted.name, version: planted.version }), meta),
      'logical_slot_held',
    );
    await refused(
      store.reserve(actor, request(seeded, { finalKey: planted.witnessKey }), meta),
      'entry_held',
    );
    assert.deepEqual(await counts(db), before);
  });

  it('lets an exact replay that raced the commit recover the original although the destination moved', async () => {
    const asked = request(seeded);
    const paused = Promise.withResolvers<undefined>();
    const go = Promise.withResolvers<undefined>();
    const late = storeOver(fixture.database, {
      async beforeWrite() {
        paused.resolve(undefined);
        await go.promise;
      },
    });
    const replay = late.reserve(actor, asked, meta);
    replay.catch(() => undefined);
    await paused.promise;
    const first = await store.reserve(actor, asked, meta);
    const before = await counts(db);
    await db.server.update({
      where: { id: seeded.serverId },
      data: { sshDestinationRevision: { increment: 1 } },
    });
    await db.serverAccess.update({
      where: { id: seeded.accessId },
      data: { bindingRevision: { increment: 1 } },
    });
    try {
      go.resolve(undefined);
      assert.deepEqual(await replay, first);
      assert.deepEqual(await counts(db), before);
      await refused(store.reserve(actor, request(seeded), meta), 'destination_changed');
    } finally {
      await db.server.update({
        where: { id: seeded.serverId },
        data: { sshDestinationRevision: 1 },
      });
      await db.serverAccess.update({
        where: { id: seeded.accessId },
        data: { bindingRevision: 1 },
      });
    }
  });

  it('writes under READ COMMITTED and a local synchronous_commit of on whatever the session inherited', async () => {
    const own = await fixture.openActor(1);
    try {
      const show = async (name: string) =>
        (
          await own.client.$queryRawUnsafe<{ v: string }[]>(
            `SELECT current_setting('${name}') AS v`,
          )
        )[0]?.v;
      await own.client.$executeRaw`SET synchronous_commit TO off`;
      await own.client.$executeRaw`SET default_transaction_isolation TO 'repeatable read'`;
      assert.equal(await show('synchronous_commit'), 'off');
      assert.equal(await show('default_transaction_isolation'), 'repeatable read');
      const seen: Record<string, string | undefined> = {};
      const local = storeOver(own, {
        async beforeCommit(tx) {
          for (const name of ['synchronous_commit', 'transaction_isolation']) {
            seen[name] = (
              await tx.$queryRawUnsafe<{ v: string }[]>(`SELECT current_setting('${name}') AS v`)
            )[0]?.v;
          }
        },
      });
      await local.reserve(actor, request(seeded), meta);
      assert.equal(seen['synchronous_commit'], 'on');
      assert.equal(seen['transaction_isolation'], 'read committed');
      // Only this transaction was changed: the session keeps what it inherited.
      assert.equal(await show('synchronous_commit'), 'off');
      assert.equal(await show('default_transaction_isolation'), 'repeatable read');
    } finally {
      await own.client.$executeRaw`RESET synchronous_commit`;
      await own.client.$executeRaw`RESET default_transaction_isolation`;
      await own.close();
    }
  });

  it('refuses to write before anything is written when the connection cannot say fsync is on', async () => {
    const calls: string[] = [];
    const tx = new Proxy(
      {},
      {
        get(_target, name) {
          calls.push(String(name));
          if (name === '$executeRaw') return () => Promise.resolve(0);
          if (name === '$queryRaw') return () => Promise.resolve([{ v: 'off' }]);
          if (name === 'artifactCopyAttempt')
            return {
              findUnique: () => Promise.resolve(null),
              findFirst: () => Promise.resolve(null),
            };
          return undefined;
        },
      },
    );
    const fake = {
      client: { $transaction: (work: (tx: unknown) => unknown) => Promise.resolve(work(tx)) },
    };
    const guarded = new ArtifactCopyReservations(fake as unknown as Database, audit, {});
    await refused(guarded.reserve(actor, request(seeded), meta), 'durability_unproven');
    // Nothing but the settings was touched by the write transaction: no attempt, hold, receipt or audit call.
    for (const touched of [
      'artifactCopyHold',
      'artifactCopyReceipt',
      'auditEvent',
      'server',
      'serverAccess',
      'serverArtifact',
    ]) {
      assert.ok(!calls.includes(touched), touched);
    }
    // A connection that does say it is on writes: the same fake with another answer reaches the next step.
    const reached: string[] = [];
    const on = new Proxy(
      {},
      {
        get(_target, name) {
          reached.push(String(name));
          if (name === '$executeRaw') return () => Promise.resolve(0);
          if (name === '$queryRaw') return () => Promise.resolve([{ v: 'on' }]);
          if (name === 'artifactCopyAttempt')
            return {
              findUnique: () => Promise.resolve(null),
              findFirst: () => Promise.resolve(null),
            };
          if (name === 'artifactCopyHold') return { findFirst: () => Promise.resolve(null) };
          if (name === 'server') return { findUnique: () => Promise.resolve(null) };
          return undefined;
        },
      },
    );
    const proceeds = new ArtifactCopyReservations(
      {
        client: { $transaction: (work: (tx: unknown) => unknown) => Promise.resolve(work(on)) },
      } as unknown as Database,
      audit,
      {},
    );
    await refused(proceeds.reserve(actor, request(seeded), meta), 'server_missing');
    assert.ok(reached.includes('server'));
  });

  it('says outcome_unknown for a lost reply and for an uncertain commit, and a fresh pool then finds the original or nothing without writing', async () => {
    // A reply lost after the commit: the writer fails after the work is durable.
    const lost = request(seeded);
    await assert.rejects(
      storeOver(fixture.database, {
        afterCommit() {
          throw new Error('the reply never arrived');
        },
      }).reserve(actor, lost, meta),
      outcomeUnknown,
    );
    // A failure before the commit: nothing is durable.
    const aborted = request(seeded);
    await assert.rejects(
      storeOver(fixture.database, {
        beforeCommit() {
          throw new Error('the connection went away before COMMIT');
        },
      }).reserve(actor, aborted, meta),
      outcomeUnknown,
    );
    const fresh = await fixture.openActor(1);
    try {
      const reader = storeOver(fresh);
      const before = await footprint(fresh);
      // Recovery is by the original ID the caller kept; it needs nothing from the failed call.
      assert.equal((await reader.recover(lost.attemptId, lost))?.id, lost.attemptId);
      assert.equal(await reader.recover(aborted.attemptId, aborted), null);
      assert.deepEqual(await footprint(fresh), before, 'recovering wrote nothing');
    } finally {
      await fresh.close();
    }
    // An error of the transport itself (no answer to COMMIT) is the same uncertainty, and nothing retries it.
    let writes = 0;
    const flaky = {
      client: {
        $transaction: (work: (tx: unknown) => unknown, options?: { isolationLevel?: string }) => {
          if (options?.isolationLevel === 'RepeatableRead') {
            return Promise.resolve(
              work({ artifactCopyAttempt: { findUnique: () => Promise.resolve(null) } }),
            );
          }
          writes += 1;
          return Promise.reject(
            Object.assign(new Error('Server has closed the connection.'), { code: 'P1017' }),
          );
        },
      },
    };
    await assert.rejects(
      new StandStore(flaky as unknown as Database, audit, {}).reserve(actor, request(seeded), meta),
      outcomeUnknown,
    );
    assert.equal(writes, 1, 'the uncertain write was neither repeated nor reread by itself');
  });

  it('refuses at the database a NULL revision, a malformed version and keys that are not two', async () => {
    const before = await counts(db);
    const control = request(seeded);
    await rawInsert(fixture.database, control, {
      receipt: { seq: freshSeq(), digest: reservationBindingDigest(control) },
    });
    assert.equal((await counts(db)).attempts, before.attempts + 1);
    for (const [label, over] of [
      ['a NULL access revision', { access_revision: 'NULL' }],
      ['a zero access revision', { access_revision: '0' }],
      ['no access id for a user copy', { access_id: 'NULL' }],
      ['a system copy that names an access', { destination: "'system'" }],
      ['a version that is not one', { version: "'latest'" }],
      ['a short version', { version: "'1.0'" }],
      ['a trailing dash', { version: "'1.0.0-'" }],
      ['an empty final key', { final_key: "''" }],
      ['equal keys', {}],
    ] as const) {
      const row = request(seeded);
      const rival = label === 'equal keys' ? { ...row, witnessKey: row.finalKey } : row;
      await assert.rejects(
        rawInsert(fixture.database, rival, {
          attempt: over,
          holds: label === 'equal keys' ? [{ role: 'final', key: rival.finalKey }] : undefined,
          receipt: { seq: freshSeq(), digest: reservationBindingDigest(rival) },
        }),
        (error: unknown) => {
          assert.ok(isCheckViolation(error), `${label}: ${String(error)}`);
          return true;
        },
        label,
      );
    }
    assert.equal((await counts(db)).attempts, before.attempts + 1);
  });

  it('refuses a malformed request before it reaches the database', async () => {
    const good = request(seeded);
    const before = await counts(db);
    const bad: Partial<CopyBinding>[] = [
      { actionId: 'not-a-uuid' },
      { attemptId: 'not-a-uuid' },
      { version: '1.0' },
      { version: '01.0.0' },
      { serverId: 'not-a-uuid' },
      { sshDestinationRevision: 0 },
      { destination: 'elsewhere' as never },
      { access: null },
      { destination: 'system', access: null, expectedUid: 1000 },
      { destination: 'system', expectedUid: 0 },
      { expectedUid: -1 },
      { name: 'Bad Name' },
      { version: 'latest' },
      { file: '../escape' },
      { mode: 0o757 },
      { mode: 0 },
      { size: 0 },
      { sha256: 'xyz' },
      { namespace: 'relative' },
      { namespace: '/with\nnewline' },
      { finalKey: '' },
      { witnessKey: good.finalKey },
    ];
    for (const change of bad) {
      await refused(store.reserve(actor, { ...good, ...change }, meta), 'invalid_request');
    }
    await refused(store.recover('not-a-uuid'), 'invalid_request');
    assert.deepEqual(await counts(db), before);
  });
});

it('is not connected to the product: nothing but its own test imports the store', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const found: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (
        /\.(?:ts|js)$/u.test(entry.name) &&
        !entry.name.includes('copy-reservations') &&
        readFileSync(path, 'utf8').includes('copy-reservations')
      ) {
        found.push(path);
      }
    }
  };
  walk(root);
  assert.deepEqual(found, []);
  // The helpers only tests use carry the `.test.` infix the image build strips from dist, so they do not ship.
  for (const helper of ['copy-reservations.test.support.js', 'copy-reservations.test.child.js']) {
    assert.ok(readdirSync(root + 'artifacts').includes(helper), helper);
  }
});
