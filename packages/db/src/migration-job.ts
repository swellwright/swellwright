import { setTimeout as delay } from 'node:timers/promises';

import { MigrationError } from './migrate-runtime.js';

export interface MigrationJob {
  readonly exited: Promise<boolean>;
  groupExists(): boolean;
  stopGroup(): void;
  unref(): void;
}

export async function waitForMigrationJob(
  job: MigrationJob,
  signal: AbortSignal,
  runMs: number,
  drainMs: number,
): Promise<void> {
  const aborted = Promise.withResolvers<false>();
  const stop = () => {
    aborted.resolve(false);
  };
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  const timer = setTimeout(stop, runMs);
  try {
    if (
      (await Promise.race([job.exited, aborted.promise])) &&
      !signal.aborted &&
      !job.groupExists()
    ) {
      return;
    }
  } catch {
    // An unavailable status is not proof that the process group has exited.
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }

  try {
    job.stopGroup();
  } catch {
    // Continue observing up to the deadline; the PID namespace is the final boundary.
  }
  let gone = false;
  try {
    const deadline = performance.now() + drainMs;
    for (;;) {
      try {
        if (!job.groupExists()) {
          gone = true;
          break;
        }
      } catch {
        // A failed observation is not an empty group.
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await delay(Math.min(25, remaining));
    }
  } finally {
    job.unref();
  }
  throw new MigrationError(gone ? 'MIGRATION' : 'JOB_UNCLEAR');
}
