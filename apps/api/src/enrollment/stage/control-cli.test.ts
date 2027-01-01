import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, it } from 'node:test';

import { runControl, type ControlDeps } from './control-cli.js';
import {
  arm,
  designate,
  fakeSession,
  initLedger,
  makeControl,
  SERVER_ID,
  SLOT,
  startInterlock,
} from './stage-fixtures.js';

const cleanups: (() => Promise<void>)[] = [];
after(async () => {
  for (const cleanup of cleanups) await cleanup();
});

async function run(
  argv: string[],
  env: Record<string, string | undefined> = {},
  deps: ControlDeps = {},
): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const code = await runControl(argv, env, { out: (line) => lines.push(line) }, deps);
  return { code, text: lines.join('\n') };
}

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

it('refuses misuse with its own code and writes nothing', async () => {
  const control = await makeControl();
  cleanups.push(control.cleanup);
  assert.equal((await run([])).code, 2);
  assert.equal((await run(['arm'])).code, 2);
  assert.equal((await run(['frobnicate', '--operator-dir', control.operatorDir])).code, 2);
  assert.equal((await run(['arm', '--operator-dir'])).code, 2);
  assert.equal((await run(['arm', '--operator-dir', control.operatorDir])).code, 2);
  assert.equal(await exists(join(control.operatorDir, 'permission.json')), false);
});

it('initialises the ledger once, and never replaces one that is there', async () => {
  const control = await makeControl({ ledger: false });
  cleanups.push(control.cleanup);
  const args = ['init-ledger', '--ledger-dir', control.ledgerDir, '--slot', SLOT];
  assert.equal(
    (await run(['init-ledger', '--ledger-dir', control.ledgerDir, '--slot', 'Bad Slot'])).code,
    2,
  );
  assert.equal(await exists(join(control.ledgerDir, 'ledger.jsonl')), false);
  assert.equal((await run(args)).code, 0);
  const first = await readFile(join(control.ledgerDir, 'ledger.jsonl'), 'utf8');
  const again = await run(args);
  assert.equal(again.code, 1);
  assert.match(again.text, /never replaced/u);
  assert.equal(
    (await run(['init-ledger', '--ledger-dir', control.ledgerDir, '--slot', 'other'])).code,
    1,
  );
  assert.equal(await readFile(join(control.ledgerDir, 'ledger.jsonl'), 'utf8'), first);
});

it('designates only a well-formed target on an initialised ledger, and only its pinned slot', async () => {
  const control = await makeControl({ ledger: false });
  cleanups.push(control.cleanup);
  const base = [
    'designate',
    '--operator-dir',
    control.operatorDir,
    '--ledger-dir',
    control.ledgerDir,
  ];
  const good = [...base, '--slot', SLOT, '--generation', '2', '--server-id', SERVER_ID];
  // Without an initialised ledger nothing is designated.
  assert.equal((await run(good)).code, 1);
  assert.equal(await initLedger(control), 0);
  for (const bad of [
    [...base, '--slot', 'Bad Slot', '--generation', '1', '--server-id', SERVER_ID],
    [...base, '--slot', SLOT, '--generation', '0', '--server-id', SERVER_ID],
    [...base, '--slot', SLOT, '--generation', 'x', '--server-id', SERVER_ID],
    [...base, '--slot', SLOT, '--generation', '1'],
    [...base, '--slot', SLOT, '--generation', '1', '--server-id', 'nope'],
  ]) {
    assert.equal((await run(bad)).code, 1, bad.join(' '));
  }
  // The same machine under a new slot and another inventory ID is not a new right: the slot is pinned.
  const other = await run([
    ...base,
    '--slot',
    'new-slot',
    '--generation',
    '1',
    '--server-id',
    randomUUID(),
  ]);
  assert.equal(other.code, 1);
  assert.match(other.text, /pinned/u);
  assert.equal(await exists(join(control.operatorDir, 'designation.json')), false);
  const ok = await run(
    ['designate', '--slot', SLOT, '--generation', '2', '--server-id', SERVER_ID],
    {
      SW_ENROLLMENT_OPERATOR_DIR: control.operatorDir,
      SW_ENROLLMENT_LEDGER_DIR: control.ledgerDir,
    },
  );
  assert.equal(ok.code, 0);
  assert.match(
    await readFile(join(control.operatorDir, 'designation.json'), 'utf8'),
    /"generation":2/u,
  );
});

it('arms only the launch the application published, and only once the designation matches it', async () => {
  const control = await makeControl();
  cleanups.push(control.cleanup);
  const args = (launch: string) => [
    'arm',
    '--operator-dir',
    control.operatorDir,
    '--ledger-dir',
    control.ledgerDir,
    '--launch',
    launch,
  ];
  // Nothing was published yet.
  assert.equal((await run(args(randomUUID()))).code, 1);
  await designate(control);
  const interlock = await startInterlock(control, fakeSession());
  assert.equal((await run(args(randomUUID()))).code, 1);
  assert.equal(await exists(join(control.operatorDir, 'permission.json')), false);
  const armed = await run(args(interlock.launchId));
  assert.equal(armed.code, 0);
  assert.match(armed.text, /next start needs a new permission/u);
  const text = await readFile(join(control.operatorDir, 'permission.json'), 'utf8');
  assert.ok(text.includes(interlock.launchId));
  assert.ok(text.includes('designationDigest'));
  // The generation moved on after the application started: the command refuses to name it.
  await designate(control, 2);
  assert.equal((await run(args(interlock.launchId))).code, 1);
});

it('does not arm over a reason a permission does not cure: a ledger that disagrees, a damaged ledger, a lost session', async () => {
  const cases: {
    name: string;
    expect: RegExp;
    prepare: (control: Awaited<ReturnType<typeof makeControl>>) => Promise<{
      known?: Parameters<typeof startInterlock>[2];
      session?: ReturnType<typeof fakeSession>;
    }>;
    after?: (control: Awaited<ReturnType<typeof makeControl>>) => Promise<void>;
  }[] = [
    {
      name: 'a send of the ledger the database does not hold',
      expect: /ledger_database_mismatch/u,
      prepare: () => Promise.resolve({ known: () => Promise.resolve(new Set<string>()) }),
    },
    {
      name: 'a damaged ledger',
      expect: /ledger_damaged/u,
      prepare: () => Promise.resolve({}),
      after: (control) => writeFile(join(control.ledgerDir, 'ledger.jsonl'), 'torn'),
    },
    {
      name: 'a ledger nobody initialised',
      expect: /ledger_uninitialised/u,
      prepare: () => Promise.resolve({}),
      after: (control) => writeFile(join(control.ledgerDir, 'ledger.jsonl'), ''),
    },
  ];
  for (const scenario of cases) {
    const control = await makeControl();
    cleanups.push(control.cleanup);
    await designate(control);
    const prepared = await scenario.prepare(control);
    const session = prepared.session ?? fakeSession();
    const interlock = await startInterlock(control, session, prepared.known);
    if (scenario.name.startsWith('a send')) {
      // The ledger holds a send of an attempt the connected database has never heard of.
      const ledgerPath = join(control.ledgerDir, 'ledger.jsonl');
      const text = await readFile(ledgerPath, 'utf8');
      const header = JSON.parse(text.trim()) as { h: string };
      const entry = {
        v: 1,
        seq: 2,
        prev: header.h,
        kind: 'possible_send',
        launchId: randomUUID(),
        generation: 1,
        clusterId: session.clusterId,
        slot: SLOT,
        attemptId: randomUUID(),
        planHash: 'a'.repeat(64),
        at: '2027-01-01T00:00:00.000Z',
      };
      const { createHash } = await import('node:crypto');
      const { canonicalJson } = await import('@swellwright/conventions');
      const h = createHash('sha256').update(canonicalJson(entry)).digest('hex');
      await writeFile(ledgerPath, `${text}${JSON.stringify({ ...entry, h })}\n`);
    }
    await scenario.after?.(control);
    await interlock.publish();
    const result = await run([
      'arm',
      '--operator-dir',
      control.operatorDir,
      '--ledger-dir',
      control.ledgerDir,
      '--launch',
      interlock.launchId,
    ]);
    assert.equal(result.code, 1, scenario.name);
    assert.match(result.text, scenario.expect, scenario.name);
    assert.equal(await exists(join(control.operatorDir, 'permission.json')), false, scenario.name);
  }
});

it('shows the launch and whether a permission names it', async () => {
  const control = await makeControl();
  cleanups.push(control.cleanup);
  await designate(control);
  const interlock = await startInterlock(control, fakeSession());
  const status = () =>
    run(['status', '--operator-dir', control.operatorDir, '--ledger-dir', control.ledgerDir]);
  const before = await status();
  assert.equal(before.code, 0);
  assert.ok(before.text.includes(interlock.launchId));
  assert.match(before.text, /permission: permission_absent/u);
  assert.equal(await arm(control, interlock.launchId), 0);
  assert.match((await status()).text, /permission: names this launch/u);
});

it('disarms by removing the permission first and then waiting for the transaction that issues, and says when it could not', async () => {
  const control = await makeControl();
  cleanups.push(control.cleanup);
  await designate(control);
  const interlock = await startInterlock(control, fakeSession());
  assert.equal(await arm(control, interlock.launchId), 0);
  const url = 'postgres://disarm.example.invalid/none';
  const seen: boolean[] = [];
  const barrier =
    (
      verdict: 'confirmed' | 'unreachable' | 'timeout',
    ): NonNullable<ControlDeps['confirmBarrier']> =>
    async (given) => {
      assert.equal(given, url);
      // By the time the barrier is asked, the permission is already gone, and the application can see that.
      seen.push(await exists(join(control.operatorDir, 'permission.json')));
      assert.equal((await interlock.status()).armed, false);
      return verdict;
    };
  const args = ['disarm', '--operator-dir', control.operatorDir];
  const confirmed = await run(
    args,
    { SW_DATABASE_URL: url },
    { confirmBarrier: barrier('confirmed') },
  );
  assert.equal(confirmed.code, 0);
  assert.deepEqual(seen, [false]);
  // Repeatable, and an absent permission is still waited for.
  assert.equal(
    (await run(args, { SW_DATABASE_URL: url }, { confirmBarrier: barrier('confirmed') })).code,
    0,
  );
  for (const verdict of ['timeout', 'unreachable'] as const) {
    const result = await run(args, { SW_DATABASE_URL: url }, { confirmBarrier: barrier(verdict) });
    assert.equal(result.code, 3, verdict);
    assert.match(result.text, /NOT confirmed/u);
  }
  // Without a database to ask there is no confirmation.
  assert.equal((await run(args, {}, { confirmBarrier: barrier('confirmed') })).code, 3);
});

it('says only that the directory could not be used, never a path, when it cannot', async () => {
  const control = await makeControl();
  cleanups.push(control.cleanup);
  const result = await run(
    ['disarm', '--operator-dir', join(randomUUID(), 'missing', 'dir')],
    { SW_DATABASE_URL: 'postgres://x.example.invalid/none' },
    { confirmBarrier: () => Promise.resolve('confirmed') },
  );
  assert.equal(result.code, 0);
  const bad = await run([
    'designate',
    '--operator-dir',
    join('/', randomUUID(), 'missing'),
    '--ledger-dir',
    control.ledgerDir,
    '--slot',
    SLOT,
    '--generation',
    '1',
    '--server-id',
    SERVER_ID,
  ]);
  assert.equal(bad.code, 1);
  assert.doesNotMatch(bad.text, /missing/u);
});
