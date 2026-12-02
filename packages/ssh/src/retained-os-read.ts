// An internal, opt-in adapter for one fixed, bounded, built-in read of OS metadata (`os-release-read-v1`).
//
// It is not exported from the package index, is not reachable from CommandRunner or CheckRunner, and takes no
// program, argument, shell text or file from a caller. Three separate steps use the same packaged host helper
// (see retained-os-read-host.ts):
//
//   prepareOsRead   creates the original keeper and captures the original binding; it runs no workload.
//   releaseOsReadOnce  asks that keeper, once, to run the one fixed read; an unconfirmed answer is never repeated.
//   observeOsRead   over a NEW pinned SSH connection, reads the keeper's actual bounded journal; the host proves
//                   the keeper by the kernel on the connected peer, and the existing retained-step intake
//                   consumes the records and preserves continuity. Observation is read-only.
//
// Limits (not claims): the host, systemd, the helper and the one read are trusted, this is not isolation against
// an arbitrary UID 0; Ubuntu 24.04 with systemd 255 and cgroup v2 only; no recovery after the death of the keeper,
// a restart of the client or a reboot; EOF or a lost connection proves nothing about the remote side.

import { createHash } from 'node:crypto';

import { resolveStepScope } from './step-scope.js';
import { SshConnection } from './connection.js';
import {
  HostKeyMismatchError,
  SshAbortError,
  SshAuthError,
  SshConnectError,
  SshConnectionLostError,
  SshError,
  SshInputError,
  SshTimeoutError,
} from './errors.js';
import type { SshConnectReason } from './errors.js';
import { matchesPinned, normalizePolicy } from './host-key.js';
import {
  OS_READ_BOOT,
  OS_READ_HELPER_SHA256,
  OS_READ_HELPER_SOURCE,
  OS_READ_KEEPER_SECONDS,
  OS_READ_OPERATION,
  OS_READ_PROTOCOL,
  OS_READ_PYTHON,
} from './retained-os-read-host.js';
import type { RetainedStepContext, StepObservation } from './retained-step-evidence.js';
import { createRetainedStepIntake } from './retained-step-intake.js';
import { normalizeFingerprint, shellQuote } from './shell.js';
import type { SshTarget, SudoOptions } from './types.js';

type Binding = RetainedStepContext['binding'];
type Reader = ReturnType<typeof createRetainedStepIntake>;
type IntakeDiagnostic = ReturnType<Reader['ingest']>['diagnostic'];

const FRAME_LIMIT = 8192;
const EXEC_TIMEOUT_MS = 30_000;
const RELEASE_MARGIN_MS = 30_000;
const MAX_NEW_RECORDS = 64;
const MAX_RECORDS = 32;
const PEER_PREFIX = 'pidfd-v1:';

const ATTEMPT = /^[a-z0-9-]{1,64}$/u;
const ID = /^[A-Za-z0-9._:-]{1,128}$/u;
const HEX64 = /^[0-9a-f]{64}$/u;
const INVOCATION = /^[0-9a-f]{32}$/u;
const BOOT = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const KEEPER = /^([1-9]\d{0,9}):(\d{1,20})$/u;
const GROUP = /^cg-\d{1,20}$/u;
const INPUT = /^in-\d{1,20}-\d{1,20}-[0-9a-f]{16}$/u;
const WORKDIR = /^\d{1,20}:\d{1,20}$/u;
const UNIT = /^sw-retained-os-[0-9a-f]{32}\.service$/u;
const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/u;
const REASON = /^[a-z][a-z-]{0,31}$/u;
const LOGIN = /^(?:0|[1-9]\d{0,9})$/u;
const COUNT = /^(?:0|[1-9]\d{0,15})$/u;
const SHA_TOKEN = /^[a-z0-9][a-z0-9._-]{0,31}$/u;

export const OS_READ_IDENTITY_KEYS = [
  'op',
  'helper',
  'digest',
  'binding',
  'attempt',
  'scope',
  'login',
  'euid',
  'boot',
  'inv',
  'unit',
  'keeper',
  'group',
  'gen',
  'input',
  'workdir',
] as const;
const OBSERVED_KEYS = ['from', 'to', 'state', 'os_id', 'os_version', 'os_sha256'] as const;
const STATES = ['ready', 'consumed', 'running', 'terminal', 'cleaned', 'blocked'];

type IdentityKey = (typeof OS_READ_IDENTITY_KEYS)[number];
type Identity = Readonly<Record<IdentityKey, string>>;

/** A definite refusal: the request changed nothing and dispatched nothing (the reason is a short token). */
export class RetainedRefusedError extends SshError {
  readonly reason: string;
  constructor(reason: string) {
    super('ssh_step_failed', `The retained read was refused: ${reason}.`);
    this.reason = reason;
  }
}

/** No usable answer: a keeper may exist or the request may have been seen. Do not repeat it blindly. */
export class RetainedUnconfirmedError extends SshError {
  constructor(message = 'The retained read did not confirm its state.') {
    super('ssh_step_failed', message);
  }
}

/** Evidence that cannot be used: never partial, never repaired. */
class Unusable extends Error {}

function unusable(): never {
  throw new Unusable('unusable evidence');
}

// ----------------------------------------------------------------------------------------------------------------
// Digests and the persisted original binding.
// ----------------------------------------------------------------------------------------------------------------

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function osReadOperationDigest(helperSha256: string, attemptId: string): string {
  return sha256(`SWOP/1\nop=${OS_READ_OPERATION}\nhelper=${helperSha256}\nattempt=${attemptId}\n`);
}

export function osReadToken(attemptId: string): string {
  return sha256(`swretained-attempt/1\n${attemptId}`).slice(0, 32);
}

export function osReadBindingDigest(binding: Binding): string {
  return sha256(
    [
      'SWBIND/1',
      `attempt=${binding.attemptId}`,
      `digest=${binding.expectedSha256}`,
      `scope=${binding.scope}`,
      `login=${String(binding.loginUid)}`,
      `euid=${String(binding.effectiveUid)}`,
      `dest=${binding.destinationId}`,
      `destrev=${String(binding.destinationRevision)}`,
      `access=${binding.accessId}`,
      `accessrev=${String(binding.accessRevision)}`,
      '',
    ].join('\n'),
  );
}

/** The original attempt record. Plain data: persist it before releasing; an uncertain outcome never allows a retry. */
export interface PreparedOsRead {
  readonly version: 1;
  readonly operation: typeof OS_READ_OPERATION;
  readonly helperSha256: string;
  /** The host key negotiated by the connection that created the keeper. */
  readonly hostFingerprint: string;
  readonly binding: Binding;
  readonly bindingDigest: string;
  readonly host: {
    readonly bootId: string;
    readonly invocationId: string;
    readonly groupId: string;
  };
  readonly keeper: {
    readonly pid: number;
    readonly startTicks: string;
    readonly unit: string;
    readonly workdir: string;
  };
  readonly inputId: string;
  readonly generation: 1;
  /** Client clock: no later than the keeper's hard end. After it nothing is released and nothing is read. */
  readonly expiresAtMs: number;
}

export interface OsReadAuthority {
  readonly attemptId: string;
  readonly destinationId: string;
  readonly destinationRevision: number;
  readonly accessId: string;
  readonly accessRevision: number;
}

export interface OsReadHost {
  readonly target: SshTarget;
  /** Present exactly when the login is not root. */
  readonly sudo?: SudoOptions;
  /** A seam for tests: the default is `SshConnection.connect`. */
  readonly connect?: (target: SshTarget) => Promise<SshConnection>;
  /** Wall clock, used only once per attempt, when its lifetime is first seen by this process. */
  readonly now?: () => number;
  /** Monotonic clock (milliseconds); a seam for tests, the default is `performance.now()`. */
  readonly mono?: () => number;
  /** Release bookkeeping of this process (bounded; never carried across a restart). Default: one shared store. */
  readonly claims?: ReleaseClaims;
}

/**
 * Facts of the first prepare that the caller must have obtained independently of the target (an out-of-band host key
 * pin, the host's boot id and the numeric login UID the caller expects). Nothing here is learned from the host.
 */
export interface OsReadExpectation {
  readonly bootId: string;
  readonly hostFingerprint: string;
  readonly loginUid: number;
}

export type ClaimState = 'claimed' | 'closed';

/**
 * Hard-bounded, in-memory bookkeeping of one process. A key is either claimed (a request may have been sent) or closed
 * (its bound was seen passed). Both are permanent for the life of the process: nothing is ever evicted and no clock
 * ever frees a slot, so a wall clock that jumps forward and back cannot reopen anything. A full store refuses.
 */
export interface ReleaseClaims {
  /** Claims in one synchronous step. */
  claim(key: string): 'claimed' | 'spent' | 'closed' | 'full';
  /** Latches that the bound of this key was seen passed. */
  close(key: string): 'closed' | 'full';
  state(key: string): ClaimState | undefined;
  /** Gives back a claim that was never sent (a local input error). */
  unclaim(key: string): void;
  size(): number;
  /**
   * Fixes, once, the monotonic deadline of a prepared identity (`initialRemainingMs` from `monoNowMs`) and returns its
   * handle; later calls return the first one whatever they pass. Undefined when the registry is full: never evicts.
   */
  lifetime(
    origin: string,
    initialRemainingMs: number,
    monoNowMs: number,
  ): LifetimeHandle | undefined;
  /** True while a new identity can still be registered. */
  lifetimeCapacity(): boolean;
}

export interface LifetimeHandle {
  /** Milliseconds left at `monoNowMs`; only ever decreases, and 0 is final even if the clock were to go back. */
  remaining(monoNowMs: number): number;
}

const DEFAULT_MAX_CLAIMS = 1024;

export function createReleaseClaims(max = DEFAULT_MAX_CLAIMS): ReleaseClaims {
  if (!Number.isSafeInteger(max) || max < 1) {
    throw new SshInputError('The release bookkeeping needs a positive size.');
  }
  const entries = new Map<string, ClaimState>();
  const lifetimes = new Map<string, { deadline: number; expired: boolean }>();
  const handleOf = (entry: { deadline: number; expired: boolean }): LifetimeHandle => ({
    remaining(monoNowMs) {
      if (entry.expired) return 0;
      const left = entry.deadline - monoNowMs;
      if (left <= 0) {
        entry.expired = true;
        return 0;
      }
      return left;
    },
  });
  return {
    claim(key) {
      const existing = entries.get(key);
      if (existing !== undefined) return existing === 'claimed' ? 'spent' : 'closed';
      if (entries.size >= max) return 'full';
      entries.set(key, 'claimed');
      return 'claimed';
    },
    close(key) {
      if (entries.has(key)) {
        return 'closed';
      }
      if (entries.size >= max) return 'full';
      entries.set(key, 'closed');
      return 'closed';
    },
    state: (key) => entries.get(key),
    unclaim: (key) => {
      if (entries.get(key) === 'claimed') entries.delete(key);
    },
    size: () => entries.size,
    lifetime(origin, initialRemainingMs, monoNowMs) {
      const existing = lifetimes.get(origin);
      if (existing !== undefined) return handleOf(existing);
      if (lifetimes.size >= max) return undefined;
      const entry = {
        deadline:
          monoNowMs + Math.max(0, Number.isFinite(initialRemainingMs) ? initialRemainingMs : 0),
        expired: false,
      };
      lifetimes.set(origin, entry);
      return handleOf(entry);
    },
    lifetimeCapacity: () => lifetimes.size < max,
  };
}

const defaultClaims = createReleaseClaims();

function exactKeys(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new SshInputError('The prepared retained read is not an object.');
  }
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length)
    throw new SshInputError('The prepared retained read has other fields.');
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (field === undefined || !Object.hasOwn(field, 'value')) {
      throw new SshInputError('The prepared retained read is missing a field.');
    }
    out[key] = field.value;
  }
  return out;
}

function text(value: unknown, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new SshInputError('A field of the retained read is malformed.');
  }
  return value;
}

function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new SshInputError('A number of the retained read is out of range.');
  }
  return value;
}

function checkedExpectation(expected: unknown): OsReadExpectation {
  const fields = exactKeys(expected, ['bootId', 'hostFingerprint', 'loginUid']);
  return {
    bootId: text(fields['bootId'], BOOT),
    hostFingerprint: text(fields['hostFingerprint'], FINGERPRINT),
    loginUid: integer(fields['loginUid'], 0, 0xfffffffe),
  };
}

function checkedAuthority(authority: OsReadAuthority): OsReadAuthority {
  const fields = exactKeys(authority, [
    'attemptId',
    'destinationId',
    'destinationRevision',
    'accessId',
    'accessRevision',
  ]);
  return {
    attemptId: text(fields['attemptId'], ATTEMPT),
    destinationId: text(fields['destinationId'], ID),
    destinationRevision: integer(fields['destinationRevision'], 1, Number.MAX_SAFE_INTEGER),
    accessId: text(fields['accessId'], ID),
    accessRevision: integer(fields['accessRevision'], 1, Number.MAX_SAFE_INTEGER),
  };
}

/**
 * Strictly re-validates a persisted record (it may have crossed a database and a process restart). Every digest is
 * recomputed and the record must belong to this exact packaged helper revision.
 */
export function restorePreparedOsRead(value: unknown): PreparedOsRead {
  const top = exactKeys(value, [
    'version',
    'operation',
    'helperSha256',
    'hostFingerprint',
    'binding',
    'bindingDigest',
    'host',
    'keeper',
    'inputId',
    'generation',
    'expiresAtMs',
  ]);
  if (top['version'] !== 1 || top['operation'] !== OS_READ_OPERATION || top['generation'] !== 1) {
    throw new SshInputError('The prepared retained read has an unsupported version.');
  }
  if (top['helperSha256'] !== OS_READ_HELPER_SHA256) {
    throw new SshInputError('The prepared retained read belongs to another helper revision.');
  }
  const b = exactKeys(top['binding'], [
    'attemptId',
    'expectedSha256',
    'scope',
    'loginUid',
    'effectiveUid',
    'destinationId',
    'destinationRevision',
    'accessId',
    'accessRevision',
  ]);
  const scope = b['scope'];
  if (scope !== 'root' && scope !== 'sudo')
    throw new SshInputError('The scope is not root or sudo.');
  const attemptId = text(b['attemptId'], ATTEMPT);
  const binding: Binding = {
    attemptId,
    expectedSha256: text(b['expectedSha256'], HEX64),
    scope,
    loginUid:
      scope === 'root' ? integer(b['loginUid'], 0, 0) : integer(b['loginUid'], 1, 0xfffffffe),
    effectiveUid: integer(b['effectiveUid'], 0, 0),
    destinationId: text(b['destinationId'], ID),
    destinationRevision: integer(b['destinationRevision'], 1, Number.MAX_SAFE_INTEGER),
    accessId: text(b['accessId'], ID),
    accessRevision: integer(b['accessRevision'], 1, Number.MAX_SAFE_INTEGER),
  };
  if (binding.expectedSha256 !== osReadOperationDigest(OS_READ_HELPER_SHA256, attemptId)) {
    throw new SshInputError('The operation digest does not match the attempt.');
  }
  const bindingDigest = text(top['bindingDigest'], HEX64);
  if (bindingDigest !== osReadBindingDigest(binding)) {
    throw new SshInputError('The binding digest does not match the binding.');
  }
  const h = exactKeys(top['host'], ['bootId', 'invocationId', 'groupId']);
  const k = exactKeys(top['keeper'], ['pid', 'startTicks', 'unit', 'workdir']);
  const keeper = {
    pid: integer(k['pid'], 1, 0xffffffff),
    startTicks: text(k['startTicks'], /^\d{1,20}$/u),
    unit: text(k['unit'], UNIT),
    workdir: text(k['workdir'], WORKDIR),
  };
  if (keeper.unit !== `sw-retained-os-${osReadToken(attemptId)}.service`) {
    throw new SshInputError('The keeper unit does not belong to the attempt.');
  }
  return Object.freeze({
    version: 1,
    operation: OS_READ_OPERATION,
    helperSha256: OS_READ_HELPER_SHA256,
    hostFingerprint: text(top['hostFingerprint'], FINGERPRINT),
    binding: Object.freeze(binding),
    bindingDigest,
    host: Object.freeze({
      bootId: text(h['bootId'], BOOT),
      invocationId: text(h['invocationId'], INVOCATION),
      groupId: text(h['groupId'], GROUP),
    }),
    keeper: Object.freeze(keeper),
    inputId: text(top['inputId'], INPUT),
    generation: 1,
    expiresAtMs: integer(top['expiresAtMs'], 1, Number.MAX_SAFE_INTEGER),
  });
}

// ----------------------------------------------------------------------------------------------------------------
// The wire: requests, frames and their strict parsers.
// ----------------------------------------------------------------------------------------------------------------

function request(command: string, pairs: readonly (readonly [string, string])[]): string {
  return `${command}\n${pairs.map(([key, value]) => `${key}=${value}\n`).join('')}`;
}

function identityPairs(prepared: PreparedOsRead): [string, string][] {
  const { binding, host, keeper } = prepared;
  return [
    ['attempt', binding.attemptId],
    ['binding', prepared.bindingDigest],
    ['scope', binding.scope],
    ['login', String(binding.loginUid)],
    ['boot', host.bootId],
    ['inv', host.invocationId],
    ['keeper', `${String(keeper.pid)}:${keeper.startTicks}`],
    ['group', host.groupId],
    ['input', prepared.inputId],
    ['gen', String(prepared.generation)],
    ['workdir', keeper.workdir],
  ];
}

interface Frame {
  readonly kind: string;
  readonly fields: readonly (readonly [string, string])[];
  readonly records: readonly (readonly string[])[];
}

const FRAME_BYTES = /^[\n\u0020-\u007e]*$/u;

function parseFrame(raw: Buffer): Frame {
  if (raw.length > FRAME_LIMIT || raw.length === 0 || raw[raw.length - 1] !== 0x0a) unusable();
  const body = raw.toString('latin1');
  if (!FRAME_BYTES.test(body)) unusable();
  const lines = body.slice(0, -1).split('\n');
  const last = lines[lines.length - 1];
  if (lines.length < 2 || last !== `${OS_READ_PROTOCOL} END ${String(lines.length - 1)}`)
    unusable();
  const head = (lines[0] ?? '').split(' ');
  if (head.length !== 2 || head[0] !== OS_READ_PROTOCOL || !/^[A-Z]{3,16}$/u.test(head[1] ?? '')) {
    unusable();
  }
  const fields: [string, string][] = [];
  const records: string[][] = [];
  for (const line of lines.slice(1, -1)) {
    if (line.startsWith('r ')) {
      const parts = line.slice(2).split(' ');
      if (!parts.every((part) => /^[\u0021-\u007e]{1,128}$/u.test(part))) unusable();
      records.push(parts);
      continue;
    }
    const at = line.indexOf('=');
    const key = line.slice(0, at);
    const value = line.slice(at + 1);
    if (
      records.length > 0 ||
      at < 0 ||
      !/^[a-z0-9_]{1,16}$/u.test(key) ||
      !/^[\u0021-\u007e]{1,128}$/u.test(value)
    ) {
      unusable();
    }
    fields.push([key, value]);
  }
  if (new Set(fields.map(([key]) => key)).size !== fields.length) unusable();
  return { kind: head[1] ?? '', fields, records };
}

interface Refusal {
  readonly reason: string;
  readonly origin: string;
}

function asRefusal(frame: Frame): Refusal | undefined {
  if (frame.kind !== 'REFUSED') return undefined;
  const [first, second, ...more] = frame.fields;
  if (frame.records.length > 0 || more.length > 0 || first?.[0] !== 'reason') unusable();
  if (!REASON.test(first[1])) unusable();
  if (
    second !== undefined &&
    (second[0] !== 'origin' || !['helper', 'keeper'].includes(second[1]))
  ) {
    unusable();
  }
  return { reason: first[1], origin: second?.[1] ?? 'unknown' };
}

interface Identified {
  readonly identity: Identity;
  readonly peer: string;
  readonly rest: readonly (readonly [string, string])[];
}

const SHAPES: Readonly<Record<IdentityKey, RegExp>> = {
  op: /^os-release-read-v1$/u,
  helper: HEX64,
  digest: HEX64,
  binding: HEX64,
  attempt: ATTEMPT,
  scope: /^(?:root|sudo)$/u,
  login: LOGIN,
  euid: /^0$/u,
  boot: BOOT,
  inv: INVOCATION,
  unit: UNIT,
  keeper: KEEPER,
  group: GROUP,
  gen: /^[1-9]\d{0,8}$/u,
  input: INPUT,
  workdir: WORKDIR,
};

function identified(frame: Frame): Identified {
  const count = OS_READ_IDENTITY_KEYS.length;
  const head = frame.fields.slice(0, count);
  if (!OS_READ_IDENTITY_KEYS.every((key, index) => head[index]?.[0] === key)) unusable();
  const peer = frame.fields[count];
  if (peer?.[0] !== 'peer') unusable();
  const identity = Object.fromEntries(head) as Record<IdentityKey, string>;
  for (const key of OS_READ_IDENTITY_KEYS) {
    if (!SHAPES[key].test(identity[key])) unusable();
  }
  if (identity.unit !== `sw-retained-os-${osReadToken(identity.attempt)}.service`) unusable();
  if (peer[1] !== `${PEER_PREFIX}${identity.keeper}`) unusable();
  return { identity, peer: peer[1], rest: frame.fields.slice(count + 1) };
}

function expectedIdentity(prepared: PreparedOsRead): Identity {
  const { binding, host, keeper } = prepared;
  return {
    op: OS_READ_OPERATION,
    helper: prepared.helperSha256,
    digest: binding.expectedSha256,
    binding: prepared.bindingDigest,
    attempt: binding.attemptId,
    scope: binding.scope,
    login: String(binding.loginUid),
    euid: '0',
    boot: host.bootId,
    inv: host.invocationId,
    unit: keeper.unit,
    keeper: `${String(keeper.pid)}:${keeper.startTicks}`,
    group: host.groupId,
    gen: String(prepared.generation),
    input: prepared.inputId,
    workdir: keeper.workdir,
  };
}

function sameIdentity(actual: Identity, expected: Identity): boolean {
  return OS_READ_IDENTITY_KEYS.every((key) => actual[key] === expected[key]);
}

function canonicalInteger(value: string, max: number): number {
  if (!COUNT.test(value)) unusable();
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number > max) unusable();
  return number;
}

interface JournalRecord {
  readonly position: number;
  readonly sequence: number;
  readonly observation: StepObservation;
}

function parseRecord(parts: readonly string[], inputId: string): JournalRecord {
  const [position, sequence, kind, ...args] = parts;
  if (position === undefined || sequence === undefined || kind === undefined) unusable();
  const base = {
    position: canonicalInteger(position, MAX_RECORDS),
    sequence: canonicalInteger(sequence, Number.MAX_SAFE_INTEGER),
  };
  if (base.sequence < 1) unusable();
  switch (kind) {
    case 'member-populated':
    case 'admission-closed':
    case 'recursive-empty':
    case 'stop-requested':
    case 'kill-observed':
      if (args.length !== 0) unusable();
      return { ...base, observation: { kind } };
    case 'exit-observed': {
      if (args.length !== 1) unusable();
      const code = canonicalInteger(args[0] ?? '', 255);
      return { ...base, observation: { kind, code } };
    }
    case 'cleanup-recheck':
      if (args.length !== 1 || args[0] !== inputId) unusable();
      return { ...base, observation: { kind, inputId } };
    case 'cleanup-ack': {
      if (args.length !== 2 || args[0] !== inputId) unusable();
      const recheckSequence = canonicalInteger(args[1] ?? '', Number.MAX_SAFE_INTEGER);
      if (recheckSequence < 1 || recheckSequence >= base.sequence) unusable();
      return { ...base, observation: { kind, inputId, recheckSequence } };
    }
    default:
      return unusable();
  }
}

export interface OsReleaseSample {
  readonly id: string;
  readonly versionId: string;
  readonly sha256: string;
}

interface Observed {
  readonly from: number;
  readonly to: number;
  readonly state: string;
  readonly sample: OsReleaseSample | undefined;
  readonly records: readonly JournalRecord[];
}

function parseObserved(
  frame: Frame,
  prepared: PreparedOsRead,
  requested: [number, number],
): Observed {
  if (frame.kind !== 'OBSERVED') unusable();
  const { identity, rest } = identified(frame);
  if (!sameIdentity(identity, expectedIdentity(prepared))) unusable();
  if (
    !OBSERVED_KEYS.every((key, index) => rest[index]?.[0] === key) ||
    rest.length !== OBSERVED_KEYS.length
  ) {
    unusable();
  }
  const value = (index: number): string => rest[index]?.[1] ?? '';
  const from = canonicalInteger(value(0), MAX_RECORDS);
  const to = canonicalInteger(value(1), MAX_RECORDS);
  const [wantFrom, upto] = requested;
  if (from !== wantFrom || to < from || to > upto) unusable();
  if (!STATES.includes(value(2))) unusable();
  if (frame.records.length !== to - from) unusable();
  const records = frame.records.map((parts) => parseRecord(parts, prepared.inputId));
  records.forEach((record, index) => {
    if (record.position !== from + index) unusable();
    if (index > 0 && record.sequence <= (records[index - 1]?.sequence ?? 0)) unusable();
  });
  const shaped = [value(3), value(4), value(5)];
  let sample: OsReleaseSample | undefined;
  if (!(shaped[0] === '-' && shaped[1] === '-' && shaped[2] === '-')) {
    if (
      !SHA_TOKEN.test(shaped[0] ?? '') ||
      !SHA_TOKEN.test(shaped[1] ?? '') ||
      !HEX64.test(shaped[2] ?? '')
    ) {
      unusable();
    }
    sample = { id: shaped[0] ?? '', versionId: shaped[1] ?? '', sha256: shaped[2] ?? '' };
  }
  return { from, to, state: value(2), sample, records };
}

// ----------------------------------------------------------------------------------------------------------------
// Connections and the helper call.
// ----------------------------------------------------------------------------------------------------------------

interface Session {
  readonly connection: SshConnection;
  readonly fingerprint: string;
  readonly scope: { readonly mode: 'root' | 'sudo'; readonly loginUid: number };
}

/**
 * The target restricted to the ORIGINAL pin: the handshake itself can only succeed with that key, so nothing
 * (no password, no sudo password) is sent to a host that presents another one. Undefined when the target does not
 * list the pin at all.
 */
function constrainTarget(target: SshTarget, pin: string): SshTarget | undefined {
  const policy = normalizePolicy(target.hostKey);
  if (policy.mode !== 'pinned') {
    throw new SshInputError('The retained read needs a pinned host key policy.');
  }
  const wanted = normalizeFingerprint(pin);
  if (!policy.fingerprints.includes(wanted)) return undefined;
  return {
    ...target,
    hostKey: {
      mode: 'pinned',
      fingerprints: [wanted],
      ...(policy.keyTypes === undefined ? {} : { keyTypes: policy.keyTypes }),
    },
  };
}

/** Opens a connection with an already constrained target; a key other than the pin never gets a credential. */
async function openSession(host: OsReadHost, target: SshTarget): Promise<Session> {
  const policy = normalizePolicy(target.hostKey);
  if (policy.mode !== 'pinned') {
    throw new SshInputError('The retained read needs a pinned host key policy.');
  }
  const connection = await (host.connect ?? ((t) => SshConnection.connect(t)))(target);
  try {
    const fingerprint = connection.hostKey.fingerprintSha256;
    if (!matchesPinned(fingerprint, policy.fingerprints)) {
      throw new HostKeyMismatchError(policy.fingerprints, fingerprint);
    }
    const scope = await resolveStepScope(connection, host.sudo);
    if (scope.layout !== 'privileged-v2' || (scope.mode === 'sudo') !== (host.sudo !== undefined)) {
      throw new SshInputError(
        'The retained read needs a root login or a sudo login whose UID is proved; a plain user has no privilege transition proof.',
      );
    }
    return { connection, fingerprint, scope: { mode: scope.mode, loginUid: scope.loginUid } };
  } catch (error) {
    connection.close();
    throw error;
  }
}

function helperCommand(mode: 'prepare' | 'release' | 'observe' | 'await-exit'): string {
  return `${OS_READ_PYTHON} -I -c ${shellQuote(OS_READ_BOOT)} ${OS_READ_HELPER_SHA256} ${mode}`;
}

function helperInput(requestText: string): Buffer {
  const source = Buffer.from(OS_READ_HELPER_SOURCE, 'utf8');
  return Buffer.concat([
    Buffer.from(`${OS_READ_PROTOCOL} ${String(source.length)} ${OS_READ_HELPER_SHA256}\n`, 'ascii'),
    source,
    Buffer.from(requestText, 'ascii'),
  ]);
}

// ----------------------------------------------------------------------------------------------------------------
// Why a round got no usable answer: a closed set of labels. No text from the host, from an error or from a frame is
// ever part of one; anything that does not match a member exactly is reported as the generic label.
// ----------------------------------------------------------------------------------------------------------------

const FAULT_STAGES = [
  'preflight',
  'scope',
  'workdir',
  'manager',
  'connect',
  'peer',
  'send',
  'read',
  'verify',
  'recheck',
  'frame',
  'wait',
  'tombstone',
  'prepare',
] as const;
const FAULT_CAUSES = [
  'timeout',
  'empty',
  'closed',
  'unproved',
  'os-error',
  'subprocess',
  'value',
] as const;
const REFUSAL_CODES = [
  'boot-mismatch',
  'consumed',
  'digest-mismatch',
  'exists',
  'failed-before-dispatch',
  'identity',
  'keeper-gone',
  'keeper-unreachable',
  'login-uid-unproved',
  'not-root',
  'partial-effect',
  'peer-unproved',
  'range',
  'request',
  'run-not-root-owned',
  'run-not-tmpfs',
  'scope-mismatch',
  'unsupported-host',
  'workdir-mismatch',
] as const;
type FaultStage = (typeof FAULT_STAGES)[number];
type FaultCause = (typeof FAULT_CAUSES)[number];
type RefusalCode = (typeof REFUSAL_CODES)[number];

/**
 * The bounded reason of a round or a watcher that proved nothing. It is information for the operator only: nothing
 * decides on it, and it never weakens a gate. `helper-fault` is what the helper itself reported about the stage it
 * failed in (only after its request left, with a non-zero status); `session-*` is a connection that could not be
 * used; `exec-*` a call that ended without any status.
 */
export type OsReadFailure =
  | `session-connect:${SshConnectReason}`
  | 'session-auth'
  | 'session-timeout'
  | 'session-lost'
  | 'session-host-key'
  | 'session-other'
  | 'exec-timeout'
  | 'exec-lost'
  | 'exec-error'
  | 'output-oversize'
  | 'empty-answer'
  | 'helper-exit'
  | 'bad-frame'
  | 'budget-exhausted'
  | `helper-fault:${FaultStage}:${FaultCause}`
  | `helper-refused:${RefusalCode | 'other'}`
  | `keeper-refused:${RefusalCode | 'other'}`;

function sessionFailure(error: SshError): OsReadFailure {
  if (error instanceof SshConnectError) return `session-connect:${error.reason}`;
  if (error instanceof SshAuthError) return 'session-auth';
  if (error instanceof SshTimeoutError) return 'session-timeout';
  if (error instanceof SshConnectionLostError) return 'session-lost';
  if (error instanceof HostKeyMismatchError) return 'session-host-key';
  return 'session-other';
}

function execFailure(error: SshError): OsReadFailure {
  if (error instanceof SshTimeoutError) return 'exec-timeout';
  if (error instanceof SshConnectionLostError || error instanceof SshAbortError) return 'exec-lost';
  return 'exec-error';
}

const FAULT_FRAME = /^SWRET\/1 FAULT\nstage=([a-z]+)\ncause=([a-z-]+)\nSWRET\/1 END 3\n$/u;

/** The helper's own account of a failed call, accepted only as exactly one frame of two closed-set members. */
function faultFailure(stdout: Buffer): OsReadFailure | undefined {
  const match = FAULT_FRAME.exec(stdout.toString('latin1'));
  const stage = match?.[1];
  const cause = match?.[2];
  if (stage === undefined || cause === undefined) return undefined;
  if (!(FAULT_STAGES as readonly string[]).includes(stage)) return undefined;
  if (!(FAULT_CAUSES as readonly string[]).includes(cause)) return undefined;
  return `helper-fault:${stage as FaultStage}:${cause as FaultCause}`;
}

function refusalFailure(refusal: {
  readonly reason: string;
  readonly origin: string;
}): OsReadFailure {
  const code = (REFUSAL_CODES as readonly string[]).includes(refusal.reason)
    ? (refusal.reason as RefusalCode)
    : 'other';
  return refusal.origin === 'keeper' ? `keeper-refused:${code}` : `helper-refused:${code}`;
}

interface HelperCall {
  /** The standard output of a call that ended with status 0 and a bounded output; otherwise undefined. */
  readonly raw: Buffer | undefined;
  /** Present exactly when `raw` is undefined. */
  readonly failure: OsReadFailure | undefined;
}

/**
 * Runs the helper and returns its standard output, or undefined (with the bounded reason) when there is no usable
 * answer (an error, a lost connection, a deadline, a non-zero status or an oversized output). A non-zero status is
 * never an answer, whatever it printed: its output is read only for the helper's own fault frame. A local input error
 * means nothing was sent.
 */
async function callHelperDetailed(
  session: Session,
  sudo: SudoOptions | undefined,
  mode: 'prepare' | 'release' | 'observe' | 'await-exit',
  requestText: string,
  timeoutMs = EXEC_TIMEOUT_MS,
): Promise<HelperCall> {
  try {
    const result = await session.connection.execRaw(helperCommand(mode), {
      stdin: helperInput(requestText),
      timeoutMs,
      maxOutputBytes: FRAME_LIMIT + 1,
      ...(sudo === undefined ? {} : { sudo }),
    });
    const oversized = result.stdoutTruncated || result.stdout.length > FRAME_LIMIT;
    if (result.code !== 0) {
      return {
        raw: undefined,
        failure: (oversized ? undefined : faultFailure(result.stdout)) ?? 'helper-exit',
      };
    }
    if (oversized) return { raw: undefined, failure: 'output-oversize' };
    return { raw: result.stdout, failure: undefined };
  } catch (error) {
    if (error instanceof SshInputError || !(error instanceof SshError)) throw error;
    return { raw: undefined, failure: execFailure(error) };
  }
}

async function callHelper(
  session: Session,
  sudo: SudoOptions | undefined,
  mode: 'prepare' | 'release' | 'observe' | 'await-exit',
  requestText: string,
  timeoutMs = EXEC_TIMEOUT_MS,
): Promise<Buffer | undefined> {
  return (await callHelperDetailed(session, sudo, mode, requestText, timeoutMs)).raw;
}

function clock(host: OsReadHost): number {
  return (host.now ?? Date.now)();
}

// ----------------------------------------------------------------------------------------------------------------
// prepare
// ----------------------------------------------------------------------------------------------------------------

/**
 * Creates the original keeper and returns the original binding. No workload exists afterwards. A definite refusal
 * rejects with RetainedRefusedError; an unclear outcome rejects with RetainedUnconfirmedError (a keeper may exist:
 * the same attempt cannot be prepared again, and the keeper ends by itself within its hard bound).
 */
export async function prepareOsRead(
  host: OsReadHost & {
    readonly authority: OsReadAuthority;
    readonly expected: OsReadExpectation;
  },
): Promise<PreparedOsRead> {
  const authority = checkedAuthority(host.authority);
  const expected = checkedExpectation(host.expected);
  // The pin is supplied independently: it must be listed, and it is the only key the handshake may accept.
  const target = constrainTarget(host.target, expected.hostFingerprint);
  if (target === undefined) {
    throw new SshInputError('The supplied host pin is not listed by the target.');
  }
  const claims = host.claims ?? defaultClaims;
  // Fail closed before anything is sent if the lifetime registry could not hold the new attempt.
  if (!claims.lifetimeCapacity()) throw new RetainedRefusedError('bookkeeping-full');
  const session = await openSession(host, target);
  try {
    if (session.fingerprint !== expected.hostFingerprint) {
      throw new HostKeyMismatchError([expected.hostFingerprint], session.fingerprint);
    }
    if (session.scope.loginUid !== expected.loginUid) {
      throw new SshInputError('The login UID differs from the expected one.');
    }
    const binding: Binding = {
      attemptId: authority.attemptId,
      expectedSha256: osReadOperationDigest(OS_READ_HELPER_SHA256, authority.attemptId),
      scope: session.scope.mode,
      loginUid: session.scope.loginUid,
      effectiveUid: 0,
      destinationId: authority.destinationId,
      destinationRevision: authority.destinationRevision,
      accessId: authority.accessId,
      accessRevision: authority.accessRevision,
    };
    const bindingDigest = osReadBindingDigest(binding);
    const sentAt = clock(host);
    const monoSent = (host.mono ?? (() => performance.now()))();
    const raw = await callHelper(
      session,
      host.sudo,
      'prepare',
      request('PREPARE', [
        ['attempt', binding.attemptId],
        ['op', OS_READ_OPERATION],
        ['digest', binding.expectedSha256],
        ['binding', bindingDigest],
        ['scope', binding.scope],
        ['login', String(binding.loginUid)],
        ['boot', expected.bootId],
      ]),
    );
    if (raw === undefined) throw new RetainedUnconfirmedError();
    let frame: Frame;
    try {
      frame = parseFrame(raw);
    } catch (error) {
      if (error instanceof Unusable) throw new RetainedUnconfirmedError();
      throw error;
    }
    try {
      const refusal = asRefusal(frame);
      if (refusal !== undefined) {
        if (refusal.origin !== 'helper') unusable();
        throw new RetainedRefusedError(refusal.reason);
      }
      if (frame.kind !== 'PREPARED') unusable();
      const { identity, rest } = identified(frame);
      const fixed: Partial<Identity> = {
        op: OS_READ_OPERATION,
        helper: OS_READ_HELPER_SHA256,
        digest: binding.expectedSha256,
        binding: bindingDigest,
        attempt: binding.attemptId,
        scope: binding.scope,
        login: String(binding.loginUid),
        euid: '0',
        gen: '1',
        boot: expected.bootId,
      };
      if (rest.length !== 0 || frame.records.length !== 0) unusable();
      for (const [key, value] of Object.entries(fixed)) {
        if (identity[key as IdentityKey] !== value) unusable();
      }
      const keeperMatch = KEEPER.exec(identity.keeper);
      const record = restorePreparedOsRead({
        version: 1,
        operation: OS_READ_OPERATION,
        helperSha256: OS_READ_HELPER_SHA256,
        hostFingerprint: session.fingerprint,
        binding,
        bindingDigest,
        host: { bootId: identity.boot, invocationId: identity.inv, groupId: identity.group },
        keeper: {
          pid: Number(keeperMatch?.[1]),
          startTicks: keeperMatch?.[2],
          unit: identity.unit,
          workdir: identity.workdir,
        },
        inputId: identity.input,
        generation: 1,
        expiresAtMs: sentAt + OS_READ_KEEPER_SECONDS * 1000,
      });
      // The one monotonic deadline of this attempt starts when the request was sent (the host's verified lifetime).
      claims.lifetime(originOf(record), OS_READ_KEEPER_SECONDS * 1000, monoSent);
      return record;
    } catch (error) {
      if (error instanceof Unusable || error instanceof SshInputError) {
        throw new RetainedUnconfirmedError(
          'The host answer for the original binding was not usable.',
        );
      }
      throw error;
    }
  } finally {
    session.connection.close();
  }
}

// ----------------------------------------------------------------------------------------------------------------
// release
// ----------------------------------------------------------------------------------------------------------------

export type ReleaseOutcome =
  | { readonly kind: 'released' }
  | { readonly kind: 'refused'; readonly reason: string }
  /** The host changed before it failed: not a clean refusal, and never a reason to retry. */
  | { readonly kind: 'partial-effect'; readonly reason: string }
  | { readonly kind: 'unconfirmed' };

function releaseKey(prepared: PreparedOsRead): string {
  return `${prepared.bindingDigest}:${prepared.host.invocationId}:${String(prepared.keeper.pid)}:${prepared.keeper.startTicks}`;
}

/** The record changed hands as plain data; compare the connection's facts with it before sending anything. */
function sessionMatches(session: Session, prepared: PreparedOsRead): string | undefined {
  if (session.fingerprint !== prepared.hostFingerprint) return 'host-key-changed';
  if (
    session.scope.mode !== prepared.binding.scope ||
    session.scope.loginUid !== prepared.binding.loginUid
  ) {
    return 'scope-changed';
  }
  return undefined;
}

// ----------------------------------------------------------------------------------------------------------------
// one lifetime per prepared identity
// ----------------------------------------------------------------------------------------------------------------

interface Life {
  /** Milliseconds left on the one monotonic deadline of this identity; it only goes down, and 0 is final. */
  remaining(): number;
}

/**
 * The single lifetime of one prepared identity in this process, shared by release, observation and the exit watcher
 * and by every independently deserialized copy of the record. The first time an identity is seen here (normally at
 * prepare) its deadline is fixed on the monotonic clock: the host's verified lifetime, further capped once by the wall
 * clock. After that the wall clock plays no part, so a wall that jumps forward or back neither renews nor shortens
 * anything. A new process starts a new lifetime from the wall clock again; nothing here is a cold-process recovery.
 * Undefined means the bounded registry is exhausted: the caller must fail closed.
 */
function lifetimeOf(
  host: OsReadHost,
  prepared: PreparedOsRead,
  claims: ReleaseClaims,
): Life | undefined {
  const mono = host.mono ?? (() => performance.now());
  const initial = Math.min(
    OS_READ_KEEPER_SECONDS * 1000,
    Math.max(0, prepared.expiresAtMs - clock(host)),
  );
  const entry = claims.lifetime(originOf(prepared), initial, mono());
  if (entry === undefined) return undefined;
  return { remaining: () => entry.remaining(mono()) };
}

/** A bounded wait: never beyond what is left of the lifetime, and at least one millisecond. */
function within(life: Life, limitMs: number): number {
  return Math.max(1, Math.floor(Math.min(limitMs, life.remaining())));
}

/**
 * Asks the original keeper, once, to run the one fixed read. The handshake is limited to the ORIGINAL pin. The release
 * window closes a margin BEFORE the full expiry, and the full expiry is separate and irreversible. After the connection
 * exists the lifetime, the scope and the claim are checked and taken without any await in between, so two calls that
 * were waiting for their connections cannot both send; the wait for the answer is limited to what is left, and an
 * answer that arrives after the expiry is not accepted. An unclear answer is `unconfirmed` and is settled only by
 * observation; a failure after the host changed is `partial-effect`, never a clean refusal.
 */
export async function releaseOsReadOnce(
  host: OsReadHost & { readonly prepared: unknown },
): Promise<ReleaseOutcome> {
  const prepared = restorePreparedOsRead(host.prepared);
  const claims = host.claims ?? defaultClaims;
  const key = `release:${releaseKey(prepared)}`;
  const life = lifetimeOf(host, prepared, claims);
  if (life === undefined) return { kind: 'refused', reason: 'bookkeeping-full' };
  const gate = (): ReleaseOutcome | undefined => {
    const state = claims.state(key);
    if (state === 'claimed') return { kind: 'refused', reason: 'already-attempted' };
    if (state === 'closed') return { kind: 'refused', reason: 'expired' };
    if (life.remaining() <= RELEASE_MARGIN_MS) {
      claims.close(key);
      return { kind: 'refused', reason: 'expired' };
    }
    return undefined;
  };
  const early = gate();
  if (early !== undefined) return early;
  const target = constrainTarget(host.target, prepared.hostFingerprint);
  if (target === undefined) return { kind: 'refused', reason: 'host-key-changed' };
  const session = await openSession(host, target);
  try {
    // No await from here to the claim.
    const late = gate();
    if (late !== undefined) return late;
    const changed = sessionMatches(session, prepared);
    if (changed !== undefined) return { kind: 'refused', reason: changed };
    const claim = claims.claim(key);
    if (claim === 'spent') return { kind: 'refused', reason: 'already-attempted' };
    if (claim === 'closed') return { kind: 'refused', reason: 'expired' };
    if (claim === 'full') return { kind: 'refused', reason: 'bookkeeping-full' };
    // From here the request may reach the host: it is consumed whatever happens next.
    let raw: Buffer | undefined;
    try {
      raw = await callHelper(
        session,
        host.sudo,
        'release',
        request('RELEASE', identityPairs(prepared)),
        within(life, EXEC_TIMEOUT_MS),
      );
    } catch (error) {
      // A local input error means that nothing was sent, so the attempt is still unspent.
      if (error instanceof SshInputError) claims.unclaim(key);
      throw error;
    }
    // A late answer is not accepted, whatever it says.
    if (life.remaining() <= 0) return { kind: 'unconfirmed' };
    if (raw === undefined) return { kind: 'unconfirmed' };
    try {
      const frame = parseFrame(raw);
      const refusal = asRefusal(frame);
      if (refusal !== undefined) {
        return refusal.reason === 'partial-effect'
          ? { kind: 'partial-effect', reason: refusal.reason }
          : { kind: 'refused', reason: refusal.reason };
      }
      if (frame.kind !== 'RELEASED') unusable();
      const { identity, rest } = identified(frame);
      if (rest.length !== 0 || frame.records.length !== 0) unusable();
      if (!sameIdentity(identity, expectedIdentity(prepared))) unusable();
      return { kind: 'released' };
    } catch (error) {
      if (error instanceof Unusable) return { kind: 'unconfirmed' };
      throw error;
    }
  } finally {
    session.connection.close();
  }
}

// ----------------------------------------------------------------------------------------------------------------
// exit of the original keeper
// ----------------------------------------------------------------------------------------------------------------

/**
 * What a watcher proved about the ORIGINAL keeper. The workload's cleanup acknowledgement is not the end of the
 * keeper: this is a separate proof, taken from the pidfd of one exchange in which the live keeper was proved by the
 * kernel with the exact boot, invocation and identity, followed by that keeper's actual exit and the final tombstone.
 * A proof carries the complete origin it belongs to and is issued only by this module.
 */
export type OsReadExitProof =
  | {
      readonly kind: 'proved';
      readonly exit: 'positive';
      readonly tombstone: 'empty' | 'entries' | 'replaced' | 'unknown';
      readonly entries: number | undefined;
      /** Digest of the whole original record, equal to `OsReadObservation.origin` of the same attempt. */
      readonly origin: string;
    }
  | {
      readonly kind: 'unproved';
      readonly reason: string;
      /** Operator information only (see OsReadFailure): present when the cause of the missing answer is known. */
      readonly failure?: OsReadFailure;
    };

const DEFAULT_EXIT_WAIT_SECONDS = 60;
const MAX_EXIT_WAIT_SECONDS = 90;
const EXIT_KEYS = ['exit', 'tombstone', 'entries'] as const;
const issuedProofs = new WeakSet<object>();

function proved(
  prepared: PreparedOsRead,
  tombstone: 'empty' | 'entries' | 'replaced' | 'unknown',
  entries: number | undefined,
): OsReadExitProof {
  const value: OsReadExitProof = Object.freeze({
    kind: 'proved',
    exit: 'positive',
    tombstone,
    entries,
    origin: originOf(prepared),
  });
  issuedProofs.add(value);
  return value;
}

/** True only for a proof issued here, for exactly the attempt this observation belongs to. */
export function exitProofBelongsTo(
  proof: OsReadExitProof | undefined,
  observation: OsReadObservation,
): boolean {
  return proof?.kind === 'proved' && issuedProofs.has(proof) && proof.origin === observation.origin;
}

function parseExit(frame: Frame, prepared: PreparedOsRead): OsReadExitProof {
  if (frame.kind !== 'EXITED' || frame.records.length !== 0) unusable();
  const { identity, rest } = identified(frame);
  if (!sameIdentity(identity, expectedIdentity(prepared))) unusable();
  if (
    rest.length !== EXIT_KEYS.length ||
    !EXIT_KEYS.every((key, index) => rest[index]?.[0] === key)
  ) {
    unusable();
  }
  const exit = rest[0]?.[1];
  const tombstone = rest[1]?.[1] ?? '';
  const entriesText = rest[2]?.[1] ?? '';
  if (exit === 'timeout') {
    if (tombstone !== 'unknown' || entriesText !== '-') unusable();
    return { kind: 'unproved', reason: 'exit-timeout' };
  }
  if (exit !== 'positive') unusable();
  if (tombstone === 'empty') {
    if (entriesText !== '0') unusable();
    return proved(prepared, 'empty', 0);
  }
  if (tombstone === 'entries') {
    const entries = canonicalInteger(entriesText, MAX_RECORDS * 8);
    if (entries < 1) unusable();
    return proved(prepared, 'entries', entries);
  }
  if (tombstone === 'replaced' || tombstone === 'unknown') {
    if (entriesText !== '-') unusable();
    return proved(prepared, tombstone, undefined);
  }
  return unusable();
}

/**
 * One read-only attempt. The host helper proves the original LIVE keeper over a kernel-proved peer (exact boot,
 * invocation and identity), keeps the pidfd of that exchange, waits for the keeper's actual exit and reports what is
 * left in the directory. Nothing is removed and nothing is repeated: a lost or unusable answer proves nothing. The
 * wait is limited to what is left of the one lifetime of this attempt, and an answer after the expiry is rejected even
 * when it is a valid proof.
 */
export async function awaitOsReadExit(
  host: OsReadHost & { readonly prepared: unknown; readonly waitSeconds?: number },
): Promise<OsReadExitProof> {
  const prepared = restorePreparedOsRead(host.prepared);
  const wait = host.waitSeconds ?? DEFAULT_EXIT_WAIT_SECONDS;
  if (!Number.isSafeInteger(wait) || wait < 1 || wait > MAX_EXIT_WAIT_SECONDS) {
    throw new SshInputError('The wait for the keeper exit is 1 to 90 seconds.');
  }
  const claims = host.claims ?? defaultClaims;
  const life = lifetimeOf(host, prepared, claims);
  if (life === undefined) return { kind: 'unproved', reason: 'bookkeeping-full' };
  /** The wait the helper may be asked for: what is left, less a second of slack for the connection. */
  const allowed = (): number => Math.min(wait, Math.floor(life.remaining() / 1000) - 1);
  if (allowed() < 1) return { kind: 'unproved', reason: 'expired' };
  const target = constrainTarget(host.target, prepared.hostFingerprint);
  if (target === undefined) return { kind: 'unproved', reason: 'host-key-changed' };
  let session: Session;
  try {
    session = await openSession(host, target);
  } catch (error) {
    if (error instanceof SshInputError || !(error instanceof SshError)) throw error;
    return { kind: 'unproved', reason: 'unconfirmed', failure: sessionFailure(error) };
  }
  try {
    const seconds = allowed();
    if (seconds < 1) return { kind: 'unproved', reason: 'expired' };
    const changed = sessionMatches(session, prepared);
    if (changed !== undefined) return { kind: 'unproved', reason: changed };
    const call = await callHelperDetailed(
      session,
      host.sudo,
      'await-exit',
      request('AWAIT', [...identityPairs(prepared), ['wait', String(seconds)]]),
      within(life, (seconds + 30) * 1000),
    );
    if (life.remaining() <= 0) return { kind: 'unproved', reason: 'expired' };
    const raw = call.raw;
    if (raw === undefined) {
      return { kind: 'unproved', reason: 'no-answer', failure: call.failure ?? 'helper-exit' };
    }
    try {
      const frame = parseFrame(raw);
      const refusal = asRefusal(frame);
      if (refusal !== undefined) return { kind: 'unproved', reason: `refused-${refusal.reason}` };
      return parseExit(frame, prepared);
    } catch (error) {
      if (error instanceof Unusable) return { kind: 'unproved', reason: 'invalid-evidence' };
      throw error;
    }
  } finally {
    session.connection.close();
  }
}

// ----------------------------------------------------------------------------------------------------------------
// observe
// ----------------------------------------------------------------------------------------------------------------

export type OsReadDiagnostic =
  | IntakeDiagnostic
  | 'no-new'
  | 'expired'
  | 'bookkeeping-full'
  | 'refused'
  | 'unconfirmed'
  | 'invalid-evidence'
  | 'host-key-changed'
  | 'scope-changed'
  | 'prefix-conflict';

interface AcceptedOsReadBatch {
  readonly attemptId: string;
  /** Digest of the original prepared attempt record, not a signature of this batch. */
  readonly origin: string;
  readonly generation: PreparedOsRead['generation'];
  readonly from: number;
  readonly to: number;
  readonly records: readonly JournalRecord[];
}

/** One observation round: the new observation, the diagnostic, and (only if nothing was proved) the bounded reason. */
export interface OsReadStep {
  readonly observation: OsReadObservation;
  readonly diagnostic: OsReadDiagnostic;
  readonly failure?: OsReadFailure;
  /**
   * Only a new append on the supplied observation, never replay. Keep even a conflicting append whole:
   * reframing it can turn partial facts into historical claims. This is data, not a receipt or authority.
   * Reopening would still require an independently verified origin, exact prefix boundary and known gaps.
   */
  readonly acceptedBatch?: AcceptedOsReadBatch;
}

/**
 * Immutable observation state, issued only by this module and bound to ONE original record. It carries the intake
 * reader, where a replay must resume, the proved sample, whether the host reported itself blocked, and the reducer's
 * view with that state applied.
 */
export interface OsReadObservation {
  readonly reader: Reader;
  /** After a break the retained prefix is replayed from here before anything new is accepted. */
  readonly replayFrom: number | undefined;
  /** Present only once an accepted journal shows the original process exiting with status 0. */
  readonly sample: OsReleaseSample | undefined;
  /** Digest of the whole original record: checked before anything else, also on every early return. */
  readonly origin: string;
  /** The host's keeper said it is blocked. Sticky: it never recovers, and nothing is retried. */
  readonly hostBlocked: boolean;
  /** The reducer's view; a blocked host has no current cleanup readiness, a proved outcome stays. */
  readonly assessment: Reader['assessment'];
}

const issued = new WeakSet<object>();

function originOf(prepared: PreparedOsRead): string {
  return sha256(JSON.stringify(prepared));
}

function issue(fields: Omit<OsReadObservation, 'assessment'>): OsReadObservation {
  const base = fields.reader.assessment;
  const assessment: Reader['assessment'] = fields.hostBlocked
    ? Object.freeze({ ...base, cleanupEligible: false, blocked: true })
    : base;
  const value = Object.freeze({ ...fields, assessment });
  issued.add(value);
  return value;
}

const INTAKE_REFUSALS: readonly IntakeDiagnostic[] = [
  'invalid-batch',
  'identity-mismatch',
  'position',
  'limit',
  'record-conflict',
  'stale-recheck',
  'replay-required',
];

export function startOsReadObservation(preparedValue: unknown): OsReadObservation {
  const prepared = restorePreparedOsRead(preparedValue);
  return issue({
    reader: createRetainedStepIntake({
      generation: prepared.generation,
      context: { binding: prepared.binding, host: prepared.host, inputId: prepared.inputId },
    }),
    replayFrom: undefined,
    sample: undefined,
    origin: originOf(prepared),
    hostBlocked: false,
  });
}

/** Any round that proves nothing is a known gap: nothing pending is reconciled across it. */
function broken(
  observation: OsReadObservation,
  diagnostic: OsReadDiagnostic,
  failure?: OsReadFailure,
): OsReadStep {
  const reader = observation.reader.disconnect();
  return {
    observation: issue({
      reader,
      replayFrom: reader.cursor > 0 ? 0 : undefined,
      sample: observation.sample,
      origin: observation.origin,
      hostBlocked: observation.hostBlocked,
    }),
    diagnostic,
    ...(failure === undefined ? {} : { failure }),
  };
}

function sameSample(a: OsReleaseSample | undefined, b: OsReleaseSample | undefined): boolean {
  return a?.id === b?.id && a?.versionId === b?.versionId && a?.sha256 === b?.sha256;
}

/**
 * One read-only observation round over a new connection whose handshake is limited to the ORIGINAL pin. The
 * observation must belong to this very record: that is checked first, before the lifetime and before any early return.
 * The one lifetime of the attempt is rechecked after the connection opens and before the request, the wait is limited
 * to what is left, and an answer after the expiry is rejected with the observation and its sample untouched. The host
 * proves the original keeper on the connected peer; the frame is then checked against the original binding, parsed
 * strictly and handed to the intake. Nothing here releases, stops or cleans anything. Call again until the diagnostic
 * is `no-new`.
 */
export async function observeOsRead(
  host: OsReadHost & { readonly prepared: unknown; readonly observation: OsReadObservation },
): Promise<OsReadStep> {
  const prepared = restorePreparedOsRead(host.prepared);
  const { observation } = host;
  if (!issued.has(observation) || observation.origin !== originOf(prepared)) {
    throw new SshInputError('The observation does not belong to this prepared attempt.');
  }
  const claims = host.claims ?? defaultClaims;
  const life = lifetimeOf(host, prepared, claims);
  if (life === undefined) return { observation, diagnostic: 'bookkeeping-full' };
  // Once expired, always expired: no contact and no change, in any mode.
  if (life.remaining() <= 0)
    return { observation, diagnostic: 'expired', failure: 'budget-exhausted' };
  const { reader } = observation;
  const from = observation.replayFrom ?? reader.cursor;
  const upto =
    observation.replayFrom === undefined
      ? Math.min(from + MAX_NEW_RECORDS, MAX_RECORDS)
      : reader.cursor;

  const target = constrainTarget(host.target, prepared.hostFingerprint);
  if (target === undefined) return broken(observation, 'host-key-changed');
  let session: Session;
  try {
    session = await openSession(host, target);
  } catch (error) {
    if (error instanceof SshInputError || !(error instanceof SshError)) throw error;
    return broken(observation, 'unconfirmed', sessionFailure(error));
  }
  try {
    if (life.remaining() <= 0)
      return { observation, diagnostic: 'expired', failure: 'budget-exhausted' };
    const changed = sessionMatches(session, prepared);
    if (changed !== undefined) {
      return broken(
        observation,
        changed === 'host-key-changed' ? 'host-key-changed' : 'scope-changed',
      );
    }
    const call = await callHelperDetailed(
      session,
      host.sudo,
      'observe',
      request('OBSERVE', [
        ...identityPairs(prepared),
        ['from', String(from)],
        ['upto', String(upto)],
      ]),
      within(life, EXEC_TIMEOUT_MS),
    );
    // A late answer is not accepted, however valid: the observation and its sample stay exactly as they were.
    if (life.remaining() <= 0)
      return { observation, diagnostic: 'expired', failure: 'budget-exhausted' };
    const raw = call.raw;
    if (raw === undefined) return broken(observation, 'unconfirmed', call.failure ?? 'helper-exit');
    if (raw.length === 0) return broken(observation, 'invalid-evidence', 'empty-answer');
    let observed: Observed;
    try {
      const frame = parseFrame(raw);
      const refusal = asRefusal(frame);
      if (refusal !== undefined) return broken(observation, 'refused', refusalFailure(refusal));
      observed = parseObserved(frame, prepared, [from, upto]);
    } catch (error) {
      if (error instanceof Unusable) return broken(observation, 'invalid-evidence', 'bad-frame');
      throw error;
    }
    // The frame passed identity and peer checks: what it says about a blocked keeper only ever restricts.
    const base =
      observation.hostBlocked || observed.state !== 'blocked'
        ? observation
        : issue({
            reader: observation.reader,
            replayFrom: observation.replayFrom,
            sample: observation.sample,
            origin: observation.origin,
            hostBlocked: true,
          });
    // A sample, once seen, can never change or vanish.
    if (base.sample !== undefined && !sameSample(base.sample, observed.sample)) {
      return broken(base, 'invalid-evidence');
    }
    if (base.replayFrom !== undefined && observed.to < reader.cursor) {
      return broken(base, 'prefix-conflict');
    }
    if (observed.records.length === 0) {
      if (base.replayFrom !== undefined) return broken(base, 'prefix-conflict');
      return { observation: base, diagnostic: 'no-new' };
    }
    const result = reader.ingest({
      generation: prepared.generation,
      context: { binding: prepared.binding, host: prepared.host, inputId: prepared.inputId },
      from: observed.from,
      to: observed.to,
      records: observed.records,
    });
    const next = result.reader;
    let replayFrom = base.replayFrom;
    if (INTAKE_REFUSALS.includes(result.diagnostic)) {
      replayFrom = next.cursor > 0 ? 0 : undefined;
    } else if (result.diagnostic === 'accepted' || result.diagnostic === 'replay-complete') {
      replayFrom = undefined;
    } else if (result.diagnostic === 'replay-progress') {
      replayFrom = observed.to;
    }
    // Only a fully accepted frame may contribute a sample; a rejected intake or replay never does.
    const consumed = result.diagnostic === 'accepted' || result.diagnostic === 'replay-complete';
    const exited =
      next.assessment.outcome.kind === 'exit' &&
      next.assessment.outcome.code === 0 &&
      !next.assessment.blocked;
    const acceptedBatch: AcceptedOsReadBatch | undefined =
      result.diagnostic === 'accepted'
        ? Object.freeze({
            attemptId: prepared.binding.attemptId,
            origin: base.origin,
            generation: prepared.generation,
            from: observed.from,
            to: observed.to,
            records: Object.freeze(
              observed.records.map((record) =>
                Object.freeze({ ...record, observation: Object.freeze({ ...record.observation }) }),
              ),
            ),
          })
        : undefined;
    return {
      observation: issue({
        reader: next,
        replayFrom,
        sample: consumed && exited && observed.sample !== undefined ? observed.sample : base.sample,
        origin: base.origin,
        hostBlocked: base.hostBlocked,
      }),
      diagnostic: result.diagnostic,
      ...(acceptedBatch === undefined ? {} : { acceptedBatch }),
    };
  } finally {
    session.connection.close();
  }
}
