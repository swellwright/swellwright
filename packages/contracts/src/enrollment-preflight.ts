import { z } from 'zod';

import { AccessMethodSchema, DestinationRevisionSchema, FingerprintSchema } from './servers.js';

// The first steps of enrolling a clean server from its address, `root` and a password (ADR 0060): a person confirms
// the host key, then lets Swellwright log in once with the stored password and read the server. Nothing here changes
// the server. The staging of helper files, the activation of a helper and the installation are separate actions that
// do not exist yet.

/** The version of the node installer whose requirements the check reads (artifacts/node-installer/install.sh). */
export const ENROLLMENT_INSTALLER_VERSION = '1.3.0';

/** The most the whole check may take, from the start of the connection to the closing of it. */
export const ENROLLMENT_PREFLIGHT_DEADLINE_MS = 60_000;

/** The check, in the order the screen shows it. Each has one status and one reason (`ENROLLMENT_CHECK_CODES`). */
export const ENROLLMENT_CHECK_IDS = [
  'identity',
  'systemd',
  'os',
  'package_manager',
  'architecture',
  'memory',
  'disk',
  'network',
  'time_sync',
  'ports',
  'docker',
  'existing_services',
  'installer_state',
  'package_state',
  'pending_reboot',
  'interpreter',
  'login_hooks',
] as const;
export const EnrollmentCheckIdSchema = z
  .enum(ENROLLMENT_CHECK_IDS)
  .meta({ id: 'EnrollmentCheckId' });
export type EnrollmentCheckId = z.infer<typeof EnrollmentCheckIdSchema>;

/**
 * What a check found. `ok`: as the installer needs it. `will_fix`: the installation sets it right. `warning`: the
 * installer goes on, but it is not what it recommends. `blocks`: the installation would stop or not give a working
 * node. `unchecked`: the check could not be made; nothing is claimed about it.
 */
export const ENROLLMENT_CHECK_STATUSES = [
  'ok',
  'will_fix',
  'warning',
  'blocks',
  'unchecked',
] as const;
export const EnrollmentCheckStatusSchema = z
  .enum(ENROLLMENT_CHECK_STATUSES)
  .meta({ id: 'EnrollmentCheckStatus' });
export type EnrollmentCheckStatus = z.infer<typeof EnrollmentCheckStatusSchema>;

/** Why a check has its status: a closed list, so the screen can say it in the language of the reader. */
export const ENROLLMENT_CHECK_CODES = [
  'root',
  'not_root',
  'systemd_present',
  'systemd_absent',
  'os_supported',
  'os_installer_only',
  'os_unsupported',
  'apt_present',
  'apt_absent',
  'architecture_supported',
  'architecture_unsupported',
  'memory_enough',
  'memory_low',
  'disk_enough',
  'disk_low',
  'network_reachable',
  'network_unreachable',
  'time_synchronised',
  'time_not_synchronised',
  'ports_free',
  'ports_named_components',
  'ports_in_use',
  'docker_absent',
  'docker_active',
  'docker_held_by_uninstall',
  'docker_inactive',
  'docker_traces',
  'services_none',
  'services_present',
  'installer_clean',
  'installer_previous',
  'installer_in_progress',
  'packages_ready',
  'packages_unfinished',
  'packages_busy',
  'reboot_none',
  'reboot_pending',
  'interpreter_present',
  'interpreter_missing',
  'login_no_known_hooks',
  'login_hooks_found',
  'not_readable',
] as const;
export const EnrollmentCheckCodeSchema = z
  .enum(ENROLLMENT_CHECK_CODES)
  .meta({ id: 'EnrollmentCheckCode' });
export type EnrollmentCheckCode = z.infer<typeof EnrollmentCheckCodeSchema>;

const CheckValue = z.union([z.string().max(120), z.number(), z.boolean()]);

export const EnrollmentCheckSchema = z
  .object({
    id: EnrollmentCheckIdSchema,
    status: EnrollmentCheckStatusSchema,
    code: EnrollmentCheckCodeSchema,
    values: z
      .record(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/u), CheckValue)
      .describe(
        'The facts the reason rests on, for the sentence of the screen (sizes in MB, ports, versions). Nothing the server sent is passed on unchecked: each text is cut and has only plain characters.',
      ),
  })
  .meta({ id: 'EnrollmentCheck' });
export type EnrollmentCheck = z.infer<typeof EnrollmentCheckSchema>;

export const ENROLLMENT_VERDICTS = ['ready', 'blocked', 'incomplete'] as const;
export const EnrollmentVerdictSchema = z.enum(ENROLLMENT_VERDICTS).meta({
  id: 'EnrollmentVerdict',
  description:
    '`blocked`: some check blocks the installation. `incomplete`: nothing blocks, but a check could not be made, so the server is not reported as fit. `ready`: every check was made and none blocks.',
});
export type EnrollmentVerdict = z.infer<typeof EnrollmentVerdictSchema>;

export const ENROLLMENT_OS_PROFILES = ['ubuntu_24_04', 'installer_only', 'unsupported'] as const;

export const EnrollmentOsSchema = z
  .object({
    id: z
      .enum(['ubuntu', 'debian', 'other'])
      .nullable()
      .describe(
        '`ID` of /etc/os-release, reduced to the systems the installer knows; null: not readable.',
      ),
    versionId: z
      .string()
      .regex(/^[0-9]{1,2}(\.[0-9]{1,2})?$/u)
      .nullable()
      .describe('`VERSION_ID`, only when it has the form of a release number.'),
    architecture: z
      .enum(['x86_64', 'aarch64', 'other'])
      .nullable()
      .describe('`uname -m`, reduced to the two the installer supports.'),
    kernel: z
      .string()
      .regex(/^[0-9]{1,3}\.[0-9]{1,3}(\.[0-9]{1,3})?$/u)
      .nullable()
      .describe(
        'The numbers of `uname -r` (`major.minor` or `major.minor.patch`); the rest of the release string is dropped.',
      ),
    profile: z
      .enum(ENROLLMENT_OS_PROFILES)
      .describe(
        '`ubuntu_24_04`: the profile of the product. `installer_only`: a system the installer accepts (Ubuntu 22.04, Debian 12) that the product does not enroll yet. `unsupported`: neither.',
      ),
  })
  .meta({ id: 'EnrollmentOs' });
export type EnrollmentOs = z.infer<typeof EnrollmentOsSchema>;

export const EnrollmentInterpreterSchema = z
  .object({
    path: z.literal('/usr/bin/python3'),
    present: z.boolean().nullable().describe('Null when it could not be checked.'),
    version: z
      .string()
      .regex(/^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$/u)
      .nullable(),
  })
  .meta({ id: 'EnrollmentInterpreter' });

/** Why the single login did not work. A key that is not the pinned one is a refusal (409), not one of these. */
export const ENROLLMENT_LOGIN_ERRORS = [
  'unreachable',
  'timeout',
  'authentication_failed',
  'unexpected',
] as const;
export const EnrollmentLoginErrorSchema = z
  .enum(ENROLLMENT_LOGIN_ERRORS)
  .meta({ id: 'EnrollmentLoginError' });
export type EnrollmentLoginError = z.infer<typeof EnrollmentLoginErrorSchema>;

export const ENROLLMENT_OUTCOMES = ['checked', 'login_failed', 'unreadable'] as const;
export const EnrollmentOutcomeSchema = z.enum(ENROLLMENT_OUTCOMES).meta({
  id: 'EnrollmentOutcome',
  description:
    '`checked`: the server answered and the report below is its own. `login_failed`: the single login attempt did not work (`loginError`); nothing else was tried. `unreadable`: the login worked but the answer was cut off or not the output of the check, so no check is reported.',
});
export type EnrollmentOutcome = z.infer<typeof EnrollmentOutcomeSchema>;

export const EnrollmentReportSchema = z
  .object({
    reportId: z.uuid().describe('The reference of this report: the ID of the attempt.'),
    requestId: z.uuid(),
    serverId: z.uuid(),
    accessId: z.uuid(),
    destinationRevision: DestinationRevisionSchema,
    fingerprintSha256: z.string().describe('The host key the connection was pinned to.'),
    requestedAt: z.iso.datetime().describe('When the intent was recorded: before the login.'),
    finishedAt: z.iso.datetime(),
    durationMs: z.number().int().nonnegative(),
    outcome: EnrollmentOutcomeSchema,
    loginError: EnrollmentLoginErrorSchema.nullable().describe(
      'Why the login did not work, for `login_failed`: a closed reason defined here, never text the server sent and never a password.',
    ),
    verdict: EnrollmentVerdictSchema.nullable().describe('Null unless `outcome` is `checked`.'),
    os: EnrollmentOsSchema.nullable(),
    interpreter: EnrollmentInterpreterSchema.nullable(),
    serverTime: z
      .object({
        utc: z.iso.datetime().nullable(),
        skewSeconds: z
          .number()
          .int()
          .nullable()
          .describe('Server clock minus this server, in seconds; null when it is not known.'),
      })
      .nullable(),
    checks: z.array(EnrollmentCheckSchema).describe('In the order of `ENROLLMENT_CHECK_IDS`.'),
    refusals: z
      .array(EnrollmentCheckIdSchema)
      .describe('The checks whose status is `blocks`: why the installation would not go on.'),
    installerVersion: z.literal(ENROLLMENT_INSTALLER_VERSION),
  })
  .meta({
    id: 'EnrollmentReport',
    description:
      'What one read-only look at a server found. It holds no password and no raw output of the server: only the closed facts of the checks.',
  });
export type EnrollmentReport = z.infer<typeof EnrollmentReportSchema>;

// ---------------------------------------------------------------------------------------------------------------
// The confirmation of the host key.

export const ConfirmHostKeyRequestSchema = z
  .strictObject({
    fingerprintSha256: FingerprintSchema.describe(
      'The fingerprint the person was shown and confirms. The server is asked again and must show exactly this key.',
    ),
    expectedRevision: DestinationRevisionSchema.describe(
      'The `sshDestinationRevision` the person saw. When the server has moved on, nothing is confirmed: 409 `destination_changed`.',
    ),
    replace: z
      .boolean()
      .optional()
      .describe(
        'Needed when other keys are pinned: they are revoked in the same step (the operating system was reinstalled).',
      ),
  })
  .meta({ id: 'ConfirmHostKeyRequest' });
export type ConfirmHostKeyRequest = z.infer<typeof ConfirmHostKeyRequestSchema>;

export const HostKeyConfirmationSchema = z
  .object({
    serverId: z.uuid(),
    destinationRevision: DestinationRevisionSchema.describe(
      'The revision the confirmation holds for: a new address, port or set of keys needs a new one.',
    ),
    algorithm: z.string(),
    fingerprintSha256: z.string(),
    confirmedBy: z.string().nullable().describe('The login name of the person; null if removed.'),
    confirmedAt: z.iso.datetime(),
    created: z.boolean().describe('False when this person confirmed it already.'),
    pinned: z.object({
      created: z.boolean().describe('The key was pinned by this request.'),
      replaced: z.number().int().nonnegative().describe('How many pinned keys were revoked.'),
    }),
  })
  .meta({ id: 'HostKeyConfirmation' });
export type HostKeyConfirmation = z.infer<typeof HostKeyConfirmationSchema>;

// ---------------------------------------------------------------------------------------------------------------
// The check.

export const EnrollmentPreflightRequestSchema = z
  .strictObject({
    accessId: z.uuid().describe('The access entry to log in with: the only one that is tried.'),
    expectedRevision: DestinationRevisionSchema.describe(
      'The `sshDestinationRevision` the person saw and confirmed the key for.',
    ),
    requestId: z
      .uuid()
      .describe(
        'Chosen by the client for this one attempt. A repeat of it never logs in again: it returns what was recorded, or says the outcome is not known.',
      ),
  })
  .meta({ id: 'EnrollmentPreflightRequest' });
export type EnrollmentPreflightRequest = z.infer<typeof EnrollmentPreflightRequestSchema>;

export const ENROLLMENT_ATTEMPT_STATES = [
  'reserved',
  'refused',
  'login_failed',
  'unreadable',
  'checked',
  'lost',
] as const;
export const EnrollmentAttemptStateSchema = z.enum(ENROLLMENT_ATTEMPT_STATES).meta({
  id: 'EnrollmentAttemptState',
  description:
    '`reserved`: the intent is recorded and the login may be under way. `refused`: nothing was sent (a closed approval, a sealed vault). `login_failed`, `unreadable`, `checked`: as in the report. `lost`: the intent was recorded but no outcome: the login may or may not have happened, and it is never repeated for this request.',
});
export type EnrollmentAttemptState = z.infer<typeof EnrollmentAttemptStateSchema>;

export const EnrollmentAttemptSchema = z
  .object({
    reportId: z.uuid(),
    requestId: z.uuid(),
    accessId: z.uuid(),
    destinationRevision: DestinationRevisionSchema,
    current: z.boolean().describe('It was made for the destination as it is now.'),
    state: EnrollmentAttemptStateSchema,
    requestedAt: z.iso.datetime(),
    finishedAt: z.iso.datetime().nullable(),
    errorCode: z.string().max(60).nullable().describe('The code of a refusal.'),
  })
  .meta({ id: 'EnrollmentAttempt' });
export type EnrollmentAttempt = z.infer<typeof EnrollmentAttemptSchema>;

export const EnrollmentStateSchema = z
  .object({
    serverId: z.uuid(),
    destinationRevision: DestinationRevisionSchema,
    hostKeyConfirmation: HostKeyConfirmationSchema.omit({ created: true, pinned: true })
      .nullable()
      .describe(
        'The confirmation for the destination as it is now; null when the key was not confirmed for it.',
      ),
    accessCandidates: z
      .array(
        z.object({
          accessId: z.uuid(),
          username: z.string(),
          method: AccessMethodSchema,
          eligible: z
            .boolean()
            .describe('A `root` login with a password: the only kind this check uses.'),
          approved: z
            .boolean()
            .describe('The login secret may be sent to the server as it is now (ADR 0051).'),
        }),
      )
      .describe('By priority.'),
    lastAttempt: EnrollmentAttemptSchema.nullable().describe('The newest attempt of the server.'),
    lastReport: EnrollmentReportSchema.nullable().describe(
      'The report of the newest attempt that produced one; `current` of `lastAttempt` says nothing about it, compare `destinationRevision`.',
    ),
  })
  .meta({ id: 'EnrollmentState' });
export type EnrollmentState = z.infer<typeof EnrollmentStateSchema>;
