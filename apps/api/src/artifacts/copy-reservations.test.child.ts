import { Database } from '@swellwright/db';

import { AuditService } from '../audit/audit.service.js';
import {
  type CopyBinding,
  CopyReservationRefusedError,
  CopyReservationUnknownError,
  type CopyReservationHooks,
} from './copy-reservations.js';
import { StandStore } from './copy-reservations.test.support.js';

/**
 * A separate process for the copy intent store tests: it has its own connection pool (one connection, so the backend
 * it reports is the backend that writes) and shares no memory with the test that starts it, which is what a restart
 * after a crash looks like. The job arrives in `SW_COPY_CHILD_JOB` (never on the command line) and every answer is one
 * JSON line on stdout. A barrier names the backend and nothing else: no attempt ID leaves this process before its
 * answer. A scenario that waits at a barrier never returns; the test kills the process at the observed barrier.
 *
 * The `.test.` in the file name keeps it out of the image: the build deletes every `*.test.*` file from `dist`.
 */
interface Job {
  readonly url: string;
  readonly schema: string;
  readonly scenario: 'hold-before-commit' | 'hold-after-commit' | 'reserve' | 'recover';
  readonly binding: CopyBinding;
  /** For `recover`: the original ID, as the caller kept it. */
  readonly attemptId?: string;
  readonly actor: { readonly id: string; readonly name: string };
}

const raw = process.env['SW_COPY_CHILD_JOB'];
if (raw === undefined) {
  throw new Error('No job.');
}
const job = JSON.parse(raw) as Job;
const say = (event: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify(event)}\n`);
};
const wait = (): Promise<never> => new Promise<never>(() => undefined);

const database = new Database({ url: job.url, schema: job.schema, poolSize: 1 });
try {
  const hooks: CopyReservationHooks =
    job.scenario === 'hold-before-commit'
      ? {
          // After the audit event, still inside the transaction: the commit is the only thing left to do.
          async beforeCommit(tx) {
            const [who] = await tx.$queryRaw<{ pid: number }[]>`
              SELECT pg_catalog.pg_backend_pid() AS pid`;
            say({ event: 'barrier', name: 'before-commit', backend: who?.pid ?? null });
            await wait();
          },
        }
      : job.scenario === 'hold-after-commit'
        ? {
            // The commit has returned and this process has not answered yet.
            async afterCommit() {
              const [who] = await database.client.$queryRaw<{ pid: number }[]>`
                SELECT pg_catalog.pg_backend_pid() AS pid`;
              say({ event: 'barrier', name: 'committed', backend: who?.pid ?? null });
              await wait();
            },
          }
        : {};
  const store = new StandStore(database, new AuditService(database), hooks);
  try {
    const result =
      job.scenario === 'recover'
        ? await store.recover(job.attemptId ?? '', job.binding)
        : await store.reserve(job.actor, job.binding, { ip: '192.0.2.2', requestId: 'req-child' });
    say({ event: 'result', id: result?.id ?? null, binding: result?.binding ?? null });
  } catch (error) {
    if (error instanceof CopyReservationRefusedError) {
      say({ event: 'refused', reason: error.reason });
    } else if (error instanceof CopyReservationUnknownError) {
      say({ event: 'unknown', reason: error.reason });
    } else {
      say({ event: 'error' });
    }
  }
} finally {
  await database.close();
}
