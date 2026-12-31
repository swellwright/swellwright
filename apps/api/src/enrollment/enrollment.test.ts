import 'reflect-metadata';

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer as createTcpServer, type Server as TcpServer, connect } from 'node:net';
import { after, before, describe, it, mock } from 'node:test';

import {
  type AuditEvent,
  CreatedTokenSchema,
  EnrollmentReportSchema,
  EnrollmentStateSchema,
  HostKeyConfirmationSchema,
  SecretViewSchema,
  ServerAccessSchema,
  ServerViewSchema,
} from '@swellwright/contracts';
import {
  ENROLLMENT_PROBE_MARKER,
  SshConnectError,
  SshExecError,
  SshTimeoutError,
} from '@swellwright/ssh';
import {
  type ExecHandler,
  generateTestKeyPair,
  publicKeyFingerprint,
  TestSshServer,
} from '@swellwright/ssh/test-support';

import { AuditService } from '../audit/audit.service.js';
import { sshException, sshProblem, SshService } from '../servers/ssh.service.js';
import {
  approveDestinations,
  auditEvents,
  Client,
  createOwner,
  databaseUrl,
  errorCode,
  type Instance,
  joinFixture,
  overlapSkip,
  signInAs,
  start,
  stepUpAgain,
  stop,
} from '../test-support.js';

const PASSPHRASE = 'a long passphrase for the vault, used in tests';
const LOGIN = 'the-enrollment-password-for-tests';
const OTHER = 'not-the-password-of-anybody';

/** What a clean Ubuntu 24.04 server with nothing on it prints (the clock is the one of the test). */
const answer = (changes: Readonly<Record<string, string | null>> = {}): string => {
  const base: [string, string][] = [
    ['uid', '0'],
    ['systemd', 'yes'],
    ['os_id', 'ubuntu'],
    ['os_version', '24.04'],
    ['arch', 'x86_64'],
    ['kernel', '6.8.0-45-generic'],
    ['apt', 'yes'],
    ['mem_mb', '1987'],
    ['cpus', '1'],
    ['disk_free_mb', '12000'],
    ['curl', 'yes'],
    ['net_docker', '200'],
    ['net_nginx', '200'],
    ['net_haproxy', '200'],
    ['ntp', 'yes'],
    ['clock', String(Math.floor(Date.now() / 1000))],
    ['ss', 'yes'],
    ['docker_cmd', 'no'],
    ['docker_active', 'inactive'],
    ['docker_load', 'not-found'],
    ['docker_enabled', 'not-found'],
    ['docker_dir', 'no'],
    ['docker_held', 'no'],
    ['docker_start', 'none'],
    ['svc', 'nginx no inactive'],
    ['svc', 'haproxy no inactive'],
    ['svc', 'fail2ban no inactive'],
    ['svc', 'ufw no inactive'],
    ['ufw_enabled', 'no'],
    ['p_state', 'no'],
    ['p_undo', 'no'],
    ['p_uninstalling', 'no'],
    ['p_receipt', 'no'],
    ['p_conf', 'no'],
    ['p_journal', 'no'],
    ['p_ssh_rollback', 'no'],
    ['p_node_compose', 'no'],
    ['p_node_phase', 'no'],
    ['p_api_acl', 'no'],
    ['p_acl_unit', 'no'],
    ['p_node_unit', 'no'],
    ['p_node_run', 'no'],
    ['lock_file', 'no'],
    ['installer_lock', 'no'],
    ['dpkg', 'clean'],
    ['apt_busy', 'no'],
    ['reboot', 'no'],
    ['python', 'yes 3.12.3'],
    ['shell', '/bin/bash'],
    ['sshd_hooks', 'no'],
    ['sshrc', 'no'],
    ['bashrc', 'stock'],
  ];
  const lines = ['SWPF 1'];
  const done = new Set<string>();
  for (const [key, value] of base) {
    const change = changes[key];
    if (change === null) continue;
    if (change !== undefined) {
      if (!done.has(key)) lines.push(`F ${key} ${change}`);
      done.add(key);
    } else {
      lines.push(`F ${key} ${value}`);
    }
  }
  lines.push('END');
  return `${lines.join('\n')}\n`;
};

interface Probe {
  /** What the server prints for the check. */
  text: string;
  /** Held back until this resolves. */
  gate?: Promise<void>;
  exit?: number;
}

class Host {
  readonly started: Promise<void>;
  private release: () => void = () => undefined;
  runs = 0;
  probe: Probe = { text: answer() };

  private constructor(readonly server: TestSshServer) {
    this.started = new Promise<void>((resolve) => {
      this.release = resolve;
    });
  }

  static async start(
    options: { password?: string; hostKey?: ReturnType<typeof generateTestKeyPair> } = {},
  ): Promise<Host> {
    const holder: { host?: Host } = {};
    const exec: ExecHandler = (channel, request) => {
      const say = (): void => {
        const probe = holder.host?.probe;
        if (!probe) return;
        channel.write(probe.text);
        channel.exit(probe.exit ?? 0);
        channel.end();
      };
      if (!request.command.includes(ENROLLMENT_PROBE_MARKER)) {
        channel.stderr.write('unexpected command');
        channel.exit(127);
        channel.end();
        return;
      }
      if (holder.host) holder.host.runs += 1;
      holder.host?.release();
      const gate = holder.host?.probe.gate;
      if (gate) void gate.then(say);
      else say();
    };
    const server = await TestSshServer.start({
      users: { root: { password: options.password ?? LOGIN } },
      exec,
      ...(options.hostKey === undefined ? {} : { hostKey: options.hostKey }),
    });
    holder.host = new Host(server);
    return holder.host;
  }

  get port(): number {
    return this.server.port;
  }
  get fingerprint(): string {
    return this.server.hostKeyFingerprint;
  }
  get passwordAttempts(): number {
    return this.server.authAttempts.filter((attempt) => attempt.method === 'password').length;
  }
  close(): Promise<void> {
    return this.server.close();
  }
}

/** A TCP forwarder whose target can change: the same address and port that show another host key later. */
async function forwarder(
  target: () => number,
): Promise<{ port: number; server: TcpServer; sockets: Set<import('node:net').Socket> }> {
  const sockets = new Set<import('node:net').Socket>();
  const server = createTcpServer((incoming) => {
    const outgoing = connect(target(), '127.0.0.1');
    sockets.add(incoming);
    sockets.add(outgoing);
    incoming.pipe(outgoing);
    outgoing.pipe(incoming);
    const drop = (): void => {
      incoming.destroy();
      outgoing.destroy();
    };
    incoming.on('error', drop);
    outgoing.on('error', drop);
    incoming.on('close', drop);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return { port: address.port, server, sockets };
}

const tracedActions = async (instance: Instance, serverId: string): Promise<string[]> =>
  (await auditEvents(instance))
    .filter(
      (event: AuditEvent) =>
        event.object?.type === 'server' &&
        event.object.id === serverId &&
        event.action.startsWith('enrollment.'),
    )
    .map((event) => event.action);

describe('enrolling a clean server: the key and one read-only look', { skip: !databaseUrl }, () => {
  let instance: Instance;
  let owner: Client;
  let authenticator = '';
  let loginSecret = '';
  let wrongSecret = '';
  const hosts: Host[] = [];
  const closers: (() => Promise<void>)[] = [];

  const makeSecret = async (name: string, value: string): Promise<string> => {
    const reply = await owner.post('/secrets', { name, type: 'ssh_password', value });
    assert.equal(reply.status, 201, JSON.stringify(reply.body));
    return SecretViewSchema.parse(reply.body).id;
  };

  const startHost = async (options?: Parameters<typeof Host.start>[0]): Promise<Host> => {
    const host = await Host.start(options);
    hosts.push(host);
    return host;
  };

  const createServer = async (name: string, port: number) => {
    const reply = await owner.post('/servers', { name, address: '127.0.0.1', sshPort: port });
    assert.equal(reply.status, 201, JSON.stringify(reply.body));
    return ServerViewSchema.parse(reply.body);
  };

  const state = async (serverId: string) => {
    const reply = await owner.get(`/servers/${serverId}/enrollment`);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    return EnrollmentStateSchema.parse(reply.body);
  };

  const confirm = (serverId: string, body: Record<string, unknown>) =>
    owner.post(`/servers/${serverId}/enrollment/confirm-host-key`, body);

  const addAccess = async (serverId: string, secretId: string): Promise<string> => {
    const reply = await owner.post(`/servers/${serverId}/access`, {
      method: 'password',
      username: 'root',
      secretId,
    });
    assert.equal(reply.status, 201, JSON.stringify(reply.body));
    return ServerAccessSchema.parse(reply.body).id;
  };

  const approve = (serverId: string): Promise<number> =>
    approveDestinations(owner, serverId, () => stepUpAgain(instance, owner, authenticator));

  /** A server at a host with its key confirmed, a root password entry and the approval of the secret. */
  const prepare = async (
    name: string,
    host: { port: number; fingerprint: string },
    options: { approved?: boolean; secretId?: string } = {},
  ) => {
    const server = await createServer(name, host.port);
    const before = await state(server.id);
    assert.equal(before.hostKeyConfirmation, null);
    const confirmed = await confirm(server.id, {
      fingerprintSha256: host.fingerprint,
      expectedRevision: before.destinationRevision,
    });
    assert.equal(confirmed.status, 201, JSON.stringify(confirmed.body));
    const accessId = await addAccess(server.id, options.secretId ?? loginSecret);
    if (options.approved !== false) await approve(server.id);
    const after = await state(server.id);
    return { server, accessId, revision: after.destinationRevision };
  };

  const preflight = async (
    serverId: string,
    body: { accessId: string; expectedRevision: number; requestId?: string },
    client: Client = owner,
  ) => {
    await stepUpAgain(instance, owner, authenticator);
    return client.post(`/servers/${serverId}/enrollment/preflight`, {
      requestId: randomUUID(),
      ...body,
    });
  };

  before(async () => {
    instance = await start({
      SW_SSH_ALLOW_LOOPBACK: 'true',
      SW_SSH_CONNECT_TIMEOUT_SECONDS: '5',
      SW_SSH_COMMAND_TIMEOUT_SECONDS: '5',
      SW_SSH_RATE_LIMIT_PER_MINUTE: '600',
    });
    const created = await createOwner(instance);
    authenticator = created.secret;
    owner = await signInAs(instance, 'owner', authenticator);
    assert.equal((await owner.post('/vault/initialize', { passphrase: PASSPHRASE })).status, 201);
    loginSecret = await makeSecret('enrollment login', LOGIN);
    wrongSecret = await makeSecret('enrollment wrong', OTHER);
  });

  after(async () => {
    for (const closer of closers) await closer();
    for (const host of hosts) await host.close();
    await stop(instance);
  });

  describe('the whole path', () => {
    it('confirms the key, then makes one login and reads the server, with the record of both', async () => {
      const host = await startHost();
      const server = await createServer('flow', host.port);
      const first = await state(server.id);
      assert.equal(first.hostKeyConfirmation, null);
      assert.equal(first.lastAttempt, null);

      const confirmed = await confirm(server.id, {
        fingerprintSha256: host.fingerprint,
        expectedRevision: first.destinationRevision,
      });
      assert.equal(confirmed.status, 201, JSON.stringify(confirmed.body));
      const confirmation = HostKeyConfirmationSchema.parse(confirmed.body);
      assert.equal(confirmation.confirmedBy, 'owner');
      assert.equal(confirmation.pinned.created, true);
      assert.equal(confirmation.destinationRevision, first.destinationRevision + 1);
      assert.equal(host.server.authAttempts.length, 0, 'a confirmation sends no credential');

      const again = await confirm(server.id, {
        fingerprintSha256: host.fingerprint,
        expectedRevision: confirmation.destinationRevision,
      });
      assert.equal(again.status, 200, 'the same person confirming the same key twice');
      assert.equal(HostKeyConfirmationSchema.parse(again.body).created, false);

      const accessId = await addAccess(server.id, loginSecret);
      const afterAccess = await state(server.id);
      assert.equal(afterAccess.accessCandidates[0]?.eligible, true);
      assert.equal(afterAccess.accessCandidates[0].approved, false, 'no approval was given yet');
      assert.equal(afterAccess.hostKeyConfirmation?.fingerprintSha256, host.fingerprint);

      // Without the approval of ADR 0051 the password is never sent.
      const unapproved = await preflight(server.id, {
        accessId,
        expectedRevision: afterAccess.destinationRevision,
      });
      assert.equal(unapproved.status, 409, JSON.stringify(unapproved.body));
      assert.equal(errorCode(unapproved), 'secret_destination_unapproved');
      assert.equal(host.server.authAttempts.length, 0);
      const connectionsBefore = host.server.connections;

      await approve(server.id);
      const requestId = randomUUID();
      const reply = await preflight(server.id, {
        accessId,
        expectedRevision: afterAccess.destinationRevision,
        requestId,
      });
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
      const report = EnrollmentReportSchema.parse(reply.body);
      assert.equal(report.outcome, 'checked');
      assert.equal(report.verdict, 'ready');
      assert.equal(report.os?.profile, 'ubuntu_24_04');
      assert.equal(report.fingerprintSha256, host.fingerprint);
      assert.equal(host.passwordAttempts, 1, 'exactly one password attempt');
      assert.equal(host.runs, 1);
      assert.equal(host.server.connections, connectionsBefore + 1, 'one connection for the login');
      assert.ok(!JSON.stringify(reply.body).includes(LOGIN), 'the answer never has the password');

      // A repeat of the request never logs in again.
      const repeated = await owner.post(`/servers/${server.id}/enrollment/preflight`, {
        requestId,
        accessId,
        expectedRevision: afterAccess.destinationRevision,
      });
      assert.equal(repeated.status, 200, JSON.stringify(repeated.body));
      assert.deepEqual(EnrollmentReportSchema.parse(repeated.body), report);
      assert.equal(host.passwordAttempts, 1);
      assert.equal(host.runs, 1);

      const mismatch = await owner.post(`/servers/${server.id}/enrollment/preflight`, {
        requestId,
        accessId: randomUUID(),
        expectedRevision: afterAccess.destinationRevision,
      });
      assert.equal(errorCode(mismatch), 'enrollment_request_mismatch');

      const finished = await state(server.id);
      assert.equal(finished.lastAttempt?.state, 'checked');
      assert.deepEqual(finished.lastReport, report);

      assert.deepEqual(await tracedActions(instance, server.id), [
        'enrollment.host_key.confirmed',
        'enrollment.preflight.intended',
        'enrollment.preflight.finished',
        'enrollment.preflight.intended',
        'enrollment.preflight.finished',
      ]);
      const events = JSON.stringify(await auditEvents(instance));
      assert.ok(!events.includes(LOGIN), 'no audit record has the password');
    });
  });

  describe('what is refused before anything is sent', () => {
    it('does not accept an API token for the confirmation or for the check', async () => {
      const host = await startHost();
      const made = await prepare('token', host);
      await stepUpAgain(instance, owner, authenticator);
      const minted = await owner.post('/tokens', {
        name: 'enrollment',
        // `servers:exec` needs a fresh second factor, so a token cannot carry it at all.
        permissions: ['servers:read', 'servers:write'],
      });
      assert.equal(minted.status, 201, JSON.stringify(minted.body));
      const bearer = { authorization: `Bearer ${CreatedTokenSchema.parse(minted.body).token}` };
      const bare = new Client(instance.base);
      const connections = host.server.connections;
      const confirmed = await bare.post(
        `/servers/${made.server.id}/enrollment/confirm-host-key`,
        { fingerprintSha256: host.fingerprint, expectedRevision: made.revision },
        bearer,
      );
      assert.ok(confirmed.status === 401 || confirmed.status === 403, String(confirmed.status));
      const checked = await bare.post(
        `/servers/${made.server.id}/enrollment/preflight`,
        { requestId: randomUUID(), accessId: made.accessId, expectedRevision: made.revision },
        bearer,
      );
      assert.ok(checked.status === 401 || checked.status === 403, String(checked.status));
      assert.equal(host.server.connections, connections);
      assert.equal(host.server.authAttempts.length, 0);
    });

    it('refuses a stale revision, a foreign access entry and an unconfirmed key, with no login', async () => {
      const host = await startHost();
      const made = await prepare('refusals', host);
      const stale = await preflight(made.server.id, {
        accessId: made.accessId,
        expectedRevision: made.revision - 1,
      });
      assert.equal(stale.status, 409, JSON.stringify(stale.body));
      assert.equal(errorCode(stale), 'destination_changed');

      const foreign = await preflight(made.server.id, {
        accessId: randomUUID(),
        expectedRevision: made.revision,
      });
      assert.equal(foreign.status, 404, JSON.stringify(foreign.body));

      // A key that was pinned the old way and never confirmed by a person.
      const other = await startHost();
      const plain = await createServer('unconfirmed', other.port);
      const accepted = await owner.post(`/servers/${plain.id}/host-keys/accept`, {
        fingerprintSha256: other.fingerprint,
      });
      assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
      const accessId = await addAccess(plain.id, loginSecret);
      await approve(plain.id);
      const revision = (await state(plain.id)).destinationRevision;
      const unconfirmed = await preflight(plain.id, { accessId, expectedRevision: revision });
      assert.equal(errorCode(unconfirmed), 'enrollment_host_key_unconfirmed');

      assert.equal(host.server.authAttempts.length, 0);
      assert.equal(other.server.authAttempts.length, 0);
    });

    it('refuses an entry that is not a root login with a password', async () => {
      const host = await startHost();
      const server = await createServer('not-root', host.port);
      const current = await state(server.id);
      await confirm(server.id, {
        fingerprintSha256: host.fingerprint,
        expectedRevision: current.destinationRevision,
      });
      const reply = await owner.post(`/servers/${server.id}/access`, {
        method: 'password',
        username: 'deploy',
        secretId: loginSecret,
      });
      assert.equal(reply.status, 201, JSON.stringify(reply.body));
      const accessId = ServerAccessSchema.parse(reply.body).id;
      await approve(server.id);
      const revision = (await state(server.id)).destinationRevision;
      const refused = await preflight(server.id, { accessId, expectedRevision: revision });
      assert.equal(errorCode(refused), 'enrollment_access_unsupported');
      assert.equal(host.server.authAttempts.length, 0);
    });

    it('refuses while the vault is sealed, records the refusal, and sends nothing', async () => {
      const host = await startHost();
      const made = await prepare('sealed', host);
      await stepUpAgain(instance, owner, authenticator);
      assert.equal((await owner.post('/vault/seal')).status, 200);
      const requestId = randomUUID();
      const sealed = await preflight(made.server.id, {
        accessId: made.accessId,
        expectedRevision: made.revision,
        requestId,
      });
      assert.equal(sealed.status, 423, JSON.stringify(sealed.body));
      assert.equal(errorCode(sealed), 'vault_sealed');
      assert.equal(host.server.authAttempts.length, 0);
      await stepUpAgain(instance, owner, authenticator);
      assert.equal((await owner.post('/vault/unseal', { passphrase: PASSPHRASE })).status, 200);
      const current = await state(made.server.id);
      assert.equal(current.lastAttempt?.state, 'refused');
      assert.equal(current.lastAttempt.errorCode, 'vault_sealed');
      // The refused request is not a license to use the same ID again, but a new one works.
      const repeat = await owner.post(`/servers/${made.server.id}/enrollment/preflight`, {
        requestId,
        accessId: made.accessId,
        expectedRevision: made.revision,
      });
      assert.equal(errorCode(repeat), 'enrollment_request_refused');
      const fresh = await preflight(made.server.id, {
        accessId: made.accessId,
        expectedRevision: made.revision,
      });
      assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
    });
  });

  describe('the key', () => {
    it('pins nothing when the server shows another key than the one that was confirmed', async () => {
      const host = await startHost();
      const server = await createServer('mismatch', host.port);
      const current = await state(server.id);
      const wrong = publicKeyFingerprint(generateTestKeyPair().publicKey);
      const reply = await confirm(server.id, {
        fingerprintSha256: wrong,
        expectedRevision: current.destinationRevision,
      });
      assert.equal(reply.status, 409, JSON.stringify(reply.body));
      assert.equal(errorCode(reply), 'host_key_mismatch');
      const after = await state(server.id);
      assert.equal(after.hostKeyConfirmation, null);
      assert.equal(after.destinationRevision, current.destinationRevision, 'nothing was pinned');
    });

    it('says nothing of what the server or the network said when the key cannot be read', async () => {
      const host = await startHost();
      const server = await createServer('scan-fails', host.port);
      const current = await state(server.id);
      const ssh = instance.app.get(SshService);
      const original = ssh.scanHostKey.bind(ssh);
      const marker = 'REMOTE-DIAGNOSTIC-4f2c9e <b>10.9.8.7</b> /etc/shadow';
      // What the real adapter throws (`SshService.scanHostKey`): the failure of the SSH layer already turned into a
      // `CodedHttpException` with the layer's own text and details, not the original error.
      const adapted = (error: unknown): never => {
        const problem = sshProblem(error);
        assert.ok(problem, 'the layer error is one the adapter knows');
        throw sshException(problem);
      };
      ssh.scanHostKey = (): never =>
        adapted(new SshConnectError(`connect ECONNREFUSED ${marker}`, 'refused'));
      try {
        const reply = await confirm(server.id, {
          fingerprintSha256: host.fingerprint,
          expectedRevision: current.destinationRevision,
        });
        assert.equal(reply.status, 502, JSON.stringify(reply.body));
        assert.equal(errorCode(reply), 'ssh_connect_failed');
        assert.ok(!JSON.stringify(reply.body).includes('REMOTE-DIAGNOSTIC'), 'not in the answer');
        assert.ok(!JSON.stringify(reply.body).includes('10.9.8.7'));
        ssh.scanHostKey = (): never =>
          adapted(new SshTimeoutError('connect', 1000, { cause: new Error(marker) }));
        const slow = await confirm(server.id, {
          fingerprintSha256: host.fingerprint,
          expectedRevision: current.destinationRevision,
        });
        assert.equal(errorCode(slow), 'ssh_timeout');
        assert.ok(!JSON.stringify(slow.body).includes('REMOTE-DIAGNOSTIC'));
        ssh.scanHostKey = (): never => adapted(new SshExecError(`protocol error ${marker}`));
        const other = await confirm(server.id, {
          fingerprintSha256: host.fingerprint,
          expectedRevision: current.destinationRevision,
        });
        assert.equal(other.status, 502, JSON.stringify(other.body));
        assert.equal(errorCode(other), 'ssh_failed');
        assert.ok(!JSON.stringify(other.body).includes('REMOTE-DIAGNOSTIC'));
      } finally {
        ssh.scanHostKey = original;
      }
      const events = JSON.stringify(await auditEvents(instance));
      assert.ok(!events.includes('REMOTE-DIAGNOSTIC'), 'not in the audit records either');
      assert.equal((await state(server.id)).hostKeyConfirmation, null);
    });

    it('refuses a stale revision for the confirmation', async () => {
      const host = await startHost();
      const server = await createServer('stale-confirm', host.port);
      const current = await state(server.id);
      const reply = await confirm(server.id, {
        fingerprintSha256: host.fingerprint,
        expectedRevision: current.destinationRevision + 1,
      });
      assert.equal(reply.status, 409, JSON.stringify(reply.body));
      assert.equal(errorCode(reply), 'destination_changed');
      assert.equal((await state(server.id)).hostKeyConfirmation, null);
    });

    it('does not log in when the key changed, and replaces it only by an explicit confirmation', async () => {
      const first = await startHost();
      const second = await startHost();
      let target = first.port;
      const proxy = await forwarder(() => target);
      closers.push(
        () =>
          new Promise<void>((resolve) => {
            for (const socket of proxy.sockets) socket.destroy();
            proxy.server.close(() => {
              resolve();
            });
          }),
      );
      const made = await prepare('changed', { port: proxy.port, fingerprint: first.fingerprint });

      target = second.port;
      const changed = await preflight(made.server.id, {
        accessId: made.accessId,
        expectedRevision: made.revision,
      });
      assert.notEqual(changed.status, 200, JSON.stringify(changed.body));
      assert.equal(errorCode(changed), 'host_key_mismatch');
      assert.equal(
        second.server.authAttempts.length,
        0,
        'the password never reached the other key',
      );
      assert.equal(first.passwordAttempts, 0);

      // Replacing the pinned key is a decision of a person: without it nothing changes.
      const refused = await confirm(made.server.id, {
        fingerprintSha256: second.fingerprint,
        expectedRevision: made.revision,
      });
      assert.equal(refused.status, 409, JSON.stringify(refused.body));
      assert.equal(errorCode(refused), 'host_key_replace_required');
      const unchanged = await state(made.server.id);
      assert.equal(unchanged.destinationRevision, made.revision);
      assert.equal(unchanged.hostKeyConfirmation?.fingerprintSha256, first.fingerprint);

      const replaced = await confirm(made.server.id, {
        fingerprintSha256: second.fingerprint,
        expectedRevision: made.revision,
        replace: true,
      });
      assert.equal(replaced.status, 201, JSON.stringify(replaced.body));
      const confirmation = HostKeyConfirmationSchema.parse(replaced.body);
      assert.equal(confirmation.pinned.replaced, 1);
      assert.equal(confirmation.destinationRevision, made.revision + 1);
      // The approval of the secret belonged to the old destination: it is asked for again.
      const stale = await preflight(made.server.id, {
        accessId: made.accessId,
        expectedRevision: confirmation.destinationRevision,
      });
      assert.equal(errorCode(stale), 'secret_destination_unapproved');
      assert.equal(second.server.authAttempts.length, 0);
      await approve(made.server.id);
      const ok = await preflight(made.server.id, {
        accessId: made.accessId,
        expectedRevision: confirmation.destinationRevision,
      });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.equal(second.passwordAttempts, 1);
    });

    it('sends no password when the time ran out between the last check and the moment it would go', async () => {
      const host = await startHost();
      let pause = 0;
      const proxy = await forwarder(() => host.port);
      // The pause happens after the connection was made and before the handshake is done: the clock of the process
      // jumps when the forwarder sees the connection of the login (the first one after the preparation).
      let armed = false;
      const realNow = Date.now.bind(Date);
      proxy.server.on('connection', () => {
        if (armed) pause = 56_000;
      });
      closers.push(
        () =>
          new Promise<void>((resolve) => {
            for (const socket of proxy.sockets) socket.destroy();
            proxy.server.close(() => {
              resolve();
            });
          }),
      );
      const made = await prepare('pause', { port: proxy.port, fingerprint: host.fingerprint });
      const clock = mock.method(Date, 'now', () => realNow() + pause);
      try {
        armed = true;
        const attemptsBefore = host.server.authAttempts.length;
        const reply = await preflight(made.server.id, {
          accessId: made.accessId,
          expectedRevision: made.revision,
        });
        armed = false;
        pause = 0;
        assert.equal(reply.status, 200, JSON.stringify(reply.body));
        const report = EnrollmentReportSchema.parse(reply.body);
        assert.equal(report.outcome, 'login_failed');
        assert.equal(report.loginError, 'timeout');
        assert.equal(host.passwordAttempts, 0, 'the password was sent after the deadline');
        assert.equal(host.server.authAttempts.length, attemptsBefore, 'nothing was sent at all');
        assert.equal(host.runs, 0);
      } finally {
        pause = 0;
        clock.mock.restore();
      }
    });
  });

  describe('the single login and what it finds', () => {
    it('makes one password attempt and no other when the password is wrong', async () => {
      const host = await startHost();
      const made = await prepare('wrong-password', host, { secretId: wrongSecret });
      const reply = await preflight(made.server.id, {
        accessId: made.accessId,
        expectedRevision: made.revision,
      });
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
      const report = EnrollmentReportSchema.parse(reply.body);
      assert.equal(report.outcome, 'login_failed');
      assert.equal(report.loginError, 'authentication_failed');
      assert.equal(report.verdict, null);
      assert.deepEqual(report.checks, []);
      assert.equal(host.passwordAttempts, 1, 'no retry, no other method');
      assert.ok(!JSON.stringify(reply.body).includes(OTHER));
      assert.equal(host.runs, 0);
    });

    it('blocks a system outside the profile, without hiding the other checks', async () => {
      const host = await startHost();
      host.probe = { text: answer({ os_id: 'debian', os_version: '11' }) };
      const made = await prepare('old-os', host);
      const reply = await preflight(made.server.id, {
        accessId: made.accessId,
        expectedRevision: made.revision,
      });
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
      const report = EnrollmentReportSchema.parse(reply.body);
      assert.equal(report.verdict, 'blocked');
      assert.equal(report.os?.profile, 'unsupported');
      assert.ok(report.refusals.includes('os'));
      assert.ok(report.checks.length > 5);
    });

    it('reports an answer that is cut off or is not the check as unreadable, never as fine', async () => {
      for (const [name, text, exit] of [
        ['cut', answer().replace(/END\n$/u, ''), 0],
        ['foreign', 'Welcome to the server\nF uid 0\nEND\n', 0],
        ['failed', answer(), 3],
        ['injected', answer().replace('END\n', `F note ${LOGIN} <script>\nEND\n`), 0],
      ] as const) {
        const host = await startHost();
        host.probe = { text, exit };
        const made = await prepare(`unreadable-${name}`, host);
        const reply = await preflight(made.server.id, {
          accessId: made.accessId,
          expectedRevision: made.revision,
        });
        assert.equal(reply.status, 200, name);
        const report = EnrollmentReportSchema.parse(reply.body);
        assert.equal(report.outcome, 'unreadable', name);
        assert.equal(report.verdict, null, name);
        assert.deepEqual(report.checks, [], name);
        assert.ok(!JSON.stringify(reply.body).includes('Welcome'), name);
        assert.ok(!JSON.stringify(reply.body).includes('<script>'), name);
        assert.ok(!JSON.stringify(reply.body).includes(LOGIN), name);
        assert.equal(host.passwordAttempts, 1, name);
      }
    });
  });

  describe('the record before the login, and one login at a time', () => {
    it('makes no connection at all when the intent cannot be written to the audit chain', async () => {
      const host = await startHost();
      const made = await prepare('audit-down', host);
      const connections = host.server.connections;
      const audit = instance.app.get(AuditService);
      const original = audit.recordSequenced.bind(audit);
      audit.recordSequenced = (): never => {
        throw new Error('the audit store is down');
      };
      const requestId = randomUUID();
      try {
        const reply = await preflight(made.server.id, {
          accessId: made.accessId,
          expectedRevision: made.revision,
          requestId,
        });
        assert.equal(reply.status, 500, JSON.stringify(reply.body));
      } finally {
        audit.recordSequenced = original;
      }
      assert.equal(host.server.connections, connections, 'not even a TCP connection');
      assert.equal(host.server.authAttempts.length, 0);
      const current = await state(made.server.id);
      assert.equal(current.lastAttempt, null, 'no intent without its audit record');
    });

    it('never logs in again for a request whose outcome could not be recorded', async () => {
      const host = await startHost();
      const made = await prepare('unknown-outcome', host);
      const audit = instance.app.get(AuditService);
      const original = audit.recordSequenced.bind(audit);
      audit.recordSequenced = (input: Parameters<typeof original>[0], within) => {
        if (input.action === 'enrollment.preflight.finished') {
          throw new Error('the audit store went away');
        }
        return original(input, within);
      };
      const requestId = randomUUID();
      try {
        const reply = await preflight(made.server.id, {
          accessId: made.accessId,
          expectedRevision: made.revision,
          requestId,
        });
        assert.equal(reply.status, 409, JSON.stringify(reply.body));
        assert.equal(errorCode(reply), 'enrollment_outcome_unknown');
      } finally {
        audit.recordSequenced = original;
      }
      assert.equal(host.passwordAttempts, 1);
      const repeat = await owner.post(`/servers/${made.server.id}/enrollment/preflight`, {
        requestId,
        accessId: made.accessId,
        expectedRevision: made.revision,
      });
      assert.equal(repeat.status, 409, JSON.stringify(repeat.body));
      const another = await preflight(made.server.id, {
        accessId: made.accessId,
        expectedRevision: made.revision,
      });
      assert.equal(another.status, 409, 'a new request does not step over an unfinished attempt');
      assert.equal(host.passwordAttempts, 1, 'no second login, whichever request asks');
      assert.equal(host.runs, 1);
    });

    it('lets one check of a server run at a time, whichever instance takes the request', async () => {
      const host = await startHost();
      let open: () => void = () => undefined;
      host.probe = {
        text: answer(),
        gate: new Promise<void>((resolve) => {
          open = resolve;
        }),
      };
      const made = await prepare('overlap', host);
      const other = await joinFixture(
        instance,
        { SW_SSH_ALLOW_LOOPBACK: 'true', SW_SSH_RATE_LIMIT_PER_MINUTE: '600' },
        {},
      );
      await other.listen(0, '127.0.0.1');
      const address = other.getHttpServer().address() as { port: number };
      const second = new Client(`http://127.0.0.1:${String(address.port)}/api/v1`);
      second.cookie = owner.cookie;
      try {
        await stepUpAgain(instance, owner, authenticator);
        const slow = owner.post(`/servers/${made.server.id}/enrollment/preflight`, {
          requestId: randomUUID(),
          accessId: made.accessId,
          expectedRevision: made.revision,
        });
        await host.started;
        const rival = await second.post(`/servers/${made.server.id}/enrollment/preflight`, {
          requestId: randomUUID(),
          accessId: made.accessId,
          expectedRevision: made.revision,
        });
        assert.equal(rival.status, 409, JSON.stringify(rival.body));
        assert.equal(errorCode(rival), 'enrollment_busy');
        const sameInstance = await owner.post(`/servers/${made.server.id}/enrollment/preflight`, {
          requestId: randomUUID(),
          accessId: made.accessId,
          expectedRevision: made.revision,
        });
        assert.equal(errorCode(sameInstance), 'enrollment_busy');
        assert.equal(host.passwordAttempts, 1);
        open();
        const done = await slow;
        assert.equal(done.status, 200, JSON.stringify(done.body));
      } finally {
        open();
        await other.close();
      }
      assert.equal(host.passwordAttempts, 1, 'one login for three requests');
      assert.equal(host.runs, 1);
    });

    it(
      'queues a request in capital letters behind the lock of the server written in small letters',
      { skip: overlapSkip },
      async () => {
        const host = await startHost();
        const made = await prepare('lock-case', host);
        const upper = made.server.id.toUpperCase();
        assert.notEqual(upper, made.server.id, 'the test needs letters to change');
        const key = `enrollment:${made.server.id.toLowerCase()}`;
        // The lock is taken by a connection of its own, as the service takes it: under the small-letter spelling.
        const barrier = await instance.isolated.openActor(1);
        let release: () => void = () => undefined;
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        let held: () => void = () => undefined;
        const holding = new Promise<void>((resolve) => {
          held = resolve;
        });
        try {
          const holder = barrier.client.$transaction(
            async (tx) => {
              await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}::text, 0))`;
              held();
              await released;
            },
            { maxWait: 10_000, timeout: 60_000 },
          );
          await Promise.race([holding, holder]);
          await stepUpAgain(instance, owner, authenticator);
          const waiting = owner.post(`/servers/${upper}/enrollment/preflight`, {
            requestId: randomUUID(),
            accessId: made.accessId.toUpperCase(),
            expectedRevision: made.revision,
          });
          void waiting.catch(() => undefined);
          // The request is known to be queued: PostgreSQL shows an advisory lock of that very key that is not granted.
          const probe = await instance.isolated.openActor(1);
          try {
            const deadline = Date.now() + 20_000;
            for (;;) {
              const rows = await probe.client.$queryRaw<{ n: bigint }[]>`
                SELECT count(*) AS n FROM pg_locks
                 WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1
                   AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(${key}::text, 0)`;
              if (Number(rows[0]?.n ?? 0) >= 1) break;
              if (Date.now() > deadline) {
                release();
                await holder;
                assert.fail(
                  'the request in capital letters never queued behind the lock of the server',
                );
              }
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
          } finally {
            await probe.close();
          }
          assert.equal(host.passwordAttempts, 0, 'nothing went out while the lock was held');
          release();
          await holder;
          const reply = await waiting;
          assert.equal(reply.status, 200, JSON.stringify(reply.body));
          assert.equal(host.passwordAttempts, 1);
        } finally {
          release();
          await barrier.close();
        }
      },
    );

    it('takes the same UUID in another letter case for the same server, entry and request', async () => {
      const host = await startHost();
      let open: () => void = () => undefined;
      host.probe = {
        text: answer(),
        gate: new Promise<void>((resolve) => {
          open = resolve;
        }),
      };
      const made = await prepare('letter-case', host);
      const upper = (id: string): string => id.toUpperCase();
      assert.notEqual(upper(made.server.id), made.server.id, 'the test needs letters to change');
      const requestId = randomUUID();
      try {
        await stepUpAgain(instance, owner, authenticator);
        const slow = owner.post(`/servers/${made.server.id}/enrollment/preflight`, {
          requestId,
          accessId: made.accessId,
          expectedRevision: made.revision,
        });
        await host.started;
        // Another spelling of the server and of the entry, a new request: the one at a time still holds.
        const rival = await owner.post(`/servers/${upper(made.server.id)}/enrollment/preflight`, {
          requestId: randomUUID(),
          accessId: upper(made.accessId),
          expectedRevision: made.revision,
        });
        assert.equal(rival.status, 409, JSON.stringify(rival.body));
        assert.equal(errorCode(rival), 'enrollment_busy');
        // The same request in capital letters is the request that is under way, not a new one.
        const same = await owner.post(`/servers/${upper(made.server.id)}/enrollment/preflight`, {
          requestId: upper(requestId),
          accessId: upper(made.accessId),
          expectedRevision: made.revision,
        });
        assert.equal(errorCode(same), 'enrollment_busy');
        assert.equal(host.passwordAttempts, 1);
        open();
        const done = await slow;
        assert.equal(done.status, 200, JSON.stringify(done.body));
        const repeat = await owner.post(`/servers/${upper(made.server.id)}/enrollment/preflight`, {
          requestId: upper(requestId),
          accessId: upper(made.accessId),
          expectedRevision: made.revision,
        });
        assert.equal(repeat.status, 200, JSON.stringify(repeat.body));
        assert.deepEqual(
          EnrollmentReportSchema.parse(repeat.body),
          EnrollmentReportSchema.parse(done.body),
        );
      } finally {
        open();
      }
      assert.equal(host.passwordAttempts, 1, 'one login for four spellings');
      assert.equal(host.runs, 1);
      // Every record names the server in one spelling.
      const events = (await auditEvents(instance)).filter(
        (event: AuditEvent) =>
          event.action.startsWith('enrollment.') && event.object?.id === upper(made.server.id),
      );
      assert.deepEqual(events, []);
    });
  });
});
