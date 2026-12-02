import assert from 'node:assert/strict';
import { it } from 'node:test';
import { NotFoundException } from '@nestjs/common';
import type { Database } from '@swellwright/db';

import type { AuditService } from '../audit/audit.service.js';
import { ServersService } from './servers.service.js';
import type { SshService } from './ssh.service.js';

/**
 * Contract of the transaction envelope only: `connectionInfo` must read the server row and its projected relations
 * inside one explicit RepeatableRead transaction. This inert fake records how the client was used; it does not run
 * a database and does not prove the isolation behaviour of PostgreSQL.
 */
function fixture(row: object | null) {
  const calls: { outer: string[]; tx: unknown[]; options: unknown[] } = {
    outer: [],
    tx: [],
    options: [],
  };
  const tx = {
    server: {
      findUnique: (args: unknown) => {
        calls.tx.push(args);
        return Promise.resolve(row);
      },
    },
  };
  const client = {
    server: {
      findUnique: () => {
        calls.outer.push('server.findUnique');
        return Promise.resolve(row);
      },
    },
    $transaction: <T>(work: (inner: typeof tx) => Promise<T>, options?: unknown): Promise<T> => {
      calls.options.push(options);
      return work(tx);
    },
  };
  const service = new ServersService(
    { client } as unknown as Database,
    {} as unknown as AuditService,
    {} as unknown as SshService,
    Date.now,
  );
  return { calls, service };
}

const serverRow = {
  id: 'server',
  name: 'node',
  sshDestinationRevision: 8,
  address: '192.0.2.10',
  sshPort: 22,
  hostKeys: [
    { fingerprintSha256: 'SHA256:a', algorithm: 'ssh-ed25519' },
    { fingerprintSha256: 'SHA256:b', algorithm: 'ssh-ed25519' },
    { fingerprintSha256: 'SHA256:c', algorithm: 'ecdsa-sha2-nistp256' },
  ],
  access: [
    {
      id: 'access',
      method: 'password',
      username: 'operator',
      secretId: 'login',
      sudoSecretId: null,
      bindingRevision: 4,
      priority: 1,
    },
  ],
};

it('connectionInfo reads the server and its relations in one explicit RepeatableRead transaction', async () => {
  const f = fixture(serverRow);
  const info = await f.service.connectionInfo('server');
  assert.deepEqual(f.calls.options, [{ isolationLevel: 'RepeatableRead' }]);
  assert.deepEqual(f.calls.outer, [], 'no read may bypass the transaction');
  assert.equal(f.calls.tx.length, 1);
  assert.deepEqual(f.calls.tx[0], {
    where: { id: 'server' },
    include: {
      hostKeys: { orderBy: [{ acceptedAt: 'asc' }, { id: 'asc' }] },
      access: { orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }] },
    },
  });
  assert.deepEqual(info, {
    id: 'server',
    name: 'node',
    revision: 8,
    address: '192.0.2.10',
    port: 22,
    fingerprints: ['SHA256:a', 'SHA256:b', 'SHA256:c'],
    hostKeyTypes: ['ssh-ed25519', 'ecdsa-sha2-nistp256'],
    access: [
      {
        id: 'access',
        method: 'password',
        username: 'operator',
        secretId: 'login',
        sudoSecretId: null,
        bindingRevision: 4,
        priority: 1,
      },
    ],
  });
});

it('connectionInfo still answers 404 for a missing server, from inside the transaction', async () => {
  const f = fixture(null);
  await assert.rejects(f.service.connectionInfo('missing'), NotFoundException);
  assert.deepEqual(f.calls.options, [{ isolationLevel: 'RepeatableRead' }]);
  assert.deepEqual(f.calls.outer, []);
});
