import { z } from 'zod';

import {
  ArtifactListSchema,
  ArtifactNameParamsSchema,
  ArtifactPushResultSchema,
  ArtifactVerificationSchema,
  ArtifactVersionParamsSchema,
  ArtifactVersionViewSchema,
  ArtifactViewSchema,
  PushArtifactRequestSchema,
  ServerArtifactListSchema,
  ServerArtifactParamsSchema,
  ServerArtifactVersionParamsSchema,
  VerifyArtifactQuerySchema,
} from './artifacts.js';
import {
  AuditCheckpointSchema,
  AuditCheckpointVerificationSchema,
  AuditExportQuerySchema,
  AuditExportSchema,
  AuditPageSchema,
  AuditQuerySchema,
  ChainVerificationSchema,
  VerifyAuditCheckpointRequestSchema,
} from './audit.js';
import {
  AcceptInvitationRequestSchema,
  ChangePasswordRequestSchema,
  ElevationSchema,
  LoginRequestSchema,
  PendingSessionSchema,
  SessionInfoSchema,
  SetupOwnerRequestSchema,
  SetupStatusSchema,
  TotpCodeRequestSchema,
  TotpConfirmedSchema,
  TotpEnrollmentSchema,
  UpdatePreferencesRequestSchema,
  UserSummarySchema,
} from './auth.js';
import {
  ConfirmHostKeyRequestSchema,
  ENROLLMENT_PREFLIGHT_DEADLINE_MS,
  EnrollmentPreflightRequestSchema,
  EnrollmentReportSchema,
  EnrollmentStateSchema,
  HostKeyConfirmationSchema,
} from './enrollment-preflight.js';
import {
  CommandOutputPageSchema,
  CommandOutputQuerySchema,
  CommandRunIdParamsSchema,
  CommandRunListQuerySchema,
  CommandRunListSchema,
  CommandRunViewSchema,
  CommandTargetParamsSchema,
  CreateCommandRunRequestSchema,
  CreateScriptRequestSchema,
  ScriptIdParamsSchema,
  ScriptListSchema,
  ScriptViewSchema,
  UpdateScriptRequestSchema,
} from './commands.js';
import {
  BaselineFleetSchema,
  BaselineIdParamsSchema,
  BaselineListSchema,
  BaselineSummarySchema,
  BaselineViewQuerySchema,
  BaselineViewSchema,
  CheckRunDiffQuerySchema,
  CheckRunDiffSchema,
  CheckRunIdParamsSchema,
  CheckRunListQuerySchema,
  CheckRunListSchema,
  CheckRunSummarySchema,
  CheckRunViewSchema,
  CreateBaselineRequestSchema,
  ObservationCatalogueSchema,
  SetBaselineAssignmentsRequestSchema,
  StartBaselineRunsRequestSchema,
  StartBaselineRunsResultSchema,
  StartServerBaselineRunRequestSchema,
  UpdateBaselineRequestSchema,
  ValidateBaselineRequestSchema,
  ValidateBaselineResultSchema,
} from './baselines.js';
import {
  ChecksQuerySchema,
  ConventionLastRunSchema,
  ConventionPackQuerySchema,
  ConventionPackValidationSchema,
  ConventionPackVersionListSchema,
  ConventionPackViewSchema,
  ConventionRuleCatalogSchema,
  ConventionRunSchema,
  IMPACT_KINDS,
  ImpactReportSchema,
  ImpactRequestSchema,
  ImpactTargetQuerySchema,
  ImpactTargetSchema,
  ReconciliationLastSchema,
  ReconciliationReportSchema,
  SaveConventionPackRequestSchema,
  ValidateConventionPackRequestSchema,
} from './checks.js';
import { AttentionFeedSchema, FleetHealthQuerySchema, FleetHealthSchema } from './dashboard.js';
import { ApiErrorSchema } from './errors.js';
import {
  CreateM4aRunRequestSchema,
  M4aDecisionRequestSchema,
  M4aEventPageSchema,
  M4aEventsQuerySchema,
  M4aCommandRunIdParamsSchema,
  M4aRunIdParamsSchema,
  M4aRunViewSchema,
  RequestM4aRollbackRequestSchema,
} from './m4a.js';
import {
  ConnectPanelRequestSchema,
  ConnectPanelWithTokenRequestSchema,
  DisconnectPanelQuerySchema,
  PanelApiTokenListSchema,
  PanelConfigProfileAnswerSchema,
  PanelConfigProfileListSchema,
  PanelConnectionViewSchema,
  PanelExternalSquadListSchema,
  PanelHostListSchema,
  PanelInfraAnswerSchema,
  PanelInternalSquadListSchema,
  PanelNodeListSchema,
  PanelNodePluginListSchema,
  PanelOverviewSchema,
  PanelProfileParamsSchema,
  PanelReadQuerySchema,
  PanelSnippetListSchema,
  PanelSubscriptionSettingsAnswerSchema,
  PanelSubscriptionTemplateListSchema,
  PanelTestResultSchema,
} from './panel.js';
import {
  PanelConsoleCatalogueSchema,
  PanelConsoleOperationDetailSchema,
  PanelConsoleOperationParamsSchema,
  PanelConsoleRequestSchema,
  PanelConsoleResultSchema,
} from './panel-console.js';
import {
  CreatePanelSnapshotRequestSchema,
  PanelDiffQuerySchema,
  PanelDiffSchema,
  PanelSnapshotListQuerySchema,
  PanelSnapshotListSchema,
  PanelSnapshotParamsSchema,
  PanelSnapshotSummarySchema,
} from './panel-snapshots.js';
import {
  EnablePluginRequestSchema,
  PluginConfigViewSchema,
  PluginGatewayReplySchema,
  PluginGatewayRequestSchema,
  PluginIdParamsSchema,
  PluginListSchema,
  PluginSidecarFragmentSchema,
  PluginViewSchema,
  UpdatePluginConfigRequestSchema,
} from './plugins.js';
import { type Permission, RoleCatalogSchema } from './roles.js';
import {
  AcceptHostKeyRequestSchema,
  AccessParamsSchema,
  AccessVerificationSchema,
  AddAccessRequestSchema,
  ApproveSecretDestinationRequestSchema,
  CreateServerRequestSchema,
  HostKeyAcceptedSchema,
  HostKeyParamsSchema,
  HostKeyScanSchema,
  PinHostKeyRequestSchema,
  RevokeSecretDestinationQuerySchema,
  SecretDestinationParamsSchema,
  ServerAccessSchema,
  ServerFactsRecordSchema,
  ServerHostKeySchema,
  ServerIdParamsSchema,
  ServerListQuerySchema,
  ServerListSchema,
  ServerSecretDestinationListSchema,
  ServerSecretDestinationSchema,
  ServerViewSchema,
  UpdateAccessRequestSchema,
  UpdateServerRequestSchema,
} from './servers.js';
import {
  SessionIdParamsSchema,
  SessionListQuerySchema,
  SessionListSchema,
  SessionsRevokedSchema,
} from './sessions.js';
import {
  HealthResponseSchema,
  ReadyResponseSchema,
  UpdatesResponseSchema,
  VersionResponseSchema,
} from './system.js';
import {
  CreatedTokenSchema,
  CreateTokenRequestSchema,
  TokenIdParamsSchema,
  TokenListQuerySchema,
  TokenListSchema,
} from './tokens.js';
import {
  CreateUserRequestSchema,
  UpdateUserRequestSchema,
  UserIdParamsSchema,
  UserInvitationSchema,
  UserListQuerySchema,
  UserListSchema,
  UserViewSchema,
} from './users.js';
import {
  ChangeVaultPassphraseRequestSchema,
  ConfirmPassphraseRequestSchema,
  CreateSecretRequestSchema,
  InitializeVaultRequestSchema,
  RevealedSecretSchema,
  SecretIdParamsSchema,
  SecretListSchema,
  SecretViewSchema,
  UnsealVaultRequestSchema,
  UpdateSecretRequestSchema,
  VaultInitializedSchema,
  VaultRotatedSchema,
  VaultStatusSchema,
} from './vault.js';

export type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';

/**
 * Who may call a route.
 * - `none`: anyone (probes, the API description, the sign-in entry points).
 * - `pending`: a session whose password was accepted and whose second step is still open.
 * - `session`: a fully signed-in session.
 * - `token`: a Swellwright API token (`Authorization: Bearer`), nothing else.
 * - `any`: a signed-in session or an API token. Never a route that needs a step-up: a token has no second factor.
 */
export type RouteAuth = 'none' | 'pending' | 'session' | 'token' | 'any';

export interface ResponseDef {
  readonly description: string;
  readonly schema: z.ZodType;
  /** The response has no body (for example 204). */
  readonly empty?: boolean;
  /**
   * The body is a file, streamed as it is: not JSON, not checked against `schema`. The headers say what else the
   * answer carries (name and description).
   */
  readonly binary?: {
    readonly headers: Readonly<Record<string, string>>;
    /** The media type of the file; `application/octet-stream` when it is left out. */
    readonly contentType?: string;
  };
  /** Headers a JSON or empty response carries, by name, with what they say. */
  readonly headers?: Readonly<Record<string, string>>;
}

export interface RouteDef {
  readonly operationId: string;
  readonly method: HttpMethod;
  /** Relative to the API base path (`/api/v1`), OpenAPI style: `/runs/{id}`. */
  readonly path: string;
  readonly tags: readonly string[];
  readonly summary: string;
  readonly description?: string;
  readonly auth: RouteAuth;
  /**
   * A credential the handler itself checks, for a route that is `auth: 'none'` to the guards because no user signs in
   * to it: `sidecar` is the token of a plugin's compose fragment (`Authorization: Bearer`). The OpenAPI document
   * declares it as the route's security, so a reader does not take the route for an open one.
   */
  readonly handlerAuth?: 'sidecar';
  /**
   * What the caller's role must allow (ADR 0015). Required for a signed-in route, except the few that every
   * signed-in user may call (`ROUTES_OPEN_TO_ANY_SESSION`).
   */
  readonly permission?: Permission;
  /**
   * The session must have been freshly verified with the second factor (ADR 0017); otherwise 403 with the
   * code `step_up_required`. Required for routes that hold a permission in `STEP_UP_PERMISSIONS`.
   */
  readonly stepUp?: true;
  /**
   * Only the owner may call it (ADR 0057), whatever the permission allows another role: checked after `permission`,
   * against the role of the user as this request read it, and refused with 403 `forbidden`. For a signed-in cookie
   * session only.
   */
  readonly ownerOnly?: true;
  /**
   * A fresh second factor is needed, as with `stepUp`, only when the discriminator `field` of the body has one of
   * `values` (403 `step_up_required` otherwise); any other body needs none here and is then checked against the
   * contract. Checked after the permission and the role, before the body is validated. For a signed-in cookie session
   * only, and never together with `stepUp`.
   */
  readonly stepUpWhen?: {
    readonly field: string;
    readonly values: readonly [string, ...string[]];
  };
  readonly request?: {
    readonly params?: z.ZodObject<Record<string, z.ZodType>>;
    readonly query?: z.ZodObject<Record<string, z.ZodType>>;
    readonly body?: z.ZodType;
  };
  /** Successful and expected non-successful responses by HTTP status. */
  readonly responses: Readonly<Record<number, ResponseDef>>;
}

/** Keeps the literal types of a definition so handlers can be typed from it. */
export const defineRoute = <const T extends RouteDef>(route: T): T => route;

const ERROR = { description: 'Error envelope.', schema: ApiErrorSchema } as const;

/**
 * 429 `rate_limited` of the authentication routes (ADR 0049): too many requests from this source, a password or second
 * factor that has to wait, or a server too busy hashing passwords. `Retry-After` says how long.
 */
const AUTH_RATE_LIMITED = {
  description:
    'Too many attempts (`rate_limited`): an address or account limit is active, or the server is busy. A refused request does not extend a cooldown.',
  schema: ApiErrorSchema,
  headers: { 'Retry-After': 'Whole seconds to wait before trying again.' },
} as const;
const AUTH_TRANSACTION_BUSY = {
  description: 'The authentication transaction is busy (`rate_limited`). Retry the request.',
  schema: ApiErrorSchema,
  headers: { 'Retry-After': 'Whole seconds to wait before trying again.' },
} as const;

export const healthRoute = defineRoute({
  operationId: 'getHealth',
  method: 'get',
  path: '/health',
  tags: ['system'],
  summary: 'Liveness probe',
  description: 'Answers while the process serves requests. It does not check dependencies.',
  auth: 'none',
  responses: { 200: { description: 'The process is alive.', schema: HealthResponseSchema } },
});

export const readyRoute = defineRoute({
  operationId: 'getReady',
  method: 'get',
  path: '/ready',
  tags: ['system'],
  summary: 'Readiness probe',
  description:
    'Checks every configured dependency. Answers 503 with the same body shape when one is down.',
  auth: 'none',
  responses: {
    200: { description: 'Every configured dependency answers.', schema: ReadyResponseSchema },
    503: { description: 'At least one dependency is down.', schema: ReadyResponseSchema },
  },
});

export const versionRoute = defineRoute({
  operationId: 'getVersion',
  method: 'get',
  path: '/version',
  tags: ['system'],
  summary: 'Build and API version',
  description:
    'The version of the running build and what the build recorded about itself: when and by which CI run it was made and the branch and revision it came from (`SW_BUILD_TIME`, `SW_BUILD_NUMBER`, `SW_GIT_BRANCH`, `SW_GIT_COMMIT`, set as build arguments of the image). What the build did not record is null. `git.commitUrl` is the page of the revision on GitHub, known when the revision is a hash.',
  auth: 'none',
  responses: { 200: { description: 'Version information.', schema: VersionResponseSchema } },
});

export const updatesRoute = defineRoute({
  operationId: 'getUpdates',
  method: 'get',
  path: '/updates',
  tags: ['system'],
  summary: 'The newest release and the project page',
  description:
    'For the version button and the project link of the console. The server asks GitHub for the latest release and the star count at most once a day and answers from its memory; the browser never calls GitHub. The request sends nothing that identifies the installation, the user or the browser. After a failed attempt the old answer is kept and the next attempt comes in an hour. The first call after the start does not wait more than a moment, so it may answer with nulls. `SW_UPDATE_CHECK=off` switches the check off: `enabled` is false and nothing is ever sent. Nothing is recorded in the audit log.',
  auth: 'any',
  responses: { 200: { description: 'What is known.', schema: UpdatesResponseSchema } },
});

export const openApiRoute = defineRoute({
  operationId: 'getOpenApi',
  method: 'get',
  path: '/openapi.json',
  tags: ['system'],
  summary: 'This API description',
  description: 'The OpenAPI 3.1 document generated from the route registry.',
  auth: 'none',
  responses: {
    200: { description: 'The OpenAPI document.', schema: z.record(z.string(), z.unknown()) },
  },
});

export const getSetupStatusRoute = defineRoute({
  operationId: 'getSetupStatus',
  method: 'get',
  path: '/setup/status',
  tags: ['setup'],
  summary: 'Whether the instance owner exists',
  description: 'Lets the console choose between the first-run setup and the sign-in page.',
  auth: 'none',
  responses: { 200: { description: 'Setup state.', schema: SetupStatusSchema } },
});

export const createOwnerRoute = defineRoute({
  operationId: 'createOwner',
  method: 'post',
  path: '/setup/owner',
  tags: ['setup'],
  summary: 'Create the instance owner',
  description:
    'Works once, with the setup token the server printed to its log at start. Starts a session that still needs the authenticator to be set up (`/auth/totp/enrollment`). Ten attempts per source (an IPv4 address, an IPv6 /64) in fifteen minutes.',
  auth: 'none',
  request: { body: SetupOwnerRequestSchema },
  responses: {
    200: { description: 'The owner was created.', schema: PendingSessionSchema },
    429: AUTH_RATE_LIMITED,
  },
});

export const loginRoute = defineRoute({
  operationId: 'login',
  method: 'post',
  path: '/auth/login',
  tags: ['auth'],
  summary: 'Sign in with a password',
  description:
    'The first of two steps. On success a session cookie is set that is not yet usable for anything except finishing the sign-in. Wrong credentials and unknown or disabled users normally answer the same 401. Wrong passwords delay sign-ins without ending sessions (ADR 0049): after five in fifteen minutes from one source that source waits until the window ends; after twenty from all sources the account waits 1, 2, 4 and at most 8 seconds between checks. A password cooldown or a second-factor lock for this account and source returns 429, regardless of the password, and does not count a failure. The route allows thirty requests per source in five minutes, of which up to twenty can reach account lookup, regardless of the username.',
  auth: 'none',
  request: { body: LoginRequestSchema },
  responses: {
    200: { description: 'The password was accepted.', schema: PendingSessionSchema },
    429: AUTH_RATE_LIMITED,
  },
});

export const totpRoute = defineRoute({
  operationId: 'verifyTotp',
  method: 'post',
  path: '/auth/totp',
  tags: ['auth'],
  summary: 'Finish signing in with an authenticator code or a recovery code',
  description:
    'A recovery code works once. The session cookie is replaced when sign-in completes. A password-only session can be used only from its original source (an IPv4 address or an IPv6 /64). Wrong codes here and during enrollment confirmation lock the account/source pair at `SW_LOCKOUT_ATTEMPTS` for `SW_LOCKOUT_MINUTES` and end its pending sessions. At twice that many failures across all sources, password-only verification for the account waits until its fixed fifteen-minute window ends. Active sessions and their step-up are unaffected. This route and confirmation share thirty requests per source in five minutes.',
  auth: 'pending',
  request: { body: TotpCodeRequestSchema },
  responses: {
    200: { description: 'Signed in.', schema: SessionInfoSchema },
    429: AUTH_RATE_LIMITED,
  },
});

export const totpEnrollmentRoute = defineRoute({
  operationId: 'startTotpEnrollment',
  method: 'post',
  path: '/auth/totp/enrollment',
  tags: ['auth'],
  summary: 'Get the authenticator secret',
  description:
    'Only before the authenticator was confirmed (409 after). Repeated calls, also ones at the same moment, return the same secret until it is confirmed. A second-factor lock for this account and source also prevents requesting the secret. Thirty requests per source in five minutes.',
  auth: 'pending',
  responses: {
    200: { description: 'The secret to add to an authenticator.', schema: TotpEnrollmentSchema },
    429: AUTH_RATE_LIMITED,
  },
});

export const totpConfirmRoute = defineRoute({
  operationId: 'confirmTotpEnrollment',
  method: 'post',
  path: '/auth/totp/confirm',
  tags: ['auth'],
  summary: 'Confirm the authenticator and finish signing in',
  description:
    'Takes a code from the authenticator of the secret `/auth/totp/enrollment` returned. Returns the recovery codes. They are shown once and only their hashes are kept. The confirmation, the codes and the new session are made together or not at all. 409 when the enrollment was not started or is already confirmed. A wrong code counts like one at sign-in.',
  auth: 'pending',
  request: { body: TotpCodeRequestSchema },
  responses: {
    200: { description: 'Signed in.', schema: TotpConfirmedSchema },
    429: AUTH_RATE_LIMITED,
  },
});

export const logoutRoute = defineRoute({
  operationId: 'logout',
  method: 'post',
  path: '/auth/logout',
  tags: ['auth'],
  summary: 'Sign out',
  description:
    'Ends the current session if there is one. Signing out without a live session is not an error.',
  auth: 'none',
  responses: {
    204: { description: 'The session is gone.', schema: z.undefined(), empty: true },
    429: AUTH_TRANSACTION_BUSY,
  },
});

export const meRoute = defineRoute({
  operationId: 'getMe',
  method: 'get',
  path: '/auth/me',
  tags: ['auth'],
  summary: 'The signed-in user',
  auth: 'any',
  responses: { 200: { description: 'The current session.', schema: SessionInfoSchema } },
});

export const stepUpRoute = defineRoute({
  operationId: 'stepUp',
  method: 'post',
  path: '/auth/step-up',
  tags: ['auth'],
  summary: 'Prove the second factor again to elevate the session',
  description:
    'Takes a code from the authenticator or a recovery code. For a short time afterwards the session may call `x-sw-step-up` routes. Step-up has a separate request budget per session and source, and counts wrong codes within the active session independently of sign-in or enrollment. At `SW_LOCKOUT_ATTEMPTS` the requesting session ends unless already elevated. An already elevated session keeps its deadline, but cannot renew it until the session lock expires.',
  auth: 'session',
  request: { body: TotpCodeRequestSchema },
  responses: {
    200: { description: 'The session is elevated.', schema: ElevationSchema },
    429: AUTH_RATE_LIMITED,
  },
});

export const acceptInvitationRoute = defineRoute({
  operationId: 'acceptInvitation',
  method: 'post',
  path: '/auth/invitations/accept',
  tags: ['auth'],
  summary: 'Choose a password with an invitation token',
  description:
    'For a new user or one whose credentials were reset. The token is used up and every earlier session of the account ends. Starts a session that still needs the authenticator to be set up (`/auth/totp/enrollment`). An unknown, used, replaced or expired token answers 401, also when a reset came in while the password was being hashed. Ten attempts per source in fifteen minutes.',
  auth: 'none',
  request: { body: AcceptInvitationRequestSchema },
  responses: {
    200: { description: 'The password was set.', schema: PendingSessionSchema },
    429: AUTH_RATE_LIMITED,
  },
});

export const changePasswordRoute = defineRoute({
  operationId: 'changePassword',
  method: 'post',
  path: '/auth/password',
  tags: ['auth'],
  summary: 'Change your own password',
  description:
    'Needs the current password and an elevated session. Ends your other sessions, pending ones included, keeps this one, and revokes every live API token of yours. Allows one password change at a time per session and thirty requests per source in five minutes. Five wrong current passwords in fifteen minutes make this session wait (429); they never count towards the sign-in limits. The new password is 12 to 128 characters after Unicode NFKC normalization. A session that ended, or a password that changed, while the new one was being hashed answers 401.',
  auth: 'session',
  stepUp: true,
  request: { body: ChangePasswordRequestSchema },
  responses: {
    204: { description: 'The password was changed.', schema: z.undefined(), empty: true },
    429: AUTH_RATE_LIMITED,
  },
});

export const listUsersRoute = defineRoute({
  operationId: 'listUsers',
  method: 'get',
  path: '/users',
  tags: ['users'],
  summary: 'List the users',
  auth: 'any',
  permission: 'users:read',
  request: { query: UserListQuerySchema },
  responses: { 200: { description: 'One page of users.', schema: UserListSchema } },
});

export const createUserRoute = defineRoute({
  operationId: 'createUser',
  method: 'post',
  path: '/users',
  tags: ['users'],
  summary: 'Invite a user',
  description:
    'Creates the account without a password and returns an invitation. The token is shown once. A taken login name or e-mail address answers 409.',
  auth: 'session',
  permission: 'users:write',
  stepUp: true,
  request: { body: CreateUserRequestSchema },
  responses: { 201: { description: 'The user and the invitation.', schema: UserInvitationSchema } },
});

export const updateUserRoute = defineRoute({
  operationId: 'updateUser',
  method: 'patch',
  path: '/users/{id}',
  tags: ['users'],
  summary: 'Change a user',
  description:
    'Role, status, display name and e-mail address. Refused with 409 when it would leave the instance without an enrolled active owner (active, with a confirmed authenticator), or when you change your own role or status. Disabling a user ends their sessions and revokes their live API tokens for good (`tokens_revoked` in the audit record); enabling them again does not bring the tokens back.',
  auth: 'session',
  permission: 'users:write',
  stepUp: true,
  request: { params: UserIdParamsSchema, body: UpdateUserRequestSchema },
  responses: {
    200: { description: 'The user after the change.', schema: UserViewSchema },
    429: AUTH_TRANSACTION_BUSY,
  },
});

export const deleteUserRoute = defineRoute({
  operationId: 'deleteUser',
  method: 'delete',
  path: '/users/{id}',
  tags: ['users'],
  summary: 'Delete a disabled user',
  description:
    'Removes the account with its password, authenticator, recovery codes, sessions, tokens and open invitation. Cannot be undone. Only a disabled account can be deleted (409 otherwise), and never your own (409). What the account did stays in the audit log under the name it had.',
  auth: 'session',
  permission: 'users:write',
  stepUp: true,
  request: { params: UserIdParamsSchema },
  responses: { 204: { description: 'The user is gone.', schema: z.undefined(), empty: true } },
});

export const updatePreferencesRoute = defineRoute({
  operationId: 'updatePreferences',
  method: 'patch',
  path: '/auth/preferences',
  tags: ['auth'],
  summary: 'Change your own preferences',
  description:
    'The language the console uses for you after you sign in, on any browser. `null` goes back to following the browser.',
  auth: 'session',
  request: { body: UpdatePreferencesRequestSchema },
  responses: { 200: { description: 'You, after the change.', schema: UserSummarySchema } },
});

export const resetCredentialsRoute = defineRoute({
  operationId: 'resetCredentials',
  method: 'post',
  path: '/users/{id}/reset-credentials',
  tags: ['users'],
  summary: 'Reset the password and the authenticator of a user',
  description:
    'Deletes the password, the authenticator and the recovery codes, ends every session of the user at once, revokes their live API tokens, and returns a new invitation. The user cannot sign in until it is accepted. Refused with 409 when you reset your own account (change your password instead), or when it would leave the instance without an enrolled active owner (the host command `reset-credentials` is the way back in then).',
  auth: 'session',
  permission: 'users:write',
  stepUp: true,
  request: { params: UserIdParamsSchema },
  responses: {
    200: { description: 'The user and a new invitation.', schema: UserInvitationSchema },
    429: AUTH_TRANSACTION_BUSY,
  },
});

export const vaultStatusRoute = defineRoute({
  operationId: 'getVaultStatus',
  method: 'get',
  path: '/vault/status',
  tags: ['vault'],
  summary: 'Whether the vault exists and is open',
  description: 'Also the number of secrets. Works while the vault is sealed.',
  auth: 'any',
  permission: 'vault:read',
  responses: { 200: { description: 'The status.', schema: VaultStatusSchema } },
});

export const initializeVaultRoute = defineRoute({
  operationId: 'initializeVault',
  method: 'post',
  path: '/vault/initialize',
  tags: ['vault'],
  summary: 'Set the vault up',
  description:
    'Once. Makes the key, wraps it under the passphrase and under a recovery key, and leaves the vault open. The recovery key is in the answer and nowhere else: it is the only way back in when the passphrase is lost. Answers 409 when a vault exists.',
  auth: 'session',
  permission: 'vault:manage',
  stepUp: true,
  request: { body: InitializeVaultRequestSchema },
  responses: {
    201: { description: 'The vault and its recovery key.', schema: VaultInitializedSchema },
  },
});

export const unsealVaultRoute = defineRoute({
  operationId: 'unsealVault',
  method: 'post',
  path: '/vault/unseal',
  tags: ['vault'],
  summary: 'Open the vault with the passphrase or the recovery key',
  description:
    'A wrong passphrase or key answers 401 and is recorded; ten failures in fifteen minutes answer 429 for everyone.',
  auth: 'session',
  permission: 'vault:manage',
  stepUp: true,
  request: { body: UnsealVaultRequestSchema },
  responses: { 200: { description: 'The vault is open.', schema: VaultStatusSchema } },
});

export const sealVaultRoute = defineRoute({
  operationId: 'sealVault',
  method: 'post',
  path: '/vault/seal',
  tags: ['vault'],
  summary: 'Close the vault',
  description:
    'Wipes the key from memory. Nothing that needs a secret works until it is opened again.',
  auth: 'session',
  permission: 'vault:manage',
  stepUp: true,
  responses: { 200: { description: 'The vault is sealed.', schema: VaultStatusSchema } },
});

export const listSecretsRoute = defineRoute({
  operationId: 'listSecrets',
  method: 'get',
  path: '/secrets',
  tags: ['vault'],
  summary: 'List the secrets, without their values',
  description:
    'Works while the vault is sealed: names, types and dates are not secret. `expired` and `expiresInDays` are worked out by the server clock.',
  auth: 'any',
  permission: 'vault:read',
  responses: { 200: { description: 'The secrets.', schema: SecretListSchema } },
});

export const createSecretRoute = defineRoute({
  operationId: 'createSecret',
  method: 'post',
  path: '/secrets',
  tags: ['vault'],
  summary: 'Store a secret',
  description:
    'The vault must be open (423 `vault_sealed` otherwise). The value is encrypted with a key of its own and is write-only from now on. A taken name answers 409.',
  auth: 'session',
  permission: 'vault:manage',
  stepUp: true,
  request: { body: CreateSecretRequestSchema },
  responses: { 201: { description: 'The secret, without its value.', schema: SecretViewSchema } },
});

export const updateSecretRoute = defineRoute({
  operationId: 'updateSecret',
  method: 'patch',
  path: '/secrets/{id}',
  tags: ['vault'],
  summary: 'Rename a secret, change its details or replace its value',
  description:
    'A new `value` needs the vault open and moves the version forward; the old value is not kept. Renaming and the details work while sealed. Setting a later `expiresAt` renews an expired secret; setting `null` removes the expiry.',
  auth: 'session',
  permission: 'vault:manage',
  stepUp: true,
  request: { params: SecretIdParamsSchema, body: UpdateSecretRequestSchema },
  responses: { 200: { description: 'The secret after the change.', schema: SecretViewSchema } },
});

export const deleteSecretRoute = defineRoute({
  operationId: 'deleteSecret',
  method: 'delete',
  path: '/secrets/{id}',
  tags: ['vault'],
  summary: 'Delete a secret',
  description:
    'Works while the vault is sealed. Cannot be undone. A secret that a server uses for its login or for sudo cannot be deleted: 409, naming the servers.',
  auth: 'session',
  permission: 'vault:manage',
  stepUp: true,
  request: { params: SecretIdParamsSchema },
  responses: { 204: { description: 'The secret is gone.', schema: z.undefined(), empty: true } },
});

export const revealSecretRoute = defineRoute({
  operationId: 'revealSecret',
  method: 'post',
  path: '/secrets/{id}/reveal',
  tags: ['vault'],
  summary: 'Show the value of a secret',
  description:
    'The only way a value leaves the vault. Needs the vault open, the reveal permission and a fresh second factor, and is recorded before the value is sent. An expired secret can still be revealed (to read it and rotate it); the answer says `expired: true`.',
  auth: 'session',
  permission: 'vault:reveal',
  stepUp: true,
  request: { params: SecretIdParamsSchema },
  responses: { 200: { description: 'The value.', schema: RevealedSecretSchema } },
});

export const changeVaultPassphraseRoute = defineRoute({
  operationId: 'changeVaultPassphrase',
  method: 'post',
  path: '/vault/passphrase',
  tags: ['vault'],
  summary: 'Change the passphrase of the vault',
  description:
    'Needs the current passphrase. The key that encrypts the secrets does not change, only the way the passphrase wraps it: nothing is re-encrypted, the recovery key stays valid, and the new passphrase is hardened with the current cost settings. Works while the vault is sealed. A wrong current passphrase answers 401 and counts towards the unseal limit.',
  auth: 'session',
  permission: 'vault:manage',
  stepUp: true,
  request: { body: ChangeVaultPassphraseRequestSchema },
  responses: { 200: { description: 'The vault.', schema: VaultStatusSchema } },
});

export const rotateRecoveryKeyRoute = defineRoute({
  operationId: 'rotateRecoveryKey',
  method: 'post',
  path: '/vault/recovery-key/rotate',
  tags: ['vault'],
  summary: 'Issue a new recovery key',
  description:
    'Needs the passphrase. The old recovery key stops working at once; the new one is in the answer and nowhere else, so keep it away from this server. Nothing is re-encrypted.',
  auth: 'session',
  permission: 'vault:manage',
  stepUp: true,
  request: { body: ConfirmPassphraseRequestSchema },
  responses: { 200: { description: 'The new recovery key.', schema: VaultInitializedSchema } },
});

export const rotateKekRoute = defineRoute({
  operationId: 'rotateKek',
  method: 'post',
  path: '/vault/rotate-kek',
  tags: ['vault'],
  summary: 'Replace the key that wraps every data key',
  description:
    'Needs the vault open and the passphrase. A new key-encryption key wraps every data key (the values are not re-encrypted), the key version moves forward, and a new recovery key is issued because the old one opened the old key. The database changes atomically. If the core cannot confirm the result of the commit, it seals the vault; unlock it with the passphrase and issue a new recovery key.',
  auth: 'session',
  permission: 'vault:manage',
  stepUp: true,
  request: { body: ConfirmPassphraseRequestSchema },
  responses: {
    200: { description: 'The new recovery key and the vault.', schema: VaultInitializedSchema },
    503: { ...ERROR, description: 'The core could not confirm whether the rotation committed.' },
  },
});

export const rotateDataKeysRoute = defineRoute({
  operationId: 'rotateDataKeys',
  method: 'post',
  path: '/vault/rotate-data-keys',
  tags: ['vault'],
  summary: 'Encrypt every secret under a fresh data key',
  description:
    'Needs the vault open. Every current value is decrypted in memory and encrypted again under a new data key wrapped by the current key. Versions and values do not change. All or nothing.',
  auth: 'session',
  permission: 'vault:manage',
  stepUp: true,
  responses: {
    200: { description: 'How many secrets were re-encrypted.', schema: VaultRotatedSchema },
  },
});

export const rolesRoute = defineRoute({
  operationId: 'getRoles',
  method: 'get',
  path: '/roles',
  tags: ['roles'],
  summary: 'The roles and the permission catalogue',
  description:
    'The built-in roles with the permissions each holds, and every permission with its meaning.',
  auth: 'any',
  permission: 'roles:read',
  responses: { 200: { description: 'The catalogue.', schema: RoleCatalogSchema } },
});

export const listAuditRoute = defineRoute({
  operationId: 'listAudit',
  method: 'get',
  path: '/audit',
  tags: ['audit'],
  summary: 'Read the audit log',
  description:
    'Newest first. Page back with `cursor`, or by page number with `offset`; `total` counts what the filters match. Filters combine.',
  auth: 'any',
  permission: 'audit:read',
  request: { query: AuditQuerySchema },
  responses: { 200: { description: 'One page of events.', schema: AuditPageSchema } },
});

export const verifyAuditChainRoute = defineRoute({
  operationId: 'verifyAuditChain',
  method: 'post',
  path: '/audit/verify-chain',
  tags: ['audit'],
  summary: 'Verify the integrity of the audit chain',
  description:
    'Reads the whole log and checks the numbering, every link and every hash. The run is itself recorded. A broken chain is a normal answer (`ok: false`), not an error.',
  auth: 'any',
  permission: 'audit:verify',
  responses: { 200: { description: 'The result.', schema: ChainVerificationSchema } },
});

export const listMySessionsRoute = defineRoute({
  operationId: 'listMySessions',
  method: 'get',
  path: '/auth/sessions',
  tags: ['sessions'],
  summary: 'The signed-in sessions of your account',
  description: 'Every active session of the caller, the current one marked.',
  auth: 'session',
  responses: { 200: { description: 'Your sessions.', schema: SessionListSchema } },
});

export const revokeMySessionRoute = defineRoute({
  operationId: 'revokeMySession',
  method: 'delete',
  path: '/auth/sessions/{id}',
  tags: ['sessions'],
  summary: 'End one of your sessions',
  description:
    'Ends another session of your own account at once. The session you are using cannot be ended here (409): sign out instead. A session that is not yours is reported as not found. A caller session that ended or changed epoch answers 401.',
  auth: 'session',
  request: { params: SessionIdParamsSchema },
  responses: {
    204: { description: 'The session is gone.', schema: z.undefined(), empty: true },
    429: AUTH_TRANSACTION_BUSY,
  },
});

export const revokeOtherSessionsRoute = defineRoute({
  operationId: 'revokeOtherSessions',
  method: 'post',
  path: '/auth/sessions/revoke-others',
  tags: ['sessions'],
  summary: 'End all your other sessions',
  description:
    'Keeps the session you are using and ends every other session of your account, pending ones included. A sign-in that is still under way cannot leave a session behind either: the credential epoch moves on even when there is nothing to end, and the change is recorded with its count, also zero.',
  auth: 'session',
  responses: {
    200: { description: 'How many were ended.', schema: SessionsRevokedSchema },
    429: AUTH_TRANSACTION_BUSY,
  },
});

export const listSessionsRoute = defineRoute({
  operationId: 'listSessions',
  method: 'get',
  path: '/sessions',
  tags: ['sessions'],
  summary: 'The signed-in sessions of every user',
  description: 'Active sessions, most recently used first. Filter by user with `userId`.',
  auth: 'any',
  permission: 'sessions:read',
  request: { query: SessionListQuerySchema },
  responses: { 200: { description: 'The sessions.', schema: SessionListSchema } },
});

export const revokeSessionRoute = defineRoute({
  operationId: 'revokeSession',
  method: 'delete',
  path: '/sessions/{id}',
  tags: ['sessions'],
  summary: 'End a session of any user',
  description:
    'Ends the session at once and records it. The session you are using cannot be ended here (409). The caller session and its permission and elevation are rechecked in the transaction.',
  auth: 'session',
  permission: 'sessions:revoke',
  stepUp: true,
  request: { params: SessionIdParamsSchema },
  responses: {
    204: { description: 'The session is gone.', schema: z.undefined(), empty: true },
    429: AUTH_TRANSACTION_BUSY,
  },
});

export const revokeUserSessionsRoute = defineRoute({
  operationId: 'revokeUserSessions',
  method: 'post',
  path: '/users/{id}/sessions/revoke',
  tags: ['sessions'],
  summary: 'End every session of a user',
  description:
    'Ends all sessions of the user at once, including pending ones. It advances the credential epoch even when the count is zero. The caller session and its permission and elevation are rechecked in the transaction. Refused with 409 for your own account (use "end all other sessions").',
  auth: 'session',
  permission: 'sessions:revoke',
  stepUp: true,
  request: { params: UserIdParamsSchema },
  responses: {
    200: { description: 'How many were ended.', schema: SessionsRevokedSchema },
    429: AUTH_TRANSACTION_BUSY,
  },
});

export const exportAuditRoute = defineRoute({
  operationId: 'exportAudit',
  method: 'get',
  path: '/audit/export',
  tags: ['audit'],
  summary: 'Export the audit log for checking outside the database',
  description:
    'Pages of events, oldest first, with every field their hashes cover, so that a copy can be verified without this server (`node dist/admin.js audit-verify <file>`). Each page is recorded, so the log grows while it is exported: continue with `from=<nextFrom>&through=<head.seq of the first page>` and the export ends exactly at the head the first page saw (without `through` a page reads up to the current head). A `through` that is not in the log answers 400. Needs a fresh second factor: a copy of the whole log is a lot to hand over.',
  auth: 'session',
  permission: 'audit:export',
  stepUp: true,
  request: { query: AuditExportQuerySchema },
  responses: { 200: { description: 'One page of the export.', schema: AuditExportSchema } },
});

export const createAuditCheckpointRoute = defineRoute({
  operationId: 'createAuditCheckpoint',
  method: 'post',
  path: '/audit/checkpoints',
  tags: ['audit'],
  summary: 'Note the head of the audit chain in a form that cannot be made up in the database',
  description:
    'Returns the last event with a signature made with a key that is not in the database. Keep the text somewhere else (a ticket, a vault of your own, a cron job). Later, a check against it proves that nothing up to that event was changed, and that no tail was cut off.',
  auth: 'any',
  permission: 'audit:verify',
  responses: { 200: { description: 'The checkpoint.', schema: AuditCheckpointSchema } },
});

export const verifyAuditCheckpointRoute = defineRoute({
  operationId: 'verifyAuditCheckpoint',
  method: 'post',
  path: '/audit/checkpoints/verify',
  tags: ['audit'],
  summary: 'Check the log against a checkpoint',
  description:
    'Checks the signature, finds the event, compares its hash and checks the chain up to it. A failed check is a normal answer (`ok: false` with the reason). The check is recorded.',
  auth: 'any',
  permission: 'audit:verify',
  request: { body: VerifyAuditCheckpointRequestSchema },
  responses: {
    200: { description: 'The result.', schema: AuditCheckpointVerificationSchema },
  },
});

export const listMyTokensRoute = defineRoute({
  operationId: 'listMyTokens',
  method: 'get',
  path: '/auth/tokens',
  tags: ['tokens'],
  summary: 'Your API tokens',
  description:
    'The tokens issued in your name, active, expired and revoked ones, never their values.',
  auth: 'session',
  responses: { 200: { description: 'Your tokens.', schema: TokenListSchema } },
});

export const revokeMyTokenRoute = defineRoute({
  operationId: 'revokeMyToken',
  method: 'delete',
  path: '/auth/tokens/{id}',
  tags: ['tokens'],
  summary: 'Revoke one of your tokens',
  description:
    'Stops the token at once. Revoking a token that is already revoked succeeds. A token of someone else is reported as not found. A caller session that ended or changed epoch answers 401.',
  auth: 'session',
  request: { params: TokenIdParamsSchema },
  responses: {
    204: { description: 'The token is revoked.', schema: z.undefined(), empty: true },
    429: AUTH_TRANSACTION_BUSY,
  },
});

export const createTokenRoute = defineRoute({
  operationId: 'createToken',
  method: 'post',
  path: '/tokens',
  tags: ['tokens'],
  summary: 'Create an API token in your own name',
  description:
    'The token carries a subset of your permissions (never one that needs a fresh second factor), expires after at most a year, and may be limited to addresses. The value is in the answer and nowhere else: it is not stored and cannot be shown again. The session, its elevation and your role are checked again when the token is written: a session that ended meanwhile answers 401, an elevation that ran out 403 `step_up_required`, a role without `tokens:create` 403. More than 20 live tokens answer 409 `conflict`, also when two requests race for the last place. A credential reset, a password change and disabling the account revoke every live token of the user.',
  auth: 'session',
  permission: 'tokens:create',
  stepUp: true,
  request: { body: CreateTokenRequestSchema },
  responses: {
    201: { description: 'The token and its record.', schema: CreatedTokenSchema },
    429: AUTH_TRANSACTION_BUSY,
  },
});

export const listTokensRoute = defineRoute({
  operationId: 'listTokens',
  method: 'get',
  path: '/tokens',
  tags: ['tokens'],
  summary: 'The API tokens of every user',
  description: 'Newest first. Filter by user with `userId`. Never the values.',
  auth: 'any',
  permission: 'tokens:read',
  request: { query: TokenListQuerySchema },
  responses: { 200: { description: 'The tokens.', schema: TokenListSchema } },
});

export const revokeTokenRoute = defineRoute({
  operationId: 'revokeToken',
  method: 'delete',
  path: '/tokens/{id}',
  tags: ['tokens'],
  summary: 'Revoke the token of any user',
  description:
    'Stops the token at once and records it. The caller session and its permission and elevation are rechecked in the transaction.',
  auth: 'session',
  permission: 'tokens:revoke',
  stepUp: true,
  request: { params: TokenIdParamsSchema },
  responses: {
    204: { description: 'The token is revoked.', schema: z.undefined(), empty: true },
    429: AUTH_TRANSACTION_BUSY,
  },
});

export const listPluginsRoute = defineRoute({
  operationId: 'listPlugins',
  method: 'get',
  path: '/plugins',
  tags: ['plugins'],
  summary: 'The plugins of this instance',
  description:
    'Reads the plugin directories on every call and says, for each plugin, what its files declare, what it asks for, and whether an administrator approved exactly that. A plugin that was enabled and whose files changed, went missing or became invalid is switched off here and the change is recorded.',
  auth: 'any',
  permission: 'plugins:read',
  responses: { 200: { description: 'The plugins.', schema: PluginListSchema } },
});

export const enablePluginRoute = defineRoute({
  operationId: 'enablePlugin',
  method: 'post',
  path: '/plugins/{id}/enable',
  tags: ['plugins'],
  summary: 'Enable a plugin and approve what it asks for',
  description:
    'Approves the plugin as it is now: the digest of its files and the permissions of its manifest. Only a usable plugin with the displayed digest can be enabled. Approval also requires `vault:reveal` when a field in the current schema already contains a secret binding.',
  auth: 'session',
  permission: 'plugins:manage',
  stepUp: true,
  request: { params: PluginIdParamsSchema, body: EnablePluginRequestSchema },
  responses: { 200: { description: 'The plugin, now enabled.', schema: PluginViewSchema } },
});

export const disablePluginRoute = defineRoute({
  operationId: 'disablePlugin',
  method: 'post',
  path: '/plugins/{id}/disable',
  tags: ['plugins'],
  summary: 'Disable a plugin',
  description:
    'Switches the plugin off at once. The approval stays on record; enabling again needs a new approval of what the files are then. Disabling a plugin that is not enabled succeeds and changes nothing.',
  auth: 'session',
  permission: 'plugins:manage',
  stepUp: true,
  request: { params: PluginIdParamsSchema },
  responses: { 200: { description: 'The plugin, now disabled.', schema: PluginViewSchema } },
});

export const checkPluginRoute = defineRoute({
  operationId: 'checkPlugin',
  method: 'post',
  path: '/plugins/{id}/check',
  tags: ['plugins'],
  summary: 'Load an enabled plugin in its restricted process',
  description:
    'Starts the plugin in a process of its own (no network, no child processes, only its own directory readable, a heap limit) and loads its modules; the answer says what loaded and which methods each module offers, or why it did not. The files are verified against the approval first: a plugin that is not what was approved is switched off instead. The process stays up until it is idle for a while, switched off, or changed.',
  auth: 'session',
  permission: 'plugins:manage',
  stepUp: true,
  request: { params: PluginIdParamsSchema },
  responses: { 200: { description: 'The plugin and its runtime.', schema: PluginViewSchema } },
});

export const getPluginConfigRoute = defineRoute({
  operationId: 'getPluginConfig',
  method: 'get',
  path: '/plugins/{id}/config',
  tags: ['plugins'],
  summary: 'The settings of a plugin',
  description:
    'The form the plugin declares (its `config.schema`) and what is set now. A secret field holds the id of a vault secret, never the secret.',
  auth: 'any',
  permission: 'plugins:read',
  request: { params: PluginIdParamsSchema },
  responses: { 200: { description: 'The settings.', schema: PluginConfigViewSchema } },
});

export const updatePluginConfigRoute = defineRoute({
  operationId: 'updatePluginConfig',
  method: 'put',
  path: '/plugins/{id}/config',
  tags: ['plugins'],
  summary: 'Change the settings of a plugin',
  description:
    'Replaces the settings. A secret field must name an existing vault secret of the right kind. Adding or replacing a secret binding also requires `vault:reveal`. Changed field names and newly bound secret IDs are audited, never secret values.',
  auth: 'session',
  permission: 'plugins:manage',
  stepUp: true,
  request: { params: PluginIdParamsSchema, body: UpdatePluginConfigRequestSchema },
  responses: { 200: { description: 'The settings as stored.', schema: PluginConfigViewSchema } },
});

export const getPluginSidecarRoute = defineRoute({
  operationId: 'getPluginSidecar',
  method: 'get',
  path: '/plugins/{id}/sidecar',
  tags: ['plugins'],
  summary: 'The compose fragment that runs the container of a plugin',
  description:
    'For an enabled sidecar: a Docker Compose file with a token bound to the current approval. Keeping or exporting a token that can read bound secrets requires the same care as a secret; export also requires `vault:reveal` when secrets are approved. Export a new fragment after reapproval. Swellwright never starts a container itself.',
  auth: 'session',
  permission: 'plugins:manage',
  stepUp: true,
  request: { params: PluginIdParamsSchema },
  responses: { 200: { description: 'The fragment.', schema: PluginSidecarFragmentSchema } },
});

export const pluginGatewayRoute = defineRoute({
  operationId: 'pluginGateway',
  method: 'post',
  path: '/plugins/{id}/gateway',
  tags: ['plugin-gateway'],
  summary: 'What a sidecar asks of the core',
  description:
    "Called by a plugin's container, not by people. The core checks `Authorization: Bearer <token>` against the current approval before serving each request; file verification can be reused briefly. Previously verified tokens can use reserved approval-check capacity, but initial checks and saturated capacity can still yield 429. Authenticated requests are limited to 120 per minute per plugin per API process. The core serves approved outbound requests, bound secrets, and the plugin's own storage. Each successful gateway secret delivery requires an audit record. The result is 200 with `ok`; an invalid token, disabled plugin or failed file verification yields 401, and throttling yields 429.",
  auth: 'none',
  handlerAuth: 'sidecar',
  request: { params: PluginIdParamsSchema, body: PluginGatewayRequestSchema },
  responses: {
    200: { description: 'The result or the refusal.', schema: PluginGatewayReplySchema },
    401: { ...ERROR, description: 'The sidecar could not authenticate.' },
    429: { ...ERROR, description: 'The gateway is busy or too many tokens were refused.' },
  },
});

export const listServersRoute = defineRoute({
  operationId: 'listServers',
  method: 'get',
  path: '/servers',
  tags: ['servers'],
  summary: 'List the servers',
  description:
    'The inventory, ordered by name, each server with how many host keys are pinned, how many access entries it has and a summary of its facts. The filters combine.',
  auth: 'any',
  permission: 'servers:read',
  request: { query: ServerListQuerySchema },
  responses: { 200: { description: 'The servers.', schema: ServerListSchema } },
});

export const createServerRoute = defineRoute({
  operationId: 'createServer',
  method: 'post',
  path: '/servers',
  tags: ['servers'],
  summary: 'Add a server',
  description: 'A taken name answers 409. The server starts as a draft unless a state is given.',
  auth: 'any',
  permission: 'servers:write',
  request: { body: CreateServerRequestSchema },
  responses: { 201: { description: 'The server.', schema: ServerViewSchema } },
});

export const getServerRoute = defineRoute({
  operationId: 'getServer',
  method: 'get',
  path: '/servers/{id}',
  tags: ['servers'],
  summary: 'One server in full',
  description:
    'With its pinned host keys, its access entries (the names of the secrets, never their values) and its facts.',
  auth: 'any',
  permission: 'servers:read',
  request: { params: ServerIdParamsSchema },
  responses: { 200: { description: 'The server.', schema: ServerViewSchema } },
});

export const updateServerRoute = defineRoute({
  operationId: 'updateServer',
  method: 'patch',
  path: '/servers/{id}',
  tags: ['servers'],
  summary: 'Change a server',
  description:
    'Any field, including the state: the five states may follow one another freely, and the audit record keeps the old and the new one. A taken name answers 409. A new address or SSH port is a new destination (ADR 0051): the pinned host keys are removed, the results of earlier checks and the collected facts are cleared, `sshDestinationRevision` moves forward, and no stored secret is sent to the server until its key is pinned again and a person who manages secrets approves the secrets again. The access entries stay.',
  auth: 'any',
  permission: 'servers:write',
  request: { params: ServerIdParamsSchema, body: UpdateServerRequestSchema },
  responses: { 200: { description: 'The server after the change.', schema: ServerViewSchema } },
});

export const deleteServerRoute = defineRoute({
  operationId: 'deleteServer',
  method: 'delete',
  path: '/servers/{id}',
  tags: ['servers'],
  summary: 'Delete a server',
  description:
    'Only a draft or a retired server; any other state answers 409. Its host keys, access entries and facts go with it; the vault secrets stay.',
  auth: 'any',
  permission: 'servers:write',
  request: { params: ServerIdParamsSchema },
  responses: { 204: { description: 'The server is gone.', schema: z.undefined(), empty: true } },
});

export const pinHostKeyRoute = defineRoute({
  operationId: 'pinHostKey',
  method: 'post',
  path: '/servers/{id}/host-keys',
  tags: ['servers'],
  summary: 'Pin a host key by hand',
  description:
    'Pins a fingerprint the person checked (for example from the provider console). Idempotent: pinning the same fingerprint again changes nothing and answers 200 with the key that is there; a new key answers 201, moves `sshDestinationRevision` forward and asks for the approvals of the stored secrets again (ADR 0051). 409 `destination_changed` when `expectedRevision` is given and is not the current one.',
  auth: 'any',
  permission: 'servers:write',
  request: { params: ServerIdParamsSchema, body: PinHostKeyRequestSchema },
  responses: {
    200: { description: 'That fingerprint was already pinned.', schema: ServerHostKeySchema },
    201: { description: 'The key is pinned.', schema: ServerHostKeySchema },
  },
});

export const revokeHostKeyRoute = defineRoute({
  operationId: 'revokeHostKey',
  method: 'delete',
  path: '/servers/{id}/host-keys/{keyId}',
  tags: ['servers'],
  summary: 'Revoke a pinned host key',
  description:
    'For a server that was reinstalled: the old key must stop being trusted. Nothing connects to a server whose keys are all revoked until a new one is pinned. Moves `sshDestinationRevision` forward: the approvals of the stored secrets are asked for again (ADR 0051).',
  auth: 'any',
  permission: 'servers:write',
  request: { params: HostKeyParamsSchema },
  responses: { 204: { description: 'The key is revoked.', schema: z.undefined(), empty: true } },
});

export const addAccessRoute = defineRoute({
  operationId: 'addServerAccess',
  method: 'post',
  path: '/servers/{id}/access',
  tags: ['servers'],
  summary: 'Add a way to log in',
  description:
    'The entry names vault secrets and holds no value. A password entry needs a secret of kind `ssh_password`, a key entry one of kind `ssh_key`, and the sudo secret one of kind `ssh_password`; anything else answers 400, as does a secret that does not exist. A server has at most five entries (409 beyond that). A secret in use cannot be deleted from the vault. Naming a secret does not send it anywhere: a person who manages secrets approves it for the server first (`loginDestinationStatus`, ADR 0051).',
  auth: 'any',
  permission: 'servers:write',
  request: { params: ServerIdParamsSchema, body: AddAccessRequestSchema },
  responses: { 201: { description: 'The entry.', schema: ServerAccessSchema } },
});

export const updateAccessRoute = defineRoute({
  operationId: 'updateServerAccess',
  method: 'patch',
  path: '/servers/{id}/access/{accessId}',
  tags: ['servers'],
  summary: 'Change a way to log in',
  description:
    'The same rules as when adding: the result must be consistent. Changing the username, authentication method, login secret reference or sudo secret reference invalidates bindings to this entry for existing command targets and user artifact copies. Changing only priority does not.',
  auth: 'any',
  permission: 'servers:write',
  request: { params: AccessParamsSchema, body: UpdateAccessRequestSchema },
  responses: { 200: { description: 'The entry after the change.', schema: ServerAccessSchema } },
});

export const removeAccessRoute = defineRoute({
  operationId: 'removeServerAccess',
  method: 'delete',
  path: '/servers/{id}/access/{accessId}',
  tags: ['servers'],
  summary: 'Remove a way to log in',
  description: 'The secrets it named stay in the vault.',
  auth: 'any',
  permission: 'servers:write',
  request: { params: AccessParamsSchema },
  responses: { 204: { description: 'The entry is gone.', schema: z.undefined(), empty: true } },
});

const SSH_ERRORS =
  'Errors: 404 (no such server or entry), 409 `host_key_not_pinned` (nothing is pinned yet), `host_key_mismatch` (the server shows another key than the pinned one: `details` has `expected` and `actual`), `address_not_allowed` (the outbound policy refuses the address), `secret_expired` (a secret the access entry names has expired: nothing was sent with it; `details` has `secretId` and `secretName`; renew its expiry or replace the secret), `secret_destination_unapproved` (nobody who manages secrets approved sending this secret to the server as it is now: nothing was sent; `details` has `secretId`, `purpose` and `reason`), `destination_changed` (the address, port or pinned keys changed while the operation was prepared: nothing was sent), 423 `vault_sealed`, 429 `rate_limited`.';

export const scanHostKeyRoute = defineRoute({
  operationId: 'scanHostKey',
  method: 'post',
  path: '/servers/{id}/host-keys/scan',
  tags: ['servers'],
  summary: 'Read the host key the server shows',
  description: `Connects to the server and reads its SSH host key without sending any credential, then compares it with the pinned ones. Nothing is stored (only an audit note): the person checks the fingerprint against another source and then calls \`accept\`. \`differs\` means keys are pinned and this one is not among them: expected after the operating system was reinstalled, a sign of somebody in the middle otherwise. It sends no credential, but it makes the API open a connection to the server, so it needs the same role (\`servers:write\`) as the other SSH operations; a role that may only read never causes a connection. Errors: 404, 409 \`address_not_allowed\`, 429 \`rate_limited\`, 502 \`ssh_connect_failed\`, 504 \`ssh_timeout\`.`,
  auth: 'any',
  permission: 'servers:write',
  request: { params: ServerIdParamsSchema },
  responses: { 200: { description: 'The key the server shows.', schema: HostKeyScanSchema } },
});

export const acceptHostKeyRoute = defineRoute({
  operationId: 'acceptHostKey',
  method: 'post',
  path: '/servers/{id}/host-keys/accept',
  tags: ['servers'],
  summary: 'Pin the host key the person confirmed',
  description:
    'Reads the key again and pins it only when it is exactly the fingerprint the person confirmed (otherwise 409 `host_key_mismatch`, nothing stored), with the source `scan`. Pinning a key that is pinned already changes nothing and answers 200. When other keys are pinned, a different key needs `replace: true`, which revokes them in the same step (the operating system was reinstalled); without it: 409 `host_key_replace_required`. Both the pin and the revocations are audit records. A new key moves `sshDestinationRevision` forward and asks for the approvals of the stored secrets again (ADR 0051); 409 `destination_changed` when `expectedRevision` is given and is not the current one (the address, port or keys changed after the scan). Other errors: 404, 409 `address_not_allowed`, 429, 502 `ssh_connect_failed`, 504 `ssh_timeout`.',
  auth: 'any',
  permission: 'servers:write',
  request: { params: ServerIdParamsSchema, body: AcceptHostKeyRequestSchema },
  responses: {
    200: { description: 'That key was pinned already.', schema: HostKeyAcceptedSchema },
    201: { description: 'The key is pinned.', schema: HostKeyAcceptedSchema },
  },
});

export const verifyAccessRoute = defineRoute({
  operationId: 'verifyServerAccess',
  method: 'post',
  path: '/servers/{id}/access/{accessId}/verify',
  tags: ['servers'],
  summary: 'Try an access entry',
  description: `Logs in with that entry (the host key must be pinned and is checked before any credential is sent) and runs read-only probes: \`id -un\`, \`id -u\` and a sudo check (with the stored sudo secret on standard input when there is one, otherwise \`sudo -n\`). A login that does not work is a result: 200 with \`ok: false\` and the code and message. The time and outcome are kept only while the SSH destination and access binding still match. A result for a superseded binding is not stored on the entry (409 \`destination_changed\`). ${SSH_ERRORS}`,
  auth: 'any',
  permission: 'servers:write',
  request: { params: AccessParamsSchema },
  responses: { 200: { description: 'The result of the check.', schema: AccessVerificationSchema } },
});

export const refreshFactsRoute = defineRoute({
  operationId: 'refreshServerFacts',
  method: 'post',
  path: '/servers/{id}/facts/refresh',
  tags: ['servers'],
  summary: 'Collect the facts of a server',
  description: `Runs a fixed, read-only script over SSH (as root, or through sudo when the login is not root and sudo works, or as the login), parses its output strictly and stores the result; a malformed part becomes a warning and the rest is kept. Access entries are tried by priority until one logs in. One refresh per server runs at a time: a second request joins it. ${SSH_ERRORS} Also 409 \`no_access_entry\`, 502 \`ssh_connect_failed\`, \`ssh_auth_failed\`, \`ssh_key_invalid\`, \`ssh_failed\`, \`facts_unreadable\`, 504 \`ssh_timeout\`.`,
  auth: 'any',
  permission: 'servers:write',
  request: { params: ServerIdParamsSchema },
  responses: { 200: { description: 'The new facts.', schema: ServerFactsRecordSchema } },
});

export const getFactsRoute = defineRoute({
  operationId: 'getServerFacts',
  method: 'get',
  path: '/servers/{id}/facts',
  tags: ['servers'],
  summary: 'The facts collected last',
  description:
    'What the last refresh found, with when, what collected it and the hash of the script. 404 until facts were collected. Reading never connects to the server.',
  auth: 'any',
  permission: 'servers:read',
  request: { params: ServerIdParamsSchema },
  responses: { 200: { description: 'The facts.', schema: ServerFactsRecordSchema } },
});

export const listSecretDestinationsRoute = defineRoute({
  operationId: 'listServerSecretDestinations',
  method: 'get',
  path: '/servers/{id}/secret-destinations',
  tags: ['servers'],
  summary: 'Where stored secrets may be sent on this server',
  description:
    'The secrets the access entries name, each with whether it may be sent to the server as it is now (ADR 0051), and the approvals that exist, current or stale, with the address, the port, the pinned host keys and the revision they describe. Never a value.',
  auth: 'any',
  permission: 'servers:read',
  request: { params: ServerIdParamsSchema },
  responses: {
    200: { description: 'The approvals.', schema: ServerSecretDestinationListSchema },
  },
});

export const approveSecretDestinationRoute = defineRoute({
  operationId: 'approveServerSecretDestination',
  method: 'put',
  path: '/servers/{id}/secret-destinations/{secretId}/{purpose}',
  tags: ['servers'],
  summary: 'Approve sending a stored secret to this server',
  description:
    'Allows Swellwright to send the secret to the server as it is now: its address, SSH port and pinned host keys, named by `expectedRevision`. The approval ends when any of them changes. Purpose `ssh`: the secret must be of kind `ssh_password` or `ssh_key`. Needs a pinned host key (409 `host_key_not_pinned`). Nothing is decrypted and the vault may be sealed. Approving again for the same revision changes nothing. Recorded as `secret.destination.granted`. Errors: 404 (no such server or secret), 400 (a secret of another kind), 409 `destination_changed`.',
  auth: 'session',
  permission: 'vault:manage',
  stepUp: true,
  request: { params: SecretDestinationParamsSchema, body: ApproveSecretDestinationRequestSchema },
  responses: { 200: { description: 'The approval.', schema: ServerSecretDestinationSchema } },
});

export const revokeSecretDestinationRoute = defineRoute({
  operationId: 'revokeServerSecretDestination',
  method: 'delete',
  path: '/servers/{id}/secret-destinations/{secretId}/{purpose}',
  tags: ['servers'],
  summary: 'Withdraw an approval',
  description:
    'Withdrawal blocks new admissions; it does not cancel an operation already admitted or stop a detached process. `expectedRevision` names the approval that was shown, current or stale; an approval given meanwhile for another revision is kept (409 `destination_changed`). 204 also when there is no approval. Recorded as `secret.destination.revoked`.',
  auth: 'session',
  permission: 'vault:manage',
  stepUp: true,
  request: { params: SecretDestinationParamsSchema, query: RevokeSecretDestinationQuerySchema },
  responses: {
    204: { description: 'There is no approval now.', schema: z.undefined(), empty: true },
  },
});

// ---- Enrolling a clean server: the key, then one read-only look (ADR 0060) ----

const ENROLLMENT_ERRORS =
  'Errors: 404 (no such server or access entry), 409 `destination_changed` (the address, port or pinned keys moved on: nothing was sent), `host_key_not_pinned`, `host_key_mismatch` (the server shows another key than the confirmed one: nothing was sent; a changed key is replaced through `confirm-host-key` with `replace`, never by this check), `enrollment_host_key_unconfirmed` (no person confirmed the pinned key for this revision), `enrollment_access_unsupported` (the entry is not a `root` login with a password), `enrollment_deadline` (the time of the check ran out before a connection was made: nothing was sent), `secret_destination_unapproved` and `secret_expired` (ADR 0051: nothing was sent), `address_not_allowed`, 423 `vault_sealed`, 429 `rate_limited`.';

export const getEnrollmentRoute = defineRoute({
  operationId: 'getServerEnrollment',
  method: 'get',
  path: '/servers/{id}/enrollment',
  tags: ['servers'],
  summary: 'Where the enrollment of a server stands',
  description:
    'The confirmation of the host key for the destination as it is now, the access entries that the check can use, the newest attempt and the newest report. Reading never connects to the server.',
  auth: 'any',
  permission: 'servers:read',
  request: { params: ServerIdParamsSchema },
  responses: { 200: { description: 'The state.', schema: EnrollmentStateSchema } },
});

export const confirmHostKeyRoute = defineRoute({
  operationId: 'confirmServerHostKey',
  method: 'post',
  path: '/servers/{id}/enrollment/confirm-host-key',
  tags: ['servers'],
  summary: 'A person confirms the host key of a new server',
  description: `Records that this person, in a signed-in session, saw this fingerprint for this server at this revision and confirms it. An API token can never do it. The server is asked again and must show exactly that key; it is then pinned as \`accept\` does, with the same rules (a different key needs \`replace\`, which revokes the pinned ones), and the confirmation is written with its audit record. It is not the approval to send a stored secret to the server (ADR 0051), which stays a separate decision, and it opens no login. 201 for a confirmation that is new, 200 for the same person's repeat. Errors: 404, 409 \`host_key_mismatch\`, \`host_key_replace_required\`, \`destination_changed\`, \`address_not_allowed\`, 429 \`rate_limited\`, 502 \`ssh_connect_failed\`, 504 \`ssh_timeout\`.`,
  auth: 'session',
  permission: 'servers:write',
  request: { params: ServerIdParamsSchema, body: ConfirmHostKeyRequestSchema },
  responses: {
    200: { description: 'This key was confirmed already.', schema: HostKeyConfirmationSchema },
    201: { description: 'The key is confirmed.', schema: HostKeyConfirmationSchema },
  },
});

export const runEnrollmentPreflightRoute = defineRoute({
  operationId: 'runServerEnrollmentPreflight',
  method: 'post',
  path: '/servers/{id}/enrollment/preflight',
  tags: ['servers'],
  summary: 'Log in once and read the server',
  description: `Logs in to the server with the chosen access entry and reads what the installer needs to know, with one fixed script that changes nothing on the server. Exactly one connection and one authentication attempt are made with that entry: no other entry is tried and nothing is retried. The pinned and confirmed host key is checked before the password leaves. The intent is written to the audit chain before the login; if it cannot be written, there is no connection. A repeat of \`requestId\` never logs in again: it returns what was recorded, or 409 \`enrollment_outcome_unknown\` when the outcome was not recorded. A second request for the server while one is under way is 409 \`enrollment_busy\`. The whole check ends within ${String(ENROLLMENT_PREFLIGHT_DEADLINE_MS / 1000)} seconds and its output is bounded; an output that is cut off or not the check's is reported as \`unreadable\`, never as fine. The answer has no password and no raw output. A wrong password is a result (\`login_failed\`), not an error. It needs a fresh second factor and the permission to run commands, and it sends the stored password only where ADR 0051 allows it. ${ENROLLMENT_ERRORS}`,
  auth: 'session',
  permission: 'servers:exec',
  stepUp: true,
  request: { params: ServerIdParamsSchema, body: EnrollmentPreflightRequestSchema },
  responses: { 200: { description: 'The report.', schema: EnrollmentReportSchema } },
});

const RUN_ERRORS =
  'Errors: 400 `validation_failed` (the body, or a parameter value that does not fit its definition: `details` names it), 404 (no such script or server), 403 `forbidden` (`secrets` is given and the role lacks `vault:reveal`), 409 `confirmation_required` (the level of the run is not `read` and `confirmedLevel` is missing or different; `details.level` says which), 409 `secret_expired` (a secret in `secrets` has expired: nothing was queued; `details` names it), 423 `vault_sealed` (`secrets` is given and the vault is closed: nothing was queued), 429 `rate_limited`. A server with no pinned host key or no approved access entry is `skipped`. If every approved entry needs an expired SSH secret, its target is `failed` with `secret_expired` and no login is attempted. The other targets can still run.';

export const listScriptsRoute = defineRoute({
  operationId: 'listScripts',
  method: 'get',
  path: '/scripts',
  tags: ['commands'],
  summary: 'The script library',
  description:
    'The built-in diagnostics and the scripts of this instance, with their parameters and danger level. The text of a script is in `GET /scripts/{id}`.',
  auth: 'any',
  permission: 'servers:read',
  responses: { 200: { description: 'The scripts.', schema: ScriptListSchema } },
});

export const getScriptRoute = defineRoute({
  operationId: 'getScript',
  method: 'get',
  path: '/scripts/{id}',
  tags: ['commands'],
  summary: 'One script with its text',
  auth: 'any',
  permission: 'servers:read',
  request: { params: ScriptIdParamsSchema },
  responses: { 200: { description: 'The script.', schema: ScriptViewSchema } },
});

export const createScriptRoute = defineRoute({
  operationId: 'createScript',
  method: 'post',
  path: '/scripts',
  tags: ['commands'],
  summary: 'Add a script to the library',
  description:
    'A script is code that will run on servers, usually as root, so writing one needs the permission to run commands (`servers:exec`) and a fresh authenticator code, not only the permission to read servers. A taken name answers 409. The parameters are checked as a whole: duplicate names, a default outside its range or pattern, a pattern that is not a regular expression all answer 400.',
  auth: 'session',
  permission: 'servers:exec',
  stepUp: true,
  request: { body: CreateScriptRequestSchema },
  responses: { 201: { description: 'The script.', schema: ScriptViewSchema } },
});

export const updateScriptRoute = defineRoute({
  operationId: 'updateScript',
  method: 'patch',
  path: '/scripts/{id}',
  tags: ['commands'],
  summary: 'Change a script',
  description:
    'Changing the text raises the version. Runs that happened before keep the text they ran. A built-in script cannot be changed: 409.',
  auth: 'session',
  permission: 'servers:exec',
  stepUp: true,
  request: { params: ScriptIdParamsSchema, body: UpdateScriptRequestSchema },
  responses: { 200: { description: 'The script after the change.', schema: ScriptViewSchema } },
});

export const deleteScriptRoute = defineRoute({
  operationId: 'deleteScript',
  method: 'delete',
  path: '/scripts/{id}',
  tags: ['commands'],
  summary: 'Delete a script',
  description:
    'The history keeps what every run executed, so deleting a script loses nothing of it. A built-in script cannot be deleted: 409.',
  auth: 'session',
  permission: 'servers:exec',
  stepUp: true,
  request: { params: ScriptIdParamsSchema },
  responses: { 204: { description: 'The script is gone.', schema: z.undefined(), empty: true } },
});

export const createCommandRunRoute = defineRoute({
  operationId: 'createCommandRun',
  method: 'post',
  path: '/command-runs',
  tags: ['commands'],
  summary: 'Run a script or a command on several servers',
  description: `Queues a run and returns at once; the servers are worked on in the background, at most \`SW_COMMAND_CONCURRENCY\` at a time, each as a target of its own with its own state, exit status and output: one server failing never fails another. At enqueue each target selects the first access entry by priority with confirmed approvals and unexpired secrets for the selected SSH revision. Launch, follow-up, cancellation and cleanup never switch entries. When the binding no longer holds the target fails before launch, or is lost after launch. The script runs on the server as a detached step, so it survives a dropped connection and a restart of this API. Values of parameters reach it only as environment variables. A vault secret is handed over differently: with \`secrets\` (or a \`secret\` parameter of the script) the runner writes it to a file below the step directory (mode 0600, never in a command line, the environment, the script or the stored run), points \`<NAME>_FILE\` at it and removes it when its wrapper ends; where the output holds the value it shows \`[secret NAME]\` instead (best effort: a script can transform a value). That needs \`vault:reveal\` as well, because a script can print what it reads. The host key must be pinned and the address policy applies. A run whose level is not \`read\` must be confirmed (\`confirmedLevel\`); the engine's approvals come in a later phase. Output can hold secrets: whoever may read servers may read it. ${RUN_ERRORS}`,
  auth: 'session',
  permission: 'servers:exec',
  stepUp: true,
  request: { body: CreateCommandRunRequestSchema },
  responses: { 201: { description: 'The run as it was queued.', schema: CommandRunViewSchema } },
});

export const listCommandRunsRoute = defineRoute({
  operationId: 'listCommandRuns',
  method: 'get',
  path: '/command-runs',
  tags: ['commands'],
  summary: 'The history of runs',
  description:
    'Newest first, with the number of servers in each state. Needs only `servers:read`: the history shows who ran what where, and the output of a run may contain whatever the script printed.',
  auth: 'any',
  permission: 'servers:read',
  request: { query: CommandRunListQuerySchema },
  responses: { 200: { description: 'One page of runs.', schema: CommandRunListSchema } },
});

export const getCommandRunRoute = defineRoute({
  operationId: 'getCommandRun',
  method: 'get',
  path: '/command-runs/{id}',
  tags: ['commands'],
  summary: 'One run with its servers',
  description:
    'The exact text that ran, the parameters, and every target with its state, exit status, error and the end of its output (`tail`). Poll it while the run is `pending` or `running`; the rest of the output is paged through `.../targets/{targetId}/output`.',
  auth: 'any',
  permission: 'servers:read',
  request: { params: CommandRunIdParamsSchema },
  responses: { 200: { description: 'The run.', schema: CommandRunViewSchema } },
});

export const getCommandOutputRoute = defineRoute({
  operationId: 'getCommandOutput',
  method: 'get',
  path: '/command-runs/{id}/targets/{targetId}/output',
  tags: ['commands'],
  summary: 'A page of the output of one server',
  description:
    'Reads what Swellwright kept of one stream, by byte offset. Start at 0 and continue with `nextOffset` until `eof`; while the run is going, `eof` only means "up to now". At most 256 KiB a page, ended between two UTF-8 characters.',
  auth: 'any',
  permission: 'servers:read',
  request: { params: CommandTargetParamsSchema, query: CommandOutputQuerySchema },
  responses: { 200: { description: 'The page.', schema: CommandOutputPageSchema } },
});

export const cancelCommandRunRoute = defineRoute({
  operationId: 'cancelCommandRun',
  method: 'post',
  path: '/command-runs/{id}/cancel',
  tags: ['commands'],
  summary: 'Stop a run',
  description:
    'Targets not yet dispatched are cancelled without a launch. For running scripts Swellwright attempts TERM and then KILL, using only the original SSH binding. A request is not proof that the script stopped: a lost target keeps the run failed or partial. Asking twice is harmless (the second answer is the same run). A run that has ended answers 409.',
  auth: 'session',
  permission: 'servers:exec',
  stepUp: true,
  request: { params: CommandRunIdParamsSchema },
  responses: { 200: { description: 'The run after the request.', schema: CommandRunViewSchema } },
});

export const listArtifactsRoute = defineRoute({
  operationId: 'listArtifacts',
  method: 'get',
  path: '/artifacts',
  tags: ['artifacts'],
  summary: 'The catalogue of artifacts',
  description:
    'The files Swellwright ships to servers (the node installer, later the node engine): each with its versions, the SHA-256 and size its manifest declares, its steps and parameters, and whether the file on disk still is what the manifest says (`ok`) or not (`broken`, with the reason). A broken artifact is listed so that it can be seen, and is neither downloaded nor pushed. The files are checked when the server starts and again whenever one is used.',
  auth: 'any',
  permission: 'servers:read',
  responses: { 200: { description: 'The artifacts.', schema: ArtifactListSchema } },
});

export const getArtifactRoute = defineRoute({
  operationId: 'getArtifact',
  method: 'get',
  path: '/artifacts/{name}',
  tags: ['artifacts'],
  summary: 'One artifact with all its versions',
  auth: 'any',
  permission: 'servers:read',
  request: { params: ArtifactNameParamsSchema },
  responses: { 200: { description: 'The artifact.', schema: ArtifactViewSchema } },
});

export const getArtifactVersionRoute = defineRoute({
  operationId: 'getArtifactVersion',
  method: 'get',
  path: '/artifacts/{name}/versions/{version}',
  tags: ['artifacts'],
  summary: 'One version of an artifact',
  description:
    'With its manifest. A version that is broken answers 200 with `state: broken` and the reason.',
  auth: 'any',
  permission: 'servers:read',
  request: { params: ArtifactVersionParamsSchema },
  responses: { 200: { description: 'The version.', schema: ArtifactVersionViewSchema } },
});

const DOWNLOAD_HEADERS = {
  'Content-Disposition': 'An attachment with the file name from the manifest.',
  'X-Content-SHA256': 'The SHA-256 of the bytes that follow, as the manifest declares it.',
} as const;

export const downloadArtifactRoute = defineRoute({
  operationId: 'downloadArtifact',
  method: 'get',
  path: '/artifacts/{name}/content',
  tags: ['artifacts'],
  summary: 'Download the latest intact version of an artifact',
  description:
    'The file, streamed. `X-Content-SHA256` carries the hash the manifest declares, so that the receiver can check what it got. A broken artifact, and one with no intact version, answers 409 `artifact_broken`: it is never served.',
  auth: 'any',
  permission: 'servers:read',
  request: { params: ArtifactNameParamsSchema },
  responses: {
    200: { description: 'The file.', schema: z.unknown(), binary: { headers: DOWNLOAD_HEADERS } },
  },
});

export const downloadArtifactVersionRoute = defineRoute({
  operationId: 'downloadArtifactVersion',
  method: 'get',
  path: '/artifacts/{name}/versions/{version}/content',
  tags: ['artifacts'],
  summary: 'Download one version of an artifact',
  description: 'As the latest version, for a version that is named.',
  auth: 'any',
  permission: 'servers:read',
  request: { params: ArtifactVersionParamsSchema },
  responses: {
    200: { description: 'The file.', schema: z.unknown(), binary: { headers: DOWNLOAD_HEADERS } },
  },
});

export const listServerArtifactsRoute = defineRoute({
  operationId: 'listServerArtifacts',
  method: 'get',
  path: '/servers/{id}/artifacts',
  tags: ['servers'],
  summary: 'The artifacts pushed to a server',
  description:
    'What Swellwright put on the server, with the result of the last check of each copy. Reading never connects to the server.',
  auth: 'any',
  permission: 'servers:read',
  request: { params: ServerIdParamsSchema },
  responses: { 200: { description: 'The copies.', schema: ServerArtifactListSchema } },
});

const ARTIFACT_BINDING =
  'A recorded copy of an unknown or different SSH revision is history only (409 `destination_changed`, no SSH). A user copy additionally requires the access entry and version admitted at push and the same remote home path. When checking several versions at once, their user copies must share one access binding; otherwise check individual versions.';

export const pushArtifactRoute = defineRoute({
  operationId: 'pushServerArtifact',
  method: 'post',
  path: '/servers/{id}/artifacts',
  tags: ['servers'],
  summary: 'Push an artifact to a server',
  description: `Reads the file of the catalogue and hashes it (a file that is not what its manifest says is never sent), uploads it over SFTP to \`<dir>/<name>/<version>/<file>\` under a temporary name, hashes what arrived on the server and renames it into place only when it matches, sets the mode (a script 0755, a data file 0644, never writable by others) and hashes it once more in its place. A failure leaves no partial file. \`destination: user\` (the default) is \`~/.swellwright/artifacts\` of the login, private to it; \`destination: system\` is \`/var/lib/swellwright/artifacts\`, root-owned, written through sudo. When the same file is already there nothing is uploaded and the answer is 200 \`unchanged\`; a new or replaced copy answers 201 \`pushed\`. One push per server runs at a time. A new copy may try access entries by priority; an existing version cannot be reused across destination bindings. ${ARTIFACT_BINDING} Needs \`servers:exec\` and a fresh second factor. ${SSH_ERRORS} Also 409 \`artifact_broken\`, \`artifact_busy\`, \`artifact_destination_conflict\` (the recorded copy uses a different layout), \`sudo_unavailable\`, \`no_access_entry\`, 502 \`artifact_hash_mismatch\`, \`ssh_connect_failed\`, \`ssh_auth_failed\`, \`ssh_key_invalid\`, \`ssh_failed\`, 504 \`ssh_timeout\`.`,
  auth: 'session',
  permission: 'servers:exec',
  stepUp: true,
  request: { params: ServerIdParamsSchema, body: PushArtifactRequestSchema },
  responses: {
    200: { description: 'The same file was already there.', schema: ArtifactPushResultSchema },
    201: { description: 'The file was uploaded and checked.', schema: ArtifactPushResultSchema },
  },
});

export const verifyServerArtifactRoute = defineRoute({
  operationId: 'verifyServerArtifact',
  method: 'post',
  path: '/servers/{id}/artifacts/{name}/verify',
  tags: ['servers'],
  summary: 'Check the copies of an artifact on a server',
  description: `Hashes each copy on the server (\`sha256sum\`) and compares it with the catalogue: \`ok\`, \`differs\` or \`missing\`. A copy of a version the catalogue no longer has is compared with what was pushed. The time and the result are kept and shown. A copy that differs or is missing is a result (200 with \`ok: false\`), not an error. Nothing is repaired. ${ARTIFACT_BINDING} ${SSH_ERRORS} 404 when no copy of that artifact is on the server.`,
  auth: 'any',
  permission: 'servers:write',
  request: { params: ServerArtifactParamsSchema, query: VerifyArtifactQuerySchema },
  responses: {
    200: { description: 'The result of the check.', schema: ArtifactVerificationSchema },
  },
});

export const removeServerArtifactRoute = defineRoute({
  operationId: 'removeServerArtifact',
  method: 'delete',
  path: '/servers/{id}/artifacts/{name}/{version}',
  tags: ['servers'],
  summary: 'Remove an artifact from a server',
  description: `Deletes the copy on the server (and the directories left empty) and forgets it. Needs \`servers:exec\` and a fresh second factor. The recorded path is checked against the layout before deletion. A copy that is already gone is not an error. ${ARTIFACT_BINDING} ${SSH_ERRORS} Also 409 \`artifact_busy\`, \`sudo_unavailable\`.`,
  auth: 'session',
  permission: 'servers:exec',
  stepUp: true,
  request: { params: ServerArtifactVersionParamsSchema },
  responses: { 204: { description: 'The copy is gone.', schema: z.undefined(), empty: true } },
});

const PANEL_ERRORS =
  'The panel can be refused or slow, and each of those has a code: 409 `panel_not_connected` (nothing is connected), 409 `panel_confirmation_required` (an upgraded connection must be explicitly saved before its token can be used), 409 `panel_check_required` (the confirmed connection has not been tested yet), 409 `panel_unsupported_version`, 502 `panel_unauthorized` (the panel rejected the token), 502 `panel_forbidden` (the token has no scope for this), 502 `panel_unreachable`, 502 `panel_contract_changed` (the panel answered in a shape this release does not know; the message names the endpoint and the field), 504 `panel_timeout`, 429 `panel_rate_limited` (the panel asked to slow down; `Retry-After` is set). 423 `vault_sealed` while the vault that holds the token is sealed.';

export const getPanelConnectionRoute = defineRoute({
  operationId: 'getPanelConnection',
  method: 'get',
  path: '/panel/connection',
  tags: ['panel'],
  summary: 'The connection to the Remnawave panel',
  description:
    'Where the panel is, which vault secret holds its token (never the token), the state found by the last check, the version and whether this release supports it, what the token can read, when the token expires and what went wrong last. Answers 200 with state `unconfigured` when no panel is connected. Reading does not call the panel.',
  auth: 'any',
  permission: 'panel:read',
  responses: { 200: { description: 'The connection.', schema: PanelConnectionViewSchema } },
});

export const connectPanelRoute = defineRoute({
  operationId: 'connectPanel',
  method: 'put',
  path: '/panel/connection',
  tags: ['panel'],
  summary: 'Connect to a panel with a token from the vault',
  description: `Validates the address (https; the same address policy as for servers: loopback, link-local and metadata addresses are refused) and saves the connection: the address, the certificate authority and the token belong together, and a change of any of them or confirmation of a migrated connection creates a new \`connectionId\` (ADR 0051). For a migrated connection, explicitly submit the reviewed address, token secret ID and CA (if any). The token is sent to no address before it is saved with it. The saved connection starts as \`pending_check\` and is tested at once (version and health, each resource read once); a panel that refuses or does not answer is the state of the saved connection, not an error. Nothing is read from a connection that has not been tested. Saving decides where a stored token goes, so it needs \`vault:manage\` and a fresh second factor as well as \`panel:write\`. \`expectedConnectionId\` must name the saved connection (null when there is none), otherwise 409 \`destination_changed\`. The token secret cannot be deleted from the vault while a connection uses it. Recorded as \`panel.connected\` and \`panel.tested\`. 404 when there is no such secret, 409 when it is not a \`panel_token\`, 409 \`address_not_allowed\`. While the vault is sealed the connection is saved and stays \`pending_check\` until it is tested.`,
  auth: 'session',
  permission: 'vault:manage',
  stepUp: true,
  request: { body: ConnectPanelRequestSchema },
  responses: { 200: { description: 'The saved connection.', schema: PanelConnectionViewSchema } },
});

export const connectPanelWithTokenRoute = defineRoute({
  operationId: 'connectPanelWithToken',
  method: 'put',
  path: '/panel/connection/with-token',
  tags: ['panel'],
  summary: 'Connect to a panel with a token that is not in the vault yet',
  description: `The wizard path: the token is sealed into the vault (kind \`panel_token\`, the name you give) and the connection saved with it in one transaction, then the saved connection is tested as with the other path (ADR 0051). A panel that refuses the token is the state of the saved connection; the secret stays. Needs \`panel:write\` and \`vault:manage\`, and a fresh second factor. \`expectedConnectionId\` must name the saved connection (null when there is none), otherwise 409 \`destination_changed\` and nothing is stored. Recorded as \`secret.created\`, \`panel.connected\` and \`panel.tested\`. 409 \`address_not_allowed\`, 409 when the secret name is taken, 423 \`vault_sealed\`.`,
  auth: 'session',
  permission: 'vault:manage',
  stepUp: true,
  request: { body: ConnectPanelWithTokenRequestSchema },
  responses: { 200: { description: 'The saved connection.', schema: PanelConnectionViewSchema } },
});

export const testPanelRoute = defineRoute({
  operationId: 'testPanel',
  method: 'post',
  path: '/panel/connection/test',
  tags: ['panel'],
  summary: 'Test the connection',
  description:
    'Asks the panel of the confirmed connection again (version, health, every resource once) and saves what it finds as the state of the connection; the token goes to the saved address only. This does not confirm a migrated connection (409 `panel_confirmation_required`, no request sent). A panel that does not answer or refuses the token is a result (200 with `ok: false` and the state), not an error. Recorded as `panel.tested` with the outcome. Rate limited per user.',
  auth: 'session',
  permission: 'panel:write',
  responses: { 200: { description: 'The result of the test.', schema: PanelTestResultSchema } },
});

export const disconnectPanelRoute = defineRoute({
  operationId: 'disconnectPanel',
  method: 'delete',
  path: '/panel/connection',
  tags: ['panel'],
  summary: 'Disconnect from the panel',
  description:
    'Forgets the connection and the short-lived memory of what was read. The token stays in the vault: delete the secret separately. Nothing is changed on the panel. Needs `vault:manage` and a fresh second factor as well as `panel:write` (ADR 0051). Recorded as `panel.disconnected`. 404 when nothing is connected, 409 `destination_changed` when `expectedConnectionId` is not the saved connection.',
  auth: 'session',
  permission: 'vault:manage',
  stepUp: true,
  request: { query: DisconnectPanelQuerySchema },
  responses: { 204: { description: 'Disconnected.', schema: z.undefined(), empty: true } },
});

export const getPanelOverviewRoute = defineRoute({
  operationId: 'getPanelOverview',
  method: 'get',
  path: '/panel/overview',
  tags: ['panel'],
  summary: 'The panel at a glance',
  description: `Version, health, how many nodes, hosts, config profiles, squads, templates, snippets and node plugins there are, how many nodes are online, the users as counts (no personal data), and the days left of the connected token with a warning from 14 days before. A count the token may not read is null. ${PANEL_ERRORS}`,
  auth: 'any',
  permission: 'panel:read',
  request: { query: PanelReadQuerySchema },
  responses: { 200: { description: 'The overview.', schema: PanelOverviewSchema } },
});

export const listPanelNodesRoute = defineRoute({
  operationId: 'listPanelNodes',
  method: 'get',
  path: '/panel/nodes',
  tags: ['panel'],
  summary: 'The nodes of the panel',
  description: `Normalised: state, address, port, country, versions of the node and of Xray, the profile and its active inbounds, tags, provider, traffic and consumption fields, flags. Read from a memory of this server that lives 15 seconds (\`SW_PANEL_CACHE_TTL_SECONDS\`); \`refresh=true\` asks the panel again and is rate limited per user. Read only: nothing is sent to the panel but GET requests. ${PANEL_ERRORS}`,
  auth: 'any',
  permission: 'panel:read',
  request: { query: PanelReadQuerySchema },
  responses: { 200: { description: 'The nodes.', schema: PanelNodeListSchema } },
});

export const listPanelHostsRoute = defineRoute({
  operationId: 'listPanelHosts',
  method: 'get',
  path: '/panel/hosts',
  tags: ['panel'],
  summary: 'The hosts of the panel',
  description: `Every field the panel shows for a host. Opaque parts (mux, sockopt, XHTTP extra parameters, final mask, the subscription mappers) are JSON with every secret masked. ${PANEL_ERRORS}`,
  auth: 'any',
  permission: 'panel:read',
  request: { query: PanelReadQuerySchema },
  responses: { 200: { description: 'The hosts.', schema: PanelHostListSchema } },
});

export const listPanelConfigProfilesRoute = defineRoute({
  operationId: 'listPanelConfigProfiles',
  method: 'get',
  path: '/panel/config-profiles',
  tags: ['panel'],
  summary: 'The config profiles of the panel',
  description: `Name, tags, inbounds (tag, protocol, network, security, port) and the nodes that run the profile. The Xray configuration itself is not in the list: read one profile for it. ${PANEL_ERRORS}`,
  auth: 'any',
  permission: 'panel:read',
  request: { query: PanelReadQuerySchema },
  responses: { 200: { description: 'The profiles.', schema: PanelConfigProfileListSchema } },
});

export const getPanelConfigProfileRoute = defineRoute({
  operationId: 'getPanelConfigProfile',
  method: 'get',
  path: '/panel/config-profiles/{uuid}',
  tags: ['panel'],
  summary: 'One config profile with its configuration',
  description: `The Xray configuration as JSON with every secret masked (REALITY private keys and short ids, passwords, client ids, credentials in URLs, PEM private keys): a mask looks like \`[masked:1a2b3c4d]\`, where the eight characters are a keyed fingerprint of the value, so a rotated key shows as a change and the value cannot be guessed from it. No route returns an unmasked value. 404 when the panel has no such profile. ${PANEL_ERRORS}`,
  auth: 'any',
  permission: 'panel:read',
  request: { params: PanelProfileParamsSchema, query: PanelReadQuerySchema },
  responses: { 200: { description: 'The profile.', schema: PanelConfigProfileAnswerSchema } },
});

export const getPanelComputedConfigRoute = defineRoute({
  operationId: 'getPanelComputedConfig',
  method: 'get',
  path: '/panel/config-profiles/{uuid}/computed-config',
  tags: ['panel'],
  summary: 'The computed configuration of a config profile',
  description: `The configuration as the panel computes it for its nodes, masked like the profile. Not cached: it is read when asked. 404 when the panel has no such profile. ${PANEL_ERRORS}`,
  auth: 'any',
  permission: 'panel:read',
  request: { params: PanelProfileParamsSchema },
  responses: {
    200: { description: 'The computed profile.', schema: PanelConfigProfileAnswerSchema },
  },
});

export const listPanelInternalSquadsRoute = defineRoute({
  operationId: 'listPanelInternalSquads',
  method: 'get',
  path: '/panel/internal-squads',
  tags: ['panel'],
  summary: 'The internal squads of the panel',
  description: `Name, tags, members count (a number, no user), inbounds. ${PANEL_ERRORS}`,
  auth: 'any',
  permission: 'panel:read',
  request: { query: PanelReadQuerySchema },
  responses: { 200: { description: 'The squads.', schema: PanelInternalSquadListSchema } },
});

export const listPanelExternalSquadsRoute = defineRoute({
  operationId: 'listPanelExternalSquads',
  method: 'get',
  path: '/panel/external-squads',
  tags: ['panel'],
  summary: 'The external squads of the panel',
  description: `Templates, subscription settings, host overrides, response headers (values that carry credentials are masked), HWID settings, custom remarks. ${PANEL_ERRORS}`,
  auth: 'any',
  permission: 'panel:read',
  request: { query: PanelReadQuerySchema },
  responses: { 200: { description: 'The squads.', schema: PanelExternalSquadListSchema } },
});

export const listPanelSubscriptionTemplatesRoute = defineRoute({
  operationId: 'listPanelSubscriptionTemplates',
  method: 'get',
  path: '/panel/subscription-templates',
  tags: ['panel'],
  summary: 'The subscription templates of the panel',
  description: `Type, name, tags and the template body (JSON, or YAML decoded and masked). A template for a local proxy often carries its credentials; they are masked. ${PANEL_ERRORS}`,
  auth: 'any',
  permission: 'panel:read',
  request: { query: PanelReadQuerySchema },
  responses: {
    200: { description: 'The templates.', schema: PanelSubscriptionTemplateListSchema },
  },
});

export const getPanelSubscriptionSettingsRoute = defineRoute({
  operationId: 'getPanelSubscriptionSettings',
  method: 'get',
  path: '/panel/subscription-settings',
  tags: ['panel'],
  summary: 'The subscription settings of the panel',
  description: `Custom remarks and response headers, the response rules, HWID settings. ${PANEL_ERRORS}`,
  auth: 'any',
  permission: 'panel:read',
  request: { query: PanelReadQuerySchema },
  responses: {
    200: { description: 'The settings.', schema: PanelSubscriptionSettingsAnswerSchema },
  },
});

export const listPanelSnippetsRoute = defineRoute({
  operationId: 'listPanelSnippets',
  method: 'get',
  path: '/panel/snippets',
  tags: ['panel'],
  summary: 'The snippets of the panel',
  description: `Named JSON fragments the panel templates reuse, masked. ${PANEL_ERRORS}`,
  auth: 'any',
  permission: 'panel:read',
  request: { query: PanelReadQuerySchema },
  responses: { 200: { description: 'The snippets.', schema: PanelSnippetListSchema } },
});

export const listPanelNodePluginsRoute = defineRoute({
  operationId: 'listPanelNodePlugins',
  method: 'get',
  path: '/panel/node-plugins',
  tags: ['panel'],
  summary: 'The node plugins of the panel',
  description: `Name, tags and the plugin configuration as masked JSON. ${PANEL_ERRORS}`,
  auth: 'any',
  permission: 'panel:read',
  request: { query: PanelReadQuerySchema },
  responses: { 200: { description: 'The plugins.', schema: PanelNodePluginListSchema } },
});

export const getPanelInfraRoute = defineRoute({
  operationId: 'getPanelInfra',
  method: 'get',
  path: '/panel/infra',
  tags: ['panel'],
  summary: 'Infrastructure providers and billing nodes',
  description: `Providers with their totals, billing nodes with their next billing date, the nodes that are not in billing yet, and the totals. ${PANEL_ERRORS}`,
  auth: 'any',
  permission: 'panel:read',
  request: { query: PanelReadQuerySchema },
  responses: { 200: { description: 'The billing data.', schema: PanelInfraAnswerSchema } },
});

export const listPanelApiTokensRoute = defineRoute({
  operationId: 'listPanelApiTokens',
  method: 'get',
  path: '/panel/api-tokens',
  tags: ['panel'],
  summary: 'The API tokens of the panel',
  description: `Names, scopes and expiry, never the token values. The panel lets only an administrator session list its API tokens, not an API token: with a token the panel answers 403, which is reported as 502 \`panel_forbidden\`, and the capability \`apiTokens\` of the connection is \`denied\`. ${PANEL_ERRORS}`,
  auth: 'any',
  permission: 'panel:read',
  request: { query: PanelReadQuerySchema },
  responses: { 200: { description: 'The tokens.', schema: PanelApiTokenListSchema } },
});

const CHECK_PANEL_ERRORS = `${PANEL_ERRORS} The checks read the panel (nothing else) through the memory of this server; \`refresh=true\` asks the panel again.`;

export const getConventionRulesRoute = defineRoute({
  operationId: 'getConventionRules',
  method: 'get',
  path: '/panel/checks/rules',
  tags: ['panel'],
  summary: 'The convention rules and how they are set',
  description:
    'Every rule the convention linter knows (id, what it checks, the kinds of finding it makes, its parameters and their defaults, what it needs to be readable) with the settings in force: switched on or off, the severity, the parameters and the scope that the active convention pack gives it. Also the checks of the reconciliation and whether the pack switches them on. Does not call the panel.',
  auth: 'any',
  permission: 'panel:read',
  responses: { 200: { description: 'The rules.', schema: ConventionRuleCatalogSchema } },
});

export const runConventionChecksRoute = defineRoute({
  operationId: 'runConventionChecks',
  method: 'get',
  path: '/panel/checks/convention',
  tags: ['panel'],
  summary: 'Check the panel against the conventions',
  description: `Reads the nodes, hosts, config profiles, squads, templates and snippets (through the memory of this server) and runs the active convention pack, or the built-in one when none was saved. Answers the findings (each with the object, the rule, a message and its key for the console, the fields involved and a fix hint that nothing applies), most severe first, with counts. A rule that needs a kind of object the token cannot read is listed under \`skipped\`; a rule that fails is listed under \`failed\` and the others still run. Not recorded in the audit log. ${CHECK_PANEL_ERRORS}`,
  auth: 'any',
  permission: 'panel:read',
  request: { query: ChecksQuerySchema },
  responses: { 200: { description: 'The findings.', schema: ConventionRunSchema } },
});

export const getLastConventionRunRoute = defineRoute({
  operationId: 'getLastConventionRun',
  method: 'get',
  path: '/panel/checks/convention/last',
  tags: ['panel'],
  summary: 'What the last convention run found',
  description:
    'The counts of the most recent run, from the memory of this server, for a dashboard that must not run the checks on every load. Null fields when nothing ran since the server started. Does not call the panel.',
  auth: 'any',
  permission: 'panel:read',
  responses: { 200: { description: 'The last run.', schema: ConventionLastRunSchema } },
});

export const getConventionPackRoute = defineRoute({
  operationId: 'getConventionPack',
  method: 'get',
  path: '/panel/checks/convention-pack',
  tags: ['panel'],
  summary: 'The convention pack in use',
  description:
    'The active pack as a document and as the YAML it was written in, or a rendering of the built-in pack when none was saved (`pack.source` is `built-in`). With `version`, a pack from the history. A pack holds no secret: it is rules, patterns and thresholds. 404 for a version that does not exist.',
  auth: 'any',
  permission: 'panel:read',
  request: { query: ConventionPackQuerySchema },
  responses: { 200: { description: 'The pack.', schema: ConventionPackViewSchema } },
});

export const putConventionPackRoute = defineRoute({
  operationId: 'putConventionPack',
  method: 'put',
  path: '/panel/checks/convention-pack',
  tags: ['panel'],
  summary: 'Save a convention pack',
  description:
    'Validates the pack (the shape, every rule id, every parameter, every pattern: a pattern outside the safe subset is refused) and saves it as the next version, which becomes the active one; the earlier versions stay in the history. `expectedVersion` makes it safe against two editors: when the active version is another one the answer is 409 `conflict`. A pack that is not valid is 400 `validation_failed` and the issues are in `details.issues`. Needs `panel:write` and a fresh second factor. Recorded as `panel.convention_pack.saved` (the name, the version, the hash and counts, not the document).',
  auth: 'session',
  permission: 'panel:write',
  stepUp: true,
  request: { body: SaveConventionPackRequestSchema },
  responses: { 200: { description: 'The saved pack.', schema: ConventionPackViewSchema } },
});

export const resetConventionPackRoute = defineRoute({
  operationId: 'resetConventionPack',
  method: 'delete',
  path: '/panel/checks/convention-pack',
  tags: ['panel'],
  summary: 'Go back to the built-in convention pack',
  description:
    'Deactivates the saved pack; the built-in pack applies again. The saved versions stay in the history. Needs `panel:write` and a fresh second factor. Recorded as `panel.convention_pack.reset`. 404 when no saved pack is active.',
  auth: 'session',
  permission: 'panel:write',
  stepUp: true,
  responses: {
    204: { description: 'The built-in pack applies.', schema: z.undefined(), empty: true },
  },
});

export const listConventionPackVersionsRoute = defineRoute({
  operationId: 'listConventionPackVersions',
  method: 'get',
  path: '/panel/checks/convention-pack/versions',
  tags: ['panel'],
  summary: 'The history of the convention pack',
  description:
    'Every saved version, newest first: who saved it, when, why and which one is active.',
  auth: 'any',
  permission: 'panel:read',
  responses: { 200: { description: 'The versions.', schema: ConventionPackVersionListSchema } },
});

export const validateConventionPackRoute = defineRoute({
  operationId: 'validateConventionPack',
  method: 'post',
  path: '/panel/checks/convention-pack/validate',
  tags: ['panel'],
  summary: 'Validate a convention pack without saving it',
  description:
    'The same validation as saving: syntax (with the line and column of a YAML error), the shape, rule ids (an unknown id is a warning, since a pack may be written for a newer release), parameters and patterns. Answers 200 with the issues whether or not the pack is valid. Saves nothing and does not call the panel.',
  auth: 'any',
  permission: 'panel:read',
  request: { body: ValidateConventionPackRequestSchema },
  responses: { 200: { description: 'The result.', schema: ConventionPackValidationSchema } },
});

export const runReconciliationRoute = defineRoute({
  operationId: 'runReconciliation',
  method: 'get',
  path: '/panel/checks/reconciliation',
  tags: ['panel'],
  summary: 'Reconcile hosts, nodes and the server inventory',
  description: `Compares each host with the node that serves its inbound (address, SNI, port), each node address with DNS (A and AAAA, CNAME chains followed up to a limit; looked up through a resolver of this server, with a timeout, a cap on names per run and a short memory), and each node with the server inventory (by address, by what the names resolve to, and by hostname), and reports drift: rows with the two sides, the status (\`ok\`, \`drift\`, \`missing\`, \`extra\`, \`unknown\`), the reason and a fix hint. "Check only": nothing is written. The inventory part needs \`servers:read\` as well; without it that part is left out (\`inventory.available\` is false). A name that does not resolve in time is a row, not an error. ${CHECK_PANEL_ERRORS} Also 429 \`rate_limited\` when asked again with \`refresh=true\` too often.`,
  auth: 'any',
  permission: 'panel:read',
  request: { query: ChecksQuerySchema },
  responses: { 200: { description: 'The report.', schema: ReconciliationReportSchema } },
});

export const getLastReconciliationRoute = defineRoute({
  operationId: 'getLastReconciliation',
  method: 'get',
  path: '/panel/checks/reconciliation/last',
  tags: ['panel'],
  summary: 'What the last reconciliation found',
  description:
    'The counts of the most recent reconciliation, from the memory of this server, for a dashboard that must not compare the panel and the inventory on every load. Null fields when nothing ran since the server started. Does not call the panel.',
  auth: 'any',
  permission: 'panel:read',
  responses: { 200: { description: 'The last reconciliation.', schema: ReconciliationLastSchema } },
});

export const getImpactTargetRoute = defineRoute({
  operationId: 'getImpactTarget',
  method: 'get',
  path: '/panel/impact/target',
  tags: ['panel'],
  summary: 'The editable form of an object, for a dry run',
  description: `The object as a change to it is written against: for a config profile \`{ name, tags, config }\`, for an internal squad \`{ name, tags, inbounds }\`, for a host its fields without \`uuid\` and \`hash\`, for a node \`{ name, address, port, isDisabled, tags, note, configProfile }\`, for a subscription template \`{ name, tags, templateJson, templateYaml }\`. Every secret in it is masked. 404 when the panel has no such object. ${CHECK_PANEL_ERRORS}`,
  auth: 'any',
  permission: 'panel:read',
  request: { query: ImpactTargetQuerySchema },
  responses: { 200: { description: 'The editable form.', schema: ImpactTargetSchema } },
});

export const calculatePanelImpactRoute = defineRoute({
  operationId: 'calculatePanelImpact',
  method: 'post',
  path: '/panel/impact',
  tags: ['panel'],
  summary: 'Dry run of a change: what it would restart and break',
  description: `Computes what a proposed change would do, from what the panel reported, and sends nothing to the panel. \`change\` is a partial object as the panel API takes it for an update, or a JSON Patch (RFC 6902) applied to the editable form of the object. Editable forms: config profile \`{ name, config }\` (the configuration as \`GET /panel/config-profiles/{uuid}\` shows it, masked); internal squad \`{ name, tags, inbounds }\` (inbounds by uuid or tag); host the fields of \`GET /panel/hosts\` without \`uuid\` and \`hash\`; node \`{ name, address, port, isDisabled, tags, note, configProfile: { activeConfigProfileUuid, activeInbounds } }\`; subscription template \`{ name, tags, templateJson, templateYaml }\`. The answer says which nodes restart Xray and by which rule (editing a shared profile restarts all its nodes, even when one inbound changed), the hosts, squads and templates that are affected, the references that would dangle, the users who may notice, a risk level with reasons, a safer way when there is one, and the convention findings the change would introduce or resolve. Secrets are masked: a masked value means "unchanged", any other value in its place counts as a change of a secret; no value of the request is repeated in the answer. Not recorded in the audit log. Kinds: ${IMPACT_KINDS.join(', ')}. ${CHECK_PANEL_ERRORS} Also 404 when the object does not exist, 400 \`validation_failed\` when the change cannot be applied.`,
  auth: 'any',
  permission: 'panel:read',
  request: { body: ImpactRequestSchema },
  responses: { 200: { description: 'The impact.', schema: ImpactReportSchema } },
});

const SNAPSHOT_ERRORS =
  'Reading the live panel can fail with the codes of the panel reads: 409 `panel_not_connected`, 409 `panel_confirmation_required`, 409 `panel_check_required`, 409 `panel_unsupported_version`, 502 `panel_unauthorized`, 502 `panel_forbidden`, 502 `panel_unreachable`, 502 `panel_contract_changed`, 504 `panel_timeout`, 429 `panel_rate_limited`, and 423 `vault_sealed` while the vault that holds the token is sealed.';

export const listPanelSnapshotsRoute = defineRoute({
  operationId: 'listPanelSnapshots',
  method: 'get',
  path: '/panel/snapshots',
  tags: ['panel'],
  summary: 'The snapshots of the panel',
  description:
    'Newest first, without their content. The list groups local history by the configured URL, not by proof of the live connection. `settings` says how often the background job takes one and how many are kept per connection. Reading does not call the panel and lists all history when no connection is configured.',
  auth: 'any',
  permission: 'panel:read',
  request: { query: PanelSnapshotListQuerySchema },
  responses: { 200: { description: 'One page of snapshots.', schema: PanelSnapshotListSchema } },
});

export const createPanelSnapshotRoute = defineRoute({
  operationId: 'createPanelSnapshot',
  method: 'post',
  path: '/panel/snapshots',
  tags: ['panel'],
  summary: 'Take a snapshot of the panel now',
  description: `Reads every kind of object the token may read (nodes, hosts, config profiles with their configuration, squads, subscription templates and settings, snippets, node plugins, infrastructure billing) from the panel itself, not from the memory of this server, masks every secret, and keeps the result compressed, with a hash per object and one for the whole. A kind the token cannot read is left out and said so in \`coverage\`. Counts as one forced read of the panel for the rate limit. Recorded as \`panel.snapshot.created\` (counts and hashes, never an object). Afterwards the retention policy removes what is beyond \`SW_PANEL_SNAPSHOT_KEEP\` snapshots of the admitted connection, except the newest of each of the last 14 days. 409 \`conflict\` without a snapshot or creation event when the same or a newer read was already accepted; take another snapshot to get a new read. 413 \`snapshot_too_large\` when the content passes the size limit. ${SNAPSHOT_ERRORS}`,
  auth: 'session',
  permission: 'panel:write',
  request: { body: CreatePanelSnapshotRequestSchema },
  responses: {
    201: { description: 'The snapshot.', schema: PanelSnapshotSummarySchema },
    409: {
      description: 'The read was superseded or already accepted, or the connection is not usable.',
      schema: ApiErrorSchema,
    },
  },
});

export const getPanelSnapshotRoute = defineRoute({
  operationId: 'getPanelSnapshot',
  method: 'get',
  path: '/panel/snapshots/{id}',
  tags: ['panel'],
  summary: 'One snapshot',
  description:
    'Who took it, when, from which panel version, how many objects of each kind it holds, what the token could not read, and the hashes. The content itself is in the export and in a diff. 404 when there is no such snapshot.',
  auth: 'any',
  permission: 'panel:read',
  request: { params: PanelSnapshotParamsSchema },
  responses: { 200: { description: 'The snapshot.', schema: PanelSnapshotSummarySchema } },
});

export const deletePanelSnapshotRoute = defineRoute({
  operationId: 'deletePanelSnapshot',
  method: 'delete',
  path: '/panel/snapshots/{id}',
  tags: ['panel'],
  summary: 'Delete a snapshot',
  description:
    'Removes the snapshot and its content from this server; nothing is changed on the panel. Needs a fresh second factor. Recorded as `panel.snapshot.deleted`. 404 when there is no such snapshot.',
  auth: 'session',
  permission: 'panel:write',
  stepUp: true,
  request: { params: PanelSnapshotParamsSchema },
  responses: { 204: { description: 'Deleted.', schema: z.undefined(), empty: true } },
});

export const diffPanelSnapshotRoute = defineRoute({
  operationId: 'diffPanelSnapshot',
  method: 'get',
  path: '/panel/snapshots/{id}/diff',
  tags: ['panel'],
  summary: 'What differs between a snapshot and the live panel or another snapshot',
  description: `Seen from the snapshot in the path to \`against\`. Objects are matched by uuid (a snippet by name) and compared field by field; an array of objects is matched by its natural key (\`tag\`, \`uuid\`, \`name\`) where it has one, an array that is a set is compared without regard to order, runtime state and timestamps are left out, and a list of clients is only counted. A secret that was rotated shows as changed with \`masked: true\`, never as a value. "No differences" is a result (\`identical: true\`). With \`against=live\` the snapshot must belong to the current confirmed connection ID; a matching URL alone does not authorize a live comparison (409 \`snapshot_other_panel\`, no request sent). The panel can then be read through the cache (\`refresh=true\` asks it again; rate limited per user). A result older than an already accepted observation is returned but does not replace the saved comparison. A comparison between stored snapshots does not call the panel. ${SNAPSHOT_ERRORS} 404 when a snapshot does not exist.`,
  auth: 'any',
  permission: 'panel:read',
  request: { params: PanelSnapshotParamsSchema, query: PanelDiffQuerySchema },
  responses: { 200: { description: 'The differences.', schema: PanelDiffSchema } },
});

export const exportPanelSnapshotRoute = defineRoute({
  operationId: 'exportPanelSnapshot',
  method: 'get',
  path: '/panel/snapshots/{id}/export',
  tags: ['panel'],
  summary: 'Download a snapshot as a JSON file',
  description:
    'The whole snapshot as it is stored: the summary and, per kind, every object with its hash and its masked configuration. No unmasked value exists anywhere in it, so a file like this can be kept in a repository or attached to a ticket; a secret is a keyed fingerprint that says whether it changed. 404 when there is no such snapshot.',
  auth: 'any',
  permission: 'panel:read',
  request: { params: PanelSnapshotParamsSchema },
  responses: {
    200: {
      description: 'The file.',
      schema: z.unknown(),
      binary: {
        contentType: 'application/json',
        headers: {
          'Content-Disposition': 'An attachment named after the date and the id of the snapshot.',
        },
      },
    },
  },
});

// ---- The dashboard (ADR 0047) ----

export const getDashboardAttentionRoute = defineRoute({
  operationId: 'getDashboardAttention',
  method: 'get',
  path: '/dashboard/attention',
  tags: ['dashboard'],
  summary: 'What needs attention',
  description:
    'A ranked list of what a person should look at, from the sources the caller may read: the vault (sealed, secrets expired or about to), the panel connection (state, token expiry, unsupported version), the last convention run and reconciliation, the snapshots of the panel, the baseline checks and the inventory of servers, failed runs of commands, the audit chain, plugins that were switched off and the update check. A source the role may not read is left out and reported as `not_permitted`; a source that failed is reported as `failed` and the others are still returned. Cheap by design: it reads database rows and the memory of this server (a few seconds of it is cached) and NEVER calls the panel or a server. Open to every signed-in user and every API token; what is in it depends on the permissions.',
  auth: 'any',
  responses: { 200: { description: 'The feed.', schema: AttentionFeedSchema } },
});

export const getDashboardFleetRoute = defineRoute({
  operationId: 'getDashboardFleet',
  method: 'get',
  path: '/dashboard/fleet',
  tags: ['dashboard'],
  summary: 'The health of the fleet',
  description:
    'One row per server of the inventory with the time of its last facts, the newest baseline check, whether a host key is pinned, the state of its access entries, the node of the panel that the last reconciliation matched (name and state at that time) and flags, rolled up into a health. Paged and filterable; stored data only, no connection to a server or the panel.',
  auth: 'any',
  permission: 'servers:read',
  request: { query: FleetHealthQuerySchema },
  responses: { 200: { description: 'One page of servers.', schema: FleetHealthSchema } },
});

// ---- The runs of M4a, read side (ADR 0057, Delivery PR 5a) ----

const M4A_READ_NOTES =
  'Read from one consistent snapshot of what the database committed, in a read-only transaction: no receiver is asked, no lock is taken and nothing is written, not even an audit entry. A run that is not an M4a run, an ID that is not known and an ID that is not in its lower-case form all answer the same 404. A stored record that does not match the contract answers 500 and shows nothing of it.';

export const getM4aRunRoute = defineRoute({
  operationId: 'getM4aRun',
  method: 'get',
  path: '/runs/{id}',
  tags: ['runs'],
  summary: 'One run of the M4a lab action',
  description: `The run of the one reversible action on the disposable lab target (ADR 0057): its server-built plan with the \`mode\` it was planned for, the approval, the one attempt and its guard, at most 50 observations (oldest first; those that an outcome or a resolution rests on are always among them), the release of a lost guard, and the link between an apply and its rollback (the latest rollback requested). \`dispatchedAt\` is the committed claim of the send; an admission and an effective revocation carry their place in the receiver order. A revocation that is only asked for stays \`pending\` and changes nothing: the approval stays granted, \`approved\` or \`stale\`. A granted approval whose time ran out is \`stale\`, with the reasons, until an admission is proven, also with a pending revocation: reservation and the claim of a send are not admission, and only an outcome with the receiver's record of one (\`succeeded\`, \`rolled_back\`, \`rollback_partial\`) keeps it \`approved\` after its deadline. Only an effective revocation makes it \`revoked\`. \`latestEventSeq\`, \`reservedEventSeq\` and \`recordedEventSeq\` are numbers of \`GET /runs/{id}/events\`. ${M4A_READ_NOTES}`,
  auth: 'any',
  permission: 'runs:read',
  request: { params: M4aRunIdParamsSchema },
  responses: { 200: { description: 'The run.', schema: M4aRunViewSchema } },
});

export const listM4aRunEventsRoute = defineRoute({
  operationId: 'listM4aRunEvents',
  method: 'get',
  path: '/runs/{id}/events',
  tags: ['runs'],
  summary: 'The events of an M4a run, page by page',
  description: `The public events of the run, oldest first, numbered from 1 without gaps: what the engine keeps for itself (claims, leases, steps, locks) is not shown and leaves no hole in the numbers. Poll with \`after\` set to the last number seen (0, the default, starts at the first); \`limit\` is 100 by default and 200 at most. A page past the end is empty and answers \`nextAfter\` equal to \`after\`. Each event carries only the facts its kind declares, from closed lists. ${M4A_READ_NOTES}`,
  auth: 'any',
  permission: 'runs:read',
  request: { params: M4aRunIdParamsSchema, query: M4aEventsQuerySchema },
  responses: { 200: { description: 'One page of events.', schema: M4aEventPageSchema } },
});

// ---- The runs of M4a, commands (ADR 0057, Delivery PR 5b) ----

const M4A_COMMAND_NOTES =
  'Only the owner may call it, with a signed-in cookie session (an API token never can), and `runs:execute` alone is not enough. The checks come in this order: the origin, the session, the permission, the owner role, the step-up where one is needed, then the body and the path against the contract; a request that fails one of them reaches no store. **In this build no execution is composed: every request that passes them answers 503 `m4a_disabled` (`details.reason: build_disabled`), writes nothing, reads no run, and says nothing about whether one exists.** What follows is what a command does where an execution is composed (the emulator of the receiver on a test stand; no host is ever contacted). The command is derived on the server from this route, the session and the validated body, never from a field of the client: the server chooses every identifier, plans the run itself and checks the session again under the locks of the run, the key and the slot, a repeat included (a live session of an active owner of the same credential epoch, and a fresh step-up where one is needed). The authority of the session is sealed for exactly that command (its body, and for a rollback the run of its path): it can stand for nothing else. A repeat of the idempotency key with the same content by the same person returns what it recorded, writes nothing and asks the receiver nothing; a key used with other content, or by another person, is 409 `m4a_idempotency_mismatch`. Every identifier of the path and the body is a UUID in its lower-case form: another spelling is 400 `validation_failed`, never folded. Errors: 400 `validation_failed` (`details.issues` names only the paths and the kinds of the problems), 400 `m4a_self_approval_unconfirmed` for an approval by the owner of their own request without `confirmSelfApproval: true` (nothing is written), 401, 403 `forbidden` or `step_up_required`, 404 for an unknown run, 409 with an M4a code (`M4aError`, its text from the catalogue and its closed details; `m4a_guard_held` names the attempt that holds the slot) or `conflict` when the run is not in a state that allows the command (a revocation of an approval not granted yet among them), 503 `m4a_disabled`, and 503 `write_unknown` when the commit is not known to have happened: nothing about a send follows from it; repeat the request with the same key, then read the run. A failure inside the server is 500 `internal_error`, and neither the answer nor the server log carries what the database said.';

export const createM4aRunRoute = defineRoute({
  operationId: 'createM4aRun',
  method: 'post',
  path: '/runs/m4a',
  tags: ['runs'],
  summary: 'Ask for a run of the M4a lab action',
  description: `Asks for a run of \`lab.marker.create.v1\` on the configured disposable target. The body is only the idempotency key: the server plans the run, and the run waits for an approval (\`awaiting_approval\`). 201 for a new run, 200 for a repeat of the key (the run of the first request, as it is now). ${M4A_COMMAND_NOTES}`,
  auth: 'session',
  permission: 'runs:execute',
  ownerOnly: true,
  request: { body: CreateM4aRunRequestSchema },
  responses: {
    200: {
      description: 'The run this key asked for before, as it is now.',
      schema: M4aRunViewSchema,
    },
    201: { description: 'The new run, waiting for its approval.', schema: M4aRunViewSchema },
  },
});

export const requestM4aRollbackRoute = defineRoute({
  operationId: 'requestM4aRollback',
  method: 'post',
  path: '/runs/{id}/rollback',
  tags: ['runs'],
  summary: 'Ask for the rollback of an M4a run',
  description: `Asks for a new, linked run of \`lab.marker.remove.v1\` that undoes the successful create attempt \`sourceAttemptId\` of the run in the path; it needs an approval of its own. The attempt must be the one of that run: the store checks it inside the transaction that writes the request, before anything is written, and again for a repeat; an attempt of another run, or none, is 409 \`m4a_rollback_unavailable\`. 201 for the new rollback run, 200 for a repeat of the key; the answer is the view of the rollback run, not of the run in the path. ${M4A_COMMAND_NOTES}`,
  auth: 'session',
  permission: 'runs:execute',
  ownerOnly: true,
  request: { params: M4aCommandRunIdParamsSchema, body: RequestM4aRollbackRequestSchema },
  responses: {
    200: {
      description: 'The rollback run this key asked for before, as it is now.',
      schema: M4aRunViewSchema,
    },
    201: {
      description: 'The new rollback run, waiting for its approval.',
      schema: M4aRunViewSchema,
    },
  },
});

export const decideM4aRunRoute = defineRoute({
  operationId: 'decideM4aRun',
  method: 'post',
  path: '/runs/{id}/decisions',
  tags: ['runs'],
  summary: 'Approve, reject or revoke an M4a run, or resolve its lost attempt',
  description: `\`approve\` names the plan hash and the envelope hash it saw (\`confirmSelfApproval\` when the owner approves their own request) and moves the run on; \`reject\` ends it; \`revoke\` asks to revoke the granted approval, which stays \`pending\` until the receiver orders it (the answer never says it took effect on its own: the view shows what was recorded; a repeat of the same revocation replays it and is not passed to the receiver again); \`resolve_no_effect\` releases the guard of the run's \`lost\` attempt on evidence the server already holds (\`evidenceId\`), and the attempt stays \`lost\`. \`approve\` and \`resolve_no_effect\` need a fresh step-up (\`x-sw-step-up-when\`), \`reject\` and \`revoke\` do not. The answer is the view of the run. ${M4A_COMMAND_NOTES}`,
  auth: 'session',
  permission: 'runs:execute',
  ownerOnly: true,
  stepUpWhen: { field: 'decision', values: ['approve', 'resolve_no_effect'] },
  request: { params: M4aCommandRunIdParamsSchema, body: M4aDecisionRequestSchema },
  responses: { 200: { description: 'The run after the decision.', schema: M4aRunViewSchema } },
});

/** Routes any signed-in user may call without a permission. Everything else under `session` names one. */
export const ROUTES_OPEN_TO_ANY_SESSION: readonly string[] = [
  'getMe',
  'getUpdates',
  'getDashboardAttention',
  'changePassword',
  'stepUp',
  'listMySessions',
  'revokeMySession',
  'revokeOtherSessions',
  'listMyTokens',
  'revokeMyToken',
  'updatePreferences',
];

/** Every route of the public API. The server binds its handlers to these definitions. */
// ---- Baseline checks (ADR 0045) ----

const BASELINE_ERRORS =
  'Errors: 400 `validation_failed` (the body; for a document each problem is also listed by `POST /baselines/validate` with its line), 404, 409 `conflict` (a built-in baseline cannot be changed or deleted, the name is taken, `expectedVersion` is not the current version).';

const BASELINE_RUN_ERRORS =
  'Errors: 404, 409 `conflict` (`details.reason`: `no_baseline` when nothing is assigned and none is given, `already_running` when a run of this server is queued or going on), 423 `vault_sealed` (nothing was queued), 429 `rate_limited`. A server that cannot be reached (no pinned host key, no access entry, the host key changed, a login refused, an expired secret) is not an error of the request: the run is queued and ends as `error` with `errorCode`, and a fleet request lists the servers it left out in `skipped`.';

export const getBaselineCatalogueRoute = defineRoute({
  operationId: 'getBaselineCatalogue',
  method: 'get',
  path: '/baseline-catalogue',
  tags: ['baselines'],
  summary: 'The observations a baseline may use',
  description:
    'The closed catalogue: every kind of observation with its parameters, the fields it reports and whether it needs root, the comparators, and the categories. A baseline picks a kind and one of its fields and says what the field must be.',
  auth: 'any',
  permission: 'servers:read',
  responses: { 200: { description: 'The catalogue.', schema: ObservationCatalogueSchema } },
});

export const listBaselinesRoute = defineRoute({
  operationId: 'listBaselines',
  method: 'get',
  path: '/baselines',
  tags: ['baselines'],
  summary: 'The baselines',
  description:
    'The built-in baselines and those of this instance, with what each is assigned to and how many servers use it.',
  auth: 'any',
  permission: 'servers:read',
  responses: { 200: { description: 'The baselines, by name.', schema: BaselineListSchema } },
});

export const validateBaselineRoute = defineRoute({
  operationId: 'validateBaseline',
  method: 'post',
  path: '/baselines/validate',
  tags: ['baselines'],
  summary: 'Check a baseline document without saving it',
  description:
    'Parses the text as YAML (JSON is YAML), checks it against the schema, the catalogue and the rules of the comparators, and lists every problem with the line and column it was found at. Nothing is stored and nothing touches a server.',
  auth: 'any',
  permission: 'servers:read',
  request: { body: ValidateBaselineRequestSchema },
  responses: { 200: { description: 'The verdict.', schema: ValidateBaselineResultSchema } },
});

export const createBaselineRoute = defineRoute({
  operationId: 'createBaseline',
  method: 'post',
  path: '/baselines',
  tags: ['baselines'],
  summary: 'Add a baseline',
  description: `Creates a baseline with its first version from the text. ${BASELINE_ERRORS}`,
  auth: 'session',
  permission: 'servers:write',
  stepUp: true,
  request: { body: CreateBaselineRequestSchema },
  responses: { 201: { description: 'The baseline.', schema: BaselineViewSchema } },
});

export const getBaselineRoute = defineRoute({
  operationId: 'getBaseline',
  method: 'get',
  path: '/baselines/{id}',
  tags: ['baselines'],
  summary: 'One baseline with its document and versions',
  description:
    'The document of the current version (or of the `version` asked for) as it was written, with its comments, and the list of versions.',
  auth: 'any',
  permission: 'servers:read',
  request: { params: BaselineIdParamsSchema, query: BaselineViewQuerySchema },
  responses: { 200: { description: 'The baseline.', schema: BaselineViewSchema } },
});

export const updateBaselineRoute = defineRoute({
  operationId: 'updateBaseline',
  method: 'put',
  path: '/baselines/{id}',
  tags: ['baselines'],
  summary: 'Change a baseline',
  description: `A changed document becomes a new version and the old one stays, so a run can always be read against the version it ran with. A document that is the same as the current one changes nothing. ${BASELINE_ERRORS}`,
  auth: 'session',
  permission: 'servers:write',
  stepUp: true,
  request: { params: BaselineIdParamsSchema, body: UpdateBaselineRequestSchema },
  responses: { 200: { description: 'The baseline after the change.', schema: BaselineViewSchema } },
});

export const deleteBaselineRoute = defineRoute({
  operationId: 'deleteBaseline',
  method: 'delete',
  path: '/baselines/{id}',
  tags: ['baselines'],
  summary: 'Delete a baseline',
  description: `Its versions and assignments go with it; the runs that were made against it stay and say which baseline and version they ran with. ${BASELINE_ERRORS}`,
  auth: 'session',
  permission: 'servers:write',
  stepUp: true,
  request: { params: BaselineIdParamsSchema },
  responses: { 204: { description: 'The baseline is gone.', schema: z.undefined(), empty: true } },
});

export const setBaselineAssignmentsRoute = defineRoute({
  operationId: 'setBaselineAssignments',
  method: 'put',
  path: '/baselines/{id}/assignments',
  tags: ['baselines'],
  summary: 'Say which servers and tags a baseline applies to',
  description: `Replaces the assignments of this baseline. A server or tag that another baseline had is moved here. ${BASELINE_ERRORS}`,
  auth: 'session',
  permission: 'servers:write',
  stepUp: true,
  request: { params: BaselineIdParamsSchema, body: SetBaselineAssignmentsRequestSchema },
  responses: {
    200: { description: 'The baseline after the change.', schema: BaselineSummarySchema },
  },
});

export const startServerBaselineRunRoute = defineRoute({
  operationId: 'startServerBaselineRun',
  method: 'post',
  path: '/servers/{id}/baseline-runs',
  tags: ['baselines'],
  summary: 'Check one server against its baseline',
  description: `Queues a check for the selected SSH destination revision and returns at once; poll \`GET /baseline-runs/{id}\`. The check does not follow a changed destination. The server is reached with its stored access entries (the pinned host key is required), one read-only script is run in one SSH session, and nothing is changed on the server. ${BASELINE_RUN_ERRORS}`,
  auth: 'session',
  permission: 'servers:exec',
  stepUp: true,
  request: { params: ServerIdParamsSchema, body: StartServerBaselineRunRequestSchema },
  responses: { 201: { description: 'The queued run.', schema: CheckRunSummarySchema } },
});

export const startBaselineRunsRoute = defineRoute({
  operationId: 'startBaselineRuns',
  method: 'post',
  path: '/baseline-runs',
  tags: ['baselines'],
  summary: 'Check several servers, or the whole fleet',
  description: `Queues one run per server for its selected SSH destination revision and returns at once. The servers are worked on at most \`SW_CHECKS_PARALLELISM\` at a time, one run per server at a time. With \`all\`, every server that has a baseline assigned. ${BASELINE_RUN_ERRORS}`,
  auth: 'session',
  permission: 'servers:exec',
  stepUp: true,
  request: { body: StartBaselineRunsRequestSchema },
  responses: { 201: { description: 'The queued runs.', schema: StartBaselineRunsResultSchema } },
});

export const listServerBaselineRunsRoute = defineRoute({
  operationId: 'listServerBaselineRuns',
  method: 'get',
  path: '/servers/{id}/baseline-runs',
  tags: ['baselines'],
  summary: 'The runs of one server',
  description:
    'Newest first, without the results. At most `SW_CHECKS_KEEP_RUNS` runs of a server are kept; older ones are deleted when a new one finishes.',
  auth: 'any',
  permission: 'servers:read',
  request: { params: ServerIdParamsSchema, query: CheckRunListQuerySchema },
  responses: { 200: { description: 'One page of runs.', schema: CheckRunListSchema } },
});

export const getBaselineRunRoute = defineRoute({
  operationId: 'getBaselineRun',
  method: 'get',
  path: '/baseline-runs/{id}',
  tags: ['baselines'],
  summary: 'One run with its results',
  description:
    'Every check with its status, what was observed, what was expected, why it did not pass and the hint. No secret is in a result: the script never reads one.',
  auth: 'any',
  permission: 'servers:read',
  request: { params: CheckRunIdParamsSchema },
  responses: { 200: { description: 'The run.', schema: CheckRunViewSchema } },
});

export const diffBaselineRunRoute = defineRoute({
  operationId: 'diffBaselineRun',
  method: 'get',
  path: '/baseline-runs/{id}/diff',
  tags: ['baselines'],
  summary: 'What changed since the previous run',
  description:
    'The drift of one server: the checks whose status got worse or better, the checks whose observed text, flag or list changed (a number only while the check is not passing), and the checks that exist in one baseline only. With `against=previous` (the default), only completed runs of the same known SSH destination revision qualify. An explicit ID compares stored runs of the same server without using SSH. "No differences" is a result (`identical: true`).',
  auth: 'any',
  permission: 'servers:read',
  request: { params: CheckRunIdParamsSchema, query: CheckRunDiffQuerySchema },
  responses: { 200: { description: 'The differences.', schema: CheckRunDiffSchema } },
});

export const getBaselineFleetRoute = defineRoute({
  operationId: 'getBaselineFleet',
  method: 'get',
  path: '/baseline-fleet',
  tags: ['baselines'],
  summary: 'The state of the fleet against its baselines',
  description:
    'Every server with the baseline that applies to it, the newest finished run of its current SSH destination revision and whether it got better or worse, and the totals. Runs from older or unknown revisions remain in history, not in current fleet status.',
  auth: 'any',
  permission: 'servers:read',
  responses: { 200: { description: 'The fleet.', schema: BaselineFleetSchema } },
});

const CONSOLE_ERRORS =
  "Besides the codes of the panel reads (409 `panel_not_connected`, 409 `panel_unsupported_version`, 502 `panel_unauthorized`, 502 `panel_unreachable`, 504 `panel_timeout`, 429 `panel_rate_limited`, 423 `vault_sealed`): 400 `validation_failed` with `details.issues` naming each field of the request that is wrong, 404 `console_operation_unknown`, 403 `console_operation_blocked` (a write, or a read that is never sent; `details.reason`), 403 `console_user_data_disabled`, 403 `step_up_required` for an operation about people, 502 `console_response_too_large`, 502 `console_response_unsupported`, 429 `rate_limited` (this console's own limit per user).";

export const listPanelConsoleOperationsRoute = defineRoute({
  operationId: 'listPanelConsoleOperations',
  method: 'get',
  path: '/panel/api-console/operations',
  tags: ['panel'],
  summary: "The operations of the panel's API",
  description:
    'Every operation of the frozen API description of the panel (3.4.11) that ships with this server: its path, method, group, parameters, whether it is open, about people, blocked or not a read, and whether it needs an administrator session. Nothing is asked of the panel to build it, so it works while no panel is connected. `settings` says whether the operations about people can be sent at all.',
  auth: 'any',
  permission: 'panel:read',
  responses: { 200: { description: 'The catalogue.', schema: PanelConsoleCatalogueSchema } },
});

export const getPanelConsoleOperationRoute = defineRoute({
  operationId: 'getPanelConsoleOperation',
  method: 'get',
  path: '/panel/api-console/operations/{operationId}',
  tags: ['panel'],
  summary: 'One operation with its schemas',
  description:
    'The operation of the catalogue and, in addition, the JSON Schema of its request body and of its successful answer with every reference followed (a recursive schema is cut where it repeats). 404 `console_operation_unknown` for an id that is not in the catalogue.',
  auth: 'any',
  permission: 'panel:read',
  request: { params: PanelConsoleOperationParamsSchema },
  responses: {
    200: { description: 'The operation.', schema: PanelConsoleOperationDetailSchema },
  },
});

export const sendPanelConsoleRequestRoute = defineRoute({
  operationId: 'sendPanelConsoleRequest',
  method: 'post',
  path: '/panel/api-console/requests',
  tags: ['panel'],
  summary: 'Send a read request to the panel',
  description: `Sends one GET to the connected panel with the stored token and returns what the panel answered, whatever its status, masked. The request names an operation of the catalogue and its parameters; it is never a URL or a header, so the target is always the connected panel and a path of the catalogue with the checked values filled in. Anything that is not a GET, not in the catalogue, or marked blocked is refused. The body is masked before it leaves this server (REALITY keys, short ids, passwords, tokens, the access material of users) and cut to \`SW_PANEL_CONSOLE_MAX_BODY_KIB\`. Operations about people are refused (403 \`console_user_data_disabled\`) unless \`SW_PANEL_CONSOLE_USER_DATA=true\`, and then need \`vault:reveal\` and a fresh second factor; their answers also hide names, mail, device ids and addresses. Rate limited per user (\`SW_PANEL_CONSOLE_RATE_PER_MINUTE\`). Recorded as \`panel.console.request\` (the operation, the path with its placeholders, the names of the query parameters, the status, the time and how many values were masked; never a value, the token or the body). A session only: a token cannot hold the permission. ${CONSOLE_ERRORS}`,
  auth: 'session',
  permission: 'panel:console',
  request: { body: PanelConsoleRequestSchema },
  responses: {
    200: { description: 'What the panel answered, masked.', schema: PanelConsoleResultSchema },
  },
});

export const routes = [
  healthRoute,
  readyRoute,
  versionRoute,
  updatesRoute,
  openApiRoute,
  getSetupStatusRoute,
  createOwnerRoute,
  loginRoute,
  totpRoute,
  totpEnrollmentRoute,
  totpConfirmRoute,
  logoutRoute,
  meRoute,
  stepUpRoute,
  acceptInvitationRoute,
  changePasswordRoute,
  listUsersRoute,
  createUserRoute,
  updateUserRoute,
  deleteUserRoute,
  updatePreferencesRoute,
  resetCredentialsRoute,
  vaultStatusRoute,
  initializeVaultRoute,
  unsealVaultRoute,
  sealVaultRoute,
  listSecretsRoute,
  createSecretRoute,
  updateSecretRoute,
  deleteSecretRoute,
  revealSecretRoute,
  changeVaultPassphraseRoute,
  rotateRecoveryKeyRoute,
  rotateKekRoute,
  rotateDataKeysRoute,
  rolesRoute,
  listAuditRoute,
  verifyAuditChainRoute,
  exportAuditRoute,
  createAuditCheckpointRoute,
  verifyAuditCheckpointRoute,
  listMySessionsRoute,
  revokeMySessionRoute,
  revokeOtherSessionsRoute,
  listSessionsRoute,
  revokeSessionRoute,
  revokeUserSessionsRoute,
  listMyTokensRoute,
  revokeMyTokenRoute,
  createTokenRoute,
  listTokensRoute,
  revokeTokenRoute,
  listPluginsRoute,
  enablePluginRoute,
  disablePluginRoute,
  checkPluginRoute,
  getPluginConfigRoute,
  updatePluginConfigRoute,
  getPluginSidecarRoute,
  pluginGatewayRoute,
  listServersRoute,
  createServerRoute,
  getServerRoute,
  updateServerRoute,
  deleteServerRoute,
  pinHostKeyRoute,
  revokeHostKeyRoute,
  addAccessRoute,
  updateAccessRoute,
  removeAccessRoute,
  scanHostKeyRoute,
  acceptHostKeyRoute,
  verifyAccessRoute,
  refreshFactsRoute,
  getFactsRoute,
  listSecretDestinationsRoute,
  approveSecretDestinationRoute,
  revokeSecretDestinationRoute,
  getEnrollmentRoute,
  confirmHostKeyRoute,
  runEnrollmentPreflightRoute,
  listScriptsRoute,
  getScriptRoute,
  createScriptRoute,
  updateScriptRoute,
  deleteScriptRoute,
  createCommandRunRoute,
  listCommandRunsRoute,
  getCommandRunRoute,
  getCommandOutputRoute,
  cancelCommandRunRoute,
  listArtifactsRoute,
  getArtifactRoute,
  getArtifactVersionRoute,
  downloadArtifactRoute,
  downloadArtifactVersionRoute,
  listServerArtifactsRoute,
  pushArtifactRoute,
  verifyServerArtifactRoute,
  removeServerArtifactRoute,
  getPanelConnectionRoute,
  connectPanelRoute,
  connectPanelWithTokenRoute,
  testPanelRoute,
  disconnectPanelRoute,
  getPanelOverviewRoute,
  listPanelNodesRoute,
  listPanelHostsRoute,
  listPanelConfigProfilesRoute,
  getPanelConfigProfileRoute,
  getPanelComputedConfigRoute,
  listPanelInternalSquadsRoute,
  listPanelExternalSquadsRoute,
  listPanelSubscriptionTemplatesRoute,
  getPanelSubscriptionSettingsRoute,
  listPanelSnippetsRoute,
  listPanelNodePluginsRoute,
  getPanelInfraRoute,
  listPanelApiTokensRoute,
  getConventionRulesRoute,
  runConventionChecksRoute,
  getLastConventionRunRoute,
  getConventionPackRoute,
  putConventionPackRoute,
  resetConventionPackRoute,
  listConventionPackVersionsRoute,
  validateConventionPackRoute,
  runReconciliationRoute,
  getLastReconciliationRoute,
  getImpactTargetRoute,
  calculatePanelImpactRoute,
  listPanelSnapshotsRoute,
  createPanelSnapshotRoute,
  getPanelSnapshotRoute,
  deletePanelSnapshotRoute,
  diffPanelSnapshotRoute,
  exportPanelSnapshotRoute,
  getBaselineCatalogueRoute,
  listBaselinesRoute,
  validateBaselineRoute,
  createBaselineRoute,
  getBaselineRoute,
  updateBaselineRoute,
  deleteBaselineRoute,
  setBaselineAssignmentsRoute,
  startServerBaselineRunRoute,
  startBaselineRunsRoute,
  listServerBaselineRunsRoute,
  getBaselineRunRoute,
  diffBaselineRunRoute,
  getBaselineFleetRoute,
  getDashboardAttentionRoute,
  getDashboardFleetRoute,
  getM4aRunRoute,
  listM4aRunEventsRoute,
  createM4aRunRoute,
  requestM4aRollbackRoute,
  decideM4aRunRoute,
  listPanelConsoleOperationsRoute,
  getPanelConsoleOperationRoute,
  sendPanelConsoleRequestRoute,
] as const;

/** Errors every route may return, documented once. */
export const commonErrors = { default: ERROR } as const;
