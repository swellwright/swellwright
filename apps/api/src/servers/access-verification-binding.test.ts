import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { Database } from '@swellwright/db';

import type { AuditService } from '../audit/audit.service.js';
import { loadConfig } from '../config.js';
import { ServerSshService } from './server-ssh.service.js';
import { ServersService } from './servers.service.js';
import type { SshService, SshSession } from './ssh.service.js';

const actor = { id: 'operator', name: 'operator' };
const meta = { ip: undefined, requestId: undefined, userAgent: undefined };

function inventory() {
  const row = {
    id: 'access',
    serverId: 'server',
    method: 'password',
    username: 'old-user',
    secretId: 'login',
    sudoSecretId: null,
    priority: 1,
    bindingRevision: 4,
    lastVerifiedAt: new Date() as Date | null,
    lastVerifyOk: true as boolean | null,
    createdAt: new Date(),
    updatedAt: new Date(),
    secret: { id: 'login', name: 'test reference', type: 'ssh_password', expiresAt: null },
    sudoSecret: null,
    server: { sshDestinationRevision: 8, secretDestinations: [] },
  };
  const auditEvents: { action: string; outcome: string; details: Record<string, unknown> }[] = [];
  const client = {
    $executeRaw: () => 1,
    $transaction<T>(work: (tx: object) => T): T {
      return work(this);
    },
    secret: { findMany: () => [row.secret] },
    serverAccess: {
      findFirst: () => ({ ...row }),
      findFirstOrThrow: () => ({ ...row }),
      update: ({ data }: { data: Record<string, unknown> }) => {
        const { bindingRevision, ...rest } = data;
        if (bindingRevision !== undefined) row.bindingRevision += 1;
        Object.assign(row, rest);
        return row;
      },
      updateMany: ({
        where,
        data,
      }: {
        where: { bindingRevision?: number };
        data: Partial<typeof row>;
      }) => {
        if (where.bindingRevision !== undefined && where.bindingRevision !== row.bindingRevision) {
          return { count: 0 };
        }
        Object.assign(row, data);
        return { count: 1 };
      },
    },
  };
  const db = { client } as unknown as Database;
  const audit = {
    record: (event: (typeof auditEvents)[number]) => auditEvents.push(event),
  } as unknown as AuditService;
  const ssh = {
    withAccess: () => assert.fail('editing inventory must not connect'),
  } as unknown as SshService;
  const service = new ServersService(db, audit, ssh, Date.now);
  return { row, auditEvents, db, audit, service };
}

it('only access binding changes clear the saved verification', async () => {
  const f = inventory();
  const previous = f.row.lastVerifiedAt;
  await f.service.updateAccess(actor, 'server', 'access', { priority: 2 }, meta);
  assert.equal(f.row.bindingRevision, 4);
  assert.equal(f.row.lastVerifiedAt, previous);
  assert.equal(f.row.lastVerifyOk, true);
  await f.service.updateAccess(actor, 'server', 'access', { username: 'new-user' }, meta);
  assert.equal(f.row.bindingRevision, 5);
  assert.equal(f.row.lastVerifiedAt, null);
  assert.equal(f.row.lastVerifyOk, null);
});

it('binds admission to the reviewed access revision and audits but does not attach an old probe result', async () => {
  const f = inventory();
  const admitted = Promise.withResolvers<object>();
  const release = Promise.withResolvers<undefined>();
  f.row.lastVerifiedAt = null;
  const connection = {
    exec: (command: string) => ({ code: 0, stdout: command === 'id -un' ? 'old-user' : '0' }),
  } as unknown as SshSession['connection'];
  const ssh = {
    async withAccess(
      binding: object,
      work: (session: Pick<SshSession, 'connection'>) => Promise<unknown>,
    ) {
      admitted.resolve(binding);
      await release.promise;
      return work({ connection });
    },
  } as unknown as SshService;
  const servers = {
    connectionInfo: () => ({ revision: 8, access: [{ id: 'access', bindingRevision: 4 }] }),
  } as unknown as ServersService;
  const service = new ServerSshService(
    loadConfig({ NODE_ENV: 'test' }, 'fixture'),
    f.db,
    f.audit,
    servers,
    ssh,
  );
  const pending = service.verify(actor, 'server', 'access', meta);
  const binding = await admitted.promise;
  f.row.bindingRevision = 5;
  release.resolve(undefined);
  await assert.rejects(pending, { apiCode: 'destination_changed' });
  assert.deepEqual(binding, {
    serverId: 'server',
    accessId: 'access',
    expectedRevision: 8,
    expectedAccessRevision: 4,
  });
  assert.equal(f.row.lastVerifiedAt, null);
  const event = f.auditEvents.at(0);
  assert.ok(event);
  assert.equal(event.action, 'server.access.verified');
  assert.equal(event.details['binding_revision'], 4);
  assert.equal(event.details['current'], false);
  assert.equal(event.details['ok'], true, 'the old attempt did succeed');
});
