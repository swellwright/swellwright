import 'reflect-metadata';

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { NestFactory } from '@nestjs/core';
import { Database, DatabaseNotReadyError } from '@swellwright/db';

import { runConfiguredAdmin } from './admin.js';
import { createApp } from './bootstrap.js';
import { loadConfig } from './config.js';
import { DatabaseCheck, ReadinessService } from './readiness.js';

const login = new URL('postgresql://example.invalid/db');
login.username = 'fixture';
const url = login.href;
const config = loadConfig({ SW_LOG_LEVEL: 'silent', SW_DATABASE_URL: url }, 'test');

it('rejects a configured database mixed with the test-only injection before creating Nest', async (t) => {
  const create = t.mock.method(NestFactory, 'create', () => {
    throw new Error('Nest was created before the managed database gate');
  });
  const database = new Database({ url });
  try {
    await assert.rejects(createApp(config, { database, readinessChecks: [] }), /test overrides/u);
    assert.equal(create.mock.callCount(), 0);
  } finally {
    await database.close();
  }
});

it('refuses runtime admission before creating Nest or running a configured admin command', async (t) => {
  const denied = t.mock.method(Database.prototype, 'assertRuntimeReady', () =>
    Promise.reject(new DatabaseNotReadyError('UNSAFE_DATABASE_ROLE', 'synthetic driver detail')),
  );
  const create = t.mock.method(NestFactory, 'create', () => {
    throw new Error('Nest was created with an unadmitted database');
  });
  const close = t.mock.method(Database.prototype, 'close', () => Promise.resolve());
  await assert.rejects(createApp(config), { code: 'UNSAFE_DATABASE_ROLE' });
  assert.equal(create.mock.callCount(), 0);
  const diagnostics: string[] = [];
  const result = await runConfiguredAdmin(['reset-credentials', 'fixture'], config, {
    out: () => assert.fail('Denied command must not produce output'),
    err: (line) => {
      diagnostics.push(line);
    },
  });
  assert.equal(result, 1);
  assert.deepEqual(diagnostics, ['Database startup check failed (UNSAFE_DATABASE_ROLE).']);
  assert.equal(denied.mock.callCount(), 2);
  assert.equal(close.mock.callCount(), 2);
});

it('shares concurrent PostgreSQL readiness work but checks again on the next request', async () => {
  let calls = 0;
  let release: (() => void) | undefined;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const service = new ReadinessService([
    new DatabaseCheck({
      assertReady: () => {
        calls += 1;
        return calls === 1
          ? pending
          : Promise.reject(new DatabaseNotReadyError('SCHEMA_AHEAD', 'unused diagnostic'));
      },
    }),
  ]);
  const first = service.run();
  const second = service.run();
  assert.ok(release);
  release();
  const results = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.ok(results.every(({ status }) => status === 'ready'));
  assert.equal((await service.run()).checks['postgres']?.error, 'SCHEMA_AHEAD');
  assert.equal(calls, 2);
});
