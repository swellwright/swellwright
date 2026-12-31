import type {
  Permission,
  ServerHostKey,
  ServerSecretDestination,
  ServerSecretDestinationList,
} from '@swellwright/contracts';

import {
  ApiRequestError,
  approveSshSecretDestination,
  revokeSshSecretDestination,
  StepUpCancelledError,
} from '../api.js';
import { enrollmentQueryKey } from '../enrollment/enrollment-model.js';

export interface SshDestinationIdentity {
  readonly revision: number;
  readonly address: string;
  readonly sshPort: number;
  readonly hostKeys: readonly Readonly<Pick<ServerHostKey, 'algorithm' | 'fingerprintSha256'>>[];
}

export type SshDestinationAction = 'approve' | 'revoke';

export interface SshDestinationReview {
  readonly action: SshDestinationAction;
  readonly serverId: string;
  readonly secret: Readonly<Pick<ServerSecretDestination['secret'], 'id' | 'name' | 'type'>>;
  readonly expectedRevision: number;
  readonly destination: SshDestinationIdentity;
}

interface ReviewEnvironment {
  elevate: <T>(action: () => Promise<T>) => Promise<T>;
  isCurrent: () => boolean;
  refresh: () => Promise<unknown>;
}

export function sshDestinationAccess(permissions: readonly Permission[]) {
  // The drawer belongs to the signed-in console; writes are never exposed to token clients.
  const canRead = permissions.includes('servers:read');
  return { canRead, canManage: canRead && permissions.includes('vault:manage') };
}

export function sshDestinationQueryKey(serverId: string) {
  // The vault already invalidates this prefix on changes to secrets, including name and expiry.
  return ['vault', 'ssh-destinations', serverId] as const;
}

/**
 * What an approval or a revocation makes stale: the list of the approvals itself, and the first steps of connecting a
 * clean server, which read the approval of the password from their own state (ADR 0060).
 */
export async function refreshAfterDestinationReview(
  client: {
    invalidateQueries(filters: { queryKey: readonly unknown[]; exact?: boolean }): Promise<unknown>;
  },
  serverId: string,
): Promise<void> {
  await client.invalidateQueries({ queryKey: sshDestinationQueryKey(serverId), exact: true });
  await client.invalidateQueries({ queryKey: enrollmentQueryKey(serverId), exact: true });
}

export function sshDestinationActions(entry: ServerSecretDestination, hasPins: boolean) {
  return {
    approve: hasPins && entry.usedBy.length > 0 && entry.state !== 'approved',
    revoke: entry.approvedRevision !== null,
  };
}

/** Capture only the identity and metadata the person will see in the confirmation. */
export function reviewSshDestination(
  action: SshDestinationAction,
  list: ServerSecretDestinationList,
  secretId: string,
  permissions: readonly Permission[],
): SshDestinationReview | undefined {
  if (!sshDestinationAccess(permissions).canManage) return undefined;
  const entry = list.destinations.find((row) => row.secret.id === secretId);
  if (!entry || !sshDestinationActions(entry, list.hostKeys.length > 0)[action]) return undefined;
  const expectedRevision =
    action === 'approve' ? list.sshDestinationRevision : entry.approvedRevision;
  if (expectedRevision === null) return undefined;
  const { id, name, type } = entry.secret;
  return {
    action,
    serverId: list.serverId,
    secret: { id, name, type },
    expectedRevision,
    destination: {
      revision: list.sshDestinationRevision,
      address: list.address,
      sshPort: list.sshPort,
      hostKeys: list.hostKeys.map(({ algorithm, fingerprintSha256 }) => ({
        algorithm,
        fingerprintSha256,
      })),
    },
  };
}

/** Only a step-up challenge can resend a write, and only with the exact same reviewed revision. */
export async function runSshDestinationReview(
  review: SshDestinationReview,
  { elevate, isCurrent, refresh }: ReviewEnvironment,
): Promise<'applied' | 'changed'> {
  const { action, serverId, secret, expectedRevision } = review;
  let result: 'applied' | 'changed' = 'applied';
  try {
    await elevate(async () => {
      if (!isCurrent()) throw new StepUpCancelledError();
      if (action === 'approve') {
        await approveSshSecretDestination(serverId, secret.id, { expectedRevision });
      } else {
        await revokeSshSecretDestination(serverId, secret.id, { expectedRevision });
      }
    });
  } catch (error) {
    if (!(
      error instanceof ApiRequestError &&
      error.status === 409 &&
      error.code === 'destination_changed'
    )) {
      throw error;
    }
    result = 'changed';
  }
  // Refresh the list; never reconstruct or submit an action from that fresh data.
  await refresh();
  return result;
}
