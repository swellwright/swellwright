import { createHash } from 'node:crypto';

/**
 * The packaged host helper of the fixed `os-release-read-v1` operation, and its bootstrap.
 *
 * Trusted-host model: the host, systemd, this exact helper and the one built-in read are trusted. This is not
 * isolation against an arbitrary UID 0, and it is not a general remote execution facility. The helper runs only
 * on Ubuntu 24.04 with systemd 255 and cgroup v2, as UID 0 (direct or through sudo), and refuses everything else
 * before it changes anything. It is delivered on standard input (never as a caller-chosen path or program) and
 * verified against the digest that the TypeScript side computes from this very string.
 *
 * Source rules: no backtick and no dollar sign, so that the text stays a plain raw template.
 */
export const OS_READ_OPERATION = 'os-release-read-v1';
export const OS_READ_PROTOCOL = 'SWRET/1';
/** `RuntimeMaxSec` of the keeper unit: the whole retention is bounded by it. */
export const OS_READ_KEEPER_SECONDS = 120;
export const OS_READ_PYTHON = '/usr/bin/python3';

export const OS_READ_HELPER_SOURCE = String.raw`"""Retained fixed-read helper: os-release-read-v1.

One bounded, non-restarting transient keeper retains the original journal, input and workload group. The
workload is a fork of the keeper that reads /etc/os-release (at most 4096 bytes) and nothing else. Evidence
comes from the keeper's direct observation, over a connected AF_UNIX peer that is proved by the kernel
(SO_PEERCRED plus SO_PEERPIDFD) in the same exchange. A pathname or a bare PID is never provenance.
"""

import hashlib
import os
import re
import select
import signal
import socket
import stat
import struct
import subprocess
import sys
import time
from contextlib import ExitStack

PROTO = "SWRET/1"
OP = "os-release-read-v1"
PREFIX = "sw-retained-os-"
SYSTEMCTL = "/usr/bin/systemctl"
SYSTEMD_RUN = "/usr/bin/systemd-run"
PYTHON = "/usr/bin/python3"
SO_PEERCRED = getattr(socket, "SO_PEERCRED", 17)
SO_PEERPIDFD = 77
HELPER_LIMIT = 200000
REQUEST_LIMIT = 2048
FRAME_LIMIT = 8192
LIMIT = 4096
MAX_RECORDS = 32
OS_RELEASE_LIMIT = 4096
RESULT_LIMIT = 256
KEEPER_SECONDS = 120
SERVE_SECONDS = 100
LINGER_SECONDS = 30
WORK_SECONDS = 10
KILL_SECONDS = 5
ENV = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "SYSTEMD_COLORS": "0"}
PROPERTIES = ("Id", "InvocationID", "ControlGroup", "MainPID", "ActiveState", "SubState", "Delegate")

UUID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
PATTERNS = {
    "attempt": r"[a-z0-9-]{1,64}",
    "op": re.escape(OP),
    "digest": r"[0-9a-f]{64}",
    "binding": r"[0-9a-f]{64}",
    "helper": r"[0-9a-f]{64}",
    "scope": r"root|sudo",
    "login": r"0|[1-9][0-9]{0,9}",
    "euid": r"0",
    "boot": UUID,
    "inv": r"[0-9a-f]{32}",
    "unit": re.escape(PREFIX) + r"[0-9a-f]{32}\.service",
    "keeper": r"[1-9][0-9]{0,9}:[0-9]{1,20}",
    "group": r"cg-[0-9]{1,20}",
    "gen": r"[1-9][0-9]{0,8}",
    "input": r"in-[0-9]{1,20}-[0-9]{1,20}-[0-9a-f]{16}",
    "workdir": r"[0-9]{1,20}:[0-9]{1,20}",
    "from": r"0|[1-9][0-9]{0,3}",
    "upto": r"0|[1-9][0-9]{0,3}",
    "wait": r"[1-9][0-9]?",
}
IDENTITY_KEYS = ("op", "helper", "digest", "binding", "attempt", "scope", "login", "euid", "boot", "inv",
                 "unit", "keeper", "group", "gen", "input", "workdir")
KEEPER_KEYS = ("attempt", "binding", "scope", "login", "boot", "inv", "keeper", "group", "input", "gen",
               "workdir")
COMMANDS = {
    "PREPARE": ("attempt", "op", "digest", "binding", "scope", "login", "boot"),
    "IDENT": ("attempt", "binding"),
    "RELEASE": KEEPER_KEYS,
    "OBSERVE": KEEPER_KEYS + ("from", "upto"),
    "AWAIT": KEEPER_KEYS + ("wait",),
}
WANT = {"PREPARE": "PREPARED", "IDENT": "PREPARED", "RELEASE": "RELEASED", "OBSERVE": "OBSERVED",
        "AWAIT": "EXITED"}
MAX_WAIT = 90
OBSERVED_KEYS = ("from", "to", "state", "os_id", "os_version", "os_sha256")
RECORD_SHAPES = {
    "member-populated": 0, "admission-closed": 0, "recursive-empty": 0, "stop-requested": 0,
    "kill-observed": 0, "exit-observed": 1, "cleanup-recheck": 1, "cleanup-ack": 2,
}
STATES = ("ready", "consumed", "running", "terminal", "cleaned", "blocked")
TOKEN = re.compile(r"[\x21-\x7e]{1,128}", re.ASCII)
KEY = re.compile(r"[a-z0-9_]{1,16}", re.ASCII)
REASON = re.compile(r"[a-z][a-z-]{0,31}", re.ASCII)


class Refuse(Exception):
    """A definite refusal: this request changed nothing and dispatched nothing."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


class Unproved(Exception):
    """An observation did not establish the required fact."""


class Empty(Unproved):
    """The keeper closed the exchange without any answer."""


# What a failed client call may say about itself: where it was (a fixed stage) and a fixed category of the error.
# Never the text of an error, a path, an identity or any payload: only members of these two closed sets are written.
FAULT_STAGES = ("preflight", "scope", "workdir", "manager", "connect", "peer", "send", "read", "verify",
                "recheck", "frame", "wait", "tombstone", "prepare")
FAULT_CAUSES = ("timeout", "empty", "closed", "unproved", "os-error", "subprocess", "value")
STAGE = ["preflight"]


def at(stage):
    if stage not in FAULT_STAGES:
        raise ValueError("stage")
    STAGE[0] = stage


def fault_cause(error):
    if isinstance(error, (TimeoutError, subprocess.TimeoutExpired)):
        return "timeout"
    if isinstance(error, Empty):
        return "empty"
    if isinstance(error, ConnectionError):
        return "closed"
    if isinstance(error, Unproved):
        return "unproved"
    if isinstance(error, subprocess.SubprocessError):
        return "subprocess"
    if isinstance(error, OSError):
        return "os-error"
    return "value"


# ---------------------------------------------------------------------------------------------------------------
# Pure parts: request grammar, frame encoding, digests.
# ---------------------------------------------------------------------------------------------------------------


def operation_digest(helper_sha, attempt):
    text = "SWOP/1\nop=" + OP + "\nhelper=" + helper_sha + "\nattempt=" + attempt + "\n"
    return hashlib.sha256(text.encode("ascii")).hexdigest()


def token_for(attempt):
    return hashlib.sha256(("swretained-attempt/1\n" + attempt).encode("ascii")).hexdigest()[:32]


def unit_for(token):
    if not re.fullmatch(r"[0-9a-f]{32}", token):
        raise Unproved()
    return PREFIX + token + ".service"


def make_input_id(device, inode, digest):
    return "in-%d-%d-%s" % (device, inode, digest[:16])


def parse_request(raw):
    if type(raw) is not bytes or len(raw) > REQUEST_LIMIT or not raw.endswith(b"\n"):
        raise Refuse("request")
    try:
        text = raw.decode("ascii")
    except UnicodeError:
        raise Refuse("request") from None
    lines = text[:-1].split("\n")
    command = lines[0]
    if command not in COMMANDS or len(lines) - 1 != len(COMMANDS[command]):
        raise Refuse("request")
    values = {}
    for key, line in zip(COMMANDS[command], lines[1:]):
        name, separator, value = line.partition("=")
        if name != key or not separator or not re.fullmatch(PATTERNS[key], value, re.ASCII):
            raise Refuse("request")
        values[key] = value
    return command, values


def frame(kind, fields=(), records=()):
    lines = [PROTO + " " + kind]
    for key, value in fields:
        if not KEY.fullmatch(key) or not TOKEN.fullmatch(str(value)):
            raise Unproved()
        lines.append(key + "=" + str(value))
    for record in records:
        if not record or not all(TOKEN.fullmatch(str(part)) for part in record):
            raise Unproved()
        lines.append("r " + " ".join(str(part) for part in record))
    lines.append(PROTO + " END " + str(len(lines)))
    raw = ("\n".join(lines) + "\n").encode("ascii")
    if len(raw) > FRAME_LIMIT:
        raise Unproved()
    return raw


def parse_frame(raw):
    if type(raw) is not bytes or len(raw) > FRAME_LIMIT or not raw.endswith(b"\n"):
        raise Unproved()
    try:
        text = raw.decode("ascii")
    except UnicodeError:
        raise Unproved() from None
    lines = text[:-1].split("\n")
    if len(lines) < 2 or lines[-1] != PROTO + " END " + str(len(lines) - 1):
        raise Unproved()
    head = lines[0].split(" ")
    if len(head) != 2 or head[0] != PROTO or not re.fullmatch(r"[A-Z]{3,16}", head[1], re.ASCII):
        raise Unproved()
    fields = []
    records = []
    for line in lines[1:-1]:
        if line.startswith("r "):
            parts = line[2:].split(" ")
            if not all(TOKEN.fullmatch(part) for part in parts):
                raise Unproved()
            records.append(tuple(parts))
            continue
        key, separator, value = line.partition("=")
        if records or not separator or not KEY.fullmatch(key) or not TOKEN.fullmatch(value):
            raise Unproved()
        fields.append((key, value))
    if len({key for key, _ in fields}) != len(fields):
        raise Unproved()
    return head[1], fields, records


def check_records(records, start, stop):
    """Closed record grammar and a gapless, zero-based position run; semantics stay with the consumer."""
    if len(records) != stop - start:
        raise Unproved()
    previous = 0
    for offset, record in enumerate(records):
        if len(record) < 3 or record[2] not in RECORD_SHAPES or len(record) - 3 != RECORD_SHAPES[record[2]]:
            raise Unproved()
        if not all(re.fullmatch(r"0|[1-9][0-9]{0,15}", part) for part in record[:2]):
            raise Unproved()
        if int(record[0]) != start + offset or int(record[1]) <= previous:
            raise Unproved()
        previous = int(record[1])


OWNED_ORDER = ("sock", "spec", "helper.py")


def remove_owned_files(expected, stat_fn, unlink_fn):
    """Remove exactly the keeper's own three objects, each only while it is still the very object recorded at the
    start (type, device, inode), relative to the one pinned directory the callbacks are bound to. Nothing else is
    named, listed or removed; the first doubt stops everything and nothing is retried."""
    for name in OWNED_ORDER:
        info = stat_fn(name)
        if (stat.S_IFMT(info.st_mode), info.st_dev, info.st_ino) != tuple(expected[name]):
            raise Unproved()
        unlink_fn(name)
        try:
            stat_fn(name)
        except FileNotFoundError:
            continue
        raise Unproved()


def exit_fields(exited, same_directory, entries):
    """The report of a watcher that held a pidfd of the verified keeper: the exit and the final tombstone."""
    if not exited:
        return ("timeout", "unknown", "-")
    if not same_directory:
        return ("positive", "replaced", "-")
    if entries is None:
        return ("positive", "unknown", "-")
    if not entries:
        return ("positive", "empty", "0")
    return ("positive", "entries", str(len(entries)))


def exited_frame(checked, report):
    """EXITED is built only from an identity reply that finish_frame already verified against the live keeper."""
    kind, fields, records = parse_frame(checked)
    if kind == "REFUSED":
        return checked
    keys = [key for key, _ in fields]
    if kind != "PREPARED" or records or keys != list(IDENTITY_KEYS) + ["peer"]:
        raise Unproved()
    return frame("EXITED", fields + [("exit", report[0]), ("tombstone", report[1]), ("entries", report[2])])


def fault(stage, error):
    """The only description of a failed client call: two members of closed sets, built from the error's class alone."""
    return frame("FAULT", [("stage", stage if stage in FAULT_STAGES else "preflight"), ("cause", fault_cause(error))])


def refused(reason, origin=None):
    fields = [("reason", reason)]
    if origin is not None:
        fields.append(("origin", origin))
    return frame("REFUSED", fields)


# ---------------------------------------------------------------------------------------------------------------
# The keeper's state machine, over an abstract port (the real port is Linux-only; tests use a fake).
# ---------------------------------------------------------------------------------------------------------------


class Keeper:
    """Owns the journal. Observation is read-only; release is consumed once, before any effect."""

    def __init__(self, port, ident, clock=time.monotonic):
        self.port = port
        self.ident = dict(ident)
        self.clock = clock
        self.journal = []
        self.state = "ready"
        self.deadline = None
        self.stopping = False
        self.sample = None
        self.final_at = None
        self.finished = False

    def add(self, kind, *args):
        if len(self.journal) >= MAX_RECORDS:
            raise Unproved()
        position = len(self.journal)
        self.journal.append((position, position + 1, kind) + tuple(str(arg) for arg in args))
        return position + 1

    def block(self):
        self.state = "blocked"
        self.final_at = self.clock()

    def finish(self):
        """Source-owned cleanup of the keeper's own files, once, at the very end of its life.

        The workload's cleanup acknowledgement is NOT the end of the keeper: this runs only after the serving loop,
        never on a request, and a failure is reported and never retried.
        """
        if self.finished:
            return False
        self.finished = True
        try:
            self.port.remove_owned()
        except (OSError, Unproved):
            return False
        return True

    def release(self):
        if self.state != "ready":
            raise Refuse("consumed")
        # Consumption comes first and is never undone: nothing can release this keeper a second time.
        self.state = "consumed"
        touched = False
        try:
            self.port.check()
            # From here the host may change; a failure is a partial effect, not a clean refusal.
            touched = True
            self.port.spawn_gated()
            self.port.admit()
            self.port.verify_member()
            self.add("member-populated")
            self.add("admission-closed")
            self.deadline = self.clock() + WORK_SECONDS
            self.port.open_gate()
        except (OSError, Unproved):
            self.block()
            try:
                self.port.abort()
            except (OSError, Unproved):
                pass
            raise Refuse("partial-effect" if touched else "failed-before-dispatch") from None
        self.state = "running"

    def step(self):
        """Advance after the workload ended. Any doubt blocks the keeper: no retry and no further cleanup."""
        if self.state != "running":
            return
        try:
            status = self.port.poll_child()
            now = self.clock()
            if status is None:
                if not self.stopping and now >= self.deadline:
                    self.stopping = True
                    self.add("stop-requested")
                    self.port.kill_group()
                elif self.stopping and now >= self.deadline + KILL_SECONDS:
                    raise Unproved()
                return
            kind, value = status
            # The reaped status is a direct observation: record it before anything else can fail.
            if kind == "exit":
                self.add("exit-observed", value)
            elif kind == "signal" and value == 9:
                self.add("kill-observed")
            else:
                raise Unproved()
            self.state = "terminal"
            self.port.check()
            if kind == "exit" and value == 0:
                try:
                    self.sample = self.port.result()
                except (OSError, Unproved):
                    self.sample = None
            self.port.verify_empty()
            self.add("recursive-empty")
            self.port.recheck_input()
            recheck = self.add("cleanup-recheck", self.ident["input"])
            self.port.unlink_input()
            self.port.verify_input_absent()
            self.add("cleanup-ack", self.ident["input"], recheck)
            self.state = "cleaned"
            self.final_at = self.clock()
        except (OSError, Unproved):
            self.block()

    def reply(self, kind, extra=(), records=()):
        fields = [(key, self.ident[key]) for key in IDENTITY_KEYS] + list(extra)
        return frame(kind, fields, records)

    def observe(self, values):
        start = int(values["from"])
        stop = min(int(values["upto"]), len(self.journal))
        if start > stop:
            raise Refuse("range")
        sample = self.sample if self.sample is not None else ("-", "-", "-")
        extra = [("from", start), ("to", stop), ("state", self.state), ("os_id", sample[0]),
                 ("os_version", sample[1]), ("os_sha256", sample[2])]
        return self.reply("OBSERVED", extra, self.journal[start:stop])

    def handle(self, command, values):
        try:
            for key, value in values.items():
                if key in self.ident and self.ident[key] != value:
                    raise Refuse("identity")
            if command == "IDENT":
                return self.reply("PREPARED")
            if command == "RELEASE":
                self.release()
                return self.reply("RELEASED")
            if command == "OBSERVE":
                return self.observe(values)
            raise Refuse("request")
        except Refuse as refusal:
            return refused(refusal.reason, "keeper")


def finish_frame(raw, expected, peer, want):
    """Client side: accept a keeper reply only if its claims equal what the kernel and the caller expect."""
    kind, fields, records = parse_frame(raw)
    if kind == "REFUSED":
        names = [key for key, _ in fields]
        if names != ["reason"] and names != ["reason", "origin"] or records:
            raise Unproved()
        if not REASON.fullmatch(fields[0][1]):
            raise Unproved()
        return refused(fields[0][1], "keeper")
    if kind != want:
        raise Unproved()
    head = fields[:len(IDENTITY_KEYS)]
    if [key for key, _ in head] != list(IDENTITY_KEYS):
        raise Unproved()
    for key, value in head:
        if not re.fullmatch(PATTERNS[key], value, re.ASCII):
            raise Unproved()
        if key in expected and expected[key] != value:
            raise Unproved()
    identity = dict(head)
    if identity["unit"] != unit_for(token_for(identity["attempt"])):
        raise Unproved()
    rest = fields[len(IDENTITY_KEYS):]
    if kind == "OBSERVED":
        if [key for key, _ in rest] != list(OBSERVED_KEYS) or rest[2][1] not in STATES:
            raise Unproved()
        start, stop = int(rest[0][1]), int(rest[1][1])
        if not 0 <= start <= stop <= MAX_RECORDS:
            raise Unproved()
        check_records(records, start, stop)
        shaped = [rest[3][1], rest[4][1], rest[5][1]]
        plain = shaped == ["-", "-", "-"]
        if not plain and not (re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,31}", shaped[0], re.ASCII)
                              and re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,31}", shaped[1], re.ASCII)
                              and re.fullmatch(r"[0-9a-f]{64}", shaped[2], re.ASCII)):
            raise Unproved()
    elif rest or records:
        raise Unproved()
    return frame(kind, head + [("peer", peer)] + rest, records)


# ---------------------------------------------------------------------------------------------------------------
# Linux facts: bounded reads, pinned anchors, systemd and kernel proofs.
# ---------------------------------------------------------------------------------------------------------------


def identity_of(info):
    return (info.st_dev, info.st_ino)


class Anchor:
    """A fixed direct child, opened without following links and rechecked by name."""

    def __init__(self, parent, name, *, directory=False, writable=False):
        self.parent = parent
        self.name = name
        self.kind = stat.S_ISDIR if directory else stat.S_ISREG
        flags = os.O_WRONLY if writable else os.O_RDONLY
        self.fd = os.open(name, flags | os.O_NOFOLLOW | os.O_CLOEXEC
                          | (os.O_DIRECTORY if directory else 0), dir_fd=parent)
        try:
            self.key = identity_of(os.fstat(self.fd))
            self.check()
        except (OSError, Unproved):
            os.close(self.fd)
            raise

    def check(self):
        for info in (os.fstat(self.fd), os.stat(self.name, dir_fd=self.parent, follow_symlinks=False)):
            if not self.kind(info.st_mode) or info.st_nlink < 1 or identity_of(info) != self.key:
                raise Unproved()

    def read(self, limit):
        self.check()
        os.lseek(self.fd, 0, os.SEEK_SET)
        value = read_bounded(self.fd, limit)
        self.check()
        return value

    def write(self, value):
        self.check()
        if os.write(self.fd, value) != len(value):
            raise Unproved()
        self.check()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        os.close(self.fd)


def read_bounded(fd, limit):
    value = bytearray()
    while len(value) <= limit:
        block = os.read(fd, limit + 1 - len(value))
        if not block:
            return bytes(value)
        value.extend(block)
    raise Unproved()


def read_fixed(path, limit):
    with open(path, "rb") as source:
        return read_bounded(source.fileno(), limit)


def call(args, timeout=2):
    result = subprocess.run(args, env=ENV, timeout=timeout, check=True, stdin=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, stdout=subprocess.PIPE)
    if len(result.stdout) > LIMIT:
        raise Unproved()
    return result.stdout


def hexadecimal(value, pattern=r"[0-9a-f]{32}"):
    return isinstance(value, str) and bool(re.fullmatch(pattern, value)) and bool(value.strip("0"))


def start_ticks(pid):
    raw = read_fixed("/proc/%d/stat" % pid, 1024).decode("latin-1")
    tail = raw.rsplit(")", 1)[1].split()
    if len(tail) < 20 or not re.fullmatch(r"[0-9]{1,20}", tail[19]):
        raise Unproved()
    return tail[19]


def same_group(pid, group):
    if read_fixed("/proc/%s/cgroup" % pid, 256) != ("0::" + group + "\n").encode("ascii"):
        raise Unproved()


def context():
    boot = read_fixed("/proc/sys/kernel/random/boot_id", 40).decode("ascii").strip()
    if not re.fullmatch(UUID, boot):
        raise Unproved()
    own = tuple(identity_of(os.stat("/proc/self/ns/" + kind)) for kind in ("pid", "mnt", "cgroup"))
    manager = tuple(identity_of(os.stat("/proc/1/ns/" + kind)) for kind in ("pid", "mnt", "cgroup"))
    if own != manager:
        raise Unproved()
    return boot, own


def check_peer_support():
    """The kernel must hand out a pidfd for the peer of a connected socket; no PID-only fallback exists."""
    first, second = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        raw = first.getsockopt(socket.SOL_SOCKET, SO_PEERPIDFD, struct.calcsize("i"))
        pidfd = struct.unpack("i", raw)[0]
        try:
            info = read_fixed("/proc/self/fdinfo/%d" % pidfd, 512).decode("ascii")
        finally:
            os.close(pidfd)
        if ["Pid:\t%d" % os.getpid()] != [line for line in info.splitlines() if line.startswith("Pid:")]:
            raise Unproved()
    finally:
        first.close()
        second.close()


def preflight():
    try:
        if (sys.platform != "linux" or sys.version_info < (3, 12) or not hasattr(os, "pidfd_open")
                or not hasattr(signal, "pidfd_send_signal")):
            raise Unproved()
        if os.geteuid() != 0:
            raise Unproved()
        if read_fixed("/proc/1/comm", 32) != b"systemd\n":
            raise Unproved()
        fields = read_fixed("/etc/os-release", 4096).splitlines()
        if b"ID=ubuntu" not in fields or b'VERSION_ID="24.04"' not in fields:
            raise Unproved()
        mounts = read_fixed("/proc/self/mountinfo", 64 * 1024).splitlines()
        unified = [(left.split()[3:5], right.split()[0])
                   for left, right in (line.split(b" - ", 1) for line in mounts)
                   if right.split()[0] in (b"cgroup", b"cgroup2")]
        if unified != [([b"/", b"/sys/fs/cgroup"], b"cgroup2")]:
            raise Unproved()
        if not re.match(rb"255(?:[.( \n]|$)",
                        call([SYSTEMCTL, "--system", "show", "--property=Version", "--value"])):
            raise Unproved()
        check_peer_support()
        return context()
    except (OSError, Unproved, ValueError, IndexError, subprocess.SubprocessError, struct.error):
        raise Refuse("unsupported-host") from None


def process_facts(euid=None, uid=None, env=None, loginuid=None):
    """Numeric login UID and scope of this helper. Sudo evidence is the sudo-set UID, cross-checked with the kernel."""
    euid = os.geteuid() if euid is None else euid
    uid = os.getuid() if uid is None else uid
    env = os.environ if env is None else env
    if euid != 0:
        raise Refuse("not-root")
    sudo_uid = env.get("SUDO_UID")
    if sudo_uid is None:
        if uid != 0:
            raise Refuse("not-root")
        login, scope = 0, "root"
    else:
        if not re.fullmatch(r"[1-9][0-9]{0,9}", sudo_uid) or int(sudo_uid) >= 0xFFFFFFFF:
            raise Refuse("scope-mismatch")
        login, scope = int(sudo_uid), "sudo"
    if loginuid is None:
        try:
            loginuid = read_fixed("/proc/self/loginuid", 16).strip()
        except OSError:
            loginuid = b""
    # The kernel's audit login UID is the independent proof. Absent or unset (4294967295) leaves the numeric
    # login unproved, and the request is refused before anything is changed.
    if loginuid != str(login).encode("ascii"):
        raise Refuse("login-uid-unproved")
    return login, scope


def match_manager(raw, unit, invocation, pid):
    expected = dict(zip(PROPERTIES, (unit, invocation, "/system.slice/" + unit, str(pid),
                                    "active", "running", "yes")))
    if not hexadecimal(invocation) or not re.fullmatch(re.escape(PREFIX) + r"[0-9a-f]{32}\.service", unit):
        raise Unproved()
    try:
        lines = raw.decode("ascii").splitlines(keepends=True)
    except UnicodeError:
        raise Unproved() from None
    fields = [tuple(line[:-1].split("=", 1)) for line in lines if line.endswith("\n") and "=" in line]
    if len(lines) != len(expected) or len(fields) != len(expected) or dict(fields) != expected:
        raise Unproved()


def manager_show(unit):
    return call([SYSTEMCTL, "--system", "show", "--no-pager", "--property=" + ",".join(PROPERTIES), unit])


def population(raw):
    if len(raw) > 256 or not re.fullmatch(rb"(?:[a-z_]+ [01]\n)+", raw):
        raise Unproved()
    entries = [line.split() for line in raw.splitlines()]
    fields = dict(entries)
    if len(fields) != len(entries) or fields.keys() != {b"populated", b"frozen"} or fields[b"frozen"] != b"0":
        raise Unproved()
    return int(fields[b"populated"])


def members(anchor):
    raw = anchor.read(128)
    if raw and not re.fullmatch(rb"(?:[1-9][0-9]{0,8}\n)+", raw):
        raise Unproved()
    pids = [int(item) for item in raw.splitlines()]
    if len(pids) != len(set(pids)):
        raise Unproved()
    return set(pids)


def byte_from(fd, wanted, timeout=1):
    if not select.select([fd], [], [], timeout)[0] or os.read(fd, 1) != wanted:
        raise Unproved()


def one_byte(fd, value):
    if os.write(fd, value) != 1:
        raise Unproved()


def directory_fd(stack, path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_DIRECTORY)
    stack.callback(os.close, fd)
    return fd


def exclusive_file(parent, name, value):
    fd = os.open(name, os.O_WRONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_CREAT | os.O_EXCL, 0o600,
                 dir_fd=parent)
    try:
        if os.write(fd, value) != len(value):
            raise Unproved()
        os.fsync(fd)
        return identity_of(os.fstat(fd))
    finally:
        os.close(fd)


def private(anchor, mode):
    info = os.fstat(anchor.fd)
    if info.st_uid != 0 or stat.S_IMODE(info.st_mode) != mode:
        raise Unproved()


def check_run_filesystem(mountinfo, uid, mode):
    """The tombstone's lifetime is the boot only if /run is its own real tmpfs: the topmost mount at /run must be
    tmpfs, and the directory root-owned, not writable by anyone else. Anything else is refused before any write."""
    top = None
    for line in mountinfo.splitlines():
        try:
            left, right = line.split(b" - ", 1)
            point = left.split()[4]
            fstype = right.split()[0]
        except (ValueError, IndexError):
            continue
        if point == b"/run":
            top = fstype
    if top != b"tmpfs":
        raise Refuse("run-not-tmpfs")
    if uid != 0 or not stat.S_ISDIR(mode) or mode & 0o022:
        raise Refuse("run-not-root-owned")


def open_work(run, token, stack):
    work = stack.enter_context(Anchor(run, PREFIX + token, directory=True))
    private(work, 0o700)
    return work


def input_text(digest):
    return ("SWINPUT/1\nop=" + OP + "\ndigest=" + digest + "\n").encode("ascii")


class Peer:
    """The keeper as proved by the kernel on one connected socket: pidfd, start time and control group."""

    def __init__(self, pid, pidfd, ticks):
        self.pid = pid
        self.pidfd = pidfd
        self.ticks = ticks

    def check(self, unit):
        if select.select([self.pidfd], [], [], 0)[0]:
            raise Unproved()
        same_group(self.pid, "/system.slice/" + unit + "/control")
        if start_ticks(self.pid) != self.ticks or select.select([self.pidfd], [], [], 0)[0]:
            raise Unproved()


def peer_proof(sock, stack, unit, expected=None):
    pid, uid, _gid = struct.unpack("3i", sock.getsockopt(socket.SOL_SOCKET, SO_PEERCRED,
                                                          struct.calcsize("3i")))
    try:
        pidfd = struct.unpack("i", sock.getsockopt(socket.SOL_SOCKET, SO_PEERPIDFD, struct.calcsize("i")))[0]
    except OSError:
        raise Unproved() from None
    stack.callback(os.close, pidfd)
    info = read_fixed("/proc/self/fdinfo/%d" % pidfd, 512).decode("ascii")
    pids = [line.split(":", 1)[1].strip() for line in info.splitlines() if line.startswith("Pid:")]
    if uid != 0 or pid <= 0 or pids != [str(pid)]:
        raise Unproved()
    proof = Peer(pid, pidfd, start_ticks(pid))
    proof.check(unit)
    if expected is not None and (pid, proof.ticks) != expected:
        raise Unproved()
    return proof


# ---------------------------------------------------------------------------------------------------------------
# The real port of the keeper.
# ---------------------------------------------------------------------------------------------------------------


def summarize_os_release(raw):
    if not raw or len(raw) > OS_RELEASE_LIMIT:
        raise Unproved()
    try:
        text = raw.decode("ascii")
    except UnicodeError:
        raise Unproved() from None
    found = {}
    for line in text.splitlines():
        key, separator, value = line.partition("=")
        if separator and key in ("ID", "VERSION_ID"):
            value = value.strip().strip('"')
            if key in found or not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,31}", value, re.ASCII):
                raise Unproved()
            found[key] = value
    if found.keys() != {"ID", "VERSION_ID"}:
        raise Unproved()
    body = "id=%s\nversion=%s\nsha256=%s\n" % (found["ID"], found["VERSION_ID"], hashlib.sha256(raw).hexdigest())
    return body.encode("ascii")


def parse_result(raw):
    match = re.fullmatch(rb"id=([a-z0-9][a-z0-9._-]{0,31})\nversion=([a-z0-9][a-z0-9._-]{0,31})\n"
                         rb"sha256=([0-9a-f]{64})\n", raw)
    if match is None:
        raise Unproved()
    return tuple(part.decode("ascii") for part in match.groups())


def os_release_child(gate, proof, result):
    """The fork never executes anything else: one gated read of a fixed file, then exit."""
    try:
        for item in os.listdir("/proc/self/fd"):
            fd = int(item)
            if fd not in (gate, proof, result):
                try:
                    os.close(fd)
                except OSError:
                    pass
        one_byte(proof, b"B")
        byte_from(gate, b"G", timeout=WORK_SECONDS)
        raw = read_fixed("/etc/os-release", OS_RELEASE_LIMIT)
        body = summarize_os_release(raw)
        if os.write(result, body) != len(body):
            raise Unproved()
        os._exit(0)
    except (OSError, Unproved):
        pass
    finally:
        os._exit(125)


class Child:
    """A disposable direct child, held by a private gate and a pidfd; never reaped twice."""

    def __init__(self, stack):
        self.reaped = False
        for kind in (signal.SIGCHLD, signal.SIGTERM):
            if signal.getsignal(kind) != signal.SIG_DFL:
                raise Unproved()
        with ExitStack() as unused:
            gate_read, self.gate = os.pipe()
            unused.callback(os.close, gate_read)
            stack.callback(os.close, self.gate)
            self.proof, proof_write = os.pipe()
            stack.callback(os.close, self.proof)
            unused.callback(os.close, proof_write)
            result_read, result_write = os.pipe()
            self.result = result_read
            stack.callback(os.close, self.result)
            unused.callback(os.close, result_write)
            self.pid = os.fork()
            if self.pid == 0:
                os_release_child(gate_read, proof_write, result_write)
        self.pidfd = os.pidfd_open(self.pid)
        stack.callback(os.close, self.pidfd)
        byte_from(self.proof, b"B")

    def alive(self):
        if self.reaped or select.select([self.pidfd], [], [], 0)[0]:
            raise Unproved()


class LinuxPort:
    """The keeper's anchors: unit cgroup, the delegated workload group, the work directory and the one input."""

    def __init__(self, token, stack, boot_ns):
        self.stack = stack
        self.boot_ns = boot_ns
        self.unit_name = unit_for(token)
        self.invocation = os.environ.get("INVOCATION_ID")
        if not hexadecimal(self.invocation):
            raise Unproved()
        self.pid = os.getpid()
        self.group = "/system.slice/" + self.unit_name
        self.control_group = self.group + "/control"
        sys_fd = directory_fd(stack, "/sys/fs")
        self.mount = stack.enter_context(Anchor(sys_fd, "cgroup", directory=True))
        self.slice = stack.enter_context(Anchor(self.mount.fd, "system.slice", directory=True))
        self.unit = stack.enter_context(Anchor(self.slice.fd, self.unit_name, directory=True))
        self.control = stack.enter_context(Anchor(self.unit.fd, "control", directory=True))
        self.unit_procs = stack.enter_context(Anchor(self.unit.fd, "cgroup.procs"))
        self.run = directory_fd(stack, "/run")
        self.work = open_work(self.run, token, stack)
        os.mkdir("workload", mode=0o700, dir_fd=self.unit.fd)
        self.dir = stack.enter_context(Anchor(self.unit.fd, "workload", directory=True))
        for attr in ("events", "type", "procs", "kill"):
            setattr(self, attr, stack.enter_context(
                Anchor(self.dir.fd, "cgroup." + attr, writable=attr == "kill")))
        with Anchor(self.dir.fd, "cgroup.max.depth", writable=True) as depth:
            depth.write(b"0")
        self.depth = stack.enter_context(Anchor(self.dir.fd, "cgroup.max.depth"))
        self.input = stack.enter_context(Anchor(self.work.fd, "input"))
        content = self.input.read(256)
        self.digest = hashlib.sha256(content).hexdigest()
        self.input_id = make_input_id(self.input.key[0], self.input.key[1], self.digest)
        self.closed = False
        self.child = None
        self.operation = None
        self.check()

    def identity(self):
        return {"boot": self.boot_ns[0], "inv": self.invocation, "unit": self.unit_name,
                "keeper": "%d:%s" % (self.pid, start_ticks(self.pid)), "group": "cg-%d" % self.dir.key[1],
                "workdir": "%d:%d" % self.work.key, "input": self.input_id}

    def check(self):
        if context() != self.boot_ns:
            raise Unproved()
        match_manager(manager_show(self.unit_name), self.unit_name, self.invocation, self.pid)
        for anchor in (self.mount, self.slice, self.unit, self.control, self.work, self.dir, self.events,
                       self.type, self.procs, self.kill, self.depth):
            anchor.check()
        same_group("self", self.control_group)
        if members(self.unit_procs):
            raise Unproved()
        if self.type.read(32) != b"domain\n" or self.depth.read(32) != b"0\n":
            raise Unproved()

    def population(self):
        self.check()
        value = population(self.events.read(256))
        self.check()
        return value

    def child_live(self, parent_group=False):
        self.child.alive()
        same_group(self.child.pid, self.control_group if parent_group else self.group + "/workload")
        if members(self.procs) != (set() if parent_group else {self.child.pid}):
            raise Unproved()

    def spawn_gated(self):
        if self.child is not None or self.closed or members(self.procs):
            raise Unproved()
        self.child = Child(self.stack)
        self.check()
        self.child_live(parent_group=True)
        if self.population() != 0:
            raise Unproved()

    def admit(self):
        with Anchor(self.dir.fd, "cgroup.procs", writable=True) as writer:
            if writer.key != self.procs.key:
                raise Unproved()
            # Admission is consumed before the write and is never retried, even if the outcome is unclear.
            self.closed = True
            writer.write(str(self.child.pid).encode("ascii"))
        self.child_live()

    def verify_member(self):
        if not self.closed:
            raise Unproved()
        self.check()
        self.child_live()
        if self.population() != 1:
            raise Unproved()

    def open_gate(self):
        self.check()
        self.child_live()
        one_byte(self.child.gate, b"G")

    def poll_child(self):
        if self.child.reaped:
            raise Unproved()
        if not select.select([self.child.pidfd], [], [], 0)[0]:
            return None
        pid, code = os.waitpid(self.child.pid, os.WNOHANG)
        if pid != self.child.pid:
            raise Unproved()
        self.child.reaped = True
        if os.WIFEXITED(code):
            return ("exit", os.WEXITSTATUS(code))
        if os.WIFSIGNALED(code):
            return ("signal", os.WTERMSIG(code))
        return ("unexpected", 0)

    def result(self):
        return parse_result(read_bounded(self.child.result, RESULT_LIMIT))

    def kill_group(self):
        self.check()
        try:
            self.kill.write(b"1")
        except OSError:
            raise Unproved() from None
        self.check()

    def verify_empty(self):
        if not self.closed or members(self.procs):
            raise Unproved()
        deadline = time.monotonic() + 1
        while True:
            value = self.population()
            if value == 0:
                break
            if time.monotonic() >= deadline:
                raise Unproved()
            time.sleep(0.02)
        if members(self.procs):
            raise Unproved()
        self.check()

    def recheck_input(self):
        if not self.closed or members(self.procs) or self.population() != 0:
            raise Unproved()
        self.work.check()
        self.input.check()
        content = self.input.read(256)
        if hashlib.sha256(content).hexdigest() != self.digest or content != input_text(self.operation):
            raise Unproved()

    def unlink_input(self):
        self.work.check()
        self.input.check()
        os.unlink("input", dir_fd=self.work.fd)

    def verify_input_absent(self):
        try:
            os.stat("input", dir_fd=self.work.fd, follow_symlinks=False)
        except FileNotFoundError:
            return
        raise Unproved()

    def remember_owned(self):
        """The exact identities of the keeper's own objects, taken once, when they all exist."""
        self.owned = {}
        for name in OWNED_ORDER:
            info = os.stat(name, dir_fd=self.work.fd, follow_symlinks=False)
            self.owned[name] = (stat.S_IFMT(info.st_mode), info.st_dev, info.st_ino)

    def remove_owned(self):
        self.work.check()
        remove_owned_files(
            self.owned,
            lambda name: os.stat(name, dir_fd=self.work.fd, follow_symlinks=False),
            lambda name: os.unlink(name, dir_fd=self.work.fd),
        )

    def abort(self):
        if self.child is None or self.child.reaped:
            return
        try:
            self.kill.write(b"1")
        except OSError:
            pass
        try:
            signal.pidfd_send_signal(self.child.pidfd, signal.SIGKILL)
        except OSError:
            pass
        for _ in range(50):
            try:
                pid, _status = os.waitpid(self.child.pid, os.WNOHANG)
            except OSError:
                return
            if pid == self.child.pid:
                self.child.reaped = True
                return
            time.sleep(0.02)


# ---------------------------------------------------------------------------------------------------------------
# Keeper process, prepare and client modes.
# ---------------------------------------------------------------------------------------------------------------


def recv_request(conn, limit):
    """Clients half-close after the request, so the request ends at EOF; a stalled peer hits the timeout."""
    value = bytearray()
    while len(value) <= limit:
        block = conn.recv(limit + 1 - len(value))
        if not block:
            break
        value.extend(block)
    return bytes(value)


def serve_connection(keeper, conn):
    conn.settimeout(2)
    _pid, uid, _gid = struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, SO_PEERCRED,
                                                          struct.calcsize("3i")))
    if uid != 0:
        return
    raw = recv_request(conn, REQUEST_LIMIT)
    try:
        command, values = parse_request(raw)
        if command == "PREPARE":
            raise Refuse("request")
        reply = keeper.handle(command, values)
    except Refuse as refusal:
        reply = refused(refusal.reason, "keeper")
    conn.sendall(reply)
    try:
        conn.shutdown(socket.SHUT_WR)
    except OSError:
        pass


def serve(keeper, listener, clock=time.monotonic, limit=SERVE_SECONDS):
    end = clock() + limit
    while clock() < end:
        keeper.step()
        if keeper.final_at is not None and clock() - keeper.final_at >= LINGER_SECONDS:
            return
        if select.select([listener], [], [], 0.05)[0]:
            conn, _ = listener.accept()
            with conn:
                try:
                    serve_connection(keeper, conn)
                except (OSError, Unproved, ValueError):
                    pass


def keeper_main(token, source, helper_sha):
    boot_ns = preflight()
    with ExitStack() as stack:
        port = LinuxPort(token, stack, boot_ns)
        with Anchor(port.work.fd, "spec") as spec_file:
            command, spec = parse_request(spec_file.read(REQUEST_LIMIT))
        if command != "PREPARE" or token_for(spec["attempt"]) != token:
            raise Unproved()
        digest = operation_digest(helper_sha, spec["attempt"])
        if spec["digest"] != digest or port.digest != hashlib.sha256(input_text(digest)).hexdigest():
            raise Unproved()
        port.operation = digest
        with Anchor(port.work.fd, "helper.py") as copy:
            if hashlib.sha256(copy.read(HELPER_LIMIT)).hexdigest() != helper_sha:
                raise Unproved()
        # The keeper cannot see the SSH login: scope and login UID were verified by the prepare helper that
        # wrote the spec, and every client re-verifies them against its own process before it sends anything.
        ident = dict(port.identity(), op=OP, helper=helper_sha, digest=digest, binding=spec["binding"],
                     attempt=spec["attempt"], scope=spec["scope"], login=spec["login"], euid="0", gen="1")
        path = "/run/" + PREFIX + token + "/sock"
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        stack.callback(listener.close)
        previous = os.umask(0o177)
        try:
            listener.bind(path)
        finally:
            os.umask(previous)
        listener.listen(1)
        port.remember_owned()
        keeper = Keeper(port, ident)
        serve(keeper, listener)
        return 0 if keeper.finish() else 1


def unit_command(token):
    return [
        SYSTEMD_RUN, "--unit=" + unit_for(token), "--system", "--quiet", "--no-block", "--collect",
        "--service-type=exec", "--slice=system.slice", "--property=Delegate=yes",
        "--property=DelegateSubgroup=control", "--property=RuntimeMaxSec=%ds" % KEEPER_SECONDS,
        "--property=TimeoutStartSec=3s", "--property=TimeoutStopSec=2s", "--property=Restart=no",
        "--property=KillMode=control-group", "--property=SendSIGKILL=yes", "--property=UMask=0077", "--",
        PYTHON, "-I", "/run/" + PREFIX + token + "/helper.py", "--keeper", token,
    ]


def read_stream(sock):
    value = bytearray()
    while len(value) <= FRAME_LIMIT:
        block = sock.recv(FRAME_LIMIT + 1 - len(value))
        if not block:
            return bytes(value)
        value.extend(block)
    raise Unproved()


def exchange(sock_path, request, stack, unit, expected_peer):
    """One request on one connected socket whose peer the kernel proves to be the expected keeper."""
    at("connect")
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    stack.callback(sock.close)
    sock.settimeout(2)
    try:
        sock.connect(sock_path)
    except OSError:
        raise Refuse("keeper-unreachable") from None
    at("peer")
    try:
        peer = peer_proof(sock, stack, unit, expected_peer)
    except (OSError, Unproved, struct.error, UnicodeError):
        raise Refuse("peer-unproved") from None
    # From here on the keeper may have seen the request: a failure is no longer a refusal.
    at("send")
    sock.sendall(request)
    sock.shutdown(socket.SHUT_WR)
    at("read")
    reply = read_stream(sock)
    if not reply:
        raise Empty()
    at("verify")
    peer.check(unit)
    return peer, reply


def expected_identity(helper_sha, attempt, facts, values):
    login, scope = facts
    token = token_for(attempt)
    expected = {"op": OP, "helper": helper_sha, "digest": operation_digest(helper_sha, attempt),
                "binding": values["binding"], "attempt": attempt, "scope": scope, "login": str(login),
                "euid": "0", "unit": unit_for(token), "gen": "1"}
    for key in ("boot", "inv", "keeper", "group", "input", "workdir"):
        if key in values:
            expected[key] = values[key]
    return expected


def run_client(command, values, request, helper_sha):
    at("preflight")
    boot_ns = preflight()
    at("scope")
    facts = process_facts()
    if (str(facts[0]), facts[1]) != (values["login"], values["scope"]):
        raise Refuse("scope-mismatch")
    attempt = values["attempt"]
    token = token_for(attempt)
    unit = unit_for(token)
    if boot_ns[0] != values["boot"]:
        raise Refuse("boot-mismatch")
    pid_text, ticks = values["keeper"].split(":")
    with ExitStack() as stack:
        at("workdir")
        run = directory_fd(stack, "/run")
        try:
            work = open_work(run, token, stack)
        except (OSError, Unproved):
            raise Refuse("keeper-gone") from None
        if "%d:%d" % work.key != values["workdir"]:
            raise Refuse("workdir-mismatch")
        at("manager")
        try:
            match_manager(manager_show(unit), unit, values["inv"], int(pid_text))
        except (OSError, Unproved, subprocess.SubprocessError):
            raise Refuse("keeper-gone") from None
        peer, reply = exchange("/run/" + PREFIX + token + "/sock", request, stack, unit,
                               (int(pid_text), ticks))
        at("recheck")
        match_manager(manager_show(unit), unit, values["inv"], int(pid_text))
        at("frame")
        expected = expected_identity(helper_sha, attempt, facts, values)
        return finish_frame(reply, expected, "pidfd-v1:%d:%s" % (peer.pid, peer.ticks), WANT[command])


def run_await(command, values, request, helper_sha):
    """Read-only. Proves the original LIVE keeper (exact boot, invocation and identity, over a kernel-proved peer),
    keeps the pidfd of that very exchange, waits for the keeper's actual exit, and reports the final tombstone."""
    at("preflight")
    boot_ns = preflight()
    at("scope")
    facts = process_facts()
    if (str(facts[0]), facts[1]) != (values["login"], values["scope"]):
        raise Refuse("scope-mismatch")
    if boot_ns[0] != values["boot"]:
        raise Refuse("boot-mismatch")
    wait = int(values["wait"])
    if not 1 <= wait <= MAX_WAIT:
        raise Refuse("request")
    attempt = values["attempt"]
    token = token_for(attempt)
    unit = unit_for(token)
    pid_text, ticks = values["keeper"].split(":")
    with ExitStack() as stack:
        at("workdir")
        run = directory_fd(stack, "/run")
        try:
            work = open_work(run, token, stack)
        except (OSError, Unproved):
            raise Refuse("keeper-gone") from None
        if "%d:%d" % work.key != values["workdir"]:
            raise Refuse("workdir-mismatch")
        at("manager")
        try:
            match_manager(manager_show(unit), unit, values["inv"], int(pid_text))
        except (OSError, Unproved, subprocess.SubprocessError):
            raise Refuse("keeper-gone") from None
        peer, reply = exchange("/run/" + PREFIX + token + "/sock",
                               frame_request("IDENT", ("attempt", attempt), ("binding", values["binding"])),
                               stack, unit, (int(pid_text), ticks))
        at("frame")
        expected = expected_identity(helper_sha, attempt, facts, values)
        checked = finish_frame(reply, expected, "pidfd-v1:%d:%s" % (peer.pid, peer.ticks), "PREPARED")
        if parse_frame(checked)[0] == "REFUSED":
            return checked
        # The keeper is proved alive and identical. The pidfd of that very exchange now proves its actual exit.
        at("wait")
        exited = bool(select.select([peer.pidfd], [], [], wait)[0])
        at("tombstone")
        same_directory = False
        entries = None
        if exited:
            try:
                named = os.stat(PREFIX + token, dir_fd=run, follow_symlinks=False)
                same_directory = identity_of(named) == work.key and identity_of(os.fstat(work.fd)) == work.key
                if same_directory:
                    entries = sorted(os.listdir(work.fd))
            except FileNotFoundError:
                # The named directory is gone: that is not the expected tombstone.
                same_directory = False
            except OSError:
                # Not readable: nothing is claimed either way.
                same_directory = True
                entries = None
        return exited_frame(checked, exit_fields(exited, same_directory, entries))


def wait_running(unit):
    deadline = time.monotonic() + 5
    while True:
        try:
            props = dict(line.split("=", 1) for line in manager_show(unit).decode("ascii").splitlines()
                         if "=" in line)
            if props.get("ActiveState") == "active" and props.get("SubState") == "running":
                pid = int(props.get("MainPID", "0"))
                invocation = props.get("InvocationID", "")
                if pid > 0 and hexadecimal(invocation):
                    return pid, invocation
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
        if time.monotonic() >= deadline:
            raise Unproved()
        time.sleep(0.05)


def run_prepare(command, values, request, helper_sha, source):
    boot_ns = preflight()
    facts = process_facts()
    if (str(facts[0]), facts[1]) != (values["login"], values["scope"]):
        raise Refuse("scope-mismatch")
    # The expected boot was supplied independently: it is validated before the first host write.
    if boot_ns[0] != values["boot"]:
        raise Refuse("boot-mismatch")
    attempt = values["attempt"]
    digest = operation_digest(helper_sha, attempt)
    if values["digest"] != digest:
        raise Refuse("digest-mismatch")
    token = token_for(attempt)
    unit = unit_for(token)
    with ExitStack() as stack:
        run = directory_fd(stack, "/run")
        try:
            mountinfo = read_fixed("/proc/self/mountinfo", 64 * 1024)
        except (OSError, Unproved):
            raise Refuse("run-not-tmpfs") from None
        run_info = os.fstat(run)
        check_run_filesystem(mountinfo, run_info.st_uid, run_info.st_mode)
        try:
            os.mkdir(PREFIX + token, 0o700, dir_fd=run)
        except FileExistsError:
            raise Refuse("exists") from None
        work = open_work(run, token, stack)
        exclusive_file(work.fd, "helper.py", source)
        exclusive_file(work.fd, "spec", request)
        exclusive_file(work.fd, "input", input_text(digest))
        with Anchor(work.fd, "input") as made:
            input_id = make_input_id(made.key[0], made.key[1], hashlib.sha256(input_text(digest)).hexdigest())
        subprocess.run(unit_command(token), env=ENV, timeout=10, check=True, stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        pid, invocation = wait_running(unit)
        deadline = time.monotonic() + 8
        while True:
            try:
                ticks = start_ticks(pid)
                peer, reply = exchange("/run/" + PREFIX + token + "/sock",
                                       frame_request("IDENT", ("attempt", attempt), ("binding", values["binding"])),
                                       stack, unit, (pid, ticks))
                break
            except Refuse as refusal:
                if refusal.reason != "keeper-unreachable" or time.monotonic() >= deadline:
                    raise Unproved() from None
                time.sleep(0.05)
        match_manager(manager_show(unit), unit, invocation, pid)
        cgroup = os.stat("/sys/fs/cgroup/system.slice/" + unit + "/workload")
        expected = expected_identity(helper_sha, attempt, facts, values)
        expected.update(boot=boot_ns[0], inv=invocation, keeper="%d:%s" % (pid, ticks),
                        group="cg-%d" % cgroup.st_ino, input=input_id,
                        workdir="%d:%d" % identity_of(os.fstat(work.fd)))
        return finish_frame(reply, expected, "pidfd-v1:%d:%s" % (peer.pid, peer.ticks), "PREPARED")


def frame_request(command, *pairs):
    return (command + "\n" + "".join(key + "=" + value + "\n" for key, value in pairs)).encode("ascii")


def main(argv, source, request):
    helper_sha = hashlib.sha256(source).hexdigest()
    try:
        if len(source) > HELPER_LIMIT:
            return 2
        if len(argv) == 2 and argv[0] == "--keeper" and re.fullmatch(r"[0-9a-f]{32}", argv[1]):
            return keeper_main(argv[1], source, helper_sha)
        modes = {"prepare": "PREPARE", "release": "RELEASE", "observe": "OBSERVE", "await-exit": "AWAIT"}
        if len(argv) != 1 or argv[0] not in modes:
            return 2
        failed = False
        STAGE[0] = "preflight"
        try:
            command, values = parse_request(request)
            if command != modes[argv[0]]:
                raise Refuse("request")
            if hasattr(signal, "alarm"):
                signal.alarm(int(values["wait"]) + 15 if command == "AWAIT" else 40)
            if command == "PREPARE":
                at("prepare")
                out = run_prepare(command, values, request, helper_sha, source)
            elif command == "AWAIT":
                out = run_await(command, values, request, helper_sha)
            else:
                out = run_client(command, values, request, helper_sha)
        except Refuse as refusal:
            out = refused(refusal.reason, "helper")
        except (OSError, Unproved, ValueError, subprocess.SubprocessError, struct.error) as error:
            # The status stays non-zero, so nothing can read this as an answer. The frame only tells which stage
            # failed and in which fixed category; it carries no text of the error.
            out = fault(STAGE[0], error)
            failed = True
        sys.stdout.buffer.write(out)
        sys.stdout.buffer.flush()
        return 1 if failed else 0
    except (OSError, Unproved, Refuse, ValueError, subprocess.SubprocessError, struct.error):
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:], read_fixed(__file__, HELPER_LIMIT), b""))
`;

export const OS_READ_HELPER_SHA256 = createHash('sha256')
  .update(OS_READ_HELPER_SOURCE)
  .digest('hex');

/**
 * The only program text passed to `python3 -I -c`. It reads a header `SWRET/1 <length> <sha256>`, then exactly
 * that many bytes of helper source, checks the digest against the one on the command line, and runs `main`
 * with the rest of standard input as the (bounded) request. Anything unexpected ends with status 2 and no output.
 */
export const OS_READ_BOOT = [
  'import sys,hashlib',
  's=sys.stdin.buffer',
  'h=s.readline(80).split()',
  'if len(h)!=3 or h[0]!=b"SWRET/1" or not h[1].isdigit() or len(sys.argv)<3:sys.exit(2)',
  'n=int(h[1])',
  'if n<1 or n>200000 or h[2].decode("ascii","replace")!=sys.argv[1]:sys.exit(2)',
  'b=s.read(n)',
  'if len(b)!=n or hashlib.sha256(b).hexdigest()!=sys.argv[1]:sys.exit(2)',
  'g={"__name__":"swretained"}',
  'exec(compile(b,"swretained-helper","exec"),g)',
  'sys.exit(g["main"](sys.argv[2:],b,s.read(2049)))',
].join('\n');
