// The strict audit of an M4a record, as the records' unit takes it from an auditor (ADR 0057, slice 4a): whatever the
// auditor is, the number it answers with is taken only for the one event it appended just now, under the chain's lock,
// of the fact's object and a success. Without a database: the transaction is a fake that answers what the chain holds.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { StoreError, type M4aAuditFact } from '@swellwright/engine';
import type { Prisma } from '@swellwright/db';

import { AUDIT_LOCK_KEY } from '../audit/audit.service.js';
import { prismaM4aUnit, type PrismaM4aAuditor } from './prisma-m4a-store.js';

interface Row {
  readonly seq: bigint;
  readonly outcome: 'success' | 'failure';
  readonly objectType: string | null;
  readonly objectId: string | null;
}

const OBJECT = { type: 'm4a_cancel', id: '0193f5a0-7b3c-7000-8000-0000000000f1' } as const;
const FACT = { kind: 'cancel', object: OBJECT } as unknown as M4aAuditFact;

/** A transaction over an audit chain of `rows`, which writes down what it was asked, in order. */
function chain(rows: Row[]) {
  const calls: string[] = [];
  const tx = {
    $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push(`${strings.join('?')} [${values.map(String).join(', ')}]`);
      return Promise.resolve(1);
    },
    auditEvent: {
      aggregate: () => {
        calls.push('max');
        const last = rows.at(-1);
        return Promise.resolve({ _max: { seq: last?.seq ?? null } });
      },
      findFirst: () => {
        calls.push('last');
        return Promise.resolve(rows.at(-1) ?? null);
      },
    },
  } as unknown as Prisma.TransactionClient;
  return { tx, calls };
}

const event = (seq: bigint, over: Partial<Row> = {}): Row => ({
  seq,
  outcome: 'success',
  objectType: OBJECT.type,
  objectId: OBJECT.id,
  ...over,
});

const auditOf = (rows: Row[], auditor: (rows: Row[]) => Promise<bigint>) => {
  const { tx, calls } = chain(rows);
  const audit: PrismaM4aAuditor = () => auditor(rows);
  const unit = prismaM4aUnit(tx, audit, () => 0);
  return { result: unit.audit(FACT), calls };
};

describe('the strict audit the M4a records take from an auditor', () => {
  it('takes the number of the one event the auditor appended, after the chain’s lock', async () => {
    const { result, calls } = auditOf([event(1n), event(2n)], (rows) => {
      rows.push(event(3n));
      return Promise.resolve(3n);
    });
    assert.equal(await result, 3);
    assert.match(
      calls[0] ?? '',
      new RegExp(`pg_advisory_xact_lock\\(\\?\\) \\[${String(AUDIT_LOCK_KEY)}\\]`),
    );
    assert.deepEqual(calls.slice(1), ['max', 'last']);
  });

  it('commits nothing on a number that names no event it wrote', async () => {
    const forged: ((rows: Row[]) => Promise<bigint>)[] = [
      // Wrote nothing, and answers with the last number of the chain, or one ahead of it.
      () => Promise.resolve(2n),
      () => Promise.resolve(3n),
      // Wrote one, and answers with an older one.
      (rows) => {
        rows.push(event(3n));
        return Promise.resolve(2n);
      },
      // Wrote two.
      (rows) => {
        rows.push(event(3n), event(4n));
        return Promise.resolve(4n);
      },
      // Wrote one of another object, or a failure.
      (rows) => {
        rows.push(event(3n, { objectId: '0193f5a0-7b3c-7000-8000-0000000000f2' }));
        return Promise.resolve(3n);
      },
      (rows) => {
        rows.push(event(3n, { objectType: 'm4a_attempt' }));
        return Promise.resolve(3n);
      },
      (rows) => {
        rows.push(event(3n, { outcome: 'failure' }));
        return Promise.resolve(3n);
      },
    ];
    for (const [index, auditor] of forged.entries()) {
      const { result } = auditOf([event(1n), event(2n)], auditor);
      await assert.rejects(result, StoreError, String(index));
    }
  });
});
