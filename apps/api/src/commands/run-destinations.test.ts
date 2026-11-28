import 'reflect-metadata';

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { ServerAccessSchema, ServerViewSchema } from '@swellwright/contracts';

import { databaseUrl } from '../test-support.js';
import { SshService } from '../servers/ssh.service.js';
import { CommandRunner } from './command-runner.service.js';
import { createGate, Harness, standardPrograms, targetOf } from './commands-test-support.js';

/**
 * A command run goes to the server it was made for, as it was then (ADR 0051): a server whose secrets are not approved
 * is skipped, and a server that is pointed somewhere else while its run waits or runs is not followed there.
 */
describe('a command run and the destination of its server', { skip: !databaseUrl }, () => {
  const h = new Harness();

  before(async () => {
    await h.open();
  });
  after(async () => {
    await h.close();
  });

  it('skips a server whose login is not approved for it, and runs on the others', async () => {
    const host = await h.host(standardPrograms());
    const approved = await h.server(host);
    const unapproved = await h.server(host, { access: false });
    const entry = await h.owner.post(`/servers/${unapproved}/access`, {
      method: 'password',
      username: 'runner',
      secretId: h.secrets.login,
    });
    assert.equal(entry.status, 201, JSON.stringify(entry.body));

    const run = await h.createRun(h.operator, h.inline([approved, unapproved], '# fake:hello\n'));
    const skipped = run.targets.find((target) => target.serverId === unapproved);
    assert.equal(skipped?.state, 'skipped');
    assert.equal(skipped.errorCode, 'secret_destination_unapproved');
    const done = await h.finished(run.id);
    assert.equal(
      done.targets.find((target) => target.serverId === approved)?.state,
      'succeeded',
      JSON.stringify(done.targets),
    );
  });

  it('does not queue a target whose only matching grant is a legacy marker', async () => {
    const host = await h.host(standardPrograms());
    const serverId = await h.server(host);
    await h.instance.isolated.database.client.serverSecretDestination.updateMany({
      where: { serverId },
      data: { source: 'migration' },
    });
    const run = await h.createRun(h.operator, h.inline([serverId], '# fake:hello\n'));
    try {
      const target = targetOf(run);
      assert.equal(target.state, 'skipped');
      assert.equal(target.errorCode, 'secret_destination_unapproved');
    } finally {
      await h.instance.app.get(CommandRunner).idle();
      assert.equal(host.server.connections, 0);
    }
  });

  const addAlternate = async (serverId: string): Promise<string> => {
    const reply = await h.owner.post(`/servers/${serverId}/access`, {
      method: 'password',
      username: 'runner',
      secretId: h.secrets.login,
      priority: 10,
    });
    assert.equal(reply.status, 201);
    return ServerAccessSchema.parse(reply.body).id;
  };

  for (const change of ['removed', 'edited'] as const) {
    it(`refuses to start with a ${change} queued access instead of trying another`, async (t) => {
      const host = await h.host(standardPrograms());
      const serverId = await h.server(host);
      const db = h.instance.isolated.database.client;
      const access = await db.serverAccess.findFirstOrThrow({ where: { serverId } });
      await addAlternate(serverId);
      const runner = h.instance.app.get(CommandRunner);
      t.mock.method(runner, 'kick', () => undefined, { times: 1 });
      const run = await h.createRun(h.operator, h.inline([serverId], '# fake:hello\n'));
      const path = `/servers/${serverId}/access/${access.id}`;
      const edited =
        change === 'removed'
          ? await h.owner.call('DELETE', path)
          : await h.owner.call('PATCH', path, { username: 'other-user' });
      assert.equal(edited.status, change === 'removed' ? 204 : 200);
      runner.kick(run.id);
      const target = targetOf(await h.finished(run.id));
      assert.equal(host.server.connections, 0);
      assert.equal(target.state, 'failed');
      assert.equal(target.errorCode, 'destination_changed');
      assert.equal(host.launches.created, 0);
    });
  }

  it('does not fall back after the selected SSH login is refused', async () => {
    const host = await h.host(standardPrograms());
    const serverId = await h.server(host, { password: h.secrets.wrong });
    await addAlternate(serverId);
    await h.approve(serverId);
    const run = await h.createRun(h.operator, h.inline([serverId], '# fake:hello\n'));
    const target = targetOf(await h.finished(run.id));
    assert.equal(host.launches.created, 0);
    assert.equal(target.state, 'failed');
    assert.equal(target.errorCode, 'ssh_auth_failed');
  });

  it('does not substitute an access for old targets with only a machine revision', async (t) => {
    const host = await h.host(standardPrograms());
    const serverId = await h.server(host);
    const db = h.instance.isolated.database.client;
    const runner = h.instance.app.get(CommandRunner);
    const seam = t.mock.method(runner, 'kick', () => undefined);
    const beforeStart = await h.createRun(h.operator, h.inline([serverId], '# fake:hello\n'));
    const afterStart = await h.createRun(h.operator, h.inline([serverId], '# fake:hello\n'));
    seam.mock.restore();
    await db.commandRunTarget.updateMany({
      where: { runId: { in: [beforeStart.id, afterStart.id] } },
      data: { accessBindingRevision: null },
    });
    await db.commandRunTarget.updateMany({
      where: { runId: afterStart.id },
      data: { launched: true },
    });
    runner.kick(beforeStart.id);
    runner.kick(afterStart.id);
    for (const [run, state] of [
      [beforeStart, 'failed'],
      [afterStart, 'lost'],
    ] as const) {
      const target = targetOf(await h.finished(run.id));
      assert.equal(target.state, state);
      assert.equal(target.errorCode, 'destination_changed');
    }
    assert.equal(host.server.connections, 0);
  });

  it('does not poll or cancel a started step after its selected access was removed', async (t) => {
    const gate = createGate();
    const host = await h.host(standardPrograms({ gate }));
    try {
      const serverId = await h.server(host);
      const db = h.instance.isolated.database.client;
      const selected = await db.serverAccess.findFirstOrThrow({ where: { serverId } });
      await addAlternate(serverId);
      const ssh = h.instance.app.get(SshService);
      const original = ssh.withAccess.bind(ssh);
      const waiting = Promise.withResolvers<undefined>();
      const resume = Promise.withResolvers<undefined>();
      const seam = t.mock.method(
        ssh,
        'withAccess',
        async (...args: Parameters<typeof original>) => {
          if (args[0].accessId === selected.id && host.launches.created > 0) {
            waiting.resolve(undefined);
            await resume.promise;
          }
          return original(...args);
        },
      );
      try {
        const run = await h.createRun(h.operator, h.inline([serverId], '# fake:gate\n'));
        await h.waitFor(run.id, 'the first output', (r) => targetOf(r).stdout.storedBytes > 0);
        await waiting.promise;
        const before = host.commands.length;
        const connections = host.server.connections;
        assert.equal(
          (await h.owner.call('DELETE', `/servers/${serverId}/access/${selected.id}`)).status,
          204,
        );
        assert.equal((await h.operator.post(`/command-runs/${run.id}/cancel`)).status, 200);
        resume.resolve(undefined);
        const finished = await h.finished(run.id);
        assert.equal(finished.state, 'failed');
        const target = targetOf(finished);
        assert.equal(target.state, 'lost');
        assert.equal(target.errorCode, 'destination_changed');
        assert.equal(host.server.connections, connections);
        assert.equal(host.commands.length, before, 'no status, cancel or cleanup reached SSH');
      } finally {
        resume.resolve(undefined);
        seam.mock.restore();
      }
    } finally {
      gate.open();
    }
  });

  it('does not reconnect for cleanup when the chosen entry changes after the last status read', async (t) => {
    const host = await h.host(standardPrograms());
    const serverId = await h.server(host);
    const db = h.instance.isolated.database.client;
    const selected = await db.serverAccess.findFirstOrThrow({ where: { serverId } });
    const ssh = h.instance.app.get(SshService);
    const original = ssh.withAccess.bind(ssh);
    let cleanup = false;
    let finalCommands = 0;
    let finalConnections = 0;
    t.mock.method(ssh, 'withAccess', async (...args: Parameters<typeof original>) => {
      if (
        args[0].serverId === serverId &&
        (await db.commandRunTarget.count({ where: { serverId, state: 'succeeded' } })) === 1
      ) {
        cleanup = true;
        finalCommands = host.commands.length;
        finalConnections = host.server.connections;
        assert.equal(
          (
            await h.owner.call('PATCH', `/servers/${serverId}/access/${selected.id}`, {
              sudoSecretId: h.secrets.login,
            })
          ).status,
          200,
        );
      }
      return original(...args);
    });
    const run = await h.createRun(h.operator, h.inline([serverId], '# fake:hello\n'));
    assert.equal(targetOf(await h.finished(run.id)).state, 'succeeded');
    await h.instance.app.get(CommandRunner).idle();
    assert.ok(cleanup);
    assert.equal(host.commands.length, finalCommands);
    assert.equal(host.server.connections, finalConnections);
  });

  it('stops following a script when its server is pointed at another machine, and sends nothing there', async () => {
    const gate = createGate();
    const host = await h.host(standardPrograms({ gate }));
    const elsewhere = await h.host(standardPrograms());
    const id = await h.server(host);
    const run = await h.createRun(h.operator, h.inline([id], '# fake:gate\n'));
    await h.waitFor(run.id, 'the first output', (r) => targetOf(r).stdout.storedBytes > 0);

    const moved = await h.operator.call('PATCH', `/servers/${id}`, { sshPort: elsewhere.port });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    // Even with the other machine's key pinned and its secrets approved, the run stays with the old destination.
    assert.equal(
      (
        await h.owner.post(`/servers/${id}/host-keys`, {
          algorithm: 'ssh-ed25519',
          fingerprintSha256: elsewhere.fingerprint,
        })
      ).status,
      201,
    );
    await h.approve(id);

    const done = await h.finished(run.id);
    const target = targetOf(done);
    assert.equal(target.state, 'lost', JSON.stringify(target));
    assert.equal(target.errorCode, 'destination_changed');
    assert.match(target.errorMessage ?? '', /may still be running/u);
    assert.equal(elsewhere.server.authAttempts.length, 0, 'nothing went to the other machine');
    gate.open();
  });

  it('never sends a legacy target without a recorded revision to the current destination', async () => {
    const host = await h.host(standardPrograms());
    const serverId = await h.server(host);
    const db = h.instance.isolated.database.client;
    const run = await db.commandRun.create({
      data: {
        mode: 'inline',
        state: 'running',
        label: 'pre-upgrade fixture',
        body: '# fake:hello\n',
        bodySha256: 'a'.repeat(64),
        sudo: false,
        dangerLevel: 'read',
        timeoutSeconds: 30,
        createdByName: 'sample',
        targets: {
          create: [false, true].map((launched, ordinal) => ({
            ordinal,
            serverId,
            serverName: 'sample',
            stepId: `legacy-${String(ordinal)}`,
            state: launched ? 'running' : 'pending',
            launched,
            stdoutTail: new Uint8Array(),
            stderrTail: new Uint8Array(),
          })),
        },
      },
    });
    h.instance.app.get(CommandRunner).kick(run.id);
    const done = await h.finished(run.id);
    assert.deepEqual(
      done.targets.map((target) => [target.state, target.errorCode]),
      [
        ['failed', 'destination_changed'],
        ['lost', 'destination_changed'],
      ],
    );
    assert.match(done.targets[1]?.errorMessage ?? '', /may still be running/u);
    assert.equal(host.server.authAttempts.length, 0);
    assert.equal(host.server.connections, 0);
  });

  it('does not call a launched target cancelled when a grant was withdrawn', async () => {
    const gate = createGate();
    const host = await h.host(standardPrograms({ gate }));
    try {
      const serverId = await h.server(host);
      const run = await h.createRun(h.operator, h.inline([serverId], '# fake:gate\n'));
      await h.waitFor(run.id, 'the first output', (r) => targetOf(r).stdout.storedBytes > 0);
      const { sshDestinationRevision } = ServerViewSchema.parse(
        (await h.owner.get(`/servers/${serverId}`)).body,
      );
      const reply = await h.owner.call(
        'DELETE',
        `/servers/${serverId}/secret-destinations/${h.secrets.login}/ssh?expectedRevision=${String(sshDestinationRevision)}`,
      );
      assert.equal(reply.status, 204);
      const target = targetOf(await h.finished(run.id));
      assert.equal(target.state, 'lost');
      assert.equal(target.errorCode, 'secret_destination_unapproved');
      assert.match(target.errorMessage ?? '', /may still be running/u);
      assert.ok(!host.commands.some((command) => command.includes('swellwright-cancel')));
    } finally {
      gate.open();
    }
  });
});
