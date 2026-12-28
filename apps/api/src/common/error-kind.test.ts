import 'reflect-metadata';

import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

import type { Logger } from '@nestjs/common';
import type { Database } from '@swellwright/db';

import { AuditService } from '../audit/audit.service.js';
import { errorKind } from './error-kind.js';

// A marker of what a driver's text could carry; not shaped as an address, so nothing reads it as a host.
const SECRET = 'user=admin password=hunter2 dbname=swellwright';

/** An error as a database driver makes one: its message names the connection, and it has a Prisma code. */
class PrismaClientKnownRequestError extends Error {
  readonly code = 'P1001';
}

describe('what the server log keeps of an unexpected error', () => {
  it('is the class of the error and its Prisma code, each only in its own form', () => {
    assert.equal(
      errorKind(new PrismaClientKnownRequestError(`could not connect: ${SECRET}`)),
      'PrismaClientKnownRequestError P1001',
    );
    assert.equal(errorKind(new Error(SECRET)), 'Error');
    class Weird extends Error {}
    Object.defineProperty(Weird, 'name', { value: `Weird ${SECRET}` });
    assert.equal(errorKind(Object.assign(new Weird(SECRET), { code: SECRET })), 'Error');
    assert.equal(errorKind(SECRET), 'unknown');
    assert.equal(errorKind({ message: SECRET, code: 'P1001' }), 'unknown');
  });

  it('is all an audit note that could not be recorded logs: never the message of the driver', async () => {
    const database = {
      client: {
        $transaction: () =>
          Promise.reject(new PrismaClientKnownRequestError(`connection to ${SECRET} was reset`)),
      },
    } as unknown as Database;
    const audit = new AuditService(database);
    const logger = (audit as unknown as { readonly logger: Logger }).logger;
    const logged: unknown[] = [];
    const error = mock.method(logger, 'error', (...args: unknown[]) => {
      logged.push(args);
    });
    try {
      // Swallowed: a failing audit store does not turn a refusal into a 500.
      await audit.note({
        action: 'auth.login.failed',
        outcome: 'failure',
        meta: { ip: undefined, requestId: 'trace.audit' },
      });
    } finally {
      error.mock.restore();
    }
    assert.deepEqual(logged, [
      ['could not record auth.login.failed (PrismaClientKnownRequestError P1001)'],
    ]);
    assert.ok(!JSON.stringify(logged).includes('hunter2'));
  });
});
