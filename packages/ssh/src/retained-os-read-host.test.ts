import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { after, before, describe, it } from 'node:test';

import {
  OS_READ_BOOT,
  OS_READ_HELPER_SHA256,
  OS_READ_HELPER_SOURCE,
  OS_READ_PROTOCOL,
} from './retained-os-read-host.js';
import {
  PYTHON_ENV,
  extractHelper,
  findPython,
  testDirectory,
} from './retained-os-read.test.support.js';
import type { ExtractedHelper } from './retained-os-read.test.support.js';

describe('the packaged os-release-read-v1 host helper', () => {
  let helper: ExtractedHelper;
  let python: string;
  before(() => {
    python = findPython();
    helper = extractHelper();
  });
  after(() => {
    helper.cleanup();
  });

  it('has the digest that is passed on the command line and checked by the bootstrap', () => {
    assert.equal(
      createHash('sha256').update(OS_READ_HELPER_SOURCE).digest('hex'),
      OS_READ_HELPER_SHA256,
    );
  });

  it('passes its unit tests over a fake port (request grammar, frames, keeper, peer proof, facts)', () => {
    const result = spawnSync(python, [testDirectory('test_os_read_host.py'), helper.path], {
      encoding: 'utf8',
      env: PYTHON_ENV,
      timeout: 60_000,
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /Ran \d+ tests/u);
    assert.match(result.stderr, /\nOK\s*$/u);
  });

  function boot(args: string[], input: Buffer, sha = OS_READ_HELPER_SHA256) {
    return spawnSync(python, ['-I', '-c', OS_READ_BOOT, sha, ...args], {
      input,
      env: PYTHON_ENV,
      timeout: 30_000,
    });
  }

  const source = Buffer.from(OS_READ_HELPER_SOURCE, 'utf8');
  const message = (header: string, body: Buffer, request: string): Buffer =>
    Buffer.concat([Buffer.from(header), body, Buffer.from(request)]);
  const frameHeader = `${OS_READ_PROTOCOL} ${String(source.length)} ${OS_READ_HELPER_SHA256}\n`;

  it('runs through the bootstrap and answers only with a refusal frame when the request cannot be served', () => {
    // An observe request for an attempt that has no keeper never mutates anything on any host.
    const request = [
      'OBSERVE',
      'attempt=attempt-a',
      `binding=${'c'.repeat(64)}`,
      'scope=root',
      'login=0',
      'boot=01234567-89ab-cdef-0123-456789abcdef',
      `inv=${'e'.repeat(32)}`,
      'keeper=4242:987654',
      'group=cg-777',
      'input=in-1-2-aaaaaaaaaaaaaaaa',
      'gen=1',
      'workdir=1:2',
      'from=0',
      'upto=32',
      '',
    ].join('\n');
    const result = boot(['observe'], message(frameHeader, source, request));
    assert.equal(result.status, 0, result.stderr.toString());
    const out = result.stdout.toString('latin1');
    assert.match(out, /^SWRET\/1 REFUSED\nreason=[a-z-]+\norigin=helper\nSWRET\/1 END 3\n$/u);
    const garbage = boot(['observe'], message(frameHeader, source, 'nonsense\n'));
    assert.equal(garbage.status, 0);
    assert.equal(
      garbage.stdout.toString('latin1'),
      'SWRET/1 REFUSED\nreason=request\norigin=helper\nSWRET/1 END 3\n',
    );
    const wrongMode = boot(['release'], message(frameHeader, source, request));
    assert.equal(
      wrongMode.stdout.toString('latin1'),
      'SWRET/1 REFUSED\nreason=request\norigin=helper\nSWRET/1 END 3\n',
    );
  });

  it('refuses a tampered source, a lying header or an unknown mode without running anything', () => {
    const tampered = Buffer.from(source);
    tampered[tampered.length - 2] = (tampered[tampered.length - 2] ?? 0) ^ 1;
    const cases: [string, Buffer, string[], string][] = [
      ['tampered', message(frameHeader, tampered, ''), ['observe'], OS_READ_HELPER_SHA256],
      ['wrong digest argument', message(frameHeader, source, ''), ['observe'], '0'.repeat(64)],
      [
        'short source',
        message(frameHeader, source.subarray(0, 100), ''),
        ['observe'],
        OS_READ_HELPER_SHA256,
      ],
      ['bad header', message('hello\n', source, ''), ['observe'], OS_READ_HELPER_SHA256],
      [
        'oversized length',
        message(`${OS_READ_PROTOCOL} 999999 ${OS_READ_HELPER_SHA256}\n`, source, ''),
        ['observe'],
        OS_READ_HELPER_SHA256,
      ],
    ];
    for (const [name, input, args, sha] of cases) {
      const result = boot(args, input, sha);
      assert.equal(result.status, 2, name);
      assert.equal(result.stdout.length, 0, name);
    }
    const unknown = boot(['bogus'], message(frameHeader, source, ''));
    assert.equal(unknown.status, 2);
    assert.equal(unknown.stdout.length, 0);
    const keeperRefused = boot(['--keeper', 'not-a-token'], message(frameHeader, source, ''));
    assert.equal(keeperRefused.status, 2);
  });
});
