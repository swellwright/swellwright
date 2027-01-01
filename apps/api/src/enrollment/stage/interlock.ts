import { createHash, randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import {
  type EnrollmentInterlockReason,
  type EnrollmentStageRefusal,
} from '@swellwright/contracts';
import { canonicalJson } from '@swellwright/conventions';
import { type DatabaseSession } from '@swellwright/db';
import { z } from 'zod';

import { judgePermission } from './arm-policy.js';
import {
  appendLineDurably,
  createFileDurably,
  durabilityOfDirectory,
  isWritableDirectory,
  writeFileAtomically,
} from './durable-files.js';

/**
 * The restore interlock (ADR 0061). The right to one send must not survive a replaced database: a database brought back
 * from a copy has forgotten that a send may have happened, and the one place that remembers is outside it. This is that
 * place and the rule that reads it.
 *
 * Two directories of the host, outside the data of PostgreSQL, Valkey, the dumps and the project:
 *  - the operator's (mounted read-only into the application): `designation.json`, the one test server that may be
 *    written to, and `permission.json`, the permission an operator gave by a local command;
 *  - the ledger's (the one writer of the application): `ledger.jsonl`, whose first line is the header an operator wrote
 *    when initialising it (and pins the one slot of the installation for good) and whose other lines are the sends that
 *    were possible, and `state.json`, what the running application says it is (its launch, whether it is armed, why not).
 *
 * The one writer is whoever holds the session-level advisory lock that the dedicated session to PostgreSQL took when it
 * opened (`DatabaseSession.writer`): the lock lives and dies with that connection, and the transaction that issues the
 * right runs on that same connection, so the connection lost is a commit that fails.
 *
 * Every start is disarmed. It is armed, for this launch only, by an operator, and loses the permission with the dedicated
 * session: a reconnect does not give it back.
 */

const LEDGER_FILE = 'ledger.jsonl';
const STATE_FILE = 'state.json';
const PERMISSION_FILE = 'permission.json';
const DESIGNATION_FILE = 'designation.json';

const UuidSchema = z.uuid();
const SlotSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/u);
const Hex64Schema = z.string().regex(/^[0-9a-f]{64}$/u);

/** The one test server that may be written to, with every name it is known by (an alias is a name of the same machine). */
export const DesignationFileSchema = z
  .object({
    version: z.literal(1),
    slot: SlotSchema,
    generation: z.number().int().min(1),
    serverIds: z.array(UuidSchema).min(1).max(16),
    addresses: z.array(z.string().min(1).max(255)).max(16),
    digest: Hex64Schema,
  })
  .strict();
export type DesignationFile = z.infer<typeof DesignationFileSchema>;

export function designationDigest(body: Omit<DesignationFile, 'digest'>): string {
  return createHash('sha256').update(canonicalJson(body)).digest('hex');
}

export function makeDesignation(
  body: Omit<DesignationFile, 'digest' | 'version'>,
): DesignationFile {
  const complete = { version: 1 as const, ...body };
  return { ...complete, digest: designationDigest(complete) };
}

const GENESIS = '0'.repeat(64);

/** The first line of a ledger: written once by the operator, it pins the one physical slot of the installation. */
const LedgerHeaderSchema = z
  .object({
    v: z.literal(1),
    seq: z.literal(1),
    prev: z.literal(GENESIS),
    kind: z.literal('header'),
    ledgerId: UuidSchema,
    slot: SlotSchema,
    createdAt: z.iso.datetime(),
    h: Hex64Schema,
  })
  .strict();
export type LedgerHeader = z.infer<typeof LedgerHeaderSchema>;

const LedgerSendSchema = z
  .object({
    v: z.literal(1),
    seq: z.number().int().min(2),
    prev: Hex64Schema,
    kind: z.literal('possible_send'),
    launchId: UuidSchema,
    generation: z.number().int().min(1),
    clusterId: z.string().regex(/^[0-9]{1,20}$/u),
    slot: SlotSchema,
    attemptId: UuidSchema,
    planHash: Hex64Schema,
    at: z.iso.datetime(),
    h: Hex64Schema,
  })
  .strict();
/** One possible send of the ledger. */
export type LedgerEntry = z.infer<typeof LedgerSendSchema>;

const entryHash = (body: object): string =>
  createHash('sha256').update(canonicalJson(body)).digest('hex');

/** A refusal with the closed reasons of the contract, so callers and tests tell them apart. */
export class StageRefusalError extends Error {
  constructor(
    readonly refusal: EnrollmentStageRefusal,
    readonly reasons: readonly EnrollmentInterlockReason[] = [],
  ) {
    super(`The right to one send was refused: ${refusal}.`);
    this.name = 'StageRefusalError';
  }
}

export type InterlockStatus =
  | {
      readonly armed: true;
      readonly launchId: string;
      readonly generation: number;
      readonly clusterId: string;
      readonly slot: string;
      readonly designationDigest: string;
    }
  | {
      readonly armed: false;
      readonly launchId: string;
      readonly reasons: readonly EnrollmentInterlockReason[];
    };

/** What a possible send binds: the attempt, the plan it sends, the machine and the generation of the installation. */
export interface DispatchBinding {
  readonly attemptId: string;
  readonly planHash: string;
  readonly slot: string;
  readonly generation: number;
}

/** One string for a complete binding, equal on the side of the ledger and on the side of the database. */
export function dispatchKey(binding: DispatchBinding): string {
  return JSON.stringify([binding.attemptId, binding.planHash, binding.slot, binding.generation]);
}

/** Where the interlock reads the `dispatch` events of the database from, when the caller is inside a transaction. */
export interface DispatchReaders {
  readonly known: (entries: readonly DispatchBinding[]) => Promise<ReadonlySet<string>>;
  readonly all: () => Promise<ReadonlySet<string>>;
}

export interface InterlockOptions {
  /** The directory the operator writes and the application only reads. */
  readonly operatorDir: string;
  /** The directory only the writer writes. */
  readonly ledgerDir: string;
  /** The dedicated session to PostgreSQL that the permission lives and dies with, and that issues on. */
  readonly session: DatabaseSession;
  /**
   * Which of these sends of the ledger the database that is connected now holds as a `dispatch`, by the complete binding
   * (`dispatchKey`: attempt, plan hash, slot and generation), not by the attempt alone.
   */
  readonly knownDispatches: (entries: readonly DispatchBinding[]) => Promise<ReadonlySet<string>>;
  /**
   * Every `dispatch` the connected database holds, by `dispatchKey`. Each was written to the ledger before its transaction
   * could commit, so one the ledger lacks means that the ledger was lost or cut back. Left out only by tests of the other
   * half.
   */
  readonly dispatchedInDatabase?: () => Promise<ReadonlySet<string>>;
  readonly now?: () => Date;
  readonly launchId?: string;
  /** For tests of a filesystem that cannot be made read-only or durable here; the defaults are the real probes. */
  readonly probes?: {
    readonly operatorDirWritable?: (directory: string) => Promise<boolean>;
    readonly directoryDurability?: (directory: string) => Promise<'not_durable' | undefined>;
  };
  /** Tests only: a pause inside the window in which the possible send is being made durable. */
  readonly hooks?: {
    readonly beforeLedgerAppend?: () => Promise<void>;
  };
}

async function directoryProblem(
  path: string,
): Promise<'control_dir_missing' | 'control_dir_damaged' | undefined> {
  try {
    const stats = await stat(path);
    return stats.isDirectory() ? undefined : 'control_dir_damaged';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? 'control_dir_missing'
      : 'control_dir_damaged';
  }
}

async function readJson(
  path: string,
): Promise<{ kind: 'absent' } | { kind: 'damaged' } | { kind: 'ok'; value: unknown }> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { kind: 'absent' }
      : { kind: 'damaged' };
  }
  try {
    return { kind: 'ok', value: JSON.parse(text) as unknown };
  } catch {
    return { kind: 'damaged' };
  }
}

/** Reads the designation the operator wrote, with its digest checked. */
export async function readDesignation(
  operatorDir: string,
): Promise<
  | { ok: true; value: DesignationFile }
  | { ok: false; reason: 'designation_missing' | 'designation_damaged' }
> {
  const read = await readJson(join(operatorDir, DESIGNATION_FILE));
  if (read.kind === 'absent') return { ok: false, reason: 'designation_missing' };
  if (read.kind === 'damaged') return { ok: false, reason: 'designation_damaged' };
  const parsed = DesignationFileSchema.safeParse(read.value);
  if (!parsed.success) return { ok: false, reason: 'designation_damaged' };
  const { digest, ...body } = parsed.data;
  return digest === designationDigest(body)
    ? { ok: true, value: parsed.data }
    : { ok: false, reason: 'designation_damaged' };
}

export type LedgerRead =
  | { readonly ok: true; readonly header: LedgerHeader; readonly entries: readonly LedgerEntry[] }
  | { readonly ok: false; readonly reason: 'ledger_uninitialised' | 'ledger_damaged' };

/**
 * Reads the ledger and checks its chain; any torn, reordered or edited line makes the whole of it damaged. A ledger that is
 * not there, or is empty, or has no header is not a ledger that holds nothing: it is one nobody initialised (or that
 * lost its beginning), and nothing is issued, reserved or released against it.
 */
export async function readLedger(ledgerDir: string): Promise<LedgerRead> {
  let text: string;
  try {
    text = await readFile(join(ledgerDir, LEDGER_FILE), 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { ok: false, reason: 'ledger_uninitialised' }
      : { ok: false, reason: 'ledger_damaged' };
  }
  if (text === '') return { ok: false, reason: 'ledger_uninitialised' };
  if (!text.endsWith('\n')) return { ok: false, reason: 'ledger_damaged' };
  const lines = text.slice(0, -1).split('\n');
  let header: LedgerHeader | undefined;
  const entries: LedgerEntry[] = [];
  let prev = GENESIS;
  for (const [index, line] of lines.entries()) {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return { ok: false, reason: 'ledger_damaged' };
    }
    if (index === 0) {
      const parsed = LedgerHeaderSchema.safeParse(raw);
      if (!parsed.success) return { ok: false, reason: 'ledger_damaged' };
      const { h, ...body } = parsed.data;
      if (h !== entryHash(body)) return { ok: false, reason: 'ledger_damaged' };
      header = parsed.data;
      prev = h;
      continue;
    }
    const parsed = LedgerSendSchema.safeParse(raw);
    if (!parsed.success) return { ok: false, reason: 'ledger_damaged' };
    const { h, ...body } = parsed.data;
    if (body.seq !== index + 1 || body.prev !== prev || h !== entryHash(body)) {
      return { ok: false, reason: 'ledger_damaged' };
    }
    entries.push(parsed.data);
    prev = h;
  }
  return header === undefined
    ? { ok: false, reason: 'ledger_damaged' }
    : { ok: true, header, entries };
}

/**
 * The operator's explicit initialisation of the ledger: writes the header, which pins the one slot of this installation.
 * It never replaces a file that is there (`EEXIST`): a ledger that was lost is not made again by accident.
 */
export async function initialiseLedger(
  ledgerDir: string,
  slot: string,
  now: Date,
): Promise<LedgerHeader> {
  const body = {
    v: 1 as const,
    seq: 1 as const,
    prev: GENESIS,
    kind: 'header' as const,
    ledgerId: randomUUID(),
    slot,
    createdAt: now.toISOString(),
  };
  const header = { ...body, h: entryHash(body) };
  await createFileDurably(ledgerDir, LEDGER_FILE, `${JSON.stringify(header)}\n`);
  return header;
}

export class StageInterlock {
  readonly launchId: string;
  private readonly startedAt: Date;
  private ledgerFailed = false;
  private stateFailed = false;
  private saidLost = false;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly now: () => Date;

  private constructor(private readonly options: InterlockOptions) {
    this.launchId = options.launchId ?? randomUUID();
    this.now = options.now ?? (() => new Date());
    this.startedAt = this.now();
  }

  /**
   * Starts disarmed with a launch identifier of its own and says so (`state.json`) for the operator. It never reads a
   * permission into a state: `status` does that every time, against what is true then.
   */
  static async start(options: InterlockOptions): Promise<StageInterlock> {
    const interlock = new StageInterlock(options);
    await interlock.publish();
    return interlock;
  }

  /** The dedicated session; the decision to issue runs on its `client` and nowhere else. */
  get session(): DatabaseSession {
    return this.options.session;
  }

  /** The cluster of the dedicated session this launch started with. */
  get clusterId(): string {
    return this.options.session.clusterId;
  }

  /**
   * Writes what the application is, for the operator's `status` and `arm`: this launch, whether it is armed and, if not,
   * every reason. Called once a second by the application; an `arm` of a state that is not fresh is refused.
   */
  async publish(): Promise<void> {
    // The state file speaks for the one writer. An instance without the lock must not replace what the writer says, and
    // one whose session was lost no longer holds it: it says so once and then leaves the file to whoever starts next.
    if (!this.options.session.writer || this.saidLost) return;
    const lost = this.options.session.isLost();
    const status = await this.status();
    const designation = await this.designation();
    try {
      await writeFileAtomically(
        this.options.ledgerDir,
        STATE_FILE,
        `${JSON.stringify({
          version: 1,
          launchId: this.launchId,
          clusterId: this.options.session.clusterId,
          generation: designation.ok ? designation.value.generation : null,
          startedAt: this.startedAt.toISOString(),
          updatedAt: this.now().toISOString(),
          armed: status.armed,
          reasons: status.armed ? [] : status.reasons,
        })}\n`,
      );
      this.stateFailed = false;
      this.saidLost = lost;
    } catch {
      this.stateFailed = true;
    }
  }

  /** The designation, for the checks of the store; `ok: false` names why there is none. */
  designation(): ReturnType<typeof readDesignation> {
    return readDesignation(this.options.operatorDir);
  }

  /** The ledger as it is now. */
  ledger(): Promise<LedgerRead> {
    return readLedger(this.options.ledgerDir);
  }

  /**
   * Whether a send of this target may have happened that the connected database does not know (a restore), or the ledger
   * cannot be read to tell. Such a target is kept out of every new reservation until a person has looked at the server.
   */
  async quarantined(): Promise<boolean> {
    const ledger = await readLedger(this.options.ledgerDir);
    if (!ledger.ok) return true;
    if (ledger.entries.some((entry) => entry.clusterId !== this.options.session.clusterId))
      return true;
    try {
      return await this.ledgerDisagrees(ledger.entries);
    } catch {
      return true;
    }
  }

  /**
   * Whether a possible send, in either direction, is known to the ledger and not to the database or the other way round.
   * Throws when the database cannot be asked.
   */
  private async ledgerDisagrees(
    entries: readonly LedgerEntry[],
    readers?: DispatchReaders,
  ): Promise<boolean> {
    const knownDispatches = readers?.known ?? this.options.knownDispatches;
    const dispatchedInDatabase = readers?.all ?? this.options.dispatchedInDatabase;
    if (entries.length > 0) {
      const known = await knownDispatches(entries);
      if (entries.some((entry) => !known.has(dispatchKey(entry)))) return true;
    }
    if (dispatchedInDatabase !== undefined) {
      const inLedger = new Set(entries.map((entry) => dispatchKey(entry)));
      for (const key of await dispatchedInDatabase()) {
        if (!inLedger.has(key)) return true;
      }
    }
    return false;
  }

  /**
   * Whether the ledger holds a possible send of this attempt, or cannot be read to tell (missing, uninitialised, damaged).
   * After it, the attempt is not abandoned.
   */
  async hasPossibleSend(attemptId: string): Promise<boolean> {
    const ledger = await readLedger(this.options.ledgerDir);
    return !ledger.ok || ledger.entries.some((entry) => entry.attemptId === attemptId);
  }

  /** Whether the application may be given the right to send now, and if not, every reason there is. */
  async status(readers?: DispatchReaders): Promise<InterlockStatus> {
    const reasons: EnrollmentInterlockReason[] = [];
    const session = this.options.session;
    if (!session.writer) reasons.push('second_instance');
    const operatorProblem = await directoryProblem(this.options.operatorDir);
    const ledgerProblem = await directoryProblem(this.options.ledgerDir);
    for (const problem of [operatorProblem, ledgerProblem]) {
      if (problem !== undefined && !reasons.includes(problem)) reasons.push(problem);
    }
    const durable = this.options.probes?.directoryDurability ?? durabilityOfDirectory;
    const writable = this.options.probes?.operatorDirWritable ?? isWritableDirectory;
    if (
      ledgerProblem === undefined &&
      (this.stateFailed || (await durable(this.options.ledgerDir)) !== undefined)
    ) {
      reasons.push('control_dir_not_durable');
    }
    if (operatorProblem === undefined && (await writable(this.options.operatorDir))) {
      reasons.push('operator_dir_writable');
    }
    if (session.isLost() || !(await session.alive())) reasons.push('database_session_lost');
    const designation = operatorProblem === undefined ? await this.designation() : undefined;
    if (designation !== undefined && !designation.ok) reasons.push(designation.reason);
    if (ledgerProblem === undefined) {
      const ledger = await readLedger(this.options.ledgerDir);
      if (!ledger.ok) {
        reasons.push(ledger.reason);
      } else {
        if (designation?.ok && ledger.header.slot !== designation.value.slot) {
          reasons.push('slot_pin_mismatch');
        }
        if (!session.isLost()) {
          let missing = ledger.entries.some((entry) => entry.clusterId !== session.clusterId);
          if (!missing) {
            try {
              missing = await this.ledgerDisagrees(ledger.entries, readers);
            } catch {
              reasons.push('ledger_failed');
            }
          }
          if (missing) reasons.push('ledger_database_mismatch');
        }
      }
    }
    if (this.ledgerFailed) reasons.push('ledger_failed');
    let identity: { generation: number; slot: string; designationDigest: string } | undefined;
    if (designation?.ok) {
      identity = {
        generation: designation.value.generation,
        slot: designation.value.slot,
        designationDigest: designation.value.digest,
      };
    }
    if (operatorProblem !== undefined || identity === undefined) {
      // No designation: there is no identity to compare a permission with.
      reasons.push('permission_absent');
    } else {
      const read = await readJson(join(this.options.operatorDir, PERMISSION_FILE));
      const verdict = judgePermission(
        read.kind === 'absent' ? undefined : read.kind === 'damaged' ? {} : read.value,
        {
          launchId: this.launchId,
          generation: identity.generation,
          clusterId: session.clusterId,
          slot: identity.slot,
          designationDigest: identity.designationDigest,
        },
      );
      if (!verdict.ok) reasons.push(verdict.reason);
    }
    if (reasons.length === 0 && identity !== undefined) {
      return { armed: true, launchId: this.launchId, clusterId: session.clusterId, ...identity };
    }
    return { armed: false, launchId: this.launchId, reasons };
  }

  /**
   * Writes, durably, that a send of this attempt may happen, and only then returns. Called inside the transaction that
   * issues the right, so that whatever is lost afterwards, the record that it may have happened is not. Nothing is written
   * when the interlock is not armed for exactly this target and this designation.
   */
  async recordPossibleSend(
    input: {
      readonly attemptId: string;
      readonly planHash: string;
      readonly slot: string;
      readonly generation: number;
      readonly designationDigest: string;
    },
    readers?: DispatchReaders,
  ): Promise<LedgerEntry> {
    const work = this.queue.then(async () => {
      // Inside the transaction that issues, the database is read on that transaction's own connection (the dedicated
      // session), never through another checkout; the attempt's own, not yet committed `dispatch` is not a disagreement.
      const ownKey = dispatchKey(input);
      const status = await this.status(
        readers === undefined
          ? undefined
          : {
              known: readers.known,
              all: async () => {
                const keys = new Set(await readers.all());
                keys.delete(ownKey);
                return keys;
              },
            },
      );
      if (!status.armed) throw new StageRefusalError('interlock_disarmed', status.reasons);
      if (status.slot !== input.slot || status.generation !== input.generation) {
        throw new StageRefusalError('target_not_designated');
      }
      if (status.designationDigest !== input.designationDigest) {
        throw new StageRefusalError('designation_changed');
      }
      try {
        await this.options.hooks?.beforeLedgerAppend?.();
        const ledger = await readLedger(this.options.ledgerDir);
        if (!ledger.ok) throw new Error('damaged');
        const last = ledger.entries.at(-1);
        const body = {
          v: 1 as const,
          seq: (last?.seq ?? 1) + 1,
          prev: last?.h ?? ledger.header.h,
          kind: 'possible_send' as const,
          launchId: this.launchId,
          generation: status.generation,
          clusterId: status.clusterId,
          slot: status.slot,
          attemptId: input.attemptId,
          planHash: input.planHash,
          at: this.now().toISOString(),
        };
        const entry = { ...body, h: entryHash(body) };
        await appendLineDurably(this.options.ledgerDir, LEDGER_FILE, JSON.stringify(entry));
        return entry;
      } catch {
        // Whether the line reached the disk is not known: no further send in this launch.
        this.ledgerFailed = true;
        throw new StageRefusalError('ledger_failed');
      }
    });
    this.queue = work.catch(() => undefined);
    return work;
  }
}
