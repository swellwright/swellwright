import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { it } from 'node:test';
import type { Database } from '@swellwright/db';
import { createIsolatedDatabase } from '@swellwright/db/testing';

import type { AuditService } from '../audit/audit.service.js';
import { loadConfig } from '../config.js';
import { CodedHttpException } from '../http.js';
import type { ServersService } from '../servers/servers.service.js';
import type { SshService, SshSession } from '../servers/ssh.service.js';
import type { VaultService } from '../vault/vault.service.js';
import { CommandRunner } from './command-runner.service.js';

const body = 'true\n';
const sha = createHash('sha256').update(body).digest('hex');
const databaseUrl = process.env['SW_TEST_DATABASE_URL'];

interface FixtureOptions {
  ids?: { run: string; target: string; server: string; access: string };
  beforeAdmission?: () => Promise<void>;
  atDispatch?: () => Promise<void>;
}

function fixture({
  ids = { run: 'run', target: 'target', server: 'server', access: 'access' },
  beforeAdmission,
  atDispatch,
}: FixtureOptions = {}) {
  const access = { id: ids.access, bindingRevision: 3 };
  const now = new Date();
  const run = {
    state: 'running',
    body,
    bodySha256: sha,
    timeoutSeconds: 60,
    parameters: {},
    sudo: false,
    secrets: [] as {
      name: string;
      secretId: string;
      secretVersion: number;
      secretName: string;
    }[],
    cancelRequestedAt: null as Date | null,
    startedAt: now,
    createdAt: now,
  };
  const target = {
    id: ids.target,
    runId: ids.run,
    state: 'running',
    serverId: ids.server,
    sshDestinationRevision: 5,
    accessId: ids.access,
    accessBindingRevision: 3,
    launched: false,
    launchAttemptedAt: null as Date | null,
    errorCode: null as string | null,
    errorMessage: null as string | null,
    startedAt: now,
    lastContactAt: now,
    stepId: 'stable-id',
    stdoutRead: 0,
    stdoutStored: 0,
    stdoutTail: new Uint8Array(),
    stdoutTruncated: false,
    stderrRead: 0,
    stderrStored: 0,
    stderrTail: new Uint8Array(),
    stderrTruncated: false,
    run,
  };
  const home = { revision: 5, fingerprints: ['synthetic'], access: [access] };
  const remote: string[] = [];
  const expiryExceptions: boolean[] = [];
  const audit: { details: Record<string, unknown> }[] = [];
  const stored: string[] = [];
  const flags = {
    deny: false,
    accepted: false,
    mismatch: false,
    expired: false,
    markerRejected: false,
    markerFailed: false,
    acknowledgementRejected: false,
    definiteRefusal: false,
    ambiguousExit: false,
    missing: false,
    otherSucceeded: false,
    badStatusHash: false,
    stepState: 'running',
    blankStatusHash: false,
    output: false,
    replaceAtRead: false,
    replaceAtCancel: false,
    missingAfterCancel: false,
    expectedCleanup: false,
    cleanupHashMatched: false,
    sweepHashMatched: false,
  };
  const connection = {
    username: 'example',
    async exec(command: string, options: { sudo?: object }) {
      if (command === 'printf %s "$HOME"') {
        assert.equal(options.sudo, undefined);
        return { code: 0, stdout: '/home/example', stderr: '' };
      }
      const operation = [...command.matchAll(/ swellwright-(\w+) /gu)].at(-1)?.[1];
      assert.ok(operation);
      assert.ok(command.includes('stable-id'));
      remote.push(operation);
      if (operation === 'launch') {
        if (atDispatch !== undefined) await atDispatch();
        if (flags.definiteRefusal) {
          return {
            code: 67,
            stdout: 'SWRESULT refused\n',
            stderr: 'invalid frame',
          };
        }
        flags.accepted = true;
        if (flags.ambiguousExit) {
          return { code: 69, stdout: '', stderr: 'No launch acknowledgement' };
        }
        throw new CodedHttpException(502, 'ssh_failed', 'Synthetic response lost after accept');
      }
      if (operation === 'status') {
        return {
          code: 0,
          stdout: flags.missing
            ? 'state=notfound\n'
            : `state=${flags.stepState}\nsha=${flags.blankStatusHash ? '' : flags.badStatusHash ? 'unexpected' : sha}\nout=${flags.output ? '3' : '0'}\nerr=0\ncode=143\n`,
        };
      }
      if (operation === 'cancel') {
        if (flags.replaceAtCancel && command.endsWith(` '${sha}'`)) {
          return { code: 0, stdout: 'SWRESULT mismatch\n', stderr: '' };
        }
        flags.stepState = 'exited';
        flags.blankStatusHash = flags.missingAfterCancel;
        return { code: 0, stdout: 'SWRESULT cancelled\n', stderr: '' };
      }
      if (operation === 'remove' && flags.expectedCleanup) {
        flags.cleanupHashMatched = command.endsWith(` '${sha}'`);
        return { code: 0, stdout: 'SWRESULT removed\n', stderr: '' };
      }
      if (operation === 'rmsecrets') {
        flags.sweepHashMatched =
          options.sudo !== undefined &&
          command.includes("'/home/example/.swellwright/steps'") &&
          command.endsWith(` '${sha}'`);
        return { code: 0, stdout: 'SWRESULT removed\n', stderr: '' };
      }
      assert.fail(`unexpected remote control call: ${operation}`);
    },
    execRaw(command: string) {
      assert.ok(command.includes('swellwright-read'));
      remote.push('read');
      const refused = flags.replaceAtRead && command.endsWith(` '${sha}'`);
      return Promise.resolve({
        code: 0,
        stdout: Buffer.from(refused ? 'SWO mismatch\n' : 'SWO 0 3 3\nok\n'),
        stderr: Buffer.alloc(0),
        stdoutTruncated: false,
      });
    },
  } as unknown as SshSession['connection'];
  const db = {
    server: { findUnique: () => ({ id: 'server' }) },
    commandOutputChunk: {
      create: ({ data }: { data: { data: Uint8Array } }) => {
        stored.push(Buffer.from(data.data).toString('utf8'));
      },
    },
    commandRun: {
      findUnique: () => ({ ...run }),
      updateMany: ({
        where,
        data,
      }: {
        where: { id: string; state: { in: string[] }; cancelRequestedAt?: null };
        data: { state?: string; cancelRequestedAt?: null };
      }) => {
        if (
          where.id !== ids.run ||
          !where.state.in.includes(run.state) ||
          (where.cancelRequestedAt === null && run.cancelRequestedAt !== null)
        ) {
          return { count: 0 };
        }
        Object.assign(run, data);
        return { count: 1 };
      },
    },
    commandRunTarget: {
      findUnique: () => ({ ...target, run: { ...run } }),
      updateMany: ({
        where,
        data,
      }: {
        where: { state: string; launched?: boolean; launchAttemptedAt?: Date | null };
        data: Partial<typeof target>;
      }) => {
        if (
          where.state !== target.state ||
          (where.launched !== undefined && where.launched !== target.launched) ||
          (where.launchAttemptedAt !== undefined &&
            where.launchAttemptedAt !== target.launchAttemptedAt)
        ) {
          return { count: 0 };
        }
        if (data.launchAttemptedAt instanceof Date) {
          if (flags.markerFailed) throw new Error('Synthetic database write failure');
          if (flags.markerRejected) return { count: 0 };
        }
        if (data.launched && flags.acknowledgementRejected) return { count: 0 };
        Object.assign(target, data);
        return { count: 1 };
      },
      groupBy: () => [
        { state: target.state, _count: { _all: 1 } },
        ...(flags.otherSucceeded ? [{ state: 'succeeded', _count: { _all: 1 } }] : []),
      ],
    },
    $transaction<T>(operation: (tx: object) => T): T {
      return operation(this);
    },
  };
  const runner = (database = { client: db } as unknown as Database) =>
    new CommandRunner(
      loadConfig({ NODE_ENV: 'test' }, 'fixture'),
      database,
      { record: (event: (typeof audit)[number]) => audit.push(event) } as unknown as AuditService,
      { connectionInfo: () => home } as unknown as ServersService,
      {
        withAccess: async (
          binding: object,
          operation: (session: Pick<SshSession, 'connection'>) => unknown,
          options: { allowExpired: boolean },
        ) => {
          assert.deepEqual(binding, {
            serverId: ids.server,
            expectedRevision: 5,
            accessId: ids.access,
            expectedAccessRevision: 3,
          });
          if (flags.deny)
            throw new CodedHttpException(
              409,
              'secret_destination_unapproved',
              'Approval withdrawn',
            );
          if (flags.mismatch)
            throw new CodedHttpException(409, 'host_key_mismatch', 'Key no longer matches');
          expiryExceptions.push(options.allowExpired);
          if (flags.expired && !options.allowExpired)
            throw new CodedHttpException(409, 'secret_expired', 'Credential expired');
          if (beforeAdmission !== undefined) await beforeAdmission();
          return operation({ connection });
        },
      } as unknown as SshService,
      {
        readForRun: () => [{ name: 'EXAMPLE', value: 'synthetic fixture' }],
      } as unknown as VaultService,
    );
  const poll = (worker = runner()) =>
    // eslint-disable-next-line @typescript-eslint/dot-notation -- take exactly one poll without running background timers
    worker['poll'](target.id, { idle: 0, startFailures: 0, unknownFailures: 0 });
  return {
    run,
    target,
    access,
    home,
    remote,
    flags,
    audit,
    poll,
    runner,
    expiryExceptions,
    stored,
  };
}

it('never reads or persists output of a previously launched step with a missing status hash', async () => {
  const f = fixture();
  f.target.launched = true;
  f.flags.stepState = 'unknown';
  f.flags.blankStatusHash = true;
  f.flags.output = true;
  const lastContact = f.target.lastContactAt;
  assert.equal(await f.poll(), 'quiet');
  assert.equal(f.target.lastContactAt, lastContact);
  assert.deepEqual(f.remote, ['status']);
  assert.deepEqual(f.stored, []);
  assert.equal(f.target.stdoutStored, 0);
  f.target.lastContactAt = new Date(Date.now() - 61_000);
  assert.equal(await f.poll(), 'done');
  assert.equal(f.target.state, 'lost');
  assert.deepEqual(f.remote, ['status', 'status']);
});

it('never acknowledges an unconfirmed launch without a matching hash', async () => {
  const f = fixture();
  await f.poll();
  f.flags.blankStatusHash = true;
  f.flags.output = true;
  assert.equal(await f.poll(), 'done');
  assert.equal(f.target.state, 'lost');
  assert.equal(f.target.launched, false);
  assert.deepEqual(f.remote, ['launch', 'status']);
  assert.deepEqual(f.stored, []);
});

it('refuses output that lost its matching hash between status and a read', async () => {
  const f = fixture();
  f.target.launched = true;
  f.flags.output = true;
  f.flags.replaceAtRead = true;
  assert.equal(await f.poll(), 'done');
  assert.equal(f.target.state, 'lost');
  assert.deepEqual(f.remote, ['status', 'read']);
  assert.deepEqual(f.stored, []);
  assert.equal(f.target.stdoutStored, 0);
});

it('records matching output after a status-only wait for identity', async () => {
  const f = fixture();
  f.target.launched = true;
  f.flags.stepState = 'unknown';
  f.flags.blankStatusHash = true;
  f.flags.output = true;
  assert.equal(await f.poll(), 'quiet');
  f.flags.stepState = 'running';
  f.flags.blankStatusHash = false;
  assert.equal(await f.poll(), 'progress');
  assert.deepEqual(f.remote, ['status', 'status', 'read']);
  assert.deepEqual(f.stored, ['ok\n']);
  assert.equal(f.target.stdoutStored, 3);
});

it('loses the result without reading or cleanup when cancel sees an identity change', async () => {
  const f = fixture();
  f.target.launched = true;
  f.run.cancelRequestedAt = new Date();
  f.flags.replaceAtCancel = true;
  f.flags.output = true;
  assert.equal(await f.poll(), 'done');
  assert.equal(f.target.state, 'lost');
  assert.deepEqual(f.remote, ['status', 'cancel']);
  assert.deepEqual(f.stored, []);
});

it('does not drain or publish a cancelled result from a post-cancel status without a hash', async () => {
  const f = fixture();
  f.target.launched = true;
  f.run.cancelRequestedAt = new Date();
  f.flags.missingAfterCancel = true;
  f.flags.output = true;
  assert.equal(await f.poll(), 'done');
  assert.equal(f.target.state, 'lost');
  assert.deepEqual(f.remote, ['status', 'cancel', 'status']);
  assert.deepEqual(f.stored, []);
});

it('still cancels, drains and cleans up after matching responses', async () => {
  const f = fixture();
  f.target.launched = true;
  f.run.cancelRequestedAt = new Date();
  f.flags.output = true;
  f.flags.expectedCleanup = true;
  assert.equal(await f.poll(), 'done');
  assert.equal(f.target.state, 'cancelled');
  assert.deepEqual(f.remote, ['status', 'cancel', 'status', 'read', 'remove']);
  assert.deepEqual(f.stored, ['ok\n']);
  assert.equal(f.flags.cleanupHashMatched, true, 'terminal cleanup must guard the script');
});

it('only sweeps root-owned files when the lost step has a matching hash', async () => {
  for (const matches of [false, true]) {
    const f = fixture();
    f.target.launched = true;
    f.run.sudo = true;
    f.run.secrets.push({
      name: 'EXAMPLE',
      secretId: 'fixture',
      secretVersion: 1,
      secretName: 'example',
    });
    f.flags.stepState = 'lost';
    f.flags.badStatusHash = !matches;
    assert.equal(await f.poll(), 'done');
    assert.equal(f.target.state, 'lost');
    assert.deepEqual(f.remote, matches ? ['status', 'rmsecrets'] : ['status']);
    assert.equal(f.flags.sweepHashMatched, matches);
  }
});

it(
  'commits the dispatch guard in an isolated schema and orders it against cancellation',
  {
    skip: !databaseUrl,
  },
  async () => {
    assert.ok(databaseUrl);
    const isolated = await createIsolatedDatabase(databaseUrl);
    try {
      assert.notEqual(isolated.schema, 'public');
      const db = isolated.database.client;
      const server = await db.server.create({ data: { name: 'example', address: '192.0.2.1' } });
      const seed = async () => {
        const run = await db.commandRun.create({
          data: {
            state: 'running',
            mode: 'inline',
            label: 'dispatch fixture',
            body,
            bodySha256: sha,
            sudo: false,
            dangerLevel: 'read',
            timeoutSeconds: 60,
            createdByName: 'example',
            startedAt: new Date(),
          },
        });
        const access = '00000000-0000-4000-8000-000000000001';
        const target = await db.commandRunTarget.create({
          data: {
            runId: run.id,
            serverId: server.id,
            ordinal: 0,
            serverName: server.name,
            stepId: 'stable-id',
            state: 'running',
            accessId: access,
            sshDestinationRevision: 5,
            accessBindingRevision: 3,
            startedAt: run.startedAt,
            lastContactAt: run.startedAt,
            stdoutTail: new Uint8Array(),
            stderrTail: new Uint8Array(),
          },
        });
        return { run, ids: { run: run.id, target: target.id, server: server.id, access } };
      };

      const active = await seed();
      const dispatched = fixture({
        ids: active.ids,
        atDispatch: async () => {
          const target = await db.commandRunTarget.findUniqueOrThrow({
            where: { id: active.ids.target },
          });
          assert.ok(target.launchAttemptedAt, 'the marker is already committed at SSH dispatch');
          assert.equal(target.launched, false);
        },
      });
      await dispatched.poll(dispatched.runner(isolated.database));
      assert.deepEqual(dispatched.remote, ['launch']);
      assert.equal(dispatched.flags.accepted, true);
      assert.deepEqual(
        await db.commandRun.findUniqueOrThrow({ where: { id: active.run.id } }),
        active.run,
      );
      await dispatched.poll(dispatched.runner(isolated.database));
      assert.deepEqual(dispatched.remote, ['launch', 'status']);

      const waiting = await seed();
      const cancelled = fixture({
        ids: waiting.ids,
        beforeAdmission: async () => {
          // Commit cancellation after the runner read its snapshot, but before the send boundary.
          const result = await db.commandRun.updateMany({
            where: { id: waiting.run.id, state: 'running', cancelRequestedAt: null },
            data: { cancelRequestedAt: new Date() },
          });
          assert.equal(result.count, 1);
        },
      });
      await cancelled.poll(cancelled.runner(isolated.database));
      assert.deepEqual(cancelled.remote, []);
      const target = await db.commandRunTarget.findUniqueOrThrow({
        where: { id: waiting.ids.target },
      });
      assert.equal(target.launchAttemptedAt, null);
      await cancelled.poll(cancelled.runner(isolated.database));
      assert.equal(
        (await db.commandRunTarget.findUniqueOrThrow({ where: { id: waiting.ids.target } })).state,
        'cancelled',
      );
    } finally {
      await isolated.drop();
    }
  },
);

for (const changed of ['destination', 'access', 'approval', 'host key'] as const) {
  it(`loses an accepted but unacknowledged launch on ${changed} change without sending again`, async () => {
    const f = fixture();
    assert.equal(await f.poll(), 'quiet');
    assert.equal(f.flags.accepted, true);
    assert.equal(f.target.launched, false);
    assert.ok(f.target.launchAttemptedAt instanceof Date);
    if (changed === 'destination') f.home.revision += 1;
    if (changed === 'access') f.home.access = [{ ...f.access, bindingRevision: 4 }];
    if (changed === 'approval') f.flags.deny = true;
    if (changed === 'host key') f.flags.mismatch = true;
    f.run.cancelRequestedAt = new Date();
    assert.equal(await f.poll(), 'done'); // new runner, database still contains the attempt
    assert.equal(f.target.state, 'lost');
    assert.equal(
      f.target.errorCode,
      changed === 'host key'
        ? 'host_key_mismatch'
        : changed === 'approval'
          ? 'secret_destination_unapproved'
          : 'destination_changed',
    );
    assert.doesNotMatch(f.target.errorMessage ?? '', /nothing was sent|make a new run/u);
    assert.deepEqual(f.remote, ['launch']);
  });
}

it('after restart probes the same step only and records confirmed launch from matching status', async () => {
  const f = fixture();
  await f.poll();
  await f.poll();
  assert.deepEqual(f.remote, ['launch', 'status']);
  assert.equal(f.target.launched, true);
});

it('an unacknowledged launch does not qualify for the expired-credential following exception', async () => {
  const f = fixture();
  await f.poll();
  f.flags.expired = true;
  assert.equal(await f.poll(), 'done');
  assert.equal(f.target.state, 'lost');
  assert.equal(f.target.errorCode, 'secret_expired');
  assert.deepEqual(f.expiryExceptions, [false, false]);
  assert.deepEqual(f.remote, ['launch']);
});

it('will not follow a different script found by the status probe', async () => {
  const f = fixture();
  await f.poll();
  f.flags.badStatusHash = true;
  assert.equal(await f.poll(), 'done');
  assert.equal(f.target.state, 'lost');
  assert.equal(f.target.launched, false);
  assert.deepEqual(f.remote, ['launch', 'status']);
});

it('never sends a launch if the durable guard was refused or the database answered with an error', async () => {
  for (const flag of ['markerRejected', 'markerFailed'] as const) {
    const f = fixture();
    f.flags[flag] = true;
    await f.poll();
    assert.deepEqual(f.remote, []);
  }
});

it('a definitely refused launch fails instead of entering recovery', async () => {
  const f = fixture();
  f.flags.definiteRefusal = true;
  assert.equal(await f.poll(), 'done');
  assert.equal(f.target.state, 'failed');
  assert.equal(f.target.errorCode, 'start_failed');
  assert.deepEqual(f.remote, ['launch']);
});

it('a generic nonzero launch exit is not definitive and can be acknowledged by its original status', async () => {
  const f = fixture();
  f.flags.ambiguousExit = true;
  assert.equal(await f.poll(), 'quiet');
  assert.equal(f.target.launched, false);
  assert.equal(await f.poll(), 'quiet');
  assert.equal(f.target.launched, true);
  assert.deepEqual(f.remote, ['launch', 'status']);
});

it('an acknowledgement whose guarded write was rejected does not permit downstream work', async () => {
  const f = fixture();
  await f.poll();
  f.run.cancelRequestedAt = new Date();
  f.flags.acknowledgementRejected = true;
  assert.equal(await f.poll(), 'quiet');
  assert.equal(f.target.launched, false);
  assert.deepEqual(f.remote, ['launch', 'status']);
});

it('a missing unacknowledged step past its recovery window is lost even with a cancel request', async () => {
  const f = fixture();
  await f.poll();
  f.target.launchAttemptedAt = new Date(Date.now() - 61_000);
  f.flags.missing = true;
  f.run.cancelRequestedAt = new Date();
  assert.equal(await f.poll(), 'done');
  assert.equal(f.target.state, 'lost');
  assert.deepEqual(f.remote, ['launch', 'status']);
});

it('a mismatch before dispatch remains a refusal', async () => {
  const f = fixture();
  f.flags.mismatch = true;
  await f.poll();
  assert.equal(f.target.state, 'failed');
  assert.equal(f.target.errorCode, 'host_key_mismatch');
  assert.deepEqual(f.remote, []);
});

it('a mismatch after acknowledgement keeps the refusal code but loses the result', async () => {
  const f = fixture();
  f.target.launched = true;
  f.flags.mismatch = true;
  assert.equal(await f.poll(), 'done');
  assert.equal(f.target.state, 'lost');
  assert.equal(f.target.errorCode, 'host_key_mismatch');
  assert.deepEqual(f.remote, []);
});

it('an operator cancel request cannot hide lost targets in the final run state or audit', async () => {
  for (const [otherSucceeded, expected] of [
    [false, 'failed'],
    [true, 'partial'],
  ] as const) {
    const f = fixture();
    f.target.state = 'lost';
    f.run.cancelRequestedAt = new Date();
    f.flags.otherSucceeded = otherSucceeded;
    await f.runner().finalizeRun('run');
    assert.equal(f.run.state, expected);
    const event = f.audit.at(0);
    assert.ok(event);
    assert.equal(event.details['lost'], 1);
    assert.equal(event.details['state'], expected);
  }
});
