import { HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  type ConfirmHostKeyRequest,
  ENROLLMENT_INSTALLER_VERSION,
  ENROLLMENT_PREFLIGHT_DEADLINE_MS,
  type EnrollmentAttempt,
  type EnrollmentAttemptState,
  type EnrollmentLoginError,
  type EnrollmentPreflightRequest,
  type EnrollmentReport,
  EnrollmentReportSchema,
  type EnrollmentState,
  type HostKeyConfirmation,
} from '@swellwright/contracts';
import { type Database, Prisma } from '@swellwright/db';
import {
  ENROLLMENT_PROBE_SCRIPT_SHA256,
  runEnrollmentPreflight,
  type PreflightRun,
} from '@swellwright/ssh';

import { AuditService } from '../audit/audit.service.js';
import { type RequestMeta, requireDatabase } from '../auth/context.js';
import { WindowLimiter } from '../auth/rate-limit.js';
import { type AppConfig } from '../config.js';
import {
  CodedHttpException,
  codeOfHttpException,
  DestinationChangedException,
  RateLimitedException,
} from '../http.js';
import { ServersService, type Actor } from '../servers/servers.service.js';
import { isLoginFailure, sshProblem, SshService } from '../servers/ssh.service.js';
import { SERVERS_LOCK_KEY } from '../servers/locks.js';
import { CLOCK, CONFIG, DATABASE } from '../tokens.js';

/**
 * How long an attempt with no recorded end is taken to be under way: the deadline of the whole check and a margin for
 * the writes around it. After that it is `lost`: the login may or may not have happened, and it is never repeated.
 */
export const ENROLLMENT_IN_FLIGHT_MS = ENROLLMENT_PREFLIGHT_DEADLINE_MS + 30_000;

/** What is left of the deadline for the one command after the connection is open: a margin for closing it. */
const COMMAND_MARGIN_MS = 3_000;

/** What the answer says when the host key could not be read: fixed sentences, never text the server or the network sent. */
const SCAN_FAILURE_MESSAGES: Readonly<Partial<Record<string, string>>> = {
  ssh_connect_failed: 'The server could not be reached to read its host key. Nothing was pinned.',
  ssh_timeout: 'The server did not answer in time to show its host key. Nothing was pinned.',
};
/** The codes of a failure of the SSH layer that the scan adapter throws; each answers with a fixed sentence here. */
const SCAN_SSH_CODES: ReadonlySet<string> = new Set([
  'ssh_connect_failed',
  'ssh_timeout',
  'ssh_failed',
  'ssh_auth_failed',
  'ssh_key_invalid',
]);
const SCAN_FAILURE_FALLBACK = 'The host key of the server could not be read. Nothing was pinned.';

/** One spelling of a UUID, for locks, comparisons and records. */
const canonicalId = (id: string): string => id.toLowerCase();

const codeOf = (error: unknown): string =>
  error instanceof HttpException ? codeOfHttpException(error) : 'internal_error';

/** What the single login came to, before it is recorded. */
type Finish =
  | { readonly outcome: 'checked'; readonly run: Extract<PreflightRun, { kind: 'read' }> }
  | { readonly outcome: 'unreadable'; readonly reason: string }
  | { readonly outcome: 'login_failed'; readonly loginError: EnrollmentLoginError };

const LOGIN_ERROR_FOR: Readonly<Record<string, EnrollmentLoginError>> = {
  ssh_connect_failed: 'unreachable',
  ssh_timeout: 'timeout',
  ssh_auth_failed: 'authentication_failed',
};

const BodySchema = EnrollmentReportSchema.pick({
  os: true,
  interpreter: true,
  serverTime: true,
  checks: true,
  refusals: true,
});

interface ConfirmationRow {
  readonly destinationRevision: number;
  readonly algorithm: string;
  readonly fingerprintSha256: string;
  readonly confirmedByName: string | null;
  readonly confirmedAt: Date;
}

interface AttemptRow {
  readonly id: string;
  readonly requestId: string;
  readonly serverId: string;
  readonly accessId: string;
  readonly destinationRevision: number;
  readonly fingerprintSha256: string;
  readonly requestedAt: Date;
}

interface ResultRow {
  readonly finishedAt: Date;
  readonly durationMs: number;
  readonly outcome: string;
  readonly errorCode: string | null;
  readonly loginError: string | null;
  readonly verdict: string | null;
  readonly report: Prisma.JsonValue;
}

/**
 * The first steps of enrolling a clean server from its address, `root` and a stored password (ADR 0060): a person confirms
 * the host key of the server, then one read-only look is made with the stored password, once.
 *
 * What it guarantees, in this order: the intent of an attempt is committed (with its audit event, in one transaction)
 * before the connection is made, so a failing audit store means no connection at all; one request ID is one attempt, in
 * the database, so no repeat of it ever connects again; at most one attempt per server is under way, whichever instance
 * took it; the connection is a single one with a single password attempt and no fallback; and an attempt whose end was
 * not recorded is `lost`, never repeated.
 */
@Injectable()
export class EnrollmentService {
  private readonly limiter: WindowLimiter;

  constructor(
    @Inject(CONFIG) config: AppConfig,
    @Inject(DATABASE) private readonly database: Database | undefined,
    @Inject(CLOCK) private readonly now: () => number,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(ServersService) private readonly servers: ServersService,
    @Inject(SshService) private readonly ssh: SshService,
  ) {
    this.limiter = new WindowLimiter(config.ssh.rateLimitPerMinute, 60_000);
  }

  private get db(): Database['client'] {
    return requireDatabase(this.database).client;
  }

  private limit(actor: Actor): void {
    if (!this.limiter.hit(actor.id)) {
      throw new RateLimitedException(60, 'Too many SSH operations. Try again in a minute.');
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // The state.

  async state(rawServerId: string): Promise<EnrollmentState> {
    const serverId = canonicalId(rawServerId);
    const info = await this.servers.connectionInfo(serverId);
    const [confirmation, attempts, eligibleGrants] = await Promise.all([
      this.currentConfirmation(serverId, info.revision, info.fingerprints),
      this.db.enrollmentPreflightAttempt.findMany({
        where: { serverId },
        orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }],
        take: 20,
        include: { result: true },
      }),
      this.db.serverSecretDestination.findMany({
        where: { serverId, purpose: 'ssh', source: 'confirmed', approvedById: { not: null } },
        select: { secretId: true, approvedRevision: true },
      }),
    ]);
    const approved = new Set(
      eligibleGrants
        .filter((grant) => grant.approvedRevision === info.revision)
        .map((g) => g.secretId),
    );
    const last = attempts[0];
    const reported = attempts.find(
      (row) => row.result !== null && row.result.outcome !== 'refused',
    );
    return {
      serverId,
      destinationRevision: info.revision,
      hostKeyConfirmation:
        confirmation === null
          ? null
          : {
              serverId,
              destinationRevision: confirmation.destinationRevision,
              algorithm: confirmation.algorithm,
              fingerprintSha256: confirmation.fingerprintSha256,
              confirmedBy: confirmation.confirmedByName,
              confirmedAt: confirmation.confirmedAt.toISOString(),
            },
      accessCandidates: info.access.map((entry) => ({
        accessId: entry.id,
        username: entry.username,
        method: entry.method,
        eligible:
          entry.method === 'password' && entry.username === 'root' && entry.sudoSecretId === null,
        approved: approved.has(entry.secretId),
      })),
      lastAttempt: last === undefined ? null : this.attemptView(last, last.result, info.revision),
      lastReport: reported?.result == null ? null : this.reportOf(reported, reported.result),
    };
  }

  private async currentConfirmation(
    serverId: string,
    revision: number,
    fingerprints: readonly string[],
  ) {
    // A confirmation counts only for exactly one pinned key, the one that was confirmed, at this revision.
    const [only] = fingerprints;
    if (only === undefined || fingerprints.length !== 1) return null;
    return this.db.enrollmentConfirmation.findFirst({
      where: { serverId, destinationRevision: revision, fingerprintSha256: only },
      orderBy: [{ confirmedAt: 'desc' }, { id: 'desc' }],
    });
  }

  private attemptView(
    row: AttemptRow,
    result: ResultRow | null,
    currentRevision: number,
  ): EnrollmentAttempt {
    return {
      reportId: row.id,
      requestId: row.requestId,
      accessId: row.accessId,
      destinationRevision: row.destinationRevision,
      current: row.destinationRevision === currentRevision,
      state: this.stateOf(row, result),
      requestedAt: row.requestedAt.toISOString(),
      finishedAt: result?.finishedAt.toISOString() ?? null,
      errorCode: result?.errorCode ?? null,
    };
  }

  private stateOf(row: AttemptRow, result: ResultRow | null): EnrollmentAttemptState {
    if (result !== null) return result.outcome as EnrollmentAttemptState;
    return this.now() - row.requestedAt.getTime() < ENROLLMENT_IN_FLIGHT_MS ? 'reserved' : 'lost';
  }

  /** The report of an attempt that has a result: the columns and the closed body, parsed again on the way out. */
  private reportOf(row: AttemptRow, result: ResultRow): EnrollmentReport {
    const body =
      result.outcome === 'checked'
        ? BodySchema.parse(result.report)
        : { os: null, interpreter: null, serverTime: null, checks: [], refusals: [] };
    return EnrollmentReportSchema.parse({
      reportId: row.id,
      requestId: row.requestId,
      serverId: row.serverId,
      accessId: row.accessId,
      destinationRevision: row.destinationRevision,
      fingerprintSha256: row.fingerprintSha256,
      requestedAt: row.requestedAt.toISOString(),
      finishedAt: result.finishedAt.toISOString(),
      durationMs: result.durationMs,
      outcome: result.outcome,
      loginError: result.loginError,
      verdict: result.verdict,
      ...body,
      installerVersion: ENROLLMENT_INSTALLER_VERSION,
    });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // The confirmation of the host key.

  /**
   * A person confirms the key of the server: it is read again, must be exactly the fingerprint the person saw, is pinned
   * as `accept` pins it (a different key needs `replace`), and the confirmation is recorded for the revision the pinning
   * leaves, with its audit event. No other pinned key may remain: the check connects only to a key that was confirmed.
   */
  async confirmHostKey(
    actor: Actor,
    rawServerId: string,
    request: ConfirmHostKeyRequest,
    meta: RequestMeta,
  ): Promise<HostKeyConfirmation> {
    const serverId = canonicalId(rawServerId);
    this.limit(actor);
    const info = await this.servers.connectionInfo(serverId);
    if (info.revision !== request.expectedRevision) {
      throw new DestinationChangedException(
        'The address, the SSH port or the pinned host keys of the server changed since they were shown. Scan the key again.',
        { serverId, expectedRevision: request.expectedRevision, revision: info.revision },
      );
    }
    let scanned;
    try {
      scanned = await this.ssh.scanHostKey(info.address, info.port, info.hostKeyTypes);
    } catch (error) {
      // What the server (or the network) said is not passed on: a closed code and a fixed sentence, in the answer and
      // in the audit record alike. Only a failure of the SSH layer is turned into one; a refusal the API wrote itself
      // (an address the policy does not allow) and a defect stay what they are.
      // `SshService.scanHostKey` has already turned a failure of the SSH layer into a `CodedHttpException` that carries the
      // layer's own text and details: that one is recognised by its closed code, not by the class of the original error.
      const adapted =
        error instanceof CodedHttpException && SCAN_SSH_CODES.has(error.apiCode)
          ? { status: error.getStatus(), code: error.apiCode }
          : null;
      const problem = adapted ?? sshProblem(error);
      await this.audit.note({
        action: 'enrollment.host_key.confirmed',
        outcome: 'failure',
        actor,
        object: { type: 'server', id: serverId },
        details: { error_code: problem?.code ?? codeOf(error) },
        meta,
      });
      if (problem === null) throw error;
      throw new CodedHttpException(
        problem.status,
        problem.code,
        SCAN_FAILURE_MESSAGES[problem.code] ?? SCAN_FAILURE_FALLBACK,
      );
    }
    if (scanned.fingerprintSha256 !== request.fingerprintSha256) {
      await this.audit.note({
        action: 'enrollment.host_key.confirmed',
        outcome: 'failure',
        actor,
        object: { type: 'server', id: serverId },
        details: {
          error_code: 'host_key_mismatch',
          confirmed: request.fingerprintSha256,
          fingerprint: scanned.fingerprintSha256,
        },
        meta,
      });
      throw new CodedHttpException(
        409,
        'host_key_mismatch',
        'The server now shows another host key than the one that was confirmed. Nothing was pinned: scan it again and check the new fingerprint.',
        { expected: [request.fingerprintSha256], actual: scanned.fingerprintSha256 },
      );
    }
    // Pinning and confirmation are one transaction under the exclusive lock of the servers: the revision the
    // confirmation is bound to is the one the pinning leaves, no other revision can slip in between, and nothing stands
    // when any part fails.
    const holder: { record?: { row: ConfirmationRow; created: boolean } } = {};
    const pinned = await this.servers.acceptScannedKey(
      actor,
      serverId,
      scanned,
      request.replace === true,
      meta,
      info.revision,
      request.expectedRevision,
      async (tx, state) => {
        if (
          state.pinnedFingerprints.length !== 1 ||
          state.pinnedFingerprints[0] !== request.fingerprintSha256
        ) {
          throw new CodedHttpException(
            409,
            'host_key_replace_required',
            'Other host keys are still pinned for this server. The check connects only to the one key that was confirmed: revoke the others first.',
            { pinned: state.pinnedFingerprints },
          );
        }
        const key = {
          serverId,
          destinationRevision: state.revision,
          fingerprintSha256: request.fingerprintSha256,
          confirmedById: actor.id,
        };
        const existing = await tx.enrollmentConfirmation.findFirst({ where: key });
        if (existing) {
          holder.record = { row: existing, created: false };
          return;
        }
        const seq = await this.audit.recordSequenced(
          {
            action: 'enrollment.host_key.confirmed',
            outcome: 'success',
            actor,
            object: { type: 'server', id: serverId },
            details: {
              algorithm: scanned.algorithm,
              fingerprint: request.fingerprintSha256,
              destination_revision: state.revision,
              pinned_created: state.created,
              pinned_replaced: state.replaced,
            },
            meta,
          },
          tx,
        );
        const row = await tx.enrollmentConfirmation.create({
          data: {
            id: globalThis.crypto.randomUUID(),
            ...key,
            algorithm: scanned.algorithm,
            confirmedByName: actor.name.slice(0, 64),
            confirmedAt: new Date(this.now()),
            auditSeq: seq,
          },
        });
        holder.record = { row, created: true };
      },
    );
    const recorded = holder.record;
    if (recorded === undefined) throw new Error('The confirmation was not recorded.');
    return {
      serverId,
      destinationRevision: recorded.row.destinationRevision,
      algorithm: recorded.row.algorithm,
      fingerprintSha256: recorded.row.fingerprintSha256,
      confirmedBy: recorded.row.confirmedByName,
      confirmedAt: recorded.row.confirmedAt.toISOString(),
      created: recorded.created,
      pinned: { created: pinned.created, replaced: pinned.replaced },
    };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // The check.

  async preflight(
    actor: Actor,
    rawServerId: string,
    rawRequest: EnrollmentPreflightRequest,
    meta: RequestMeta,
  ): Promise<EnrollmentReport> {
    // The same UUID in another letter case is the same server, entry and request: the lock, the comparisons and the audit
    // object all use one spelling.
    const serverId = canonicalId(rawServerId);
    const request: EnrollmentPreflightRequest = {
      ...rawRequest,
      accessId: canonicalId(rawRequest.accessId),
      requestId: canonicalId(rawRequest.requestId),
    };
    this.limit(actor);
    const reservation = await this.reserve(actor, serverId, request, meta);
    if (reservation.kind === 'replay') return reservation.report;
    const { attempt, fingerprint, accessRevision } = reservation;
    const started = attempt.requestedAt.getTime();
    let finish: Finish;
    try {
      finish = await this.login(attempt, fingerprint, accessRevision);
    } catch (error) {
      // Nothing was sent to the server (a sealed vault, an expired or unapproved secret, a changed destination, an
      // address the policy refuses, a key that is not the pinned one): recorded as a refusal, and the refusal is raised.
      if (error instanceof HttpException) {
        await this.finishRefused(attempt, started, codeOf(error), meta, actor).catch(
          () => undefined,
        );
      }
      throw error;
    }
    return this.finish(actor, attempt, started, finish, meta);
  }

  /**
   * Commits the intent of one attempt, with its audit event, in one transaction under the lock of the server. Before it:
   * the replay of a request that has an attempt already, the refusals that need no record (the server is not in the state
   * the person saw), and the single attempt per server. Nothing here connects.
   */
  private async reserve(
    actor: Actor,
    serverId: string,
    request: EnrollmentPreflightRequest,
    meta: RequestMeta,
  ): Promise<
    | { kind: 'replay'; report: EnrollmentReport }
    | { kind: 'reserved'; attempt: AttemptRow; fingerprint: string; accessRevision: number }
  > {
    const requested = new Date(this.now());
    return this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`enrollment:${serverId}`}::text, 0))`;
      const existing = await tx.enrollmentPreflightAttempt.findUnique({
        where: { requestId: request.requestId },
        include: { result: true },
      });
      if (existing) return { kind: 'replay', report: this.replay(existing, serverId, request) };
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${SERVERS_LOCK_KEY})`;
      const server = await tx.server.findUnique({
        where: { id: serverId },
        include: {
          hostKeys: true,
          access: { where: { id: request.accessId } },
        },
      });
      if (!server) throw new NotFoundException('There is no such server.');
      if (server.sshDestinationRevision !== request.expectedRevision) {
        throw new DestinationChangedException(
          'The operation does not name the current SSH destination revision. Nothing was sent.',
          {
            serverId,
            expectedRevision: request.expectedRevision,
            revision: server.sshDestinationRevision,
          },
        );
      }
      const entry = server.access[0];
      if (!entry) throw new NotFoundException('There is no such access entry on this server.');
      if (entry.method !== 'password' || entry.username !== 'root' || entry.sudoSecretId !== null) {
        throw new CodedHttpException(
          409,
          'enrollment_access_unsupported',
          'The check logs in as root with a stored password and uses no other kind of entry.',
        );
      }
      const [pinned] = server.hostKeys;
      if (pinned === undefined) {
        throw new CodedHttpException(
          409,
          'host_key_not_pinned',
          'No host key is pinned for this server. Scan its host key and confirm the fingerprint first.',
        );
      }
      const confirmation =
        server.hostKeys.length === 1
          ? await tx.enrollmentConfirmation.findFirst({
              where: {
                serverId,
                destinationRevision: server.sshDestinationRevision,
                fingerprintSha256: pinned.fingerprintSha256,
              },
              select: { id: true },
            })
          : null;
      if (confirmation === null) {
        throw new CodedHttpException(
          409,
          'enrollment_host_key_unconfirmed',
          'No person confirmed the pinned host key of this server at its current revision, or other keys are pinned too. Confirm the key first.',
        );
      }
      const busy = await tx.enrollmentPreflightAttempt.findFirst({
        where: {
          serverId,
          requestedAt: { gt: new Date(requested.getTime() - ENROLLMENT_IN_FLIGHT_MS) },
          result: { is: null },
        },
        select: { id: true },
      });
      if (busy) {
        throw new CodedHttpException(
          409,
          'enrollment_busy',
          'A check of this server is under way. Wait for it to end.',
          { reportId: busy.id },
        );
      }
      const id = globalThis.crypto.randomUUID();
      const seq = await this.audit.recordSequenced(
        {
          action: 'enrollment.preflight.intended',
          outcome: 'success',
          actor,
          object: { type: 'server', id: serverId },
          details: {
            report_id: id,
            request_id: request.requestId,
            access_id: request.accessId,
            destination_revision: server.sshDestinationRevision,
            fingerprint: pinned.fingerprintSha256,
            script_sha256: ENROLLMENT_PROBE_SCRIPT_SHA256,
            installer_version: ENROLLMENT_INSTALLER_VERSION,
          },
          meta,
        },
        tx,
      );
      const row = await tx.enrollmentPreflightAttempt.create({
        data: {
          id,
          requestId: request.requestId,
          serverId,
          accessId: request.accessId,
          destinationRevision: server.sshDestinationRevision,
          fingerprintSha256: pinned.fingerprintSha256,
          scriptSha256: ENROLLMENT_PROBE_SCRIPT_SHA256,
          requestedById: actor.id,
          requestedAt: requested,
          auditSeq: seq,
        },
      });
      return {
        kind: 'reserved',
        attempt: row,
        fingerprint: pinned.fingerprintSha256,
        accessRevision: entry.bindingRevision,
      };
    });
  }

  /** What a repeat of a request gets: what was recorded, or the fact that the end is not known. Never a connection. */
  private replay(
    existing: AttemptRow & { result: (ResultRow & { attemptId: string }) | null },
    serverId: string,
    request: EnrollmentPreflightRequest,
  ): EnrollmentReport {
    if (
      existing.serverId !== serverId ||
      existing.accessId !== request.accessId ||
      existing.destinationRevision !== request.expectedRevision
    ) {
      throw new CodedHttpException(
        409,
        'enrollment_request_mismatch',
        'This request ID was used for another server, access entry or revision. Use a new one.',
      );
    }
    if (existing.result === null) {
      if (this.now() - existing.requestedAt.getTime() < ENROLLMENT_IN_FLIGHT_MS) {
        throw new CodedHttpException(
          409,
          'enrollment_busy',
          'This check is under way. Wait for it to end.',
          { reportId: existing.id },
        );
      }
      throw new CodedHttpException(
        409,
        'enrollment_outcome_unknown',
        'The outcome of this check was not recorded: the login may or may not have happened, and it is not repeated for this request. Look at the server before starting another.',
        { reportId: existing.id },
      );
    }
    if (existing.result.outcome === 'refused') {
      throw new CodedHttpException(
        409,
        'enrollment_request_refused',
        'This request was refused before anything was sent. Use a new request ID to try again.',
        { reportId: existing.id, errorCode: existing.result.errorCode },
      );
    }
    return this.reportOf(existing, existing.result);
  }

  /** The one login and the one look. Throws what the layer under it throws for a refusal that sent nothing. */
  private async login(
    attempt: AttemptRow,
    fingerprint: string,
    accessRevision: number,
  ): Promise<Finish> {
    try {
      const run = await this.ssh.withAccessOnce(
        {
          serverId: attempt.serverId,
          accessId: attempt.accessId,
          expectedRevision: attempt.destinationRevision,
          expectedAccessRevision: accessRevision,
        },
        [fingerprint],
        ENROLLMENT_PREFLIGHT_DEADLINE_MS,
        (session, remainingMs) =>
          runEnrollmentPreflight(session.connection, {
            timeoutMs: Math.max(1_000, remainingMs() - COMMAND_MARGIN_MS),
          }),
        // The deadline runs from the commit of the intent, on the clock the SSH layer uses.
        Date.now() - Math.max(0, this.now() - attempt.requestedAt.getTime()),
      );
      return run.kind === 'read'
        ? { outcome: 'checked', run }
        : { outcome: 'unreadable', reason: run.reason };
    } catch (error) {
      if (error instanceof CodedHttpException && isLoginFailure(error.apiCode)) {
        return {
          outcome: 'login_failed',
          loginError: LOGIN_ERROR_FOR[error.apiCode] ?? 'unexpected',
        };
      }
      throw error;
    }
  }

  private async finishRefused(
    attempt: AttemptRow,
    started: number,
    errorCode: string,
    meta: RequestMeta,
    actor: Actor,
  ): Promise<void> {
    await this.db.$transaction(async (tx) => {
      const seq = await this.audit.recordSequenced(
        {
          action: 'enrollment.preflight.finished',
          outcome: 'failure',
          actor,
          object: { type: 'server', id: attempt.serverId },
          details: { report_id: attempt.id, outcome: 'refused', error_code: errorCode },
          meta,
        },
        tx,
      );
      await tx.enrollmentPreflightResult.create({
        data: {
          attemptId: attempt.id,
          finishedAt: new Date(this.now()),
          durationMs: Math.max(0, this.now() - started),
          outcome: 'refused',
          errorCode: errorCode.slice(0, 40),
          auditSeq: seq,
        },
      });
    });
  }

  /** Records how the attempt ended, with its audit event, and answers with the report. A failed write is never retried. */
  private async finish(
    actor: Actor,
    attempt: AttemptRow,
    started: number,
    finish: Finish,
    meta: RequestMeta,
  ): Promise<EnrollmentReport> {
    const finishedAt = new Date(this.now());
    const durationMs = Math.max(0, finishedAt.getTime() - started);
    const body =
      finish.outcome === 'checked'
        ? BodySchema.parse({
            os: finish.run.reading.os,
            interpreter: finish.run.reading.interpreter,
            serverTime: finish.run.reading.serverTime,
            checks: finish.run.reading.checks,
            refusals: finish.run.reading.refusals,
          })
        : null;
    const verdict = finish.outcome === 'checked' ? finish.run.reading.verdict : null;
    try {
      await this.db.$transaction(async (tx) => {
        const seq = await this.audit.recordSequenced(
          {
            action: 'enrollment.preflight.finished',
            outcome: finish.outcome === 'checked' ? 'success' : 'failure',
            actor,
            object: { type: 'server', id: attempt.serverId },
            details: {
              report_id: attempt.id,
              outcome: finish.outcome,
              verdict,
              login_error: finish.outcome === 'login_failed' ? finish.loginError : null,
              unreadable: finish.outcome === 'unreadable' ? finish.reason : null,
              refusals: body?.refusals.length ?? 0,
              duration_ms: durationMs,
            },
            meta,
          },
          tx,
        );
        await tx.enrollmentPreflightResult.create({
          data: {
            attemptId: attempt.id,
            finishedAt,
            durationMs,
            outcome: finish.outcome,
            loginError: finish.outcome === 'login_failed' ? finish.loginError : null,
            verdict,
            report: body === null ? Prisma.DbNull : (body as unknown as Prisma.InputJsonValue),
            auditSeq: seq,
          },
        });
      });
    } catch {
      // The server was contacted and its answer could not be recorded: the outcome is not known to the record, so the
      // request is never answered with a guess and never repeated.
      throw new CodedHttpException(
        409,
        'enrollment_outcome_unknown',
        'The server was contacted but the outcome could not be recorded. The login is not repeated for this request. Look at the server before starting another.',
        { reportId: attempt.id },
      );
    }
    return this.reportOf(attempt, {
      finishedAt,
      durationMs,
      outcome: finish.outcome,
      errorCode: null,
      loginError: finish.outcome === 'login_failed' ? finish.loginError : null,
      verdict,
      report: body ?? null,
    });
  }
}
