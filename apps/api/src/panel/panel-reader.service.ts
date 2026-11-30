import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type {
  PanelApiTokenView,
  PanelConfigProfileSummary,
  PanelConfigProfileView,
  PanelExternalSquadView,
  PanelHostView,
  PanelInfraView,
  PanelInternalSquadView,
  PanelNodePluginView,
  PanelNodeView,
  PanelOverview,
  PanelSnippetView,
  PanelSubscriptionSettingsView,
  PanelSubscriptionTemplateView,
  PanelResource,
  PanelTokenInfo,
} from '@swellwright/contracts';
import {
  type PanelHealth,
  PanelError,
  type PanelReader,
  type PanelState,
  type PanelSystemVersion,
  type PanelUserCounts,
  readPanelState,
} from '@swellwright/remnawave';

import { WindowLimiter } from '../auth/rate-limit.js';
import { type AppConfig } from '../config.js';
import { CodedHttpException, RateLimitedException } from '../http.js';
import { CONFIG, SNAPSHOT_CLOCK } from '../tokens.js';
import { type Actor } from '../vault/vault.service.js';
import { PanelClients } from './clients.js';
import { type ConnectionRow, tokenInfo, viewOf, warningsOf } from './connection-view.js';
import { cacheKeyOf, PanelCache } from './panel-cache.js';
import {
  panelCheckRequired,
  panelConfirmationRequired,
  panelConnectionChanged,
  panelException,
} from './panel-errors.js';
import { PanelService } from './panel.service.js';

/** What a read answers with: the objects, when they were read, and whether this server's memory had them. */
export interface Read<T> {
  readonly value: T;
  readonly fetchedAt: string;
  readonly cached: boolean;
  /** The actual admitted connection, or the identity this cache entry was keyed by. */
  readonly connection: ReadConnection;
}

type ReadConnection = Pick<ConnectionRow, 'id' | 'baseUrl'>;

const identityOf = ({ id, baseUrl }: ReadConnection): ReadConnection => ({ id, baseUrl });

/** What the checks read (ADR 0044): the kinds they look at, the ones the token could not read, and how fresh it all is. */
export interface ChecksRead {
  readonly nodes: PanelNodeView[];
  readonly hosts: PanelHostView[];
  readonly profiles: (PanelConfigProfileSummary & { config?: unknown })[];
  readonly internalSquads: PanelInternalSquadView[];
  readonly externalSquads: PanelExternalSquadView[];
  readonly templates: PanelSubscriptionTemplateView[];
  readonly snippets: PanelSnippetView[];
  readonly nodePlugins: PanelNodePluginView[];
  /** Kinds the token may not read, or that came in a shape this release does not know: their rules are skipped. */
  readonly unavailable: PanelResource[];
  readonly panelVersion: string | null;
  readonly token: PanelTokenInfo | null;
  /** The oldest read among them. */
  readonly fetchedAt: string;
  /** True when every kind came from the memory of this server. */
  readonly cached: boolean;
  readonly connectionId: string;
}

interface Options {
  /** State reads use the same clock for observations and snapshot scheduling. */
  readonly clock?: () => number;
  /** Ask the panel again instead of answering from memory. Counts against the refresh limit of the user. */
  readonly refresh?: boolean;
  /** The limit was counted already by the caller (the overview reads many kinds for one refresh). */
  readonly counted?: boolean;
  /** Kept in memory (the default), or read every time. */
  readonly cache?: boolean;
  /** A 404 from the panel means that there is no such object of this kind. */
  readonly notFoundIsObject?: string;
}

/**
 * The reads of the panel (ADR 0041): from the short memory of this server when it has the answer, from the panel
 * when not or when asked, with one request in flight per kind however many callers want it, and a limit on how often
 * a person may force a new read. The token is taken from the vault for one request and dropped. Failures come out as
 * the API errors of `panel-errors.ts`, and the ones that say the panel is down or refuses us update the state of the
 * connection.
 */
@Injectable()
export class PanelReaderService {
  private readonly refreshLimiter: WindowLimiter;
  /** The computed configuration is never kept, so every read asks the panel: it counts against a budget of its own. */
  private readonly computedLimiter: WindowLimiter;

  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(PanelService) private readonly panel: PanelService,
    @Inject(PanelClients) private readonly clients: PanelClients,
    @Inject(PanelCache) private readonly cache: PanelCache,
    @Inject(SNAPSHOT_CLOCK) private readonly snapshotClock: () => number,
  ) {
    this.refreshLimiter = new WindowLimiter(config.panel.refreshRateLimitPerMinute, 60_000);
    this.computedLimiter = new WindowLimiter(config.panel.computedRateLimitPerMinute, 60_000);
  }

  private limitComputed(actor: Actor | null): void {
    if (actor !== null && !this.computedLimiter.hit(actor.id)) {
      throw new RateLimitedException(
        60,
        'Too many reads of the computed configuration. Try again in a minute.',
      );
    }
  }

  private limitRefresh(actor: Actor | null): void {
    // The background job has no person to limit: it runs on its own interval.
    if (actor !== null && !this.refreshLimiter.hit(actor.id)) {
      throw new RateLimitedException(
        60,
        'Too many forced reads of the panel. Try again in a minute, or read without refresh.',
      );
    }
  }

  private async usable(): Promise<ConnectionRow> {
    const row = await this.panel.requireRow();
    if (row.bindingSource !== 'confirmed') {
      throw panelConfirmationRequired();
    }
    if (row.state === 'pending_check') {
      throw panelCheckRequired();
    }
    if (row.state === 'unsupported') {
      throw new CodedHttpException(
        409,
        'panel_unsupported_version',
        row.lastErrorMessage ?? 'The panel runs a version this release does not support.',
        { version: row.panelVersion },
      );
    }
    this.cache.forConnection(row.id);
    return row;
  }

  private async load<T>(
    key: string,
    actor: Actor | null,
    loader: (client: PanelReader) => Promise<T>,
    options: Options = {},
  ): Promise<Read<T>> {
    const row = await this.usable();
    return this.loadFrom(row, key, actor, loader, options);
  }

  /** Every subread uses the selected connection. An admission may refuse it, but cannot select another. */
  private async loadFrom<T>(
    row: ReadConnection,
    key: string,
    actor: Actor | null,
    loader: (client: PanelReader, connection: ReadConnection) => Promise<T>,
    options: Options,
  ): Promise<Read<T>> {
    const ttl = options.cache === false ? 0 : this.config.panel.cacheTtlMs;
    if (options.refresh === true) {
      if (options.counted !== true) {
        this.limitRefresh(actor);
      }
    } else {
      const hit = this.cache.fresh(row.id, key, ttl, (options.clock ?? Date.now)());
      if (hit) {
        return {
          value: hit.value as T,
          fetchedAt: new Date(hit.fetchedAt).toISOString(),
          cached: true,
          connection: identityOf(row),
        };
      }
    }
    const fetched = await this.cache.joinOrStart(row.id, key, () =>
      this.fetch(row, key, loader, options),
    );
    return {
      value: fetched.value,
      fetchedAt: new Date(fetched.at).toISOString(),
      cached: false,
      connection: fetched.connection,
    };
  }

  private async fetch<T>(
    current: ReadConnection,
    key: string,
    loader: (client: PanelReader, connection: ReadConnection) => Promise<T>,
    options: Options,
  ): Promise<{ value: T; at: number; connection: ReadConnection }> {
    // The token and the address come from the same saved connection, read together (ADR 0051).
    const { row, token } = await this.panel.admit(current.id, 'read');
    const client = this.clients.create({ baseUrl: row.baseUrl, trustedCa: row.trustedCa }, token);
    let value: T;
    try {
      value = await loader(client, identityOf(row));
    } catch (error) {
      if (error instanceof PanelError) {
        await this.panel.noteReadFailure(row, error);
        throw panelException(
          error,
          options.notFoundIsObject === undefined
            ? {}
            : { notFoundIsObject: options.notFoundIsObject },
        );
      }
      throw error;
    } finally {
      client.close();
    }
    const at = (options.clock ?? Date.now)();
    if (options.cache !== false) {
      this.cache.put(row.id, key, value, at);
    }
    await this.panel.noteReadSuccess(row);
    return { value, at, connection: identityOf(row) };
  }

  /** Do not return an aggregate as current if the connection changed while it was being assembled. */
  private async requireCurrent(id: string): Promise<void> {
    if ((await this.panel.row())?.id !== id) {
      throw panelConnectionChanged();
    }
  }

  // ---- the kinds ---------------------------------------------------------------------------------------------------

  nodes(actor: Actor, refresh: boolean): Promise<Read<PanelNodeView[]>> {
    return this.load('nodes', actor, (c) => c.nodes(), { refresh });
  }

  hosts(actor: Actor, refresh: boolean): Promise<Read<PanelHostView[]>> {
    return this.load('hosts', actor, (c) => c.hosts(), { refresh });
  }

  configProfiles(actor: Actor, refresh: boolean): Promise<Read<PanelConfigProfileSummary[]>> {
    return this.load('configProfiles', actor, (c) => c.configProfiles(), { refresh });
  }

  configProfile(
    actor: Actor,
    uuid: string,
    refresh: boolean,
  ): Promise<Read<PanelConfigProfileView>> {
    return this.load(`configProfile:${uuid}`, actor, (c) => c.configProfile(uuid), {
      refresh,
      notFoundIsObject: 'config profile',
    });
  }

  /**
   * Not kept in memory: the computed configuration is derived from the profile, its squads and its nodes together, so
   * nothing short of reading it says that a kept copy is still the one the panel would give, and a stale one is the
   * thing a person comparing it with a node must not be shown. Every read therefore asks the panel, and counts against a
   * limit of its own (`SW_PANEL_COMPUTED_RATE_LIMIT_PER_MINUTE`) instead of the refresh limit: a burst of forced reads of
   * other objects no longer blocks it, and asking for it over and over is still limited (ADR 0046, note on ADR 0041).
   */
  async computedConfig(actor: Actor, uuid: string): Promise<Read<PanelConfigProfileView>> {
    this.limitComputed(actor);
    return await this.load(`computedConfig:${uuid}`, actor, (c) => c.computedConfig(uuid), {
      refresh: true,
      counted: true,
      cache: false,
      notFoundIsObject: 'config profile',
    });
  }

  internalSquads(actor: Actor, refresh: boolean): Promise<Read<PanelInternalSquadView[]>> {
    return this.load('internalSquads', actor, (c) => c.internalSquads(), { refresh });
  }

  externalSquads(actor: Actor, refresh: boolean): Promise<Read<PanelExternalSquadView[]>> {
    return this.load('externalSquads', actor, (c) => c.externalSquads(), { refresh });
  }

  subscriptionTemplates(
    actor: Actor,
    refresh: boolean,
  ): Promise<Read<PanelSubscriptionTemplateView[]>> {
    // With the bodies: the list of the panel has none, and a template without its body says nothing (ADR 0041, note of 2026-11-22).
    return this.load('subscriptionTemplates', actor, (c) => c.subscriptionTemplatesWithBodies(), {
      refresh,
    });
  }

  subscriptionSettings(
    actor: Actor,
    refresh: boolean,
  ): Promise<Read<PanelSubscriptionSettingsView>> {
    return this.load('subscriptionSettings', actor, (c) => c.subscriptionSettings(), { refresh });
  }

  snippets(actor: Actor, refresh: boolean): Promise<Read<PanelSnippetView[]>> {
    return this.load('snippets', actor, (c) => c.snippets(), { refresh });
  }

  nodePlugins(actor: Actor, refresh: boolean): Promise<Read<PanelNodePluginView[]>> {
    return this.load('nodePlugins', actor, (c) => c.nodePluginsWithConfigs(), { refresh });
  }

  infra(actor: Actor, refresh: boolean): Promise<Read<PanelInfraView>> {
    return this.load('infra', actor, (c) => c.infra(), { refresh });
  }

  apiTokens(actor: Actor, refresh: boolean): Promise<Read<PanelApiTokenView[]>> {
    return this.load('apiTokens', actor, (c) => c.apiTokens(), { refresh });
  }

  // ---- what the checks read ----------------------------------------------------------------------------------------

  /**
   * Everything the checks look at, for one charge against the limit of forced reads: the nodes, hosts, config profiles
   * (each with its masked configuration), squads, templates (each with its body), snippets and node plugins (each with its configuration). A kind that the token may not
   * read (403) or that the panel sends in a shape this release does not know is listed as unavailable, and the rules
   * that need it are skipped; any other failure (the panel is down, refuses the token, asks to slow down) is the
   * failure of the whole read, as everywhere else.
   */
  async readForChecks(actor: Actor, refresh: boolean): Promise<ChecksRead> {
    const row = await this.usable();
    if (refresh) {
      this.limitRefresh(actor);
    }
    const options: Options = { refresh, counted: true };
    const load = <T>(
      key: string,
      loader: (client: PanelReader) => Promise<T>,
      extra: Options = {},
    ): Promise<Read<T>> => this.loadFrom(row, key, actor, loader, { ...options, ...extra });
    const unavailable: PanelResource[] = [];
    const reads: Read<unknown>[] = [];
    const take = async <T>(
      resource: PanelResource,
      read: Promise<Read<T>>,
      empty: T,
    ): Promise<T> => {
      try {
        const done = await read;
        reads.push(done);
        return done.value;
      } catch (error) {
        if (isPartial(error)) {
          unavailable.push(resource);
          return empty;
        }
        throw error;
      }
    };
    const [
      nodes,
      hosts,
      summaries,
      internalSquads,
      externalSquads,
      templates,
      snippets,
      nodePlugins,
    ] = await Promise.all([
      take(
        'nodes',
        load('nodes', (c) => c.nodes()),
        [],
      ),
      take(
        'hosts',
        load('hosts', (c) => c.hosts()),
        [],
      ),
      take(
        'configProfiles',
        load('configProfiles', (c) => c.configProfiles()),
        [],
      ),
      take(
        'internalSquads',
        load('internalSquads', (c) => c.internalSquads()),
        [],
      ),
      take(
        'externalSquads',
        load('externalSquads', (c) => c.externalSquads()),
        [],
      ),
      take(
        'subscriptionTemplates',
        load('subscriptionTemplates', (c) => c.subscriptionTemplatesWithBodies()),
        [],
      ),
      take(
        'snippets',
        load('snippets', (c) => c.snippets()),
        [],
      ),
      take(
        'nodePlugins',
        load('nodePlugins', (c) => c.nodePluginsWithConfigs()),
        [],
      ),
    ]);
    // The configuration of each profile: the list does not carry it. One that cannot be read leaves the profile
    // without a configuration; the rules that need one look at the profiles that have it.
    const profiles = await Promise.all(
      summaries.map(async (summary) => {
        try {
          const detail = await load(
            `configProfile:${summary.uuid}`,
            (c) => c.configProfile(summary.uuid),
            {
              notFoundIsObject: 'config profile',
            },
          );
          reads.push(detail);
          return { ...summary, config: detail.value.config };
        } catch (error) {
          if (isPartial(error) || error instanceof NotFoundException) {
            return { ...summary };
          }
          throw error;
        }
      }),
    );
    await this.requireCurrent(row.id);
    const now = new Date();
    const oldest = reads.reduce(
      (least, read) => (read.fetchedAt < least ? read.fetchedAt : least),
      now.toISOString(),
    );
    return {
      nodes,
      hosts,
      profiles,
      internalSquads,
      externalSquads,
      templates,
      snippets,
      nodePlugins,
      unavailable,
      panelVersion: row.panelVersion,
      token: tokenInfo(row, now),
      fetchedAt: reads.length === 0 ? now.toISOString() : oldest,
      cached: reads.length > 0 && reads.every((read) => read.cached),
      connectionId: row.id,
    };
  }

  // ---- everything a snapshot holds ---------------------------------------------------------------------------------

  get maskKeyId(): string {
    return this.clients.maskKeyId;
  }

  /**
   * Every kind of object a snapshot holds, read through one client (ADR 0043). With `refresh` the panel is asked again
   * (a person's forced read counts against the limit of that person; the background job has no actor and no limit);
   * without it the memory of this server may answer, which is what a comparison with "the panel now" uses.
   */
  async state(
    actor: Actor | null,
    refresh: boolean,
    expectedConnectionId?: string,
  ): Promise<Read<PanelState> & { readonly maskKeyId: string; readonly revision: bigint }> {
    const row = await this.usable();
    if (expectedConnectionId !== undefined && row.id !== expectedConnectionId) {
      throw panelConnectionChanged();
    }
    const read = await this.loadFrom(
      row,
      'state',
      actor,
      async (client, connection) => {
        const revision = await this.panel.reserveSnapshotRead(connection.id);
        return { value: await readPanelState(client), revision };
      },
      { refresh, clock: this.snapshotClock },
    );
    return { ...read, ...read.value, maskKeyId: this.maskKeyId };
  }

  /** Selects a connection for a local comparison check, before a possible live admission. */
  async selectConnection(): Promise<ReadConnection> {
    return identityOf(await this.usable());
  }

  // ---- the overview ------------------------------------------------------------------------------------------------

  /**
   * Version, health, counts. A count the token may not read is null; a panel that does not answer, refuses the
   * token or asks to slow down fails the whole overview, since nothing in it can be known then.
   */
  async overview(actor: Actor, refresh: boolean): Promise<PanelOverview> {
    const row = await this.usable();
    if (refresh) {
      this.limitRefresh(actor);
    }
    const options: Options = { refresh, counted: true };
    const load = <T>(key: string, loader: (client: PanelReader) => Promise<T>): Promise<Read<T>> =>
      this.loadFrom(row, key, actor, loader, options);
    const settled = await Promise.allSettled([
      load<PanelSystemVersion>('version', (c) => c.version()),
      load<PanelHealth>('health', (c) => c.health()),
      load<PanelUserCounts>('userCounts', (c) => c.userCounts()),
      load('nodes', (c) => c.nodes()),
      load('hosts', (c) => c.hosts()),
      load('configProfiles', (c) => c.configProfiles()),
      load('internalSquads', (c) => c.internalSquads()),
      load('externalSquads', (c) => c.externalSquads()),
      // Only counted here: the list is enough, and the bodies would cost a request each.
      load(cacheKeyOf('subscriptionTemplates', false), (c) => c.subscriptionTemplates()),
      load('snippets', (c) => c.snippets()),
      load(cacheKeyOf('nodePlugins', false), (c) => c.nodePlugins()),
    ]);
    // What a missing scope or a changed shape of one resource costs is that resource; anything else is the panel.
    for (const outcome of settled) {
      if (outcome.status === 'rejected' && !isPartial(outcome.reason)) {
        throw outcome.reason;
      }
    }
    await this.requireCurrent(row.id);
    const value = (index: number): unknown => {
      const outcome = settled[index];
      return outcome?.status === 'fulfilled' ? (outcome.value as Read<unknown>).value : null;
    };
    const version = value(0) as PanelSystemVersion | null;
    const health = value(1) as PanelHealth | null;
    const users = value(2) as PanelUserCounts | null;
    const nodes = value(3) as PanelNodeView[] | null;
    const count = (index: number): number | null => {
      const items = value(index) as unknown[] | null;
      return items === null ? null : items.length;
    };
    const connection = viewOf(row, new Date());
    const token = tokenInfo(row, new Date());
    const fetchedAt = new Date().toISOString();
    return {
      connection: {
        state: connection.state,
        baseUrl: row.baseUrl,
        panelVersion: version?.version ?? row.panelVersion,
        versionSupport: connection.versionSupport,
      },
      system:
        version === null
          ? null
          : {
              version: version.version,
              build: { time: version.buildTime, number: version.buildNumber },
              health: health === null ? 'unknown' : 'ok',
              instances: health?.instances ?? 0,
              uptimeSeconds: health?.uptimeSeconds ?? null,
            },
      counts: {
        nodes: count(3),
        hosts: count(4),
        configProfiles: count(5),
        internalSquads: count(6),
        externalSquads: count(7),
        subscriptionTemplates: count(8),
        snippets: count(9),
        nodePlugins: count(10),
      },
      nodes:
        nodes === null
          ? null
          : {
              online: nodes.filter((n) => n.state === 'online').length,
              connecting: nodes.filter((n) => n.state === 'connecting').length,
              offline: nodes.filter((n) => n.state === 'offline').length,
              disabled: nodes.filter((n) => n.state === 'disabled').length,
            },
      users:
        users === null
          ? null
          : { total: users.total, byStatus: { ...users.byStatus }, onlineNow: users.onlineNow },
      token,
      warnings: warningsOf(row, connection.capabilities, token),
      fetchedAt,
    };
  }
}

/** The failures that only take one count out of the overview. */
function isPartial(error: unknown): boolean {
  return (
    error instanceof CodedHttpException &&
    (error.apiCode === 'panel_forbidden' || error.apiCode === 'panel_contract_changed')
  );
}
