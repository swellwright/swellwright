// Made-up servers for the local look at the first steps of connecting a clean server (ADR 0060). Everything here is
// synthetic: documentation addresses (RFC 5737), invented fingerprints, no password and no real host. The preview serves
// these; `test/enrollment-preview.test.ts` parses every scenario with the schemas of the contract. The product never
// imports this file (the build starts from `index.html`, which loads `src/main.tsx`).
import {
  type EnrollmentCheck,
  type EnrollmentReport,
  type EnrollmentState,
  type HostKeyScan,
  type ServerList,
  type ServerSecretDestinationList,
  type ServerView,
} from '@swellwright/contracts';

const NOW = Date.parse('2026-12-31T12:00:00.000Z');
const iso = (offsetSeconds: number): string => new Date(NOW + offsetSeconds * 1000).toISOString();

const SECRET_ID = '0193f5a0-7b3c-7000-8000-00000000c001';
const FINGERPRINT_A = `SHA256:${'A'.repeat(43)}`;
const FINGERPRINT_B = `SHA256:${'B'.repeat(43)}`;

export const PREVIEW_SCENARIO_NAMES = [
  'unconfirmed',
  'password-not-approved',
  'ready-with-warnings',
  'blocked-with-unchecked',
  'changed-key',
  'in-progress',
  'lost',
] as const;
export type PreviewScenarioName = (typeof PREVIEW_SCENARIO_NAMES)[number];

export interface PreviewScenario {
  readonly name: PreviewScenarioName;
  readonly title: string;
  readonly server: ServerView;
  readonly enrollment: EnrollmentState;
  /** What reading the host key answers. */
  readonly scan: HostKeyScan;
  readonly destinations: ServerSecretDestinationList;
  /** Press "Read the key" by itself once the screen is drawn (the state shows only after the key was read). */
  readonly readKeyOnOpen: boolean;
}

const id = (n: number): string => `0193f5a0-7b3c-7000-8000-0000000${String(n).padStart(5, '0')}`;

/** The 17 checks of a server that is as the installer likes it; a scenario changes some of them. */
function checks(changes: Readonly<Record<string, EnrollmentCheck>> = {}): EnrollmentCheck[] {
  const base: EnrollmentCheck[] = [
    { id: 'identity', status: 'ok', code: 'root', values: {} },
    { id: 'systemd', status: 'ok', code: 'systemd_present', values: {} },
    { id: 'os', status: 'ok', code: 'os_supported', values: { name: 'ubuntu 24.04' } },
    { id: 'package_manager', status: 'ok', code: 'apt_present', values: {} },
    {
      id: 'architecture',
      status: 'ok',
      code: 'architecture_supported',
      values: { arch: 'x86_64' },
    },
    { id: 'memory', status: 'ok', code: 'memory_enough', values: { mb: 1987, cpus: 1 } },
    { id: 'disk', status: 'ok', code: 'disk_enough', values: { free_mb: 12000 } },
    { id: 'network', status: 'ok', code: 'network_reachable', values: {} },
    { id: 'time_sync', status: 'ok', code: 'time_synchronised', values: {} },
    { id: 'ports', status: 'ok', code: 'ports_free', values: {} },
    { id: 'docker', status: 'ok', code: 'docker_absent', values: {} },
    { id: 'existing_services', status: 'ok', code: 'services_none', values: {} },
    { id: 'installer_state', status: 'ok', code: 'installer_clean', values: {} },
    { id: 'package_state', status: 'ok', code: 'packages_ready', values: {} },
    { id: 'pending_reboot', status: 'ok', code: 'reboot_none', values: {} },
    {
      id: 'interpreter',
      status: 'ok',
      code: 'interpreter_present',
      values: { version: '3.12.3' },
    },
    { id: 'login_hooks', status: 'ok', code: 'login_no_known_hooks', values: {} },
  ];
  return base.map((check) => changes[check.id] ?? check);
}

function report(
  serverId: string,
  accessId: string,
  revision: number,
  verdict: 'ready' | 'blocked' | 'incomplete',
  list: EnrollmentCheck[],
): EnrollmentReport {
  return {
    reportId: id(900 + revision),
    requestId: id(950 + revision),
    serverId,
    accessId,
    destinationRevision: revision,
    fingerprintSha256: FINGERPRINT_A,
    requestedAt: iso(-90),
    finishedAt: iso(-87),
    durationMs: 2840,
    outcome: 'checked',
    loginError: null,
    verdict,
    os: {
      id: 'ubuntu',
      versionId: '24.04',
      architecture: 'x86_64',
      kernel: '6.8.0',
      profile: 'ubuntu_24_04',
    },
    interpreter: { path: '/usr/bin/python3', present: true, version: '3.12.3' },
    serverTime: { utc: iso(-88), skewSeconds: 1 },
    checks: list,
    refusals: list.filter((check) => check.status === 'blocks').map((check) => check.id),
    installerVersion: '1.3.0',
  };
}

interface Plan {
  readonly name: PreviewScenarioName;
  readonly title: string;
  readonly n: number;
  readonly pinned: boolean;
  readonly confirmed: boolean;
  readonly approved: boolean;
  readonly revision: number;
  readonly scanStatus: HostKeyScan['status'];
  readonly readKeyOnOpen?: boolean;
  readonly last?: (
    serverId: string,
    accessId: string,
    revision: number,
  ) => Pick<EnrollmentState, 'lastAttempt' | 'lastReport'>;
}

function build(plan: Plan): PreviewScenario {
  const serverId = id(plan.n);
  const accessId = id(plan.n + 100);
  const secret = {
    id: SECRET_ID,
    name: 'edge root password',
    type: 'ssh_password' as const,
    expiresAt: null,
    expired: false,
    expiresInDays: null,
  };
  const hostKeys = plan.pinned
    ? [
        {
          id: id(plan.n + 200),
          algorithm: 'ssh-ed25519',
          fingerprintSha256: FINGERPRINT_A,
          source: 'scan',
          acceptedBy: 'owner',
          acceptedAt: iso(-3600),
        },
      ]
    : [];
  const server: ServerView = {
    id: serverId,
    name: `edge-${plan.name}`,
    address: '192.0.2.10',
    sshPort: 22,
    country: null,
    provider: null,
    state: 'draft',
    tags: [],
    notes: null,
    createdAt: iso(-7200),
    updatedAt: iso(-3600),
    sshDestinationRevision: plan.revision,
    hostKeys,
    access: [
      {
        id: accessId,
        method: 'password',
        username: 'root',
        secret,
        sudoSecret: null,
        loginDestinationStatus: plan.approved ? 'approved' : 'approval_required',
        sudoDestinationStatus: null,
        priority: 0,
        lastVerifiedAt: null,
        lastVerifyOk: null,
        createdAt: iso(-3000),
        updatedAt: iso(-3000),
      },
    ],
    facts: null,
  };
  const last = plan.last?.(serverId, accessId, plan.revision) ?? {
    lastAttempt: null,
    lastReport: null,
  };
  const enrollment: EnrollmentState = {
    serverId,
    destinationRevision: plan.revision,
    hostKeyConfirmation: plan.confirmed
      ? {
          serverId,
          destinationRevision: plan.revision,
          algorithm: 'ssh-ed25519',
          fingerprintSha256: FINGERPRINT_A,
          confirmedBy: 'owner',
          confirmedAt: iso(-1800),
        }
      : null,
    accessCandidates: [
      { accessId, username: 'root', method: 'password', eligible: true, approved: plan.approved },
    ],
    ...last,
  };
  const scan: HostKeyScan = {
    address: '192.0.2.10',
    port: 22,
    sshDestinationRevision: plan.revision,
    algorithm: 'ssh-ed25519',
    fingerprintSha256: plan.scanStatus === 'differs' ? FINGERPRINT_B : FINGERPRINT_A,
    status: plan.scanStatus,
    pinned: hostKeys,
  };
  const destinations: ServerSecretDestinationList = {
    serverId,
    sshDestinationRevision: plan.revision,
    address: '192.0.2.10',
    sshPort: 22,
    hostKeys,
    destinations: [
      {
        secret,
        purpose: 'ssh',
        state: plan.approved ? 'approved' : 'missing',
        approvedRevision: plan.approved ? plan.revision : null,
        approvedAt: plan.approved ? iso(-900) : null,
        approvedBy: plan.approved ? 'owner' : null,
        source: plan.approved ? 'confirmed' : null,
        usedBy: [{ accessId, username: 'root', role: 'login' }],
      },
    ],
  };
  return {
    name: plan.name,
    title: plan.title,
    server,
    enrollment,
    scan,
    destinations,
    readKeyOnOpen: plan.readKeyOnOpen === true,
  };
}

const attempt = (
  accessId: string,
  revision: number,
  state: 'reserved' | 'lost' | 'refused',
  requestedAgo: number,
  errorCode: string | null = null,
): EnrollmentState['lastAttempt'] => ({
  reportId: id(900 + revision),
  requestId: id(950 + revision),
  accessId,
  destinationRevision: revision,
  current: true,
  state,
  requestedAt: iso(-requestedAgo),
  finishedAt: state === 'refused' ? iso(-requestedAgo + 1) : null,
  errorCode,
});

const PLANS: readonly Plan[] = [
  {
    name: 'unconfirmed',
    title: 'Nothing is pinned: read the key, then confirm it',
    n: 1,
    pinned: false,
    confirmed: false,
    approved: false,
    revision: 1,
    scanStatus: 'new',
  },
  {
    name: 'password-not-approved',
    title: 'The key is confirmed; the password is not approved for this server',
    n: 2,
    pinned: true,
    confirmed: true,
    approved: false,
    revision: 2,
    scanStatus: 'pinned',
  },
  {
    name: 'ready-with-warnings',
    title: 'Checked: nothing blocks; warnings and a thing the installation will set right',
    n: 3,
    pinned: true,
    confirmed: true,
    approved: true,
    revision: 3,
    scanStatus: 'pinned',
    last: (serverId, accessId, revision) => ({
      lastAttempt: null,
      lastReport: report(
        serverId,
        accessId,
        revision,
        'ready',
        checks({
          memory: {
            id: 'memory',
            status: 'warning',
            code: 'memory_low',
            values: { mb: 512, cpus: 1 },
          },
          network: {
            id: 'network',
            status: 'warning',
            code: 'network_unreachable',
            values: { unreachable: 'nginx' },
          },
          time_sync: {
            id: 'time_sync',
            status: 'will_fix',
            code: 'time_not_synchronised',
            values: {},
          },
          pending_reboot: {
            id: 'pending_reboot',
            status: 'warning',
            code: 'reboot_pending',
            values: {},
          },
        }),
      ),
    }),
  },
  {
    name: 'blocked-with-unchecked',
    title: 'Checked: something blocks, and some checks could not be made',
    n: 4,
    pinned: true,
    confirmed: true,
    approved: true,
    revision: 3,
    scanStatus: 'pinned',
    last: (serverId, accessId, revision) => ({
      lastAttempt: null,
      lastReport: report(
        serverId,
        accessId,
        revision,
        'blocked',
        checks({
          ports: {
            id: 'ports',
            status: 'blocks',
            code: 'ports_in_use',
            values: { ports: '80,443' },
          },
          docker: {
            id: 'docker',
            status: 'blocks',
            code: 'docker_traces',
            values: { why: 'data_directory' },
          },
          network: {
            id: 'network',
            status: 'unchecked',
            code: 'not_readable',
            values: { reason: 'no_curl' },
          },
          login_hooks: {
            id: 'login_hooks',
            status: 'unchecked',
            code: 'not_readable',
            values: { reason: 'hooks' },
          },
          time_sync: {
            id: 'time_sync',
            status: 'unchecked',
            code: 'not_readable',
            values: { reason: 'ntp' },
          },
        }),
      ),
    }),
  },
  {
    name: 'changed-key',
    title: 'The server shows another key than the one pinned (the screen reads it for you)',
    n: 5,
    pinned: true,
    confirmed: true,
    approved: true,
    revision: 4,
    scanStatus: 'differs',
    readKeyOnOpen: true,
    last: (serverId, accessId, revision) => ({
      lastAttempt: attempt(accessId, revision, 'refused', 30, 'host_key_mismatch'),
      // A report of the revision before the key moved: shown, and not as current.
      lastReport: report(serverId, accessId, revision - 1, 'ready', checks()),
    }),
  },
  {
    name: 'in-progress',
    title: 'A check is under way: the outcome is not known yet',
    n: 6,
    pinned: true,
    confirmed: true,
    approved: true,
    revision: 3,
    scanStatus: 'pinned',
    last: (_serverId, accessId, revision) => ({
      lastAttempt: attempt(accessId, revision, 'reserved', 12),
      lastReport: null,
    }),
  },
  {
    name: 'lost',
    title: 'The end of the last check was not recorded: it is never repeated by itself',
    n: 7,
    pinned: true,
    confirmed: true,
    approved: true,
    revision: 3,
    scanStatus: 'pinned',
    last: (_serverId, accessId, revision) => ({
      lastAttempt: attempt(accessId, revision, 'lost', 600),
      lastReport: null,
    }),
  },
];

export const SCENARIOS: Readonly<Record<PreviewScenarioName, PreviewScenario>> = Object.freeze(
  Object.fromEntries(PLANS.map((plan) => [plan.name, build(plan)])) as Record<
    PreviewScenarioName,
    PreviewScenario
  >,
);

/** The inventory the preview serves: every scenario is a server of its own. */
export const scenarioServerList = (): ServerList => ({
  servers: PREVIEW_SCENARIO_NAMES.map((name) => {
    const { server } = SCENARIOS[name];
    return {
      id: server.id,
      name: server.name,
      address: server.address,
      sshPort: server.sshPort,
      country: server.country,
      provider: server.provider,
      state: server.state,
      tags: server.tags,
      notes: server.notes,
      createdAt: server.createdAt,
      updatedAt: server.updatedAt,
      hostKeyCount: server.hostKeys.length,
      pinned: server.hostKeys.length > 0,
      accessCount: server.access.length,
      facts: null,
    };
  }),
});

export const scenarioOf = (serverId: string): PreviewScenario | undefined =>
  PREVIEW_SCENARIO_NAMES.map((name) => SCENARIOS[name]).find((s) => s.server.id === serverId);
