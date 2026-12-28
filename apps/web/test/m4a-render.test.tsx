import assert from 'node:assert/strict';
import { after, afterEach, describe, it } from 'node:test';

import { MantineProvider } from '@mantine/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18next from 'i18next';
import type { ReactElement } from 'react';
import { prerender } from 'react-dom/static';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { MemoryRouter } from 'react-router';

import { M4A_FIXTURES, type M4aRunView, type SessionInfo } from '@swellwright/contracts';
import {
  DEFAULT_LANGUAGE,
  DEFAULT_NAMESPACE,
  NAMESPACES,
  resources,
  type Language,
} from '@swellwright/i18n';

import {
  rollbackPartialSlotOpenRun,
  SCENARIOS,
  staleWithPendingRevocationRun,
} from '../dev/m4a-scenarios.js';
import { actionsWithoutRun, describeRun, type ActionFact } from '../src/m4a/run-model.js';
import { startConsoleModules } from './support/console-modules.js';

// The console's own modules are loaded the way the bundler would (see the helper); the rest comes from Node.
const modules = await startConsoleModules();
const { theme } = await modules.load<typeof import('@swellwright/ui')>('@swellwright/ui');
const { ConsoleProvider } = await modules.load<typeof import('../src/shell/console-context.js')>(
  '/src/shell/console-context.tsx',
);
const { M4aRoute } = await modules.load<typeof import('../src/router.js')>('/src/router.tsx');
const { ActionsCard, RunView } =
  await modules.load<typeof import('../src/m4a/run-view.js')>('/src/m4a/run-view.tsx');
after(async () => {
  await modules.close();
});

const { runs } = M4A_FIXTURES;
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

function session(permissions: SessionInfo['permissions']): SessionInfo {
  return {
    user: {
      id: '0193f5a0-7b3c-7000-8000-00000000f001',
      username: 'someone',
      displayName: null,
      role: 'observer',
      language: null,
      theme: 'dark',
    },
    permissions,
    expiresAt: '2099-01-01T00:00:00Z',
  };
}

async function render(
  element: ReactElement,
  options: { language?: Language; permissions?: SessionInfo['permissions']; url?: string } = {},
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
  const { prelude } = await prerender(
    <I18nextProvider i18n={i18n}>
      <MantineProvider defaultColorScheme="dark" theme={theme}>
        <QueryClientProvider client={new QueryClient()}>
          <ConsoleProvider
            value={{
              session: session(options.permissions ?? ['runs:read']),
              signOut: () => Promise.resolve(),
            }}
          >
            <MemoryRouter initialEntries={[options.url ?? '/']}>{element}</MemoryRouter>
          </ConsoleProvider>
        </QueryClientProvider>
      </MantineProvider>
    </I18nextProvider>,
  );
  return new Response(prelude).text();
}

/** The opening tags of the buttons that carry the action they stand for. */
const actionButtons = (html: string): string[] =>
  html.match(/<button\b[^>]*\bdata-action="[^"]*"[^>]*>/gu) ?? [];

/** Those among them that can be pressed: a disabled button has the attribute, and Mantine marks it too. */
const pressable = (html: string): string[] =>
  actionButtons(html).filter(
    (tag) => !/\sdisabled(=|\s|>)/u.test(tag) || !tag.includes('data-disabled'),
  );

const noRuns = (html: string): void => {
  assert.doesNotMatch(html, /<form\b/u);
  assert.doesNotMatch(html, /type="submit"/u);
};

describe('the controls of the screen, as they are drawn', () => {
  it('the detector sees a control that can be pressed', async () => {
    // The type of an action says `enabled: false`, so a control that can be pressed has to be forced in.
    const enabled = {
      kind: 'approve',
      enabled: true,
      needsEvidenceReference: false,
    } as unknown as ActionFact;
    const html = await render(<ActionsCard actions={[enabled]} />);
    assert.equal(actionButtons(html).length, 1);
    assert.equal(pressable(html).length, 1);
  });

  it('draws every control of a screen without a run as a disabled button, with the reason beside it', async () => {
    const actions = actionsWithoutRun();
    const html = await render(<ActionsCard actions={actions} />);
    assert.equal(actionButtons(html).length, actions.length);
    assert.deepEqual(pressable(html), []);
    assert.match(html, /Not available in this build/u);
    assert.match(html, /aria-describedby="m4a-actions-reason"/u);
    noRuns(html);
  });

  for (const language of ['en', 'ru'] as const) {
    it(`draws every control of every run as a disabled button (${language}), and nothing posts`, async () => {
      const views: M4aRunView[] = [...Object.values(runs), ...Object.values(SCENARIOS)];
      for (const view of views) {
        const facts = describeRun(view);
        const html = await render(
          <RunView events={[]} facts={facts} onOpenRun={() => undefined} />,
          { language },
        );
        assert.equal(actionButtons(html).length, facts.actions.length, view.id);
        assert.deepEqual(pressable(html), [], view.id);
        noRuns(html);
      }
    });
  }
});

describe('what a screen of a run claims', () => {
  it('shows a pending revocation of an approval that is out of date without saying that the approval holds', async () => {
    const html = await render(
      <RunView
        events={[]}
        facts={describeRun(staleWithPendingRevocationRun)}
        onOpenRun={() => undefined}
      />,
    );
    assert.match(html, /Out of date/u);
    assert.match(html, /A revocation was asked for\. It is not confirmed as in effect\./u);
    assert.doesNotMatch(html, /in force|still valid|stays approved|remains approved/iu);

    const ru = await render(
      <RunView
        events={[]}
        facts={describeRun(staleWithPendingRevocationRun)}
        onOpenRun={() => undefined}
      />,
      { language: 'ru' },
    );
    assert.match(ru, /Устарело/u);
    assert.match(ru, /Отзыв запрошен\. Его вступление в силу не подтверждено\./u);
    assert.doesNotMatch(ru, /остаётся в силе|по-прежнему действует/iu);
  });

  it('shows a rollback that is only partly confirmed with what is still open, and no claim that the marker is gone', async () => {
    for (const view of [runs.rollbackPartial, rollbackPartialSlotOpenRun]) {
      const html = await render(
        <RunView events={[]} facts={describeRun(view)} onOpenRun={() => undefined} />,
      );
      assert.match(html, /The rollback is only partly confirmed/u);
      assert.match(html, /Conditions not confirmed/u);
      assert.match(html, /The conditions that are not confirmed are listed below/u);
      assert.match(html, /That unrelated entries are unchanged/u);
      assert.doesNotMatch(html, /marker is gone|has been removed|Partly rolled back/u);
    }
    const open = await render(
      <RunView
        events={[]}
        facts={describeRun(rollbackPartialSlotOpenRun)}
        onOpenRun={() => undefined}
      />,
    );
    assert.match(open, /That the slot is empty/u);
    assert.match(open, /That the guard is retained/u);
    assert.match(open, /Held: the slot is blocked/u);
  });

  it('names the release of a lost attempt as the release of its guard, and the outcome as recorded', async () => {
    const html = await render(
      <RunView events={[]} facts={describeRun(runs.lostResolved)} onOpenRun={() => undefined} />,
    );
    assert.match(html, /Release of the slot guard/u);
    assert.match(html, /Outcome recorded at/u);
    assert.doesNotMatch(html, /completed|Resolved at|Release of a lost attempt/u);
    const ru = await render(
      <RunView events={[]} facts={describeRun(runs.lostResolved)} onOpenRun={() => undefined} />,
      { language: 'ru' },
    );
    assert.match(ru, /Снятие блокировки слота/u);
    assert.doesNotMatch(ru, /заверш/u);
  });
});

describe('the route of the screen', () => {
  it('shows the page to a role that can read runs', async () => {
    const html = await render(<M4aRoute />, { permissions: ['runs:read'] });
    assert.match(html, /One reversible action on a disposable lab target/u);
  });

  it('shows no page, and asks for no run, when the role cannot read runs', async () => {
    let asked = 0;
    globalThis.fetch = () => {
      asked += 1;
      return Promise.reject(new Error('no request may be made'));
    };
    const url = `/dashboard/operations/m4a?run=${runs.lost.id}`;
    // The roles that can do other things in the console, and none of them can read a run.
    const roles: SessionInfo['permissions'][] = [
      [],
      ['servers:read'],
      ['servers:read', 'servers:exec'],
    ];
    for (const permissions of roles) {
      const html = await render(<M4aRoute />, { permissions, url });
      assert.doesNotMatch(html, /One reversible action/u, permissions.join());
      assert.doesNotMatch(html, new RegExp(runs.lost.id, 'u'));
      assert.match(html, new RegExp(resources.en.shell.forbidden.title, 'u'));
    }
    assert.equal(asked, 0);
  });

  it('says why to the person who cannot read runs', async () => {
    const html = await render(<M4aRoute />, { permissions: ['servers:read'] });
    assert.match(html, new RegExp(resources.en.shell.forbidden.title, 'u'));
  });
});
