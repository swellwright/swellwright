// The M4a screen (Operations, Lab marker; ADR 0057, Delivery PR 6): it opens one saved run by its ID and shows what the
// server recorded. It reads and nothing else: there is no list of runs (none was read, so "no runs" is never said),
// no request for a new run, no approval, no revocation and no resolution. Those controls are drawn off, with their
// reason, so that a person sees the next step; this build has no code that could send them.
import { Button, Stack, TextInput } from '@mantine/core';
import { IconCloudOff, IconFlask, IconRefresh, IconSearch } from '@tabler/icons-react';
import type { TFunction } from 'i18next';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router';

import type { Namespace } from '@swellwright/i18n';
import {
  Callout,
  HeaderAction,
  HeaderActions,
  LoadingScreen,
  OverlayHeader,
  PageHeader,
  SectionCard,
} from '@swellwright/ui';

import { FailureCard } from '../settings/plugin-shared.js';
import { parseRunId } from './run-id.js';
import { actionsWithoutRun, describeEvent, describeRun } from './run-model.js';
import { ActionsCard, DisabledBanner, EmulatorBanner, RunView } from './run-view.js';
import type { RunWatchSnapshot } from './run-watch.js';
import { useRunWatch } from './use-run-watch.js';

function OpenRunCard({
  initial,
  invalid,
  onOpen,
}: {
  initial: string;
  invalid: boolean;
  onOpen: (text: string) => void;
}) {
  const { t } = useTranslation('m4a');
  const [draft, setDraft] = useState(initial);
  return (
    <SectionCard.Root>
      <SectionCard.Section>
        <OverlayHeader
          icon={IconSearch}
          iconColor="cyan"
          iconSize={18}
          subtitle={t('open.subtitle')}
          title={t('open.title')}
          titleOrder={5}
        />
      </SectionCard.Section>
      <SectionCard.Section>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            onOpen(draft);
          }}
        >
          <Stack gap="sm">
            <TextInput
              autoComplete="off"
              error={invalid ? t('open.invalid') : undefined}
              label={t('open.label')}
              onChange={(event) => {
                setDraft(event.currentTarget.value);
              }}
              spellCheck={false}
              styles={{ input: { fontFamily: 'monospace' }, label: { fontWeight: 500 } }}
              value={draft}
            />
            <div>
              <Button color="teal" size="md" type="submit" variant="soft">
                {t('open.button')}
              </Button>
            </div>
          </Stack>
        </form>
      </SectionCard.Section>
    </SectionCard.Root>
  );
}

/** What went wrong while the person has no data to look at: a card with the reason and, where it helps, a retry. */
function Problem({ snapshot, refresh }: { snapshot: RunWatchSnapshot; refresh: () => void }) {
  const { t } = useTranslation(['m4a', 'errors']);
  switch (snapshot.status) {
    case 'unauthorized':
      return (
        <FailureCard
          message={t('signInAgain')}
          onRetry={refresh}
          retrying={snapshot.busy}
          title={t('load.failedTitle')}
        />
      );
    case 'forbidden':
      return <FailureCard message={t('readForbidden')} title={t('load.forbiddenTitle')} />;
    case 'not_found':
      return (
        <FailureCard
          message={t('load.notFound')}
          onRetry={refresh}
          retrying={snapshot.busy}
          title={t('load.notFoundTitle')}
        />
      );
    default:
      return (
        <FailureCard
          message={failureText(t, snapshot.failure)}
          onRetry={refresh}
          retrying={snapshot.busy}
          title={t('load.failedTitle')}
        />
      );
  }
}

function failureText(t: TFunction<Namespace[]>, failure: RunWatchSnapshot['failure']): string {
  switch (failure) {
    case 'unreachable':
      return t('errors:unreachable');
    case 'timeout':
      return t('m4a:load.timeout');
    case 'invalid':
      return t('m4a:load.invalidFeed');
    default:
      return t('errors:server');
  }
}

/** The body under the open card: what the run is, or why it cannot be shown. */
function RunBody({
  snapshot,
  refresh,
  onOpenRun,
}: {
  snapshot: RunWatchSnapshot;
  refresh: () => void;
  onOpenRun: (id: string) => void;
}) {
  const { t } = useTranslation(['m4a', 'errors']);
  const { run, events } = snapshot;
  const facts = useMemo(() => (run === null ? null : describeRun(run)), [run]);
  const eventFacts = useMemo(() => events.map(describeEvent), [events]);

  if (snapshot.status === 'loading') {
    return <LoadingScreen height="40vh" />;
  }
  if (facts === null) {
    return <Problem refresh={refresh} snapshot={snapshot} />;
  }
  return (
    <Stack gap="md">
      {snapshot.stale ? (
        <Callout color="orange" icon={<IconCloudOff size={20} />}>
          {t('load.stale')} {failureText(t, snapshot.failure)}
        </Callout>
      ) : null}
      {facts.emulator ? <EmulatorBanner /> : null}
      <RunView events={eventFacts} facts={facts} onOpenRun={onOpenRun} />
    </Stack>
  );
}

export function M4aPage() {
  const { t } = useTranslation(['m4a', 'common']);
  const [params, setParams] = useSearchParams();
  // An empty `?run=` is no run, not a bad one.
  const asked = params.get('run');
  const rawRun = asked === '' ? null : asked;
  const runId = parseRunId(rawRun);
  const { snapshot, refresh } = useRunWatch(runId);

  // What was typed and is not an ID stays here: it is not put in the address.
  const [typedInvalid, setTypedInvalid] = useState(false);
  const open = (value: string): void => {
    const text = value.trim();
    const id = parseRunId(text);
    setTypedInvalid(text !== '' && id === null);
    if (text === '' || id !== null) {
      setParams(id === null ? {} : { run: id });
    }
  };

  return (
    <>
      <PageHeader
        actions={
          <HeaderActions>
            <HeaderAction
              disabled={runId === null}
              icon={IconRefresh}
              label={t('common:refresh')}
              loading={snapshot.busy && runId !== null}
              onClick={refresh}
            />
          </HeaderActions>
        }
        description={t('header.description')}
        icon={<IconFlask size={24} />}
        title={t('header.title')}
      />
      <Stack gap="md">
        <DisabledBanner />
        <OpenRunCard
          initial={rawRun ?? ''}
          invalid={typedInvalid || (rawRun !== null && runId === null)}
          key={rawRun ?? ''}
          onOpen={open}
        />
        {runId === null ? (
          <ActionsCard actions={actionsWithoutRun()} />
        ) : (
          <RunBody
            onOpenRun={(id) => {
              setTypedInvalid(false);
              setParams({ run: id });
            }}
            refresh={refresh}
            snapshot={snapshot}
          />
        )}
      </Stack>
    </>
  );
}
