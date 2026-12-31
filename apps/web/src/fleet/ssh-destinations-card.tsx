import { Badge, Box, Button, DataList, Group, Loader, Stack, Text } from '@mantine/core';
import { modals } from '@mantine/modals';
import { IconShieldLock } from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import type { Permission, ServerSecretDestination } from '@swellwright/contracts';
import { CopyableCodeBlock, OverlayHeader, SectionCard } from '@swellwright/ui';

import { ApiRequestError, listServerSecretDestinations } from '../api.js';
import { describeError } from '../auth/messages.js';
import { SessionQueryClient } from '../auth/session-cache.js';
import { useStepUp } from '../auth/step-up.js';
import { useNumber } from '../format.js';
import { notifyFailure } from '../security/notify-failure.js';
import { QueryErrorCard } from '../security/query-error.js';
import { confirmAction, notifyError, notifySuccess, notifyWarning } from '../shell/feedback.js';
import { captureSshReviewFocus, type SshReviewFocus } from './ssh-destination-focus.js';
import {
  refreshAfterDestinationReview,
  reviewSshDestination,
  runSshDestinationReview,
  sshDestinationAccess,
  sshDestinationActions,
  sshDestinationQueryKey,
  type SshDestinationAction,
  type SshDestinationIdentity,
  type SshDestinationReview,
} from './ssh-destination-review.js';

const STATUS_COLOR = { approved: 'teal', stale: 'orange', missing: 'gray' } as const;
const wrapText = { overflowWrap: 'anywhere' } as const;

/** Same identity fields in the list and the confirmation, rendered from their respective snapshots. */
function DestinationIdentity({ address, sshPort, revision, hostKeys }: SshDestinationIdentity) {
  const { t } = useTranslation(['servers', 'common']);
  const number = useNumber();
  return (
    <DataList orientation="vertical" size="sm">
      <DataList.Item>
        <DataList.ItemLabel>{t('form.address')}</DataList.ItemLabel>
        <DataList.ItemValue>
          <CopyableCodeBlock
            copiedLabel={t('common:copied')}
            copyLabel={t('sshDestinations.copyAddress')}
            size="small"
            value={address}
            wrap
          />
        </DataList.ItemValue>
      </DataList.Item>
      <DataList.Item>
        <DataList.ItemLabel>{t('form.port')}</DataList.ItemLabel>
        <DataList.ItemValue>{sshPort}</DataList.ItemValue>
      </DataList.Item>
      <DataList.Item>
        <DataList.ItemLabel>{t('sshDestinations.currentRevision')}</DataList.ItemLabel>
        <DataList.ItemValue>{number(revision)}</DataList.ItemValue>
      </DataList.Item>
      {hostKeys.length === 0 ? (
        <DataList.Item>
          <DataList.ItemLabel>{t('hostKeys.title')}</DataList.ItemLabel>
          <DataList.ItemValue>{t('hostKeys.none')}</DataList.ItemValue>
        </DataList.Item>
      ) : (
        hostKeys.map(({ algorithm, fingerprintSha256 }) => (
          <DataList.Item key={`${algorithm}:${fingerprintSha256}`}>
            <DataList.ItemLabel>
              {t('hostKeys.fingerprint')} · {algorithm}
            </DataList.ItemLabel>
            <DataList.ItemValue>
              <CopyableCodeBlock
                copiedLabel={t('common:copied')}
                copyLabel={t('sshDestinations.copyFingerprint', { algorithm })}
                size="small"
                value={fingerprintSha256}
                wrap
              />
            </DataList.ItemValue>
          </DataList.Item>
        ))
      )}
    </DataList>
  );
}

function DestinationRow({
  serverId,
  entry,
  canManage,
  hasPins,
  pending,
  busyAction,
  onReview,
}: {
  serverId: string;
  entry: ServerSecretDestination;
  canManage: boolean;
  hasPins: boolean;
  pending: boolean;
  busyAction: SshDestinationAction | undefined;
  onReview: (action: SshDestinationAction, opener: HTMLButtonElement) => void;
}) {
  const { t } = useTranslation(['servers', 'vault']);
  const number = useNumber();
  const { secret, state, approvedRevision, usedBy } = entry;
  const actions = sshDestinationActions(entry, hasPins);
  const actionKey = `${serverId}:${secret.id}:${entry.purpose}`;

  return (
    <SectionCard.Section>
      <Stack gap="xs">
        <Group justify="space-between" gap="xs">
          <Text component="h6" fw={600} size="sm" style={wrapText}>
            {secret.name}
          </Text>
          <Badge color={STATUS_COLOR[state]} size="lg" variant="soft">
            {t(`sshDestinations.states.${state}`)}
          </Badge>
        </Group>
        <Text c="dimmed" size="sm" style={wrapText}>
          {t(`vault:types.${secret.type}`)}
          {secret.expired ? t('vault:expiry.expiredSuffix') : null}
        </Text>
        <Text size="sm" style={wrapText}>
          {usedBy.length === 0
            ? t('sshDestinations.notUsed')
            : usedBy
                .map(({ role, username }) => t(`sshDestinations.usage.${role}`, { username }))
                .join(' · ')}
        </Text>
        {approvedRevision === null ? null : (
          <Text size="sm">
            {t('sshDestinations.approvedRevision', { revision: number(approvedRevision) })}
          </Text>
        )}
        {canManage ? (
          <Group gap="xs">
            {actions.approve ? (
              <Button
                aria-disabled={pending}
                aria-label={t('sshDestinations.approve.named', { name: secret.name })}
                color="teal"
                data-disabled={pending}
                data-ssh-review-action={`${actionKey}:approve`}
                leftSection={
                  busyAction === 'approve' ? <Loader aria-hidden size="xs" /> : undefined
                }
                onClick={(event) => {
                  onReview('approve', event.currentTarget);
                }}
                type="button"
                variant="soft"
              >
                {t('sshDestinations.approve.label')}
              </Button>
            ) : null}
            {actions.revoke ? (
              <Button
                aria-disabled={pending}
                aria-label={t('sshDestinations.revoke.named', { name: secret.name })}
                color="red"
                data-disabled={pending}
                data-ssh-review-action={`${actionKey}:revoke`}
                leftSection={busyAction === 'revoke' ? <Loader aria-hidden size="xs" /> : undefined}
                onClick={(event) => {
                  onReview('revoke', event.currentTarget);
                }}
                type="button"
                variant="soft"
              >
                {t('sshDestinations.revoke.label')}
              </Button>
            ) : null}
          </Group>
        ) : null}
      </Stack>
    </SectionCard.Section>
  );
}

export function SshDestinationsCard({
  serverId,
  permissions,
  active,
}: {
  serverId: string;
  permissions: readonly Permission[];
  active: boolean;
}) {
  const { t } = useTranslation(['servers', 'common', 'vault']);
  const number = useNumber();
  const queryClient = useQueryClient();
  const step = useStepUp();
  const { canRead, canManage } = sshDestinationAccess(permissions);
  const queryKey = sshDestinationQueryKey(serverId);
  const query = useQuery({
    queryKey,
    queryFn: () => listServerSecretDestinations(serverId),
    enabled: active && canRead,
    networkMode: 'always',
    retry: false,
  });
  const forbidden =
    !canRead || (query.error instanceof ApiRequestError && query.error.status === 403);
  const scope = useRef<AbortSignal | undefined>(undefined);
  const dialog = useRef<string | undefined>(undefined);
  const card = useRef<HTMLDivElement>(null);
  const focus = useRef<SshReviewFocus | undefined>(undefined);

  // Role changes abort writes below, but the still-open card remains a valid focus fallback.
  useLayoutEffect(() => {
    if (!active) return;
    return () => {
      focus.current?.cancel();
      focus.current = undefined;
    };
  }, [active, queryClient, serverId]);

  // The drawer can stay mounted during its exit transition. Closing it, changing servers or losing
  // permissions invalidates this particular confirmation, even if the same drawer opens again.
  useLayoutEffect(() => {
    if (!active || !canManage || forbidden) return;
    const controller = new AbortController();
    scope.current = controller.signal;
    return () => {
      controller.abort();
      scope.current = undefined;
      if (dialog.current !== undefined) {
        modals.close(dialog.current);
        dialog.current = undefined;
      }
    };
  }, [active, canManage, forbidden, queryClient, serverId]);

  const sessionEnded = () => queryClient instanceof SessionQueryClient && queryClient.disposed;
  const mutation = useMutation({
    // Do not queue a reviewed write for a later reconnect, or retry a revision conflict.
    networkMode: 'always',
    retry: false,
    mutationFn: ({
      review,
      signal,
    }: {
      review: SshDestinationReview;
      signal: AbortSignal;
      focus: SshReviewFocus;
    }) =>
      runSshDestinationReview(review, {
        elevate: step.run,
        isCurrent: () => !signal.aborted && !sessionEnded(),
        refresh: async () => {
          // If a sent write answered after the drawer closed, its cache still needs invalidating.
          if (!sessionEnded()) await refreshAfterDestinationReview(queryClient, serverId);
        },
      }),
    onSuccess: (outcome, { review, signal }) => {
      if (signal.aborted) return;
      if (outcome === 'changed') {
        notifyWarning(t('sshDestinations.title'), t(`sshDestinations.${review.action}.changed`));
      } else {
        notifySuccess(t('sshDestinations.title'), t(`sshDestinations.${review.action}.done`));
      }
    },
    onError: (error, { review, signal }) => {
      if (signal.aborted) return;
      if (error instanceof ApiRequestError && error.code === 'host_key_not_pinned') {
        notifyError(t('sshDestinations.approve.label'), t('sshDestinations.noPins'));
        return;
      }
      notifyFailure(
        t,
        t(`sshDestinations.${review.action}.label`),
        error,
        t('signInAgain'),
        t('sshDestinations.manageForbidden'),
      );
    },
  });

  const { status, variables } = mutation;
  useLayoutEffect(() => {
    if (status !== 'success' && status !== 'error') return;
    const ticket = variables.focus;
    if (card.current && focus.current === ticket) {
      ticket.restore(
        card.current,
        () => !(queryClient instanceof SessionQueryClient && queryClient.disposed),
      );
    }
  }, [queryClient, status, variables]);

  const ask = (action: SshDestinationAction, id: string, opener: HTMLButtonElement) => {
    const signal = scope.current;
    if (!query.data || query.isError || !signal || mutation.isPending || dialog.current) return;
    const review = reviewSshDestination(action, query.data, id, permissions);
    if (!review) return;
    focus.current?.cancel();
    const ticket = captureSshReviewFocus(opener);
    focus.current = ticket;
    let confirmed = false;
    const modalId = confirmAction({
      title: t(`sshDestinations.${action}.title`),
      message: (
        <Stack data-ssh-review gap="sm">
          <Text size="sm" style={wrapText}>
            {t(`sshDestinations.${action}.confirm`, { name: review.secret.name })}
          </Text>
          <Text c="dimmed" size="sm">
            {t(`vault:types.${review.secret.type}`)}
          </Text>
          {action === 'revoke' ? (
            <>
              <Text size="sm">
                {t('sshDestinations.approvedRevision', {
                  revision: number(review.expectedRevision),
                })}
              </Text>
              <Text fw={600} size="sm">
                {t('sshDestinations.currentDestination')}
              </Text>
            </>
          ) : null}
          <DestinationIdentity {...review.destination} />
          {action === 'revoke' ? (
            <Text c="dimmed" size="sm">
              {t('sshDestinations.revoke.effect')}
            </Text>
          ) : null}
        </Stack>
      ),
      confirmLabel: t(`sshDestinations.${action}.label`),
      cancelLabel: t('common:cancel'),
      closeLabel: t('common:close'),
      danger: action === 'revoke',
      returnFocus: false,
      onClose: () => {
        if (dialog.current === modalId) dialog.current = undefined;
        if (!confirmed && card.current && focus.current === ticket) {
          ticket.restore(card.current, () => !sessionEnded());
        }
      },
      onConfirm: () => {
        if (!signal.aborted && dialog.current === modalId) {
          confirmed = true;
          dialog.current = undefined;
          mutation.mutate({ review, signal, focus: ticket });
        }
      },
    });
    dialog.current = modalId;
  };

  const data = query.data;
  return (
    <Box
      aria-label={t('sshDestinations.title')}
      className="mantine-focus-never"
      data-ssh-review-card
      data-ssh-review-settling={mutation.isPending || query.isFetching ? '' : undefined}
      ref={card}
      role="region"
      tabIndex={-1}
    >
      {forbidden || query.isError ? (
        <QueryErrorCard
          message={
            forbidden
              ? t('sshDestinations.readForbidden')
              : describeError(t, query.error, t('signInAgain'))
          }
          {...(forbidden ? {} : { onRetry: () => void query.refetch() })}
          title={t('sshDestinations.title')}
        />
      ) : (
        <SectionCard.Root>
          <SectionCard.Section>
            <OverlayHeader
              icon={IconShieldLock}
              title={t('sshDestinations.title')}
              titleOrder={5}
            />
          </SectionCard.Section>
          {data ? (
            <SectionCard.Section>
              <Stack gap="sm">
                <Text size="sm">{t('sshDestinations.context')}</Text>
                <DestinationIdentity
                  address={data.address}
                  hostKeys={data.hostKeys}
                  revision={data.sshDestinationRevision}
                  sshPort={data.sshPort}
                />
                {data.hostKeys.length === 0 ? (
                  <Text c="dimmed" size="sm">
                    {t('sshDestinations.noPins')}
                  </Text>
                ) : null}
                {!canManage ? (
                  <Text c="dimmed" size="sm">
                    {t('sshDestinations.manageForbidden')}
                  </Text>
                ) : null}
                {data.destinations.length === 0 ? (
                  <Text c="dimmed" size="sm">
                    {t('sshDestinations.empty')}
                  </Text>
                ) : null}
              </Stack>
            </SectionCard.Section>
          ) : (
            <SectionCard.Section>
              <Group gap="xs" role="status">
                <Loader aria-hidden size="sm" />
                <Text c="dimmed" size="sm">
                  {t('common:loading')}
                </Text>
              </Group>
            </SectionCard.Section>
          )}
          {data?.destinations.map((entry) => (
            <DestinationRow
              busyAction={
                mutation.isPending && mutation.variables.review.secret.id === entry.secret.id
                  ? mutation.variables.review.action
                  : undefined
              }
              canManage={canManage}
              entry={entry}
              hasPins={data.hostKeys.length > 0}
              key={`${entry.secret.id}:${entry.purpose}`}
              onReview={(action, opener) => {
                ask(action, entry.secret.id, opener);
              }}
              pending={mutation.isPending}
              serverId={serverId}
            />
          ))}
        </SectionCard.Root>
      )}
    </Box>
  );
}
