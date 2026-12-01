// The retained os-release read against a REAL sshd on a disposable Ubuntu 24.04 host (systemd 255, cgroup v2).
//
// Enabling this fixture does not authorize a run. Use it only on a separately authorized disposable host.
//
// Opt in with SW_TEST_RETAINED_R3=1. Once opted in nothing is skipped: a missing or contradicting prerequisite fails
// before any connection exists. The fixture is supplied entirely by the caller, through the environment (see `parseRetainedFixture` in
// retained-os-read.test.support.ts for the exact, strict contract):
//
//   SW_TEST_RETAINED_MODE            root | sudo (explicit; the mode that is exercised is the mode that is asserted)
//   SW_TEST_RETAINED_HOST / _PORT    the endpoint
//   SW_TEST_RETAINED_USER            root in root mode, another user in sudo mode
//   SW_TEST_RETAINED_PASSWORD        the login password (password login only: no key, no fallback)
//   SW_TEST_RETAINED_SUDO_PASSWORD   or SW_TEST_RETAINED_SUDO_NOPASSWD=1 (sudo mode only)
//   SW_TEST_RETAINED_HOST_PIN        the SSH host key SHA256 pin, obtained out of band (never learned from the host)
//   SW_TEST_RETAINED_BOOT_ID         the host's boot id, obtained out of band (for example from its console)
//   SW_TEST_RETAINED_LOGIN_UID       the numeric login UID the caller expects (0 in root mode)
//   SW_TEST_RETAINED_DESTINATION_ID / _DESTINATION_REVISION / _ACCESS_ID / _ACCESS_REVISION   the source binding
//
// The values come from private lab tooling that this repository does not contain and this test never reads one from
// a file, a key, or the ambient SSH settings. The transport is whatever `SshConnection.connect` uses; selecting a
// physical network path for a lab host is the business of that tooling, not of this test.
//
// There is no test-side deletion at all. The keeper removes its own objects itself, at the very end of its life, each
// only while it is still the very object it recorded at the start (type, device, inode), in its pinned directory.
// This run passes only if that is positively proved: the workload's accepted and unblocked cleanup acknowledgement,
// AND a separate watcher that proved the original live keeper (exact boot, invocation and identity, over a
// kernel-proved peer), kept the pidfd of that exchange, saw the keeper's actual exit, and found exactly the empty
// directory left as the replay tombstone (it lives until the disposable host reboots; it is a tmpfs). There is no
// second PREPARE as a final check: the watcher already read the exact directory, and a repeated PREPARE is covered
// by the offline regression only. Leftovers, an
// unproved exit, a lost watcher or a different tombstone fail the run; nothing is retried or forced.
//
// Limits, stated plainly. Durability: none. The keeper lives at most 120 seconds, and a lost keeper, a restarted
// client or a reboot leave only unknown. Sandbox: none. The fixed read runs as UID 0 in a fork of the trusted helper;
// this is not isolation from a hostile root, and the host, systemd and the helper are trusted.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { before, describe, it } from 'node:test';

import { SshConnection } from './connection.js';
import {
  awaitOsReadExit,
  observeOsRead,
  prepareOsRead,
  releaseOsReadOnce,
  startOsReadObservation,
} from './retained-os-read.js';
import type { OsReadExitProof, OsReadObservation } from './retained-os-read.js';
import { cleanupVerdict, parseRetainedFixture } from './retained-os-read.test.support.js';
import type { RetainedLabFixture } from './retained-os-read.test.support.js';
import { sleep } from './test-util.js';
import type { SshTarget } from './types.js';

const OPT_IN = process.env['SW_TEST_RETAINED_R3'] === '1';

describe(
  'the retained os-release read on a real host',
  {
    skip: OPT_IN
      ? false
      : 'set SW_TEST_RETAINED_R3=1 and the SW_TEST_RETAINED_* fixture (see the header of this file)',
  },
  () => {
    let fixture: RetainedLabFixture;
    const attemptId = `retained-${randomBytes(6).toString('hex')}`;
    const connections: { phase: string; connection: SshConnection }[] = [];

    const host = (phase: string) => ({
      target: fixture.target,
      ...(fixture.sudo === undefined ? {} : { sudo: fixture.sudo }),
      connect: async (target: SshTarget): Promise<SshConnection> => {
        const connection = await SshConnection.connect(target);
        connections.push({ phase, connection });
        return connection;
      },
    });

    before(() => {
      // Strict and before anything else: a bad fixture never reaches a connection.
      fixture = parseRetainedFixture(process.env);
    });

    it('prepares, releases once, observes over phased reconnects and proves the keeper exit and the empty tombstone', async (t) => {
      const record = await prepareOsRead({
        ...host('prepare'),
        expected: fixture.expected,
        authority: { attemptId, ...fixture.authority },
      });
      assert.equal(record.binding.effectiveUid, 0);
      assert.equal(record.binding.scope, fixture.mode);
      assert.equal(record.binding.loginUid, fixture.expected.loginUid);
      assert.equal(record.hostFingerprint, fixture.expected.hostFingerprint);
      assert.equal(record.host.bootId, fixture.expected.bootId);

      // No workload exists before release: the original keeper has an empty journal.
      let observation: OsReadObservation = startOsReadObservation(record);
      let step = await observeOsRead({
        ...host('observe-before-release'),
        prepared: record,
        observation,
      });
      assert.equal(step.diagnostic, 'no-new');

      assert.deepEqual(await releaseOsReadOnce({ ...host('release'), prepared: record }), {
        kind: 'released',
      });
      // A second call is refused locally, without a connection.
      const before = connections.length;
      assert.deepEqual(await releaseOsReadOnce({ ...host('release-again'), prepared: record }), {
        kind: 'refused',
        reason: 'already-attempted',
      });
      assert.equal(connections.length, before);

      // The watcher is started while the keeper is certainly alive and runs beside the observations. It is a single,
      // read-only attempt: if it is lost, nothing proves the exit and the run fails.
      const watcher: Promise<OsReadExitProof> = awaitOsReadExit({
        ...host('await-exit'),
        prepared: record,
      }).catch((error: unknown) => ({
        kind: 'unproved' as const,
        // The name of the error class only: never its text.
        reason: error instanceof Error ? error.name : 'error',
      }));
      // What the watcher says, as far as it has said it, for the failure message of a round below.
      let watcherState = 'pending';
      void watcher.then((proof) => {
        watcherState =
          proof.kind === 'proved'
            ? `proved:${proof.tombstone}`
            : `unproved:${proof.reason}:${proof.failure ?? 'none'}`;
      });

      for (let round = 0; round < 60 && !observation.assessment.cleanupConfirmed; round += 1) {
        step = await observeOsRead({
          ...host('observe-after-release'),
          prepared: record,
          observation,
        });
        if (!['accepted', 'no-new'].includes(step.diagnostic)) {
          // The bounded reason of the round, in the TAP output and in the failure: fixed labels only, no payload.
          const summary = `observe-after-release round ${String(round)}: diagnostic ${step.diagnostic}, reason ${step.failure ?? 'none'}, watcher ${watcherState}`;
          t.diagnostic(summary);
          assert.fail(
            `unexpected diagnostic ${step.diagnostic} (reason ${step.failure ?? 'none'}; watcher ${watcherState})`,
          );
        }
        observation = step.observation;
        if (!observation.assessment.cleanupConfirmed) await sleep(250);
      }

      const exit = await watcher;
      const verdict = cleanupVerdict({ observation, exit });
      assert.deepEqual(verdict, { ok: true }, `cleanup is not proved: ${JSON.stringify(exit)}`);

      const { sample } = observation;
      assert.ok(sample);
      assert.equal(sample.id, 'ubuntu');
      assert.equal(sample.versionId, '24.04');
      assert.match(sample.sha256, /^[0-9a-f]{64}$/u);

      // Phased reconnects: prepare, one empty observation, the release, then the watcher and at least one
      // observation after the release (the first poll after it may already be final). Each call had its own, new
      // connection.
      const phases = connections.map((entry) => entry.phase);
      assert.deepEqual(phases.slice(0, 3), ['prepare', 'observe-before-release', 'release']);
      assert.equal(phases.filter((name) => name === 'await-exit').length, 1);
      assert.ok(phases.filter((name) => name === 'observe-after-release').length >= 1);
      assert.equal(new Set(connections.map((entry) => entry.connection)).size, connections.length);

      // Only now, with everything asserted, is the mode a proved fact.
      process.stdout.write(
        `retained os-release read: login mode exercised: ${fixture.mode}; keeper exit and empty tombstone proved\n`,
      );
    });
  },
);
