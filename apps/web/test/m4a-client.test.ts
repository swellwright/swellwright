import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { M4A_FIXTURES } from '@swellwright/contracts';

import { ApiRequestError, getM4aRun, listM4aRunEvents } from '../src/api.js';
import { RunWatch } from '../src/m4a/run-watch.js';

const { runs, events, errors } = M4A_FIXTURES;
const realFetch = globalThis.fetch;

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly hasBody: boolean;
}

/** Answers like the server of the fixtures, and notes every request. */
function stubFetch(
  answer: (url: string) => { status: number; body: unknown } = (url) => ({
    status: 200,
    body: url.includes('/events') ? events.lost : runs.lost,
  }),
): Seen[] {
  const seen: Seen[] = [];
  globalThis.fetch = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    seen.push({ method: init?.method ?? 'GET', url, hasBody: init?.body !== undefined });
    const { status, body } = answer(url);
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  };
  return seen;
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('the client of the M4a screen', () => {
  it('reads a run and its events with GET and no body', async () => {
    const seen = stubFetch();
    const id = runs.lost.id;
    assert.deepEqual(await getM4aRun(id), runs.lost);
    assert.deepEqual(await listM4aRunEvents(id, 0), events.lost);
    assert.deepEqual(seen, [
      { method: 'GET', url: `/api/v1/runs/${id}`, hasBody: false },
      { method: 'GET', url: `/api/v1/runs/${id}/events?after=0`, hasBody: false },
    ]);
  });

  it('checks every answer against the contract', async () => {
    stubFetch(() => ({ status: 200, body: { ...runs.lost, state: 'sent' } }));
    await assert.rejects(() => getM4aRun(runs.lost.id));
    stubFetch(() => ({ status: 200, body: { events: [], nextAfter: 0, hasMore: true } }));
    await assert.rejects(() => listM4aRunEvents(runs.lost.id, 0));
  });

  it('carries a refusal as the error of the call, with the status to branch on', async () => {
    stubFetch(() => ({
      status: 404,
      body: { error: { code: 'not_found', message: 'x', requestId: 'r' } },
    }));
    await assert.rejects(
      () => getM4aRun(runs.lost.id),
      (error: unknown) => error instanceof ApiRequestError && error.status === 404,
    );
  });

  it('sends nothing but reads while a run is watched, whatever the server answers', async () => {
    for (const [status, body] of [
      [200, null],
      [409, errors.guardHeld],
      [409, errors.approvalStale],
      [503, errors.disabled],
      [503, errors.commitUnknown],
      [403, { error: { code: 'forbidden', message: 'x', requestId: 'r' } }],
      [404, { error: { code: 'not_found', message: 'x', requestId: 'r' } }],
      [500, { error: { code: 'internal_error', message: 'x', requestId: 'r' } }],
    ] as const) {
      const seen = stubFetch((url) =>
        status === 200
          ? { status, body: url.includes('/events') ? events.lost : runs.lost }
          : { status, body },
      );
      const watch = new RunWatch({ readRun: getM4aRun, readEvents: listM4aRunEvents });
      watch.open(runs.lost.id);
      await watch.refresh();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.ok(seen.length > 0, String(status));
      for (const request of seen) {
        assert.equal(request.method, 'GET', `${String(status)}: ${request.url}`);
        assert.equal(request.hasBody, false);
        assert.match(request.url, /^\/api\/v1\/runs\/[0-9a-f-]{36}(\/events\?after=\d+)?$/u);
      }
      // A conflict or an answer nobody expected is a failure to read: it makes no new request of another kind.
      watch.open(null);
    }
  });
});

/** The code of a file without its comments: the comments may name what the code must not do. */
const code = (path: string): string =>
  readFileSync(path, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .replace(/(^|\s)\/\/.*$/gmu, '$1');

describe('the source of the M4a screen', () => {
  const directory = join(fileURLToPath(new URL('../../src/m4a', import.meta.url)));
  const files = readdirSync(directory).filter((name) => /\.(ts|tsx)$/u.test(name));

  it('is there to be read', () => {
    assert.ok(files.length >= 6, files.join(', '));
  });

  it('has no write: no verb other than GET, no send of a body, no form that posts', () => {
    for (const name of files) {
      const source = code(join(directory, name));
      assert.doesNotMatch(source, /'(POST|PUT|PATCH|DELETE)'/u, name);
      assert.doesNotMatch(source, /\bfetch\s*\(/u, name);
      assert.doesNotMatch(source, /\bsend\s*\(/u, name);
      assert.doesNotMatch(source, /\bmethod\s*=\s*["']post/iu, name);
      assert.doesNotMatch(source, /\b(createM4aRun|requestM4aRollback|decideM4aRun)\b/u, name);
      assert.doesNotMatch(source, /M4A_FIXTURES|m4a-fixtures/u, name);
    }
  });

  it('has no switch that turns the controls on: no URL flag, no environment, no storage', () => {
    for (const name of files) {
      const source = code(join(directory, name));
      assert.doesNotMatch(
        source,
        /import\.meta\.env|process\.env|localStorage|sessionStorage/u,
        name,
      );
      assert.doesNotMatch(source, /enabled:\s*true|enableActions|writable/iu, name);
    }
  });
});
