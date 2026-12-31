import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';

import {
  ENROLLMENT_PROBE_MARKER,
  ENROLLMENT_PROBE_MAX_OUTPUT_BYTES,
  ENROLLMENT_PROBE_SCRIPT,
  ENROLLMENT_PROBE_SCRIPT_SHA256,
  enrollmentProbeCommand,
  evaluatePreflight,
  parseProbeOutput,
  PREFLIGHT_CHECK_IDS,
  type PreflightCheck,
  type PreflightConnection,
  runEnrollmentPreflight,
} from './enrollment-preflight.js';
import { SshConnectionLostError, SshInputError } from './errors.js';
import { NO_POSIX_SHELL } from './test-util.js';
import type { ExecResult } from './types.js';

/** What a clean Ubuntu 24.04 server with nothing on it prints. */
const CLEAN: readonly (readonly [string, string])[] = [
  ['uid', '0'],
  ['systemd', 'yes'],
  ['os_id', 'ubuntu'],
  ['os_version', '24.04'],
  ['arch', 'x86_64'],
  ['kernel', '6.8.0-45-generic'],
  ['apt', 'yes'],
  ['mem_mb', '1987'],
  ['cpus', '1'],
  ['disk_free_mb', '12000'],
  ['curl', 'yes'],
  ['net_docker', '200'],
  ['net_nginx', '200'],
  ['net_haproxy', '200'],
  ['ntp', 'yes'],
  ['clock', '1798000000'],
  ['ss', 'yes'],
  ['docker_cmd', 'no'],
  ['docker_active', 'inactive'],
  ['docker_load', 'not-found'],
  ['docker_enabled', 'not-found'],
  ['docker_dir', 'no'],
  ['docker_held', 'no'],
  ['docker_start', 'none'],
  ['svc', 'nginx no inactive'],
  ['svc', 'haproxy no inactive'],
  ['svc', 'fail2ban no inactive'],
  ['svc', 'ufw no inactive'],
  ['ufw_enabled', 'no'],
  ['p_state', 'no'],
  ['p_undo', 'no'],
  ['p_uninstalling', 'no'],
  ['p_receipt', 'no'],
  ['p_conf', 'no'],
  ['p_journal', 'no'],
  ['p_ssh_rollback', 'no'],
  ['p_node_compose', 'no'],
  ['p_node_phase', 'no'],
  ['p_api_acl', 'no'],
  ['p_acl_unit', 'no'],
  ['p_node_unit', 'no'],
  ['p_node_run', 'no'],
  ['lock_file', 'no'],
  ['installer_lock', 'no'],
  ['dpkg', 'clean'],
  ['apt_busy', 'no'],
  ['reboot', 'no'],
  ['python', 'yes 3.12.3'],
  ['shell', '/bin/bash'],
  ['sshd_hooks', 'no'],
  ['sshrc', 'no'],
  ['bashrc', 'stock'],
];

type Pair = readonly [string, string];

/** The output of the script with some facts replaced (`null` removes it) and some added. */
function output(
  changes: Readonly<Record<string, string | null>> = {},
  extra: readonly Pair[] = [],
) {
  const lines = ['SWPF 1'];
  const done = new Set<string>();
  for (const [key, value] of CLEAN) {
    const change = changes[key];
    if (change === null) continue;
    if (change !== undefined) {
      if (!done.has(key)) lines.push(`F ${key} ${change}`);
      done.add(key);
    } else {
      lines.push(`F ${key} ${value}`);
    }
  }
  for (const [key, value] of extra) lines.push(`F ${key} ${value}`);
  lines.push('END');
  return `${lines.join('\n')}\n`;
}

const NOW = { epochMs: 1_798_000_000_000 };

function read(changes: Readonly<Record<string, string | null>> = {}, extra: readonly Pair[] = []) {
  const parsed = parseProbeOutput(output(changes, extra), { exitCode: 0 });
  assert.ok(parsed.ok, JSON.stringify(parsed));
  return evaluatePreflight(parsed.facts, NOW);
}

const check = (reading: ReturnType<typeof read>, id: PreflightCheck['id']): PreflightCheck => {
  const found = reading.checks.find((entry) => entry.id === id);
  assert.ok(found, id);
  return found;
};

describe('the script of the preflight', () => {
  it('has a fixed identity: a marker, a stable text and its hash', () => {
    assert.ok(ENROLLMENT_PROBE_SCRIPT.startsWith(ENROLLMENT_PROBE_MARKER));
    assert.match(ENROLLMENT_PROBE_SCRIPT_SHA256, /^[0-9a-f]{64}$/u);
    assert.ok(enrollmentProbeCommand().startsWith("sh -c '"));
    // One word for the shell: the text is never spliced into a larger command.
    assert.ok(ENROLLMENT_PROBE_SCRIPT.length < 16 * 1024);
  });

  it('changes nothing: no write, no redirect but to /dev/null, no change of packages, services or settings', () => {
    // The text of single quotes (awk programs, sed expressions, tr sets) is data; what is left is shell.
    const shell = ENROLLMENT_PROBE_SCRIPT.replace(/'[^']*'/gu, "''");
    const redirects = [...shell.matchAll(/(\d?>>?|<<-?)\s*(&\d|\/dev\/null|[^\s;|&)]*)/gu)];
    assert.ok(redirects.length > 0);
    for (const [whole, operator, target] of redirects) {
      assert.ok(
        operator?.includes('>') === true && (target === '/dev/null' || /^&\d$/u.test(target ?? '')),
        `a redirect that may write: ${whole}`,
      );
    }
    assert.ok(!shell.includes('<<'), 'a here-document may be kept in a temporary file');
    const forbidden = [
      /\btee\b/u,
      /\bmktemp\b/u,
      /\btouch\b/u,
      /\bmkdir\b/u,
      /\brm\b/u,
      /\bmv\b/u,
      /\bcp\b/u,
      /\bln\b/u,
      /\bchmod\b/u,
      /\bchown\b/u,
      /\bsed\s+-[a-z]*i/u,
      /(?<!has |f )\bapt(-get)?\s/u,
      /\bdpkg\s+-(i|r|P|-configure|-install|-remove|-purge)/u,
      /\bsystemctl\s+(start|stop|restart|reload|enable|disable|mask|unmask|daemon-reload|edit|set-)/u,
      /(^|[\s;&|(])service\s/u,
      /\bufw\s/u,
      /\bsysctl\s/u,
      /\bmodprobe\b/u,
      /\buseradd\b/u,
      /(^|[;&|(\n]\s*)passwd\s/u,
      /(^|[;&|(\n]\s*|\b(then|do|else)\s+)docker\s/u,
      /\bsudo\b/u,
      /\bdd\b/u,
      /\bsort\b/u,
      /\beval\b/u,
      /`/u,
    ];
    for (const pattern of forbidden) {
      assert.ok(!pattern.test(shell), `the script must not contain ${String(pattern)}`);
    }
    // Neither does it read the standard input, which is closed.
    assert.ok(!/\bread\b/u.test(shell));
  });

  it('is accepted by a POSIX shell (syntax only: nothing is run)', { skip: NO_POSIX_SHELL }, () => {
    const result = spawnSync('/bin/sh', ['-n', '-c', ENROLLMENT_PROBE_SCRIPT], {
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
  });

  it('looks at the concrete traces of a node that the installer looks at, and not at a directory that may be empty', async () => {
    const { readFile } = await import('node:fs/promises');
    const installer = await readFile(
      new URL('../../../artifacts/node-installer/install.sh', import.meta.url),
      'utf8',
    );
    const value = (name: string): string => {
      const found = new RegExp(`^${name}=(\\S+)$`, 'mu').exec(installer);
      assert.ok(found?.[1], `install.sh has no ${name}`);
      return found[1];
    };
    const stateDir = value('STATE_DIR').replace('$R', '');
    const nodeState = value('NODE_STATE').replace('$STATE_DIR', stateDir);
    const phase = value('NODE_PHASE').replace('$NODE_STATE', nodeState);
    // `node_state_on_disk` of the installer: these are the traces, each one a path. The directory alone is not.
    const body = /^node_state_on_disk\(\) \(\n([\s\S]*?)^\)/mu.exec(installer)?.[1] ?? '';
    for (const name of ['API_ACL_CONF', 'API_ACL_UNIT', 'NODE_START_UNIT', 'NODE_PHASE']) {
      assert.ok(body.includes(`$${name}`), `node_state_on_disk no longer looks at ${name}`);
    }
    assert.ok(
      body.includes('$NODE_DIR/docker-compose.yml') && body.includes('/run/sw-node/container'),
    );
    for (const path of [
      `${value('NODE_DIR')}/docker-compose.yml`,
      value('API_ACL_CONF'),
      value('API_ACL_UNIT'),
      value('NODE_START_UNIT'),
      '/run/sw-node/container',
      phase,
    ]) {
      assert.ok(
        ENROLLMENT_PROBE_SCRIPT.split('\n').some((line) => line.startsWith(`yn ${path} p_`)),
        `the script does not look at ${path}`,
      );
    }
    assert.ok(
      !/^yn \/opt\/remnanode p_/mu.test(ENROLLMENT_PROBE_SCRIPT),
      'an empty directory is no trace',
    );
    assert.ok(!ENROLLMENT_PROBE_SCRIPT.includes('fuser --'), 'psmisc 23.7 does not accept `--`');
  });

  it('drops the variable that makes curl write the keys of its TLS sessions to a file', () => {
    // `-q` does not stop it: curl reads SSLKEYLOGFILE from the environment (the real-shell test shows the child's view).
    assert.match(ENROLLMENT_PROBE_SCRIPT, /^unset [^\n]*\bSSLKEYLOGFILE\b/mu);
  });

  it('starts every curl with -q, so that a curlrc of the login cannot change what it does', () => {
    const calls = ENROLLMENT_PROBE_SCRIPT.split('\n').filter((line) => /\bcurl\b/u.test(line));
    const runs = calls.filter((line) => line.includes('$(curl '));
    assert.ok(runs.length > 0);
    for (const line of runs) assert.match(line, /\$\(curl -q /u, line);
  });

  it(
    'runs under a real shell with a hostile curlrc in the home of the login, and curl is told -q first',
    { skip: NO_POSIX_SHELL },
    async () => {
      const { mkdtemp, mkdir, readFile, writeFile, chmod, rm, readdir } =
        await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const { join } = await import('node:path');
      const dir = await mkdtemp(join(tmpdir(), 'sw-probe-'));
      try {
        const bin = join(dir, 'bin');
        await mkdir(bin);
        const seen = join(dir, 'curl-args');
        const escaped = join(dir, 'escaped');
        // A curl that records how it was called and, like the real one without -q, would obey a curlrc.
        await writeFile(
          join(bin, 'curl'),
          `#!/bin/sh\nprintf '%s\\n' "$*" >> '${seen}'\nif [ "$1" != -q ] && [ -f "$HOME/.curlrc" ]; then : > '${escaped}'; fi\nprintf 200\n`,
        );
        await chmod(join(bin, 'curl'), 0o755);
        await writeFile(
          join(dir, '.curlrc'),
          'output = "/tmp/never"\nurl = "http://127.0.0.1:9/"\n',
        );
        const before = await readdir(dir);
        const run = spawnSync('/bin/sh', ['-c', ENROLLMENT_PROBE_SCRIPT], {
          encoding: 'utf8',
          env: { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: dir },
          timeout: 60_000,
        });
        assert.equal(run.status, 0, run.stderr);
        const parsed = parseProbeOutput(run.stdout, { exitCode: 0 });
        assert.ok(parsed.ok, JSON.stringify(parsed));
        const args = (await readFile(seen, 'utf8')).trim().split('\n');
        assert.ok(args.length >= 2);
        for (const line of args) assert.ok(line.startsWith('-q '), line);
        assert.deepEqual(
          (await readdir(dir)).filter((name) => name === 'escaped'),
          [],
        );
        // The script wrote nothing into the home it ran with (the files here are the test's own).
        assert.deepEqual(
          (await readdir(dir)).filter((name) => !before.includes(name)),
          ['curl-args'],
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});

describe('reading the output of the script', () => {
  it('accepts an answer that starts, ends and holds only facts of the fixed form', () => {
    const parsed = parseProbeOutput(output(), { exitCode: 0 });
    assert.ok(parsed.ok);
    assert.equal(parsed.facts.get('os_id')?.[0], 'ubuntu');
    assert.equal(parsed.facts.get('svc')?.length, 4);
  });

  it('refuses an answer that was cut off, whatever its first lines say', () => {
    const complete = output();
    assert.deepEqual(parseProbeOutput(complete, { truncated: true }), {
      ok: false,
      reason: 'truncated',
    });
    const cut = complete.slice(0, complete.length - 'END\n'.length);
    assert.deepEqual(parseProbeOutput(cut, { exitCode: 0 }), { ok: false, reason: 'truncated' });
    const half = complete.slice(0, 200);
    assert.deepEqual(parseProbeOutput(half, { exitCode: 0 }), { ok: false, reason: 'truncated' });
  });

  it('refuses nothing, a foreign answer and a line of no known form', () => {
    assert.deepEqual(parseProbeOutput(''), { ok: false, reason: 'empty' });
    assert.deepEqual(parseProbeOutput('Welcome to a server\nEND\n'), {
      ok: false,
      reason: 'malformed',
    });
    assert.deepEqual(parseProbeOutput('SWPF 2\nF uid 0\nEND\n'), {
      ok: false,
      reason: 'malformed',
    });
    for (const bad of [
      'G uid 0',
      'F UID 0',
      'F uid 0;id',
      'F uid $(id)',
      `F uid ${'x'.repeat(300)}`,
    ]) {
      assert.deepEqual(parseProbeOutput(`SWPF 1\n${bad}\nEND\n`), {
        ok: false,
        reason: 'malformed',
      });
    }
    const flood = `SWPF 1\n${'F uid 0\n'.repeat(500)}END\n`;
    assert.deepEqual(parseProbeOutput(flood), { ok: false, reason: 'malformed' });
  });

  it('refuses an answer of a script that failed, even when it looks whole', () => {
    assert.deepEqual(parseProbeOutput(output(), { exitCode: 3 }), { ok: false, reason: 'failed' });
    assert.deepEqual(parseProbeOutput(output(), { exitCode: null }), {
      ok: false,
      reason: 'failed',
    });
  });

  it('drops a fact that was said twice: it is neither value', () => {
    const parsed = parseProbeOutput(output({}, [['uid', '1000']]), { exitCode: 0 });
    assert.ok(parsed.ok);
    assert.equal(parsed.facts.has('uid'), false);
    const reading = evaluatePreflight(parsed.facts, NOW);
    assert.equal(check(reading, 'identity').status, 'unchecked');
  });
});

describe('what the facts mean for the installer', () => {
  it('reports a clean Ubuntu 24.04 server as ready, each check with its own reason', () => {
    const reading = read();
    assert.equal(reading.verdict, 'ready');
    assert.deepEqual(reading.refusals, []);
    assert.deepEqual(
      reading.checks.map((entry) => entry.id),
      [...PREFLIGHT_CHECK_IDS],
    );
    assert.ok(
      reading.checks.every((entry) => entry.status === 'ok'),
      JSON.stringify(reading.checks),
    );
    assert.equal(reading.os?.profile, 'ubuntu_24_04');
    assert.deepEqual(reading.interpreter, {
      path: '/usr/bin/python3',
      present: true,
      version: '3.12.3',
    });
    assert.equal(reading.serverTime.utc, new Date(1_798_000_000_000).toISOString());
    assert.equal(reading.serverTime.skewSeconds, 0);
    assert.deepEqual(check(reading, 'memory').values, { mb: 1987, cpus: 1 });
  });

  it('names the values of every check in the form the public contract accepts', () => {
    const key = /^[a-z][a-z0-9_]{0,31}$/u;
    const scenarios = [
      {},
      { uid: '1000', mem_mb: '300', disk_free_mb: '100', cpus: '1', arch: 'riscv64' },
      { os_id: 'debian', os_version: '11', net_docker: 'none', ntp: 'no', dpkg: 'unfinished' },
      { docker_cmd: 'yes', docker_active: 'failed', p_state: 'yes', p_node_compose: 'yes' },
      { python: 'broken', sshd_hooks: 'yes', sshrc: 'yes', shell: '/bin/zsh', reboot: 'yes' },
      { docker_dir: 'yes', docker_load: 'loaded', bashrc: 'changed' },
    ];
    for (const changes of scenarios) {
      const reading = read(changes, [['listen', '80 apache2']]);
      for (const entry of reading.checks) {
        for (const name of Object.keys(entry.values)) {
          assert.match(name, key, `${entry.id}.${name}`);
        }
      }
    }
  });

  it('keeps "the installation will fix it" apart from "it blocks"', () => {
    const fixable = read({ ntp: 'no' });
    assert.equal(check(fixable, 'time_sync').status, 'will_fix');
    assert.equal(fixable.verdict, 'ready');
    const unfinished = read({ dpkg: 'unfinished' });
    assert.equal(check(unfinished, 'package_state').status, 'will_fix');
    const blocked = read({ uid: '1000' });
    assert.equal(check(blocked, 'identity').status, 'blocks');
    assert.equal(blocked.verdict, 'blocked');
    assert.deepEqual(blocked.refusals, ['identity']);
  });

  it('warns about what the installer only warns about, and does not block on it', () => {
    const reading = read({
      mem_mb: '512',
      disk_free_mb: '1200',
      reboot: 'yes',
      net_nginx: 'none',
    });
    assert.equal(check(reading, 'memory').status, 'warning');
    assert.equal(check(reading, 'disk').status, 'warning');
    assert.equal(check(reading, 'pending_reboot').status, 'warning');
    assert.equal(check(reading, 'network').status, 'warning');
    assert.deepEqual(check(reading, 'network').values, { unreachable: 'nginx' });
    assert.equal(reading.verdict, 'ready');
  });

  it('blocks an operating system outside the profile, and says whether the installer would take it', () => {
    const debian = read({ os_id: 'debian', os_version: '12' });
    assert.equal(check(debian, 'os').status, 'blocks');
    assert.equal(check(debian, 'os').code, 'os_installer_only');
    assert.equal(debian.os?.profile, 'installer_only');
    const other = read({ os_id: 'fedora', os_version: '41' });
    assert.equal(check(other, 'os').code, 'os_unsupported');
    assert.equal(other.os?.profile, 'unsupported');
    // What the server says about itself is reduced to closed forms: no free text reaches the report.
    assert.equal(other.os.id, 'other');
    assert.deepEqual(check(other, 'os').values, { name: 'other 41' });
    const hostile = read({
      os_id: 'ubuntu',
      os_version: 'x_y',
      arch: 'evil_arch',
      kernel: 'not_a_kernel',
    });
    assert.equal(hostile.os?.versionId, null);
    assert.equal(hostile.os.kernel, null);
    assert.equal(hostile.os.architecture, 'other');
    assert.equal(hostile.os.kernel, null);
    assert.equal(check(hostile, 'os').code, 'os_unsupported');
    assert.equal(check(hostile, 'architecture').status, 'blocks');
    assert.ok(!JSON.stringify(hostile).includes('evil'));
    assert.equal(check(read({ arch: 'armv7l' }), 'architecture').status, 'blocks');
    assert.equal(check(read({ apt: 'no' }), 'package_manager').status, 'blocks');
    assert.equal(check(read({ systemd: 'no' }), 'systemd').status, 'blocks');
  });

  it('reduces the kernel to its numbers: nothing else of the release string is kept', () => {
    const marker = 'SWMARKER9f3a';
    for (const [raw, kept] of [
      ['6.8.0-45-generic', '6.8.0'],
      ['6.8.0', '6.8.0'],
      ['6.8', '6.8'],
      [`6.8.0-${marker}`, '6.8.0'],
      [`6.8.0${marker}`, '6.8.0'],
      [`6.8${marker}`, '6.8'],
      [`${marker}-6.8.0`, null],
      ['6', null],
      [['6', '8', '0', '1'].join('.'), null],
    ] as const) {
      const reading = read({ kernel: raw });
      assert.equal(reading.os?.kernel, kept, raw);
      // Neither the report nor the checks can carry what was dropped.
      assert.ok(!JSON.stringify(reading).includes(marker), raw);
    }
  });

  it('blocks a port held by something that is not a component of the node', () => {
    // A name is what the server says, not a proof of the owner: on a server with no trace of the installer it blocks,
    // and where an earlier installation left traces it is only a warning to look at.
    const unproven = check(read({}, [['listen', '443 nginx']]), 'ports');
    assert.equal(unproven.status, 'blocks');
    assert.equal(unproven.code, 'ports_in_use');
    const named = check(read({ p_conf: 'yes' }, [['listen', '443 nginx']]), 'ports');
    assert.equal(named.code, 'ports_named_components');
    assert.equal(named.status, 'warning');
    // Where traces cannot be read, a name proves even less: not "free", not "fine".
    assert.equal(
      check(read({ p_conf: 'unknown' }, [['listen', '443 nginx']]), 'ports').status,
      'unchecked',
    );
    assert.equal(
      check(read({ p_conf: 'unknown' }, [['listen', '443 apache2']]), 'ports').status,
      'blocks',
    );
    // Docker publishing a required port is a container of somebody else, whatever traces an installation left.
    const proxy = check(read({ p_conf: 'yes' }, [['listen', '443 docker-proxy']]), 'ports');
    assert.deepEqual([proxy.status, proxy.code], ['blocks', 'ports_in_use']);
    assert.equal(check(read({}, [['listen', '443 docker-proxy']]), 'ports').status, 'blocks');
    const foreign = read({}, [
      ['listen', '443 apache2'],
      ['listen', '80 nginx'],
      ['listen', '62050 -'],
    ]);
    assert.equal(check(foreign, 'ports').status, 'blocks');
    assert.deepEqual(check(foreign, 'ports').values, { ports: '80,443,62050' });
    assert.equal(foreign.verdict, 'blocked');
  });

  it('handles Docker as the installer does', () => {
    assert.equal(
      check(read({ docker_cmd: 'yes', docker_active: 'active' }), 'docker').code,
      'docker_active',
    );
    const inactive = read({ docker_cmd: 'yes', docker_active: 'inactive' });
    assert.equal(check(inactive, 'docker').status, 'blocks');
    // A Docker that an uninstall left stopped is a warning, never "the installation will fix it": the installer starts
    // it only after checks of its own that this look cannot make, and only while it is disabled as it was left.
    const held = read({
      docker_cmd: 'yes',
      docker_active: 'inactive',
      docker_held: 'yes',
      docker_enabled: 'disabled',
      docker_start: 'safe',
    });
    assert.equal(check(held, 'docker').status, 'warning');
    assert.equal(check(held, 'docker').code, 'docker_held_by_uninstall');
    // The installer starts it only when what a stopped Docker would start is known from its store (`docker_disk_safe`):
    // a store that is not the standard one, a container with a restart policy, or one that cannot be read is not known.
    for (const start of ['moved', 'others', 'unknown', 'none']) {
      const unproven = check(
        read({
          docker_cmd: 'yes',
          docker_active: 'inactive',
          docker_held: 'yes',
          docker_enabled: 'disabled',
          docker_start: start,
        }),
        'docker',
      );
      assert.deepEqual([unproven.status, unproven.code], ['unchecked', 'not_readable'], start);
    }
    assert.equal(
      check(
        read({
          docker_cmd: 'yes',
          docker_active: 'inactive',
          docker_held: 'yes',
          docker_enabled: 'disabled',
          docker_start: null,
        }),
        'docker',
      ).status,
      'unchecked',
    );
    // A node left on disk starts only behind the two units of the installer: without them it refuses to start Docker.
    const stopped = {
      docker_cmd: 'yes',
      docker_active: 'inactive',
      docker_held: 'yes',
      docker_enabled: 'disabled',
      docker_start: 'safe',
      p_node_compose: 'yes',
    };
    assert.equal(check(read(stopped), 'docker').status, 'blocks');
    assert.equal(check(read({ ...stopped, p_acl_unit: 'yes' }), 'docker').status, 'blocks');
    const guardedNode = read({ ...stopped, p_acl_unit: 'yes', p_node_unit: 'yes' });
    assert.equal(check(guardedNode, 'docker').status, 'warning');
    const unread = read({ ...stopped, p_node_compose: 'unknown' });
    assert.equal(check(unread, 'docker').status, 'unchecked');
    const enabledSince = read({
      docker_cmd: 'yes',
      docker_active: 'inactive',
      docker_held: 'yes',
      docker_enabled: 'enabled',
    });
    assert.equal(check(enabledSince, 'docker').status, 'blocks');
  });

  it('does not take a server with the remains of Docker or of a node for a fresh one', () => {
    // No `docker` command, as the installer reads it (`docker_is_fresh`): data left, a unit known, the state of a node.
    const data = check(read({ docker_dir: 'yes' }), 'docker');
    assert.deepEqual([data.status, data.code], ['blocks', 'docker_traces']);
    const unit = check(read({ docker_load: 'loaded' }), 'docker');
    assert.deepEqual([unit.status, unit.code], ['blocks', 'docker_traces']);
    const node = check(read({ p_node_compose: 'yes' }), 'docker');
    assert.deepEqual([node.status, node.code], ['blocks', 'docker_traces']);
    // The installer's own `node_state_on_disk`: the compose file, the ACL, the two units, the runtime mark and the phase.
    const phase = check(read({ p_node_phase: 'yes' }), 'docker');
    assert.deepEqual([phase.status, phase.code], ['blocks', 'docker_traces']);
    for (const unreadable of [
      { p_node_compose: 'unknown' },
      { p_node_phase: 'unknown' },
      { docker_dir: 'unknown' },
      { docker_load: 'none' },
      { docker_load: null },
      { p_node_run: 'unknown' },
    ]) {
      assert.equal(
        check(read(unreadable), 'docker').status,
        'unchecked',
        JSON.stringify(unreadable),
      );
    }
    assert.equal(check(read(), 'docker').code, 'docker_absent');
  });

  it('tells a path that is absent from one that could not be looked at', () => {
    for (const name of ['p_state', 'p_undo', 'p_receipt', 'lock_file']) {
      assert.equal(check(read({ [name]: 'unknown' }), 'installer_state').status, 'unchecked', name);
    }
    // A server that says it found the lock held and not held at once is not trusted either.
    assert.equal(
      check(read({}, [['installer_lock', 'yes']]), 'installer_state').status,
      'unchecked',
    );
  });

  it('wants exactly one record per service: a second or a missing one is not a reading', () => {
    const twice = read({}, [['svc', 'nginx yes active']]);
    assert.equal(check(twice, 'existing_services').status, 'unchecked');
    const absent = parseProbeOutput(output().replace('F svc ufw no inactive\n', ''), {
      exitCode: 0,
    });
    assert.ok(absent.ok);
    assert.equal(
      check(evaluatePreflight(absent.facts, NOW), 'existing_services').status,
      'unchecked',
    );
  });

  it('tells the traces of an earlier installation from a clean server and from one in progress', () => {
    assert.equal(check(read({ p_conf: 'yes' }), 'installer_state').code, 'installer_previous');
    // A receipt does not prove the earlier installation was undone.
    assert.equal(check(read({ p_receipt: 'yes' }), 'installer_state').code, 'installer_previous');
    assert.equal(check(read({ p_receipt: 'yes' }), 'installer_state').status, 'warning');
    for (const busy of ['p_uninstalling', 'p_ssh_rollback', 'installer_lock']) {
      const reading = read({ [busy]: 'yes' });
      assert.equal(check(reading, 'installer_state').status, 'blocks', busy);
      assert.equal(reading.verdict, 'blocked');
    }
    // A lock that could not be read proves nothing: the state is not reported as clean.
    assert.equal(check(read({ installer_lock: 'unknown' }), 'installer_state').status, 'unchecked');
  });

  it('refuses a server whose login runs something before anything of ours', () => {
    assert.equal(check(read({ sshd_hooks: 'yes' }), 'login_hooks').code, 'login_hooks_found');
    assert.equal(check(read({ sshrc: 'yes' }), 'login_hooks').status, 'blocks');
    // The startup files of bash count only when the shell of root is bash; an unreadable one is not "no hook".
    assert.equal(check(read({ bashrc: 'changed' }), 'login_hooks').status, 'blocks');
    assert.equal(check(read({ bashrc: 'unknown' }), 'login_hooks').status, 'unchecked');
    assert.equal(
      check(read({ bashrc: 'changed', shell: '/bin/dash' }), 'login_hooks').status,
      'ok',
    );
    // An sshd configuration that could not be followed (an Include of its own, a file that cannot be read).
    assert.equal(check(read({ sshd_hooks: 'unknown' }), 'login_hooks').status, 'unchecked');
    assert.equal(check(read({ shell: '/usr/sbin/nologin' }), 'login_hooks').status, 'blocks');
    assert.equal(check(read({ python: 'no' }), 'interpreter').status, 'blocks');
    assert.equal(check(read({ python: 'broken' }), 'interpreter').code, 'interpreter_missing');
  });

  it('never reports what it could not check as fine', () => {
    const missing = read({
      ss: 'no',
      curl: 'no',
      ntp: 'none',
      dpkg: 'none',
      reboot: null,
      sshd_hooks: 'unknown',
      python: null,
      mem_mb: '',
    });
    for (const id of [
      'ports',
      'network',
      'time_sync',
      'package_state',
      'pending_reboot',
      'login_hooks',
      'interpreter',
      'memory',
    ] as const) {
      assert.equal(check(missing, id).status, 'unchecked', id);
      assert.equal(check(missing, id).code, 'not_readable', id);
    }
    assert.equal(missing.verdict, 'incomplete');
    assert.deepEqual(missing.refusals, []);
    assert.equal(missing.interpreter.present, null);
  });

  it('does not turn a command that failed into a clean answer', () => {
    assert.equal(check(read({ ss: 'failed' }), 'ports').status, 'unchecked');
    assert.equal(check(read({ dpkg: 'failed' }), 'package_state').status, 'unchecked');
    // Docker is there and systemctl gave no state: it is not known whether it runs, so it neither passes nor blocks.
    assert.equal(
      check(read({ docker_cmd: 'yes', docker_active: '' }), 'docker').status,
      'unchecked',
    );
    // A unit without a state: systemctl could not be asked.
    const parsed = parseProbeOutput(
      output().replace('F svc nginx no inactive', 'F svc nginx no none'),
      {
        exitCode: 0,
      },
    );
    assert.ok(parsed.ok);
    const noState = evaluatePreflight(parsed.facts, NOW);
    assert.equal(check(noState, 'existing_services').status, 'unchecked');
    assert.equal(noState.verdict, 'incomplete');
  });

  it('reports a readable answer with no fact at all as incomplete, never as ready', () => {
    const parsed = parseProbeOutput('SWPF 1\nEND\n', { exitCode: 0 });
    assert.ok(parsed.ok);
    const reading = evaluatePreflight(parsed.facts, NOW);
    assert.equal(reading.verdict, 'incomplete');
    assert.equal(reading.os, null);
    assert.ok(reading.checks.every((entry) => entry.status === 'unchecked'));
  });

  it('measures the clock of the server against the clock it was given', () => {
    const behind = evaluatePreflight(
      (() => {
        const parsed = parseProbeOutput(output({ clock: '1797999900' }), { exitCode: 0 });
        assert.ok(parsed.ok);
        return parsed.facts;
      })(),
      NOW,
    );
    assert.equal(behind.serverTime.skewSeconds, -100);
    assert.equal(read({ clock: '12' }).serverTime.utc, null);
    assert.equal(read({ clock: 'soon' }).serverTime.skewSeconds, null);
  });
});

describe('running the script', () => {
  const result = (stdout: string, over: Partial<ExecResult> = {}): ExecResult => ({
    code: 0,
    signal: null,
    stdout,
    stderr: '',
    stdoutTruncated: false,
    stderrTruncated: false,
    durationMs: 5,
    ...over,
  });

  it('runs the one command with a deadline and a bound on the output, and sends no input', async () => {
    const calls: { command: string; options: object | undefined }[] = [];
    const connection: PreflightConnection = {
      exec(command, options) {
        calls.push({ command, options });
        return Promise.resolve(result(output()));
      },
    };
    const run = await runEnrollmentPreflight(connection, {
      timeoutMs: 4321,
      now: () => 1_798_000_000_000,
    });
    assert.equal(run.kind, 'read');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.command, enrollmentProbeCommand());
    // The two streams count together against one bound, and the command is ended at it.
    assert.deepEqual(calls[0].options, {
      timeoutMs: 4321,
      maxOutputBytes: ENROLLMENT_PROBE_MAX_OUTPUT_BYTES,
      stopAtOutputCap: true,
    });
  });

  it('does not report an answer that is cut off, unreadable or from a failed script', async () => {
    for (const answer of [
      result(output(), { stdoutTruncated: true }),
      result(output(), { stderrTruncated: true }),
      result(output().slice(0, 120)),
      result('some banner\n'),
      result(output(), { code: 1 }),
      result(output(), { code: null }),
    ]) {
      const run = await runEnrollmentPreflight(
        { exec: () => Promise.resolve(answer) },
        { timeoutMs: 1000 },
      );
      assert.equal(run.kind, 'unreadable');
    }
  });

  it('turns a lost connection or an overrun into "unreadable" and lets a defect through', async () => {
    const lost = await runEnrollmentPreflight(
      { exec: () => Promise.reject(new SshConnectionLostError()) },
      { timeoutMs: 1000 },
    );
    assert.deepEqual(lost, { kind: 'unreadable', reason: 'lost' });
    await assert.rejects(
      runEnrollmentPreflight(
        { exec: () => Promise.reject(new TypeError('a defect')) },
        { timeoutMs: 1000 },
      ),
      TypeError,
    );
    // An SSH error of any kind is a lost answer, not something to retry.
    const input = await runEnrollmentPreflight(
      { exec: () => Promise.reject(new SshInputError('no')) },
      { timeoutMs: 1000 },
    );
    assert.equal(input.kind, 'unreadable');
  });
});
