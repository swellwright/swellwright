import type {
  EnrollmentCheck,
  EnrollmentCheckStatus,
  EnrollmentReport,
  EnrollmentState,
  HostKeyScan,
} from '@swellwright/contracts';

import { ApiRequestError } from '../api.js';

/** The cache key of the state of a server's enrollment. */
export const enrollmentQueryKey = (serverId: string) => ['server', serverId, 'enrollment'] as const;

/** Why the check cannot be started yet; `null` when it can. The order is the order the person fixes things in. */
export type CheckBlock = 'forbidden' | 'confirmation' | 'entry' | 'approval' | null;

type Candidate = EnrollmentState['accessCandidates'][number];

/** The entries a check can log in with: a `root` login with a password and no sudo. */
export const eligibleEntries = (state: EnrollmentState): Candidate[] =>
  state.accessCandidates.filter((entry) => entry.eligible);

/**
 * What stands between the person and the check. The server decides in the end (it re-checks every one of these); this
 * only keeps the button honest and says which step is next.
 */
export function checkBlock(
  state: EnrollmentState,
  accessId: string | null,
  canExec: boolean,
): CheckBlock {
  if (!canExec) return 'forbidden';
  if (state.hostKeyConfirmation === null) return 'confirmation';
  const entry = state.accessCandidates.find((candidate) => candidate.accessId === accessId);
  if (!entry?.eligible) return 'entry';
  if (!entry.approved) return 'approval';
  return null;
}

/** The entry that is chosen when the person has not chosen one: the only eligible one, else none. */
export function defaultEntry(state: EnrollmentState): string | null {
  const entries = eligibleEntries(state);
  return entries.length === 1 ? (entries[0]?.accessId ?? null) : null;
}

/** The order the checks are read in: what stops the installation first, what is fine last. */
const STATUS_ORDER: readonly EnrollmentCheckStatus[] = [
  'blocks',
  'unchecked',
  'warning',
  'will_fix',
  'ok',
];

export const STATUS_COLOR: Readonly<Record<EnrollmentCheckStatus, string>> = {
  ok: 'teal',
  will_fix: 'cyan',
  warning: 'yellow',
  blocks: 'red',
  unchecked: 'gray',
};

/** Stable: within one status the checks stay in the order of the contract. */
export function orderedChecks(report: EnrollmentReport): EnrollmentCheck[] {
  return STATUS_ORDER.flatMap((status) => report.checks.filter((check) => check.status === status));
}

/** The values of a check as text for the sentence: numbers and flags are written, nothing is left to chance. */
export function sentenceValues(check: EnrollmentCheck): Record<string, string> {
  return Object.fromEntries(
    Object.entries(check.values).map(([key, value]) => [key, String(value)]),
  );
}

/** A report made for another destination than the one the server has now is shown, but not as current. */
export const isStaleReport = (report: EnrollmentReport, state: EnrollmentState): boolean =>
  report.destinationRevision !== state.destinationRevision;

/**
 * Where an unanswered request ID is kept so that it survives a reload of the page: a store of the tab (`sessionStorage`).
 * Only the ID and what it is for are written, never a secret.
 */
export interface PendingStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const tabStore = (): PendingStore | null => {
  try {
    return (globalThis as { sessionStorage?: PendingStore }).sessionStorage ?? null;
  } catch {
    return null;
  }
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * The ID of one attempt, kept for as long as the answer to it is not known, and kept across a reload of the page. A request
 * whose answer never arrived (the connection broke, the server said another check is under way, the page was reloaded) is
 * repeated with the same ID: the server never logs in again for it and tells what it recorded. Only a known end clears it:
 * a report, or an error the server wrote that is a final answer for this request. `reconcile` clears it when the state of
 * the server shows the attempt has ended.
 */
export class AttemptIds {
  private kept: { id: string; key: string } | null = null;

  constructor(
    private readonly make: () => string = () => globalThis.crypto.randomUUID(),
    private readonly slot = 'sw:enrollment:pending',
    private readonly store: PendingStore | null = tabStore(),
  ) {
    this.kept = this.load();
  }

  private load(): { id: string; key: string } | null {
    try {
      const raw = this.store?.getItem(this.slot);
      if (raw === null || raw === undefined) return null;
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== 'object' || parsed === null) return null;
      const { id, key } = parsed as { id?: unknown; key?: unknown };
      return typeof id === 'string' && UUID.test(id) && typeof key === 'string' && key.length < 200
        ? { id, key }
        : null;
    } catch {
      return null;
    }
  }

  private save(): void {
    try {
      if (this.kept === null) this.store?.removeItem(this.slot);
      else this.store?.setItem(this.slot, JSON.stringify(this.kept));
    } catch {
      // A store that refuses writes (private mode, quota) costs the survival of the ID across a reload, nothing else.
    }
  }

  /**
   * The ID for the next request. `key` names what the request is for (the server, the entry and the revision): an ID kept
   * from an unanswered request is reused only for the very same request. For another one a new ID is made, and the
   * server, not the console, refuses it while the earlier attempt may still be running.
   */
  next(key: string): string {
    if (this.kept?.key !== key) {
      this.kept = { id: this.make(), key };
      this.save();
    }
    return this.kept.id;
  }

  /**
   * Called with how the request ended. The ID is spent by a report (no error) and by the two answers the server gives
   * for a recorded request every time it is asked: `enrollment_outcome_unknown` (its end was lost) and
   * `enrollment_request_refused` (it was refused before any login). Every other error keeps it, whatever it is: a refusal such as 429 is raised before the server looks the request up, so it says nothing about
   * an attempt that may have been made by an earlier send of this ID, and a new ID could log in a second time. `reconcile`
   * spends it when the server's own state shows the attempt ended.
   */
  settle(error: unknown): void {
    const spent =
      error === undefined ||
      error === null ||
      (error instanceof ApiRequestError &&
        (error.code === 'enrollment_outcome_unknown' ||
          error.code === 'enrollment_request_refused'));
    if (!spent) return;
    this.kept = null;
    this.save();
  }

  /** The server's last attempt is the kept request and it has ended (a report, a refusal, a lost end): the ID is spent. */
  reconcile(last: EnrollmentState['lastAttempt']): void {
    if (this.kept === null || last === null) return;
    if (last.requestId.toLowerCase() === this.kept.id.toLowerCase() && last.state !== 'reserved') {
      this.kept = null;
      this.save();
    }
  }

  get pending(): boolean {
    return this.kept !== null;
  }
}

/**
 * The call of one press of "Check", built once: the request ID is taken here, before the step-up dialog is asked for a
 * code. The dialog may stay open while the state of the server is read again (the revision, the entry); the call that
 * runs after the code is accepted is this one, with this ID and this body, not a new one made from the state of the
 * moment. A request that is repeated is the same request.
 */
export function preflightAction<T>(
  ids: AttemptIds,
  key: string,
  body: { accessId: string; expectedRevision: number },
  send: (request: { accessId: string; expectedRevision: number; requestId: string }) => Promise<T>,
): () => Promise<T> {
  const request = { ...body, requestId: ids.next(key) };
  return () => send(request);
}

/** A scan is current only for the destination it was read for: another revision means the server moved on. */
export const isCurrentScan = (scan: HostKeyScan, state: EnrollmentState): boolean =>
  scan.sshDestinationRevision === state.destinationRevision;

/** What to ask the server to pin: the key the person saw, for the revision the scan was read at (never a later one). */
export function confirmRequestOf(
  scan: HostKeyScan,
  replace: boolean,
): { fingerprintSha256: string; expectedRevision: number; replace?: true } {
  return {
    fingerprintSha256: scan.fingerprintSha256,
    expectedRevision: scan.sshDestinationRevision,
    ...(replace ? { replace: true as const } : {}),
  };
}
