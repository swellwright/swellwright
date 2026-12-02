import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';

import {
  HostKeyMismatchError,
  SshAuthError,
  SshConnectError,
  SshConnectionLostError,
  SshExecError,
  SshInputError,
  SshStepError,
  SshTimeoutError,
} from './errors.js';
import {
  OS_READ_BOOT,
  OS_READ_HELPER_SHA256,
  OS_READ_HELPER_SOURCE,
} from './retained-os-read-host.js';
import {
  RetainedRefusedError,
  RetainedUnconfirmedError,
  awaitOsReadExit,
  createReleaseClaims,
  observeOsRead,
  osReadBindingDigest,
  osReadOperationDigest,
  osReadToken,
  prepareOsRead,
  releaseOsReadOnce,
  restorePreparedOsRead,
  startOsReadObservation,
} from './retained-os-read.js';
import type {
  OsReadAuthority,
  OsReadExitProof,
  OsReadObservation,
  OsReadStep,
  PreparedOsRead,
} from './retained-os-read.js';
import {
  FINGERPRINT,
  OTHER_FINGERPRINT,
  SimulatedHost,
  fakeConnection,
  cleanupVerdict,
  parseRetainedFixture,
  pinnedTarget,
  pinnedTargetOf,
  reframe,
} from './retained-os-read.test.support.js';
import type { FakeOptions } from './retained-os-read.test.support.js';
import { recoverRetainedStep } from './retained-step-recovery.js';
import type { SshTarget, SudoOptions } from './types.js';

let counter = 0;
const authority = (): OsReadAuthority => {
  counter += 1;
  return {
    attemptId: `attempt-${String(counter)}`,
    destinationId: 'destination-1',
    destinationRevision: 3,
    accessId: 'access-1',
    accessRevision: 2,
  };
};

const BOOT = '01234567-89ab-cdef-0123-456789abcdef';
const SUDO: SudoOptions = { password: 'synthetic-sudo-secret' };
const NOW = 1_800_000_000_000;
/** The monotonic clock of the tests: it only ever goes forward, and only natural passage of time moves it. */
const mono = { value: 1_000_000 };
/** Natural passage of time: the wall clock and the monotonic clock advance together. */
function elapseBy(now: { value: number }, ms: number): void {
  now.value += ms;
  mono.value += ms;
}

function setup(
  sim: SimulatedHost,
  now: { value: number },
  options: FakeOptions = {},
  target?: SshTarget,
  sudo: SudoOptions | null = SUDO,
) {
  const fake = fakeConnection(sim, options);
  let connects = 0;
  const targets: SshTarget[] = [];
  const host = {
    target: target ?? pinnedTarget(),
    ...(sudo === null ? {} : { sudo }),
    // The independently supplied expectation of the first prepare (ignored by release and observe).
    expected: { bootId: BOOT, hostFingerprint: FINGERPRINT, loginUid: options.loginUid ?? 1001 },
    // Emulates the SSH handshake: a key that is not in the pinned list ends the connection before any credential.
    connect: (t: SshTarget) => {
      connects += 1;
      targets.push(t);
      const pins = t.hostKey.mode === 'pinned' ? t.hostKey.fingerprints : [];
      const presented = fake.connection.hostKey.fingerprintSha256;
      if (!pins.includes(presented))
        return Promise.reject(new HostKeyMismatchError(pins, presented));
      return Promise.resolve(fake.connection);
    },
    now: () => now.value,
    mono: () => mono.value,
  };
  return { fake, host, connects: () => connects, targets: () => targets };
}

describe('the retained os-release read adapter', () => {
  let sim: SimulatedHost;
  const now = { value: NOW };

  before(async () => {
    sim = await SimulatedHost.start('sudo', 1001);
  });
  after(() => {
    sim.close();
  });
  const fresh = (options?: FakeOptions, sudo: SudoOptions | null = SUDO, target?: SshTarget) =>
    setup(sim, now, options, target, sudo);

  async function prepared(options?: FakeOptions): Promise<{ record: PreparedOsRead; id: string }> {
    await sim.send({ op: 'reset' });
    const id = authority();
    const { host } = fresh(options);
    const record = await prepareOsRead({ ...host, authority: id });
    return { record, id: id.attemptId };
  }

  describe('before anything is sent', () => {
    it('packages one exact helper and a fixed bootstrap', () => {
      assert.match(OS_READ_HELPER_SHA256, /^[0-9a-f]{64}$/u);
      assert.ok(!OS_READ_HELPER_SOURCE.includes('`'));
      assert.ok(!OS_READ_HELPER_SOURCE.includes('${'));
      assert.match(OS_READ_HELPER_SOURCE, /^[\n\u0020-\u007e]*$/u);
      assert.ok(Buffer.byteLength(OS_READ_HELPER_SOURCE) < 200_000);
      assert.ok(!OS_READ_BOOT.includes("'"));
    });

    it('computes digests that the host helper reproduces', () => {
      assert.equal(
        osReadOperationDigest('a'.repeat(64), 'attempt-a'),
        '252618d90317384357ff3e8525bf86a74224914c7d1a27b6a03df050ac4756b8',
      );
      assert.equal(osReadToken('attempt-a'), '55b6d2acab035b0908d4688dbd055465');
    });

    it('refuses an unpinned or empty pinned policy before a connection exists', async () => {
      for (const hostKey of [
        { mode: 'discover' as const },
        { mode: 'pinned' as const, fingerprints: [] },
      ]) {
        const { host, connects } = setup(sim, now, {}, { ...pinnedTarget(), hostKey });
        await assert.rejects(
          prepareOsRead({ ...host, authority: authority() }),
          (error: unknown) => error instanceof SshInputError,
        );
        assert.equal(connects(), 0);
      }
    });

    it('refuses a plain user: there is no proof of a privilege transition', async () => {
      const { host, fake } = fresh({ loginUid: 1001 }, null);
      await assert.rejects(
        prepareOsRead({ ...host, authority: authority() }),
        (error: unknown) => error instanceof SshInputError,
      );
      assert.equal(fake.helperCalls().length, 0);
      assert.equal(fake.closed, true);
    });

    it('refuses root together with sudo options, and sudo whose UID is not root', async () => {
      const root = fresh({ loginUid: 0 }, SUDO);
      await assert.rejects(
        prepareOsRead({ ...root.host, authority: authority() }),
        (error: unknown) => error instanceof SshInputError,
      );
      assert.equal(root.fake.helperCalls().length, 0);
      const elevated = fresh({ loginUid: 1001 });
      const exec = elevated.fake.connection.exec.bind(elevated.fake.connection);
      (elevated.fake.connection as unknown as { exec: unknown }).exec = (
        command: string,
        options: object,
      ) =>
        command.includes('SUDO_UID')
          ? Promise.resolve({ stdout: '1001\n', stderr: '', code: 0, stdoutTruncated: false })
          : exec(command, options);
      await assert.rejects(
        prepareOsRead({ ...elevated.host, authority: authority() }),
        (error: unknown) => error instanceof SshStepError,
      );
      assert.equal(elevated.fake.helperCalls().length, 0);
    });

    it('refuses a host key that is not pinned, and a malformed authority', async () => {
      const { host, fake } = fresh({ fingerprint: OTHER_FINGERPRINT });
      await assert.rejects(
        prepareOsRead({ ...host, authority: authority() }),
        (error: unknown) => error instanceof HostKeyMismatchError,
      );
      assert.equal(fake.helperCalls().length, 0);
      const good = fresh();
      for (const bad of [
        { ...authority(), attemptId: 'Bad Id' },
        { ...authority(), destinationRevision: 0 },
        { ...authority(), accessRevision: 1.5 },
        { ...authority(), accessId: 'a\nb' },
        { ...authority(), extra: 1 },
      ]) {
        await assert.rejects(
          prepareOsRead({ ...good.host, authority: bad }),
          (error: unknown) => error instanceof SshInputError,
        );
      }
      assert.equal(good.fake.helperCalls().length, 0);
    });
  });

  describe('prepare', () => {
    it('captures the original binding without any workload, for sudo and for root', async () => {
      for (const root of [false, true]) {
        const world = await SimulatedHost.start(root ? 'root' : 'sudo', root ? 0 : 1001);
        try {
          const { host, fake } = setup(
            world,
            now,
            { loginUid: root ? 0 : 1001 },
            undefined,
            root ? null : SUDO,
          );
          const id = authority();
          const record = await prepareOsRead({ ...host, authority: id });
          assert.equal(record.binding.scope, root ? 'root' : 'sudo');
          assert.equal(record.binding.loginUid, root ? 0 : 1001);
          assert.equal(record.binding.effectiveUid, 0);
          assert.equal(record.binding.destinationRevision, 3);
          assert.equal(record.binding.accessRevision, 2);
          assert.equal(
            record.binding.expectedSha256,
            osReadOperationDigest(OS_READ_HELPER_SHA256, id.attemptId),
          );
          assert.equal(record.bindingDigest, osReadBindingDigest(record.binding));
          assert.equal(record.hostFingerprint, FINGERPRINT);
          assert.equal(record.generation, 1);
          assert.equal(record.expiresAtMs, NOW + 120_000);
          assert.ok(Object.isFrozen(record));
          assert.deepEqual(restorePreparedOsRead(JSON.parse(JSON.stringify(record))), record);
          assert.equal(fake.helperCalls().length, 1);
          const call = fake.helperCalls()[0];
          assert.ok(call);
          assert.equal(call.mode, 'prepare');
          assert.equal(call.sourceMatches, true);
          assert.ok(call.command.startsWith('/usr/bin/python3 -I -c '));
          assert.ok(call.command.endsWith(` ${OS_READ_HELPER_SHA256} prepare`));
          assert.ok(call.request?.startsWith('PREPARE\n'));
          // The sudo password is only the exec option; neither the command nor the request carries a secret.
          for (const secret of ['synthetic-sudo-secret', 'synthetic-login-secret']) {
            assert.ok(!call.command.includes(secret));
            assert.ok(!call.request?.includes(secret));
          }
          assert.deepEqual(call.options.sudo, root ? undefined : SUDO);
          assert.equal(fake.closed, true);
          // No workload was dispatched: the journal is still empty.
          const reply = await world.send({ op: 'inspect' });
          assert.equal(reply['records'], 0);
          assert.equal(reply['state'], 'ready');
        } finally {
          world.close();
        }
      }
    });

    it('turns a definite helper refusal into a refusal and a repeated attempt into "exists"', async () => {
      const { host } = fresh();
      const id = authority();
      await prepareOsRead({ ...host, authority: id });
      await assert.rejects(
        prepareOsRead({ ...host, authority: id }),
        (error: unknown) => error instanceof RetainedRefusedError && error.reason === 'exists',
      );
    });

    it('treats every unusable answer as unconfirmed, never as success', async () => {
      await sim.send({ op: 'reset' });
      const captured: { frame?: Buffer } = {};
      const first = fresh({
        override: (mode, _request, genuine) => {
          if (mode === 'prepare' && genuine !== undefined) captured.frame ??= genuine;
          return genuine;
        },
      });
      await prepareOsRead({ ...first.host, authority: authority() });
      const good = captured.frame;
      assert.ok(good);
      const text = good.toString('latin1');
      const variants: Record<string, Buffer | null | 'lost'> = {
        nothing: null,
        lost: 'lost',
        truncated: good.subarray(0, good.length - 7),
        trailing: Buffer.concat([good, Buffer.from('x\n')]),
        'no end': Buffer.from(text.replace(/SWRET\/1 END \d+\n$/u, ''), 'latin1'),
        'wrong count': Buffer.from(text.replace(/END (\d+)/u, 'END 99'), 'latin1'),
        'non ascii': Buffer.from(text.replace('attempt=', 'attempt=\u00e9'), 'latin1'),
        'peer differs': reframe(good, (lines) =>
          lines.map((l) => (l.startsWith('peer=') ? 'peer=pidfd-v1:1:2' : l)),
        ),
        'peer wrong scheme': reframe(good, (lines) =>
          lines.map((l) => (l.startsWith('peer=') ? l.replace('pidfd-v1', 'pid-v1') : l)),
        ),
        'digest differs': reframe(good, (lines) =>
          lines.map((l) => (l.startsWith('digest=') ? `digest=${'0'.repeat(64)}` : l)),
        ),
        'binding differs': reframe(good, (lines) =>
          lines.map((l) => (l.startsWith('binding=') ? `binding=${'0'.repeat(64)}` : l)),
        ),
        'attempt differs': reframe(good, (lines) =>
          lines.map((l) => (l.startsWith('attempt=') ? 'attempt=other' : l)),
        ),
        'login differs': reframe(good, (lines) =>
          lines.map((l) => (l.startsWith('login=') ? 'login=1002' : l)),
        ),
        'scope differs': reframe(good, (lines) =>
          lines.map((l) => (l.startsWith('scope=') ? 'scope=root' : l)),
        ),
        'euid differs': reframe(good, (lines) =>
          lines.map((l) => (l.startsWith('euid=') ? 'euid=1' : l)),
        ),
        'unit differs': reframe(good, (lines) =>
          lines.map((l) =>
            l.startsWith('unit=') ? `unit=sw-retained-os-${'1'.repeat(32)}.service` : l,
          ),
        ),
        'generation differs': reframe(good, (lines) =>
          lines.map((l) => (l.startsWith('gen=') ? 'gen=2' : l)),
        ),
        'bad boot': reframe(good, (lines) =>
          lines.map((l) => (l.startsWith('boot=') ? 'boot=nope' : l)),
        ),
        'extra field': reframe(good, (lines) => [...lines, 'extra=1']),
        'extra record': reframe(good, (lines) => [...lines, 'r 0 1 member-populated']),
        'missing field': reframe(good, (lines) => lines.filter((l) => !l.startsWith('workdir='))),
        'duplicate field': reframe(good, (lines) => [...lines, 'gen=1']),
        'wrong kind': Buffer.from(text.replace('PREPARED', 'RELEASED'), 'latin1'),
        'keeper origin refusal': reframe(good, () => [
          'SWRET/1 REFUSED',
          'reason=exists',
          'origin=keeper',
        ]),
        'bad reason': reframe(good, () => ['SWRET/1 REFUSED', 'reason=Exists!', 'origin=helper']),
        oversized: Buffer.alloc(9000, 0x61),
      };
      for (const [name, answer] of Object.entries(variants)) {
        const { host, fake } = fresh({ override: () => answer });
        await assert.rejects(
          prepareOsRead({ ...host, authority: authority() }),
          (error: unknown) => error instanceof RetainedUnconfirmedError,
          name,
        );
        assert.equal(fake.closed, true, name);
      }
      const failed = fresh({ helperStatus: 2 });
      await assert.rejects(
        prepareOsRead({ ...failed.host, authority: authority() }),
        (error: unknown) => error instanceof RetainedUnconfirmedError,
      );
      const timeout = fresh();
      (timeout.fake.connection as unknown as { execRaw: unknown }).execRaw = () =>
        Promise.reject(new SshTimeoutError('exec', 30_000));
      await assert.rejects(
        prepareOsRead({ ...timeout.host, authority: authority() }),
        (error: unknown) => error instanceof RetainedUnconfirmedError,
      );
    });

    it('turns a helper refusal frame into a typed refusal', async () => {
      const { host } = fresh({
        override: () =>
          Buffer.from('SWRET/1 REFUSED\nreason=unsupported-host\norigin=helper\nSWRET/1 END 3\n'),
      });
      await assert.rejects(
        prepareOsRead({ ...host, authority: authority() }),
        (error: unknown) =>
          error instanceof RetainedRefusedError && error.reason === 'unsupported-host',
      );
    });
  });

  describe('restore and expiry', () => {
    it('re-validates every field, every digest and the helper revision', async () => {
      const { record } = await prepared();
      const plain = JSON.parse(JSON.stringify(record)) as Record<string, unknown>;
      assert.deepEqual(restorePreparedOsRead(plain), record);
      type Plain = Record<string, unknown>;
      const sub = (value: Plain, key: string): Plain => value[key] as Plain;
      const mutations: [string, (value: Plain) => void][] = [
        [
          'extra key',
          (v) => {
            v['extra'] = 1;
          },
        ],
        [
          'missing key',
          (v) => {
            delete v['inputId'];
          },
        ],
        [
          'version',
          (v) => {
            v['version'] = 2;
          },
        ],
        [
          'operation',
          (v) => {
            v['operation'] = 'other';
          },
        ],
        [
          'helper revision',
          (v) => {
            v['helperSha256'] = '0'.repeat(64);
          },
        ],
        [
          'fingerprint',
          (v) => {
            v['hostFingerprint'] = 'SHA256:short';
          },
        ],
        [
          'binding digest',
          (v) => {
            v['bindingDigest'] = '0'.repeat(64);
          },
        ],
        [
          'operation digest',
          (v) => {
            sub(v, 'binding')['expectedSha256'] = '0'.repeat(64);
          },
        ],
        [
          'attempt',
          (v) => {
            sub(v, 'binding')['attemptId'] = 'other';
          },
        ],
        [
          'revision',
          (v) => {
            sub(v, 'binding')['destinationRevision'] = 4;
          },
        ],
        [
          'scope',
          (v) => {
            sub(v, 'binding')['scope'] = 'user';
          },
        ],
        [
          'root with a login uid',
          (v) => {
            sub(v, 'binding')['scope'] = 'root';
          },
        ],
        [
          'effective uid',
          (v) => {
            sub(v, 'binding')['effectiveUid'] = 1;
          },
        ],
        [
          'boot',
          (v) => {
            sub(v, 'host')['bootId'] = 'x';
          },
        ],
        [
          'group',
          (v) => {
            sub(v, 'host')['groupId'] = 'cg-x';
          },
        ],
        [
          'pid',
          (v) => {
            sub(v, 'keeper')['pid'] = 0;
          },
        ],
        [
          'ticks',
          (v) => {
            sub(v, 'keeper')['startTicks'] = '-1';
          },
        ],
        [
          'unit',
          (v) => {
            sub(v, 'keeper')['unit'] = `sw-retained-os-${'1'.repeat(32)}.service`;
          },
        ],
        [
          'workdir',
          (v) => {
            sub(v, 'keeper')['workdir'] = '1:';
          },
        ],
        [
          'input',
          (v) => {
            v['inputId'] = 'in-1';
          },
        ],
        [
          'generation',
          (v) => {
            v['generation'] = 2;
          },
        ],
        [
          'expiry',
          (v) => {
            v['expiresAtMs'] = 1.5;
          },
        ],
        [
          'nested extra',
          (v) => {
            sub(v, 'host')['extra'] = 1;
          },
        ],
      ];
      for (const [name, mutate] of mutations) {
        const copy = JSON.parse(JSON.stringify(plain)) as Plain;
        mutate(copy);
        assert.throws(() => restorePreparedOsRead(copy), SshInputError, name);
      }
      const accessor = JSON.parse(JSON.stringify(plain)) as Record<string, unknown>;
      Object.defineProperty(accessor, 'inputId', { get: () => record.inputId, enumerable: true });
      assert.throws(() => restorePreparedOsRead(accessor), SshInputError);
      for (const bad of [null, 1, 'x', [], undefined]) {
        assert.throws(() => restorePreparedOsRead(bad), SshInputError);
      }
    });

    it('releases nothing and reads nothing once the keeper bound is near or past', async () => {
      const { record } = await prepared();
      const world = fresh();
      // 30 seconds left: the release window is closed, the observation still open (checked in revision 4).
      elapseBy(now, 90_000);
      assert.deepEqual(await releaseOsReadOnce({ ...world.host, prepared: record }), {
        kind: 'refused',
        reason: 'expired',
      });
      assert.equal(world.connects(), 0);
      elapseBy(now, 30_000);
      const observation = startOsReadObservation(record);
      const expired = await observeOsRead({
        ...world.host,
        prepared: record,
        observation,
      });
      assert.equal(expired.diagnostic, 'expired');
      assert.equal(expired.observation, observation);
      assert.equal(world.connects(), 0);
      now.value = NOW;
    });
  });

  describe('release', () => {
    it('is dispatched once; a second call never reaches the host', async () => {
      const { record } = await prepared();
      const world = fresh();
      assert.deepEqual(await releaseOsReadOnce({ ...world.host, prepared: record }), {
        kind: 'released',
      });
      assert.deepEqual(await releaseOsReadOnce({ ...world.host, prepared: record }), {
        kind: 'refused',
        reason: 'already-attempted',
      });
      assert.equal(world.fake.helperCalls().length, 1);
      assert.equal(world.connects(), 1);
      assert.equal(world.fake.helperCalls()[0]?.mode, 'release');
      assert.ok(world.fake.helperCalls()[0]?.request?.startsWith('RELEASE\n'));
      assert.equal(world.fake.closed, true);
      const inspected = (await sim.send({ op: 'inspect' }))['calls'] as string[];
      assert.deepEqual(
        inspected.filter((name) => name === 'spawn_gated'),
        ['spawn_gated'],
      );
    });

    it('never repeats an unconfirmed release, whatever made it unconfirmed', async () => {
      const cases: Record<string, FakeOptions> = {
        'reply lost': { override: () => null },
        'connection lost': { override: () => 'lost' },
        'exit status': { helperStatus: 3 },
        'foreign identity': {
          override: (_m, _r, genuine) =>
            genuine === undefined
              ? null
              : reframe(genuine, (lines) =>
                  lines.map((l) => (l.startsWith('group=') ? 'group=cg-1' : l)),
                ),
        },
        'wrong kind': {
          override: (_m, _r, genuine) =>
            genuine === undefined
              ? null
              : Buffer.from(genuine.toString('latin1').replace('RELEASED', 'OBSERVED'), 'latin1'),
        },
        truncated: {
          override: (_m, _r, genuine) => genuine?.subarray(0, 30) ?? null,
        },
      };
      for (const [name, options] of Object.entries(cases)) {
        const { record } = await prepared();
        const world = fresh(options);
        assert.deepEqual(
          await releaseOsReadOnce({ ...world.host, prepared: record }),
          { kind: 'unconfirmed' },
          name,
        );
        assert.deepEqual(
          await releaseOsReadOnce({ ...world.host, prepared: record }),
          { kind: 'refused', reason: 'already-attempted' },
          name,
        );
        assert.equal(world.fake.helperCalls().length, 1, name);
      }
    });

    it('reports a keeper refusal as a refusal (a repeat request reaches the keeper only from another process)', async () => {
      const { record } = await prepared();
      const world = fresh();
      assert.equal((await releaseOsReadOnce({ ...world.host, prepared: record })).kind, 'released');
      // A restarted client has no memory of the first request; the keeper still refuses.
      const direct = await sim.frame({
        op: 'exec',
        mode: 'release',
        request: world.fake.helperCalls()[0]?.request ?? '',
      });
      assert.match(direct?.toString('latin1') ?? '', /REFUSED\nreason=consumed\norigin=keeper/u);
    });

    it('does not consume the attempt when nothing was sent', async () => {
      const { record } = await prepared();
      // The original pin is not listed by the supplied target: refused before any connection exists.
      const unlisted = fresh(
        { fingerprint: OTHER_FINGERPRINT },
        SUDO,
        pinnedTargetOf([OTHER_FINGERPRINT]),
      );
      assert.deepEqual(await releaseOsReadOnce({ ...unlisted.host, prepared: record }), {
        kind: 'refused',
        reason: 'host-key-changed',
      });
      assert.equal(unlisted.connects(), 0);
      // Listed together with another key: the handshake itself is constrained to the ORIGINAL pin only.
      const changedKey = fresh(
        { fingerprint: OTHER_FINGERPRINT },
        SUDO,
        pinnedTarget([OTHER_FINGERPRINT]),
      );
      await assert.rejects(
        releaseOsReadOnce({ ...changedKey.host, prepared: record }),
        HostKeyMismatchError,
      );
      assert.equal(changedKey.connects(), 1);
      assert.deepEqual(changedKey.targets()[0]?.hostKey, {
        mode: 'pinned',
        fingerprints: [FINGERPRINT],
      });
      assert.equal(changedKey.fake.helperCalls().length, 0);
      assert.equal(changedKey.fake.calls.length, 0);
      const wrongScope = fresh({ loginUid: 1002 });
      assert.deepEqual(await releaseOsReadOnce({ ...wrongScope.host, prepared: record }), {
        kind: 'refused',
        reason: 'scope-changed',
      });
      assert.equal(wrongScope.fake.helperCalls().length, 0);
      const refused = fresh({
        override: () =>
          Buffer.from('SWRET/1 REFUSED\nreason=boot-mismatch\norigin=helper\nSWRET/1 END 3\n'),
      });
      assert.deepEqual(await releaseOsReadOnce({ ...refused.host, prepared: record }), {
        kind: 'refused',
        reason: 'boot-mismatch',
      });
      assert.deepEqual(await releaseOsReadOnce({ ...refused.host, prepared: record }), {
        kind: 'refused',
        reason: 'already-attempted',
      });
      const { record: another } = await prepared();
      const failing = fresh();
      failing.host.connect = () => Promise.reject(new SshTimeoutError('connect', 1));
      await assert.rejects(releaseOsReadOnce({ ...failing.host, prepared: another }));
      assert.equal(failing.fake.helperCalls().length, 0);
      // Nothing was sent, so the attempt was not consumed: a later call can still release.
      const healthy = fresh();
      assert.deepEqual(await releaseOsReadOnce({ ...healthy.host, prepared: another }), {
        kind: 'released',
      });
    });

    it('does not spend the attempt when the connection refuses the input locally', async () => {
      const { record } = await prepared();
      const rejecting = fresh();
      (rejecting.fake.connection as unknown as { execRaw: unknown }).execRaw = () =>
        Promise.reject(new SshInputError('fixture: refused before sending'));
      await assert.rejects(
        releaseOsReadOnce({ ...rejecting.host, prepared: record }),
        SshInputError,
      );
      const healthy = fresh();
      assert.deepEqual(await releaseOsReadOnce({ ...healthy.host, prepared: record }), {
        kind: 'released',
      });
    });

    it('rejects a tampered record before connecting', async () => {
      const { record } = await prepared();
      const world = fresh();
      const forged = JSON.parse(JSON.stringify(record)) as { binding: Record<string, unknown> };
      forged.binding['accessRevision'] = 9;
      await assert.rejects(releaseOsReadOnce({ ...world.host, prepared: forged }), SshInputError);
      assert.equal(world.connects(), 0);
    });
  });

  describe('observation through the retained step intake', () => {
    async function release(record: PreparedOsRead): Promise<void> {
      const world = fresh();
      assert.equal((await releaseOsReadOnce({ ...world.host, prepared: record })).kind, 'released');
    }

    async function round(
      record: PreparedOsRead,
      observation: OsReadObservation,
      options?: FakeOptions,
    ) {
      const world = fresh(options);
      const result = await observeOsRead({ ...world.host, prepared: record, observation });
      return { ...result, world };
    }

    function batchOf(step: OsReadStep) {
      assert.ok(step.acceptedBatch, 'an accepted observation must supply its original batch');
      return step.acceptedBatch;
    }

    it('follows prepare, one release and a bounded read to a confirmed cleanup, over new connections', async () => {
      const { record } = await prepared();
      let observation = startOsReadObservation(record);
      let step = await round(record, observation);
      assert.equal(step.diagnostic, 'no-new');
      assert.ok(!('acceptedBatch' in step));
      assert.equal(step.world.fake.helperCalls()[0]?.request?.includes('from=0\nupto=32\n'), true);
      await release(record);
      step = await round(record, observation);
      assert.equal(step.diagnostic, 'accepted');
      assert.deepEqual(batchOf(step), {
        attemptId: record.binding.attemptId,
        origin: observation.origin,
        generation: 1,
        from: 0,
        to: 2,
        records: [
          { position: 0, sequence: 1, observation: { kind: 'member-populated' } },
          { position: 1, sequence: 2, observation: { kind: 'admission-closed' } },
        ],
      });
      observation = step.observation;
      assert.equal(observation.reader.cursor, 2);
      assert.deepEqual(observation.reader.assessment.outcome, { kind: 'unknown' });
      assert.equal(observation.reader.assessment.quiescenceProved, false);
      assert.equal(observation.sample, undefined);
      step = await round(record, observation);
      assert.equal(step.diagnostic, 'no-new');
      assert.ok(!('acceptedBatch' in step));
      await sim.send({ op: 'advance', status: ['exit', 0] });
      step = await round(record, observation);
      assert.equal(step.diagnostic, 'accepted');
      const batch = batchOf(step);
      assert.deepEqual(batch, {
        attemptId: record.binding.attemptId,
        origin: observation.origin,
        generation: 1,
        from: 2,
        to: 6,
        records: [
          { position: 2, sequence: 3, observation: { kind: 'exit-observed', code: 0 } },
          { position: 3, sequence: 4, observation: { kind: 'recursive-empty' } },
          {
            position: 4,
            sequence: 5,
            observation: { kind: 'cleanup-recheck', inputId: record.inputId },
          },
          {
            position: 5,
            sequence: 6,
            observation: { kind: 'cleanup-ack', inputId: record.inputId, recheckSequence: 5 },
          },
        ],
      });
      assert.equal(Reflect.set(batch, 'from', 0), false);
      assert.equal(Reflect.set(batch.records, 'length', 0), false);
      const [exit] = batch.records;
      assert.ok(exit);
      assert.equal(Reflect.set(exit, 'sequence', 1), false);
      assert.equal(Reflect.set(exit.observation, 'code', 17), false);
      observation = step.observation;
      const { assessment } = observation.reader;
      assert.deepEqual(assessment.outcome, { kind: 'exit', code: 0 });
      assert.equal(assessment.quiescenceProved, true);
      assert.equal(assessment.cleanupConfirmed, true);
      assert.equal(assessment.blocked, false);
      assert.deepEqual(observation.sample, {
        id: 'ubuntu',
        versionId: '24.04',
        sha256: 'b'.repeat(64),
      });
      assert.equal(observation.reader.cursor, 6);
    });

    it('preserves the accepted conflicting batch as one boundary without promoting historical facts', async () => {
      const { record } = await prepared();
      await release(record);
      const first = await round(record, startOsReadObservation(record));
      await sim.send({ op: 'advance', status: ['exit', 0] });
      const conflict = await round(record, first.observation, {
        override: (_mode, _request, genuine) =>
          genuine === undefined
            ? undefined
            : reframe(genuine, (lines) =>
                lines.map((line) =>
                  line.startsWith('r 5 6 cleanup-ack ') ? 'r 5 31 kill-observed' : line,
                ),
              ),
      });
      assert.equal(conflict.diagnostic, 'accepted');
      assert.equal(conflict.observation.reader.cursor, 6);
      assert.equal(conflict.observation.reader.assessment.blocked, true);
      assert.equal(conflict.observation.sample, undefined);
      assert.deepEqual(batchOf(conflict), {
        attemptId: record.binding.attemptId,
        origin: first.observation.origin,
        generation: 1,
        from: 2,
        to: 6,
        records: [
          { position: 2, sequence: 3, observation: { kind: 'exit-observed', code: 0 } },
          { position: 3, sequence: 4, observation: { kind: 'recursive-empty' } },
          {
            position: 4,
            sequence: 5,
            observation: { kind: 'cleanup-recheck', inputId: record.inputId },
          },
          { position: 5, sequence: 31, observation: { kind: 'kill-observed' } },
        ],
      });

      // The boundary and context here are fixture inputs, not authority derived from the returned batch.
      const context = { binding: record.binding, host: record.host, inputId: record.inputId };
      const original = { generation: record.generation, context };
      const verified = { length: 6, breaks: [] };
      const toIntake = ({ from, to, generation, records }: ReturnType<typeof batchOf>) => ({
        from,
        to,
        generation,
        records,
        context,
      });
      const prefix = toIntake(batchOf(first));
      const suffix = toIntake(batchOf(conflict));
      const recovered = recoverRetainedStep({ original, verified, batches: [prefix, suffix] });
      assert.equal(recovered.acceptedLength, 6);
      assert.equal(recovered.factsThrough, 2);
      assert.ok(recovered.unresolved.includes('conflicting-evidence'));
      assert.deepEqual(recovered.historical, {
        outcome: { kind: 'unknown' },
        quiescenceProved: false,
        cleanupConfirmed: false,
      });

      // A boundary-changing control shows why preserving the whole batch matters.
      const rechunked = recoverRetainedStep({
        original,
        verified,
        batches: [
          prefix,
          { ...suffix, to: 5, records: suffix.records.slice(0, 3) },
          { ...suffix, from: 5, records: suffix.records.slice(3) },
        ],
      });
      assert.equal(rechunked.factsThrough, 5);
      assert.deepEqual(rechunked.historical.outcome, { kind: 'exit', code: 0 });
      assert.equal(rechunked.historical.quiescenceProved, true);
    });

    it('only ever observes: no request but OBSERVE is sent, and no connection is reused', async () => {
      const { record } = await prepared();
      await release(record);
      const seen = new Set<object>();
      let observation = startOsReadObservation(record);
      const modes: string[] = [];
      const commands: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        const world = fresh();
        const result = await observeOsRead({ ...world.host, prepared: record, observation });
        observation = result.observation;
        for (const call of world.fake.helperCalls()) {
          modes.push(call.mode ?? '');
          commands.push(call.request?.split('\n')[0] ?? '');
        }
        assert.ok(!seen.has(world.fake.connection));
        seen.add(world.fake.connection);
        assert.equal(world.fake.closed, true);
      }
      assert.deepEqual(modes, ['observe', 'observe', 'observe']);
      assert.deepEqual(commands, ['OBSERVE', 'OBSERVE', 'OBSERVE']);
      const inspect = await sim.send({ op: 'inspect' });
      assert.equal(inspect['records'], 2);
    });

    it('names a bounded failure reason for every round that proves nothing, and never anything else', async () => {
      const { record } = await prepared();
      await release(record);
      const start = startOsReadObservation(record);
      const frameOf = (lines: string[]) =>
        Buffer.from(`${[...lines, `SWRET/1 END ${String(lines.length)}`].join('\n')}\n`, 'ascii');
      const fault = (stage: string, cause: string) =>
        frameOf(['SWRET/1 FAULT', `stage=${stage}`, `cause=${cause}`]);
      const refusal = (reason: string, origin: string) =>
        frameOf(['SWRET/1 REFUSED', `reason=${reason}`, `origin=${origin}`]);
      const reasons: [string, FakeOptions, string, string | undefined][] = [
        ['exec lost', { override: () => 'lost' }, 'unconfirmed', 'exec-lost'],
        ['silent, status 1', { override: () => null }, 'unconfirmed', 'helper-exit'],
        [
          'fault frame read/timeout',
          { helperStatus: 1, override: () => fault('read', 'timeout') },
          'unconfirmed',
          'helper-fault:read:timeout',
        ],
        [
          'fault frame recheck/subprocess',
          { helperStatus: 1, override: () => fault('recheck', 'subprocess') },
          'unconfirmed',
          'helper-fault:recheck:subprocess',
        ],
        [
          'fault frame with a stage outside the closed set',
          { helperStatus: 1, override: () => fault('../etc/secret', 'timeout') },
          'unconfirmed',
          'helper-exit',
        ],
        [
          'fault frame with a cause outside the closed set',
          { helperStatus: 1, override: () => fault('read', 'password=hunter2') },
          'unconfirmed',
          'helper-exit',
        ],
        [
          'fault frame with well-formed but unlisted words',
          { helperStatus: 1, override: () => fault('secretstage', 'timeout') },
          'unconfirmed',
          'helper-exit',
        ],
        [
          'fault frame with a well-formed but unlisted cause',
          { helperStatus: 1, override: () => fault('read', 'hunter') },
          'unconfirmed',
          'helper-exit',
        ],
        [
          'a fault frame under status 0 is not an answer',
          { helperStatus: 0, override: () => fault('read', 'timeout') },
          'invalid-evidence',
          'bad-frame',
        ],
        [
          'empty output under status 0',
          { override: () => Buffer.alloc(0) },
          'invalid-evidence',
          'empty-answer',
        ],
        [
          'garbage',
          { override: () => Buffer.from('not a frame\n', 'ascii') },
          'invalid-evidence',
          'bad-frame',
        ],
        [
          'helper refusal',
          { override: () => refusal('keeper-gone', 'helper') },
          'refused',
          'helper-refused:keeper-gone',
        ],
        [
          'keeper refusal',
          { override: () => refusal('range', 'keeper') },
          'refused',
          'keeper-refused:range',
        ],
        [
          'refusal with an unlisted reason',
          { override: () => refusal('some-new-reason', 'helper') },
          'refused',
          'helper-refused:other',
        ],
      ];
      for (const [name, options, diagnostic, failure] of reasons) {
        const step = await round(record, start, options);
        assert.equal(step.diagnostic, diagnostic, name);
        assert.equal(step.failure, failure, name);
        // Nothing the host printed is ever echoed into the reason.
        assert.match(step.failure ?? '', /^[a-z:-]+$/u, name);
        assert.ok(!(step.failure ?? '').includes('secret'), name);
      }
      // A good round names no failure at all.
      const good = await round(record, start);
      assert.equal(good.diagnostic, 'accepted');
      assert.ok(!('failure' in good));
    });

    it('names the session failure when no connection could be used, and never the error text', async () => {
      const { record } = await prepared();
      await release(record);
      const start = startOsReadObservation(record);
      const refused = async (error: Error) => {
        const world = fresh();
        world.host.connect = () => Promise.reject(error);
        return observeOsRead({ ...world.host, prepared: record, observation: start });
      };
      const cases: [Error, string][] = [
        [new SshConnectError('connect secret-host', 'reset'), 'session-connect:reset'],
        [new SshConnectError('connect secret-host', 'handshake'), 'session-connect:handshake'],
        [new SshAuthError('auth hunter2'), 'session-auth'],
        [new SshTimeoutError('connect', 20_000), 'session-timeout'],
        [new SshConnectionLostError(), 'session-lost'],
        [new HostKeyMismatchError([FINGERPRINT], OTHER_FINGERPRINT), 'session-host-key'],
        [new SshExecError('exec secret'), 'session-other'],
      ];
      for (const [error, failure] of cases) {
        const step = await refused(error);
        assert.equal(step.diagnostic, 'unconfirmed', failure);
        assert.equal(step.failure, failure);
      }
    });

    it('names an exec timeout and a lost channel apart, and a spent budget as such', async () => {
      const { record } = await prepared();
      await release(record);
      const start = startOsReadObservation(record);
      for (const [error, failure] of [
        [new SshTimeoutError('exec', 30_000), 'exec-timeout'],
        [new SshConnectionLostError(), 'exec-lost'],
        [new SshExecError('refused'), 'exec-error'],
      ] as const) {
        const world = fresh();
        (world.fake.connection as unknown as { execRaw: unknown }).execRaw = () =>
          Promise.reject(error);
        const step = await observeOsRead({ ...world.host, prepared: record, observation: start });
        assert.equal(step.diagnostic, 'unconfirmed');
        assert.equal(step.failure, failure);
      }
      const world = fresh();
      elapseBy(now, 121_000);
      const spent = await observeOsRead({ ...world.host, prepared: record, observation: start });
      assert.equal(spent.diagnostic, 'expired');
      assert.equal(spent.failure, 'budget-exhausted');
    });

    it('gives the exit watcher the same bounded reason when it has no answer', async () => {
      const { record } = await prepared();
      await release(record);
      const world = fresh({
        helperStatus: 1,
        override: () =>
          Buffer.from('SWRET/1 FAULT\nstage=wait\ncause=timeout\nSWRET/1 END 3\n', 'ascii'),
      });
      assert.deepEqual(await awaitOsReadExit({ ...world.host, prepared: record, waitSeconds: 5 }), {
        kind: 'unproved',
        reason: 'no-answer',
        failure: 'helper-fault:wait:timeout',
      });
      const silent = fresh({ override: () => 'lost' });
      assert.deepEqual(
        await awaitOsReadExit({ ...silent.host, prepared: record, waitSeconds: 5 }),
        {
          kind: 'unproved',
          reason: 'no-answer',
          failure: 'exec-lost',
        },
      );
    });

    it('never reconciles partial evidence across a gap', async () => {
      const { record } = await prepared();
      await release(record);
      let observation = (await round(record, startOsReadObservation(record))).observation;
      assert.equal(observation.reader.cursor, 2);
      // The next round proves nothing: the continuity is broken, pending proof is dropped, replay is required.
      const lost = await round(record, observation, { override: () => 'lost' });
      assert.equal(lost.diagnostic, 'unconfirmed');
      assert.ok(!('acceptedBatch' in lost));
      assert.equal(lost.observation.replayFrom, 0);
      assert.equal(lost.observation.reader.cursor, 2);
      assert.equal(lost.observation.reader.assessment.cleanupEligible, false);
      // The host finishes everything while the client is away.
      await sim.send({ op: 'advance', status: ['exit', 0] });
      const replay = await round(record, lost.observation);
      assert.equal(replay.diagnostic, 'replay-complete');
      assert.ok(!('acceptedBatch' in replay));
      assert.equal(replay.world.fake.helperCalls()[0]?.request?.includes('from=0\nupto=2\n'), true);
      assert.equal(replay.observation.replayFrom, undefined);
      observation = replay.observation;
      const after = await round(record, observation);
      assert.equal(after.diagnostic, 'accepted');
      const { assessment } = after.observation.reader;
      // The terminal fact is direct evidence; membership, empty and cleanup from after the gap are not joined to
      // the membership observed before it.
      assert.deepEqual(assessment.outcome, { kind: 'exit', code: 0 });
      assert.equal(assessment.quiescenceProved, false);
      assert.equal(assessment.cleanupEligible, false);
      assert.equal(assessment.cleanupConfirmed, false);
    });

    it('resumes a partial replay and keeps the prefix intact', async () => {
      const { record } = await prepared();
      await release(record);
      await sim.send({ op: 'advance', status: ['exit', 0] });
      let { observation } = await round(record, startOsReadObservation(record));
      assert.equal(observation.reader.cursor, 6);
      assert.equal(observation.reader.assessment.cleanupConfirmed, true);
      const lost = await round(record, observation, { override: () => 'lost' });
      observation = lost.observation;
      assert.equal(observation.replayFrom, 0);
      // Pending proof is gone; what was already established stays established.
      assert.equal(observation.reader.assessment.cleanupEligible, false);
      const replay = await round(record, observation);
      assert.equal(replay.diagnostic, 'replay-complete');
      assert.equal(replay.observation.reader.assessment.cleanupConfirmed, true);
    });

    it('refuses every unusable frame, drops continuity and sends nothing but observation', async () => {
      const { record } = await prepared();
      await release(record);
      const good = await round(record, startOsReadObservation(record));
      assert.equal(good.diagnostic, 'accepted');
      let genuine: Buffer | undefined;
      await round(record, startOsReadObservation(record), {
        override: (_m, _r, frame) => {
          genuine = frame;
          return frame;
        },
      });
      assert.ok(genuine);
      const frame = genuine;
      const text = frame.toString('latin1');
      const edit = (prefix: string, value: string): Buffer =>
        reframe(frame, (lines) => lines.map((l) => (l.startsWith(prefix) ? value : l)));
      const bad: Record<string, Buffer> = {
        truncated: frame.subarray(0, frame.length - 3),
        'no end': Buffer.from(text.replace(/SWRET\/1 END \d+\n$/u, ''), 'latin1'),
        trailing: Buffer.concat([frame, Buffer.from('r 2 3 member-populated\n')]),
        'non ascii': Buffer.from(text.replace('state=', 'state=\u00e9'), 'latin1'),
        oversized: Buffer.alloc(9000, 0x61),
        'peer differs': edit('peer=', 'peer=pidfd-v1:1:2'),
        'keeper differs': edit(
          'keeper=',
          `keeper=${String(record.keeper.pid + 1)}:${record.keeper.startTicks}`,
        ),
        'boot differs': edit('boot=', 'boot=ffffffff-ffff-ffff-ffff-ffffffffffff'),
        'invocation differs': edit('inv=', `inv=${'2'.repeat(32)}`),
        'group differs': edit('group=', 'group=cg-1'),
        'input differs': edit('input=', 'input=in-1-2-aaaaaaaaaaaaaaaa'),
        'workdir differs': edit('workdir=', 'workdir=1:2'),
        'binding differs': edit('binding=', `binding=${'0'.repeat(64)}`),
        'helper differs': edit('helper=', `helper=${'0'.repeat(64)}`),
        'generation differs': edit('gen=', 'gen=2'),
        'from differs': edit('from=', 'from=1'),
        'to beyond the request': edit('to=', 'to=40'),
        'bad state': edit('state=', 'state=zzzz'),
        'bad sample': edit('os_id=', 'os_id=Ubuntu!'),
        'unsupported kind': reframe(frame, (lines) =>
          lines.map((l) => l.replace('admission-closed', 'populated')),
        ),
        'skipped position': reframe(frame, (lines) =>
          lines.map((l) => l.replace('r 1 2 ', 'r 2 2 ')),
        ),
        'repeated sequence': reframe(frame, (lines) =>
          lines.map((l) => l.replace('r 1 2 ', 'r 1 1 ')),
        ),
        'record count': reframe(frame, (lines) => lines.filter((l) => !l.startsWith('r 1 '))),
        'extra field': reframe(frame, (lines) => {
          const records = lines.filter((l) => l.startsWith('r '));
          return [...lines.filter((l) => !l.startsWith('r ')), 'zzz=1', ...records];
        }),
        'refused frame as evidence': Buffer.from(
          'SWRET/1 REFUSED\nreason=range\norigin=keeper\nSWRET/1 END 3\n',
        ),
      };
      for (const [name, answer] of Object.entries(bad)) {
        const base = startOsReadObservation(record);
        const world = fresh({ override: () => answer });
        const result = await observeOsRead({ ...world.host, prepared: record, observation: base });
        assert.notEqual(result.diagnostic, 'accepted', name);
        assert.ok(!('acceptedBatch' in result), name);
        const allowed = name === 'oversized' ? ['unconfirmed'] : ['invalid-evidence', 'refused'];
        assert.ok(allowed.includes(result.diagnostic), `${name}: ${result.diagnostic}`);
        assert.equal(result.observation.replayFrom, undefined, name);
        assert.equal(result.observation.reader.cursor, 0, name);
        assert.ok(
          world.fake.helperCalls().every((call) => call.mode === 'observe'),
          name,
        );
        assert.equal(world.fake.closed, true, name);
      }
      // With evidence already accepted, an unusable round keeps the prefix but drops continuity.
      let empty: Buffer | undefined;
      await round(record, good.observation, {
        override: (_m, _r, frame) => {
          empty = frame;
          return frame;
        },
      });
      assert.ok(empty);
      const emptyFrame = empty;
      const tampered: [string, string][] = [
        ['peer=', 'peer=pidfd-v1:1:2'],
        ['group=', 'group=cg-1'],
        ['input=', 'input=in-1-2-aaaaaaaaaaaaaaaa'],
        ['binding=', `binding=${'0'.repeat(64)}`],
        ['from=', 'from=1'],
      ];
      for (const [prefix, value] of tampered) {
        const world = fresh({
          override: () =>
            reframe(emptyFrame, (lines) => lines.map((l) => (l.startsWith(prefix) ? value : l))),
        });
        const result = await observeOsRead({
          ...world.host,
          prepared: record,
          observation: good.observation,
        });
        assert.equal(result.diagnostic, 'invalid-evidence', prefix);
        assert.equal(result.observation.replayFrom, 0, prefix);
        assert.equal(result.observation.reader.cursor, 2, prefix);
        assert.equal(result.observation.reader.assessment.cleanupEligible, false, prefix);
      }
    });

    it('refuses cleanup evidence that names another input, and a journal that shrank', async () => {
      const { record } = await prepared();
      await release(record);
      await sim.send({ op: 'advance', status: ['exit', 0] });
      let genuine: Buffer | undefined;
      await round(record, startOsReadObservation(record), {
        override: (_m, _r, frame) => {
          genuine = frame;
          return frame;
        },
      });
      assert.ok(genuine);
      const frame = genuine;
      const foreign = reframe(frame, (lines) =>
        lines.map((l) =>
          l.includes('cleanup-ack')
            ? l.replace(/in-\d+-\d+-[0-9a-f]{16}/u, 'in-9-9-aaaaaaaaaaaaaaaa')
            : l,
        ),
      );
      let result = await round(record, startOsReadObservation(record), { override: () => foreign });
      assert.equal(result.diagnostic, 'invalid-evidence');
      assert.equal(result.observation.reader.cursor, 0);
      // A shortened journal while a replay is pending.
      const accepted = (await round(record, startOsReadObservation(record))).observation;
      assert.equal(accepted.reader.cursor, 6);
      const broken = (await round(record, accepted, { override: () => 'lost' })).observation;
      const shorter = reframe(frame, (lines) =>
        lines.filter((l) => !/^r [3-5] /u.test(l)).map((l) => l.replace('to=6', 'to=3')),
      );
      result = await round(record, broken, { override: () => shorter });
      assert.equal(result.diagnostic, 'prefix-conflict');
      assert.ok(!('acceptedBatch' in result));
      assert.equal(result.observation.replayFrom, 0);
    });

    it('refuses replayed records that differ from the retained prefix', async () => {
      const { record } = await prepared();
      await release(record);
      const accepted = (await round(record, startOsReadObservation(record))).observation;
      const broken = (await round(record, accepted, { override: () => 'lost' })).observation;
      const replay = await round(record, broken, {
        override: (_m, _r, genuine) =>
          genuine === undefined
            ? undefined
            : reframe(genuine, (lines) =>
                lines.map((l) => l.replace('r 1 2 admission-closed', 'r 1 3 admission-closed')),
              ),
      });
      assert.equal(replay.diagnostic, 'record-conflict');
      assert.ok(!('acceptedBatch' in replay));
      assert.equal(replay.observation.replayFrom, 0);
    });

    it('exposes the sample only after the accepted journal shows a clean exit', async () => {
      const { record } = await prepared();
      await release(record);
      const withSample = await round(record, startOsReadObservation(record), {
        override: (_m, _r, genuine) =>
          genuine === undefined
            ? undefined
            : reframe(genuine, (lines) =>
                lines.map((l) =>
                  l.startsWith('os_id=')
                    ? 'os_id=ubuntu'
                    : l.startsWith('os_version=')
                      ? 'os_version=24.04'
                      : l.startsWith('os_sha256=')
                        ? `os_sha256=${'e'.repeat(64)}`
                        : l,
                ),
              ),
      });
      assert.equal(withSample.diagnostic, 'accepted');
      assert.equal(withSample.observation.sample, undefined);
    });

    it('breaks continuity on a keeper refusal, a changed host key and a changed scope', async () => {
      const { record } = await prepared();
      await release(record);
      const accepted = (await round(record, startOsReadObservation(record))).observation;
      const refusal = await round(record, accepted, {
        override: () =>
          Buffer.from('SWRET/1 REFUSED\nreason=keeper-gone\norigin=helper\nSWRET/1 END 3\n'),
      });
      assert.equal(refusal.diagnostic, 'refused');
      assert.ok(!('acceptedBatch' in refusal));
      assert.equal(refusal.observation.replayFrom, 0);
      const world = fresh(
        { fingerprint: OTHER_FINGERPRINT },
        SUDO,
        pinnedTargetOf([OTHER_FINGERPRINT]),
      );
      const key = await observeOsRead({
        ...world.host,
        prepared: record,
        observation: accepted,
      });
      assert.equal(key.diagnostic, 'host-key-changed');
      assert.ok(!('acceptedBatch' in key));
      assert.equal(world.connects(), 0);
      assert.equal(key.observation.replayFrom, 0);
      const both = fresh(
        { fingerprint: OTHER_FINGERPRINT },
        SUDO,
        pinnedTarget([OTHER_FINGERPRINT]),
      );
      const constrained = await observeOsRead({
        ...both.host,
        prepared: record,
        observation: accepted,
      });
      assert.equal(constrained.diagnostic, 'unconfirmed');
      assert.deepEqual(both.targets()[0]?.hostKey, { mode: 'pinned', fingerprints: [FINGERPRINT] });
      assert.equal(both.fake.calls.length, 0);
      const scope = await round(record, accepted, { loginUid: 1002 });
      assert.equal(scope.diagnostic, 'scope-changed');
      assert.ok(!('acceptedBatch' in scope));
      assert.equal(scope.world.fake.helperCalls().length, 0);
      const unpinned = fresh({ fingerprint: OTHER_FINGERPRINT });
      const mismatch = await observeOsRead({
        ...unpinned.host,
        prepared: record,
        observation: accepted,
      });
      assert.equal(mismatch.diagnostic, 'unconfirmed');
      assert.equal(mismatch.observation.replayFrom, 0);
    });

    it('never sends a secret in the request and does not hide programming errors', async () => {
      const { record } = await prepared();
      const world = fresh();
      await observeOsRead({
        ...world.host,
        prepared: record,
        observation: startOsReadObservation(record),
      });
      for (const call of world.fake.helperCalls()) {
        assert.ok(!call.command.includes('synthetic-sudo-secret'));
        assert.ok(!(call.request ?? '').includes('synthetic-sudo-secret'));
        assert.deepEqual(call.options.sudo, SUDO);
      }
      const bug = fresh();
      (bug.fake.connection as unknown as { execRaw: unknown }).execRaw = () =>
        Promise.reject(new TypeError('bug'));
      await assert.rejects(
        observeOsRead({
          ...bug.host,
          prepared: record,
          observation: startOsReadObservation(record),
        }),
        TypeError,
      );
    });
  });
});

describe('revision 2: pins, boot, claims, origin, partial effects, safe teardown', () => {
  let sim: SimulatedHost;
  const now = { value: NOW };

  before(async () => {
    sim = await SimulatedHost.start('sudo', 1001);
  });
  after(() => {
    sim.close();
  });
  const fresh = (options?: FakeOptions, sudo: SudoOptions | null = SUDO, target?: SshTarget) =>
    setup(sim, now, options, target, sudo);

  async function prepared(options?: FakeOptions, at = NOW): Promise<PreparedOsRead> {
    await sim.send({ op: 'reset' });
    now.value = at;
    const { host } = fresh(options);
    return prepareOsRead({ ...host, authority: authority() });
  }

  async function round(
    record: PreparedOsRead,
    observation: OsReadObservation,
    options?: FakeOptions,
  ) {
    const world = fresh(options);
    const result = await observeOsRead({ ...world.host, prepared: record, observation });
    return { ...result, world };
  }

  async function releaseNow(record: PreparedOsRead): Promise<void> {
    const world = fresh();
    assert.equal((await releaseOsReadOnce({ ...world.host, prepared: record })).kind, 'released');
  }

  describe('the first prepare', () => {
    it('needs an independently supplied boot, pin and login UID, validated before anything is sent', async () => {
      await sim.send({ op: 'reset' });
      const bad: Record<string, unknown>[] = [
        { bootId: 'not-a-boot' },
        { bootId: BOOT.toUpperCase() },
        { hostFingerprint: 'SHA256:short' },
        { loginUid: -1 },
        { loginUid: 1.5 },
        { loginUid: 4_294_967_295 },
        { loginUid: '1001' },
        { extra: 1 },
      ];
      for (const patch of bad) {
        const world = fresh();
        await assert.rejects(
          prepareOsRead({
            ...world.host,
            expected: { ...world.host.expected, ...patch },
            authority: authority(),
          }),
          SshInputError,
          JSON.stringify(patch),
        );
        assert.equal(world.connects(), 0);
      }
      const missing = fresh();
      const { expected, ...withoutExpected } = missing.host;
      assert.ok(expected);
      await assert.rejects(
        prepareOsRead({ ...withoutExpected, authority: authority() } as unknown as Parameters<
          typeof prepareOsRead
        >[0]),

        SshInputError,
      );
      assert.equal(missing.connects(), 0);
    });

    it('does not take the pin from the target: the supplied pin must be listed and is the only key offered', async () => {
      await sim.send({ op: 'reset' });
      const unlisted = fresh({}, SUDO, pinnedTargetOf([OTHER_FINGERPRINT]));
      await assert.rejects(
        prepareOsRead({ ...unlisted.host, authority: authority() }),
        SshInputError,
      );
      assert.equal(unlisted.connects(), 0);
      const listed = fresh({}, SUDO, pinnedTarget([OTHER_FINGERPRINT]));
      await prepareOsRead({ ...listed.host, authority: authority() });
      assert.deepEqual(listed.targets()[0]?.hostKey, {
        mode: 'pinned',
        fingerprints: [FINGERPRINT],
      });
    });

    it('refuses a login UID that differs from the expected one before any helper call', async () => {
      await sim.send({ op: 'reset' });
      const world = fresh();
      await assert.rejects(
        prepareOsRead({
          ...world.host,
          expected: { ...world.host.expected, loginUid: 1002 },
          authority: authority(),
        }),
        SshInputError,
      );
      assert.equal(world.fake.helperCalls().length, 0);
    });

    it('sends the expected boot, refuses a different boot before the host writes, and a reply for another boot', async () => {
      await sim.send({ op: 'reset' });
      const world = fresh();
      await prepareOsRead({ ...world.host, authority: authority() });
      assert.ok(world.fake.helperCalls()[0]?.request?.includes(`\nboot=${BOOT}\n`));

      await sim.send({ op: 'reset' });
      const other = fresh();
      await assert.rejects(
        prepareOsRead({
          ...other.host,
          expected: { ...other.host.expected, bootId: 'ffffffff-ffff-ffff-ffff-ffffffffffff' },
          authority: authority(),
        }),
        (error: unknown) =>
          error instanceof RetainedRefusedError && error.reason === 'boot-mismatch',
      );
      assert.deepEqual(await sim.send({ op: 'has_keeper' }), { present: false });

      await sim.send({ op: 'reset' });
      const lying = fresh({
        override: (_m, _r, genuine) =>
          genuine === undefined
            ? null
            : reframe(genuine, (lines) =>
                lines.map((l) =>
                  l.startsWith('boot=') ? 'boot=ffffffff-ffff-ffff-ffff-ffffffffffff' : l,
                ),
              ),
      });
      await assert.rejects(
        prepareOsRead({ ...lying.host, authority: authority() }),
        RetainedUnconfirmedError,
      );
    });
  });

  describe('the release claim', () => {
    it('lets two concurrent calls behind an opener barrier send at most one request', async () => {
      const record = await prepared();
      const world = fresh();
      let open: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const connection = world.fake.connection;
      world.host.connect = async () => {
        await gate;
        return connection;
      };
      const first = releaseOsReadOnce({ ...world.host, prepared: record });
      const second = releaseOsReadOnce({ ...world.host, prepared: record });
      open();
      const results = await Promise.all([first, second]);
      assert.deepEqual(results.map((r) => r.kind).sort(), ['refused', 'released']);
      assert.equal(world.fake.helperCalls().length, 1);
      const refused = results.find((r) => r.kind === 'refused');
      assert.deepEqual(refused, { kind: 'refused', reason: 'already-attempted' });
    });

    it('sends nothing when the bound passes while the connection opens, and the passed bound never reopens', async () => {
      const record = await prepared();
      const world = fresh();
      const connection = world.fake.connection;
      world.host.connect = () => {
        elapseBy(now, record.expiresAtMs - 30_000 - now.value);
        return Promise.resolve(connection);
      };
      assert.deepEqual(await releaseOsReadOnce({ ...world.host, prepared: record }), {
        kind: 'refused',
        reason: 'expired',
      });
      assert.equal(world.fake.helperCalls().length, 0);
      assert.equal(world.fake.closed, true);
      // Historical eligibility does not reset: a wall clock that goes back changes nothing.
      now.value = NOW;
      const healthy = fresh();
      assert.deepEqual(await releaseOsReadOnce({ ...healthy.host, prepared: record }), {
        kind: 'refused',
        reason: 'expired',
      });
      assert.equal(healthy.connects(), 0);
      assert.equal(healthy.fake.helperCalls().length, 0);
    });

    it('survives a wall clock that jumps forward and back: a spent claim never reopens', async () => {
      const spentRecord = await prepared();
      const world = fresh();
      assert.equal(
        (await releaseOsReadOnce({ ...world.host, prepared: spentRecord })).kind,
        'released',
      );
      // Forward beyond the bound, then back before it: the claim is still spent, nothing is sent again.
      for (const at of [
        spentRecord.expiresAtMs + 10_000,
        NOW,
        spentRecord.expiresAtMs + 1,
        NOW + 1,
      ]) {
        now.value = at;
        const again = fresh();
        const outcome = await releaseOsReadOnce({ ...again.host, prepared: spentRecord });
        assert.equal(outcome.kind, 'refused', String(at));
        assert.equal(again.fake.helperCalls().length, 0, String(at));
      }
      assert.equal(world.fake.helperCalls().length, 1);
      assert.deepEqual(await releaseOsReadOnce({ ...fresh().host, prepared: spentRecord }), {
        kind: 'refused',
        reason: 'already-attempted',
      });
      // A record that was never released: once the bound was seen passed it stays passed after the clock goes back.
      const unused = await prepared();
      elapseBy(now, unused.expiresAtMs + 5_000 - now.value);
      assert.deepEqual(await releaseOsReadOnce({ ...fresh().host, prepared: unused }), {
        kind: 'refused',
        reason: 'expired',
      });
      now.value = NOW;
      const back = fresh();
      assert.deepEqual(await releaseOsReadOnce({ ...back.host, prepared: unused }), {
        kind: 'refused',
        reason: 'expired',
      });
      assert.equal(back.fake.helperCalls().length, 0);
      now.value = NOW;
    });

    it('latches an expired observation as well, and never lets the clock reopen it', async () => {
      const record = await prepared();
      const observation = startOsReadObservation(record);
      elapseBy(now, record.expiresAtMs + 1 - now.value);
      const world = fresh();
      const late = await observeOsRead({ ...world.host, prepared: record, observation });
      assert.equal(late.diagnostic, 'expired');
      now.value = NOW;
      const back = fresh();
      const again = await observeOsRead({ ...back.host, prepared: record, observation });
      assert.equal(again.diagnostic, 'expired');
      assert.equal(back.connects(), 0);
    });

    it('bounds its bookkeeping hard, never evicts and never forgets a claim by the wall clock', () => {
      const claims = createReleaseClaims(2);
      assert.equal(claims.claim('a'), 'claimed');
      assert.equal(claims.claim('a'), 'spent');
      assert.equal(claims.claim('b'), 'claimed');
      assert.equal(claims.claim('c'), 'full');
      // Nothing was evicted to make room, and no time ever frees a slot.
      assert.equal(claims.claim('a'), 'spent');
      assert.equal(claims.claim('b'), 'spent');
      assert.equal(claims.claim('c'), 'full');
      assert.equal(claims.size(), 2);
      assert.equal(claims.state('a'), 'claimed');
      // A closed key stays closed, also against a claim; closing needs room like everything else.
      const closing = createReleaseClaims(2);
      assert.equal(closing.close('x'), 'closed');
      assert.equal(closing.claim('x'), 'closed');
      assert.equal(closing.state('x'), 'closed');
      assert.equal(closing.close('y'), 'closed');
      assert.equal(closing.close('z'), 'full');
      assert.equal(closing.claim('z'), 'full');
      // Only a claim that was never sent can be given back.
      claims.unclaim('b');
      assert.equal(claims.size(), 1);
      assert.throws(() => createReleaseClaims(0), SshInputError);
      assert.throws(() => createReleaseClaims(1.5), SshInputError);
    });

    it('refuses when the bookkeeping is full and sends nothing, whatever the clock says', async () => {
      const claims = createReleaseClaims(1);
      const first = await prepared();
      const world = fresh();
      assert.equal(
        (await releaseOsReadOnce({ ...world.host, claims, prepared: first })).kind,
        'released',
      );
      const second = await prepared();
      const other = fresh();
      assert.deepEqual(await releaseOsReadOnce({ ...other.host, claims, prepared: second }), {
        kind: 'refused',
        reason: 'bookkeeping-full',
      });
      assert.equal(other.fake.helperCalls().length, 0);
      // Long after the first record's bound the store is still full: the slot is never released by time.
      const third = await prepared(undefined, first.expiresAtMs + 10_000);
      const later = fresh();
      assert.deepEqual(await releaseOsReadOnce({ ...later.host, claims, prepared: third }), {
        kind: 'refused',
        reason: 'bookkeeping-full',
      });
      assert.equal(later.fake.helperCalls().length, 0);
      assert.equal(claims.size(), 1);
    });
  });

  describe('the origin of an observation', () => {
    async function terminal(record: PreparedOsRead) {
      await releaseNow(record);
      await sim.send({ op: 'advance', status: ['exit', 0] });
      const { observation } = await round(record, startOsReadObservation(record));
      assert.equal(observation.reader.assessment.cleanupConfirmed, true);
      assert.ok(observation.sample);
      return observation;
    }

    it('is bound before every early return: another attempt cannot be given the old sample or cleanup state', async () => {
      const a = await prepared();
      const observationA = await terminal(a);
      const b = await prepared();
      const world = fresh();
      for (const label of ['normal', 'expired', 'no-new']) {
        const nowValue = label === 'expired' ? b.expiresAtMs + 1 : NOW;
        const run = (): Promise<unknown> =>
          observeOsRead({
            ...world.host,
            now: () => nowValue,
            prepared: b,
            observation: observationA,
          });
        await assert.rejects(run, SshInputError, label);
      }
      assert.equal(world.connects(), 0);
      // The reverse mix and a forged copy are refused as well.
      await assert.rejects(
        observeOsRead({ ...world.host, prepared: a, observation: startOsReadObservation(b) }),
        SshInputError,
      );
      await assert.rejects(
        observeOsRead({ ...world.host, prepared: a, observation: { ...observationA } }),
        SshInputError,
      );
      assert.equal(world.connects(), 0);
      // A fresh observation of the right attempt still works and never inherits the other one's state.
      const own = startOsReadObservation(b);
      assert.equal(own.sample, undefined);
      assert.equal(own.reader.assessment.cleanupConfirmed, false);
    });

    it('does not take a sample from a rejected intake or replay, and refuses a sample that changes', async () => {
      const record = await prepared();
      await releaseNow(record);
      await sim.send({ op: 'advance', status: ['exit', 0] });
      const strip = (frame: Buffer | undefined) =>
        frame === undefined
          ? null
          : reframe(frame, (lines) =>
              lines.map((l) =>
                l.startsWith('os_id=')
                  ? 'os_id=-'
                  : l.startsWith('os_version=')
                    ? 'os_version=-'
                    : l.startsWith('os_sha256=')
                      ? 'os_sha256=-'
                      : l,
              ),
            );
      const first = await round(record, startOsReadObservation(record), {
        override: (_m, _r, genuine) => strip(genuine),
      });
      assert.equal(first.diagnostic, 'accepted');
      assert.deepEqual(first.observation.reader.assessment.outcome, { kind: 'exit', code: 0 });
      assert.equal(first.observation.sample, undefined);
      const lost = await round(record, first.observation, { override: () => 'lost' });
      // The replay disagrees with the retained prefix: it is rejected, and its sample must not be taken.
      const conflicting = await round(record, lost.observation, {
        override: (_m, _r, genuine) =>
          genuine === undefined
            ? null
            : reframe(genuine, (lines) =>
                lines.map((l) => l.replace('exit-observed 0', 'exit-observed 7')),
              ),
      });
      assert.equal(conflicting.diagnostic, 'record-conflict');
      assert.equal(conflicting.observation.sample, undefined);

      // An accepted sample can never change afterwards.
      const accepted = (await round(record, startOsReadObservation(record))).observation;
      assert.ok(accepted.sample);
      const lostAgain = await round(record, accepted, { override: () => 'lost' });
      const changed = await round(record, lostAgain.observation, {
        override: (_m, _r, genuine) =>
          genuine === undefined
            ? null
            : reframe(genuine, (lines) =>
                lines.map((l) => (l.startsWith('os_sha256=') ? `os_sha256=${'9'.repeat(64)}` : l)),
              ),
      });
      assert.equal(changed.diagnostic, 'invalid-evidence');
      assert.deepEqual(changed.observation.sample, accepted.sample);
    });
  });

  describe('partial effects and a blocked host', () => {
    it('reports a failure after the admission was spent as a partial effect and never as a clean refusal', async () => {
      for (const step of ['spawn_gated', 'admit', 'verify_member', 'open_gate']) {
        const record = await prepared();
        await sim.send({ op: 'fail', names: [step] });
        const world = fresh();
        assert.deepEqual(
          await releaseOsReadOnce({ ...world.host, prepared: record }),
          { kind: 'partial-effect', reason: 'partial-effect' },
          step,
        );
        assert.deepEqual(
          await releaseOsReadOnce({ ...world.host, prepared: record }),
          { kind: 'refused', reason: 'already-attempted' },
          step,
        );
        assert.equal(world.fake.helperCalls().length, 1, step);
        await sim.send({ op: 'fail', names: [] });
        const seen = await round(record, startOsReadObservation(record));
        assert.equal(seen.observation.hostBlocked, true, step);
        assert.equal(seen.observation.assessment.cleanupEligible, false, step);
        assert.equal(seen.observation.assessment.blocked, true, step);
        // Whatever the host journal really holds is kept, never repaired or hidden.
        const kinds = (await sim.send({ op: 'inspect' }))['records'];
        assert.equal(seen.observation.reader.cursor, kinds, step);
      }
    });

    it('still reports a failure before any host change as a clean refusal, and never allows a retry', async () => {
      const record = await prepared();
      await sim.send({ op: 'fail', names: ['check'] });
      const world = fresh();
      assert.deepEqual(await releaseOsReadOnce({ ...world.host, prepared: record }), {
        kind: 'refused',
        reason: 'failed-before-dispatch',
      });
      assert.deepEqual(await releaseOsReadOnce({ ...world.host, prepared: record }), {
        kind: 'refused',
        reason: 'already-attempted',
      });
    });

    it('propagates a block after the recheck, clears the cleanup readiness and keeps the proved outcome', async () => {
      const record = await prepared();
      await releaseNow(record);
      let step = await round(record, startOsReadObservation(record));
      assert.equal(step.observation.hostBlocked, false);
      await sim.send({ op: 'fail', names: ['unlink_input'] });
      await sim.send({ op: 'advance', status: ['exit', 0] });
      step = await round(record, step.observation);
      assert.equal(step.diagnostic, 'accepted');
      // The reducer alone would call the cleanup ready: the host says it is blocked and will never finish it.
      assert.equal(step.observation.reader.assessment.cleanupEligible, true);
      const view = step.observation.assessment;
      assert.equal(step.observation.hostBlocked, true);
      assert.equal(view.cleanupEligible, false);
      assert.equal(view.cleanupConfirmed, false);
      assert.equal(view.blocked, true);
      assert.deepEqual(view.outcome, { kind: 'exit', code: 0 });
      assert.equal(view.quiescenceProved, true);
      // Blocked stays blocked, also on a round with nothing new, and survives a gap.
      const quiet = await round(record, step.observation);
      assert.equal(quiet.diagnostic, 'no-new');
      assert.equal(quiet.observation.hostBlocked, true);
      assert.equal(quiet.observation.assessment.cleanupEligible, false);
      const lost = await round(record, quiet.observation, { override: () => 'lost' });
      assert.equal(lost.observation.hostBlocked, true);
      assert.deepEqual(lost.observation.assessment.outcome, { kind: 'exit', code: 0 });
    });
  });
});

describe('the cleanup verdict and the proof of the keeper exit', () => {
  let sim: SimulatedHost;
  const now = { value: NOW };

  before(async () => {
    sim = await SimulatedHost.start('sudo', 1001);
  });
  after(() => {
    sim.close();
  });
  const fresh = (options?: FakeOptions, sudo: SudoOptions | null = SUDO, target?: SshTarget) =>
    setup(sim, now, options, target, sudo);

  async function prepared(): Promise<PreparedOsRead> {
    await sim.send({ op: 'reset' });
    await sim.send({ op: 'set_exit', report: ['positive', 'empty', '0'] });
    now.value = NOW;
    const { host } = fresh();
    return prepareOsRead({ ...host, authority: authority() });
  }

  async function released(): Promise<PreparedOsRead> {
    const record = await prepared();
    assert.equal((await releaseOsReadOnce({ ...fresh().host, prepared: record })).kind, 'released');
    return record;
  }

  async function finished(record: PreparedOsRead, status: [string, number] = ['exit', 0]) {
    await sim.send({ op: 'advance', status });
    const world = fresh();
    const { observation } = await observeOsRead({
      ...world.host,
      prepared: record,
      observation: startOsReadObservation(record),
    });
    return observation;
  }

  describe('awaitOsReadExit', () => {
    it('reports the original live keeper, over a pinned connection, and its positive exit with the final tombstone', async () => {
      const record = await released();
      const world = fresh({}, SUDO, pinnedTarget([OTHER_FINGERPRINT]));
      const proof = await awaitOsReadExit({ ...world.host, prepared: record });
      assert.deepEqual(proof, {
        kind: 'proved',
        exit: 'positive',
        tombstone: 'empty',
        entries: 0,
        origin: startOsReadObservation(record).origin,
      });
      assert.deepEqual(world.targets()[0]?.hostKey, {
        mode: 'pinned',
        fingerprints: [FINGERPRINT],
      });
      const [call] = world.fake.helperCalls();
      assert.ok(call);
      assert.equal(call.mode, 'await-exit');
      assert.ok(call.command.endsWith(` ${OS_READ_HELPER_SHA256} await-exit`));
      assert.ok(call.request?.startsWith('AWAIT\n'));
      assert.ok(call.request?.endsWith('\nwait=60\n'));
      assert.ok(!(call.request ?? '').includes('synthetic-sudo-secret'));
      assert.deepEqual(call.options.sudo, SUDO);
      assert.ok(call.options.timeoutMs !== undefined && call.options.timeoutMs >= 90_000);
      assert.equal(world.fake.closed, true);
      // The wait is bounded and validated.
      for (const bad of [0, 91, 1.5, Number.NaN]) {
        await assert.rejects(
          awaitOsReadExit({ ...fresh().host, prepared: record, waitSeconds: bad }),
          SshInputError,
        );
      }
    });

    it('is a single, read-only attempt: a lost or unusable answer proves nothing and is never repeated', async () => {
      const record = await released();
      const cases: Record<string, FakeOptions> = {
        'no output': { override: () => null },
        'connection lost': { override: () => 'lost' },
        'exit status': { helperStatus: 3 },
        refusal: {
          override: () =>
            Buffer.from('SWRET/1 REFUSED\nreason=keeper-gone\norigin=helper\nSWRET/1 END 3\n'),
        },
        truncated: { override: (_m, _r, genuine) => genuine?.subarray(0, 40) ?? null },
      };
      for (const [name, options] of Object.entries(cases)) {
        const world = fresh(options);
        const proof = await awaitOsReadExit({ ...world.host, prepared: record });
        assert.equal(proof.kind, 'unproved', name);
        assert.equal(world.fake.helperCalls().length, 1, name);
        assert.ok(
          world.fake.helperCalls().every((call) => call.mode === 'await-exit'),
          name,
        );
      }
    });

    it('does not accept a missing status, an empty invocation, a misidentity or an inconsistent report', async () => {
      const record = await released();
      const good = await sim.frame({
        op: 'exec',
        mode: 'await-exit',
        request: await requestFor(record),
      });
      assert.ok(good);
      const edit = (prefix: string, value: string | null): Buffer =>
        reframe(good, (lines) =>
          lines.flatMap((l) => (l.startsWith(prefix) ? (value === null ? [] : [value]) : [l])),
        );
      const variants: Record<string, Buffer> = {
        'missing exit': edit('exit=', null),
        'missing tombstone': edit('tombstone=', null),
        'missing entries': edit('entries=', null),
        'missing peer': edit('peer=', null),
        'empty invocation': edit('inv=', 'inv='),
        'other invocation': edit('inv=', `inv=${'2'.repeat(32)}`),
        'other boot': edit('boot=', 'boot=ffffffff-ffff-ffff-ffff-ffffffffffff'),
        'other keeper': edit('keeper=', 'keeper=9999:1'),
        'other peer': edit('peer=', 'peer=pidfd-v1:9999:1'),
        'other group': edit('group=', 'group=cg-1'),
        'other input': edit('input=', 'input=in-1-2-aaaaaaaaaaaaaaaa'),
        'other directory': edit('workdir=', 'workdir=1:2'),
        'other binding': edit('binding=', `binding=${'0'.repeat(64)}`),
        'unknown exit word': edit('exit=', 'exit=maybe'),
        'unknown tombstone': edit('tombstone=', 'tombstone=fine'),
        'empty with entries': edit('entries=', 'entries=3'),
        'entries with zero': reframe(good, (lines) =>
          lines.map((l) =>
            l.startsWith('tombstone=')
              ? 'tombstone=entries'
              : l.startsWith('entries=')
                ? 'entries=0'
                : l,
          ),
        ),
        'timeout claiming empty': edit('exit=', 'exit=timeout'),
        'record in the frame': reframe(good, (lines) => [...lines, 'r 0 1 member-populated']),
        'extra field': reframe(good, (lines) => [...lines, 'extra=1']),
        'observed kind': Buffer.from(
          good.toString('latin1').replace('EXITED', 'OBSERVED'),
          'latin1',
        ),
      };
      for (const [name, answer] of Object.entries(variants)) {
        const world = fresh({ override: () => answer });
        const proof = await awaitOsReadExit({ ...world.host, prepared: record });
        assert.equal(proof.kind, 'unproved', name);
      }
    });

    it('reports a timeout, leftover payload and a replaced directory as not proved', async () => {
      const record = await released();
      const expectations: [string[], string, Record<string, unknown>][] = [
        [['timeout', 'unknown', '-'], 'exit-timeout', {}],
        [['positive', 'entries', '2'], 'proved', { tombstone: 'entries', entries: 2 }],
        [['positive', 'replaced', '-'], 'proved', { tombstone: 'replaced' }],
        [['positive', 'unknown', '-'], 'proved', { tombstone: 'unknown' }],
      ];
      for (const [report, reason, extra] of expectations) {
        await sim.send({ op: 'set_exit', report });
        const proof = await awaitOsReadExit({ ...fresh().host, prepared: record });
        if (reason === 'proved') {
          assert.deepEqual(proof, {
            kind: 'proved',
            exit: 'positive',
            origin: startOsReadObservation(record).origin,
            tombstone: extra['tombstone'],
            entries: extra['entries'],
          });
        } else {
          assert.deepEqual(proof, { kind: 'unproved', reason });
        }
      }
    });

    it('refuses before sending when the pin, the scope or the bound do not fit', async () => {
      const record = await released();
      const unlisted = fresh({}, SUDO, pinnedTargetOf([OTHER_FINGERPRINT]));
      assert.equal(
        (await awaitOsReadExit({ ...unlisted.host, prepared: record })).kind,
        'unproved',
      );
      assert.equal(unlisted.connects(), 0);
      const scope = fresh({ loginUid: 1002 });
      assert.equal((await awaitOsReadExit({ ...scope.host, prepared: record })).kind, 'unproved');
      assert.equal(scope.fake.helperCalls().length, 0);
      const late = fresh();
      assert.deepEqual(
        await (async () => {
          elapseBy(now, record.expiresAtMs - now.value);
          return awaitOsReadExit({ ...late.host, prepared: record });
        })(),
        { kind: 'unproved', reason: 'expired' },
      );
      assert.equal(late.connects(), 0);
      const changed = fresh(
        { fingerprint: OTHER_FINGERPRINT },
        SUDO,
        pinnedTarget([OTHER_FINGERPRINT]),
      );
      assert.equal((await awaitOsReadExit({ ...changed.host, prepared: record })).kind, 'unproved');
      assert.equal(changed.fake.calls.length, 0);
      await assert.rejects(
        awaitOsReadExit({ ...fresh().host, prepared: { ...record, extra: 1 } }),
        SshInputError,
      );
    });

    async function requestFor(record: PreparedOsRead): Promise<string> {
      const world = fresh();
      await awaitOsReadExit({ ...world.host, prepared: record });
      const request = world.fake.helperCalls()[0]?.request;
      assert.ok(request);
      return request;
    }
  });

  describe('cleanupVerdict', () => {
    async function proofFor(record: PreparedOsRead, report: string[]): Promise<OsReadExitProof> {
      await sim.send({ op: 'set_exit', report });
      return awaitOsReadExit({ ...fresh().host, prepared: record });
    }

    it('passes only a clean, acknowledged, quiescent run with a positive keeper exit and an empty tombstone', async () => {
      const record = await released();
      const observation = await finished(record);
      const proof = await proofFor(record, ['positive', 'empty', '0']);
      assert.equal(proof.kind, 'proved');
      assert.deepEqual(cleanupVerdict({ observation, exit: proof }), { ok: true });
    });

    it('fails on every unproved cleanup and on an incorrect final tombstone', async () => {
      const record = await released();
      const done = await finished(record);
      const cases: [string, OsReadExitProof | undefined, string][] = [
        ['no proof at all', undefined, 'exit-unproved'],
        ['timeout', await proofFor(record, ['timeout', 'unknown', '-']), 'exit-unproved'],
        [
          'leftover payload',
          await proofFor(record, ['positive', 'entries', '1']),
          'tombstone-not-empty',
        ],
        [
          'leftover claiming empty',
          await proofFor(record, ['positive', 'empty', '2']),
          'exit-unproved',
        ],
        [
          'directory replaced',
          await proofFor(record, ['positive', 'replaced', '-']),
          'tombstone-replaced',
        ],
        [
          'tombstone unknown',
          await proofFor(record, ['positive', 'unknown', '-']),
          'tombstone-unknown',
        ],
      ];
      for (const [name, exit, reason] of cases) {
        assert.deepEqual(cleanupVerdict({ observation: done, exit }), { ok: false, reason }, name);
      }
      const good = await proofFor(record, ['positive', 'empty', '0']);
      assert.deepEqual(cleanupVerdict({ observation: done, exit: good }), { ok: true });

      // The workload's cleanup acknowledgement alone is not enough, and neither is anything short of it.
      const record3 = await released();
      const running = (
        await observeOsRead({
          ...fresh().host,
          prepared: record3,
          observation: startOsReadObservation(record3),
        })
      ).observation;
      const proof3 = await proofFor(record3, ['positive', 'empty', '0']);
      assert.deepEqual(cleanupVerdict({ observation: running, exit: proof3 }), {
        ok: false,
        reason: 'cleanup-not-acknowledged',
      });
      // A clean exit of the keeper does not excuse a blocked host or a workload that did not exit with status 0.
      const record4 = await released();
      await sim.send({ op: 'fail', names: ['unlink_input'] });
      const blocked = await finished(record4);
      const proof4 = await proofFor(record4, ['positive', 'empty', '0']);
      assert.deepEqual(cleanupVerdict({ observation: blocked, exit: proof4 }), {
        ok: false,
        reason: 'host-blocked',
      });
      const record5 = await released();
      const failed = await finished(record5, ['exit', 3]);
      const proof5 = await proofFor(record5, ['positive', 'empty', '0']);
      assert.deepEqual(cleanupVerdict({ observation: failed, exit: proof5 }), {
        ok: false,
        reason: 'outcome-not-clean',
      });
    });

    it('rejects the exit proof of one attempt for the observation of another, and a forged proof', async () => {
      const a = await released();
      const observationA = await finished(a);
      const proofA = await proofFor(a, ['positive', 'empty', '0']);
      const b = await released();
      const observationB = await finished(b);
      const proofB = await proofFor(b, ['positive', 'empty', '0']);
      assert.deepEqual(cleanupVerdict({ observation: observationA, exit: proofA }), { ok: true });
      assert.deepEqual(cleanupVerdict({ observation: observationB, exit: proofB }), { ok: true });
      assert.deepEqual(cleanupVerdict({ observation: observationB, exit: proofA }), {
        ok: false,
        reason: 'exit-proof-not-bound',
      });
      assert.deepEqual(cleanupVerdict({ observation: observationA, exit: proofB }), {
        ok: false,
        reason: 'exit-proof-not-bound',
      });
      // Nothing that merely looks like a proof counts, not even a copy of a genuine one.
      assert.ok(proofB.kind === 'proved');
      assert.deepEqual(cleanupVerdict({ observation: observationB, exit: { ...proofB } }), {
        ok: false,
        reason: 'exit-proof-not-bound',
      });
    });

    it('fails an absent or changed final marker without ever sending a PREPARE', async () => {
      const record = await released();
      const observation = await finished(record);
      const modes: string[] = [];
      for (const report of [
        ['positive', 'replaced', '-'],
        ['positive', 'unknown', '-'],
        ['positive', 'entries', '1'],
        ['timeout', 'unknown', '-'],
      ]) {
        await sim.send({ op: 'set_exit', report });
        const world = fresh();
        const exit = await awaitOsReadExit({ ...world.host, prepared: record });
        modes.push(...world.fake.helperCalls().map((call) => call.mode ?? ''));
        assert.equal(cleanupVerdict({ observation, exit }).ok, false, report.join(' '));
      }
      assert.deepEqual([...new Set(modes)], ['await-exit']);
    });
  });
});

describe('the old runner and every test-side deletion stay blocked', () => {
  it('exposes no deletion helper from the test support and no deletion command in the real-host test', () => {
    // The compiled tests run from dist; the sources they guard are next to it.
    const here = new URL('../src/', import.meta.url);
    for (const name of [
      'retained-os-read.ts',
      'retained-os-read.test.support.ts',
      'retained-os-read.integration.test.ts',
    ]) {
      const source = readFileSync(new URL(name, here), 'utf8')
        .split('\n')
        .filter((line) => !/^\s*(?:\/\/|\*|\/\*)/u.test(line))
        .join('\n');
      assert.ok(
        !/['"`]\s*(?:rm|rmdir|unlink|find|shred)\b/u.test(source),
        `${name}: deletion command`,
      );
      assert.ok(!/\brm\s+-/u.test(source), `${name}: rm`);
      assert.ok(!/\bownedTeardown\b|\bKEEPER_FILES\b/u.test(source), `${name}: the old teardown`);
    }
    const integration = readFileSync(new URL('retained-os-read.integration.test.ts', here), 'utf8');
    assert.ok(!integration.includes('integrationTarget'.concat('(')));
    assert.ok(integration.includes('SW_TEST_RETAINED_R3'));
    // No PREPARE replay as a final check: one prepare only, and nothing that writes to the host after the verdict.
    assert.equal((integration.match(/prepareOsRead\(/gu) ?? []).length, 1);
    assert.ok(!integration.includes('prepare-again'));
    // A failed round must say why, in the failure message and in the TAP diagnostics, and only with the bounded reason.
    assert.ok(integration.includes('step.failure'));
    assert.ok(integration.includes('t.diagnostic('));
    assert.ok(!integration.includes('error.message'));
    assert.ok(!integration.includes('SW_TEST_RETAINED_OS_READ'));
  });

  it('is not enabled by the variable of the earlier runner, only by the new one', () => {
    const base = {
      SW_TEST_RETAINED_MODE: 'root',
      SW_TEST_RETAINED_HOST: '192.0.2.10',
      SW_TEST_RETAINED_USER: 'root',
      SW_TEST_RETAINED_PASSWORD: 'synthetic',
      SW_TEST_RETAINED_HOST_PIN: FINGERPRINT,
      SW_TEST_RETAINED_BOOT_ID: BOOT,
      SW_TEST_RETAINED_LOGIN_UID: '0',
      SW_TEST_RETAINED_DESTINATION_ID: 'd',
      SW_TEST_RETAINED_DESTINATION_REVISION: '1',
      SW_TEST_RETAINED_ACCESS_ID: 'a',
      SW_TEST_RETAINED_ACCESS_REVISION: '1',
    };
    assert.throws(() => parseRetainedFixture({ ...base, SW_TEST_RETAINED_OS_READ: '1' }), /R3/u);
    assert.doesNotThrow(() => parseRetainedFixture({ ...base, SW_TEST_RETAINED_R3: '1' }));
  });
});

describe('the lab fixture contract of the real-host test', () => {
  const GOOD = {
    SW_TEST_RETAINED_R3: '1',
    SW_TEST_RETAINED_MODE: 'sudo',
    SW_TEST_RETAINED_HOST: '192.0.2.10',
    SW_TEST_RETAINED_PORT: '2222',
    SW_TEST_RETAINED_USER: 'operator',
    SW_TEST_RETAINED_PASSWORD: 'synthetic-login',
    SW_TEST_RETAINED_SUDO_PASSWORD: 'synthetic-sudo',
    SW_TEST_RETAINED_HOST_PIN: FINGERPRINT,
    SW_TEST_RETAINED_BOOT_ID: BOOT,
    SW_TEST_RETAINED_LOGIN_UID: '1001',
    SW_TEST_RETAINED_DESTINATION_ID: 'disposable-host',
    SW_TEST_RETAINED_DESTINATION_REVISION: '1',
    SW_TEST_RETAINED_ACCESS_ID: 'lab-access',
    SW_TEST_RETAINED_ACCESS_REVISION: '1',
  };
  const ROOT = {
    ...GOOD,
    SW_TEST_RETAINED_MODE: 'root',
    SW_TEST_RETAINED_USER: 'root',
    SW_TEST_RETAINED_LOGIN_UID: '0',
    SW_TEST_RETAINED_SUDO_PASSWORD: undefined,
  };

  it('builds a pinned password fixture for each explicit mode, with a numeric expectation', () => {
    const sudo = parseRetainedFixture(GOOD);
    assert.equal(sudo.mode, 'sudo');
    assert.deepEqual(sudo.target.hostKey, { mode: 'pinned', fingerprints: [FINGERPRINT] });
    assert.deepEqual(sudo.target.auth, { kind: 'password', password: 'synthetic-login' });
    assert.equal(sudo.target.port, 2222);
    assert.deepEqual(sudo.sudo, { password: 'synthetic-sudo' });
    assert.deepEqual(sudo.expected, { bootId: BOOT, hostFingerprint: FINGERPRINT, loginUid: 1001 });
    const root = parseRetainedFixture(ROOT);
    assert.equal(root.mode, 'root');
    assert.equal(root.sudo, undefined);
    assert.equal(root.expected.loginUid, 0);
  });

  it('fails hard on anything missing, malformed or contradicting, and never falls back to a key', () => {
    for (const key of Object.keys(GOOD)) {
      if (key === 'SW_TEST_RETAINED_PORT') continue;
      assert.throws(() => parseRetainedFixture({ ...GOOD, [key]: undefined }), Error, key);
    }
    const contradictions: Record<string, string | undefined>[] = [
      { SW_TEST_RETAINED_MODE: 'key' },
      { SW_TEST_RETAINED_MODE: 'root' },
      { SW_TEST_RETAINED_USER: 'root' },
      { SW_TEST_RETAINED_LOGIN_UID: '0' },
      { SW_TEST_RETAINED_LOGIN_UID: '1e3' },
      { SW_TEST_RETAINED_LOGIN_UID: ' 1001' },
      { SW_TEST_RETAINED_LOGIN_UID: '4294967295' },
      { SW_TEST_RETAINED_HOST_PIN: 'SHA256:short' },
      { SW_TEST_RETAINED_BOOT_ID: 'x' },
      { SW_TEST_RETAINED_HOST: 'host name' },
      { SW_TEST_RETAINED_PORT: '0' },
      { SW_TEST_RETAINED_PASSWORD: '' },
      { SW_TEST_RETAINED_DESTINATION_REVISION: '0' },
      { SW_TEST_RETAINED_ACCESS_REVISION: 'x' },
      { SW_TEST_RETAINED_SUDO_PASSWORD: undefined },
      { SW_TEST_RETAINED_SUDO_PASSWORD: 'x', SW_TEST_RETAINED_SUDO_NOPASSWD: '1' },
    ];
    for (const patch of contradictions) {
      assert.throws(
        () => parseRetainedFixture({ ...GOOD, ...patch }),
        Error,
        JSON.stringify(patch),
      );
    }
    assert.throws(
      () => parseRetainedFixture({ ...ROOT, SW_TEST_RETAINED_SUDO_PASSWORD: 'x' }),
      Error,
    );
    assert.throws(
      () => parseRetainedFixture({ ...ROOT, SW_TEST_RETAINED_USER: 'operator' }),
      Error,
    );
    const nopasswd = parseRetainedFixture({
      ...GOOD,
      SW_TEST_RETAINED_SUDO_PASSWORD: undefined,
      SW_TEST_RETAINED_SUDO_NOPASSWD: '1',
    });
    assert.deepEqual(nopasswd.sudo, {});
    // A private key in the ambient environment is never read.
    const withKey = parseRetainedFixture({
      ...GOOD,
      SW_TEST_SSH_KEY: '/nowhere',
      SW_TEST_SSH_HOST: 'x',
    });
    assert.equal(withKey.target.auth.kind, 'password');
  });
});

describe('revision 4: one monotonic lifetime per prepared attempt', () => {
  let sim: SimulatedHost;
  const now = { value: NOW };

  before(async () => {
    sim = await SimulatedHost.start('sudo', 1001);
  });
  after(() => {
    sim.close();
  });
  const fresh = (options?: FakeOptions, sudo: SudoOptions | null = SUDO, target?: SshTarget) =>
    setup(sim, now, options, target, sudo);
  const elapse = (ms: number): void => {
    elapseBy(now, ms);
  };

  async function prepared(
    claims?: ReturnType<typeof createReleaseClaims>,
  ): Promise<PreparedOsRead> {
    await sim.send({ op: 'reset' });
    await sim.send({ op: 'set_exit', report: ['positive', 'empty', '0'] });
    now.value = NOW;
    const { host } = fresh();
    return prepareOsRead({
      ...host,
      ...(claims === undefined ? {} : { claims }),
      authority: authority(),
    });
  }
  const copyOf = (record: PreparedOsRead): PreparedOsRead =>
    restorePreparedOsRead(JSON.parse(JSON.stringify(record)));

  it('keeps everything shut after an observed expiry, also when the wall clock goes back', async () => {
    const record = await prepared();
    const observation = startOsReadObservation(record);
    elapse(120_001);
    const first = fresh();
    const expired = await observeOsRead({ ...first.host, prepared: record, observation });
    assert.equal(expired.diagnostic, 'expired');
    assert.equal(expired.observation, observation);
    assert.equal(first.connects(), 0);
    now.value = NOW; // the wall clock goes back; the monotonic clock does not
    for (const copy of [record, copyOf(record)]) {
      const world = fresh();
      assert.deepEqual(await releaseOsReadOnce({ ...world.host, prepared: copy }), {
        kind: 'refused',
        reason: 'expired',
      });
      assert.equal(
        (await observeOsRead({ ...world.host, prepared: copy, observation })).diagnostic,
        'expired',
      );
      assert.deepEqual(await awaitOsReadExit({ ...world.host, prepared: copy }), {
        kind: 'unproved',
        reason: 'expired',
      });
      assert.equal(world.connects(), 0);
    }
  });

  it('shares one deadline across deserialized copies and across modes, and the release margin is separate', async () => {
    const record = await prepared();
    const copy = copyOf(record);
    elapse(95_000); // 25 seconds left: inside the release margin, before the full expiry
    const world = fresh();
    assert.deepEqual(await releaseOsReadOnce({ ...world.host, prepared: copy }), {
      kind: 'refused',
      reason: 'expired',
    });
    assert.equal(world.connects(), 0);
    // A safe observation and the watcher are still allowed, and their waits are limited to what is left.
    const seen = await observeOsRead({
      ...world.host,
      prepared: copy,
      observation: startOsReadObservation(record),
    });
    assert.equal(seen.diagnostic, 'no-new');
    const proof = await awaitOsReadExit({ ...world.host, prepared: copy });
    assert.equal(proof.kind, 'proved');
    const calls = world.fake.helperCalls();
    assert.deepEqual(
      calls.map((call) => call.mode),
      ['observe', 'await-exit'],
    );
    for (const call of calls)
      assert.ok((call.options.timeoutMs ?? Infinity) <= 25_000, call.mode ?? 'call');
    const wait = /\nwait=(\d+)\n/u.exec(calls[1]?.request ?? '')?.[1];
    assert.ok(Number(wait) >= 1 && Number(wait) <= 24, String(wait));
    elapse(25_001);
    const gone = fresh();
    assert.equal(
      (await observeOsRead({ ...gone.host, prepared: record, observation: seen.observation }))
        .diagnostic,
      'expired',
    );
    assert.equal((await awaitOsReadExit({ ...gone.host, prepared: copy })).kind, 'unproved');
    assert.equal(gone.connects(), 0);
  });

  it('is neither renewed nor shortened by wall jumps once the lifetime is fixed', async () => {
    const record = await prepared();
    const observation = startOsReadObservation(record);
    now.value -= 3_600_000; // an hour back
    assert.equal(
      (await observeOsRead({ ...fresh().host, prepared: record, observation })).diagnostic,
      'no-new',
    );
    now.value += 36_000_000; // ten hours forward: the wall plays no part any more
    assert.equal(
      (await observeOsRead({ ...fresh().host, prepared: record, observation })).diagnostic,
      'no-new',
    );
    elapse(121_000);
    now.value = NOW - 7_200_000;
    const world = fresh();
    assert.equal(
      (await observeOsRead({ ...world.host, prepared: record, observation })).diagnostic,
      'expired',
    );
    assert.equal(world.connects(), 0);
  });

  it('caps a first-seen lifetime by the host lifetime and applies a wall expiry exactly once', async () => {
    // A record this process has not seen before (a new store stands for a new process).
    const record = await prepared();
    const store = createReleaseClaims();
    now.value = record.expiresAtMs - 20_000; // 20 seconds of wall time left at first sight
    const first = fresh();
    const proof = await awaitOsReadExit({ ...first.host, claims: store, prepared: record });
    assert.equal(proof.kind, 'proved');
    const wait = /\nwait=(\d+)\n/u.exec(first.fake.helperCalls()[0]?.request ?? '')?.[1];
    assert.equal(Number(wait), 19); // 20 seconds, less a second of slack
    // The wall clock going back does not give it back what was taken.
    now.value = NOW - 36_000_000;
    elapse(1_000);
    const second = fresh();
    await awaitOsReadExit({ ...second.host, claims: store, prepared: record });
    const next = /\nwait=(\d+)\n/u.exec(second.fake.helperCalls()[0]?.request ?? '')?.[1];
    assert.equal(Number(next), 18);
    // And an enormous remaining wall time is capped by the verified host lifetime.
    const other = await prepared();
    const capped = createReleaseClaims();
    now.value = NOW - 36_000_000;
    const third = fresh();
    await awaitOsReadExit({ ...third.host, claims: capped, prepared: other, waitSeconds: 90 });
    const big = /\nwait=(\d+)\n/u.exec(third.fake.helperCalls()[0]?.request ?? '')?.[1];
    assert.equal(Number(big), 90);
    // Had the ten hours of wall time been taken over, this would still be open after the host lifetime.
    elapse(121_000);
    assert.equal(
      (await awaitOsReadExit({ ...fresh().host, claims: capped, prepared: other })).kind,
      'unproved',
    );
  });

  it('sends no request when the lifetime ends while the connection opens', async () => {
    for (const mode of ['observe', 'await', 'release'] as const) {
      const record = await prepared();
      const world = fresh();
      const connection = world.fake.connection;
      world.host.connect = () => {
        elapse(121_000);
        return Promise.resolve(connection);
      };
      if (mode === 'observe') {
        const observation = startOsReadObservation(record);
        const result = await observeOsRead({ ...world.host, prepared: record, observation });
        assert.equal(result.diagnostic, 'expired');
        assert.equal(result.observation, observation);
      } else if (mode === 'await') {
        assert.deepEqual(await awaitOsReadExit({ ...world.host, prepared: record }), {
          kind: 'unproved',
          reason: 'expired',
        });
      } else {
        assert.deepEqual(await releaseOsReadOnce({ ...world.host, prepared: record }), {
          kind: 'refused',
          reason: 'expired',
        });
      }
      assert.equal(world.fake.helperCalls().length, 0, mode);
      assert.equal(world.fake.closed, true, mode);
    }
  });

  it('does not accept a valid late reply from any mode', async () => {
    const late: FakeOptions = {
      override: () => {
        elapse(121_000);
        return undefined;
      },
    };
    // Observation: the genuine frame holds the whole journal and the sample; none of it may be taken.
    const record = await prepared();
    assert.equal((await releaseOsReadOnce({ ...fresh().host, prepared: record })).kind, 'released');
    await sim.send({ op: 'advance', status: ['exit', 0] });
    const observation = startOsReadObservation(record);
    const world = fresh(late);
    const result = await observeOsRead({ ...world.host, prepared: record, observation });
    assert.equal(result.diagnostic, 'expired');
    assert.ok(!('acceptedBatch' in result));
    assert.equal(result.observation, observation);
    assert.equal(result.observation.sample, undefined);
    assert.equal(result.observation.reader.cursor, 0);
    // The exit watcher: a valid positive exit with an empty tombstone, delivered after the expiry.
    const watched = await prepared();
    assert.equal(
      (await releaseOsReadOnce({ ...fresh().host, prepared: watched })).kind,
      'released',
    );
    assert.deepEqual(await awaitOsReadExit({ ...fresh(late).host, prepared: watched }), {
      kind: 'unproved',
      reason: 'expired',
    });
    // Release: a valid RELEASED frame after the expiry is unconfirmed, and the claim stays spent.
    const released = await prepared();
    const lateRelease: FakeOptions = {
      override: () => {
        elapse(121_000);
        return undefined;
      },
    };
    const sender = fresh(lateRelease);
    assert.deepEqual(await releaseOsReadOnce({ ...sender.host, prepared: released }), {
      kind: 'unconfirmed',
    });
    assert.deepEqual(await releaseOsReadOnce({ ...fresh().host, prepared: released }), {
      kind: 'refused',
      reason: 'already-attempted',
    });
  });

  it('limits the wait for a reply to what is left of the lifetime', async () => {
    const record = await prepared();
    elapse(70_000); // 50 seconds left: the release window is still open
    const world = fresh();
    assert.equal((await releaseOsReadOnce({ ...world.host, prepared: record })).kind, 'released');
    assert.ok((world.fake.helperCalls()[0]?.options.timeoutMs ?? Infinity) <= 50_000);
    elapse(30_000); // 20 seconds left
    const watch = fresh();
    await observeOsRead({
      ...watch.host,
      prepared: record,
      observation: startOsReadObservation(record),
    });
    assert.ok((watch.fake.helperCalls()[0]?.options.timeoutMs ?? Infinity) <= 20_000);
  });

  it('fails closed when the bounded registry is exhausted', async () => {
    const small = createReleaseClaims(1);
    await prepared(small);
    // A second attempt cannot be prepared: nothing is sent.
    await sim.send({ op: 'reset' });
    const blocked = fresh();
    await assert.rejects(
      prepareOsRead({ ...blocked.host, claims: small, authority: authority() }),
      (error: unknown) =>
        error instanceof RetainedRefusedError && error.reason === 'bookkeeping-full',
    );
    assert.equal(blocked.connects(), 0);
    // An identity this store cannot hold is refused by every mode, with no contact.
    const stranger = await prepared();
    const world = fresh();
    assert.deepEqual(
      await releaseOsReadOnce({ ...world.host, claims: small, prepared: stranger }),
      {
        kind: 'refused',
        reason: 'bookkeeping-full',
      },
    );
    assert.equal(
      (
        await observeOsRead({
          ...world.host,
          claims: small,
          prepared: stranger,
          observation: startOsReadObservation(stranger),
        })
      ).diagnostic,
      'bookkeeping-full',
    );
    assert.deepEqual(await awaitOsReadExit({ ...world.host, claims: small, prepared: stranger }), {
      kind: 'unproved',
      reason: 'bookkeeping-full',
    });
    assert.equal(world.connects(), 0);
  });

  it('registers a lifetime once, never evicts, and latches expiry even if a clock went back', () => {
    const store = createReleaseClaims(2);
    const a = store.lifetime('a', 10, 100);
    assert.ok(a);
    assert.equal(a.remaining(105), 5);
    assert.equal(store.lifetime('a', 999, 5)?.remaining(105), 5); // the first registration wins
    assert.equal(a.remaining(111), 0);
    assert.equal(a.remaining(90), 0); // a monotonic clock that went back reopens nothing
    assert.ok(store.lifetime('b', 10, 0));
    assert.equal(store.lifetimeCapacity(), false);
    assert.equal(store.lifetime('c', 10, 0), undefined);
    assert.equal(store.lifetime('a', 10, 0)?.remaining(0), 0);
    assert.equal(createReleaseClaims(1).lifetime('x', Number.NaN, 5)?.remaining(5), 0);
  });
});
