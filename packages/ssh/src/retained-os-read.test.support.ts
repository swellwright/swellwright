// Test support of the retained os-release read: a Python interpreter finder, the scripted host simulation and a
// fake SSH connection that talks to it. Excluded from the package with the other test files.

import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Interface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import type { SshConnection } from './connection.js';
import { SshConnectionLostError } from './errors.js';
import {
  OS_READ_HELPER_SHA256,
  OS_READ_HELPER_SOURCE,
  OS_READ_PROTOCOL,
} from './retained-os-read-host.js';
import { exitProofBelongsTo } from './retained-os-read.js';
import type {
  OsReadAuthority,
  OsReadExitProof,
  OsReadExpectation,
  OsReadObservation,
} from './retained-os-read.js';
import type { ExecOptions, SshTarget, SudoOptions } from './types.js';

/** Test processes must not leave bytecode caches next to the checked-in Python files. */
export const PYTHON_ENV = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };

export const FINGERPRINT = `SHA256:${'A'.repeat(43)}`;
export const OTHER_FINGERPRINT = `SHA256:${'B'.repeat(43)}`;

export const testDirectory = (name: string): string =>
  fileURLToPath(new URL(`../test/os-read-v1/${name}`, import.meta.url));

/** The interpreter used by the tests. A missing one is a hard failure of the suite: nothing is silently skipped. */
export function findPython(): string {
  for (const candidate of ['python3', 'python', 'py']) {
    const result = spawnSync(candidate, ['-c', 'import sys;print(sys.version_info >= (3, 11))'], {
      encoding: 'utf8',
      env: PYTHON_ENV,
    });
    if (result.status === 0 && result.stdout.trim() === 'True') return candidate;
  }
  throw new Error('The retained-read tests need Python 3.11 or newer on the PATH.');
}

export interface ExtractedHelper {
  readonly path: string;
  readonly directory: string;
  readonly cleanup: () => void;
}

export function extractHelper(): ExtractedHelper {
  const directory = mkdtempSync(join(tmpdir(), 'sw-os-read-helper-'));
  const path = join(directory, 'helper.py');
  writeFileSync(path, OS_READ_HELPER_SOURCE, { encoding: 'utf8' });
  return {
    path,
    directory,
    cleanup: () => {
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

type Reply = Record<string, unknown>;

/** The scripted host: real packaged request parser, keeper, encoder and client-side reply check; fake anchors. */
export class SimulatedHost {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #lines: Interface;
  readonly #waiting: ((line: string) => void)[] = [];
  readonly #helper: ExtractedHelper;

  private constructor(helper: ExtractedHelper) {
    this.#helper = helper;
    this.#child = spawn(findPython(), [testDirectory('simulate_host.py'), helper.path], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: PYTHON_ENV,
    });
    this.#lines = createInterface({ input: this.#child.stdout });
    this.#lines.on('line', (line) => {
      this.#waiting.shift()?.(line);
    });
    this.#child.stderr.on('data', (chunk: Buffer) => process.stderr.write(chunk));
  }

  static async start(scope: 'root' | 'sudo' = 'sudo', login = 1001): Promise<SimulatedHost> {
    const host = new SimulatedHost(extractHelper());
    await host.send({ op: 'config', helperSha: OS_READ_HELPER_SHA256, scope, login });
    return host;
  }

  send(message: Reply): Promise<Reply> {
    return new Promise((resolve, reject) => {
      this.#waiting.push((line) => {
        const reply = JSON.parse(line) as Reply;
        if (typeof reply['error'] === 'string') reject(new Error(reply['error']));
        else resolve(reply);
      });
      this.#child.stdin.write(`${JSON.stringify(message)}\n`);
    });
  }

  async frame(message: Reply): Promise<Buffer | undefined> {
    const reply = await this.send(message);
    return typeof reply['frame'] === 'string' ? Buffer.from(reply['frame'], 'base64') : undefined;
  }

  close(): void {
    this.#child.stdin.end();
    this.#child.kill();
    this.#lines.close();
    this.#helper.cleanup();
  }
}

export interface Call {
  readonly command: string;
  readonly options: ExecOptions;
  readonly mode?: 'prepare' | 'release' | 'observe' | 'await-exit';
  readonly request?: string;
  readonly header?: string;
  readonly sourceMatches?: boolean;
}

export interface FakeOptions {
  readonly loginUid?: number;
  readonly fingerprint?: string;
  /** Replaces the host's answer to one helper call: null means the helper printed nothing, undefined no override. */
  readonly override?: (
    mode: 'prepare' | 'release' | 'observe' | 'await-exit',
    request: string,
    genuine: Buffer | undefined,
  ) => Buffer | null | undefined | 'lost';
  readonly helperStatus?: number;
}

/** Recomputes the closing line after a test changed the lines of a genuine frame. */
export function reframe(frame: Buffer, edit: (lines: string[]) => string[]): Buffer {
  const lines = frame.toString('latin1').split('\n');
  lines.pop();
  lines.pop();
  const changed = edit(lines);
  return Buffer.from(
    `${[...changed, `${OS_READ_PROTOCOL} END ${String(changed.length)}`].join('\n')}\n`,
    'latin1',
  );
}

export function fakeConnection(sim: SimulatedHost, options: FakeOptions = {}) {
  const calls: Call[] = [];
  let closed = false;
  const loginUid = options.loginUid ?? 1001;
  const connection = {
    hostKey: { algorithm: 'ssh-ed25519', fingerprintSha256: options.fingerprint ?? FINGERPRINT },
    close: () => {
      closed = true;
    },
    exec(command: string, execOptions: ExecOptions = {}) {
      calls.push({ command, options: execOptions });
      let stdout = `${String(loginUid)}\n`;
      if (command.includes('SUDO_UID')) stdout = '0\n';
      else if (command.includes('$HOME')) stdout = '/home/fixture\n';
      return Promise.resolve({ stdout, stderr: '', code: 0, signal: null, stdoutTruncated: false });
    },
    async execRaw(command: string, execOptions: ExecOptions = {}) {
      const stdin = Buffer.isBuffer(execOptions.stdin) ? execOptions.stdin : Buffer.alloc(0);
      const newline = stdin.indexOf(10);
      const header = stdin.toString('ascii', 0, newline);
      const length = Number(header.split(' ')[1]);
      const source = stdin.subarray(newline + 1, newline + 1 + length).toString('utf8');
      const requestText = stdin.subarray(newline + 1 + length).toString('ascii');
      const mode = command.trim().split(' ').at(-1) as
        'prepare' | 'release' | 'observe' | 'await-exit';
      calls.push({
        command,
        options: execOptions,
        mode,
        request: requestText,
        header,
        sourceMatches: source === OS_READ_HELPER_SOURCE,
      });
      const genuine = await sim.frame({ op: 'exec', mode, request: requestText });
      const replaced = options.override?.(mode, requestText, genuine);
      const answer = replaced === undefined ? genuine : replaced;
      if (answer === 'lost') throw new SshConnectionLostError();
      const silent = answer === undefined || answer === null;
      return {
        code: options.helperStatus ?? (silent ? 1 : 0),
        signal: null,
        stdout: silent ? Buffer.alloc(0) : answer,
        stderr: Buffer.alloc(0),
        stdoutTruncated: false,
        stderrTruncated: false,
        durationMs: 1,
      };
    },
  };
  return {
    connection: connection as unknown as SshConnection,
    calls,
    get closed() {
      return closed;
    },
    helperCalls: () => calls.filter((call) => call.mode !== undefined),
  };
}

export function pinnedTarget(extra: readonly string[] = []): SshTarget {
  return {
    host: '192.0.2.10',
    username: 'ops',
    auth: { kind: 'password', password: 'synthetic-login-secret' },
    hostKey: { mode: 'pinned', fingerprints: [FINGERPRINT, ...extra] },
  };
}

export function pinnedTargetOf(fingerprints: readonly string[]): SshTarget {
  return { ...pinnedTarget(), hostKey: { mode: 'pinned', fingerprints } };
}

// ----------------------------------------------------------------------------------------------------------------
// The verdict of the real-host test. There is no test-side deletion: the keeper removes its own objects itself, and
// the run passes only if that is positively proved.
// ----------------------------------------------------------------------------------------------------------------

export type CleanupVerdict =
  { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * A passing run needs ALL of: the host not blocked, the workload's accepted and unblocked cleanup acknowledgement, a
 * clean exit of the workload, closed admission and a recursive empty group, a positive exit of the ORIGINAL keeper
 * (a separate proof: the acknowledgement of the workload is not the end of the keeper), and a final tombstone that is
 * exactly the empty directory. Anything unproved, late, lost, partial or misidentified fails; leftovers are never
 * tolerated.
 */
export function cleanupVerdict(input: {
  readonly observation: OsReadObservation;
  readonly exit: OsReadExitProof | undefined;
}): CleanupVerdict {
  const { observation, exit } = input;
  const fail = (reason: string): CleanupVerdict => ({ ok: false, reason });
  if (observation.hostBlocked) return fail('host-blocked');
  const { assessment } = observation;
  if (assessment.blocked) return fail('evidence-blocked');
  if (!assessment.cleanupConfirmed) return fail('cleanup-not-acknowledged');
  if (assessment.outcome.kind !== 'exit' || assessment.outcome.code !== 0) {
    return fail('outcome-not-clean');
  }
  if (!assessment.quiescenceProved) return fail('not-quiescent');
  if (exit?.kind !== 'proved') return fail('exit-unproved');
  if (!exitProofBelongsTo(exit, observation)) return fail('exit-proof-not-bound');
  if (exit.tombstone === 'replaced') return fail('tombstone-replaced');
  if (exit.tombstone === 'unknown') return fail('tombstone-unknown');
  if (exit.tombstone !== 'empty' || exit.entries !== 0) return fail('tombstone-not-empty');
  return { ok: true };
}

// ----------------------------------------------------------------------------------------------------------------
// The caller-provided lab fixture of the real-host test.
// ----------------------------------------------------------------------------------------------------------------

export interface RetainedLabFixture {
  readonly mode: 'root' | 'sudo';
  /** Password login pinned to exactly the independently supplied key; there is no key authentication. */
  readonly target: SshTarget;
  readonly sudo?: SudoOptions;
  readonly expected: OsReadExpectation;
  readonly authority: Omit<OsReadAuthority, 'attemptId'>;
}

type Environment = Readonly<Record<string, string | undefined>>;

function required(env: Environment, name: string): string {
  const value = env[name];
  if (value === undefined || value === '')
    throw new Error(`${name} is required for the real-host test`);
  return value;
}

function matching(env: Environment, name: string, pattern: RegExp): string {
  const value = required(env, name);
  if (!pattern.test(value)) throw new Error(`${name} is malformed`);
  return value;
}

/**
 * Reads the whole fixture from the environment of the caller, strictly. Nothing is defaulted except the port, nothing
 * is learned from the host, no credential is read from a file or the ambient SSH settings, and any problem throws
 * before a connection exists. The values come from private tooling that this repository does not contain.
 */
export function parseRetainedFixture(env: Environment): RetainedLabFixture {
  const prefix = 'SW_TEST_RETAINED_';
  // The gate of this fixture is new on purpose: a runner that was prepared for the earlier teardown cannot enable it.
  if (env[`${prefix}R3`] !== '1') throw new Error('SW_TEST_RETAINED_R3=1 is required (revision 3)');
  const mode = required(env, `${prefix}MODE`);
  if (mode !== 'root' && mode !== 'sudo') throw new Error(`${prefix}MODE must be root or sudo`);
  const user = matching(env, `${prefix}USER`, /^[A-Za-z0-9._-]{1,64}$/u);
  if ((user === 'root') !== (mode === 'root')) {
    throw new Error(`${prefix}USER must be root exactly in root mode`);
  }
  const uidText = matching(env, `${prefix}LOGIN_UID`, /^(?:0|[1-9]\d{0,9})$/u);
  const loginUid = Number(uidText);
  if (loginUid > 0xfffffffe || (mode === 'root') !== (loginUid === 0)) {
    throw new Error(`${prefix}LOGIN_UID contradicts the mode`);
  }
  const host = matching(env, `${prefix}HOST`, /^[A-Za-z0-9._:-]{1,255}$/u);
  const portText = env[`${prefix}PORT`];
  let port: number | undefined;
  if (portText !== undefined) {
    if (!/^[1-9]\d{0,4}$/u.test(portText) || Number(portText) > 65535) {
      throw new Error(`${prefix}PORT is malformed`);
    }
    port = Number(portText);
  }
  const password = required(env, `${prefix}PASSWORD`);
  const pin = matching(env, `${prefix}HOST_PIN`, /^SHA256:[A-Za-z0-9+/]{43}$/u);
  const bootId = matching(
    env,
    `${prefix}BOOT_ID`,
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u,
  );
  const sudoPassword = env[`${prefix}SUDO_PASSWORD`];
  const nopasswd = env[`${prefix}SUDO_NOPASSWD`];
  let sudo: SudoOptions | undefined;
  if (mode === 'root') {
    if (sudoPassword !== undefined || nopasswd !== undefined) {
      throw new Error('root mode takes no sudo settings');
    }
  } else if (sudoPassword !== undefined && nopasswd !== undefined) {
    throw new Error('give either a sudo password or SW_TEST_RETAINED_SUDO_NOPASSWD, not both');
  } else if (sudoPassword !== undefined && sudoPassword !== '') {
    sudo = { password: sudoPassword };
  } else if (nopasswd === '1') {
    sudo = {};
  } else {
    throw new Error(
      'sudo mode needs SW_TEST_RETAINED_SUDO_PASSWORD or SW_TEST_RETAINED_SUDO_NOPASSWD=1',
    );
  }
  const revision = (name: string): number => Number(matching(env, name, /^[1-9]\d{0,14}$/u));
  return {
    mode,
    target: {
      host,
      ...(port === undefined ? {} : { port }),
      username: user,
      auth: { kind: 'password', password },
      hostKey: { mode: 'pinned', fingerprints: [pin] },
    },
    ...(sudo === undefined ? {} : { sudo }),
    expected: { bootId, hostFingerprint: pin, loginUid },
    authority: {
      destinationId: matching(env, `${prefix}DESTINATION_ID`, /^[A-Za-z0-9._:-]{1,128}$/u),
      destinationRevision: revision(`${prefix}DESTINATION_REVISION`),
      accessId: matching(env, `${prefix}ACCESS_ID`, /^[A-Za-z0-9._:-]{1,128}$/u),
      accessRevision: revision(`${prefix}ACCESS_REVISION`),
    },
  };
}
