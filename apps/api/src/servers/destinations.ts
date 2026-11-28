import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  type AccessMethod,
  type DestinationStatus,
  SECRET_TYPE_FOR_METHOD,
  type SecretType,
  type ServerSecretDestination,
  type ServerSecretDestinationList,
  type ServerSecretPurpose,
  SUDO_SECRET_TYPE,
} from '@swellwright/contracts';
import { type Database, type Prisma } from '@swellwright/db';

import { AuditService } from '../audit/audit.service.js';
import { type RequestMeta, requireDatabase } from '../auth/context.js';
import {
  CodedHttpException,
  DestinationChangedException,
  SecretDestinationUnapprovedException,
} from '../http.js';
import { CLOCK, DATABASE } from '../tokens.js';
import { expiryView } from '../vault/expiry.js';
import type { Binding } from '../vault/vault.service.js';
import { SERVERS_LOCK_KEY } from './locks.js';

/** The kinds of secret that may be approved for each purpose (ADR 0051). */
const KINDS_FOR_PURPOSE: Readonly<Record<ServerSecretPurpose, readonly SecretType[]>> = {
  ssh: ['ssh_password', 'ssh_key'],
};

/** Preflight and audit queries count only grants a person explicitly approved. */
export const CONFIRMED_SSH_GRANTS = {
  purpose: 'ssh',
  source: 'confirmed',
  approvedById: { not: null },
} satisfies Prisma.ServerSecretDestinationWhereInput;

/** An approval as it is stored. */
export interface GrantRow {
  readonly secretId: string;
  readonly purpose: ServerSecretPurpose;
  readonly approvedRevision: number;
  readonly approvedAt: Date;
  readonly approvedById: string | null;
  readonly source: string;
}

function confirmed(
  grant: GrantRow | undefined | null,
): grant is GrantRow & { source: 'confirmed'; approvedById: string } {
  return grant?.source === 'confirmed' && grant.approvedById !== null;
}

/** Approved: there is an approval and it was given for the server as it is now. */
export function grantStatus(
  grants: readonly GrantRow[],
  secretId: string,
  revision: number,
): DestinationStatus {
  return grants.some(
    (grant) =>
      grant.secretId === secretId && confirmed(grant) && grant.approvedRevision === revision,
  )
    ? 'approved'
    : 'approval_required';
}

/** Where an SSH connection is to go: a server, one of its access entries and its verified revision. */
export interface SshDestinationRef {
  readonly serverId: string;
  readonly accessId: string;
  /**
   * The revision the operation was prepared for (a queued command run, a check that read the server earlier). When the
   * server is not that revision any more, nothing is sent: 409 `destination_changed`.
   */
  readonly expectedRevision: number;
  /** Required for consumers tied to a particular configuration of the access entry. */
  readonly expectedAccessRevision?: number;
}

/** The server as the check found it: what a connection is built from, and nothing else. */
export interface AdmittedServer {
  readonly serverId: string;
  readonly revision: number;
  readonly address: string;
  readonly port: number;
  readonly fingerprints: readonly string[];
  readonly hostKeyTypes: readonly string[];
  readonly access: {
    readonly id: string;
    readonly bindingRevision: number;
    readonly method: AccessMethod;
    readonly username: string;
    readonly sudo: boolean;
  };
}

/**
 * The check of an SSH destination (ADR 0051), for `VaultService.takeBound`: under the shared lock of the inventory it
 * reads the server, its pinned keys, the access entry and the approvals, refuses when the revision is not the one the
 * caller expected, when no key is pinned or when a secret of the entry is not approved for this revision, and returns
 * the address, the port and the fingerprints the connection must use with the secrets it may take.
 */
export function sshBinding(
  ref: SshDestinationRef,
): (tx: Prisma.TransactionClient) => Promise<Binding<AdmittedServer>> {
  return async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${SERVERS_LOCK_KEY})`;
    const server = await tx.server.findUnique({
      where: { id: ref.serverId },
      include: {
        hostKeys: { orderBy: [{ acceptedAt: 'asc' }, { id: 'asc' }] },
        access: { where: { id: ref.accessId } },
        secretDestinations: { where: { purpose: 'ssh' } },
      },
    });
    if (!server) {
      throw new NotFoundException('There is no such server.');
    }
    const revision = server.sshDestinationRevision;
    if (revision !== ref.expectedRevision) {
      throw new DestinationChangedException(
        'The operation does not name the current SSH destination revision. Nothing was sent.',
        { serverId: server.id, expectedRevision: ref.expectedRevision, revision },
      );
    }
    if (server.hostKeys.length === 0) {
      throw new CodedHttpException(
        409,
        'host_key_not_pinned',
        'No host key is pinned for this server. Scan its host key and confirm the fingerprint first.',
      );
    }
    const access = server.access[0];
    if (
      ref.expectedAccessRevision !== undefined &&
      access?.bindingRevision !== ref.expectedAccessRevision
    ) {
      throw new DestinationChangedException(
        'The recorded SSH access entry is missing or has changed. Nothing was sent.',
      );
    }
    if (!access) {
      throw new NotFoundException('There is no such access entry on this server.');
    }
    const require = (secretId: string, role: 'login' | 'sudo'): void => {
      const grant = server.secretDestinations.find((row) => row.secretId === secretId);
      if (!confirmed(grant) || grant.approvedRevision !== revision) {
        throw new SecretDestinationUnapprovedException({
          serverId: server.id,
          secretId,
          purpose: 'ssh',
          role,
          reason: confirmed(grant) ? 'stale' : 'missing',
        });
      }
    };
    require(access.secretId, 'login');
    if (access.sudoSecretId !== null) {
      require(access.sudoSecretId, 'sudo');
    }
    const loginType = SECRET_TYPE_FOR_METHOD[access.method];
    return {
      context: {
        serverId: server.id,
        revision,
        address: server.address,
        port: server.sshPort,
        fingerprints: server.hostKeys.map((key) => key.fingerprintSha256),
        hostKeyTypes: [...new Set(server.hostKeys.map((key) => key.algorithm))],
        access: {
          id: access.id,
          bindingRevision: access.bindingRevision,
          method: access.method,
          username: access.username,
          sudo: access.sudoSecretId !== null,
        },
      },
      secrets: [
        {
          id: access.secretId,
          types: [loginType],
          missing: 'The secret that this access entry names no longer exists.',
          wrongKind: (row) =>
            `The secret "${row.name}" is not of the kind "${loginType}" that this access entry needs.`,
        },
        ...(access.sudoSecretId === null
          ? []
          : [
              {
                id: access.sudoSecretId,
                types: [SUDO_SECRET_TYPE] as const,
                missing: 'The sudo secret that this access entry names no longer exists.',
                wrongKind: (row: { name: string }) =>
                  `The secret "${row.name}" is not of the kind "${SUDO_SECRET_TYPE}" that sudo needs.`,
              },
            ]),
      ],
    };
  };
}

/** Who did it. */
export interface Actor {
  readonly id: string;
  readonly name: string;
}

const SECRET_REF = { id: true, name: true, type: true, expiresAt: true } as const;

/**
 * The approvals that let a stored secret go to a server (ADR 0051): listing them for anybody who may read the server,
 * giving and withdrawing them for a person who manages secrets. Nothing here reads a value; the vault may be sealed.
 * A change and its audit record are one transaction, under the lock that every change of the inventory takes, so an
 * approval is never given for a server that is changing at that moment.
 */
@Injectable()
export class ServerDestinationsService {
  constructor(
    @Inject(DATABASE) private readonly database: Database | undefined,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(CLOCK) private readonly now: () => number,
  ) {}

  private get db(): Database['client'] {
    return requireDatabase(this.database).client;
  }

  async list(serverId: string): Promise<ServerSecretDestinationList> {
    const server = await this.db.server.findUnique({
      where: { id: serverId },
      include: {
        hostKeys: { orderBy: [{ acceptedAt: 'asc' }, { id: 'asc' }] },
        access: {
          orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
          include: { secret: { select: SECRET_REF }, sudoSecret: { select: SECRET_REF } },
        },
        secretDestinations: { include: { secret: { select: SECRET_REF } } },
      },
    });
    if (!server) {
      throw new NotFoundException('There is no such server.');
    }
    const userIds = [
      ...new Set([
        ...server.hostKeys.flatMap((key) => (key.acceptedById ? [key.acceptedById] : [])),
        ...server.secretDestinations.flatMap((grant) =>
          grant.approvedById ? [grant.approvedById] : [],
        ),
      ]),
    ];
    const users =
      userIds.length === 0
        ? []
        : await this.db.user.findMany({
            where: { id: { in: userIds } },
            select: { id: true, username: true },
          });
    const names = new Map(users.map((user) => [user.id, user.username]));
    const nowMs = this.now();
    interface SecretRow {
      id: string;
      name: string;
      type: SecretType;
      expiresAt: Date | null;
    }
    const entries = new Map<
      string,
      {
        secret: SecretRow;
        purpose: ServerSecretPurpose;
        grant: GrantRow | null;
        usedBy: ServerSecretDestination['usedBy'];
      }
    >();
    const entryFor = (secret: SecretRow, purpose: ServerSecretPurpose) => {
      const key = `${secret.id}:${purpose}`;
      let entry = entries.get(key);
      if (!entry) {
        entry = { secret, purpose, grant: null, usedBy: [] };
        entries.set(key, entry);
      }
      return entry;
    };
    for (const access of server.access) {
      entryFor(access.secret, 'ssh').usedBy.push({
        accessId: access.id,
        username: access.username,
        role: 'login',
      });
      if (access.sudoSecret) {
        entryFor(access.sudoSecret, 'ssh').usedBy.push({
          accessId: access.id,
          username: access.username,
          role: 'sudo',
        });
      }
    }
    for (const grant of server.secretDestinations) {
      entryFor(grant.secret, grant.purpose).grant = grant;
    }
    const revision = server.sshDestinationRevision;
    const destinations = [...entries.values()]
      .map((entry) => this.toView(entry, revision, names, nowMs))
      .sort((a, b) => (a.secret.name < b.secret.name ? -1 : a.secret.name > b.secret.name ? 1 : 0));
    return {
      serverId: server.id,
      sshDestinationRevision: revision,
      address: server.address,
      sshPort: server.sshPort,
      hostKeys: server.hostKeys.map((key) => ({
        id: key.id,
        algorithm: key.algorithm,
        fingerprintSha256: key.fingerprintSha256,
        source: key.source,
        acceptedBy: key.acceptedById ? (names.get(key.acceptedById) ?? null) : null,
        acceptedAt: key.acceptedAt.toISOString(),
      })),
      destinations,
    };
  }

  private toView(
    entry: {
      secret: { id: string; name: string; type: SecretType; expiresAt: Date | null };
      purpose: ServerSecretPurpose;
      grant: GrantRow | null;
      usedBy: ServerSecretDestination['usedBy'];
    },
    revision: number,
    names: ReadonlyMap<string, string>,
    nowMs: number,
  ): ServerSecretDestination {
    const { grant, secret } = entry;
    return {
      secret: {
        id: secret.id,
        name: secret.name,
        type: secret.type,
        expiresAt: secret.expiresAt?.toISOString() ?? null,
        ...expiryView(secret.expiresAt, nowMs),
      },
      purpose: entry.purpose,
      state: !confirmed(grant)
        ? 'missing'
        : grant.approvedRevision === revision
          ? 'approved'
          : 'stale',
      approvedRevision: grant?.approvedRevision ?? null,
      approvedAt: grant?.approvedAt.toISOString() ?? null,
      approvedBy: grant?.approvedById ? (names.get(grant.approvedById) ?? null) : null,
      source: grant ? (grant.source === 'migration' ? 'migration' : 'confirmed') : null,
      usedBy: entry.usedBy,
    };
  }

  /**
   * Approves sending the secret to the server as it is now, named by its revision. The server must have a pinned key:
   * an approval says "this machine", and only a pinned key says which machine that is. Approving again for the same
   * revision changes nothing.
   */
  async approve(
    actor: Actor,
    serverId: string,
    secretId: string,
    purpose: ServerSecretPurpose,
    expectedRevision: number,
    meta: RequestMeta,
  ): Promise<ServerSecretDestination> {
    await this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SERVERS_LOCK_KEY})`;
      const server = await tx.server.findUnique({
        where: { id: serverId },
        include: { _count: { select: { hostKeys: true } } },
      });
      if (!server) {
        throw new NotFoundException('There is no such server.');
      }
      if (server.sshDestinationRevision !== expectedRevision) {
        throw new DestinationChangedException(
          'The address, the SSH port or the pinned host keys of the server changed since they were shown. Look at them again before approving.',
          { serverId, expectedRevision, revision: server.sshDestinationRevision },
        );
      }
      if (server._count.hostKeys === 0) {
        throw new CodedHttpException(
          409,
          'host_key_not_pinned',
          'No host key is pinned for this server, so there is nothing that says which machine the approval is for. Pin its host key first.',
        );
      }
      const secret = await tx.secret.findUnique({
        where: { id: secretId },
        select: { id: true, name: true, type: true },
      });
      if (!secret) {
        throw new NotFoundException('There is no such secret.');
      }
      if (!KINDS_FOR_PURPOSE[purpose].includes(secret.type)) {
        throw new BadRequestException(
          `The secret "${secret.name}" is of the kind "${secret.type}", which is not sent to a server for ${purpose}.`,
        );
      }
      const key = { serverId_secretId_purpose: { serverId, secretId, purpose } };
      const existing = await tx.serverSecretDestination.findUnique({ where: key });
      if (confirmed(existing) && existing.approvedRevision === expectedRevision) {
        // The same explicit approval again.
        return;
      }
      const data = {
        approvedRevision: expectedRevision,
        approvedAt: new Date(),
        approvedById: actor.id,
        source: 'confirmed',
      };
      await tx.serverSecretDestination.upsert({
        where: key,
        create: { serverId, secretId, purpose, ...data },
        update: data,
      });
      await this.audit.record(
        {
          action: 'secret.destination.granted',
          outcome: 'success',
          actor,
          object: { type: 'server', id: serverId },
          details: {
            secret_id: secretId,
            secret_type: secret.type,
            purpose,
            revision: expectedRevision,
            previous_revision: existing?.approvedRevision ?? null,
            address: server.address.slice(0, 200),
            ssh_port: server.sshPort,
            host_keys: server._count.hostKeys,
          },
          meta,
        },
        tx,
      );
    });
    const view = (await this.list(serverId)).destinations.find(
      (entry) => entry.secret.id === secretId,
    );
    if (!view) {
      throw new NotFoundException('The approval is gone already.');
    }
    return view;
  }

  /** Withdraws the approval that was shown (`expectedRevision`), current or stale. Nothing there: nothing to do. */
  async revoke(
    actor: Actor,
    serverId: string,
    secretId: string,
    purpose: ServerSecretPurpose,
    expectedRevision: number,
    meta: RequestMeta,
  ): Promise<void> {
    await this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SERVERS_LOCK_KEY})`;
      const server = await tx.server.findUnique({ where: { id: serverId }, select: { id: true } });
      if (!server) {
        throw new NotFoundException('There is no such server.');
      }
      const key = { serverId_secretId_purpose: { serverId, secretId, purpose } };
      const existing = await tx.serverSecretDestination.findUnique({ where: key });
      if (!existing) {
        return;
      }
      if (existing.approvedRevision !== expectedRevision) {
        throw new DestinationChangedException(
          'The approval was given again meanwhile, for another state of the server. Look at it again before withdrawing it.',
          { serverId, expectedRevision, approvedRevision: existing.approvedRevision },
        );
      }
      await tx.serverSecretDestination.delete({ where: key });
      await this.audit.record(
        {
          action: 'secret.destination.revoked',
          outcome: 'success',
          actor,
          object: { type: 'server', id: serverId },
          details: {
            secret_id: secretId,
            purpose,
            revision: existing.approvedRevision,
            source: existing.source,
          },
          meta,
        },
        tx,
      );
    });
  }
}
