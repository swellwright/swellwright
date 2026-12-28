import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { M4A_FIXTURES } from '@swellwright/contracts';

import { ApiRequestError, ApiUnreachableError, getM4aRun, listM4aRunEvents } from '../src/api.js';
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

/** Waits until the watch has no request under way. */
async function settled(watch: RunWatch): Promise<void> {
  for (let turn = 0; turn < 100; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (!watch.getSnapshot().busy) {
      return;
    }
  }
  throw new Error('The watch did not settle.');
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

  it('hands the signal of the poll to the request, and a stopped request is no sign that the API is gone', async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    globalThis.fetch = (
      _input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      signals.push(init?.signal);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The call was stopped.', 'AbortError'));
        });
      });
    };
    const stop = new AbortController();
    const run = getM4aRun(runs.lost.id, stop.signal);
    const page = listM4aRunEvents(runs.lost.id, 0, stop.signal);
    assert.deepEqual(signals, [stop.signal, stop.signal]);
    stop.abort();
    for (const call of [run, page]) {
      await assert.rejects(
        () => call,
        (error: unknown) => !(error instanceof ApiUnreachableError),
      );
    }
  });

  for (const status of [401, 403, 404]) {
    for (const [what, reply] of [
      ['an HTML page', () => new Response('<html>nope</html>', { status })],
      ['an empty body', () => new Response(null, { status })],
      ['JSON that is no error envelope', () => Response.json({ nope: true }, { status })],
    ] as const) {
      it(`is a refusal of status ${String(status)} for both reads even when the answer is ${what}`, async () => {
        globalThis.fetch = () => Promise.resolve(reply());
        for (const call of [
          () => getM4aRun(runs.lost.id),
          () => listM4aRunEvents(runs.lost.id, 0),
        ]) {
          await assert.rejects(
            call,
            (error: unknown) => error instanceof ApiRequestError && error.status === status,
          );
        }
      });
    }
  }

  /** An answer with the headers of `status` whose body never ends, and the note of whether it was let go of. */
  function hungBody(status: number): { reply: () => Response; cancelled: () => boolean } {
    let cancelled = false;
    return {
      reply: () =>
        new Response(
          new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
          { status },
        ),
      cancelled: () => cancelled,
    };
  }

  /** Settles to what `promise` does, or to `'waiting'` when it has done neither after a moment. */
  const outcomeOf = (promise: Promise<unknown>): Promise<unknown> =>
    Promise.race([
      promise.then(
        () => 'resolved',
        (error: unknown) => error,
      ),
      new Promise<string>((resolve) => {
        setTimeout(() => {
          resolve('waiting');
        }, 200);
      }),
    ]);

  for (const status of [401, 403, 404]) {
    it(`is a refusal of status ${String(status)} from the headers, without waiting for a body that never ends`, async () => {
      for (const call of [() => getM4aRun(runs.lost.id), () => listM4aRunEvents(runs.lost.id, 0)]) {
        const answer = hungBody(status);
        globalThis.fetch = () => Promise.resolve(answer.reply());
        const outcome = await outcomeOf(call());
        assert.ok(outcome instanceof ApiRequestError, `not waited: ${String(outcome)}`);
        assert.equal(outcome.status, status);
        assert.ok(answer.cancelled(), 'the body is let go of');
      }
    });

    it(`takes the data away at once on a ${String(status)} whose body never ends, through the watch`, async () => {
      const shown = { 401: 'unauthorized', 403: 'forbidden', 404: 'not_found' }[status];
      let refuse = false;
      globalThis.fetch = (input: Parameters<typeof fetch>[0]) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        return Promise.resolve(
          refuse
            ? hungBody(status).reply()
            : Response.json(url.includes('/events') ? events.lost : runs.lost),
        );
      };
      const watch = new RunWatch({ readRun: getM4aRun, readEvents: listM4aRunEvents });
      watch.open(runs.lost.id);
      await settled(watch);
      assert.equal(watch.getSnapshot().status, 'ready');
      refuse = true;
      void watch.refresh();
      await settled(watch);
      assert.equal(watch.getSnapshot().status, shown);
      assert.equal(watch.getSnapshot().run, null);
      assert.deepEqual(watch.getSnapshot().events, []);
      watch.open(null);
    });
  }

  it('still reads any other failure without an envelope as an API that is not there', async () => {
    for (const status of [500, 502, 503]) {
      globalThis.fetch = () => Promise.resolve(new Response('<html>', { status }));
      await assert.rejects(() => getM4aRun(runs.lost.id), ApiUnreachableError);
    }
  });

  it('takes the data away on a refusal without an envelope, through the watch', async () => {
    for (const [status, shown] of [
      [401, 'unauthorized'],
      [403, 'forbidden'],
      [404, 'not_found'],
    ] as const) {
      let refuse = false;
      globalThis.fetch = (input: Parameters<typeof fetch>[0]) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        return Promise.resolve(
          refuse
            ? new Response('<html>', { status })
            : Response.json(url.includes('/events') ? events.lost : runs.lost),
        );
      };
      const watch = new RunWatch({ readRun: getM4aRun, readEvents: listM4aRunEvents });
      watch.open(runs.lost.id);
      await settled(watch);
      assert.equal(watch.getSnapshot().status, 'ready');
      refuse = true;
      void watch.refresh();
      await settled(watch);
      assert.equal(watch.getSnapshot().status, shown);
      assert.equal(watch.getSnapshot().run, null);
      assert.deepEqual(watch.getSnapshot().events, []);
      watch.open(null);
    }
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
