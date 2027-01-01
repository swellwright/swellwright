import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type DatabaseSession } from '@swellwright/db';

import { runControl } from './control-cli.js';
import {
  type DispatchBinding,
  dispatchKey,
  type InterlockOptions,
  StageInterlock,
} from './interlock.js';

/** Helpers of the tests of the right to one send; nothing here is used by the application. */

export const SLOT = 'lab-vps';
export const SERVER_ID = randomUUID();
export const ADDRESS = 'lab-node.example.invalid';

export interface FakeSession extends DatabaseSession {
  lose(): void;
}

export function fakeSession(clusterId = '7000000000000000001', writer = true): FakeSession {
  let lost = false;
  const listeners: (() => void)[] = [];
  return {
    clusterId,
    schema: 'public',
    backendPid: 1,
    writer,
    // Nothing that uses a fake session runs a transaction: the tests of the interlock alone never touch the client.
    client: {} as DatabaseSession['client'],
    isLost: () => lost,
    onLost(listener) {
      if (lost) listener();
      else listeners.push(listener);
    },
    alive: () => Promise.resolve(!lost),
    close: () => Promise.resolve(),
    lose() {
      lost = true;
      for (const listener of listeners.splice(0)) listener();
    },
  };
}

export interface Control {
  readonly operatorDir: string;
  readonly ledgerDir: string;
  readonly root: string;
  cleanup: () => Promise<void>;
}

export async function initLedger(control: Control, slot = SLOT): Promise<number> {
  return runControl(
    ['init-ledger', '--ledger-dir', control.ledgerDir, '--slot', slot],
    {},
    { out: () => undefined },
  );
}

/**
 * Two directories like the mounted ones, with the ledger initialised for `SLOT` by the operator's command unless said not.
 */
export async function makeControl(options: { ledger?: boolean } = {}): Promise<Control> {
  const root = await mkdtemp(join(tmpdir(), 'sw-stage-'));
  const operatorDir = join(root, 'operator');
  const ledgerDir = join(root, 'ledger');
  await mkdir(operatorDir);
  await mkdir(ledgerDir);
  const control = {
    operatorDir,
    ledgerDir,
    root,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
  if (options.ledger !== false) await initLedger(control);
  return control;
}

/** The probes of a directory that is read-only for the application and durable: what a mounted control directory is. */
export const HEALTHY_PROBES = {
  operatorDirWritable: () => Promise.resolve(false),
  directoryDurability: () => Promise.resolve(undefined),
} as const;

export async function designate(
  control: Control,
  generation = 1,
  names: { slot?: string; serverIds?: string[]; addresses?: string[] } = {},
): Promise<void> {
  const out: string[] = [];
  const code = await runControl(
    [
      'designate',
      '--operator-dir',
      control.operatorDir,
      '--ledger-dir',
      control.ledgerDir,
      '--slot',
      names.slot ?? SLOT,
      '--generation',
      String(generation),
      ...(names.serverIds ?? [SERVER_ID]).flatMap((id) => ['--server-id', id]),
      ...(names.addresses ?? [ADDRESS]).flatMap((address) => ['--address', address]),
    ],
    {},
    { out: (line) => out.push(line) },
  );
  if (code !== 0) throw new Error(`designate failed: ${out.join(' ')}`);
}

export async function arm(control: Control, launchId: string): Promise<number> {
  return runControl(
    [
      'arm',
      '--operator-dir',
      control.operatorDir,
      '--ledger-dir',
      control.ledgerDir,
      '--launch',
      launchId,
    ],
    {},
    { out: () => undefined },
  );
}

export function startInterlock(
  control: Control,
  session: DatabaseSession,
  known: (entries: readonly DispatchBinding[]) => Promise<ReadonlySet<string>> = (entries) =>
    Promise.resolve(new Set(entries.map((entry) => dispatchKey(entry)))),
  probes: InterlockOptions['probes'] = HEALTHY_PROBES,
  hooks?: InterlockOptions['hooks'],
): Promise<StageInterlock> {
  return StageInterlock.start({
    operatorDir: control.operatorDir,
    ledgerDir: control.ledgerDir,
    session,
    knownDispatches: known,
    probes,
    ...(hooks === undefined ? {} : { hooks }),
  });
}
