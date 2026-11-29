import assert from 'node:assert/strict';
import { it } from 'node:test';

import { waitForMigrationJob, type MigrationJob } from './migration-job.js';

function fixture(initial: { exited?: boolean; group?: boolean } = {}) {
  const outcome = Promise.withResolvers<boolean>();
  let exists = initial.group ?? true;
  const operations: string[] = [];
  const job: MigrationJob = {
    exited: outcome.promise,
    groupExists: () => exists,
    stopGroup() {
      operations.push('kill group');
      exists = false;
    },
    unref() {
      operations.push('unref');
    },
  };
  if (initial.exited !== undefined) outcome.resolve(initial.exited);
  return { job, outcome, operations };
}

it('reports success only if the wrapper succeeds and its process group is gone', async () => {
  const normal = fixture({ exited: true, group: false });
  await waitForMigrationJob(normal.job, new AbortController().signal, 5, 5);
  assert.deepEqual(normal.operations, []);
  const lingering = fixture({ exited: true });
  await assert.rejects(waitForMigrationJob(lingering.job, new AbortController().signal, 5, 5), {
    code: 'MIGRATION',
  });
  assert.deepEqual(lingering.operations, ['kill group', 'unref']);
});

it('stops the whole process group on abnormal wrapper exit', async () => {
  const f = fixture({ exited: false });
  await assert.rejects(waitForMigrationJob(f.job, new AbortController().signal, 5, 5), {
    code: 'MIGRATION',
  });
  assert.deepEqual(f.operations, ['kill group', 'unref']);
});

it(
  'aborts and finishes within the cleanup bound even without an exit notification',
  { timeout: 2_000 },
  async () => {
    const f = fixture();
    const stop = new AbortController();
    const result = waitForMigrationJob(f.job, stop.signal, 30_000, 5);
    stop.abort();
    await assert.rejects(result, { code: 'MIGRATION' });
    assert.deepEqual(f.operations, ['kill group', 'unref']);
  },
);

it(
  'refuses on timeout and unrefs the wrapper even when group cleanup cannot be observed',
  { timeout: 2_000 },
  async () => {
    const f = fixture();
    f.job.stopGroup = () => {
      f.operations.push('kill group');
      throw new Error('synthetic group observation failure');
    };
    await assert.rejects(waitForMigrationJob(f.job, new AbortController().signal, 5, 5), {
      code: 'JOB_UNCLEAR',
    });
    assert.deepEqual(f.operations, ['kill group', 'unref']);
  },
);
