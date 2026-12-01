import assert from 'node:assert/strict';
import { it } from 'node:test';

import type { SshConnection } from './connection.js';
import { resolveStepScope, validHome, validUid } from './step-scope.js';
import type { ExecOptions } from './types.js';

function fixture(...replies: string[]) {
  const requests: { command: string; options?: ExecOptions }[] = [];
  const connection = {
    exec(command: string, options?: ExecOptions) {
      requests.push({ command, ...(options === undefined ? {} : { options }) });
      return Promise.resolve({ stdout: replies.shift() ?? '', stderr: '', code: 0 });
    },
  } as unknown as SshConnection;
  return { connection, requests };
}

it('classifies the actual UID, without a sudo call for a direct UID-0 login', async () => {
  const root = fixture('0\n');
  assert.deepEqual(await resolveStepScope(root.connection), {
    layout: 'privileged-v2',
    mode: 'root',
    loginUid: 0,
  });
  assert.equal(root.requests.length, 1);
  assert.equal(root.requests[0]?.options?.sudo, undefined);
  const user = fixture('1001\n', '/home/fixture-user\n');
  assert.deepEqual(await resolveStepScope(user.connection), {
    layout: 'user-v2',
    mode: 'user',
    loginUid: 1001,
    home: '/home/fixture-user',
  });
  await assert.rejects(resolveStepScope(fixture('1001\n', '/home/../fixture-user\n').connection), {
    code: 'ssh_step_failed',
  });
});

it('requires actual UID 0 after sudo and refuses an unusable login UID', async () => {
  const elevated = fixture('1001\n', '0\n');
  const sudo = { password: 'synthetic fixture' };
  assert.deepEqual(await resolveStepScope(elevated.connection, sudo), {
    layout: 'privileged-v2',
    mode: 'sudo',
    loginUid: 1001,
  });
  assert.equal(elevated.requests[1]?.options?.sudo, sudo);
  assert.ok(elevated.requests[1].command.includes('SUDO_UID'));
  await assert.rejects(resolveStepScope(fixture('1001\n', '1001\n').connection, sudo), {
    code: 'ssh_step_failed',
  });
  await assert.rejects(resolveStepScope(fixture('01\n').connection), { code: 'ssh_step_failed' });
});

it('accepts only a numeric UID in range and only a plain absolute home path', () => {
  for (const uid of [0, 1, 1001, 0xfffffffe]) assert.equal(validUid(uid), true);
  for (const uid of [-1, 1.5, 0xffffffff, Number.NaN]) assert.equal(validUid(uid), false);
  assert.equal(validHome('/home/fixture-user'), true);
  for (const home of [
    '',
    'relative',
    '/',
    '/a//b',
    '/a/./b',
    '/a/../b',
    '/a\nb',
    `/${'x'.repeat(800)}`,
  ]) {
    assert.equal(validHome(home), false, home.slice(0, 20));
  }
});
