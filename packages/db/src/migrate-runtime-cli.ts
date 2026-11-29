import {
  assertMigrationJob,
  coordinateMigration,
  MigrationError,
  migrationConfig,
} from './migrate-runtime.js';
import { migrationPorts } from './migration-driver.js';

const stop = new AbortController();
const interrupt = () => {
  stop.abort();
};
try {
  assertMigrationJob(process.platform, process.pid, process.argv.length);
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  await coordinateMigration(migrationConfig(process.env), migrationPorts(stop.signal));
  if (stop.signal.aborted) throw new MigrationError('LOCK_LOST');
  console.log('Database migration and runtime admission complete.');
} catch (error) {
  const code = error instanceof MigrationError ? error.code : 'INTERNAL';
  process.stderr.write(`Database migration coordinator failed (${code}).\n`);
  if (code === 'JOB_UNCLEAR') {
    // End the namespace rather than leave PID 1 waiting on an unconfirmed descendant.
    process.exit(1);
  }
  process.exitCode = 1;
} finally {
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', interrupt);
}
