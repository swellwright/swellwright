// The read-only look at a server that has not been enrolled (ADR 0060): one fixed script, a strict parser for what it
// prints and the rules that turn the facts into checks of what artifacts/node-installer/install.sh 1.3.0 needs.
//
// The script changes nothing on the server: no file, no directory, no package, no service, no setting. It only reads
// (`/proc`, `/etc`, `ss`, `systemctl is-active`, `dpkg --audit`, an HTTP HEAD-less GET to the three repositories the
// installer downloads from). The login that carries it is the server's own business (PAM, `sshd`, the shell of root);
// that is not something the script does and it is not claimed to be nothing.
//
// What the script prints is data. Nothing in it is trusted: every line has a fixed form, every text is cut and
// restricted to plain characters, and an answer that is cut off, does not start and end as it must, or has a line of
// no known form is not a report at all. A fact that is missing or invalid makes its check `unchecked`, never `ok`.

import { createHash } from 'node:crypto';

import { SshError } from './errors.js';
import { shellQuote } from './shell.js';
import type { ExecOptions, ExecResult } from './types.js';

/** The installer these checks follow. */
export const ENROLLMENT_INSTALLER_VERSION = '1.3.0';

/** The version of the script and of its output format. */
export const ENROLLMENT_PROBE_VERSION = 1;

/** The most the script prints: it prints a few kilobytes. */
export const ENROLLMENT_PROBE_MAX_OUTPUT_BYTES = 32 * 1024;

/** A marker the in-process test servers recognise; to a real shell it is a comment. */
export const ENROLLMENT_PROBE_MARKER = '# swellwright-enrollment-preflight';

// The script is plain POSIX sh (dash is enough). It has no `${...}` on purpose, so that it can sit in a template
// literal as it is, and no here-document, because a shell may keep one in a temporary file.
const SCRIPT = String.raw`${ENROLLMENT_PROBE_MARKER}
LC_ALL=C
export LC_ALL
unset ENV BASH_ENV SSLKEYLOGFILE
f() { printf 'F %s %s\n' "$1" "$2"; }
c() { printf '%s' "$1" | tr -c 'A-Za-z0-9 ._:/+@=,-' '_' | cut -c1-100; }
has() { command -v "$1" >/dev/null 2>&1; }
osv() { sed -n "s/^$1=//p" /etc/os-release 2>/dev/null | head -n 1 | tr -d '\042\047'; }
yn() {
  if [ -e "$1" ] || [ -L "$1" ]; then f "$2" yes; return; fi
  e=$(ls -d -- "$1" 2>&1)
  case $e in *'No such file or directory') f "$2" no ;; *) f "$2" unknown ;; esac
}
held() {
  h=no
  for p in "$@"; do
    [ -e "$p" ] || continue
    o=$(fuser "$p" 2>&1); r=$?
    if [ "$r" -eq 0 ]; then h=yes; elif [ "$r" -ne 1 ] || [ -n "$o" ]; then [ "$h" = yes ] || h=unknown; fi
  done
  printf '%s' "$h"
}
dstart() {
  if [ -e /etc/docker/daemon.json ] || [ -L /etc/docker/daemon.json ]; then
    if [ -L /etc/docker/daemon.json ] || [ ! -r /etc/docker/daemon.json ]; then printf unknown; return; fi
    grep -Eq '"(data-root|graph)"' /etc/docker/daemon.json 2>/dev/null
    case $? in 0) printf moved; return ;; 1) ;; *) printf unknown; return ;; esac
  fi
  x=$(systemctl show -p ExecStart --value docker.service 2>/dev/null) || { printf unknown; return; }
  case $x in *dockerd*) ;; *) printf unknown; return ;; esac
  if printf '%s\n' "$x" | grep -Eq -- '--data-root|--graph|--config-file|[[:space:]]-g([[:space:]=]|$)'; then printf moved; return; fi
  case $x in *'$'*) printf unknown; return ;; esac
  if [ -L /var/lib/docker ] || [ -L /var/lib/docker/containers ]; then printf moved; return; fi
  if [ -e /var/lib/docker ] && { [ ! -r /var/lib/docker ] || [ ! -x /var/lib/docker ]; }; then printf unknown; return; fi
  for d in /var/lib/docker/containers/*; do
    [ -e "$d" ] || [ -L "$d" ] || continue
    if [ ! -d "$d" ] || [ -L "$d" ] || [ ! -r "$d/config.v2.json" ] || [ ! -r "$d/hostconfig.json" ]; then printf unknown; return; fi
    grep -qE '"RestartPolicy":\{"Name":"(no)?"' "$d/hostconfig.json" 2>/dev/null
    case $? in 0) ;; 1) printf others; return ;; *) printf unknown; return ;; esac
  done
  printf safe
}
printf 'SWPF 1\n'
f uid "$(c "$(id -u 2>/dev/null)")"
if [ -d /run/systemd/system ]; then f systemd yes; else f systemd no; fi
f os_id "$(c "$(osv ID)")"
f os_version "$(c "$(osv VERSION_ID)")"
f arch "$(c "$(uname -m 2>/dev/null)")"
f kernel "$(c "$(uname -r 2>/dev/null)")"
if has apt-get; then f apt yes; else f apt no; fi
f mem_mb "$(c "$(awk '/^MemTotal:/ { printf "%d", $2 / 1024 }' /proc/meminfo 2>/dev/null)")"
f cpus "$(c "$(nproc 2>/dev/null)")"
f disk_free_mb "$(c "$(df -Pm / 2>/dev/null | awk 'NR == 2 { print $4 }')")"
net() { code=$(curl -q -s -m 5 -o /dev/null -w '%{http_code}' "$2" 2>/dev/null); [ -n "$code" ] || code=none; f "net_$1" "$(c "$code")"; }
if has curl; then
  f curl yes
  net docker https://download.docker.com/linux/ubuntu/gpg
  net nginx https://nginx.org/keys/nginx_signing.key
  if [ "$(osv ID)" = ubuntu ]; then net haproxy https://ppa.launchpadcontent.net/vbernat/haproxy-3.2/ubuntu/; fi
else
  f curl no
fi
if has timedatectl; then f ntp "$(c "$(timedatectl show -p NTPSynchronized --value 2>/dev/null)")"; else f ntp none; fi
f clock "$(c "$(date -u +%s 2>/dev/null)")"
if has ss && l=$(ss -tlnp 2>/dev/null) && [ -n "$l" ]; then
  f ss yes
  printf '%s\n' "$l" | awk 'function add(p, x, key) { gsub(/[^A-Za-z0-9._:+@=,-]/, "_", x); x = substr(x, 1, 40); if (x == "") x = "-"; key = p " " x; if (!(key in seen) && n < 20) { seen[key] = 1; n++; print "F listen " key } } NR > 1 { k = split($4, a, ":"); p = a[k]; if (p == 80 || p == 443 || p == 8444 || p == 62050) { s = $0; got = 0; if (match(s, /users:\(/)) { s = substr(s, RSTART + RLENGTH); while (match(s, /\("[^"]*"/)) { add(p, substr(s, RSTART + 2, RLENGTH - 3)); got = 1; s = substr(s, RSTART + RLENGTH) } } if (!got) add(p, "-") } }'
elif has ss; then
  f ss failed
else
  f ss no
fi
if has docker; then f docker_cmd yes; else f docker_cmd no; fi
if has systemctl; then
  f docker_active "$(c "$(systemctl is-active docker.service 2>/dev/null)")"
  f docker_load "$(c "$(systemctl show -p LoadState --value docker.service 2>/dev/null)")"
  f docker_enabled "$(c "$(systemctl is-enabled docker.service 2>/dev/null | head -n 1)")"
  if has docker; then f docker_start "$(dstart)"; else f docker_start none; fi
else
  f docker_active none
  f docker_load none
  f docker_enabled none
  f docker_start none
fi
yn /var/lib/docker docker_dir
if [ -f /var/lib/swellwright-node-installer/receipt ] && grep -qx 'held docker.service' /var/lib/swellwright-node-installer/receipt 2>/dev/null; then f docker_held yes; else f docker_held no; fi
for u in nginx haproxy fail2ban ufw; do
  b=no
  if has "$u"; then b=yes; fi
  if [ "$u" = fail2ban ] && has fail2ban-client; then b=yes; fi
  if has systemctl; then a=$(c "$(systemctl is-active "$u.service" 2>/dev/null)"); else a=none; fi
  f svc "$u $b $a"
done
if [ -r /etc/ufw/ufw.conf ]; then f ufw_enabled "$(c "$(sed -n 's/^ENABLED=//p' /etc/ufw/ufw.conf 2>/dev/null | head -n 1)")"; else f ufw_enabled none; fi
yn /var/lib/swellwright-node-installer p_state
yn /var/lib/swellwright-node-installer/undo p_undo
yn /var/lib/swellwright-node-installer/undo/uninstalling p_uninstalling
yn /var/lib/swellwright-node-installer/receipt p_receipt
yn /etc/swellwright-node-installer.conf p_conf
yn /var/log/swellwright-node-installer.log p_journal
yn /var/lib/swellwright-ssh-rollback p_ssh_rollback
yn /opt/remnanode/docker-compose.yml p_node_compose
yn /var/lib/swellwright-node-installer/node/phase p_node_phase
yn /etc/sw-node-api-allow.conf p_api_acl
yn /etc/systemd/system/sw-node-api-acl.service p_acl_unit
yn /etc/systemd/system/sw-node.service p_node_unit
yn /run/sw-node/container p_node_run
yn /run/swellwright-node-installer.lock lock_file
if [ -e /run/swellwright-node-installer.lock ]; then
  if has fuser; then f installer_lock "$(held /run/swellwright-node-installer.lock)"; else f installer_lock unknown; fi
else
  f installer_lock no
fi
if has dpkg; then
  if a=$(dpkg --audit 2>/dev/null); then
    if [ -z "$a" ]; then f dpkg clean; else f dpkg unfinished; fi
  else
    f dpkg failed
  fi
else
  f dpkg none
fi
if has fuser; then
  f apt_busy "$(held /var/lib/dpkg/lock-frontend /var/lib/dpkg/lock /var/lib/apt/lists/lock /var/cache/apt/archives/lock)"
else
  f apt_busy unknown
fi
yn /var/run/reboot-required reboot
if [ -x /usr/bin/python3 ]; then
  v=$(/usr/bin/python3 -I -S -B -c 'import sys; print("%d.%d.%d" % sys.version_info[:3])' 2>/dev/null)
  if [ -n "$v" ]; then f python "yes $(c "$v")"; else f python broken; fi
else
  f python no
fi
hd=$(getent passwd root 2>/dev/null | cut -d: -f6)
sh_=$(getent passwd root 2>/dev/null | cut -d: -f7)
f shell "$(c "$sh_")"
s=no
if [ -r /etc/ssh/sshd_config ]; then
  for p in /etc/ssh/sshd_config /etc/ssh/sshd_config.d/*.conf; do
    [ -e "$p" ] || continue
    if [ ! -r "$p" ]; then s=unknown; continue; fi
    grep -qiE '^[[:space:]]*(ForceCommand|Match)[[:space:]]' "$p" 2>/dev/null
    case $? in 0) s=yes ;; 1) ;; *) [ "$s" = yes ] || s=unknown ;; esac
    i=$(grep -iE '^[[:space:]]*Include[[:space:]]' "$p" 2>/dev/null | tr -s ' \t' '  ' | sed 's/^ //' | grep -viE '^Include /etc/ssh/sshd_config\.d/\*\.conf$')
    [ -z "$i" ] || { [ "$s" = yes ] || s=unknown; }
  done
else
  s=unknown
fi
f sshd_hooks "$s"
if [ -n "$hd" ] && [ -d "$hd" ]; then
  rcs=no
  for p in "$hd/.ssh/rc" /etc/ssh/sshrc; do
    if [ -e "$p" ] || [ -L "$p" ]; then rcs=yes; break; fi
    e=$(ls -d -- "$p" 2>&1)
    case $e in *'No such file or directory') ;; *) rcs=unknown ;; esac
  done
  f sshrc "$rcs"
else
  f sshrc unknown
fi
b=stock
if [ -n "$hd" ] && [ -e "$hd/.bashrc" ]; then
  b=changed; refs=0; trouble=0
  for p in /etc/skel/.bashrc /usr/share/base-files/dot.bashrc; do
    [ -r "$p" ] || continue
    refs=1
    cmp -s "$hd/.bashrc" "$p" 2>/dev/null
    case $? in 0) b=stock; break ;; 1) ;; *) trouble=1 ;; esac
  done
  if [ "$b" = changed ] && { [ "$refs" -eq 0 ] || [ "$trouble" -eq 1 ]; }; then b=unknown; fi
fi
if has dpkg; then
  v=$(dpkg --verify bash 2>/dev/null); r=$?
  case $v in *'/etc/bash.bashrc'*) b=changed ;; '') [ "$r" -eq 0 ] || [ "$b" = changed ] || b=unknown ;; esac
else
  [ "$b" = changed ] || b=unknown
fi
f bashrc "$b"
printf 'END\n'
`;

/** The text sent as `sh -c`. */
export const ENROLLMENT_PROBE_SCRIPT: string = SCRIPT;

/** The SHA-256 (hex) of the script: what the audit records say ran. */
export const ENROLLMENT_PROBE_SCRIPT_SHA256: string = createHash('sha256')
  .update(SCRIPT, 'utf8')
  .digest('hex');

/** The command line that runs the script: the script is quoted as one word, so nothing is substituted by the caller. */
export function enrollmentProbeCommand(): string {
  return `sh -c ${shellQuote(SCRIPT)}`;
}

// ---------------------------------------------------------------------------------------------------------------
// What the script printed.

/** The checks, in the order of the screen. */
export const PREFLIGHT_CHECK_IDS = [
  'identity',
  'systemd',
  'os',
  'package_manager',
  'architecture',
  'memory',
  'disk',
  'network',
  'time_sync',
  'ports',
  'docker',
  'existing_services',
  'installer_state',
  'package_state',
  'pending_reboot',
  'interpreter',
  'login_hooks',
] as const;
export type PreflightCheckId = (typeof PREFLIGHT_CHECK_IDS)[number];

export type PreflightStatus = 'ok' | 'will_fix' | 'warning' | 'blocks' | 'unchecked';

export type PreflightValue = string | number | boolean;

export interface PreflightCheck {
  readonly id: PreflightCheckId;
  readonly status: PreflightStatus;
  readonly code: string;
  readonly values: Readonly<Record<string, PreflightValue>>;
}

/** Everything of the server that reaches the report is reduced to these closed forms: free text is not passed on. */
export interface PreflightOs {
  readonly id: 'ubuntu' | 'debian' | 'other' | null;
  readonly versionId: string | null;
  readonly architecture: 'x86_64' | 'aarch64' | 'other' | null;
  readonly kernel: string | null;
  readonly profile: 'ubuntu_24_04' | 'installer_only' | 'unsupported';
}

export interface PreflightReading {
  readonly checks: readonly PreflightCheck[];
  readonly os: PreflightOs | null;
  readonly interpreter: {
    readonly path: '/usr/bin/python3';
    readonly present: boolean | null;
    readonly version: string | null;
  };
  /** The clock of the server, as it said when it ran the script, and the skew against the caller's clock. */
  readonly serverTime: { readonly utc: string | null; readonly skewSeconds: number | null };
  readonly verdict: 'ready' | 'blocked' | 'incomplete';
  readonly refusals: readonly PreflightCheckId[];
}

/** Why an answer is no report. */
export type ProbeFailure = 'truncated' | 'empty' | 'malformed' | 'failed';

export type ParsedProbe =
  | { readonly ok: true; readonly facts: ReadonlyMap<string, readonly string[]> }
  | { readonly ok: false; readonly reason: ProbeFailure };

const MAX_LINES = 120;
const MAX_LINE = 200;
const FACT_LINE = /^F ([a-z][a-z0-9_]{0,30}) ?([A-Za-z0-9 ._:/+@=,-]{0,120})$/u;
/** Facts that occur once; a repeat makes the fact unreadable. */
const REPEATABLE = new Set(['listen', 'svc']);

/**
 * Reads what the script printed. The answer must start with `SWPF 1`, end with `END`, hold nothing but fact lines of
 * the fixed form between them, and not be cut off (`truncated`). Anything else is not a report.
 */
export function parseProbeOutput(
  text: string,
  options: { readonly truncated?: boolean; readonly exitCode?: number | null } = {},
): ParsedProbe {
  if (options.truncated === true) return { ok: false, reason: 'truncated' };
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (lines.length === 0) return { ok: false, reason: 'empty' };
  if (lines.length > MAX_LINES || lines.some((line) => line.length > MAX_LINE)) {
    return { ok: false, reason: 'malformed' };
  }
  if (lines[0] !== `SWPF ${String(ENROLLMENT_PROBE_VERSION)}`) {
    return { ok: false, reason: 'malformed' };
  }
  if (lines.at(-1) !== 'END') return { ok: false, reason: 'truncated' };
  if (options.exitCode !== undefined && options.exitCode !== 0) {
    return { ok: false, reason: 'failed' };
  }
  const facts = new Map<string, string[]>();
  const repeated = new Set<string>();
  for (const line of lines.slice(1, -1)) {
    const match = FACT_LINE.exec(line);
    if (match === null) return { ok: false, reason: 'malformed' };
    const [, key, value] = match as unknown as [string, string, string];
    const list = facts.get(key);
    if (list === undefined) {
      facts.set(key, [value.trim()]);
    } else {
      list.push(value.trim());
      if (!REPEATABLE.has(key)) repeated.add(key);
    }
  }
  // A fact that occurs twice where it may not is dropped: it is neither of its two values.
  for (const key of repeated) facts.delete(key);
  return { ok: true, facts };
}

// ---------------------------------------------------------------------------------------------------------------
// The rules.

type Facts = ReadonlyMap<string, readonly string[]>;

const one = (facts: Facts, key: string): string | undefined => {
  const list = facts.get(key);
  return list?.length === 1 ? list[0] : undefined;
};

const wholeNumber = (value: string | undefined, max = 1_000_000_000): number | undefined =>
  value !== undefined && /^[0-9]{1,10}$/u.test(value) && Number(value) <= max
    ? Number(value)
    : undefined;

const text = (value: string | undefined): string | null =>
  value === undefined || value === '' ? null : value;

const NOT_READABLE = (id: PreflightCheckId, reason: string): PreflightCheck => ({
  id,
  status: 'unchecked',
  code: 'not_readable',
  values: { reason },
});

/** Memory and disk below which the installer warns, as in `step_preflight`. */
/** The traces an earlier run of the installer leaves, as the script names them. */
const TRACE_PATHS = [
  'p_state',
  'p_undo',
  'p_uninstalling',
  'p_receipt',
  'p_conf',
  'p_journal',
  'p_ssh_rollback',
  'p_node_compose',
  'p_node_phase',
  'p_api_acl',
  'p_acl_unit',
  'p_node_unit',
  'p_node_run',
] as const;
const MIN_MEMORY_MB = 900;
const MIN_DISK_MB = 3000;
/**
 * Names a listener may give itself and still be a warning to look at (where traces of an installation exist). `docker-proxy`
 * is not among them: Docker publishing a required port is somebody else's container, whatever traces there are.
 */
const NODE_COMPONENTS = new Set(['nginx', 'haproxy']);
const STOCK_SHELLS = new Set(['/bin/bash', '/usr/bin/bash', '/bin/sh', '/usr/bin/sh', '/bin/dash']);
/** The states `systemctl is-active` prints for a unit it knows. Anything else is not an answer. */
const UNIT_STATES = new Set(['active', 'inactive', 'failed', 'activating', 'deactivating']);
const RELEASE = /^[0-9]{1,2}(\.[0-9]{1,2})?$/u;
/**
 * Only the numbers of a kernel release: `major.minor` or `major.minor.patch`. The rest of `uname -r` (the flavour, the
 * build, anything a server may put there) is dropped here and never leaves this function.
 */
const KERNEL = /^([0-9]{1,3}\.[0-9]{1,3}(?:\.[0-9]{1,3})?)(?![0-9])(?:[^0-9.].*)?$/u;
const kernelOf = (value: string | null): string | null =>
  value === null ? null : (KERNEL.exec(value)?.[1] ?? null);

function osOf(facts: Facts): PreflightOs | null {
  const rawId = text(one(facts, 'os_id'));
  const rawVersion = text(one(facts, 'os_version'));
  const rawArch = text(one(facts, 'arch'));
  const rawKernel = text(one(facts, 'kernel'));
  if (rawId === null && rawVersion === null && rawArch === null) return null;
  const id = rawId === null ? null : rawId === 'ubuntu' || rawId === 'debian' ? rawId : 'other';
  const versionId = rawVersion !== null && RELEASE.test(rawVersion) ? rawVersion : null;
  const key = `${id ?? ''}:${versionId ?? ''}`;
  return {
    id,
    versionId,
    architecture:
      rawArch === null ? null : rawArch === 'x86_64' || rawArch === 'aarch64' ? rawArch : 'other',
    kernel: kernelOf(rawKernel),
    profile:
      key === 'ubuntu:24.04'
        ? 'ubuntu_24_04'
        : key === 'ubuntu:22.04' || key === 'debian:12'
          ? 'installer_only'
          : 'unsupported',
  };
}

/**
 * Turns the facts of a readable answer into the checks. `now` is the clock of the caller in the middle of the run, to
 * measure the clock of the server against.
 */
export function evaluatePreflight(
  facts: Facts,
  now: { readonly epochMs: number },
): PreflightReading {
  const checks: PreflightCheck[] = [];

  // identity: the installer needs root.
  const uid = wholeNumber(one(facts, 'uid'), 4_294_967_295);
  checks.push(
    uid === undefined
      ? NOT_READABLE('identity', 'uid')
      : uid === 0
        ? { id: 'identity', status: 'ok', code: 'root', values: {} }
        : { id: 'identity', status: 'blocks', code: 'not_root', values: { uid } },
  );

  // systemd: every service step of the installer drives it.
  const systemd = one(facts, 'systemd');
  checks.push(
    systemd === 'yes'
      ? { id: 'systemd', status: 'ok', code: 'systemd_present', values: {} }
      : systemd === 'no'
        ? { id: 'systemd', status: 'blocks', code: 'systemd_absent', values: {} }
        : NOT_READABLE('systemd', 'systemd'),
  );

  // os: the profile of the product is Ubuntu 24.04; the installer also accepts Ubuntu 22.04 and Debian 12.
  const os = osOf(facts);
  checks.push(
    os?.id === undefined || os.id === null
      ? NOT_READABLE('os', 'os_release')
      : os.profile === 'ubuntu_24_04'
        ? { id: 'os', status: 'ok', code: 'os_supported', values: { name: 'ubuntu 24.04' } }
        : {
            id: 'os',
            status: 'blocks',
            code: os.profile === 'installer_only' ? 'os_installer_only' : 'os_unsupported',
            values: { name: `${os.id}${os.versionId === null ? '' : ` ${os.versionId}`}` },
          },
  );

  const apt = one(facts, 'apt');
  checks.push(
    apt === 'yes'
      ? { id: 'package_manager', status: 'ok', code: 'apt_present', values: {} }
      : apt === 'no'
        ? { id: 'package_manager', status: 'blocks', code: 'apt_absent', values: {} }
        : NOT_READABLE('package_manager', 'apt'),
  );

  const arch = os?.architecture ?? null;
  checks.push(
    arch === null
      ? NOT_READABLE('architecture', 'arch')
      : arch === 'other'
        ? { id: 'architecture', status: 'blocks', code: 'architecture_unsupported', values: {} }
        : { id: 'architecture', status: 'ok', code: 'architecture_supported', values: { arch } },
  );

  const mem = wholeNumber(one(facts, 'mem_mb'));
  const cpus = wholeNumber(one(facts, 'cpus'), 100_000);
  checks.push(
    mem === undefined
      ? NOT_READABLE('memory', 'mem_mb')
      : {
          id: 'memory',
          status: mem >= MIN_MEMORY_MB ? 'ok' : 'warning',
          code: mem >= MIN_MEMORY_MB ? 'memory_enough' : 'memory_low',
          values: { mb: mem, ...(cpus === undefined ? {} : { cpus }) },
        },
  );

  const disk = wholeNumber(one(facts, 'disk_free_mb'));
  checks.push(
    disk === undefined
      ? NOT_READABLE('disk', 'disk_free_mb')
      : {
          id: 'disk',
          status: disk >= MIN_DISK_MB ? 'ok' : 'warning',
          code: disk >= MIN_DISK_MB ? 'disk_enough' : 'disk_low',
          values: { free_mb: disk },
        },
  );

  // network: the installer downloads from these; it only warns when one does not answer.
  const curl = one(facts, 'curl');
  const answer = (name: string): boolean | undefined => {
    const code = one(facts, `net_${name}`);
    if (code === undefined) return undefined;
    return /^[1-5][0-9]{2}$/u.test(code);
  };
  if (curl === 'yes') {
    const targets = ['docker', 'nginx', ...(os?.id === 'ubuntu' ? ['haproxy'] : [])];
    const results = targets.map((name) => [name, answer(name)] as const);
    if (results.some(([, ok]) => ok === undefined)) {
      checks.push(NOT_READABLE('network', 'net'));
    } else {
      const down = results.filter(([, ok]) => ok === false).map(([name]) => name);
      checks.push(
        down.length === 0
          ? { id: 'network', status: 'ok', code: 'network_reachable', values: {} }
          : {
              id: 'network',
              status: 'warning',
              code: 'network_unreachable',
              values: { unreachable: down.join(',') },
            },
      );
    }
  } else {
    // Without `curl` nothing was tried: that is not an answer. The installation installs it, but not before this look.
    checks.push(NOT_READABLE('network', curl === 'no' ? 'no_curl' : 'curl'));
  }

  const ntp = one(facts, 'ntp');
  checks.push(
    ntp === 'yes'
      ? { id: 'time_sync', status: 'ok', code: 'time_synchronised', values: {} }
      : ntp === 'no'
        ? { id: 'time_sync', status: 'will_fix', code: 'time_not_synchronised', values: {} }
        : NOT_READABLE('time_sync', 'ntp'),
  );

  // ports: 80 and 443 (HAProxy and nginx), 8444 (the decoy site) and 62050 (the node API) must be free. The name of the
  // process is what the server says about itself: a listener that calls itself a component of the node is shown as
  // such, as a warning to look at, never as proof that it is one.
  if (one(facts, 'ss') === 'yes') {
    const foreign = new Set<number>();
    const named = new Set<number>();
    let unreadable = false;
    // A listener that only calls itself nginx or HAProxy proves nothing. It is a warning to look at only where an
    // earlier installation left its traces; on a server with none it is somebody else's and blocks like any other.
    const traceKnown = TRACE_PATHS.every((name) => {
      const value = one(facts, name);
      return value === 'yes' || value === 'no';
    });
    const traced = TRACE_PATHS.some((name) => one(facts, name) === 'yes');
    for (const entry of facts.get('listen') ?? []) {
      const [port, process] = entry.split(' ');
      const number = wholeNumber(port, 65_535);
      if (number === undefined || process === undefined) {
        unreadable = true;
      } else if (NODE_COMPONENTS.has(process) && !traced && !traceKnown) {
        unreadable = true;
      } else if (NODE_COMPONENTS.has(process) && traced) {
        named.add(number);
      } else {
        foreign.add(number);
      }
    }
    const list = (ports: ReadonlySet<number>): string => [...ports].sort((a, b) => a - b).join(',');
    checks.push(
      foreign.size > 0
        ? {
            id: 'ports',
            status: 'blocks',
            code: 'ports_in_use',
            values: { ports: list(new Set([...foreign, ...named])) },
          }
        : unreadable
          ? NOT_READABLE('ports', 'listen')
          : named.size > 0
            ? {
                id: 'ports',
                status: 'warning',
                code: 'ports_named_components',
                values: { ports: list(named) },
              }
            : { id: 'ports', status: 'ok', code: 'ports_free', values: {} },
    );
  } else {
    checks.push(NOT_READABLE('ports', one(facts, 'ss') === 'no' ? 'no_ss' : 'ss'));
  }

  // docker, as `node_port_guard` of the installer reads it. With the `docker` command: it must be running; the one
  // exception is a Docker that an uninstall of the installer stopped and left disabled, which the installer starts again
  // only after checks of its own (the disk, containers of somebody else) that this look cannot make: so it is a warning,
  // never a promise. Without the command: nothing of Docker may be there (`docker_is_fresh`: no /var/lib/docker, the
  // unit not known to systemd) and no state of an earlier node.
  const dockerCmd = one(facts, 'docker_cmd');
  const dockerActive = one(facts, 'docker_active');
  const dockerHeld = one(facts, 'docker_held');
  const dockerDir = one(facts, 'docker_dir');
  const dockerLoad = one(facts, 'docker_load');
  const dockerEnabled = one(facts, 'docker_enabled');
  const nodeState = [
    one(facts, 'p_node_compose'),
    one(facts, 'p_node_phase'),
    one(facts, 'p_api_acl'),
    one(facts, 'p_acl_unit'),
    one(facts, 'p_node_unit'),
    one(facts, 'p_node_run'),
  ];
  if (
    (dockerCmd !== 'yes' && dockerCmd !== 'no') ||
    (dockerHeld !== 'yes' && dockerHeld !== 'no') ||
    dockerActive === undefined
  ) {
    checks.push(NOT_READABLE('docker', 'docker'));
  } else if (dockerCmd === 'yes') {
    if (dockerActive === 'active') {
      checks.push({ id: 'docker', status: 'ok', code: 'docker_active', values: {} });
    } else if (!UNIT_STATES.has(dockerActive)) {
      // Docker is there and `systemctl` gave no state of a unit: it is not known whether it runs.
      checks.push(NOT_READABLE('docker', 'docker_state'));
    } else if (dockerHeld === 'yes' && dockerEnabled === 'disabled') {
      // The installer starts such a Docker only once `docker_disk_safe` and `docker_disk_others` hold: what a stopped
      // Docker would start by itself must be known from its store. Where the store is not the standard one, or is not
      // readable, that is not known here either, and "ready" would be a promise this look cannot keep.
      // `docker_disk_safe` also refuses a node on disk without both units that guard its start.
      const start = one(facts, 'docker_start');
      const guarded = one(facts, 'p_acl_unit') === 'yes' && one(facts, 'p_node_unit') === 'yes';
      if (!guarded && nodeState.some((value) => value === 'yes')) {
        checks.push({ id: 'docker', status: 'blocks', code: 'docker_inactive', values: {} });
      } else if (!guarded && nodeState.some((value) => value !== 'no')) {
        checks.push(NOT_READABLE('docker', 'docker_start'));
      } else {
        checks.push(
          start === 'safe'
            ? { id: 'docker', status: 'warning', code: 'docker_held_by_uninstall', values: {} }
            : NOT_READABLE(
                'docker',
                start === 'moved' || start === 'others' ? `docker_start_${start}` : 'docker_start',
              ),
        );
      }
    } else {
      checks.push({ id: 'docker', status: 'blocks', code: 'docker_inactive', values: {} });
    }
  } else if (nodeState.some((value) => value === 'yes')) {
    checks.push({
      id: 'docker',
      status: 'blocks',
      code: 'docker_traces',
      values: { why: 'node_state' },
    });
  } else if (
    nodeState.some((value) => value !== 'no') ||
    (dockerDir !== 'yes' && dockerDir !== 'no') ||
    dockerLoad === undefined ||
    dockerLoad === '' ||
    dockerLoad === 'none'
  ) {
    // Whether a node or a Docker is left on the server cannot be told.
    checks.push(NOT_READABLE('docker', 'docker_fresh'));
  } else if (dockerDir === 'yes' || dockerLoad !== 'not-found') {
    checks.push({
      id: 'docker',
      status: 'blocks',
      code: 'docker_traces',
      values: { why: dockerDir === 'yes' ? 'data_directory' : 'unit' },
    });
  } else {
    checks.push({ id: 'docker', status: 'ok', code: 'docker_absent', values: {} });
  }

  // existing services the installer would work with.
  const present: string[] = [];
  let servicesReadable = true;
  for (const name of ['nginx', 'haproxy', 'fail2ban', 'ufw']) {
    // Exactly one record per unit: two of them are a server contradicting itself, and neither is taken.
    const lines = (facts.get('svc') ?? []).filter((entry) => entry.startsWith(`${name} `));
    const parts = lines.length === 1 ? lines[0]?.split(' ') : undefined;
    if (
      parts?.length !== 3 ||
      (parts[1] !== 'yes' && parts[1] !== 'no') ||
      !UNIT_STATES.has(parts[2] ?? '')
    ) {
      // A unit that is not installed answers `inactive`; no state at all means `systemctl` could not be asked.
      servicesReadable = false;
      continue;
    }
    if (parts[1] === 'yes' || parts[2] === 'active') present.push(name);
  }
  const ufwEnabled = one(facts, 'ufw_enabled');
  if (ufwEnabled === 'yes' && !present.includes('ufw')) present.push('ufw');
  checks.push(
    !servicesReadable
      ? NOT_READABLE('existing_services', 'svc')
      : present.length === 0
        ? { id: 'existing_services', status: 'ok', code: 'services_none', values: {} }
        : {
            id: 'existing_services',
            status: 'warning',
            code: 'services_present',
            values: { services: present.join(',') },
          },
  );

  // installer_state: traces of an earlier run of the installer.
  const seen = new Map(TRACE_PATHS.map((name) => [name, one(facts, name)] as const));
  const paths = TRACE_PATHS;
  const lock = one(facts, 'installer_lock');
  const lockFile = one(facts, 'lock_file');
  if (
    [...seen.values()].some((value) => value !== 'yes' && value !== 'no') ||
    (lockFile !== 'yes' && lockFile !== 'no') ||
    lock === undefined ||
    (lock !== 'yes' && lock !== 'no' && lock !== 'unknown')
  ) {
    checks.push(NOT_READABLE('installer_state', 'paths'));
  } else {
    const busy = [
      ...(lock === 'yes' ? ['lock'] : []),
      ...(seen.get('p_uninstalling') === 'yes' ? ['uninstall'] : []),
      ...(seen.get('p_ssh_rollback') === 'yes' ? ['ssh_rollback'] : []),
    ];
    // A receipt alone does not prove an earlier installation was undone: it is one more trace, not a clean state.
    const traces = paths.filter((name) => seen.get(name) === 'yes');
    checks.push(
      busy.length > 0
        ? {
            id: 'installer_state',
            status: 'blocks',
            code: 'installer_in_progress',
            values: { what: busy.join(',') },
          }
        : // Nothing busy was proven but the lock could not be read: that is not "clean" either.
          lock === 'unknown'
          ? NOT_READABLE('installer_state', 'lock')
          : traces.length > 0
            ? {
                id: 'installer_state',
                status: 'warning',
                code: 'installer_previous',
                values: { traces: traces.length },
              }
            : { id: 'installer_state', status: 'ok', code: 'installer_clean', values: {} },
    );
  }

  // package_state: the installer finishes an interrupted dpkg itself and waits for another apt.
  const dpkg = one(facts, 'dpkg');
  const aptBusy = one(facts, 'apt_busy');
  checks.push(
    dpkg === 'unfinished'
      ? { id: 'package_state', status: 'will_fix', code: 'packages_unfinished', values: {} }
      : aptBusy === 'yes'
        ? { id: 'package_state', status: 'warning', code: 'packages_busy', values: {} }
        : dpkg === 'clean' && aptBusy === 'no'
          ? { id: 'package_state', status: 'ok', code: 'packages_ready', values: {} }
          : NOT_READABLE('package_state', 'dpkg'),
  );

  const reboot = one(facts, 'reboot');
  checks.push(
    reboot === 'yes'
      ? { id: 'pending_reboot', status: 'warning', code: 'reboot_pending', values: {} }
      : reboot === 'no'
        ? { id: 'pending_reboot', status: 'ok', code: 'reboot_none', values: {} }
        : NOT_READABLE('pending_reboot', 'reboot'),
  );

  // interpreter: the fixed helper of the later steps runs under /usr/bin/python3 (ADR 0058).
  const python = one(facts, 'python');
  const pythonVersion = python?.startsWith('yes ') ? python.slice(4) : undefined;
  const interpreter: PreflightReading['interpreter'] =
    pythonVersion !== undefined && /^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$/u.test(pythonVersion)
      ? { path: '/usr/bin/python3', present: true, version: pythonVersion }
      : python === 'no' || python === 'broken'
        ? { path: '/usr/bin/python3', present: false, version: null }
        : { path: '/usr/bin/python3', present: null, version: null };
  checks.push(
    interpreter.present === true
      ? {
          id: 'interpreter',
          status: 'ok',
          code: 'interpreter_present',
          values: { version: interpreter.version ?? '' },
        }
      : interpreter.present === false
        ? {
            id: 'interpreter',
            status: 'blocks',
            code: 'interpreter_missing',
            values: { state: python === 'broken' ? 'broken' : 'absent' },
          }
        : NOT_READABLE('interpreter', 'python'),
  );

  // login_hooks: a forced command or a startup file of the login would run before anything of ours (ADR 0058); the
  // list is a filter for what is not stock, not a proof that nothing runs.
  // What is looked at: the sshd configuration (`ForceCommand`, `Match`, an `Include` other than the stock one), the
  // `rc` files of SSH, the shell of root, and for bash the files it reads for a command that sshd starts (root's
  // `.bashrc` against the skeleton, `/etc/bash.bashrc` against the package).
  const sshd = one(facts, 'sshd_hooks');
  const rc = one(facts, 'sshrc');
  const shell = one(facts, 'shell');
  const bashrc = one(facts, 'bashrc');
  const bashShell = shell === '/bin/bash' || shell === '/usr/bin/bash';
  const found = [
    ...(sshd === 'yes' ? ['sshd_config'] : []),
    ...(rc === 'yes' ? ['sshrc'] : []),
    ...(shell !== undefined && shell !== '' && !STOCK_SHELLS.has(shell) ? ['shell'] : []),
    ...(bashShell && bashrc === 'changed' ? ['bashrc'] : []),
  ];
  checks.push(
    found.length > 0
      ? {
          id: 'login_hooks',
          status: 'blocks',
          code: 'login_hooks_found',
          values: { found: found.join(',') },
        }
      : sshd === 'no' &&
          rc === 'no' &&
          shell !== undefined &&
          shell !== '' &&
          (!bashShell || bashrc === 'stock')
        ? { id: 'login_hooks', status: 'ok', code: 'login_no_known_hooks', values: {} }
        : NOT_READABLE('login_hooks', 'hooks'),
  );

  const clock = wholeNumber(one(facts, 'clock'), 4_102_444_800);
  const serverTime =
    clock === undefined || clock < 1_577_836_800
      ? { utc: null, skewSeconds: null }
      : {
          utc: new Date(clock * 1000).toISOString(),
          skewSeconds: Math.round(clock - now.epochMs / 1000),
        };

  const refusals = checks.filter((check) => check.status === 'blocks').map((check) => check.id);
  const verdict =
    refusals.length > 0
      ? 'blocked'
      : checks.some((check) => check.status === 'unchecked')
        ? 'incomplete'
        : 'ready';
  return { checks, os, interpreter, serverTime, verdict, refusals };
}

// ---------------------------------------------------------------------------------------------------------------
// Running it.

/** What the connection must offer: a command with a deadline and a bound on its output. */
export interface PreflightConnection {
  exec(command: string, options?: ExecOptions): Promise<ExecResult>;
}

export type PreflightRun =
  | { readonly kind: 'read'; readonly reading: PreflightReading }
  | { readonly kind: 'unreadable'; readonly reason: ProbeFailure | 'lost' };

/**
 * Runs the script once on an open connection and reads the answer. One command, one deadline, bounded output: there is
 * no second try, and a connection that dies or a command that overruns is `unreadable`, not an error that could invite a
 * retry. The script reads only; this function writes nothing to the server and sends no input.
 */
export async function runEnrollmentPreflight(
  connection: PreflightConnection,
  options: { readonly timeoutMs: number; readonly now?: () => number },
): Promise<PreflightRun> {
  const clock = options.now ?? Date.now;
  const before = clock();
  let result: ExecResult;
  try {
    result = await connection.exec(enrollmentProbeCommand(), {
      timeoutMs: options.timeoutMs,
      // Standard output and standard error count together, and the command is ended at the cap: a script that prints
      // without end cannot make this look pile up data for the whole deadline.
      maxOutputBytes: ENROLLMENT_PROBE_MAX_OUTPUT_BYTES,
      stopAtOutputCap: true,
    });
  } catch (error) {
    if (error instanceof SshError) return { kind: 'unreadable', reason: 'lost' };
    throw error;
  }
  const after = clock();
  const parsed = parseProbeOutput(result.stdout, {
    truncated: result.stdoutTruncated || result.stderrTruncated,
    exitCode: result.code,
  });
  if (!parsed.ok) return { kind: 'unreadable', reason: parsed.reason };
  return {
    kind: 'read',
    reading: evaluatePreflight(parsed.facts, { epochMs: Math.round((before + after) / 2) }),
  };
}
