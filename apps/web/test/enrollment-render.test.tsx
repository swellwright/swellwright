import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { MantineProvider } from '@mantine/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18next from 'i18next';
import type { ReactElement } from 'react';
import { prerender } from 'react-dom/static';
import { I18nextProvider, initReactI18next } from 'react-i18next';

import type {
  EnrollmentReport,
  EnrollmentState,
  Permission,
  ServerView,
} from '@swellwright/contracts';
import {
  DEFAULT_LANGUAGE,
  DEFAULT_NAMESPACE,
  NAMESPACES,
  resources,
  type Language,
} from '@swellwright/i18n';

import { startConsoleModules } from './support/console-modules.js';

// The console's own modules are loaded the way the bundler would (see the helper); the rest comes from Node.
const modules = await startConsoleModules();
const { theme } = await modules.load<typeof import('@swellwright/ui')>('@swellwright/ui');
const { EnrollmentSection, enrollmentQueryKey } = await modules.load<
  typeof import('../src/enrollment/enrollment-section.js')
>('/src/enrollment/enrollment-section.tsx');
const { StepUpProvider } =
  await modules.load<typeof import('../src/auth/step-up.js')>('/src/auth/step-up.tsx');
after(async () => {
  await modules.close();
});

const SERVER_ID = '00000000-0000-4000-8000-000000000001';
const ENTRY = '00000000-0000-4000-8000-000000000002';
const PASSWORD = 'the-password-that-must-never-be-drawn';

const server = {
  id: SERVER_ID,
  name: 'edge-1',
  address: '192.0.2.10',
  sshPort: 22,
  access: [
    {
      id: ENTRY,
      method: 'password',
      username: 'root',
      secret: { id: '00000000-0000-4000-8000-000000000009', name: 'edge-1 root', expired: false },
      sudoSecret: null,
    },
  ],
} as unknown as ServerView;

function state(overrides: Partial<EnrollmentState> = {}): EnrollmentState {
  return {
    serverId: SERVER_ID,
    destinationRevision: 3,
    hostKeyConfirmation: {
      serverId: SERVER_ID,
      destinationRevision: 3,
      algorithm: 'ssh-ed25519',
      fingerprintSha256: `SHA256:${'A'.repeat(43)}`,
      confirmedBy: 'owner',
      confirmedAt: '2026-12-31T10:00:00.000Z',
    },
    accessCandidates: [
      { accessId: ENTRY, username: 'root', method: 'password', eligible: true, approved: true },
    ],
    lastAttempt: null,
    lastReport: null,
    ...overrides,
  };
}

const report = (overrides: Partial<EnrollmentReport> = {}): EnrollmentReport => ({
  reportId: '00000000-0000-4000-8000-0000000000a1',
  requestId: '00000000-0000-4000-8000-0000000000a2',
  serverId: SERVER_ID,
  accessId: ENTRY,
  destinationRevision: 3,
  fingerprintSha256: `SHA256:${'A'.repeat(43)}`,
  requestedAt: '2026-12-31T10:01:00.000Z',
  finishedAt: '2026-12-31T10:01:02.000Z',
  durationMs: 1800,
  outcome: 'checked',
  loginError: null,
  verdict: 'blocked',
  os: {
    id: 'debian',
    versionId: '11',
    architecture: 'x86_64',
    kernel: null,
    profile: 'unsupported',
  },
  interpreter: { path: '/usr/bin/python3', present: true, version: '3.9.2' },
  serverTime: { utc: '2026-12-31T10:01:01.000Z', skewSeconds: 1 },
  checks: [
    { id: 'identity', status: 'ok', code: 'root', values: {} },
    { id: 'os', status: 'blocks', code: 'os_unsupported', values: { name: 'debian 11' } },
    { id: 'memory', status: 'warning', code: 'memory_low', values: { mb: 512, cpus: 1 } },
    { id: 'disk', status: 'unchecked', code: 'not_readable', values: { reason: 'disk_free_mb' } },
  ],
  refusals: ['os'],
  installerVersion: '1.3.0',
  ...overrides,
});

async function render(
  enrollment: EnrollmentState,
  options: { language?: Language; permissions?: Permission[] } = {},
): Promise<string> {
  const language = options.language ?? DEFAULT_LANGUAGE;
  const i18n = i18next.createInstance();
  await i18n.use(initReactI18next).init({
    resources,
    lng: language,
    fallbackLng: DEFAULT_LANGUAGE,
    ns: [...NAMESPACES],
    defaultNS: DEFAULT_NAMESPACE,
    initAsync: false,
    interpolation: { escapeValue: false },
  });
  const client = new QueryClient();
  client.setQueryData(enrollmentQueryKey(SERVER_ID), enrollment);
  const element: ReactElement = (
    <I18nextProvider i18n={i18n}>
      <MantineProvider defaultColorScheme="dark" theme={theme}>
        <QueryClientProvider client={client}>
          <StepUpProvider>
            <EnrollmentSection
              active
              permissions={options.permissions ?? ['servers:read', 'servers:write', 'servers:exec']}
              server={server}
            />
          </StepUpProvider>
        </QueryClientProvider>
      </MantineProvider>
    </I18nextProvider>
  );
  const { prelude } = await prerender(element);
  return new Response(prelude).text();
}

/** The opening tags of the buttons. */
const buttons = (html: string): string[] => html.match(/<button\b[^>]*>/gu) ?? [];

/** The button that starts the check, as drawn. */
const runButton = (html: string): string | undefined =>
  /<button\b[^>]*>(?:(?!<\/button>).)*Log in once and check/u.exec(html)?.[0];

describe('the connection of a clean server, as it is drawn', () => {
  it('draws four numbered steps under the title of the server, with the hint about the vault', async () => {
    const html = await render(state());
    assert.match(html, /Connect edge-1/u);
    assert.match(html, /Store it there as an SSH password secret/u);
    for (const step of ['Step 1', 'Step 2', 'Step 3', 'Step 4'])
      assert.match(html, new RegExp(step, 'u'));
    assert.match(html, /Confirm the host key/u);
    assert.match(html, /Check the server/u);
    assert.match(html, /Place the helper/u);
    assert.match(html, /Activate the helper/u);
    assert.doesNotMatch(html, /<input[^>]*type="password"/u, 'the password is never typed here');
    assert.doesNotMatch(html, new RegExp(PASSWORD, 'u'));
  });

  it('draws the last two steps dimmed, marked unavailable and with no control in them', async () => {
    const html = await render(state());
    const first = html.indexOf('data-unavailable="true"');
    assert.ok(first > 0);
    assert.equal((html.match(/data-unavailable="true"/gu) ?? []).length, 2);
    const tail = html.slice(first);
    assert.doesNotMatch(tail, /<(button|a|input|select|textarea)\b/u);
    assert.match(tail, /aria-disabled="true"/u);
    assert.match(tail, /Not available yet/u);
  });

  it('lets the check start when the key is confirmed and the password is approved', async () => {
    const html = await render(state());
    const button = runButton(html);
    assert.ok(button, 'there is a button to start the check');
    assert.doesNotMatch(button, /\sdisabled(=|\s|>)/u);
    assert.match(html, /Confirmed/u);
    assert.match(html, /Approved/u);
  });

  it('does not let the check start before the key is confirmed, and says why', async () => {
    const html = await render(state({ hostKeyConfirmation: null }));
    assert.match(runButton(html) ?? '', /\sdisabled(=|\s|>)/u);
    assert.match(html, /Confirm the host key first/u);
    assert.match(html, /Not confirmed/u);
  });

  it('does not let the check start with a password that is not approved, and says where to approve it', async () => {
    const html = await render(
      state({
        accessCandidates: [
          {
            accessId: ENTRY,
            username: 'root',
            method: 'password',
            eligible: true,
            approved: false,
          },
        ],
      }),
    );
    assert.match(runButton(html) ?? '', /\sdisabled(=|\s|>)/u);
    assert.match(html, /Approve the password for this server first/u);
    assert.match(html, /Confirming the key does not approve it/u);
  });

  it('draws no control to start a check for a role that may not run commands', async () => {
    const html = await render(state(), { permissions: ['servers:read'] });
    assert.equal(runButton(html), undefined);
    assert.match(html, /may not run commands/u);
    assert.equal(buttons(html).filter((tag) => tag.includes('Read the key')).length, 0);
  });

  it('draws every check of a report with its reason, what blocks first', async () => {
    const html = await render(state({ lastReport: report() }));
    assert.match(html, /Blocked: something stops the installation/u);
    assert.ok(html.indexOf('debian 11: outside what the installer supports') > 0);
    assert.ok(
      html.indexOf('Operating system') < html.indexOf('Memory'),
      'a check that blocks comes before a warning',
    );
    assert.match(html, /512 MB of memory: the installer warns below 900 MB/u);
    assert.match(html, /This could not be checked \(disk_free_mb\)\. Nothing is claimed/u);
    assert.match(html, /Not checked/u);
  });

  it('says that a failed login made one attempt and nothing else', async () => {
    const html = await render(
      state({
        lastReport: report({
          outcome: 'login_failed',
          loginError: 'authentication_failed',
          verdict: null,
          os: null,
          interpreter: null,
          serverTime: null,
          checks: [],
          refusals: [],
        }),
      }),
    );
    assert.match(html, /Exactly one attempt was made and nothing else was tried/u);
  });

  it('does not take a report of an earlier destination for the current one', async () => {
    const html = await render(state({ lastReport: report({ destinationRevision: 2 }) }));
    assert.match(html, /This report is for an earlier destination/u);
  });

  it('says that the outcome is not known when the last attempt has no end, and offers no repeat of it', async () => {
    const html = await render(
      state({
        lastAttempt: {
          reportId: '00000000-0000-4000-8000-0000000000a1',
          requestId: '00000000-0000-4000-8000-0000000000a2',
          accessId: ENTRY,
          destinationRevision: 3,
          current: true,
          state: 'lost',
          requestedAt: '2026-12-31T10:01:00.000Z',
          finishedAt: null,
          errorCode: null,
        },
      }),
    );
    assert.match(html, /The outcome of this check is not known/u);
    assert.match(html, /never logged in again/u);
  });

  for (const language of ['ru'] as const) {
    it(`draws the same screen in Russian (${language}) with no text left in English`, async () => {
      const html = await render(state({ lastReport: report() }), { language });
      assert.match(html, /Подключение edge-1/u);
      assert.match(html, /Шаг 4/u);
      assert.match(html, /Пока недоступно/u);
      assert.doesNotMatch(html, /Log in once and check|Confirm the host key|Not available yet/u);
    });
  }
});
