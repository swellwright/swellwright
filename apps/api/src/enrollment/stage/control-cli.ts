import { readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { confirmIssueBarrier } from '@swellwright/db';
import { z } from 'zod';

import { judgePermission, makePermission } from './arm-policy.js';
import { fsyncDirectory, writeFileAtomically } from './durable-files.js';
import { initialiseLedger, makeDesignation, readDesignation, readLedger } from './interlock.js';

/**
 * The local commands of the operator for the restore interlock (ADR 0061). They run on the host, in a one-off container or a
 * shell, against the two directories of the control: they are not an API, and the running application cannot call them
 * (its copy of the operator's directory is read-only).
 *
 *   init-ledger  once: write the header of the ledger, which pins the ONE physical slot of this installation for good
 *   designate    name the one test server that may be written to (the pinned slot, a generation, every server ID and address)
 *   status       show what the running application says it is and whether a permission names it
 *   arm          give the permission to THIS launch, the one `status` shows; the next start needs it again
 *   disarm       withdraw the permission, and wait until no transaction that issues the right is still in flight
 *
 * `arm` does not enable anything by itself: the application also needs its own session to PostgreSQL to be alive, the
 * ledger to agree with the database, and the designation to be the one the operator armed.
 */

/** What the running application publishes once a second; a state older than this is not from a running application. */
export const STATE_STALE_MS = 15_000;

const StateSchema = z
  .object({
    version: z.literal(1),
    launchId: z.uuid(),
    clusterId: z.string().regex(/^[0-9]{1,20}$/u),
    generation: z.number().int().min(1).nullable(),
    startedAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    armed: z.boolean(),
    reasons: z.array(z.string().max(64)).max(32),
  })
  .strict();

export interface ControlIo {
  readonly out: (line: string) => void;
  readonly now?: () => Date;
}

export interface ControlDeps {
  /** Waits for the transactions that issue the right to end; the default asks the database named by `SW_DATABASE_URL`. */
  readonly confirmBarrier?: (url: string) => Promise<'confirmed' | 'unreachable' | 'timeout'>;
}

interface Parsed {
  readonly command: string;
  readonly values: Map<string, string[]>;
}

function parse(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Parsed | undefined {
  const [command, ...rest] = argv;
  if (command === undefined) return undefined;
  const values = new Map<string, string[]>();
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (flag === undefined || !flag.startsWith('--') || value === undefined) return undefined;
    values.set(flag.slice(2), [...(values.get(flag.slice(2)) ?? []), value]);
  }
  if (!values.has('operator-dir') && env['SW_ENROLLMENT_OPERATOR_DIR']) {
    values.set('operator-dir', [env['SW_ENROLLMENT_OPERATOR_DIR']]);
  }
  if (!values.has('ledger-dir') && env['SW_ENROLLMENT_LEDGER_DIR']) {
    values.set('ledger-dir', [env['SW_ENROLLMENT_LEDGER_DIR']]);
  }
  return { command, values };
}

async function readState(ledgerDir: string): Promise<z.infer<typeof StateSchema> | undefined> {
  try {
    const parsed = StateSchema.safeParse(
      JSON.parse(await readFile(join(ledgerDir, 'state.json'), 'utf8')),
    );
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

const USAGE =
  'usage: control <init-ledger|designate|status|arm|disarm> [--operator-dir DIR] [--ledger-dir DIR] ' +
  '[--slot NAME --generation N --server-id UUID ... --address HOST ...] [--launch ID]';

const SLOT = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/u);

/** Runs one command and returns the exit code: 0 done, 1 refused, 2 misuse, 3 done but not confirmed (`disarm`). */
export async function runControl(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  io: ControlIo,
  deps: ControlDeps = {},
): Promise<number> {
  const parsed = parse(argv, env);
  if (parsed === undefined) {
    io.out(USAGE);
    return 2;
  }
  const one = (name: string): string | undefined => parsed.values.get(name)?.[0];
  const operatorDir = one('operator-dir');
  const ledgerDir = one('ledger-dir');
  const now = io.now?.() ?? new Date();
  try {
    switch (parsed.command) {
      case 'init-ledger': {
        const slot = SLOT.safeParse(one('slot'));
        if (ledgerDir === undefined || !slot.success) {
          io.out('usage: control init-ledger --ledger-dir DIR --slot NAME');
          return 2;
        }
        try {
          await initialiseLedger(ledgerDir, slot.data, now);
        } catch (error) {
          io.out(
            (error as NodeJS.ErrnoException).code === 'EEXIST'
              ? 'refused: there is a ledger already. It is never replaced; if it is lost, nothing remembers what was sent.'
              : 'refused: the ledger directory could not be written.',
          );
          return 1;
        }
        io.out(`ledger initialised: the one slot of this installation is ${slot.data}`);
        return 0;
      }
      case 'designate': {
        if (operatorDir === undefined || ledgerDir === undefined) {
          io.out(USAGE);
          return 2;
        }
        const generation = Number(one('generation'));
        const slot = one('slot');
        const serverIds = parsed.values.get('server-id') ?? [];
        const addresses = parsed.values.get('address') ?? [];
        const check = z
          .object({
            slot: SLOT,
            generation: z.number().int().min(1),
            serverIds: z.array(z.uuid()).min(1).max(16),
            addresses: z.array(z.string().min(1).max(255)).max(16),
          })
          .safeParse({ slot, generation, serverIds, addresses });
        if (!check.success) {
          io.out(
            'refused: the slot, the generation and at least one server ID are required, in their forms.',
          );
          return 1;
        }
        const ledger = await readLedger(ledgerDir);
        if (!ledger.ok) {
          io.out(`refused: the ledger is not usable (${ledger.reason}): run init-ledger first.`);
          return 1;
        }
        // One physical machine is one slot, for the life of the installation: a machine named by a new slot and another
        // inventory ID would get a second right. Only the names (IDs, addresses) and the generation may change.
        if (check.data.slot !== ledger.header.slot) {
          io.out(
            'refused: the slot of this installation is pinned by its ledger and cannot be changed.',
          );
          return 1;
        }
        const body = makeDesignation(check.data);
        await writeFileAtomically(operatorDir, 'designation.json', `${JSON.stringify(body)}\n`);
        io.out(`designated: slot ${check.data.slot}, generation ${String(check.data.generation)}`);
        return 0;
      }
      case 'disarm': {
        if (operatorDir === undefined) {
          io.out(USAGE);
          return 2;
        }
        await unlink(join(operatorDir, 'permission.json')).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        });
        // A directory that is not there holds no permission either.
        await fsyncDirectory(operatorDir).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        });
        // The permission is gone. A transaction that issues the right may still be in flight, having read it before: wait
        // for the lock it holds. Whatever it commits, it checks the permission again after the commit and withholds.
        const url = env['SW_DATABASE_URL'];
        const barrier =
          url === undefined || url === ''
            ? 'unreachable'
            : await (deps.confirmBarrier ?? confirmIssueBarrier)(url);
        if (barrier !== 'confirmed') {
          io.out(
            `permission withdrawn, but NOT confirmed: ${barrier === 'timeout' ? 'a transaction that issues the right did not end in time' : 'the database could not be asked'}. Do not treat the installation as disarmed until this says so.`,
          );
          return 3;
        }
        io.out(
          'disarmed: the permission is gone and no transaction that issues the right is in flight',
        );
        return 0;
      }
      case 'status':
      case 'arm': {
        if (operatorDir === undefined || ledgerDir === undefined) {
          io.out(USAGE);
          return 2;
        }
        const state = await readState(ledgerDir);
        if (state === undefined) {
          io.out(
            'refused: the application has not published a launch (no intact state.json): start it first.',
          );
          return 1;
        }
        const age = now.getTime() - Date.parse(state.updatedAt);
        const fresh = age >= -STATE_STALE_MS && age <= STATE_STALE_MS;
        const designation = await readDesignation(operatorDir);
        if (parsed.command === 'status') {
          io.out(`launch ${state.launchId}`);
          io.out(`cluster ${state.clusterId}`);
          io.out(
            fresh
              ? `application: running, ${state.armed ? 'ARMED' : 'disarmed'}${state.reasons.length > 0 ? ` (${state.reasons.join(', ')})` : ''}`
              : 'application: NOT running (its state is stale): nothing can be armed',
          );
          if (!designation.ok) {
            io.out(`designation: ${designation.reason}`);
            return 0;
          }
          let raw: unknown;
          try {
            raw = JSON.parse(await readFile(join(operatorDir, 'permission.json'), 'utf8'));
          } catch (error) {
            raw = (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : {};
          }
          const verdict = judgePermission(raw, {
            launchId: state.launchId,
            generation: designation.value.generation,
            clusterId: state.clusterId,
            slot: designation.value.slot,
            designationDigest: designation.value.digest,
          });
          io.out(
            `generation ${String(designation.value.generation)}, slot ${designation.value.slot}`,
          );
          io.out(verdict.ok ? 'permission: names this launch' : `permission: ${verdict.reason}`);
          return 0;
        }
        if (!fresh) {
          io.out('refused: the application is not running (its state is stale): start it first.');
          return 1;
        }
        if (!designation.ok) {
          io.out(`refused: ${designation.reason}`);
          return 1;
        }
        // What the application published as the reason it is not armed, other than the missing permission and the designation
        // (which this command reads for itself): a ledger that disagrees with the database or is damaged, a second writer, a
        // lost session, a directory that is not what it must be. A permission is not written over any of them.
        const blocking = state.reasons.filter(
          (reason) => !reason.startsWith('permission_') && !reason.startsWith('designation_'),
        );
        if (blocking.length > 0) {
          io.out(
            `refused: the application is disarmed for reasons a permission does not cure (${blocking.join(', ')}). A person must examine the installation first.`,
          );
          return 1;
        }
        if (one('launch') !== state.launchId) {
          io.out('refused: --launch must be the launch that `status` shows, exactly.');
          return 1;
        }
        if (state.generation !== designation.value.generation) {
          io.out(
            'refused: the generation the application started with is not the designated one: restart it.',
          );
          return 1;
        }
        const ledger = await readLedger(ledgerDir);
        if (!ledger.ok) {
          io.out(
            `refused: the ledger is not usable (${ledger.reason}). Nothing is armed until a person has examined it.`,
          );
          return 1;
        }
        if (ledger.header.slot !== designation.value.slot) {
          io.out('refused: the designation is not for the slot this installation is pinned to.');
          return 1;
        }
        await writeFileAtomically(
          operatorDir,
          'permission.json',
          `${JSON.stringify(
            makePermission({
              launchId: state.launchId,
              generation: designation.value.generation,
              clusterId: state.clusterId,
              slot: designation.value.slot,
              designationDigest: designation.value.digest,
              grantedAt: now.toISOString(),
            }),
          )}\n`,
        );
        io.out(`armed: launch ${state.launchId} only; the next start needs a new permission`);
        return 0;
      }
      default:
        io.out(USAGE);
        return 2;
    }
  } catch {
    io.out('refused: the control directory could not be read or written.');
    return 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runControl(process.argv.slice(2), process.env, {
    out: (line) => process.stdout.write(`${line}\n`),
  });
}
