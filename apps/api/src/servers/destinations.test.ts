import 'reflect-metadata';

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import {
  AccessVerificationSchema,
  ApiErrorSchema,
  type AuditEvent,
  SecretViewSchema,
  ServerAccessSchema,
  ServerSecretDestinationListSchema,
  ServerSecretDestinationSchema,
  type ServerView,
  ServerViewSchema,
} from '@swellwright/contracts';

import {
  approveDestinations,
  auditEvents,
  type Client,
  createOwner,
  createUser,
  databaseUrl,
  found,
  type Instance,
  type Reply,
  signInAs,
  start,
  stepUpAgain,
  stop,
} from '../test-support.js';
import { FakeHost } from './ssh-test-support.js';
import { SshService } from './ssh.service.js';

const PASSPHRASE = 'a long passphrase for the vault, used in tests';
const LOGIN = 'the-login-password-for-destination-tests';
const SUDO = 'the-sudo-password-for-destination-tests';

const errorOf = (reply: Reply) => ApiErrorSchema.parse(reply.body).error;

/**
 * A stored secret goes only where a person who manages secrets approved it (ADR 0051): a server as it is now, with its
 * address, port and pinned keys. An operator may change the inventory; that never carries a credential to the machine
 * the inventory then names.
 */
describe('where a stored secret may go', { skip: !databaseUrl }, () => {
  let instance: Instance;
  let owner: Client;
  let operator: Client;
  let observer: Client;
  let ownerAuthenticator = '';
  let loginSecret = '';
  let sudoSecret = '';
  let keySecret = '';
  const hosts: FakeHost[] = [];
  let seq = 0;

  const startHost = async (sudo?: string): Promise<FakeHost> => {
    const host = await FakeHost.start({
      users: { runner: { password: LOGIN } },
      uid: 1000,
      user: 'runner',
      ...(sudo === undefined ? {} : { sudo: { password: sudo } }),
    });
    hosts.push(host);
    return host;
  };

  const server = async (id: string): Promise<ServerView> =>
    ServerViewSchema.parse((await owner.get(`/servers/${id}`)).body);

  const destinations = async (client: Client, id: string) => {
    const reply = await client.get(`/servers/${id}/secret-destinations`);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    return ServerSecretDestinationListSchema.parse(reply.body);
  };

  const approve = (client: Client, id: string, secretId: string, expectedRevision: number) =>
    client.call('PUT', `/servers/${id}/secret-destinations/${secretId}/ssh`, { expectedRevision });

  const revoke = (client: Client, id: string, secretId: string, expectedRevision: number) =>
    client.call(
      'DELETE',
      `/servers/${id}/secret-destinations/${secretId}/ssh?expectedRevision=${String(expectedRevision)}`,
    );

  /** A server that points at the host, with its key pinned and one access entry (optionally with sudo). */
  const provision = async (
    host: FakeHost,
    options: { sudo?: boolean; approve?: boolean } = {},
  ): Promise<{ id: string; accessId: string }> => {
    seq += 1;
    const created = await owner.post('/servers', {
      name: `dest-${String(seq)}`,
      address: '127.0.0.1',
      sshPort: host.port,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = ServerViewSchema.parse(created.body).id;
    const pinned = await owner.post(`/servers/${id}/host-keys`, {
      algorithm: 'ssh-ed25519',
      fingerprintSha256: host.fingerprint,
    });
    assert.equal(pinned.status, 201, JSON.stringify(pinned.body));
    const entry = await owner.post(`/servers/${id}/access`, {
      method: 'password',
      username: 'runner',
      secretId: loginSecret,
      ...(options.sudo === true ? { sudoSecretId: sudoSecret } : {}),
    });
    assert.equal(entry.status, 201, JSON.stringify(entry.body));
    if (options.approve !== false) {
      await approveDestinations(owner, id, () => stepUpAgain(instance, owner, ownerAuthenticator));
    }
    return { id, accessId: ServerAccessSchema.parse(entry.body).id };
  };

  const verify = (client: Client, id: string, accessId: string) =>
    client.post(`/servers/${id}/access/${accessId}/verify`);

  const trail = async (id: string): Promise<AuditEvent[]> =>
    (await auditEvents(instance)).filter(
      (event) => event.object?.type === 'server' && event.object.id === id,
    );

  before(async () => {
    instance = await start({
      SW_SSH_ALLOW_LOOPBACK: 'true',
      SW_SSH_CONNECT_TIMEOUT_SECONDS: '2',
      SW_SSH_COMMAND_TIMEOUT_SECONDS: '2',
      SW_SSH_RATE_LIMIT_PER_MINUTE: '600',
    });
    const { secret } = await createOwner(instance);
    ownerAuthenticator = secret;
    owner = await signInAs(instance, 'owner', secret);
    operator = await signInAs(
      instance,
      'ops',
      (await createUser(instance, 'ops', 'operator')).secret,
    );
    observer = await signInAs(
      instance,
      'viewer',
      (await createUser(instance, 'viewer', 'observer')).secret,
    );
    assert.equal((await owner.post('/vault/initialize', { passphrase: PASSPHRASE })).status, 201);
    const make = async (name: string, type: string, value: string): Promise<string> => {
      const reply = await owner.post('/secrets', { name, type, value });
      assert.equal(reply.status, 201, JSON.stringify(reply.body));
      return SecretViewSchema.parse(reply.body).id;
    };
    loginSecret = await make('dest login', 'ssh_password', LOGIN);
    sudoSecret = await make('dest sudo', 'ssh_password', SUDO);
    keySecret = await make('dest note', 'generic', 'not a credential of a server');
  });

  after(async () => {
    for (const host of hosts) {
      await host.close();
    }
    await stop(instance);
  });

  describe('an operator who points a server somewhere else', () => {
    it('gets no credential sent there: neither the login nor the sudo password', async () => {
      const real = await startHost(SUDO);
      const { id, accessId } = await provision(real, { sudo: true });
      assert.equal(
        AccessVerificationSchema.parse((await verify(operator, id, accessId)).body).ok,
        true,
      );

      // The operator's own machine, with its own key: the inventory now says the server is there.
      const theirs = await startHost(SUDO);
      const moved = await operator.call('PATCH', `/servers/${id}`, { sshPort: theirs.port });
      assert.equal(moved.status, 200, JSON.stringify(moved.body));
      const view = ServerViewSchema.parse(moved.body);
      assert.deepEqual(view.hostKeys, [], 'the keys of the old address are gone');
      assert.equal(view.sshDestinationRevision, 3);
      assert.equal(view.access[0]?.loginDestinationStatus, 'approval_required');
      assert.equal(view.access[0].sudoDestinationStatus, 'approval_required');
      assert.equal(view.access[0].lastVerifiedAt, null, 'the old check says nothing now');
      const pinned = await operator.post(`/servers/${id}/host-keys`, {
        algorithm: 'ssh-ed25519',
        fingerprintSha256: theirs.fingerprint,
      });
      assert.equal(pinned.status, 201, JSON.stringify(pinned.body));

      for (const attempt of [
        () => verify(operator, id, accessId),
        () => operator.post(`/servers/${id}/facts/refresh`),
      ]) {
        const reply = await attempt();
        assert.equal(reply.status, 409, JSON.stringify(reply.body));
        assert.equal(errorOf(reply).code, 'secret_destination_unapproved');
      }
      assert.equal(theirs.server.authAttempts.length, 0, 'not even an offer of a password');
      assert.equal(theirs.server.connections, 0);
      assert.equal(theirs.factsRuns.length, 0);

      // The operator cannot approve it either, nor can the owner without a fresh code.
      const list = await destinations(operator, id);
      const login = found(
        list.destinations.find((entry) => entry.secret.id === loginSecret),
        'the login',
      );
      assert.equal(login.state, 'stale');
      assert.equal(login.source, 'confirmed');
      const refused = await approve(operator, id, loginSecret, list.sshDestinationRevision);
      assert.equal(refused.status, 403);
      assert.equal(errorOf(refused).code, 'forbidden');
      assert.equal(theirs.server.authAttempts.length, 0);
    });

    it('refuses the sudo password on its own: a login that is approved does not carry an unapproved sudo password', async () => {
      const host = await startHost(SUDO);
      const { id, accessId } = await provision(host, { approve: false });
      const list = await destinations(owner, id);
      assert.equal(
        (await approve(owner, id, loginSecret, list.sshDestinationRevision)).status,
        200,
      );
      assert.equal(
        (
          await owner.call('PATCH', `/servers/${id}/access/${accessId}`, {
            sudoSecretId: sudoSecret,
          })
        ).status,
        200,
      );
      const entry = found((await server(id)).access[0], 'the entry');
      assert.equal(entry.loginDestinationStatus, 'approved');
      assert.equal(entry.sudoDestinationStatus, 'approval_required');
      const reply = await verify(owner, id, accessId);
      assert.equal(reply.status, 409);
      assert.equal(errorOf(reply).code, 'secret_destination_unapproved');
      assert.deepEqual(errorOf(reply).details, {
        serverId: id,
        secretId: sudoSecret,
        purpose: 'ssh',
        role: 'sudo',
        reason: 'missing',
      });
      assert.equal(host.server.authAttempts.length, 0);
      assert.equal(host.server.connections, 0);
      assert.equal(
        (
          await approve(
            owner,
            id,
            sudoSecret,
            (await destinations(owner, id)).sshDestinationRevision,
          )
        ).status,
        200,
      );
      assert.equal(
        AccessVerificationSchema.parse((await verify(owner, id, accessId)).body).ok,
        true,
      );
    });

    it('does not let an approval for one server carry the secret to another', async () => {
      const host = await startHost();
      await provision(host);
      const other = await provision(host, { approve: false });
      const reply = await verify(owner, other.id, other.accessId);
      assert.equal(reply.status, 409);
      assert.equal(errorOf(reply).code, 'secret_destination_unapproved');
      assert.equal((errorOf(reply).details as { reason: string }).reason, 'missing');
    });

    it('asks again after going back to the address it had', async () => {
      const host = await startHost();
      const { id, accessId } = await provision(host);
      const port = (await server(id)).sshPort;
      assert.equal(
        (await operator.call('PATCH', `/servers/${id}`, { sshPort: port + 1 })).status,
        200,
      );
      assert.equal((await operator.call('PATCH', `/servers/${id}`, { sshPort: port })).status, 200);
      assert.equal(
        (
          await operator.post(`/servers/${id}/host-keys`, {
            algorithm: 'ssh-ed25519',
            fingerprintSha256: host.fingerprint,
          })
        ).status,
        201,
      );
      const reply = await verify(owner, id, accessId);
      assert.equal(reply.status, 409);
      assert.equal(errorOf(reply).code, 'secret_destination_unapproved');
      assert.equal((errorOf(reply).details as { reason: string }).reason, 'stale');
      assert.equal(host.server.authAttempts.length, 0);
      assert.equal(host.server.connections, 0);
    });

    it('changes nothing about trust when only the name, the tags or the notes change', async () => {
      const host = await startHost();
      const { id, accessId } = await provision(host);
      const before = await server(id);
      assert.equal(
        (
          await operator.call('PATCH', `/servers/${id}`, {
            name: `renamed-${String(seq)}`,
            tags: ['edge'],
            notes: 'only words',
            address: before.address,
            sshPort: before.sshPort,
          })
        ).status,
        200,
      );
      const after = await server(id);
      assert.equal(after.sshDestinationRevision, before.sshDestinationRevision);
      assert.deepEqual(after.hostKeys, before.hostKeys);
      assert.equal(
        AccessVerificationSchema.parse((await verify(operator, id, accessId)).body).ok,
        true,
      );
    });

    it('asks again when a key is added or revoked at the same address, and a pin that exists already changes nothing', async () => {
      const host = await startHost();
      const { id, accessId } = await provision(host);
      const revision = (await server(id)).sshDestinationRevision;
      const again = await operator.post(`/servers/${id}/host-keys`, {
        algorithm: 'ssh-ed25519',
        fingerprintSha256: host.fingerprint,
      });
      assert.equal(again.status, 200, 'the same key again');
      assert.equal((await server(id)).sshDestinationRevision, revision);
      const other = `SHA256:${'C'.repeat(42)}Q`;
      assert.equal(
        (
          await operator.post(`/servers/${id}/host-keys`, {
            algorithm: 'ssh-ed25519',
            fingerprintSha256: other,
          })
        ).status,
        201,
      );
      const added = await server(id);
      assert.equal(added.sshDestinationRevision, revision + 1);
      assert.equal(found(added.access[0], 'entry').loginDestinationStatus, 'approval_required');
      assert.equal((await verify(owner, id, accessId)).status, 409);
      const stale = await owner.post(`/servers/${id}/host-keys`, {
        algorithm: 'ssh-ed25519',
        fingerprintSha256: `SHA256:${'D'.repeat(42)}Q`,
        expectedRevision: revision,
      });
      assert.equal(stale.status, 409, 'a pin for a revision that is gone');
      assert.equal(errorOf(stale).code, 'destination_changed');
      const key = found(
        added.hostKeys.find((entry) => entry.fingerprintSha256 === other),
        'the added key',
      );
      assert.equal(
        (await operator.call('DELETE', `/servers/${id}/host-keys/${key.id}`)).status,
        204,
      );
      assert.equal((await server(id)).sshDestinationRevision, revision + 2);
      const events = (await trail(id)).filter((e) => e.action === 'server.destination.changed');
      assert.deepEqual(
        events.slice(-2).map((e) => [e.details['reason'], e.details['revision_to']]),
        [
          ['host_keys', revision + 1],
          ['host_keys', revision + 2],
        ],
      );
    });
  });

  describe('approving and withdrawing', () => {
    it('counts only confirmed grants made stale by a revision change', async () => {
      const host = await startHost(SUDO);
      const { id } = await provision(host, { sudo: true });
      const db = instance.isolated.database.client;
      await db.serverSecretDestination.updateMany({
        where: { serverId: id, secretId: sudoSecret },
        data: { source: 'migration', approvedById: null },
      });
      assert.equal(
        (
          await operator.post(`/servers/${id}/host-keys`, {
            algorithm: 'ssh-ed25519',
            fingerprintSha256: `SHA256:${'E'.repeat(42)}Q`,
          })
        ).status,
        201,
      );
      const changed = found(
        (await trail(id)).findLast((event) => event.action === 'server.destination.changed'),
        'the revision advance',
      );
      assert.equal(changed.details['approvals_stale'], 1);
      assert.equal(host.server.connections, 0);
    });

    it('does not use an approval marked as carried over, even for the current revision', async () => {
      const host = await startHost();
      const { id, accessId } = await provision(host, { approve: false });
      const revision = (await server(id)).sshDestinationRevision;
      await instance.isolated.database.client.serverSecretDestination.create({
        data: {
          serverId: id,
          secretId: loginSecret,
          purpose: 'ssh',
          approvedRevision: revision,
          source: 'migration',
        },
      });
      assert.equal((await destinations(owner, id)).destinations[0]?.state, 'missing');
      const reply = await verify(operator, id, accessId);
      assert.equal(reply.status, 409);
      assert.equal(errorOf(reply).code, 'secret_destination_unapproved');
      assert.equal(host.server.authAttempts.length, 0);
    });

    it('refuses a new checkout when the operation has no known destination revision', async () => {
      const host = await startHost();
      const { id, accessId } = await provision(host);
      const ssh = instance.app.get(SshService);
      let called = false;
      await assert.rejects(
        ssh.withAccess({ serverId: id, accessId, expectedRevision: undefined as never }, () => {
          called = true;
          return Promise.resolve();
        }),
        { apiCode: 'destination_changed' },
      );
      assert.equal(called, false);
      assert.equal(host.server.authAttempts.length, 0);
      assert.equal(host.server.connections, 0);
    });

    it('withdraws future access without waiting for or cancelling an admitted operation', async () => {
      const host = await startHost();
      const { id, accessId } = await provision(host);
      const expectedRevision = (await server(id)).sshDestinationRevision;
      const ref = { serverId: id, accessId, expectedRevision };
      const ssh = instance.app.get(SshService);
      const entered = Promise.withResolvers<undefined>();
      const resume = Promise.withResolvers<undefined>();
      const flight = ssh.withAccess(ref, async ({ connection }) => {
        entered.resolve(undefined);
        await resume.promise;
        return (await connection.exec('id -un')).stdout.trim();
      });
      try {
        await Promise.race([entered.promise, flight]);
        const attempts = host.server.authAttempts.length;
        assert.equal((await revoke(owner, id, loginSecret, expectedRevision)).status, 204);
        await assert.rejects(
          ssh.withAccess(ref, () => Promise.resolve('unexpected')),
          {
            apiCode: 'secret_destination_unapproved',
          },
        );
        assert.equal(host.server.authAttempts.length, attempts);
        assert.equal(host.server.connections, 1);
      } finally {
        resume.resolve(undefined);
        assert.equal(await flight, 'runner');
      }
    });

    it('lists what the entries need, approves for the revision that was shown, and records it', async () => {
      const host = await startHost(SUDO);
      const { id } = await provision(host, { sudo: true, approve: false });
      const list = await destinations(observer, id);
      assert.equal(list.address, '127.0.0.1');
      assert.equal(list.sshPort, host.port);
      assert.deepEqual(
        list.hostKeys.map((key) => key.fingerprintSha256),
        [host.fingerprint],
      );
      assert.deepEqual(
        list.destinations.map((entry) => [entry.secret.name, entry.state, entry.usedBy[0]?.role]),
        [
          ['dest login', 'missing', 'login'],
          ['dest sudo', 'missing', 'sudo'],
        ],
      );

      const stale = await approve(owner, id, loginSecret, list.sshDestinationRevision - 1);
      assert.equal(stale.status, 409);
      assert.equal(errorOf(stale).code, 'destination_changed');

      const given = await approve(owner, id, loginSecret, list.sshDestinationRevision);
      assert.equal(given.status, 200, JSON.stringify(given.body));
      const view = ServerSecretDestinationSchema.parse(given.body);
      assert.equal(view.state, 'approved');
      assert.equal(view.approvedBy, 'owner');
      assert.equal(view.source, 'confirmed');
      assert.equal(view.approvedRevision, list.sshDestinationRevision);
      const again = await approve(owner, id, loginSecret, list.sshDestinationRevision);
      assert.equal(again.status, 200);
      const granted = (await trail(id)).filter((e) => e.action === 'secret.destination.granted');
      assert.equal(granted.length, 1, 'approving again records nothing');
      assert.equal(granted[0]?.details['secret_id'], loginSecret);
      assert.equal(granted[0].actor?.name, 'owner');
    });

    it('refuses a server without a pinned key, a secret of another kind, and an unknown secret', async () => {
      const created = await owner.post('/servers', { name: 'no-key', address: '127.0.0.1' });
      const id = ServerViewSchema.parse(created.body).id;
      const unpinned = await approve(owner, id, loginSecret, 1);
      assert.equal(unpinned.status, 409);
      assert.equal(errorOf(unpinned).code, 'host_key_not_pinned');

      const host = await startHost();
      const pinned = await provision(host, { approve: false });
      const revision = (await destinations(owner, pinned.id)).sshDestinationRevision;
      assert.equal((await approve(owner, pinned.id, keySecret, revision)).status, 400);
      assert.equal(
        (await approve(owner, pinned.id, '0192a3b4-c5d6-7e8f-9a0b-1c2d3e4f5a6b', revision)).status,
        404,
      );
    });

    it('needs a fresh second factor, and a session', async () => {
      const host = await startHost();
      const { id } = await provision(host, { approve: false });
      const revision = (await destinations(owner, id)).sshDestinationRevision;
      await instance.isolated.database.client.session.updateMany({
        data: { elevatedUntil: new Date(Date.now() - 1000) },
      });
      const lapsed = await approve(owner, id, loginSecret, revision);
      assert.equal(lapsed.status, 403);
      assert.equal(errorOf(lapsed).code, 'step_up_required');
      const removed = await revoke(owner, id, loginSecret, revision);
      assert.equal(errorOf(removed).code, 'step_up_required');
      await stepUpAgain(instance, owner, ownerAuthenticator);
      assert.equal((await approve(owner, id, loginSecret, revision)).status, 200);
    });

    it('withdraws only the approval that was shown, and nothing is sent after it', async () => {
      const host = await startHost();
      const { id, accessId } = await provision(host);
      const list = await destinations(owner, id);
      const shown = found(
        list.destinations.find((entry) => entry.secret.id === loginSecret),
        'the approval',
      );
      const wrong = await revoke(owner, id, loginSecret, (shown.approvedRevision ?? 0) + 5);
      assert.equal(wrong.status, 409);
      assert.equal(errorOf(wrong).code, 'destination_changed');
      assert.equal((await revoke(owner, id, loginSecret, shown.approvedRevision ?? 0)).status, 204);
      assert.equal((await revoke(owner, id, loginSecret, 1)).status, 204, 'nothing there: fine');
      const attempts = host.server.authAttempts.length;
      const reply = await verify(owner, id, accessId);
      assert.equal(reply.status, 409);
      assert.equal(errorOf(reply).code, 'secret_destination_unapproved');
      assert.equal(host.server.authAttempts.length, attempts);
      const revoked = (await trail(id)).filter((e) => e.action === 'secret.destination.revoked');
      assert.equal(revoked.length, 1);
      const refusals = (await auditEvents(instance)).filter(
        (e) => e.action === 'secret.use_refused' && e.object?.id === loginSecret,
      );
      assert.ok(
        refusals.some((e) => e.details['reason'] === 'destination_missing'),
        'the refused use is recorded',
      );
    });

    it('goes with the server when it is deleted', async () => {
      const host = await startHost();
      const { id } = await provision(host);
      assert.equal((await owner.call('DELETE', `/servers/${id}`)).status, 204);
      const left = await instance.isolated.database.client.serverSecretDestination.count({
        where: { serverId: id },
      });
      assert.equal(left, 0);
    });
  });
});
