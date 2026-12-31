// The first-enrollment probe (ADR 0060) against a REAL sshd and a real `/bin/sh`. Skipped unless the environment names a
// server: see integration-env.ts. What the in-process test server cannot show is shown here: that the fixed script parses
// under the shell of the distribution (dash on Ubuntu), that every tool it calls answers in a form the reader accepts,
// that the answer is a report and not `unreadable`, and that the look writes nothing to the server.
//
// What this does NOT prove (the fixture logs in by key, as a user who is not root, on Ubuntu 26.04): the password
// login of `root` on Ubuntu 24.04 through PAM, and the facts only root can read. Those need the disposable server of the
// owner and are reported as not covered.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';

import { SshConnection } from './connection.js';
import {
  ENROLLMENT_PROBE_MAX_OUTPUT_BYTES,
  ENROLLMENT_PROBE_SCRIPT,
  evaluatePreflight,
  parseProbeOutput,
  PREFLIGHT_CHECK_IDS,
  runEnrollmentPreflight,
} from './enrollment-preflight.js';
import { INTEGRATION_SKIP, integrationTarget, integrationConfig } from './integration-env.js';
import { shellQuote } from './shell.js';
import type { SshTarget } from './types.js';

/** Where a look that wrote something would leave a trace: configuration, programs, state, caches and the homes. */
const WATCHED = [
  '/etc',
  '/usr',
  '/opt',
  '/srv',
  '/home',
  '/root',
  '/var/lib',
  '/var/cache',
  '/var/spool',
];

describe('the enrollment probe against a real sshd', { skip: INTEGRATION_SKIP }, () => {
  let target: SshTarget;
  let connection: SshConnection;
  const marker = `/tmp/sw-test-probe-marker-${randomBytes(6).toString('hex')}`;

  before(async () => {
    const config = integrationConfig();
    assert.ok(config);
    target = await integrationTarget(config);
    connection = await SshConnection.connect(target);
  });
  after(async () => {
    await connection.exec(`rm -f ${shellQuote(marker)}`);
    connection.close();
  });

  it('is read as a report, with all its checks once each, and the look writes nothing', async () => {
    await connection.exec(`touch ${shellQuote(marker)}`);
    // The clock of the file system has a granularity: the look starts after it.
    await connection.exec('sleep 2');
    const run = await runEnrollmentPreflight(connection, { timeoutMs: 60_000 });
    if (run.kind !== 'read') assert.fail(`the answer was not a report: ${JSON.stringify(run)}`);
    const ids = run.reading.checks.map((check) => check.id);
    assert.deepEqual([...ids].sort(), [...PREFLIGHT_CHECK_IDS].sort(), 'every check exactly once');
    assert.equal(run.reading.os?.id, 'ubuntu');
    // A tool of the script that answers in a form the reader does not accept would make a check `unchecked` with the
    // code of an unreadable fact; the checks that need no privilege must be readable.
    for (const id of [
      'systemd',
      'os',
      'package_manager',
      'architecture',
      'memory',
      'disk',
    ] as const) {
      const check = run.reading.checks.find((entry) => entry.id === id);
      assert.notEqual(check?.status, 'unchecked', `${id}: ${check?.code ?? 'missing'}`);
    }
    const unchecked = run.reading.checks
      .filter((entry) => entry.status === 'unchecked')
      .map((entry) => `${entry.id}:${entry.code}`);
    // The fixture is a container (no systemd: no timedatectl answer, no unit states) and the user is not root (the home of
    // root cannot be entered: the rc files of SSH are not known). These are the ONLY checks allowed to be unchecked here,
    // each for that reason; any other one is a tool answering in a form the reader does not accept.
    assert.deepEqual(
      unchecked,
      [
        'time_sync:not_readable',
        'docker:not_readable',
        'existing_services:not_readable',
        'login_hooks:not_readable',
      ],
      'only what a container without systemd and a user who is not root cannot show',
    );
    // No file anywhere that matters is newer than the marker (the look has just run). Errors for what the user may not
    // read are expected and not the point.
    // The other integration files run beside this one on the same server and write their own directories (the steps
    // under /var/lib/swellwright-test, the copies under ~/.swellwright): those are theirs, not the look's.
    const changed = await connection.exec(
      `find ${WATCHED.join(' ')} -xdev -newer ${shellQuote(marker)} 2>/dev/null | grep -v -e '^/var/lib/swellwright-test' -e '/\\.swellwright' | head -n 20`,
    );
    assert.equal(changed.stdout.trim(), '', `the look wrote: ${changed.stdout}`);
  });

  it('ends a command that prints without end at the output cap of the probe', async () => {
    // Not the probe itself: the same bound the probe runs under, on a command that never stops printing.
    const flood = await connection.exec('yes', {
      timeoutMs: 30_000,
      maxOutputBytes: ENROLLMENT_PROBE_MAX_OUTPUT_BYTES,
      stopAtOutputCap: true,
    });
    assert.ok(flood.stdoutTruncated || flood.stderrTruncated);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // The script under the real tools of the server, with stubs only where the real thing cannot be arranged. A stub is
  // made to refuse what the real tool refuses: a stub that accepts anything hides exactly the defect this is for.

  /** A fresh temporary directory on the server, with a `bin` in it; `body` gets its name in `$d`; removed at the end. */
  const inTemp = async (body: string): Promise<string> => {
    const result = await connection.exec(
      `d=$(mktemp -d /tmp/sw-test-probe-XXXXXX) && mkdir "$d/bin" && { ${body}\n}; r=$?; chmod -R u+rwx "$d" 2>/dev/null; rm -rf "$d"; exit $r`,
      { timeoutMs: 90_000 },
    );
    return result.stdout;
  };
  const stub = (name: string, content: string): string =>
    `printf '%s' ${shellQuote(content)} > "$d/bin/${name}" && chmod 755 "$d/bin/${name}"`;

  /** psmisc 23.7 (Ubuntu 24.04): `--` is not an option it knows; it prints its usage and exits 1, as when nothing holds. */
  const FUSER_23_7 = `#!/bin/sh
for a in "$@"; do
  case $a in
    --)
      echo 'Usage: fuser [-fIMuvw] [-a|-s|-c] [-4|-6] [-n SPACE]' >&2
      echo '             [-k [-i] [-SIGNAL]] NAME...' >&2
      exit 1 ;;
  esac
done
if [ -n "$SW_STUB_HELD" ]; then echo "$1:" >&2; echo ' 4242'; exit 0; fi
exit 1
`;

  const functionOf = (name: string): string => {
    const found = new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}$`, 'mu').exec(
      ENROLLMENT_PROBE_SCRIPT,
    );
    assert.ok(found, `the script has no ${name}()`);
    return found[0];
  };
  const oneLiner = (name: string): string => {
    const found = new RegExp(`^${name}\\(\\) \\{.*\\}$`, 'mu').exec(ENROLLMENT_PROBE_SCRIPT);
    assert.ok(found, `the script has no ${name}()`);
    return found[0];
  };
  const factsOf = (output: string) => {
    const parsed = parseProbeOutput(output, { exitCode: 0 });
    assert.ok(parsed.ok, `not an answer: ${output.slice(0, 300)}`);
    return parsed.facts;
  };

  it('asks psmisc 23.7 for a lock the way it accepts: no `--`, so the answer is "no" or "yes", never "unknown"', async () => {
    const run = (held: boolean): Promise<string> =>
      inTemp(
        [
          stub('fuser', FUSER_23_7),
          ': > "$d/lock"',
          functionOf('held'),
          // The stub refuses `--` as the real one does: the check is the test of the mimic itself.
          'PATH="$d/bin:$PATH"; fuser -- "$d/lock" >/dev/null 2>&1; echo "refuses--=$?"',
          `${held ? 'SW_STUB_HELD=1; export SW_STUB_HELD; ' : ''}echo "held=$(held "$d/lock")"`,
        ].join('\n'),
      );
    const free = await run(false);
    assert.match(free, /refuses--=1/u);
    assert.match(free, /held=no$/mu, free);
    assert.match(await run(true), /held=yes$/mu);
  });

  it('reads the lock of the installer and of apt with the same tool usage, in the whole script', async () => {
    // The whole script with the strict stub in front of the real tools: the two facts that call it must not be unknown.
    const out = await inTemp(
      [
        stub('fuser', FUSER_23_7),
        `PATH="$d/bin:$PATH"; export PATH`,
        `sh -c ${shellQuote(ENROLLMENT_PROBE_SCRIPT)}`,
      ].join('\n'),
    );
    const facts = factsOf(out);
    assert.notEqual(facts.get('apt_busy')?.[0], 'unknown', 'fuser was called the wrong way');
    assert.equal(facts.get('apt_busy')?.[0], 'no');
    const reading = evaluatePreflight(facts, { epochMs: Date.now() });
    const state = reading.checks.find((entry) => entry.id === 'package_state');
    assert.notEqual(state?.status, 'unchecked', JSON.stringify(state));
  });

  it('does not let a variable of the login reach curl: no SSLKEYLOGFILE, and curl is told -q', async () => {
    const out = await inTemp(
      [
        stub(
          'curl',
          `#!/bin/sh\nprintf '%s|%s\\n' "$1" "\${SSLKEYLOGFILE-unset}" >> "$SW_STUB_LOG"\nprintf 200\n`,
        ),
        `PATH="$d/bin:$PATH"; SSLKEYLOGFILE=/tmp/sw-test-keys-must-not-be-written; SW_STUB_LOG="$d/log"`,
        'export PATH SSLKEYLOGFILE SW_STUB_LOG',
        `sh -c ${shellQuote(ENROLLMENT_PROBE_SCRIPT)} >/dev/null`,
        'echo ---; cat "$d/log"',
      ].join('\n'),
    );
    const lines = out.split('---\n')[1]?.trim().split('\n') ?? [];
    assert.ok(lines.length >= 2, `curl was not called: ${out.slice(-200)}`);
    for (const line of lines) assert.equal(line, '-q|unset', line);
  });

  it('takes the stock .bashrc of Ubuntu root from either pristine copy, and a changed one for changed', async () => {
    const fragment =
      /^b=stock\nif \[ -n "\$hd" \] && \[ -e "\$hd\/\.bashrc" \]; then\n[\s\S]*?\nfi\n/mu.exec(
        ENROLLMENT_PROBE_SCRIPT,
      );
    assert.ok(fragment, 'the script has no .bashrc comparison');
    const answer = async (setup: string): Promise<string> =>
      (
        await inTemp(
          ['hd="$d/home"; mkdir "$hd"', setup, fragment[0], 'echo "bashrc=$b"'].join('\n'),
        )
      ).trim();
    // Both references exist on Ubuntu and differ; a server that has only one of them is not what is being asked here.
    const both = await connection.exec(
      'cmp -s /etc/skel/.bashrc /usr/share/base-files/dot.bashrc; echo $?; [ -r /etc/skel/.bashrc ] && [ -r /usr/share/base-files/dot.bashrc ]; echo $?',
    );
    assert.equal(
      both.stdout.trim().split('\n').join(','),
      '1,0',
      'the fixture has both, and they differ',
    );
    assert.equal(await answer('cp /etc/skel/.bashrc "$hd/.bashrc"'), 'bashrc=stock');
    assert.equal(await answer('cp /usr/share/base-files/dot.bashrc "$hd/.bashrc"'), 'bashrc=stock');
    assert.equal(
      await answer(
        'cp /usr/share/base-files/dot.bashrc "$hd/.bashrc"; echo "alias ls=true" >> "$hd/.bashrc"',
      ),
      'bashrc=changed',
    );
    assert.equal(await answer(': > "$hd/.bashrc"'), 'bashrc=changed');
    assert.equal(
      await answer('rm -f "$hd/.bashrc"'),
      'bashrc=stock',
      'no .bashrc at all runs nothing',
    );
    // A file that cannot be read is neither the one nor the other.
    assert.equal(
      await answer('cp /etc/skel/.bashrc "$hd/.bashrc"; chmod 000 "$hd/.bashrc"'),
      'bashrc=unknown',
    );
  });

  it('says "unknown", not "no", when the rc files of ssh could not be looked at', async () => {
    const fragment =
      /^if \[ -n "\$hd" \] && \[ -d "\$hd" \]; then\n {2}rcs=no\n[\s\S]*?\nfi\n/mu.exec(
        ENROLLMENT_PROBE_SCRIPT,
      );
    assert.ok(fragment, 'the script has no sshrc check');
    const answer = async (setup: string): Promise<string> =>
      (
        await inTemp(
          [
            oneLiner('f'),
            'hd="$d/home"; mkdir "$hd"',
            setup,
            'LC_ALL=C; export LC_ALL',
            fragment[0],
          ].join('\n'),
        )
      ).trim();
    assert.equal(await answer(':'), 'F sshrc no');
    assert.equal(await answer('mkdir "$hd/.ssh"; : > "$hd/.ssh/rc"'), 'F sshrc yes');
    assert.equal(await answer('mkdir "$hd/.ssh"; ln -s /nowhere "$hd/.ssh/rc"'), 'F sshrc yes');
    // The directory exists but may not be entered: whether `rc` is in it is not known.
    assert.equal(
      await answer('mkdir "$hd/.ssh"; : > "$hd/.ssh/rc"; chmod 000 "$hd/.ssh"'),
      'F sshrc unknown',
    );
    assert.equal(await answer('mkdir "$hd/.ssh"; chmod 000 "$hd/.ssh"'), 'F sshrc unknown');
  });

  it('names every process that holds a listener, so that docker-proxy cannot hide behind another name', async () => {
    const line = /^ {2}printf '%s\\n' "\$l" \| awk .*$/mu.exec(ENROLLMENT_PROBE_SCRIPT);
    assert.ok(line, 'the script has no listener table');
    const header = 'State Recv-Q Send-Q Local Address:Port Peer Address:Port Process';
    const rows = [
      'LISTEN 0 511 0.0.0.0:80 0.0.0.0:* users:(("nginx",pid=10,fd=6),("docker-proxy",pid=11,fd=7))',
      'LISTEN 0 511 [::]:443 [::]:* users:(("haproxy",pid=12,fd=8))',
      'LISTEN 0 4096 *:62050 *:*',
      'LISTEN 0 128 127.0.0.1:5432 0.0.0.0:* users:(("postgres",pid=13,fd=5))',
      'LISTEN 0 4096 0.0.0.0:8444 0.0.0.0:* users:(("we ird;na",pid=14,fd=9))',
    ];
    const out = await inTemp(
      [`l=${shellQuote([header, ...rows].join('\n'))}`, 'LC_ALL=C; export LC_ALL', line[0]].join(
        '\n',
      ),
    );
    // `ss` of Ubuntu 24.04 prints `users:((\"name\",pid=..,fd=..),(...))`; a name is never lost, and what is not shown (no
    // privilege to see the process) is a name of "-", which is not a component of the node.
    assert.deepEqual(out.trim().split('\n'), [
      'F listen 80 nginx',
      'F listen 80 docker-proxy',
      'F listen 443 haproxy',
      'F listen 62050 -',
      'F listen 8444 we_ird_na',
    ]);
  });

  describe('what a stopped Docker would start (docker_start)', () => {
    /** Runs dstart() with the paths of the server moved under `$R`, and a `systemctl` that shows `ExecStart`. */
    const start = async (setup: string, execStart: string | null): Promise<string> => {
      const text = functionOf('dstart')
        .replaceAll('/etc/docker/daemon.json', '$R/etc/docker/daemon.json')
        .replaceAll('/var/lib/docker', '$R/var/lib/docker');
      assert.equal(text.split('$R/').length > 6, true, 'the paths were moved');
      return (
        await inTemp(
          [
            'R="$d/root"; mkdir -p "$R/etc/docker" "$R/var/lib"; export R',
            stub('systemctl', '#!/bin/sh\n[ -r "$SW_EXEC" ] || exit 1\ncat "$SW_EXEC"\n'),
            execStart === null
              ? 'SW_EXEC="$d/none"'
              : `printf '%s' ${shellQuote(execStart)} > "$d/exec"; SW_EXEC="$d/exec"`,
            'PATH="$d/bin:$PATH"; export PATH SW_EXEC',
            setup,
            text,
            'printf "%s" "$(dstart)"',
          ].join('\n'),
        )
      ).trim();
    };
    const STOCK =
      '{ path=/usr/bin/dockerd ; argv[]=/usr/bin/dockerd -H fd:// --containerd=/run/containerd/containerd.sock ; ignore_errors=no }';
    const container = (name: string, policy: string, extra = ''): string =>
      `mkdir -p "$R/var/lib/docker/containers/${name}" && ${extra} printf '{}' > "$R/var/lib/docker/containers/${name}/config.v2.json" && printf '%s' ${shellQuote(`{"RestartPolicy":{"Name":"${policy}","MaximumRetryCount":0}}`)} > "$R/var/lib/docker/containers/${name}/hostconfig.json"`;

    it('is "safe" only where the store is the standard one and nothing in it restarts by itself', async () => {
      assert.equal(await start(':', STOCK), 'safe', 'no store at all');
      assert.equal(await start(container('a', 'no') + '; ' + container('b', ''), STOCK), 'safe');
    });

    it('is not "safe" for a store that is moved, has a restarting container, or cannot be read', async () => {
      assert.equal(await start(container('a', 'always'), STOCK), 'others');
      assert.equal(await start(container('a', 'on-failure'), STOCK), 'others');
      assert.equal(
        await start('printf \'{"data-root":"/srv/d"}\' > "$R/etc/docker/daemon.json"', STOCK),
        'moved',
      );
      assert.equal(
        await start('printf \'{"graph":"/srv/d"}\' > "$R/etc/docker/daemon.json"', STOCK),
        'moved',
      );
      assert.equal(
        await start(':', STOCK.replace('--containerd', '--data-root=/srv/d --containerd')),
        'moved',
      );
      assert.equal(await start(':', STOCK.replace('-H fd://', '-g /srv/d -H fd://')), 'moved');
      assert.equal(
        await start(
          'mkdir -p /tmp/sw-elsewhere-x; ln -s /tmp/sw-elsewhere-x "$R/var/lib/docker"',
          STOCK,
        ),
        'moved',
      );
      assert.equal(
        await start(':', STOCK + ' $OPTS'),
        'unknown',
        'a variable in the command is not known',
      );
      assert.equal(await start(':', null), 'unknown', 'systemctl could not be asked');
      assert.equal(await start(':', '{ path=/usr/bin/other }'), 'unknown', 'not dockerd');
      assert.equal(
        await start(
          'printf "{" > "$R/etc/docker/daemon.json"; chmod 000 "$R/etc/docker/daemon.json"',
          STOCK,
        ),
        'unknown',
      );
      assert.equal(
        await start(container('a', 'no') + '; chmod 000 "$R/var/lib/docker"', STOCK),
        'unknown',
      );
      assert.equal(
        await start(
          `${container('a', 'no')}; chmod 000 "$R/var/lib/docker/containers/a/hostconfig.json"`,
          STOCK,
        ),
        'unknown',
      );
    });
  });
});
