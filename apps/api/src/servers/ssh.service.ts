import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import type { ErrorCode, SSH_FAILURE_CODES } from '@swellwright/contracts';
import {
  fetchHostKey,
  HostKeyMismatchError,
  hostKeyAlgorithmsPreferring,
  resolveTargetAddress,
  type ServerHostKey,
  SshAbortError,
  SshAuthError,
  SshConnectError,
  SshConnection,
  SshError,
  SshInputError,
  SshPool,
  SshTimeoutError,
  type SshTarget,
  validateTargetAddress,
} from '@swellwright/ssh';

import { type AppConfig } from '../config.js';
import { CodedHttpException, DestinationChangedException } from '../http.js';
import { CONFIG } from '../tokens.js';
import { VaultService, type UseOptions } from '../vault/vault.service.js';
import { type SshDestinationRef, sshBinding } from './destinations.js';

export type { SshDestinationRef } from './destinations.js';

/** What a connection gives to the operation that runs on it. */
export interface SshSession {
  readonly connection: SshConnection;
  /** The stored sudo password, for the calls that need `sudo`; undefined when there is none. */
  readonly sudoPassword: string | undefined;
  /**
   * The revision of the server the connection was admitted for (ADR 0051). An operation that writes what it found
   * writes it only while the server is still at this revision.
   */
  readonly revision: number;
  readonly access: { readonly id: string; readonly bindingRevision: number };
}

type FailureCode = (typeof SSH_FAILURE_CODES)[number];

/** A failure of the SSH layer, as the API reports it. */
export interface SshProblem {
  readonly status: number;
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: unknown;
}

/** True for the codes a check reports as a result instead of an HTTP error (the login did not work). */
export function isLoginFailure(code: ErrorCode): code is FailureCode {
  return (
    code === 'ssh_connect_failed' ||
    code === 'ssh_auth_failed' ||
    code === 'ssh_key_invalid' ||
    code === 'ssh_timeout' ||
    code === 'ssh_failed'
  );
}

/**
 * Says what an error of the SSH layer means for the API (ADR 0037). Returns null for anything that is not a failure
 * of the SSH layer: that is a defect, and it stays a 500. The messages come from the layer, which never puts a secret
 * in one. A host key that is not the pinned one is its own, prominent error and carries both fingerprints.
 */
export function sshProblem(error: unknown): SshProblem | null {
  if (error instanceof HostKeyMismatchError) {
    return {
      status: 409,
      code: 'host_key_mismatch',
      message: `The server shows the host key ${error.actual}, which is not the pinned one. If the operating system of the server was reinstalled, scan the key and replace the pinned one; otherwise somebody may be answering in its place. No credential was sent.`,
      details: { expected: [...error.expected], actual: error.actual },
    };
  }
  if (error instanceof SshAuthError) {
    return error.code === 'ssh_key_invalid'
      ? { status: 409, code: 'ssh_key_invalid', message: error.message }
      : { status: 502, code: 'ssh_auth_failed', message: error.message };
  }
  if (error instanceof SshTimeoutError) {
    return {
      status: 504,
      code: 'ssh_timeout',
      message: error.message,
      details: { phase: error.phase },
    };
  }
  if (error instanceof SshConnectError) {
    return {
      status: 502,
      code: 'ssh_connect_failed',
      message: error.message,
      details: { reason: error.reason },
    };
  }
  if (error instanceof SshError) {
    return { status: 502, code: 'ssh_failed', message: error.message };
  }
  return null;
}

export function sshException(problem: SshProblem): CodedHttpException {
  return new CodedHttpException(problem.status, problem.code, problem.message, problem.details);
}

/** The least time that must be left of a one-shot check, at the moment before it connects (`withAccessOnce`). */
const MIN_REMAINING_BEFORE_LOGIN_MS = 15_000;
/** The least time that must be left at the moment the password is about to be sent (the look itself needs some). */
const MIN_REMAINING_BEFORE_PASSWORD_MS = 5_000;

/**
 * Everything that opens a connection to a server (ADR 0037): the address policy is applied first, the pinned host key
 * is required and checked before a credential leaves, the secrets are read from the vault for the length of the call,
 * and one pool per process shares and bounds the connections. A login goes where the inventory says, read together with
 * the approvals of the secrets (ADR 0051); only a scan, which sends no credential, takes an address from its caller.
 */
@Injectable()
export class SshService implements OnApplicationShutdown {
  private readonly pool = new SshPool({ maxPerHost: 2, idleMs: 10_000, acquireTimeoutMs: 30_000 });

  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(VaultService) private readonly vault: VaultService,
  ) {}

  onApplicationShutdown(): void {
    this.pool.closeAll();
  }

  /** Drops every pooled connection: after a host key was revoked nothing may keep using the old trust. */
  closeConnections(): void {
    this.pool.closeAll();
  }

  /**
   * The address to connect to, or a 409 when the policy refuses it. A host name is resolved and every answer is
   * checked; the connection then goes to the checked address, and the pinned host key proves who answers.
   */
  private async resolve(address: string): Promise<string> {
    const policy = this.config.ssh.policy;
    const check = validateTargetAddress(address, policy);
    if (!check.allowed) {
      throw new CodedHttpException(
        409,
        'address_not_allowed',
        `${check.reason} Change the address of the server, or the SW_SSH_ALLOW_* settings of this installation.`,
        { kind: check.kind },
      );
    }
    try {
      return (await resolveTargetAddress(address, policy)).address;
    } catch (error) {
      if (error instanceof SshInputError) {
        // Past the check above, so either the name does not resolve or it resolves to an address the policy refuses.
        if (error.message.startsWith('The host name')) {
          throw new CodedHttpException(502, 'ssh_connect_failed', error.message, { reason: 'dns' });
        }
        throw new CodedHttpException(409, 'address_not_allowed', error.message);
      }
      throw error;
    }
  }

  /**
   * Reads the host key the server shows, with no credential involved. A server has keys of several types and shows
   * the one the client prefers: `keyTypes` (the types of the keys pinned for it) make the pinned types the preferred
   * ones, so that a key the server gained later is not taken for a changed one.
   */
  async scanHostKey(
    address: string,
    port: number,
    keyTypes: readonly string[],
  ): Promise<ServerHostKey> {
    const host = await this.resolve(address);
    try {
      return await fetchHostKey(host, port, {
        timeoutMs: this.config.ssh.connectTimeoutMs,
        ...(keyTypes.length === 0
          ? {}
          : { algorithms: { serverHostKey: hostKeyAlgorithmsPreferring(keyTypes) } }),
      });
    } catch (error) {
      const problem = sshProblem(error);
      throw problem ? sshException(problem) : error;
    }
  }

  /**
   * Logs in with an access entry of a server and runs `operation` (ADR 0037, ADR 0051). The vault reads the server,
   * its pinned keys, the entry and the approvals of its secrets in the same step as the secrets themselves, and the
   * connection is built from that and nothing else: the caller names the server and the entry, never an address, a port,
   * a key or a secret. Refuses (409) when no host key is pinned, when a secret of the entry is not approved for the
   * server as it is now (`secret_destination_unapproved`) and when the server is not at `expectedRevision`
   * (`destination_changed`); nothing is sent then. Failures of the SSH layer come out as `CodedHttpException`; the
   * caller decides which of them are results.
   */
  async withAccess<T>(
    ref: SshDestinationRef,
    operation: (session: SshSession) => Promise<T>,
    options?: UseOptions,
  ): Promise<T> {
    // The secrets stay in these variables for the length of the call: nothing logs them, no error carries them.
    // An expired secret is refused by the vault (409 `secret_expired`), before anything is sent (ADR 0042).
    const { context: server, values } = await this.vault.takeBound(
      { kind: 'server_access', id: ref.accessId },
      options,
      sshBinding(ref),
    );
    const [secret, sudoPassword] = values;
    if (secret === undefined || (server.access.sudo && sudoPassword === undefined)) {
      throw new Error('The vault did not return the secrets of the access entry.');
    }
    const host = await this.resolve(server.address);
    const target: SshTarget = {
      host,
      port: server.port,
      username: server.access.username,
      auth:
        server.access.method === 'key'
          ? { kind: 'key', privateKey: secret }
          : { kind: 'password', password: secret },
      hostKey: {
        mode: 'pinned',
        fingerprints: server.fingerprints,
        keyTypes: server.hostKeyTypes,
      },
      connectTimeoutMs: this.config.ssh.connectTimeoutMs,
    };
    try {
      return await this.pool.withConnection(target, (connection) =>
        operation({
          connection,
          sudoPassword: server.access.sudo ? sudoPassword : undefined,
          revision: server.revision,
          access: { id: server.access.id, bindingRevision: server.access.bindingRevision },
        }),
      );
    } catch (error) {
      const problem = sshProblem(error);
      throw problem ? sshException(problem) : error;
    }
  }

  /**
   * One login, once (ADR 0060): like `withAccess`, but on a connection of its own that is never pooled, never reused
   * and always closed, with one hard deadline over the connect and the operation together. `onlyFingerprints` are the
   * only pinned keys the server may have (a person confirmed exactly that key): any other set is refused before a
   * credential is sent. The operation runs once; a failure of the SSH layer is thrown as it is (`withAccess` maps it),
   * so the caller can tell a login that did not work from a refusal that sent nothing.
   */
  async withAccessOnce<T>(
    ref: SshDestinationRef,
    onlyFingerprints: readonly string[],
    deadlineMs: number,
    operation: (session: SshSession, remainingMs: () => number) => Promise<T>,
    /** When the deadline started: the moment the intent was committed, so that waiting for the vault counts too. */
    startedAtMs: number = Date.now(),
  ): Promise<T> {
    const started = startedAtMs;
    const { context: server, values } = await this.vault.takeBound(
      { kind: 'server_access', id: ref.accessId },
      undefined,
      sshBinding(ref),
    );
    const [secret] = values;
    if (secret === undefined || server.access.method !== 'password') {
      throw new Error('The vault did not return the password of the access entry.');
    }
    if (
      server.fingerprints.length !== onlyFingerprints.length ||
      !onlyFingerprints.every((fingerprint) => server.fingerprints.includes(fingerprint))
    ) {
      throw new DestinationChangedException(
        'The pinned host keys of the server are not the one that was confirmed. Nothing was sent.',
        { serverId: server.serverId, revision: server.revision },
      );
    }
    const remaining = (): number => Math.max(0, deadlineMs - (Date.now() - started));
    const tooLate = (): CodedHttpException =>
      new CodedHttpException(
        409,
        'enrollment_deadline',
        'The time for this check ran out before a connection was made. Nothing was sent.',
      );
    // The time that is left must cover a connection and a look; otherwise nothing is sent (the gate that keeps a
    // second check away lasts only as long as the deadline measured from the intent).
    if (remaining() < MIN_REMAINING_BEFORE_LOGIN_MS) throw tooLate();
    const host = await this.resolve(server.address);
    if (remaining() < MIN_REMAINING_BEFORE_LOGIN_MS) throw tooLate();
    const late = { expired: false };
    const abort = new AbortController();
    const target: SshTarget = {
      host,
      port: server.port,
      username: server.access.username,
      auth: { kind: 'password', password: secret },
      hostKey: {
        mode: 'pinned',
        fingerprints: server.fingerprints,
        keyTypes: server.hostKeyTypes,
      },
      connectTimeoutMs: Math.max(
        1_000,
        Math.min(this.config.ssh.connectTimeoutMs, remaining() - 10_000),
      ),
      // Exactly one password attempt, no `none` request before it and no other method after it, and the last look at
      // the clock happens at the moment ssh2 is about to send it: a pause (the event loop, the resolver) before that
      // moment cannot let the password out after the deadline.
      passwordOnly: true,
      beforePassword: () => !late.expired && remaining() >= MIN_REMAINING_BEFORE_PASSWORD_MS,
      // The deadline ends the socket, in the middle of the handshake too.
      signal: abort.signal,
    };
    let connection: SshConnection | undefined;
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        late.expired = true;
        abort.abort();
        connection?.close();
        reject(new SshTimeoutError('connect', deadlineMs));
      }, remaining());
    });
    const run = (async (): Promise<T> => {
      try {
        connection = await SshConnection.connect(target);
      } catch (error) {
        // The password was held back or the socket was ended because the time ran out: that is the deadline.
        if (error instanceof SshAbortError) throw new SshTimeoutError('connect', deadlineMs);
        throw error;
      }
      if (late.expired) {
        connection.close();
        throw new SshTimeoutError('connect', deadlineMs);
      }
      return operation(
        {
          connection,
          sudoPassword: undefined,
          revision: server.revision,
          access: { id: server.access.id, bindingRevision: server.access.bindingRevision },
        },
        remaining,
      );
    })();
    // A late failure of the loser of the race is not an unhandled rejection.
    run.catch(() => undefined);
    try {
      return await Promise.race([run, deadline]);
    } catch (error) {
      const problem = sshProblem(error);
      throw problem ? sshException(problem) : error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      connection?.close();
    }
  }
}
