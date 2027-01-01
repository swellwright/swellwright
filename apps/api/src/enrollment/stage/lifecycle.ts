import { Database } from '@swellwright/db';

import { type InterlockOptions, StageInterlock } from './interlock.js';
import { dispatchedInDatabaseOf, knownDispatchesOf } from './stage-store.js';

/**
 * The interlock in the life of the application (ADR 0061), only when the control override is mounted: both directories are
 * named by the environment the override sets. A default installation names neither and none of this runs.
 *
 * It starts the interlock (a new launch, disarmed, its own session to PostgreSQL, the lock of the one writer) and publishes
 * what it is once a second, so that the operator's `status` and `arm` talk about the application that is running. It has no
 * sender and composes no store: nothing here can issue a right or touch a server. Whatever fails here leaves the
 * application running and the interlock disarmed (or not published, which `arm` refuses).
 */

export interface EnrollmentControl {
  readonly interlock: StageInterlock;
  stop(): Promise<void>;
}

export function enrollmentControlDirectories(
  env: Readonly<Record<string, string | undefined>>,
): { operatorDir: string; ledgerDir: string } | undefined {
  const operatorDir = env['SW_ENROLLMENT_OPERATOR_DIR'];
  const ledgerDir = env['SW_ENROLLMENT_LEDGER_DIR'];
  return operatorDir && ledgerDir ? { operatorDir, ledgerDir } : undefined;
}

export async function startEnrollmentControl(
  env: Readonly<Record<string, string | undefined>>,
  databaseUrl: string | undefined,
  options: {
    readonly publishEveryMs?: number;
    /** Tests only: a temporary directory is neither read-only nor a durable mount. */
    readonly probes?: InterlockOptions['probes'];
  } = {},
): Promise<EnrollmentControl | undefined> {
  const directories = enrollmentControlDirectories(env);
  if (directories === undefined || !databaseUrl) return undefined;
  const database = new Database({ url: databaseUrl, poolSize: 2 });
  let session: Awaited<ReturnType<Database['openSession']>> | undefined;
  let interlock: StageInterlock;
  try {
    session = await database.openSession();
    interlock = await StageInterlock.start({
      ...directories,
      session,
      knownDispatches: knownDispatchesOf(database),
      dispatchedInDatabase: dispatchedInDatabaseOf(database),
      ...(options.probes === undefined ? {} : { probes: options.probes }),
    });
  } catch (error) {
    await session?.close().catch(() => undefined);
    await database.close().catch(() => undefined);
    throw error;
  }
  const openSession = session;
  let stopped = false;
  let running = false;
  const timer = setInterval(() => {
    if (running || stopped) return;
    running = true;
    interlock
      .publish()
      .catch(() => undefined)
      .finally(() => {
        running = false;
      });
  }, options.publishEveryMs ?? 1_000);
  timer.unref();
  return {
    interlock,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await openSession.close();
      await database.close();
    },
  };
}
