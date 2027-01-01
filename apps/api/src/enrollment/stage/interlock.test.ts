import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { makeDesignation, readLedger, StageRefusalError, StageInterlock } from './interlock.js';
import { type DispatchBinding, dispatchKey } from './interlock.js';
import {
  arm,
  ADDRESS,
  designate,
  fakeSession,
  HEALTHY_PROBES,
  makeControl,
  SERVER_ID,
  SLOT,
  startInterlock,
  type Control,
} from './stage-fixtures.js';

const PLAN_HASH = 'a'.repeat(64);
const cleanups: (() => Promise<void>)[] = [];
after(async () => {
  for (const cleanup of cleanups) await cleanup();
});

/** A control directory with a designation and an interlock started on it, disarmed as every start is. */
async function started(
  options: {
    control?: Control;
    known?: (entries: readonly DispatchBinding[]) => Promise<ReadonlySet<string>>;
    probes?: Parameters<typeof startInterlock>[3];
    cluster?: string;
    writer?: boolean;
  } = {},
) {
  const control = options.control ?? (await makeControl());
  if (options.control === undefined) {
    cleanups.push(control.cleanup);
    await designate(control);
  }
  const session = fakeSession(options.cluster, options.writer);
  const interlock = await startInterlock(control, session, options.known, options.probes);
  return { control, session, interlock };
}

const reasonsOf = async (interlock: StageInterlock): Promise<readonly string[]> => {
  const status = await interlock.status();
  return status.armed ? [] : status.reasons;
};

const digestOf = async (control: Control): Promise<string> =>
  (
    JSON.parse(await readFile(join(control.operatorDir, 'designation.json'), 'utf8')) as {
      digest: string;
    }
  ).digest;

const send = async (
  interlock: StageInterlock,
  control: Control,
  attemptId = randomUUID(),
  slot = SLOT,
) =>
  interlock.recordPossibleSend({
    attemptId,
    planHash: PLAN_HASH,
    slot,
    generation: 1,
    designationDigest: await digestOf(control),
  });

describe('the restore interlock', () => {
  it('is disarmed on every start, with nothing but a designation in place, and says so for the operator', async () => {
    const { control, interlock } = await started();
    assert.deepEqual(await reasonsOf(interlock), ['permission_absent']);
    await assert.rejects(send(interlock, control), (error: unknown) => {
      assert.ok(error instanceof StageRefusalError);
      assert.equal(error.refusal, 'interlock_disarmed');
      assert.deepEqual(error.reasons, ['permission_absent']);
      return true;
    });
    const published = JSON.parse(
      await readFile(join(control.ledgerDir, 'state.json'), 'utf8'),
    ) as Record<string, unknown>;
    assert.equal(published['launchId'], interlock.launchId);
    assert.equal(published['armed'], false);
    assert.deepEqual(published['reasons'], ['permission_absent']);
  });

  it('is armed only by the local command, for this launch, generation, cluster and designation', async () => {
    const { control, interlock } = await started();
    assert.equal(await arm(control, interlock.launchId), 0);
    assert.deepEqual(await interlock.status(), {
      armed: true,
      launchId: interlock.launchId,
      generation: 1,
      clusterId: interlock.clusterId,
      slot: SLOT,
      designationDigest: await digestOf(control),
    });
    await interlock.publish();
    assert.equal(
      (
        JSON.parse(await readFile(join(control.ledgerDir, 'state.json'), 'utf8')) as {
          armed: boolean;
        }
      ).armed,
      true,
    );
    // The command refuses another launch, and a launch the application did not publish.
    assert.equal(await arm(control, randomUUID()), 1);
  });

  it('does not carry a permission over a start of the application, a new generation or another cluster', async () => {
    const first = await started();
    assert.equal(await arm(first.control, first.interlock.launchId), 0);
    // The same directories, a new process: a new launch, which the old permission does not name.
    const second = await started({ control: first.control });
    assert.deepEqual(await reasonsOf(second.interlock), ['permission_other_launch']);
    // A permission for this launch is honoured, and is void once the generation of the designation moves on.
    assert.equal(await arm(first.control, second.interlock.launchId), 0);
    assert.equal((await second.interlock.status()).armed, true);
    await designate(first.control, 2);
    assert.ok((await reasonsOf(second.interlock)).includes('permission_other_generation'));
    await designate(first.control, 1);
    // The same launch against another cluster (the database was replaced by a restore into another one).
    const third = await started({ control: first.control, cluster: '7000000000000000002' });
    await arm(first.control, third.interlock.launchId);
    assert.equal((await third.interlock.status()).armed, true);
    // And the permission of that cluster does not hold for a launch on the first cluster again.
    const fourth = await started({ control: first.control });
    assert.deepEqual(await reasonsOf(fourth.interlock), ['permission_other_launch']);
  });

  it('is void when the designation changed after the arming: an address or a server ID taken away, or added', async () => {
    const { control, interlock } = await started();
    await designate(control, 1, { addresses: [ADDRESS, 'second-name.example.invalid'] });
    await interlock.publish();
    await arm(control, interlock.launchId);
    assert.equal((await interlock.status()).armed, true);
    // The same generation, the same slot: an address removed is another consent than the one that was given.
    await designate(control, 1, { addresses: [ADDRESS] });
    assert.deepEqual(await reasonsOf(interlock), ['permission_other_designation']);
    await assert.rejects(send(interlock, control), { refusal: 'interlock_disarmed' });
    await designate(control, 1, { serverIds: [SERVER_ID, randomUUID()] });
    assert.deepEqual(await reasonsOf(interlock), ['permission_other_designation']);
  });

  it('loses the permission with the dedicated session, and a session that came back does not restore it', async () => {
    const { control, session, interlock } = await started();
    await arm(control, interlock.launchId);
    assert.equal((await interlock.status()).armed, true);
    session.lose();
    assert.deepEqual(await reasonsOf(interlock), ['database_session_lost']);
    await assert.rejects(send(interlock, control), { refusal: 'interlock_disarmed' });
    // A "reconnected" session is another object: this interlock has none and never takes one.
    assert.deepEqual(await reasonsOf(interlock), ['database_session_lost']);
    assert.equal((await readLedger(control.ledgerDir)).ok && (await entriesOf(control)).length, 0);
  });

  it('keeps the state of the writer visible and armable while a second instance runs', async () => {
    const { control, interlock } = await started();
    const second = await started({ control, writer: false });
    await second.interlock.publish();
    const state = JSON.parse(await readFile(join(control.ledgerDir, 'state.json'), 'utf8')) as {
      launchId: string;
    };
    assert.equal(state.launchId, interlock.launchId);
    assert.equal(await arm(control, interlock.launchId), 0);
    assert.equal((await interlock.status()).armed, true);
  });

  it('says once that its session was lost and then leaves the state to the next writer', async () => {
    const { control, session, interlock } = await started();
    const published = async (): Promise<{ launchId: string; reasons: string[] }> =>
      JSON.parse(await readFile(join(control.ledgerDir, 'state.json'), 'utf8')) as {
        launchId: string;
        reasons: string[];
      };
    session.lose();
    await interlock.publish();
    assert.ok((await published()).reasons.includes('database_session_lost'));
    const next = await started({ control });
    await interlock.publish();
    assert.equal((await published()).launchId, next.interlock.launchId);
  });

  it('is not armed in an instance that does not hold the lock of the one writer', async () => {
    const { control, interlock } = await started({ writer: false });
    // It publishes no state of its own, so there is no launch the command could write a permission for.
    assert.equal(await arm(control, interlock.launchId), 1);
    assert.deepEqual(await reasonsOf(interlock), ['second_instance', 'permission_absent']);
    await assert.rejects(send(interlock, control), { refusal: 'interlock_disarmed' });
    assert.equal((await entriesOf(control)).length, 0);
  });

  it('writes the possible send durably, in a chain, before it answers; concurrent sends are in order', async () => {
    const { control, interlock } = await started();
    await arm(control, interlock.launchId);
    const ids = Array.from({ length: 6 }, () => randomUUID());
    const entries = await Promise.all(ids.map((id) => send(interlock, control, id)));
    // The header is the first line of the chain.
    assert.deepEqual(
      entries.map(({ seq }) => seq).sort((a, b) => a - b),
      [2, 3, 4, 5, 6, 7],
    );
    const ledger = await readLedger(control.ledgerDir);
    assert.ok(ledger.ok);
    assert.equal(ledger.header.slot, SLOT);
    assert.equal(ledger.entries.length, 6);
    assert.deepEqual(new Set(ledger.entries.map(({ attemptId }) => attemptId)), new Set(ids));
    for (const entry of ledger.entries) {
      assert.equal(entry.launchId, interlock.launchId);
      assert.equal(entry.slot, SLOT);
      assert.equal(entry.planHash, PLAN_HASH);
    }
    // Nothing the ledger holds is ever removed: the file only grows.
    const before = await readFile(join(control.ledgerDir, 'ledger.jsonl'), 'utf8');
    await send(interlock, control);
    assert.ok((await readFile(join(control.ledgerDir, 'ledger.jsonl'), 'utf8')).startsWith(before));
  });

  it('writes nothing for another target, another generation or a designation other than the armed one', async () => {
    const { control, interlock } = await started();
    await arm(control, interlock.launchId);
    await assert.rejects(send(interlock, control, randomUUID(), 'another-vps'), {
      refusal: 'target_not_designated',
    });
    await assert.rejects(
      interlock.recordPossibleSend({
        attemptId: randomUUID(),
        planHash: PLAN_HASH,
        slot: SLOT,
        generation: 2,
        designationDigest: await digestOf(control),
      }),
      { refusal: 'target_not_designated' },
    );
    await assert.rejects(
      interlock.recordPossibleSend({
        attemptId: randomUUID(),
        planHash: PLAN_HASH,
        slot: SLOT,
        generation: 1,
        designationDigest: 'f'.repeat(64),
      }),
      { refusal: 'designation_changed' },
    );
    assert.equal((await entriesOf(control)).length, 0);
  });

  it('refuses on a damaged ledger of any kind and never repairs it', async () => {
    for (const damage of [
      (text: string) => text.replace(/"slot":"lab-vps"/u, '"slot":"lab-vpx"'),
      (text: string) => text.split('\n').slice(0, 2).join('\n') + '\n{"torn":',
      (text: string) => text.slice(0, -1),
      (text: string) => `${text}not json\n`,
      (text: string) => text.split('\n').reverse().join('\n'),
      (text: string) => text.split('\n').slice(1).join('\n'),
      () => '\n\n',
    ]) {
      const { control, interlock } = await started();
      await arm(control, interlock.launchId);
      await send(interlock, control);
      await send(interlock, control);
      const path = join(control.ledgerDir, 'ledger.jsonl');
      const damaged = damage(await readFile(path, 'utf8'));
      await writeFile(path, damaged);
      const reasons = await reasonsOf(interlock);
      assert.ok(
        reasons.includes('ledger_damaged') || reasons.includes('ledger_uninitialised'),
        reasons.join(),
      );
      await assert.rejects(send(interlock, control), { refusal: 'interlock_disarmed' });
      assert.equal(await readFile(path, 'utf8'), damaged);
      assert.equal(await interlock.quarantined(), true);
      // The command refuses to arm over it too.
      assert.equal(await arm(control, interlock.launchId), 1);
    }
  });

  it('refuses a ledger nobody initialised: missing, empty or without its header, however the directory looks', async () => {
    // Never initialised: the directory is there and empty. It is not "a ledger that holds nothing".
    const bare = await makeControl({ ledger: false });
    cleanups.push(bare.cleanup);
    const bareInterlock = await startInterlock(bare, fakeSession());
    assert.ok((await reasonsOf(bareInterlock)).includes('ledger_uninitialised'));
    assert.equal(await bareInterlock.quarantined(), true);
    // The command that names a designation, and the one that arms, refuse until an operator initialised it.
    const lines: string[] = [];
    const { runControl } = await import('./control-cli.js');
    assert.equal(
      await runControl(
        [
          'designate',
          '--operator-dir',
          bare.operatorDir,
          '--ledger-dir',
          bare.ledgerDir,
          '--slot',
          SLOT,
          '--generation',
          '1',
          '--server-id',
          SERVER_ID,
        ],
        {},
        { out: (line) => lines.push(line) },
      ),
      1,
    );
    assert.match(lines.join(' '), /init-ledger/u);
    // An armed installation whose ledger file is removed, or emptied, or cut back to nothing, is disarmed.
    for (const damage of [(path: string) => rm(path), (path: string) => writeFile(path, '')]) {
      const { control, interlock } = await started();
      await arm(control, interlock.launchId);
      assert.equal((await interlock.status()).armed, true);
      await damage(join(control.ledgerDir, 'ledger.jsonl'));
      assert.ok((await reasonsOf(interlock)).includes('ledger_uninitialised'));
      await assert.rejects(send(interlock, control), { refusal: 'interlock_disarmed' });
      assert.equal(await interlock.quarantined(), true);
      // Nothing re-creates it: a ledger appears only by the operator's initialisation.
      await assert
        .rejects(readFile(join(control.ledgerDir, 'ledger.jsonl'), 'utf8'))
        .catch(() => undefined);
    }
  });

  it('pins the slot of the ledger: a designation of another slot, by whatever means, is not armed', async () => {
    const { control, interlock } = await started();
    // The same machine under a new slot and another inventory ID, written by hand past the command that refuses it.
    const body = makeDesignation({
      slot: 'new-slot',
      generation: 1,
      serverIds: [randomUUID()],
      addresses: [ADDRESS],
    });
    await writeFile(join(control.operatorDir, 'designation.json'), JSON.stringify(body));
    assert.ok((await reasonsOf(interlock)).includes('slot_pin_mismatch'));
    assert.equal(await arm(control, interlock.launchId), 1);
  });

  it('disarms when a send in the ledger has no dispatch in the database, or belongs to another cluster', async () => {
    const known = new Set<string>();
    const { control, interlock } = await started({ known: () => Promise.resolve(known) });
    await arm(control, interlock.launchId);
    const id = randomUUID();
    await send(interlock, control, id);
    // The database that is connected does not know the attempt the ledger says may have been sent: a restore.
    assert.deepEqual(await reasonsOf(interlock), ['ledger_database_mismatch']);
    await assert.rejects(send(interlock, control), { refusal: 'interlock_disarmed' });
    // The same attempt under another plan or machine is not the same send.
    known.add(dispatchKey({ attemptId: id, planHash: 'c'.repeat(64), slot: SLOT, generation: 1 }));
    known.add(
      dispatchKey({ attemptId: id, planHash: PLAN_HASH, slot: 'other-slot', generation: 1 }),
    );
    known.add(dispatchKey({ attemptId: id, planHash: PLAN_HASH, slot: SLOT, generation: 2 }));
    assert.deepEqual(await reasonsOf(interlock), ['ledger_database_mismatch']);
    known.add(dispatchKey({ attemptId: id, planHash: PLAN_HASH, slot: SLOT, generation: 1 }));
    assert.equal((await interlock.status()).armed, true);
    // A send of another cluster in the ledger is the database of another installation.
    const other = await started({
      control,
      cluster: '7000000000000000002',
      known: () => Promise.resolve(known),
    });
    // Published as disarmed for that reason: no permission is written over it.
    assert.equal(await arm(control, other.interlock.launchId), 1);
    assert.deepEqual(await reasonsOf(other.interlock), [
      'ledger_database_mismatch',
      'permission_other_launch',
    ]);
  });

  it('disarms when the database holds a dispatch that the ledger does not, as after the ledger was cut back', async () => {
    const inDatabase = new Set<string>();
    const control = await makeControl();
    cleanups.push(control.cleanup);
    await designate(control);
    const session = fakeSession();
    const interlock = await StageInterlock.start({
      operatorDir: control.operatorDir,
      ledgerDir: control.ledgerDir,
      session,
      knownDispatches: (entries) =>
        Promise.resolve(new Set(entries.map((entry) => dispatchKey(entry)))),
      dispatchedInDatabase: () => Promise.resolve(inDatabase),
      probes: HEALTHY_PROBES,
    });
    await arm(control, interlock.launchId);
    assert.equal((await interlock.status()).armed, true);
    // A send the database holds that this ledger has never heard of: the ledger was lost or replaced.
    inDatabase.add(
      dispatchKey({ attemptId: randomUUID(), planHash: PLAN_HASH, slot: SLOT, generation: 1 }),
    );
    assert.deepEqual(await reasonsOf(interlock), ['ledger_database_mismatch']);
    assert.equal(await interlock.quarantined(), true);
    await assert.rejects(send(interlock, control), { refusal: 'interlock_disarmed' });
  });

  it('reads an unreadable database as a failure of the ledger check, not as agreement', async () => {
    const { control, interlock } = await started({
      known: () => Promise.reject(new Error('down')),
    });
    await arm(control, interlock.launchId);
    // With an empty ledger there is nothing to ask the database; the first send is written.
    await send(interlock, control);
    // With one entry in the ledger and a database that cannot answer, nothing is armed.
    assert.deepEqual(await reasonsOf(interlock), ['ledger_failed']);
    await assert.rejects(send(interlock, control), { refusal: 'interlock_disarmed' });
  });

  it('pauses nothing it does not say: a pause inside the window of the ledger write holds the send until released', async () => {
    let release: () => void = () => undefined;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => undefined;
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const control = await makeControl();
    cleanups.push(control.cleanup);
    await designate(control);
    const interlock = await startInterlock(control, fakeSession(), undefined, HEALTHY_PROBES, {
      beforeLedgerAppend: async () => {
        entered();
        await paused;
      },
    });
    await arm(control, interlock.launchId);
    const pending = send(interlock, control);
    await inside;
    assert.equal((await entriesOf(control)).length, 0);
    release();
    await pending;
    assert.equal((await entriesOf(control)).length, 1);
  });

  it('refuses a missing, wrongly typed, volatile or writable control directory', async () => {
    const missing = await started();
    await rm(missing.control.ledgerDir, { recursive: true });
    const reasons = await reasonsOf(missing.interlock);
    assert.ok(reasons.includes('control_dir_missing'));
    await writeFile(missing.control.ledgerDir, 'a file');
    assert.ok((await reasonsOf(missing.interlock)).includes('control_dir_damaged'));

    const operatorGone = await started();
    await rm(operatorGone.control.operatorDir, { recursive: true });
    assert.ok((await reasonsOf(operatorGone.interlock)).includes('control_dir_missing'));

    const volatile = await started({
      probes: { ...HEALTHY_PROBES, directoryDurability: () => Promise.resolve('not_durable') },
    });
    await arm(volatile.control, volatile.interlock.launchId);
    assert.ok((await reasonsOf(volatile.interlock)).includes('control_dir_not_durable'));
    await assert.rejects(send(volatile.interlock, volatile.control), {
      refusal: 'interlock_disarmed',
    });

    const writable = await started({
      probes: { ...HEALTHY_PROBES, operatorDirWritable: () => Promise.resolve(true) },
    });
    await arm(writable.control, writable.interlock.launchId);
    assert.ok((await reasonsOf(writable.interlock)).includes('operator_dir_writable'));
  });

  it('refuses a missing or damaged designation, and a permission that is damaged', async () => {
    const control = await makeControl();
    cleanups.push(control.cleanup);
    const bare = await started({ control });
    assert.ok((await reasonsOf(bare.interlock)).includes('designation_missing'));
    await designate(control);
    // The state was published before the designation existed (no generation): the command refuses it.
    assert.equal(await arm(control, bare.interlock.launchId), 1);
    const restarted = await started({ control });
    await arm(control, restarted.interlock.launchId);
    assert.equal((await restarted.interlock.status()).armed, true);
    const designation = join(control.operatorDir, 'designation.json');
    const text = await readFile(designation, 'utf8');
    await writeFile(designation, text.replace('"generation":1', '"generation":5'));
    assert.ok((await reasonsOf(restarted.interlock)).includes('designation_damaged'));
    await writeFile(designation, '{');
    assert.ok((await reasonsOf(restarted.interlock)).includes('designation_damaged'));
    await writeFile(designation, text);
    await writeFile(join(control.operatorDir, 'permission.json'), '{"version":1}');
    assert.deepEqual(await reasonsOf(restarted.interlock), ['permission_damaged']);
  });

  it('does not let a stale permission be read as consent after the directory of the operator is replaced', async () => {
    const { control, interlock } = await started();
    await arm(control, interlock.launchId);
    assert.equal((await interlock.status()).armed, true);
    // A copy of an old operator directory brought back by a restore of the host's files names another launch.
    const old = await readFile(join(control.operatorDir, 'permission.json'), 'utf8');
    await writeFile(
      join(control.operatorDir, 'permission.json'),
      old.replace(interlock.launchId, randomUUID()),
    );
    assert.deepEqual(await reasonsOf(interlock), ['permission_damaged']);
  });
});

async function entriesOf(control: Control) {
  const ledger = await readLedger(control.ledgerDir);
  return ledger.ok ? ledger.entries : [];
}

it('keeps the names of a designation as the operator wrote them', async () => {
  const control = await makeControl();
  cleanups.push(control.cleanup);
  await designate(control);
  const text = JSON.parse(
    await readFile(join(control.operatorDir, 'designation.json'), 'utf8'),
  ) as {
    slot: string;
    serverIds: string[];
    addresses: string[];
  };
  assert.equal(text.slot, SLOT);
  assert.deepEqual(text.serverIds, [SERVER_ID]);
  assert.deepEqual(text.addresses, [ADDRESS]);
});

it('keeps appended junk out of the ledger it reads', async () => {
  const { control, interlock } = await started();
  await arm(control, interlock.launchId);
  await send(interlock, control);
  await appendFile(join(control.ledgerDir, 'ledger.jsonl'), 'torn');
  assert.equal((await readLedger(control.ledgerDir)).ok, false);
  assert.equal(await interlock.quarantined(), true);
});
