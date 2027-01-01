import 'reflect-metadata';

import { readFileSync } from 'node:fs';
import { DatabaseNotReadyError } from '@swellwright/db';

import { createApp } from './bootstrap.js';
import { loadStartupConfig } from './config.js';
import { startEnrollmentControl } from './enrollment/stage/lifecycle.js';

async function main(): Promise<void> {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string;
  };
  const config = loadStartupConfig(process.env, pkg.version, (message) => {
    process.stderr.write(`${message}\n`);
  });
  if (!config) {
    process.exitCode = 1;
    return;
  }

  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    app = await createApp(config);
    await app.listen(config.port, config.host);
    // Only where the operator mounted the enrollment control override: a launch that is disarmed, with no sender. A failure
    // leaves the application running and nothing armed.
    const control = await startEnrollmentControl(process.env, config.databaseUrl).catch(() => {
      process.stderr.write(
        'Enrollment control could not start; the right to send stays disarmed.\n',
      );
      return undefined;
    });
    // The dedicated session ends with the application: the lock of the one writer goes with it.
    if (control !== undefined) {
      app.getHttpServer().once('close', () => {
        void control.stop().catch(() => undefined);
      });
    }
  } catch (error) {
    await app?.close().catch(() => undefined);
    if (error instanceof DatabaseNotReadyError) {
      process.stderr.write(`Database startup check failed (${error.code}).\n`);
    } else if (config.databaseUrl) {
      process.stderr.write('Application startup failed.\n');
    } else {
      throw error;
    }
    process.exitCode = 1;
  }
}

await main();
