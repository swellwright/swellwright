import { createHash } from 'node:crypto';

import { type EnrollmentInterlockReason } from '@swellwright/contracts';
import { canonicalJson } from '@swellwright/conventions';
import { z } from 'zod';

/**
 * When a permission to send is valid (ADR 0061, decision of the owner 2026-12-31): strictly, it is given again after every
 * start of the application. It names the launch (a new identifier on every process start), the generation of the
 * installation and the cluster of the database, and nothing else makes it valid: not a restart, a reconnect, a migration or
 * a setting. This is the only place that compares them. If the owner later decides that a permission may outlive an
 * ordinary restart, this file and its test are what changes.
 */

/** What the operator's local command writes. `digest` is over the other fields: damage is told from a different decision. */
export const PermissionFileSchema = z
  .object({
    version: z.literal(1),
    launchId: z.uuid(),
    generation: z.number().int().min(1),
    clusterId: z.string().regex(/^[0-9]{1,20}$/u),
    slot: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/u),
    /** The digest of the whole designation (every server ID and address) the operator saw when arming. */
    designationDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    grantedAt: z.iso.datetime(),
    digest: z.string().regex(/^[0-9a-f]{64}$/u),
  })
  .strict();
export type PermissionFile = z.infer<typeof PermissionFileSchema>;

export function permissionDigest(body: Omit<PermissionFile, 'digest'>): string {
  return createHash('sha256').update(canonicalJson(body)).digest('hex');
}

export function makePermission(body: Omit<PermissionFile, 'digest' | 'version'>): PermissionFile {
  const complete = { version: 1 as const, ...body };
  return { ...complete, digest: permissionDigest(complete) };
}

/** What the running application is: the launch it is, the generation of the installation and the cluster it is joined to. */
export interface CurrentIdentity {
  readonly launchId: string;
  readonly generation: number;
  readonly clusterId: string;
  readonly slot: string;
  readonly designationDigest: string;
}

export type PermissionVerdict =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: Extract<EnrollmentInterlockReason, `permission_${string}`>;
    };

/** Judges the content of the permission file (`undefined` when there is no file) against the running application. */
export function judgePermission(raw: unknown, current: CurrentIdentity): PermissionVerdict {
  if (raw === undefined) return { ok: false, reason: 'permission_absent' };
  const parsed = PermissionFileSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: 'permission_damaged' };
  const { digest, ...body } = parsed.data;
  if (digest !== permissionDigest(body)) return { ok: false, reason: 'permission_damaged' };
  if (body.launchId !== current.launchId) {
    return { ok: false, reason: 'permission_other_launch' };
  }
  if (body.generation !== current.generation) {
    return { ok: false, reason: 'permission_other_generation' };
  }
  if (body.clusterId !== current.clusterId || body.slot !== current.slot) {
    return { ok: false, reason: 'permission_other_cluster' };
  }
  // Any change of the designation since the operator armed (an address or a server ID added or removed, the slot, the
  // generation) is a different thing than the one consented to: arm again.
  if (body.designationDigest !== current.designationDigest) {
    return { ok: false, reason: 'permission_other_designation' };
  }
  return { ok: true };
}
