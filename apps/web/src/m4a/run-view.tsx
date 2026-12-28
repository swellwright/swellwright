// The cards of one run. They draw the facts of `describeRun` and say nothing of their own: every sentence is a text
// of the `m4a` namespace chosen by the model, so what the screen claims is what the model decided (run-model.ts).
// The layout is the panel's detail pattern: a `SectionCard` per topic with an `OverlayHeader` and `DataList` rows.
import {
  ActionIcon,
  Anchor,
  Badge,
  Box,
  Button,
  CopyButton,
  Group,
  Stack,
  Text,
  Tooltip,
} from '@mantine/core';
import {
  IconArrowsSplit,
  IconBinaryTree,
  IconEye,
  IconHistory,
  IconListDetails,
  IconLock,
  IconShieldCheck,
  IconTargetArrow,
} from '@tabler/icons-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { PiCheck, PiCopy } from 'react-icons/pi';

import {
  Callout,
  OverlayHeader,
  SectionCard,
  StatusBadge,
  StatusIcon,
  StatusText,
} from '@swellwright/ui';

import { useDateTime } from '../format.js';
import { DetailList, DetailRow, useCopyLabels } from '../settings/plugin-shared.js';
import {
  labelKey,
  type ActionFact,
  type EventFacts,
  type Label,
  type NoticeKey,
  type ObservationFacts,
  type RunFacts,
} from './run-model.js';

const NOTICE_COLOR: Record<NoticeKey, string> = {
  cancelRequested: 'orange',
  revocationPending: 'orange',
  revocationEffective: 'blue',
  guardHeld: 'red',
  rollbackFollows: 'blue',
  rollbackOf: 'blue',
};

/** Texts of the `m4a` namespace by the label of the model. The label type holds every member, a test holds the texts. */
function useM4aText() {
  const { t } = useTranslation('m4a');
  const loose = t as unknown as (key: string, options?: Record<string, unknown>) => string;
  const when = useDateTime();
  return {
    t,
    /** The text of a closed-list value. */
    text: (item: Label): string => loose(labelKey(item)),
    /** A time of the control plane or of the receiver, in the console's format; an en dash for none. */
    at: (value: string | null): string => (value === null ? '–' : when(value)),
  };
}

/** An ID or a hash: it wraps instead of being cut, and copies on a click. */
function IdValue({ value, name }: { value: string; name: string }) {
  const labels = useCopyLabels();
  return (
    <Group align="flex-start" gap={6} wrap="nowrap">
      <Text ff="monospace" fz="sm" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
        {value}
      </Text>
      <CopyButton timeout={2000} value={value}>
        {({ copied, copy }) => (
          <Tooltip label={copied ? labels.copiedLabel : labels.copyLabel}>
            <ActionIcon
              aria-label={`${labels.copyLabel}: ${name}`}
              color={copied ? 'teal' : 'gray'}
              onClick={copy}
              size="sm"
              style={{ flexShrink: 0 }}
              variant="subtle"
            >
              {copied ? <PiCheck size={14} /> : <PiCopy size={14} />}
            </ActionIcon>
          </Tooltip>
        )}
      </CopyButton>
    </Group>
  );
}

function Card({
  icon,
  color,
  title,
  subtitle,
  children,
}: {
  icon: typeof IconListDetails;
  color: string;
  title: string;
  subtitle?: string;
  children: ReactNode;
}) {
  return (
    <SectionCard.Root>
      <SectionCard.Section>
        <OverlayHeader
          icon={icon}
          iconColor={color}
          iconSize={18}
          {...(subtitle === undefined ? {} : { subtitle })}
          title={title}
          titleOrder={5}
        />
      </SectionCard.Section>
      <SectionCard.Section>{children}</SectionCard.Section>
    </SectionCard.Root>
  );
}

function LabelList({ items }: { items: readonly Label[] }) {
  const { text } = useM4aText();
  return (
    <Stack gap={4}>
      {items.map((item) => (
        <Text fz="sm" key={labelKey(item)}>
          {text(item)}
        </Text>
      ))}
    </Stack>
  );
}

// ---------------------------------------------------------------------------------------------------------------

/** Always on the screen: this build does not execute anything. */
export function DisabledBanner() {
  const { t } = useM4aText();
  return (
    <Callout color="orange" icon={<IconLock size={20} />} title={t('banner.disabledTitle')}>
      {t('banner.disabledText')}
    </Callout>
  );
}

/** For a run that was planned for the emulator: no host was contacted. */
export function EmulatorBanner() {
  const { t } = useM4aText();
  return (
    <Callout color="cyan" icon={<IconShieldCheck size={20} />} title={t('banner.emulatorTitle')}>
      {t('banner.emulatorText')}
    </Callout>
  );
}

function HeadlineCard({ facts }: { facts: RunFacts }) {
  const { t, text, at } = useM4aText();
  return (
    <SectionCard.Root>
      <SectionCard.Section>
        <Group align="flex-start" gap="sm" wrap="nowrap">
          <Box pt={2}>
            <StatusIcon kind={facts.headline.tone} size={22} />
          </Box>
          <Text fw={600} fz="md" role="status" style={{ minWidth: 0 }}>
            {t(`headline.${facts.headline.key}`, { state: text(facts.state) })}
          </Text>
        </Group>
      </SectionCard.Section>
      <SectionCard.Section>
        <Group gap="xs" wrap="wrap">
          <Badge color="gray" size="lg" variant="soft">
            {text(facts.state)}
          </Badge>
          <Badge color="gray" size="lg" variant="soft">
            {text(facts.direction)}
          </Badge>
          <Badge color={facts.emulator ? 'cyan' : 'gray'} size="lg" variant="soft">
            {text(facts.mode)}
          </Badge>
        </Group>
      </SectionCard.Section>
      {facts.notices.length > 0 ? (
        <SectionCard.Section>
          <Stack gap="sm">
            {facts.notices.map((notice) => (
              <Callout color={NOTICE_COLOR[notice]} key={notice}>
                {t(`notice.${notice}`)}
              </Callout>
            ))}
          </Stack>
        </SectionCard.Section>
      ) : null}
      <SectionCard.Section>
        <DetailList>
          <DetailRow label={t('field.id')}>
            <IdValue name={t('field.id')} value={facts.id} />
          </DetailRow>
          <DetailRow label={t('field.requestedBy')}>{facts.requestedBy ?? '–'}</DetailRow>
          <DetailRow label={t('field.createdAt')}>{at(facts.createdAt)}</DetailRow>
          <DetailRow label={t('field.finishedAt')}>{at(facts.finishedAt)}</DetailRow>
          {facts.cancelRequestedAt === null ? null : (
            <DetailRow label={t('field.cancelRequestedAt')}>
              {at(facts.cancelRequestedAt)}
            </DetailRow>
          )}
        </DetailList>
      </SectionCard.Section>
    </SectionCard.Root>
  );
}

function PlanCard({ facts }: { facts: RunFacts }) {
  const { t, text, at } = useM4aText();
  const plan = facts.plan;
  return (
    <Card color="blue" icon={IconTargetArrow} subtitle={t('plan.subtitle')} title={t('plan.title')}>
      <DetailList>
        <DetailRow label={t('plan.target')}>
          <Text ff="monospace" fz="sm">
            {plan.targetAlias}
          </Text>
        </DetailRow>
        <DetailRow label={t('plan.action')}>{text(plan.action)}</DetailRow>
        <DetailRow label={t('plan.risk')}>
          <StatusBadge kind="warn" size="md">
            {text(plan.risk)}
          </StatusBadge>
        </DetailRow>
        <DetailRow label={t('plan.expectation')}>{text(plan.expectation)}</DetailRow>
        <DetailRow label={t('plan.verification')}>{text(plan.verification)}</DetailRow>
        <DetailRow label={t('plan.inverse')}>
          {plan.inverse === null ? t('plan.none') : text(plan.inverse)}
        </DetailRow>
        <DetailRow label={t('plan.exclusions')}>
          <LabelList items={plan.exclusions} />
        </DetailRow>
        <DetailRow label={t('plan.window')}>
          {at(plan.notBefore)} – {at(plan.notAfter)}
        </DetailRow>
        <DetailRow label={t('plan.evidenceUntil')}>{at(plan.evidenceExpiresAt)}</DetailRow>
        <DetailRow label={t('plan.planHash')}>
          <IdValue name={t('plan.planHash')} value={plan.planHash} />
        </DetailRow>
        <DetailRow label={t('plan.envelopeHash')}>
          <IdValue name={t('plan.envelopeHash')} value={plan.envelopeHash} />
        </DetailRow>
      </DetailList>
    </Card>
  );
}

function ApprovalCard({ facts }: { facts: RunFacts }) {
  const { t, text, at } = useM4aText();
  const approval = facts.approval;
  return (
    <Card
      color="teal"
      icon={IconShieldCheck}
      subtitle={t('approval.subtitle')}
      title={t('approval.title')}
    >
      {approval === null ? (
        <Text c="dimmed" fz="sm">
          {t('approval.none')}
        </Text>
      ) : (
        <DetailList>
          <DetailRow label={t('approval.state')}>
            <StatusText kind={approval.stale ? 'warn' : 'info'} plain>
              {text(approval.state)}
            </StatusText>
          </DetailRow>
          {approval.stale ? (
            <DetailRow label={t('approval.staleReasons')}>
              <LabelList items={approval.staleReasons} />
            </DetailRow>
          ) : null}
          {approval.revocation === null ? null : (
            <>
              <DetailRow label={t('approval.revocation')}>
                <StatusText kind={approval.revocation.effective ? 'info' : 'warn'} plain>
                  {text(approval.revocation.state)}
                </StatusText>
              </DetailRow>
              <DetailRow label={t('approval.revocationRequestedAt')}>
                {at(approval.revocation.requestedAt)}
              </DetailRow>
              {approval.revocation.effective ? (
                <>
                  <DetailRow label={t('approval.revocationEffectiveAt')}>
                    {at(approval.revocation.effectiveAt)}
                  </DetailRow>
                  <DetailRow label={t('approval.revocationSeq')}>
                    {approval.revocation.receiverSeq ?? '–'}
                  </DetailRow>
                </>
              ) : null}
            </>
          )}
          <DetailRow label={t('approval.requestedBy')}>{approval.requestedBy ?? '–'}</DetailRow>
          <DetailRow label={t('approval.requestedAt')}>{at(approval.requestedAt)}</DetailRow>
          <DetailRow label={t('approval.decidedBy')}>{approval.decidedBy ?? '–'}</DetailRow>
          <DetailRow label={t('approval.decidedAt')}>{at(approval.decidedAt)}</DetailRow>
          <DetailRow label={t('approval.selfApproval')}>
            {approval.selfApproval
              ? t('approval.selfApprovalYes')
              : text({ group: 'yesNo', value: 'no' })}
          </DetailRow>
          <DetailRow label={t('approval.stepUp')}>
            {text({ group: 'yesNo', value: approval.stepUp ? 'yes' : 'no' })}
          </DetailRow>
          <DetailRow label={t('approval.validUntil')}>{at(approval.validUntil)}</DetailRow>
          <DetailRow label={t('approval.reservedAt')}>{at(approval.reservedAt)}</DetailRow>
          <DetailRow label={t('field.id')}>
            <IdValue name={t('approval.title')} value={approval.id} />
          </DetailRow>
        </DetailList>
      )}
    </Card>
  );
}

function AttemptCard({ facts }: { facts: RunFacts }) {
  const { t, text, at } = useM4aText();
  const attempt = facts.attempt;
  return (
    <Card
      color="orange"
      icon={IconLock}
      subtitle={t('attempt.subtitle')}
      title={t('attempt.title')}
    >
      {attempt === null ? (
        <Text c="dimmed" fz="sm">
          {t('attempt.none')}
        </Text>
      ) : (
        <DetailList>
          <DetailRow label={t('attempt.phase')}>{text(attempt.phase)}</DetailRow>
          {attempt.outcome === null || attempt.outcomeTone === null ? null : (
            <DetailRow label={t('attempt.outcome')}>
              <StatusText kind={attempt.outcomeTone} plain>
                {text(attempt.outcome)}
              </StatusText>
            </DetailRow>
          )}
          {attempt.failure === null ? null : (
            <DetailRow label={t('attempt.failure')}>{text(attempt.failure)}</DetailRow>
          )}
          {attempt.uncertainty === null ? null : (
            <DetailRow label={t('attempt.uncertainty')}>{text(attempt.uncertainty)}</DetailRow>
          )}
          {attempt.unverified.length === 0 ? null : (
            <DetailRow label={t('attempt.unverified')}>
              <LabelList items={attempt.unverified} />
            </DetailRow>
          )}
          <DetailRow label={t('attempt.guard')}>
            <StatusText kind={attempt.guard.held ? 'warn' : 'info'} plain>
              {text(attempt.guard.state)}
            </StatusText>
          </DetailRow>
          <DetailRow label={t('attempt.guardSince')}>{at(attempt.guard.since)}</DetailRow>
          {attempt.guard.releasedAt === null ? null : (
            <DetailRow label={t('attempt.guardReleasedAt')}>
              {at(attempt.guard.releasedAt)}
            </DetailRow>
          )}
          <DetailRow label={t('attempt.reservedAt')}>{at(attempt.reservedAt)}</DetailRow>
          <DetailRow label={t('attempt.sendPossibleAt')}>{at(attempt.sendPossibleAt)}</DetailRow>
          <DetailRow label={t('attempt.admission')}>
            {attempt.admission.kind === 'recorded' ? (
              t('attempt.admissionRecorded', {
                at: at(attempt.admission.at),
                seq: attempt.admission.receiverSeq,
              })
            ) : attempt.admission.kind === 'not_confirmed' ? (
              <StatusText kind="warn" plain>
                {t('attempt.admissionNotConfirmed')}
              </StatusText>
            ) : (
              t('attempt.admissionNotSent')
            )}
          </DetailRow>
          <DetailRow label={t('attempt.resolvedAt')}>{at(attempt.resolvedAt)}</DetailRow>
          {attempt.verifiedByObservationId === null ? null : (
            <DetailRow label={t('attempt.verifiedBy')}>
              <Anchor fz="sm" href={`#observation-${attempt.verifiedByObservationId}`}>
                <Text component="span" ff="monospace" fz="sm" style={{ overflowWrap: 'anywhere' }}>
                  {attempt.verifiedByObservationId}
                </Text>
              </Anchor>
            </DetailRow>
          )}
          {attempt.rollbackOfAttemptId === null ? null : (
            <DetailRow label={t('attempt.rollbackOf')}>
              <IdValue name={t('attempt.rollbackOf')} value={attempt.rollbackOfAttemptId} />
            </DetailRow>
          )}
          <DetailRow label={t('attempt.id')}>
            <IdValue name={t('attempt.id')} value={attempt.id} />
          </DetailRow>
        </DetailList>
      )}
    </Card>
  );
}

function ObservationBlock({ observation }: { observation: ObservationFacts }) {
  const { t, text, at } = useM4aText();
  return (
    <Box id={`observation-${observation.id}`}>
      <Group gap="xs" mb="xs" wrap="wrap">
        <Text fw={600} fz="sm">
          {text(observation.purpose)}
        </Text>
        {observation.confirmsOutcome ? (
          <StatusBadge kind="ok" size="md">
            {t('observations.confirmsOutcome')}
          </StatusBadge>
        ) : null}
        {observation.usedAsEvidence ? (
          <StatusBadge kind="info" size="md">
            {t('observations.usedAsEvidence')}
          </StatusBadge>
        ) : null}
        {observation.conclusive ? null : (
          <StatusBadge kind="warn" size="md">
            {t('observations.notConclusive')}
          </StatusBadge>
        )}
      </Group>
      <DetailList>
        <DetailRow label={t('observations.observedAt')}>{at(observation.observedAt)}</DetailRow>
        <DetailRow label={t('observations.slot')}>{text(observation.slot)}</DetailRow>
        {observation.ownerAttemptId === null ? null : (
          <DetailRow label={t('observations.owner')}>
            <IdValue name={t('observations.owner')} value={observation.ownerAttemptId} />
          </DetailRow>
        )}
        <DetailRow label={t('observations.unrelated')}>{text(observation.unrelated)}</DetailRow>
        <DetailRow label={t('observations.lateWriter')}>{text(observation.lateWriter)}</DetailRow>
        <DetailRow label={t('observations.ledger')}>{text(observation.ledger)}</DetailRow>
        <DetailRow label={t('field.id')}>
          <IdValue name={t('observations.title')} value={observation.id} />
        </DetailRow>
      </DetailList>
    </Box>
  );
}

function ObservationsCard({ facts }: { facts: RunFacts }) {
  const { t } = useM4aText();
  return (
    <Card
      color="cyan"
      icon={IconEye}
      subtitle={t('observations.subtitle')}
      title={t('observations.title')}
    >
      {facts.observations.length === 0 ? (
        <Text c="dimmed" fz="sm">
          {t('observations.none')}
        </Text>
      ) : (
        <Stack gap="lg">
          {facts.observations.map((observation) => (
            <ObservationBlock key={observation.id} observation={observation} />
          ))}
        </Stack>
      )}
    </Card>
  );
}

function ResolutionCard({ facts }: { facts: RunFacts }) {
  const { t, text, at } = useM4aText();
  const resolution = facts.resolution;
  if (resolution === null) {
    return null;
  }
  return (
    <Card
      color="violet"
      icon={IconBinaryTree}
      subtitle={t('resolution.subtitle')}
      title={t('resolution.title')}
    >
      <DetailList>
        <DetailRow label={t('resolution.kind')}>{text(resolution.kind)}</DetailRow>
        <DetailRow label={t('resolution.by')}>{resolution.resolvedBy}</DetailRow>
        <DetailRow label={t('resolution.at')}>{at(resolution.resolvedAt)}</DetailRow>
        <DetailRow label={t('resolution.evidenceId')}>
          <IdValue name={t('resolution.evidenceId')} value={resolution.evidenceId} />
        </DetailRow>
        <DetailRow label={t('resolution.observation')}>
          <Anchor fz="sm" href={`#observation-${resolution.observationId}`}>
            <Text component="span" ff="monospace" fz="sm" style={{ overflowWrap: 'anywhere' }}>
              {resolution.observationId}
            </Text>
          </Anchor>
        </DetailRow>
        <DetailRow label={t('resolution.items')}>
          <Stack gap={4}>
            {resolution.items.map((entry) => (
              <Text fz="sm" key={entry.item.value}>
                {text(entry.item)}: {text(entry.value)}
              </Text>
            ))}
          </Stack>
        </DetailRow>
      </DetailList>
    </Card>
  );
}

function LinksCard({ facts, onOpenRun }: { facts: RunFacts; onOpenRun: (id: string) => void }) {
  const { t } = useM4aText();
  const links: { label: string; id: string }[] = [];
  if (facts.rollbackOfRunId !== null) {
    links.push({ label: t('links.rollbackOf'), id: facts.rollbackOfRunId });
  }
  if (facts.rollbackRunId !== null) {
    links.push({ label: t('links.rollbackRun'), id: facts.rollbackRunId });
  }
  if (links.length === 0) {
    return null;
  }
  return (
    <Card color="grape" icon={IconArrowsSplit} title={t('links.title')}>
      <DetailList>
        {links.map((link) => (
          <DetailRow key={link.label} label={link.label}>
            <Stack gap="xs">
              <IdValue name={link.label} value={link.id} />
              <Box>
                <Button
                  color="teal"
                  onClick={() => {
                    onOpenRun(link.id);
                  }}
                  size="xs"
                  variant="light"
                >
                  {t('links.open')}
                </Button>
              </Box>
            </Stack>
          </DetailRow>
        ))}
      </DetailList>
    </Card>
  );
}

/**
 * The controls this build offers, all off. They are drawn so that the next step is visible and the reason is read next
 * to them; none has a handler, and the screen has no function that could send a write.
 */
export function ActionsCard({ actions }: { actions: readonly ActionFact[] }) {
  const { t } = useM4aText();
  const needsEvidence = actions.some((action) => action.needsEvidenceReference);
  return (
    <Card
      color="gray"
      icon={IconListDetails}
      subtitle={t('actions.subtitle')}
      title={t('actions.title')}
    >
      <Stack gap="sm">
        <Group gap="xs" wrap="wrap">
          {actions.map((action) => (
            <Button
              aria-describedby="m4a-actions-reason"
              color={action.kind === 'reject' || action.kind === 'revoke' ? 'red' : 'teal'}
              data-action={action.kind}
              disabled={!action.enabled}
              key={action.kind}
              size="sm"
              variant="light"
            >
              {t(`actions.${action.kind}`)}
            </Button>
          ))}
        </Group>
        <Text c="dimmed" fz="sm" id="m4a-actions-reason">
          {t('actions.reason')}
          {needsEvidence ? ` ${t('actions.evidenceReference')}` : ''}
        </Text>
      </Stack>
    </Card>
  );
}

function EventsCard({ events }: { events: readonly EventFacts[] }) {
  const { t, text, at } = useM4aText();
  return (
    <Card
      color="indigo"
      icon={IconHistory}
      subtitle={t('events.subtitle')}
      title={t('events.title')}
    >
      {events.length === 0 ? (
        <Text c="dimmed" fz="sm">
          {t('events.none')}
        </Text>
      ) : (
        <Box
          component="ol"
          m={0}
          p={0}
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 'var(--mantine-spacing-sm)',
            listStyle: 'none',
          }}
        >
          {events.map((event) => (
            <li key={event.seq}>
              <Group gap="xs" wrap="wrap">
                <Badge color="gray" size="md" variant="soft">
                  {t('events.seq', { seq: event.seq })}
                </Badge>
                <Text fw={600} fz="sm">
                  {text(event.type)}
                </Text>
                <Text c="dimmed" fz="xs">
                  {at(event.at)}
                </Text>
              </Group>
              {event.details.length === 0 ? null : (
                <Text c="dimmed" fz="xs" mt={4}>
                  {event.details
                    .map((detail) => `${t(`eventField.${detail.field}`)}: ${text(detail.value)}`)
                    .join(' · ')}
                </Text>
              )}
            </li>
          ))}
        </Box>
      )}
    </Card>
  );
}

/** Everything about one open run, in the order of the design: statement, actions, plan, approval, attempt, the rest. */
export function RunView({
  facts,
  events,
  onOpenRun,
}: {
  facts: RunFacts;
  events: readonly EventFacts[];
  onOpenRun: (id: string) => void;
}) {
  return (
    <Stack gap="md">
      <HeadlineCard facts={facts} />
      <ActionsCard actions={facts.actions} />
      <PlanCard facts={facts} />
      <ApprovalCard facts={facts} />
      <AttemptCard facts={facts} />
      <ObservationsCard facts={facts} />
      <ResolutionCard facts={facts} />
      <LinksCard facts={facts} onOpenRun={onOpenRun} />
      <EventsCard events={events} />
    </Stack>
  );
}
