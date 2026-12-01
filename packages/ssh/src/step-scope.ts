import type { SshConnection } from './connection.js';
import { SshStepError } from './errors.js';
import { shellQuote } from './shell.js';
import type { SudoOptions } from './types.js';

const TIMEOUT = 60_000;
const UID_COMMAND = 'PATH=/usr/sbin:/usr/bin:/sbin:/bin; export PATH; id -u';

/** Persisted actor/layout identity; never contains credentials or a caller-supplied path. */
export type StepScope =
  | {
      readonly layout: 'user-v2';
      readonly mode: 'user';
      readonly loginUid: number;
      readonly home: string;
    }
  | { readonly layout: 'privileged-v2'; readonly mode: 'root' | 'sudo'; readonly loginUid: number };

/**
 * Decides which login this connection really is, from the UID the host reports and not from a user name. A sudo
 * login only counts when the elevated shell is really UID 0 and was started by the same login.
 */
export async function resolveStepScope(
  connection: SshConnection,
  sudo?: SudoOptions,
): Promise<StepScope> {
  const loginUid = await remoteUid(connection);
  if (loginUid === 0) return { layout: 'privileged-v2', mode: 'root', loginUid };
  if (sudo === undefined) {
    const result = await connection.exec('printf "%s\\n" "$HOME"', {
      timeoutMs: TIMEOUT,
      maxOutputBytes: 1024,
    });
    const home = result.stdout.replace(/\n$/u, '');
    if (result.code !== 0 || result.stdoutTruncated || !validHome(home)) throw boundaryError();
    return { layout: 'user-v2', mode: 'user', loginUid, home };
  }
  if ((await remoteUid(connection, sudo, loginUid)) !== 0) throw boundaryError();
  return { layout: 'privileged-v2', mode: 'sudo', loginUid };
}

export function boundaryError(): SshStepError {
  return new SshStepError(
    'ssh_step_failed',
    'The bound step authority or state was not confirmed.',
  );
}

export function validUid(uid: number): boolean {
  return Number.isSafeInteger(uid) && uid >= 0 && uid < 0xffffffff;
}

export function validHome(home: unknown): home is string {
  return (
    typeof home === 'string' &&
    home.startsWith('/') &&
    Buffer.byteLength(home) <= 768 &&
    // eslint-disable-next-line no-control-regex -- Not valid in a persisted shell path.
    !/[\u0000-\u001f\u007f]/u.test(home) &&
    home
      .slice(1)
      .split('/')
      .every((part) => part !== '' && part !== '.' && part !== '..')
  );
}

export async function remoteUid(
  connection: SshConnection,
  sudo?: SudoOptions,
  origin?: number,
): Promise<number> {
  const command =
    origin === undefined
      ? UID_COMMAND
      : `[ "\${SUDO_UID-}" = ${shellQuote(String(origin))} ] || exit 64; ${UID_COMMAND}`;
  const result = await connection.exec(command, {
    timeoutMs: TIMEOUT,
    maxOutputBytes: 64,
    ...(sudo === undefined ? {} : { sudo }),
  });
  const text = result.stdout.replace(/\n$/u, '');
  const uid = Number(text);
  if (
    result.code !== 0 ||
    result.stdoutTruncated ||
    !/^(?:0|[1-9]\d{0,9})$/u.test(text) ||
    text !== String(uid) ||
    !validUid(uid)
  ) {
    throw boundaryError();
  }
  return uid;
}
