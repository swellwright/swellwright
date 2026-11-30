import { ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import {
  type ConnectPanelRequest,
  type ConnectPanelWithTokenRequest,
  type PanelConnectionView,
  type PanelTestResult,
} from '@swellwright/contracts';
import { type Database, Prisma } from '@swellwright/db';
import {
  PanelAuthError,
  PanelError,
  PanelTimeoutError,
  PanelUnavailableError,
  type PanelProbe,
  probePanel,
} from '@swellwright/remnawave';

import { AuditService } from '../audit/audit.service.js';
import { type RequestMeta, requireDatabase } from '../auth/context.js';
import { WindowLimiter } from '../auth/rate-limit.js';
import { type AppConfig } from '../config.js';
import {
  CodedHttpException,
  DestinationChangedException,
  RateLimitedException,
  VaultSealedException,
} from '../http.js';
import { CONFIG, DATABASE } from '../tokens.js';
import { type Actor, VaultService } from '../vault/vault.service.js';
import { PanelClients } from './clients.js';
import {
  type Assessment,
  assessProbe,
  capabilitiesOf,
  type ConnectionRow,
  type StoredState,
  viewOf,
} from './connection-view.js';
import { cacheKeyOf, PanelCache } from './panel-cache.js';
import {
  lastErrorOf,
  panelCheckRequired,
  panelConfirmationRequired,
  panelConnectionChanged,
} from './panel-errors.js';
import { tokenExpiry } from './token-expiry.js';

/** An arbitrary constant: serializes replacement/removal and snapshot commits. */
const PANEL_LOCK_KEY = 7_761_244;

export async function lockPanelConnection(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`SELECT pg_catalog.pg_advisory_xact_lock(${PANEL_LOCK_KEY})`;
}

const WITH_SECRET = {
  tokenSecret: { select: { id: true, name: true } },
} satisfies Prisma.PanelConnectionInclude;

/** A PEM block of a certificate, as the one thing a trusted authority may be given as. */
const CERTIFICATE_PEM = /^-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----$/u;

/** The seam for the background check: no person, no request. */
const BACKGROUND_META: Pick<RequestMeta, 'ip' | 'requestId'> = {
  ip: undefined,
  requestId: undefined,
};

/**
 * The connection to a Remnawave panel (ADR 0041): connecting with a token that is in the vault or one that is not yet,
 * testing it, removing it, and keeping the state current. The saved connection is where its token may go (ADR 0051):
 * it is saved before the token is sent anywhere, tested next, and every use of the token reads it together with the
 * saved address. The token is read from the vault for one piece of work, never returned, never logged, never cached.
 * Every change is recorded in the audit chain in the same transaction.
 */
@Injectable()
export class PanelService {
  private readonly logger = new Logger('Panel');
  private readonly testLimiter: WindowLimiter;

  constructor(
    @Inject(CONFIG) config: AppConfig,
    @Inject(DATABASE) private readonly database: Database | undefined,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(VaultService) private readonly vault: VaultService,
    @Inject(PanelClients) private readonly clients: PanelClients,
    @Inject(PanelCache) private readonly cache: PanelCache,
  ) {
    this.testLimiter = new WindowLimiter(config.panel.testRateLimitPerMinute, 60_000);
  }

  private get db(): Database['client'] {
    return requireDatabase(this.database).client;
  }

  private limit(actor: Actor): void {
    if (!this.testLimiter.hit(actor.id)) {
      throw new RateLimitedException(60, 'Too many connection attempts. Try again in a minute.');
    }
  }

  // ---- reading the connection -------------------------------------------------------------------------------------

  async row(): Promise<ConnectionRow | null> {
    const row = await this.db.panelConnection.findFirst({
      orderBy: { createdAt: 'desc' },
      include: WITH_SECRET,
    });
    return row;
  }

  /** One short write before the external read. A cache hit does not acquire a revision. */
  async reserveSnapshotRead(connectionId: string): Promise<bigint> {
    const database = requireDatabase(this.database);
    // An internal counter is not a modification of the connection view's updatedAt.
    const [reserved] = await database.client.$queryRaw<{ revision: bigint }[]>`
      UPDATE ${database.schemaIdentifier}."panel_connections"
         SET snapshot_read_revision = snapshot_read_revision + 1
       WHERE id = ${connectionId}::uuid AND binding_source = 'confirmed'
         AND state NOT IN ('unsupported', 'pending_check')
       RETURNING snapshot_read_revision AS revision`;
    if (!reserved) throw panelConnectionChanged();
    return reserved.revision;
  }

  /** The connection, or the answer "nothing is connected" (409). */
  async requireRow(): Promise<ConnectionRow> {
    const row = await this.row();
    if (!row) {
      throw new CodedHttpException(
        409,
        'panel_not_connected',
        'No Remnawave panel is connected. Connect one first.',
      );
    }
    return row;
  }

  async get(): Promise<PanelConnectionView> {
    return viewOf(await this.row(), new Date());
  }

  // ---- connecting --------------------------------------------------------------------------------------------------

  private checkCa(value: string | null | undefined): string | null {
    if (value === undefined || value === null) {
      return null;
    }
    const text = value.trim();
    if (!CERTIFICATE_PEM.test(text)) {
      throw new CodedHttpException(
        400,
        'bad_request',
        'The certificate authority must be PEM text of a certificate (-----BEGIN CERTIFICATE-----).',
      );
    }
    return text;
  }

  /** Asks the panel with a token. The client lives for this call only. */
  private async ask(baseUrl: string, token: string, trustedCa: string | null): Promise<PanelProbe> {
    const client = this.clients.create({ baseUrl, trustedCa }, token);
    try {
      return await probePanel(client);
    } finally {
      client.close();
    }
  }

  /**
   * The saved connection must be the one the person saw (ADR 0051): `expected` is its id, or null when they saw none.
   * Takes the lock of the connection before any write or audit lock, and returns what is saved. The vault lock,
   * when needed (to save a new token), is already held.
   */
  private async lockAndCompare(
    tx: Prisma.TransactionClient,
    expected: string | null,
  ): Promise<{
    id: string;
    baseUrl: string;
    trustedCa: string | null;
    tokenSecretId: string;
    bindingSource: string;
  } | null> {
    await lockPanelConnection(tx);
    const current = await tx.panelConnection.findFirst({
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        baseUrl: true,
        trustedCa: true,
        tokenSecretId: true,
        bindingSource: true,
      },
    });
    if ((current?.id ?? null) !== expected) {
      throw new DestinationChangedException(
        'The connection to the panel was changed meanwhile. Look at it again before you change it.',
        { expectedConnectionId: expected, connectionId: current?.id ?? null },
      );
    }
    return current;
  }

  /**
   * Saves the connection with a token that is in the vault already (ADR 0051): the address, the authority and the token
   * are saved together before the token goes anywhere, and the saved connection is then tested. Saving the same
   * confirmed connection again changes nothing; explicitly saving a migrated connection confirms it.
   */
  async connect(
    actor: Actor,
    request: ConnectPanelRequest,
    meta: RequestMeta,
  ): Promise<PanelConnectionView> {
    this.limit(actor);
    const baseUrl = this.clients.check(request.baseUrl);
    const trustedCa = this.checkCa(request.trustedCa);
    const saved = await this.db.$transaction(async (tx) => {
      const current = await this.lockAndCompare(tx, request.expectedConnectionId);
      const secret = await tx.secret.findUnique({
        where: { id: request.tokenSecretId },
        select: { id: true, type: true, name: true },
      });
      if (!secret) {
        throw new NotFoundException('There is no such secret.');
      }
      if (secret.type !== 'panel_token') {
        throw new ConflictException(
          `The secret "${secret.name}" is not of the kind "panel_token". Choose a secret that holds the API token of the panel.`,
        );
      }
      if (
        current?.bindingSource === 'confirmed' &&
        current.baseUrl === baseUrl &&
        current.trustedCa === trustedCa &&
        current.tokenSecretId === secret.id
      ) {
        return { row: null };
      }
      return {
        row: await this.replace(tx, actor, meta, { baseUrl, trustedCa, secretId: secret.id }),
      };
    });
    if (!saved.row) {
      return this.get();
    }
    return this.afterSave(actor, saved.row, meta);
  }

  /**
   * Saves the connection with a token that is not in the vault yet: the token is sealed into the vault and the
   * connection saved with it in one transaction, then the saved connection is tested (ADR 0051).
   */
  async connectWithToken(
    actor: Actor,
    request: ConnectPanelWithTokenRequest,
    meta: RequestMeta,
  ): Promise<PanelConnectionView> {
    this.limit(actor);
    const baseUrl = this.clients.check(request.baseUrl);
    const trustedCa = this.checkCa(request.trustedCa);
    const saved: { row?: ConnectionRow } = {};
    await this.vault.createWithin(
      actor,
      { name: request.secretName, type: 'panel_token', value: request.token },
      meta,
      async (tx, secret) => {
        saved.row = await this.replace(tx, actor, meta, {
          baseUrl,
          trustedCa,
          secretId: secret.id,
        });
      },
      async (tx) => {
        await this.lockAndCompare(tx, request.expectedConnectionId);
      },
    );
    if (!saved.row) {
      throw new Error('The connection was not saved.');
    }
    return this.afterSave(actor, saved.row, meta);
  }

  /**
   * Replaces the one connection (inside the transaction the caller has, which holds the lock of the connection) and
   * records it. The new connection is `pending_check`: nothing was asked of the panel yet.
   */
  private async replace(
    tx: Prisma.TransactionClient,
    actor: Actor,
    meta: RequestMeta,
    input: {
      baseUrl: string;
      trustedCa: string | null;
      secretId: string;
    },
  ): Promise<ConnectionRow> {
    const previous = await tx.panelConnection.findMany({ select: { id: true } });
    await tx.panelConnection.deleteMany();
    const row = await tx.panelConnection.create({
      data: {
        baseUrl: input.baseUrl,
        tokenSecretId: input.secretId,
        state: 'pending_check',
        panelVersion: null,
        capabilities: Prisma.JsonNull,
        trustedCa: input.trustedCa,
        tokenExpiresAt: null,
        lastCheckedAt: null,
        lastErrorCode: null,
        lastErrorMessage: null,
        createdById: actor.id,
        bindingSource: 'confirmed',
      },
      include: WITH_SECRET,
    });
    await this.audit.record(
      {
        action: 'panel.connected',
        outcome: 'success',
        actor,
        object: { type: 'panel', id: row.id },
        details: {
          base_url: input.baseUrl.slice(0, 200),
          state: row.state,
          secret_id: input.secretId,
          replaced: previous.length > 0,
          replaced_id: previous[0]?.id ?? null,
          own_ca: input.trustedCa !== null,
        },
        meta,
      },
      tx,
    );
    return row;
  }

  /**
   * After a connection was saved: forget what was read from the one before, and test the saved one at once, so that
   * a person sees whether it works. A sealed vault leaves it `pending_check`, to be tested when the vault is open.
   */
  private async afterSave(
    actor: Actor,
    row: ConnectionRow,
    meta: RequestMeta,
  ): Promise<PanelConnectionView> {
    this.cache.reset();
    try {
      const { updated } = await this.probeSaved(row.id, { actor, meta });
      return viewOf(updated, new Date());
    } catch (error) {
      if (error instanceof VaultSealedException) {
        return viewOf(row, new Date());
      }
      throw error;
    }
  }

  /**
   * The token and the saved connection it belongs to, read together (ADR 0051): the caller builds its client from this
   * row and nothing else, so the token goes only to the address it was saved with. `read` refuses a connection that
   * has not been tested yet (409 `panel_check_required`); `probe` is the test itself. Neither can use a connection
   * carried over without approval. A connection replaced or removed meanwhile is 409 `panel_not_connected`.
   */
  async admit(
    connectionId: string,
    purpose: 'probe' | 'read',
  ): Promise<{ row: ConnectionRow; token: string }> {
    const { context, values } = await this.vault.takeBound(
      { kind: 'panel', id: connectionId },
      undefined,
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${PANEL_LOCK_KEY})`;
        const row = await tx.panelConnection.findUnique({
          where: { id: connectionId },
          include: WITH_SECRET,
        });
        if (!row) {
          throw panelConnectionChanged();
        }
        if (row.bindingSource !== 'confirmed') {
          throw panelConfirmationRequired();
        }
        if (purpose === 'read' && row.state === 'pending_check') {
          throw panelCheckRequired();
        }
        return {
          context: row,
          secrets: [
            {
              id: row.tokenSecretId,
              types: ['panel_token'],
              missing: 'The secret that holds the token of the panel no longer exists.',
              wrongKind: (secret) =>
                `The secret "${secret.name}" is not of the kind "panel_token" that a panel connection needs.`,
            },
          ],
        };
      },
    );
    const [token] = values;
    if (token === undefined) {
      throw new Error('The vault did not return the token of the panel.');
    }
    return { row: context, token };
  }

  /** Tests the saved connection with its own token and keeps what the panel says as its state. */
  private async probeSaved(
    connectionId: string,
    audit: { actor: Actor; meta: RequestMeta } | null,
  ): Promise<{
    updated: ConnectionRow;
    probe: PanelProbe;
    assessment: Assessment;
    before: ConnectionRow;
  }> {
    const { row, token } = await this.admit(connectionId, 'probe');
    const probe = await this.ask(row.baseUrl, token, row.trustedCa);
    const assessment = assessProbe(probe);
    const updated = await this.save(row, probe, assessment, tokenExpiry(token), {
      audit: audit === null ? null : { ...audit, kind: 'tested' },
    });
    if (!probe.fatal) {
      this.seed(updated.id, probe);
    }
    return { updated, probe, assessment, before: row };
  }

  private seed(connectionId: string, probe: PanelProbe): void {
    const at = Date.now();
    const { data, system, version } = probe;
    this.cache.forConnection(connectionId);
    const put = (key: string, value: unknown): void => {
      if (value !== undefined && value !== null) {
        this.cache.put(connectionId, key, value, at);
      }
    };
    for (const [key, value] of Object.entries(data)) {
      // The probe read the lists alone: the templates and plugins are kept as that, not as the full read.
      put(cacheKeyOf(key, false), value);
    }
    put('health', system.health);
    put('userCounts', system.userCounts);
    put('version', version);
  }

  // ---- testing and the background check ----------------------------------------------------------------------------

  /** Asks the panel again and keeps what it says as the state of the connection. A panel that does not answer is a result. */
  async test(actor: Actor, meta: RequestMeta): Promise<PanelTestResult> {
    this.limit(actor);
    const row = await this.requireRow();
    const { updated, probe, assessment } = await this.probeSaved(row.id, { actor, meta });
    return {
      ok: assessment.state === 'connected' || assessment.state === 'degraded',
      connection: viewOf(updated, new Date()),
      latencyMs: Math.round(probe.latencyMs),
    };
  }

  /**
   * One round of the background check: the same probe as a test, and a note in the audit chain only when the state
   * changed. Does nothing when no panel is connected or the vault is sealed (the token cannot be read). Never throws.
   */
  async check(): Promise<void> {
    try {
      const current = await this.row();
      if (current?.bindingSource !== 'confirmed') {
        return;
      }
      let checked: Awaited<ReturnType<PanelService['probeSaved']>>;
      try {
        checked = await this.probeSaved(current.id, null);
      } catch (error) {
        if (
          error instanceof VaultSealedException ||
          error instanceof NotFoundException ||
          error instanceof ConflictException ||
          (error instanceof CodedHttpException && error.apiCode === 'secret_expired')
        ) {
          // Sealed vault, a token that is gone or expired: nothing to check with, and nothing to say about the panel.
          return;
        }
        throw error;
      }
      const { assessment, before: row } = checked;
      if (assessment.state !== row.state) {
        await this.noteStateChange(
          row.id,
          row.state,
          assessment.state,
          assessment.lastError?.code ?? null,
        );
      }
    } catch (error) {
      this.logger.warn(
        `the check of the panel failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
  }

  private async noteStateChange(
    id: string,
    from: StoredState,
    to: StoredState,
    errorCode: string | null,
  ): Promise<void> {
    // A line in the log too: a person watching the log learns that the panel went away or came back.
    this.logger.log(
      `the connection to the panel changed state: ${from} to ${to}${errorCode === null ? '' : ` (${errorCode})`}`,
    );
    await this.audit.note({
      action: 'panel.state.changed',
      outcome: 'success',
      actor: null,
      object: { type: 'panel', id },
      details: { from, to, error_code: errorCode },
      meta: BACKGROUND_META,
    });
  }

  /** Writes what a probe found onto the connection (and a `panel.tested` record when a person asked). */
  private async save(
    row: ConnectionRow,
    probe: PanelProbe,
    assessment: Assessment,
    tokenExpiresAt: Date | null,
    options: { audit: { actor: Actor; meta: RequestMeta; kind: 'tested' } | null },
  ): Promise<ConnectionRow> {
    const now = new Date();
    const capabilities = capabilitiesOf(probe, now);
    const write = async (tx: Prisma.TransactionClient): Promise<ConnectionRow> => {
      // A concurrent probe must not make the connection unsupported during a snapshot commit.
      await tx.$executeRaw`SELECT pg_catalog.pg_advisory_xact_lock_shared(${PANEL_LOCK_KEY})`;
      const updated = await tx.panelConnection.update({
        where: { id: row.id },
        data: {
          state: assessment.state,
          tokenExpiresAt,
          // A probe that could not ask (the panel is down) keeps what was known before.
          ...(probe.version === null ? {} : { panelVersion: probe.version.version.slice(0, 64) }),
          ...(capabilities === null ? {} : { capabilities }),
          lastCheckedAt: now,
          lastErrorCode: assessment.lastError?.code ?? null,
          lastErrorMessage: assessment.lastError?.message ?? null,
        },
        include: WITH_SECRET,
      });
      if (options.audit) {
        await this.audit.record(
          {
            action: 'panel.tested',
            outcome:
              assessment.state === 'connected' || assessment.state === 'degraded'
                ? 'success'
                : 'failure',
            actor: options.audit.actor,
            object: { type: 'panel', id: row.id },
            details: {
              state: assessment.state,
              panel_version: updated.panelVersion,
              error_code: assessment.lastError?.code ?? null,
              latency_ms: Math.round(probe.latencyMs),
            },
            meta: options.audit.meta,
          },
          tx,
        );
      }
      return updated;
    };
    try {
      return await this.db.$transaction(write);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        // Disconnected or replaced while the panel was being asked.
        throw new CodedHttpException(
          409,
          'panel_not_connected',
          'The connection changed meanwhile.',
        );
      }
      throw error;
    }
  }

  // ---- what reads tell about the connection ------------------------------------------------------------------------

  /** A read failed in a way that says something about the connection as a whole: the state follows. */
  async noteReadFailure(row: ConnectionRow, error: unknown): Promise<void> {
    let to: StoredState | null = null;
    if (error instanceof PanelAuthError) {
      to = 'unauthorized';
    } else if (error instanceof PanelUnavailableError || error instanceof PanelTimeoutError) {
      to = 'unreachable';
    }
    if (to === null || to === row.state || !(error instanceof PanelError)) {
      return;
    }
    await this.setState(row, to, lastErrorOf(error));
  }

  /** A read worked after the connection was reported as down: it is usable again, as far as the last probe knew. */
  async noteReadSuccess(row: ConnectionRow): Promise<void> {
    if (row.state !== 'unreachable' && row.state !== 'unauthorized') {
      return;
    }
    const capabilities = viewOf(row, new Date()).capabilities;
    const limited =
      capabilities !== null &&
      Object.entries(capabilities.resources).some(
        ([resource, state]) => resource !== 'apiTokens' && state !== 'ok',
      );
    await this.setState(row, limited ? 'degraded' : 'connected', null);
  }

  private async setState(
    row: ConnectionRow,
    to: StoredState,
    lastError: { code: string; message: string } | null,
  ): Promise<void> {
    const changed = await this.db.panelConnection.updateMany({
      where: { id: row.id, state: row.state },
      data: {
        state: to,
        lastCheckedAt: new Date(),
        lastErrorCode: lastError?.code ?? null,
        lastErrorMessage: lastError?.message ?? null,
      },
    });
    if (changed.count === 1) {
      await this.noteStateChange(row.id, row.state, to, lastError?.code ?? null);
    }
  }

  // ---- disconnecting -----------------------------------------------------------------------------------------------

  async disconnect(actor: Actor, expectedConnectionId: string, meta: RequestMeta): Promise<void> {
    await this.db.$transaction(async (tx) => {
      await lockPanelConnection(tx);
      const rows = await tx.panelConnection.findMany({
        select: { id: true, baseUrl: true },
        orderBy: { createdAt: 'desc' },
      });
      const first = rows[0];
      if (!first) {
        throw new NotFoundException('No panel is connected.');
      }
      if (first.id !== expectedConnectionId) {
        throw new DestinationChangedException(
          'The connection to the panel was changed meanwhile. Look at it again before you remove it.',
          { expectedConnectionId, connectionId: first.id },
        );
      }
      await tx.panelConnection.deleteMany();
      await this.audit.record(
        {
          action: 'panel.disconnected',
          outcome: 'success',
          actor,
          object: { type: 'panel', id: first.id },
          details: { base_url: first.baseUrl.slice(0, 200) },
          meta,
        },
        tx,
      );
    });
    this.cache.reset();
  }
}
