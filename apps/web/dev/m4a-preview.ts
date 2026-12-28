// A local look at the M4a screen: the real console, with every call to the API answered here from made-up runs.
// Nothing is sent anywhere: a call to `/api/` that is not one of the reads below gets 404, and there is no fall-back to
// a real server. The product never imports this file (the build starts from `index.html`, which loads `src/main.tsx`).
import type { SessionInfo } from '@swellwright/contracts';

import { SCENARIOS, scenarioEvents } from './m4a-scenarios.js';

const ENTRY = '/dashboard/operations/m4a';
const API = '/api/v1/';

const session: SessionInfo = {
  user: {
    id: '0193f5a0-7b3c-7000-8000-00000000f001',
    username: 'preview',
    displayName: 'Preview (synthetic)',
    role: 'observer',
    language: null,
    theme: 'dark',
  },
  // Reads only: the permission that opens the screen, and none that could write.
  permissions: ['runs:read'],
  expiresAt: '2099-01-01T00:00:00Z',
};

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const notFound = (): Response =>
  json(404, { error: { code: 'not_found', message: 'Not found.', requestId: 'preview' } });

const byId = new Map(Object.values(SCENARIOS).map((run) => [run.id, run]));

function answer(url: URL, method: string): Response {
  if (method !== 'GET') {
    return notFound();
  }
  const path = url.pathname.slice(API.length - 1);
  if (path === '/auth/me') {
    return json(200, session);
  }
  if (path === '/health') {
    return json(200, { status: 'ok' });
  }
  const events = /^\/runs\/([0-9a-f-]{36})\/events$/u.exec(path);
  if (events?.[1] !== undefined) {
    const run = byId.get(events[1]);
    return run === undefined
      ? notFound()
      : json(200, scenarioEvents(run, Number(url.searchParams.get('after') ?? '0')));
  }
  const one = /^\/runs\/([0-9a-f-]{36})$/u.exec(path);
  const run = one?.[1] === undefined ? undefined : byId.get(one[1]);
  return run === undefined ? notFound() : json(200, run);
}

const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url, window.location.origin);
  return url.pathname.startsWith(API)
    ? Promise.resolve(answer(url, request.method.toUpperCase()))
    : realFetch(input, init);
};

/** Opens a run in the console without a reload: a reload would load the product page, which has no stub. */
function show(id: string): void {
  window.history.pushState({}, '', `${ENTRY}?run=${id}`);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

function addPicker(): void {
  const picker = document.createElement('select');
  picker.setAttribute('aria-label', 'Preview scenario');
  picker.style.cssText =
    'position:fixed;right:8px;bottom:8px;z-index:9999;max-width:60vw;padding:4px;font:12px monospace';
  for (const [name, run] of Object.entries(SCENARIOS)) {
    picker.append(new Option(name, run.id));
  }
  picker.addEventListener('change', () => {
    show(picker.value);
  });
  document.body.append(picker);
}

const first = Object.values(SCENARIOS)[0];
window.history.replaceState({}, '', first === undefined ? ENTRY : `${ENTRY}?run=${first.id}`);
addPicker();
await import('../src/main.js');
