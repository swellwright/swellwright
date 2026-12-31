// The look follows the panel's drawer cards (src/shared/ui/section-card, the base overlay header, `DataList` rows) and its
// soft teal primary button. Connecting a clean server has no counterpart in the panel; the pieces are ours from
// `@swellwright/ui` and the same ones the host keys and access cards use. The password is never typed here: it comes
// from the vault, and its approval for this server (ADR 0051) stays a separate decision in the SSH destinations card.
import { Badge, Button, DataList, Group, Select, Stack, Text } from '@mantine/core';
import {
  IconChecklist,
  IconFingerprint,
  IconPackage,
  IconPlayerPlay,
  IconPlugConnected,
  IconRefresh,
} from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import {
  type EnrollmentCheck,
  type EnrollmentReport,
  type EnrollmentState,
  type HostKeyScan,
  type Permission,
  type ServerView,
} from '@swellwright/contracts';
import type { Namespace } from '@swellwright/i18n';
import {
  Callout,
  CopyableCodeBlock,
  ErrorMessageBlock,
  LoaderModal,
  OverlayHeader,
  SectionCard,
} from '@swellwright/ui';

import {
  ApiRequestError,
  confirmServerHostKey,
  getServerEnrollment,
  runServerEnrollmentPreflight,
  scanHostKey,
  StepUpCancelledError,
} from '../api.js';
import { useStepUp } from '../auth/step-up.js';
import { hostKeyMismatchOf, sshErrorText } from '../fleet/ssh-errors.js';
import { notifyError, notifySuccess } from '../shell/feedback.js';
import { QueryErrorCard } from '../security/query-error.js';
import { useTimeFirst } from '../security/time-first.js';
import {
  AttemptIds,
  checkBlock,
  confirmRequestOf,
  defaultEntry,
  preflightAction,
  eligibleEntries,
  enrollmentQueryKey,
  isCurrentScan,
  isStaleReport,
  orderedChecks,
  sentenceValues,
  STATUS_COLOR,
} from './enrollment-model.js';

const ENROLLMENT_ERRORS = [
  'enrollment_host_key_unconfirmed',
  'enrollment_access_unsupported',
  'enrollment_busy',
  'enrollment_deadline',
  'enrollment_outcome_unknown',
  'enrollment_request_mismatch',
  'enrollment_request_refused',
  'secret_destination_unapproved',
  'secret_expired',
  'vault_sealed',
  'destination_changed',
] as const;
type EnrollmentErrorCode = (typeof ENROLLMENT_ERRORS)[number];

const isEnrollmentError = (code: string): code is EnrollmentErrorCode =>
  (ENROLLMENT_ERRORS as readonly string[]).includes(code);

/** What the person reads when a step did not go through: the reasons of this area first, then what SSH calls say. */
function stepErrorText(t: TFunction<Namespace[]>, error: unknown, forbidden: string): string {
  if (error instanceof ApiRequestError && isEnrollmentError(error.code)) {
    return t(`connect:errors.${error.code}`);
  }
  return sshErrorText(t, error, t('servers:signInAgain'), forbidden);
}

export { enrollmentQueryKey };

/** A step of the path: the number, what it is, and what it says about itself. */
function StepHeader({
  number,
  title,
  subtitle,
  icon,
  color,
  badge,
}: {
  number: number;
  title: string;
  subtitle: string;
  icon: typeof IconFingerprint;
  color: string;
  badge?: { label: string; color: string };
}) {
  const { t } = useTranslation(['connect']);
  return (
    <Group align="flex-start" gap="xs" justify="space-between" wrap="nowrap">
      <Stack gap={4}>
        <Text c="dimmed" fw={600} size="xs" tt="uppercase">
          {t('connect:step', { number })}
        </Text>
        <OverlayHeader
          icon={icon}
          iconColor={color}
          subtitle={subtitle}
          title={title}
          titleOrder={5}
        />
      </Stack>
      {badge ? (
        <Badge color={badge.color} size="lg" variant="soft">
          {badge.label}
        </Badge>
      ) : null}
    </Group>
  );
}

function HostKeyStep({
  server,
  state,
  canWrite,
  onChanged,
}: {
  server: ServerView;
  state: EnrollmentState;
  canWrite: boolean;
  onChanged: () => void;
}) {
  const { t } = useTranslation(['connect', 'servers', 'common', 'errors']);
  const formatTime = useTimeFirst();
  const confirmation = state.hostKeyConfirmation;

  // Reading the key sends no credential, but it opens a connection: only when the person asks.
  const scan = useMutation({
    mutationFn: () => scanHostKey(server.id),
    onError: (error) => {
      notifyError(
        t('connect:hostKey.readFailed'),
        stepErrorText(t, error, t('servers:hostKeys.forbidden')),
      );
    },
  });
  const confirm = useMutation({
    // What is confirmed is the key the person saw, for the revision it was read at: not the revision the page has by now.
    mutationFn: (request: { scan: HostKeyScan; replace: boolean }) =>
      confirmServerHostKey(server.id, confirmRequestOf(request.scan, request.replace)),
    onSuccess: () => {
      notifySuccess(
        t('servers:toast.success'),
        t('connect:hostKey.toastConfirmed', { name: server.name }),
      );
      scan.reset();
      onChanged();
    },
    onError: (error) => {
      notifyError(
        t('connect:hostKey.toastFailed'),
        stepErrorText(t, error, t('servers:hostKeys.forbidden')),
      );
    },
  });

  // A scan of an earlier revision is not shown as current: the server moved on (address, port or keys) since it was read.
  const scanned = scan.data && isCurrentScan(scan.data, state) ? scan.data : undefined;
  const staleScan = scan.data !== undefined && scanned === undefined;
  const mismatch = hostKeyMismatchOf(confirm.error);
  const differs = scanned?.status === 'differs';

  return (
    <SectionCard.Root>
      <SectionCard.Section>
        <StepHeader
          badge={
            confirmation === null
              ? { label: t('connect:hostKey.unconfirmed'), color: 'gray' }
              : { label: t('connect:hostKey.confirmed'), color: 'teal' }
          }
          color="teal"
          icon={IconFingerprint}
          number={1}
          subtitle={t('connect:hostKey.subtitle')}
          title={t('connect:hostKey.title')}
        />
      </SectionCard.Section>
      <SectionCard.Section>
        <Stack gap="md">
          {confirmation === null ? (
            <Text c="dimmed" size="sm">
              {t('connect:hostKey.unconfirmedText')}
            </Text>
          ) : (
            <Stack gap="xs">
              <DataList orientation="vertical" withDivider>
                <DataList.Item>
                  <DataList.ItemLabel>{t('connect:hostKey.algorithm')}</DataList.ItemLabel>
                  <DataList.ItemValue>
                    <Badge color="gray" size="lg" variant="soft">
                      {confirmation.algorithm}
                    </Badge>
                  </DataList.ItemValue>
                </DataList.Item>
              </DataList>
              <CopyableCodeBlock
                copiedLabel={t('common:copied')}
                copyLabel={t('common:copy')}
                inputWrapperProps={{ label: t('connect:hostKey.fingerprint') }}
                value={confirmation.fingerprintSha256}
                wrap
              />
              <Text c="dimmed" size="xs">
                {t('connect:hostKey.confirmedBy', {
                  name: confirmation.confirmedBy ?? '–',
                  time: formatTime(confirmation.confirmedAt),
                })}
                {' · '}
                {t('connect:hostKey.confirmedRevision', {
                  revision: confirmation.destinationRevision,
                })}
              </Text>
            </Stack>
          )}

          {scan.isPending ? (
            <LoaderModal
              label={t('connect:hostKey.reading', {
                address: server.address,
                port: server.sshPort,
              })}
              mih="120px"
            />
          ) : null}

          {staleScan ? <Callout color="yellow">{t('connect:hostKey.staleScan')}</Callout> : null}

          {scanned ? (
            <Stack gap="md">
              <Badge
                color={
                  scanned.status === 'differs'
                    ? 'red'
                    : scanned.status === 'pinned'
                      ? 'teal'
                      : 'cyan'
                }
                size="lg"
                variant="soft"
                w="fit-content"
              >
                {t(`connect:hostKey.statuses.${scanned.status}`)}
              </Badge>
              <DataList orientation="vertical" withDivider>
                <DataList.Item>
                  <DataList.ItemLabel>{t('connect:hostKey.algorithm')}</DataList.ItemLabel>
                  <DataList.ItemValue>
                    <Badge color="gray" size="lg" variant="soft">
                      {scanned.algorithm}
                    </Badge>
                  </DataList.ItemValue>
                </DataList.Item>
              </DataList>
              <CopyableCodeBlock
                copiedLabel={t('common:copied')}
                copyLabel={t('common:copy')}
                inputWrapperProps={{ label: t('connect:hostKey.fingerprint') }}
                value={scanned.fingerprintSha256}
                wrap
              />
              {differs ? (
                <Callout color="red" title={t('connect:hostKey.differsTitle')}>
                  {t('connect:hostKey.differsText')}
                </Callout>
              ) : null}
            </Stack>
          ) : null}

          {confirm.error !== null ? (
            mismatch ? (
              <Callout color="red" title={t('connect:hostKey.mismatchTitle')}>
                {t('connect:hostKey.mismatchText')}
              </Callout>
            ) : (
              <ErrorMessageBlock
                copiedLabel={t('common:copied')}
                copyLabel={t('common:copy')}
                message={stepErrorText(t, confirm.error, t('servers:hostKeys.forbidden'))}
              />
            )
          ) : null}

          {canWrite ? (
            <Group gap="xs" justify="flex-end">
              <Button
                disabled={confirm.isPending}
                leftSection={<IconRefresh size={16} />}
                loading={scan.isPending}
                onClick={() => {
                  confirm.reset();
                  scan.mutate();
                }}
                size="md"
                variant="default"
              >
                {scanned || staleScan || confirmation
                  ? t('connect:hostKey.again')
                  : t('connect:hostKey.read')}
              </Button>
              {scanned ? (
                <Button
                  color={differs ? 'red' : 'teal'}
                  loading={confirm.isPending}
                  onClick={() => {
                    confirm.mutate({ scan: scanned, replace: differs });
                  }}
                  size="md"
                  variant="soft"
                >
                  {differs ? t('connect:hostKey.replace') : t('connect:hostKey.confirm')}
                </Button>
              ) : null}
            </Group>
          ) : null}
        </Stack>
      </SectionCard.Section>
    </SectionCard.Root>
  );
}

function CheckRow({ check }: { check: EnrollmentCheck }) {
  const { t } = useTranslation(['connect']);
  // The sentence of a check takes the values the server reported, which differ by sentence; the typed key list of the
  // resources cannot express that for a computed key, so this one call is untyped. Every sentence is listed in the
  // `connect` namespace and the test of the texts holds the list to the contract's codes.
  const sentence = t as unknown as (key: string, values: Record<string, string>) => string;
  return (
    <Group align="flex-start" gap="sm" wrap="nowrap">
      <Badge color={STATUS_COLOR[check.status]} miw={132} size="lg" variant="soft">
        {t(`connect:check.statuses.${check.status}`)}
      </Badge>
      <Stack gap={0}>
        <Text fw={600} size="sm">
          {t(`connect:check.checks.${check.id}`)}
        </Text>
        <Text c="dimmed" size="sm" style={{ overflowWrap: 'anywhere' }}>
          {sentence(`connect:check.codes.${check.code}`, sentenceValues(check))}
        </Text>
      </Stack>
    </Group>
  );
}

function ReportView({ report, stale }: { report: EnrollmentReport; stale: boolean }) {
  const { t } = useTranslation(['connect']);
  const formatTime = useTimeFirst();
  const verdictColor =
    report.verdict === 'ready' ? 'teal' : report.verdict === 'blocked' ? 'red' : 'yellow';
  return (
    <Stack gap="md">
      {stale ? <Callout color="yellow">{t('connect:check.staleReport')}</Callout> : null}
      <Group gap="xs" justify="space-between">
        <Badge color={report.outcome === 'checked' ? verdictColor : 'red'} size="lg" variant="soft">
          {report.verdict === null
            ? t(`connect:check.outcomes.${report.outcome}`)
            : t(`connect:check.verdicts.${report.verdict}`)}
        </Badge>
        <Text c="dimmed" size="xs">
          {t('connect:check.when', {
            time: formatTime(report.finishedAt),
            ms: report.durationMs,
          })}
        </Text>
      </Group>
      {report.outcome === 'login_failed' && report.loginError !== null ? (
        <Callout color="red">{t(`connect:check.loginErrors.${report.loginError}`)}</Callout>
      ) : null}
      {report.outcome === 'unreadable' ? (
        <Callout color="red">{t('connect:check.unreadableText')}</Callout>
      ) : null}
      {report.outcome === 'checked' ? (
        <Stack gap="sm">
          {report.os ? (
            <Text c="dimmed" size="sm">
              {t('connect:check.os', {
                name: `${report.os.id ?? '?'} ${report.os.versionId ?? ''}`.trim(),
              })}
              {' · '}
              {t(`connect:check.profiles.${report.os.profile}`)}
            </Text>
          ) : null}
          {orderedChecks(report).map((check) => (
            <CheckRow check={check} key={check.id} />
          ))}
          {report.serverTime?.utc ? (
            <Text c="dimmed" size="xs">
              {t('connect:check.clock', {
                utc: formatTime(report.serverTime.utc),
                skew: report.serverTime.skewSeconds ?? '?',
              })}
            </Text>
          ) : (
            <Text c="dimmed" size="xs">
              {t('connect:check.clockUnknown')}
            </Text>
          )}
        </Stack>
      ) : null}
    </Stack>
  );
}

function CheckStep({
  server,
  state,
  canExec,
  onChanged,
}: {
  server: ServerView;
  state: EnrollmentState;
  canExec: boolean;
  onChanged: () => void;
}) {
  const { t } = useTranslation(['connect', 'servers', 'common', 'errors']);
  const step = useStepUp();
  const [chosen, setChosen] = useState<string | null>(null);
  // An unanswered request ID is kept in the tab, so that a reload asks again with the same one.
  const ids = useMemo(
    () => new AttemptIds(undefined, `sw:enrollment:pending:${server.id}`),
    [server.id],
  );
  const lastAttempt = state.lastAttempt;
  useEffect(() => {
    ids.reconcile(lastAttempt);
  }, [ids, lastAttempt]);

  const entries = eligibleEntries(state);
  const accessId = chosen ?? defaultEntry(state);
  const block = checkBlock(state, accessId, canExec);
  const entry = state.accessCandidates.find((candidate) => candidate.accessId === accessId);
  const secretName = (id: string): string =>
    server.access.find((access) => access.id === id)?.secret.name ?? '–';

  const run = useMutation({
    // The step-up dialog (a fresh code) is the existing one; the call is repeated with the same request ID after it, and
    // that is safe: nothing was recorded before the code was accepted, and a repeat never logs in a second time.
    mutationFn: () => {
      if (accessId === null) throw new Error('No entry was chosen.');
      // The request ID is taken once, here, before the dialog asks for a code (see `preflightAction`).
      const action = preflightAction(
        ids,
        `${server.id}|${accessId}|${String(state.destinationRevision)}`,
        { accessId, expectedRevision: state.destinationRevision },
        (request) => runServerEnrollmentPreflight(server.id, request),
      );
      return step.run(action);
    },
    onSettled: (_report, error) => {
      ids.settle(error);
      onChanged();
    },
    onError: (error) => {
      if (error instanceof StepUpCancelledError) return;
      notifyError(
        t('connect:check.failedTitle'),
        stepErrorText(t, error, t('connect:check.forbidden')),
      );
    },
  });

  const newest = [run.data, state.lastReport]
    .filter((report): report is EnrollmentReport => report !== undefined && report !== null)
    .sort((a, b) => b.finishedAt.localeCompare(a.finishedAt))[0];
  const last = state.lastAttempt;
  const unknown =
    (last?.state === 'lost' || last?.state === 'reserved') &&
    (newest === undefined || last.requestedAt > newest.requestedAt);
  const blockText: Record<Exclude<typeof block, null>, string> = {
    forbidden: t('connect:check.forbidden'),
    confirmation: t('connect:check.needConfirmation'),
    entry: t('connect:check.needEntry'),
    approval: t('connect:check.needApproval'),
  };

  return (
    <SectionCard.Root>
      <SectionCard.Section>
        <StepHeader
          color="cyan"
          icon={IconChecklist}
          number={2}
          subtitle={t('connect:check.subtitle')}
          title={t('connect:check.title')}
        />
      </SectionCard.Section>
      <SectionCard.Section>
        <Stack gap="md">
          {entries.length === 0 ? (
            <Callout color="yellow">{t('connect:check.noEntry')}</Callout>
          ) : entries.length === 1 && entry ? (
            <DataList orientation="vertical" withDivider>
              <DataList.Item>
                <DataList.ItemLabel>{t('connect:check.access')}</DataList.ItemLabel>
                <DataList.ItemValue>
                  <Text ff="monospace" size="sm">
                    {t('connect:check.entryLabel', { secret: secretName(entry.accessId) })}
                  </Text>
                </DataList.ItemValue>
              </DataList.Item>
            </DataList>
          ) : (
            <Select
              allowDeselect={false}
              data={entries.map((candidate) => ({
                value: candidate.accessId,
                label: t('connect:check.entryLabel', { secret: secretName(candidate.accessId) }),
              }))}
              label={t('connect:check.access')}
              onChange={setChosen}
              styles={{ label: { fontWeight: 600 } }}
              value={accessId}
            />
          )}

          {entry ? (
            <Stack gap={4}>
              <Group gap="xs">
                <Text fw={600} size="sm">
                  {t('connect:check.approval')}
                </Text>
                <Badge color={entry.approved ? 'teal' : 'yellow'} size="lg" variant="soft">
                  {entry.approved ? t('connect:check.approved') : t('connect:check.notApproved')}
                </Badge>
              </Group>
              {!entry.approved ? (
                <Text c="dimmed" size="xs">
                  {t('connect:check.approvalHint')}
                </Text>
              ) : null}
            </Stack>
          ) : null}

          {run.isPending ? (
            <LoaderModal label={t('connect:check.running', { name: server.name })} mih="120px" />
          ) : null}

          {unknown ? (
            <Callout color="yellow" title={t('connect:check.unknownTitle')}>
              {last.state === 'reserved'
                ? t('connect:check.busyText')
                : t('connect:check.unknownText')}
            </Callout>
          ) : null}

          {newest ? <ReportView report={newest} stale={isStaleReport(newest, state)} /> : null}

          {block !== null && block !== 'forbidden' ? (
            <Text c="dimmed" size="xs">
              {blockText[block]}
            </Text>
          ) : null}
          {block === 'forbidden' ? (
            <Callout color="gray">{blockText.forbidden}</Callout>
          ) : (
            <Group justify="flex-end">
              <Button
                color="teal"
                disabled={block !== null}
                leftSection={<IconPlugConnected size={16} />}
                loading={run.isPending}
                onClick={() => {
                  run.mutate();
                }}
                size="md"
                variant="soft"
              >
                {t('connect:check.run')}
              </Button>
            </Group>
          )}
        </Stack>
      </SectionCard.Section>
    </SectionCard.Root>
  );
}

/** A step that is not built yet: shown, dimmed, with no control. It says what comes, and that it cannot be done here. */
function UnavailableStep({
  number,
  title,
  subtitle,
  text,
  icon,
}: {
  number: number;
  title: string;
  subtitle: string;
  text: string;
  icon: typeof IconPackage;
}) {
  return (
    <SectionCard.Root aria-disabled="true" data-unavailable="true" style={{ opacity: 0.55 }}>
      <SectionCard.Section>
        <StepHeader color="gray" icon={icon} number={number} subtitle={subtitle} title={title} />
      </SectionCard.Section>
      <SectionCard.Section>
        <Text c="dimmed" size="sm">
          {text}
        </Text>
      </SectionCard.Section>
    </SectionCard.Root>
  );
}

/**
 * The first steps of connecting a clean server (ADR 0060), above the cards that manage its keys, access and approvals:
 * confirm the host key, then one read-only look with the stored password. The next two steps are shown and are not
 * available.
 */
export function EnrollmentSection({
  server,
  permissions,
  active,
}: {
  server: ServerView;
  permissions: readonly Permission[];
  active: boolean;
}) {
  const { t } = useTranslation(['connect', 'servers', 'common']);
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: enrollmentQueryKey(server.id),
    queryFn: () => getServerEnrollment(server.id),
    enabled: active && permissions.includes('servers:read'),
    retry: false,
  });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: enrollmentQueryKey(server.id) });
    void queryClient.invalidateQueries({ queryKey: ['server', server.id] });
    void queryClient.invalidateQueries({ queryKey: ['servers'] });
  };

  let body;
  if (query.isPending) {
    body = <LoaderModal label={t('common:loading')} mih="120px" />;
  } else if (query.isError) {
    body = (
      <QueryErrorCard
        message={t('connect:loadFailedText')}
        onRetry={() => void query.refetch()}
        title={t('connect:loadFailedTitle')}
      />
    );
  } else {
    body = (
      <>
        <HostKeyStep
          canWrite={permissions.includes('servers:write')}
          onChanged={refresh}
          server={server}
          state={query.data}
        />
        <CheckStep
          canExec={permissions.includes('servers:exec')}
          onChanged={refresh}
          server={server}
          state={query.data}
        />
        <UnavailableStep
          icon={IconPackage}
          number={3}
          subtitle={t('connect:placement.subtitle')}
          text={t('connect:placement.text')}
          title={t('connect:placement.title')}
        />
        <UnavailableStep
          icon={IconPlayerPlay}
          number={4}
          subtitle={t('connect:activation.subtitle')}
          text={t('connect:activation.text')}
          title={t('connect:activation.title')}
        />
      </>
    );
  }

  return (
    <Stack gap="md">
      <SectionCard.Root>
        <SectionCard.Section>
          <OverlayHeader
            icon={IconPlugConnected}
            iconColor="teal"
            subtitle={t('connect:subtitle')}
            title={t('connect:title', { name: server.name })}
            titleOrder={5}
          />
        </SectionCard.Section>
        <SectionCard.Section>
          <Callout color="cyan">{t('connect:vaultHint')}</Callout>
        </SectionCard.Section>
      </SectionCard.Root>
      {body}
    </Stack>
  );
}
