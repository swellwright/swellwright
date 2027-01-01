import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { createIsolatedDatabase } from '@swellwright/db/testing';

import { enrollmentControlDirectories, startEnrollmentControl } from './lifecycle.js';
import { arm, designate, HEALTHY_PROBES as PROBES, makeControl } from './stage-fixtures.js';

const url = process.env['SW_TEST_DATABASE_URL'];
const skip = url ? false : 'requires a PostgreSQL test database';

const cleanups: (() => Promise<void>)[] = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined);
});

it('does nothing at all without the two directories of the control override', async () => {
  assert.equal(enrollmentControlDirectories({}), undefined);
  assert.equal(enrollmentControlDirectories({ SW_ENROLLMENT_OPERATOR_DIR: '/x' }), undefined);
  assert.equal(enrollmentControlDirectories({ SW_ENROLLMENT_LEDGER_DIR: '/x' }), undefined);
  // No directories: no session is opened, so not even an address that cannot be reached is tried.
  assert.equal(await startEnrollmentControl({}, 'postgres://nobody@127.0.0.1:1/none'), undefined);
});

describe('the interlock in the life of the application', { skip, timeout: 120_000 }, () => {
  async function installation() {
    assert.ok(url);
    const isolated = await createIsolatedDatabase(url);
    cleanups.push(() => isolated.drop());
    const through = new URL(url);
    through.searchParams.set('schema', isolated.schema);
    const control = await makeControl();
    cleanups.push(control.cleanup);
    await designate(control);
    const env = {
      SW_ENROLLMENT_OPERATOR_DIR: control.operatorDir,
      SW_ENROLLMENT_LEDGER_DIR: control.ledgerDir,
    };
    return { isolated, control, env, databaseUrl: through.href };
  }

  it('starts disarmed as a new launch, publishes itself, and is armed only for that launch', async () => {
    const { control, env, databaseUrl } = await installation();
    const running = await startEnrollmentControl(env, databaseUrl, {
      publishEveryMs: 100,
      probes: PROBES,
    });
    assert.ok(running);
    cleanups.push(() => running.stop());
    const state = JSON.parse(await readFile(join(control.ledgerDir, 'state.json'), 'utf8')) as {
      launchId: string;
      armed: boolean;
      clusterId: string;
    };
    // `status` of the operator describes this application: its launch, its cluster, and that it is not armed.
    assert.equal(state.launchId, running.interlock.launchId);
    assert.equal(state.clusterId, running.interlock.clusterId);
    assert.equal(state.armed, false);
    assert.equal(running.interlock.session.writer, true);
    assert.equal(await arm(control, state.launchId), 0);
    assert.equal((await running.interlock.status()).armed, true);
    // It keeps saying what it is.
    await new Promise((resolve) => setTimeout(resolve, 400));
    const later = JSON.parse(await readFile(join(control.ledgerDir, 'state.json'), 'utf8')) as {
      armed: boolean;
    };
    assert.equal(later.armed, true);
  });

  it('is not the writer when another application of the same installation is, and takes over only when that one ends', async () => {
    const { control, env, databaseUrl } = await installation();
    const first = await startEnrollmentControl(env, databaseUrl, {
      publishEveryMs: 100,
      probes: PROBES,
    });
    assert.ok(first);
    const second = await startEnrollmentControl(env, databaseUrl, {
      publishEveryMs: 100,
      probes: PROBES,
    });
    assert.ok(second);
    cleanups.push(() => second.stop());
    assert.equal(first.interlock.session.writer, true);
    assert.equal(second.interlock.session.writer, false);
    assert.equal(await arm(control, second.interlock.launchId), 1);
    const status = await second.interlock.status();
    assert.ok(!status.armed && status.reasons.includes('second_instance'));
    // An application that stops lets go of the lock; a new one is the writer, as a new launch that must be armed again.
    await first.stop();
    const third = await startEnrollmentControl(env, databaseUrl, {
      publishEveryMs: 100,
      probes: PROBES,
    });
    assert.ok(third);
    cleanups.push(() => third.stop());
    assert.equal(third.interlock.session.writer, true);
    assert.equal((await third.interlock.status()).armed, false);
  });
});
