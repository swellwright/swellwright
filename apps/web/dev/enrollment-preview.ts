// A local look at the first steps of connecting a clean server: the real console, with every call to the API answered here
// from made-up servers. Nothing is sent anywhere: a call to `/api/` that is not one of the answers below gets 404, and
// there is no fall-back to a real server. Confirming a key, logging in and approving a password are not answered at all:
// the screen is to be looked at, not used. The product never imports this file (the build starts from `index.html`,
// which loads `src/main.tsx`).
import type { SessionInfo } from '@swellwright/contracts';

import {
  PREVIEW_SCENARIO_NAMES,
  SCENARIOS,
  scenarioOf,
  scenarioServerList,
  type PreviewScenarioName,
} from './enrollment-scenarios.js';

const PAGE = '/dev/enrollment-preview.html';
const API = '/api/v1/';

const session: SessionInfo = {
  user: {
    id: '0193f5a0-7b3c-7000-8000-00000000f001',
    username: 'preview',
    displayName: 'Preview (synthetic)',
    role: 'owner',
    language: null,
    theme: 'dark',
  },
  permissions: ['servers:read', 'servers:write', 'servers:exec', 'vault:read', 'vault:manage'],
  expiresAt: '2099-01-01T00:00:00Z',
};

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const notFound = (): Response =>
  json(404, { error: { code: 'not_found', message: 'Not found.', requestId: 'preview' } });

function answer(url: URL, method: string): Response {
  const path = url.pathname.slice(API.length - 1);
  if (method === 'GET') {
    if (path === '/auth/me') return json(200, session);
    if (path === '/health') return json(200, { status: 'ok' });
    if (path === '/servers') return json(200, scenarioServerList());
    if (path === '/secrets') return json(200, { secrets: [] });
    if (path === '/artifacts') return json(200, { artifacts: [] });
  }
  const match = /^\/servers\/([0-9a-f-]{36})((?:\/[a-z-]+)*)$/u.exec(path);
  const scenario = match?.[1] === undefined ? undefined : scenarioOf(match[1]);
  if (scenario === undefined) return notFound();
  const part = match?.[2] ?? '';
  if (method === 'GET') {
    if (part === '') return json(200, scenario.server);
    if (part === '/enrollment') return json(200, scenario.enrollment);
    if (part === '/secret-destinations') return json(200, scenario.destinations);
    if (part === '/artifacts') return json(200, { artifacts: [] });
  }
  // Reading the key shows what the server would show; it stores nothing here.
  if (method === 'POST' && path.endsWith('/host-keys/scan')) return json(200, scenario.scan);
  return notFound();
}

const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url, window.location.origin);
  return url.pathname.startsWith(API)
    ? Promise.resolve(answer(url, request.method.toUpperCase()))
    : realFetch(input, init);
};

function chosen(): PreviewScenarioName {
  const name = new URLSearchParams(window.location.search).get('scenario');
  return (PREVIEW_SCENARIO_NAMES as readonly string[]).includes(name ?? '')
    ? (name as PreviewScenarioName)
    : PREVIEW_SCENARIO_NAMES[0];
}

function addPicker(current: PreviewScenarioName): void {
  const picker = document.createElement('select');
  picker.setAttribute('aria-label', 'Preview scenario');
  picker.style.cssText =
    'position:fixed;right:8px;bottom:8px;z-index:9999;max-width:60vw;padding:4px;font:12px monospace';
  for (const name of PREVIEW_SCENARIO_NAMES) {
    picker.append(new Option(`${name}: ${SCENARIOS[name].title}`, name, false, name === current));
  }
  // A reload: the console reads the server of the scenario from the address, once.
  picker.addEventListener('change', () => {
    // The name comes from the list by position, so no text of the page reaches the address.
    const name = PREVIEW_SCENARIO_NAMES[picker.selectedIndex] ?? PREVIEW_SCENARIO_NAMES[0];
    window.location.assign(`${PAGE}?scenario=${name}`);
  });
  document.body.append(picker);
}

/** Presses "Read the key" once the screen has drawn it, for the scenario that shows its state only after the read. */
function readKeyWhenDrawn(): void {
  const started = Date.now();
  const timer = window.setInterval(() => {
    const button = [...document.querySelectorAll('button')].find((candidate) =>
      /^(Read the key|Read it again|Прочитать ключ|Прочитать ещё раз)$/u.test(
        candidate.textContent.trim(),
      ),
    );
    if (button !== undefined && !button.disabled) {
      window.clearInterval(timer);
      button.click();
    } else if (Date.now() - started > 15_000) {
      window.clearInterval(timer);
    }
  }, 250);
}

const current = chosen();
const scenario = SCENARIOS[current];
window.history.replaceState(
  {},
  '',
  `/dashboard/fleet/servers?server=${scenario.server.id}&scenario=${current}`,
);
addPicker(current);
await import('../src/main.js');
if (scenario.readKeyOnOpen) readKeyWhenDrawn();
