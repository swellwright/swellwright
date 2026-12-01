"""Offline-testable evidence canary for a disposable systemd VM."""

from contextlib import ExitStack
import json
import os
import re
import select
import secrets
import signal
import stat
import subprocess
import sys
import time

EXPECTED = {"natural": "exit_0", "failure": "exit_17", "stop": "signal_kill"}
OUTCOMES = ("exit_0", "exit_17", "signal_kill", "unexpected", "unknown")
LIMIT = 2048
PREFIX = "sw-retained-canary-"
SYSTEMCTL = "/usr/bin/systemctl"
PYTHON = "/usr/bin/python3"
PROPERTIES = ("Id", "InvocationID", "ControlGroup", "MainPID", "ActiveState",
              "SubState", "Delegate")
ENV = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "SYSTEMD_COLORS": "0"}


class Unproved(Exception):
    """An observation did not establish the required fact."""


class LedgerError(Exception):
    """A failed persistence attempt is never retried."""


def population(raw):
    if len(raw) > 256 or not re.fullmatch(rb"(?:[a-z_]+ [01]\n)+", raw):
        raise Unproved()
    entries = [line.split() for line in raw.splitlines()]
    fields = dict(entries)
    if len(fields) != len(entries) or fields.keys() != {b"populated", b"frozen"}:
        raise Unproved()
    if fields[b"frozen"] != b"0":
        raise Unproved()
    return int(fields[b"populated"])


def exact_sample(port, phase, pin, expected):
    actual_pin, value = port.observe(phase)
    if actual_pin != pin or type(value) is not int or value != expected:
        raise Unproved()


def unknown(name):
    return dict(case=name, started=False, requested=False, late=False,
                outcome="unknown", empty=False, cleanup="retained_or_unknown", state="unknown")


def execute_case(name, port, save):
    if name not in EXPECTED:
        raise Unproved()
    row = unknown(name)
    try:
        pin, value = port.observe("vacant")
        if pin is None or type(value) is not int or value != 0:
            raise Unproved()
        port.admit(pin)
        exact_sample(port, "admitted", pin, 1)
        row["started"] = True
        port.release(pin)
        if name == "stop":
            port.request(pin)
            row["requested"] = True
            port.late()
            row["late"] = True
            port.escalate(pin)
        row["outcome"] = port.reap()
        # Persist independent outcome before claiming quiescence or removing the input.
        save(row)
        if row["outcome"] != EXPECTED[name]:
            raise Unproved()
        exact_sample(port, "finished", pin, 0)
        row["empty"] = True
        save(row)
        port.cleanup(pin)
        row.update(state="complete", cleanup="removed")
    except (OSError, Unproved):
        # Fail closed, nothing weakened: any doubt keeps the row at the last state that was saved (never
        # "complete"), so the launcher cannot report success; nothing is retried here.
        pass
    save(row)
    return row


def clean_ledger(raw):
    def unique(pairs):
        value = dict(pairs)
        if len(value) != len(pairs):
            raise Unproved()
        return value

    if len(raw) > LIMIT:
        raise Unproved()
    try:
        rows = json.loads(raw.decode("ascii"), object_pairs_hook=unique)
    except (UnicodeError, ValueError, RecursionError):
        raise Unproved() from None
    if type(rows) is not list or len(rows) > len(EXPECTED):
        raise Unproved()
    for index, (case, row) in enumerate(zip(EXPECTED, rows)):
        if type(row) is not dict or row.keys() != {
            "case", "started", "requested", "late", "outcome", "empty", "cleanup", "state"
        }:
            raise Unproved()
        if row["case"] != case or row["outcome"] not in OUTCOMES:
            raise Unproved()
        started, requested, late, empty = (row[key] for key in (
            "started", "requested", "late", "empty"
        ))
        if any(type(bit) is not bool for bit in (started, requested, late, empty)):
            raise Unproved()
        if (requested and (case != "stop" or not started) or late and not requested
                or row["outcome"] != "unknown" and not started
                or empty and (not started or row["outcome"] != EXPECTED[case]
                              or (case == "stop" and not late))):
            raise Unproved()
        if (row["state"], row["cleanup"]) not in (
            ("unknown", "retained_or_unknown"), ("complete", "removed")
        ) or (row["state"] == "complete" and not empty) \
                or (row["state"] == "unknown" and index != len(rows) - 1):
            raise Unproved()
    return rows


def hexadecimal(value, pattern=r"[0-9a-f]{32}"):
    return isinstance(value, str) and re.fullmatch(pattern, value) and value.strip("0")


def unit_for(token):
    if not hexadecimal(token):
        raise Unproved()
    return f"{PREFIX}{token}.service"


def unit_command(token):
    return [
        "/usr/bin/systemd-run", f"--unit={unit_for(token)}", "--system", "--quiet",
        "--wait", "--collect", "--service-type=exec", "--slice=system.slice",
        "--property=Delegate=yes", "--property=DelegateSubgroup=control",
        "--property=RuntimeMaxSec=35s", "--property=TimeoutStartSec=3s",
        "--property=TimeoutStopSec=2s", "--property=Restart=no",
        "--property=KillMode=control-group", "--property=SendSIGKILL=yes",
        "--property=UMask=0077", "--",
        PYTHON, "-I", f"/run/{PREFIX}{token}/retained.py", "--internal-worker", token,
    ]


def match_manager(raw, unit, invocation, pid):
    expected = dict(zip(PROPERTIES, (unit, invocation, f"/system.slice/{unit}", str(pid),
                                    "active", "running", "yes")))
    if not hexadecimal(invocation) or not re.fullmatch(PREFIX + r"[0-9a-f]{32}\.service", unit):
        raise Unproved()
    try:
        lines = raw.decode("ascii").splitlines(keepends=True)
    except UnicodeError:
        raise Unproved() from None
    fields = [tuple(line[:-1].split("=", 1)) for line in lines
              if line.endswith("\n") and "=" in line]
    if len(lines) != len(expected) or len(fields) != len(expected) or dict(fields) != expected:
        raise Unproved()


def addressed_kill(check, write):
    check()
    try:
        write(b"1")
    except OSError:
        raise Unproved() from None
    check()


def identity(info):
    return (info.st_dev, info.st_ino)


class Anchor:
    """A fixed direct child, opened without following links, rechecked by name."""

    def __init__(self, parent, name, *, directory=False, writable=False):
        self.parent = parent
        self.name = name
        self.kind = stat.S_ISDIR if directory else stat.S_ISREG
        flags = os.O_WRONLY if writable else os.O_RDONLY
        self.fd = os.open(name, flags | os.O_NOFOLLOW | os.O_CLOEXEC
                          | (os.O_DIRECTORY if directory else 0), dir_fd=parent)
        try:
            self.key = identity(os.fstat(self.fd))
            self.check()
        except (OSError, Unproved):
            os.close(self.fd)
            raise

    def check(self):
        for info in (os.fstat(self.fd), os.stat(self.name, dir_fd=self.parent,
                                             follow_symlinks=False)):
            if not self.kind(info.st_mode) or info.st_nlink < 1 or identity(info) != self.key:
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


def call(args, timeout=1):
    result = subprocess.run(args, env=ENV, timeout=timeout, check=True, stdin=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, stdout=subprocess.PIPE)
    if len(result.stdout) > LIMIT:
        raise Unproved()
    return result.stdout


def context():
    boot = read_fixed("/proc/sys/kernel/random/boot_id", 40).decode("ascii").strip()
    if not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", boot):
        raise Unproved()
    own = tuple(identity(os.stat(f"/proc/self/ns/{kind}")) for kind in ("pid", "mnt", "cgroup"))
    manager = tuple(identity(os.stat(f"/proc/1/ns/{kind}")) for kind in ("pid", "mnt", "cgroup"))
    if own != manager:
        raise Unproved()
    return boot, own


def preflight():
    if (sys.platform != "linux" or os.geteuid() != 0 or not hasattr(os, "pidfd_open")
            or not hasattr(signal, "pidfd_send_signal")
            or read_fixed("/proc/1/comm", 32) != b"systemd\n"):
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
    return context()


def members(anchor):
    raw = anchor.read(128)
    if raw and not re.fullmatch(rb"(?:[1-9][0-9]{0,8}\n)+", raw):
        raise Unproved()
    pids = [int(item) for item in raw.splitlines()]
    if len(pids) != len(set(pids)):
        raise Unproved()
    return set(pids)


def same_group(pid, group):
    if read_fixed(f"/proc/{pid}/cgroup", 256) != f"0::{group}\n".encode("ascii"):
        raise Unproved()


def byte_from(fd, wanted, timeout=1):
    if not select.select([fd], [], [], timeout)[0] or os.read(fd, 1) != wanted:
        raise Unproved()


def one_byte(fd, value):
    if os.write(fd, value) != 1:
        raise Unproved()


def synthetic_child(case, gate, proof):
    """The fork never executes user code, reads an input file, or opens a service."""
    try:
        for item in os.listdir("/proc/self/fd"):
            fd = int(item)
            if fd not in (gate, proof):
                try:
                    os.close(fd)
                except OSError:
                    # Best effort only: this is hygiene for the fork's own descriptors. No verdict depends on it;
                    # the outcome is judged from the reaped status and the observed group, not from this loop.
                    pass
        signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM})
        one_byte(proof, b"B")
        byte_from(gate, b"G", timeout=5)
        if case != "stop":
            os._exit(0 if case == "natural" else 17)
        one_byte(proof, b"R")
        event = signal.sigtimedwait({signal.SIGTERM}, 4)
        if not event or event.si_signo != signal.SIGTERM or event.si_pid != os.getppid():
            raise Unproved()
        one_byte(proof, b"L")
        byte_from(gate, b"X", timeout=5)  # No one sends X.
    except (OSError, Unproved):
        # Fail closed: any doubt falls through to the fixed failure status below, never to a success status.
        pass
    finally:
        os._exit(125)


class Child:
    """A disposable, unreaped direct child, held by both a private gate and a pidfd."""

    def __init__(self, case, stack):
        self.pid = None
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
            self.pid = os.fork()
            if self.pid == 0:
                synthetic_child(case, gate_read, proof_write)
        self.pidfd = os.pidfd_open(self.pid)
        stack.callback(os.close, self.pidfd)
        byte_from(self.proof, b"B")

    def closed(self):
        if not self.reaped:
            raise Unproved()

    def alive(self):
        if self.reaped or select.select([self.pidfd], [], [], 0)[0]:
            raise Unproved()

    def reap(self):
        if self.reaped or not select.select([self.pidfd], [], [], 2)[0]:
            raise Unproved()
        pid, code = os.waitpid(self.pid, os.WNOHANG)
        if pid != self.pid:
            raise Unproved()
        self.reaped = True
        status = os.waitstatus_to_exitcode(code)
        return {0: "exit_0", 17: "exit_17", -signal.SIGKILL: "signal_kill"}.get(
            status, "unexpected")


def sample_with_liveness(check, read):
    check()
    raw = read()
    check()
    return population(raw)


def wait_empty(sample):
    deadline = time.monotonic() + 1
    while True:
        value = sample()
        if type(value) is not int or value not in (0, 1):
            raise Unproved()
        if value == 0:
            return value
        if time.monotonic() >= deadline:
            raise Unproved()
        time.sleep(0.02)


class Case:
    def __init__(self, host, name, stack):
        self.host = host
        self.name = name
        self.closed = False
        self.requested = False
        self.late_proof = False
        self.dir_name = f"workload-{name}"
        self.group = f"{host.group}/{self.dir_name}"
        self.input_name = f"input-{name}"
        self.stack = stack
        host.check()
        os.mkdir(self.dir_name, mode=0o700, dir_fd=host.unit.fd)
        self.dir = stack.enter_context(Anchor(host.unit.fd, self.dir_name, directory=True))
        for attr in ("events", "type", "procs", "kill"):
            setattr(self, attr, stack.enter_context(
                Anchor(self.dir.fd, f"cgroup.{attr}", writable=attr == "kill")))
        with Anchor(self.dir.fd, "cgroup.max.depth", writable=True) as depth:
            depth.write(b"0")
        self.depth = stack.enter_context(Anchor(self.dir.fd, "cgroup.max.depth"))
        self.input = synthetic_file(host.work, self.input_name, b"inert-canary-input\n", stack)
        self.child = None
        self.pin = (host.pin, self.dir.key, self.events.key, self.type.key, self.procs.key,
                    self.kill.key, self.depth.key)

    def check(self):
        self.host.check()
        self.dir.check()
        for anchor in (self.events, self.type, self.procs, self.kill, self.depth):
            anchor.check()
        if self.type.read(32) != b"domain\n" or self.depth.read(32) != b"0\n":
            raise Unproved()

    def state(self):
        return sample_with_liveness(self.check, lambda: self.events.read(256))

    def child_live(self, parent_group=False):
        self.child.alive()
        same_group(self.child.pid, self.host.control_group if parent_group else self.group)
        expected = set() if parent_group else {self.child.pid}
        if members(self.procs) != expected:
            raise Unproved()

    def observe(self, phase):
        if phase == "vacant":
            if self.child is not None or self.closed or members(self.procs):
                raise Unproved()
        elif phase == "admitted":
            if not self.closed:
                raise Unproved()
            self.child_live()
        elif phase in ("finished", "cleanup"):
            if not self.closed or members(self.procs):
                raise Unproved()
            self.child.closed()
        else:
            raise Unproved()
        pop = wait_empty(self.state) if phase == "finished" else self.state()
        if phase in ("finished", "cleanup") and members(self.procs):
            raise Unproved()
        self.check()
        return self.pin, pop

    def admit(self, pin):
        if pin != self.pin or self.closed or self.child is not None:
            raise Unproved()
        self.child = Child(self.name, self.stack)
        self.check()
        self.child_live(parent_group=True)
        if self.state() != 0:
            raise Unproved()
        with Anchor(self.dir.fd, "cgroup.procs", writable=True) as writer:
            if writer.key != self.procs.key:
                raise Unproved()
            # Consume enrollment BEFORE writing. No retry on ambiguous completion.
            self.closed = True
            writer.write(str(self.child.pid).encode("ascii"))
        self.child_live()

    def release(self, pin):
        self.require_child(pin)
        one_byte(self.child.gate, b"G")

    def require_child(self, pin):
        if not self.closed or pin != self.pin:
            raise Unproved()
        self.check()
        self.child_live()

    def request(self, pin):
        if self.name != "stop" or self.requested:
            raise Unproved()
        byte_from(self.child.proof, b"R")
        self.require_child(pin)
        self.requested = True
        signal.pidfd_send_signal(self.child.pidfd, signal.SIGTERM)

    def late(self):
        if not self.requested or self.late_proof:
            raise Unproved()
        byte_from(self.child.proof, b"L")
        self.late_proof = True

    def escalate(self, pin):
        if self.name != "stop" or not self.requested or not self.late_proof:
            raise Unproved()
        self.require_child(pin)
        # Post-write, the child may already be dead; only recheck the anchor.
        addressed_kill(self.check, self.kill.write)

    def reap(self):
        return self.child.reap()

    def cleanup(self, pin):
        self.host.work.check()
        self.input.check()
        if self.input.read(64) != b"inert-canary-input\n":
            raise Unproved()
        exact_sample(self, "cleanup", pin, 0)
        self.host.work.check()
        self.input.check()
        os.unlink(self.input_name, dir_fd=self.host.work.fd)
        try:
            os.stat(self.input_name, dir_fd=self.host.work.fd, follow_symlinks=False)
        except FileNotFoundError:
            return
        raise Unproved()


def directory_fd(stack, path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_DIRECTORY)
    stack.callback(os.close, fd)
    return fd


def exclusive_file(parent, name, value):
    fd = os.open(name, os.O_WRONLY | os.O_NOFOLLOW | os.O_CLOEXEC
                 | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=parent)
    try:
        if os.write(fd, value) != len(value):
            raise Unproved()
        os.fsync(fd)
        return identity(os.fstat(fd))
    finally:
        os.close(fd)


def synthetic_file(parent, name, value, stack):
    key = exclusive_file(parent.fd, name, value)
    anchor = stack.enter_context(Anchor(parent.fd, name))
    if key != anchor.key:
        raise Unproved()
    private(anchor, 0o600)
    return anchor


def private(anchor, mode):
    info = os.fstat(anchor.fd)
    if info.st_uid != 0 or stat.S_IMODE(info.st_mode) != mode:
        raise Unproved()


def open_work(run, token, stack):
    work = stack.enter_context(Anchor(run, f"{PREFIX}{token}", directory=True))
    private(work, 0o700)
    return work


class Host:
    """Controller stays in systemd's control sibling until the ledger is sealed."""

    def __init__(self, token, boot_ns, stack):
        self.boot_ns = boot_ns
        self.token = token
        self.unit_name = unit_for(token)
        self.invocation = os.environ.get("INVOCATION_ID")
        if not hexadecimal(self.invocation):
            raise Unproved()
        self.pid = os.getpid()
        self.group = f"/system.slice/{self.unit_name}"
        self.control_group = self.group + "/control"

        sys_fd = directory_fd(stack, "/sys/fs")
        self.mount = stack.enter_context(Anchor(sys_fd, "cgroup", directory=True))
        self.slice = stack.enter_context(Anchor(self.mount.fd, "system.slice", directory=True))
        self.unit = stack.enter_context(Anchor(self.slice.fd, self.unit_name, directory=True))
        self.control = stack.enter_context(Anchor(self.unit.fd, "control", directory=True))
        self.unit_procs = stack.enter_context(Anchor(self.unit.fd, "cgroup.procs"))
        self.run = directory_fd(stack, "/run")
        self.work = open_work(self.run, token, stack)
        self.pin = (boot_ns, self.unit_name, self.invocation, self.pid, self.mount.key,
                    self.slice.key, self.unit.key, self.control.key)
        self.check()

    def check(self):
        if context() != self.boot_ns:
            raise Unproved()
        match_manager(call([SYSTEMCTL, "--system", "show", "--no-pager",
                            "--property=" + ",".join(PROPERTIES), self.unit_name]),
                      self.unit_name, self.invocation, self.pid)
        for anchor in (self.mount, self.slice, self.unit, self.control, self.work):
            anchor.check()
        same_group("self", self.control_group)
        if members(self.unit_procs):
            raise Unproved()


def write_ledger(work, rows):
    """Closed schema and atomic replacement in one pinned, root-only workspace."""
    try:
        work.check()
        raw = json.dumps(rows, separators=(",", ":"), ensure_ascii=True).encode("ascii")
        clean_ledger(raw)
        key = exclusive_file(work.fd, "ledger-next", raw)
        work.check()
        with Anchor(work.fd, "ledger-next") as staged:
            private(staged, 0o600)
            if staged.key != key:
                raise Unproved()
            os.replace("ledger-next", "report.json", src_dir_fd=work.fd, dst_dir_fd=work.fd)
        os.fsync(work.fd)
        work.check()
    except (OSError, Unproved):
        raise LedgerError() from None


def run_cases(create, ledger):
    rows = []
    ledger(rows)
    for name in EXPECTED:
        with ExitStack() as case_stack:
            try:
                port = create(name, case_stack)
            except (OSError, Unproved):
                row = unknown(name)
                ledger(rows + [row])
                return 1
            row = execute_case(name, port, lambda current: ledger(rows + [current]))
            rows.append(row)
        if row["state"] != "complete":
            return 1
    return 0


def worker(token):
    boot_ns = preflight()
    if __file__ != f"/run/{PREFIX}{token}/retained.py":
        raise Unproved()
    with ExitStack() as stack:
        host = Host(token, boot_ns, stack)
        synthetic_file(host.work, "claimed", b"begin-once\n", stack)
        status = run_cases(lambda name, owned: Case(host, name, owned),
                           lambda rows: write_ledger(host.work, rows))
        host.check()
        return status


def launcher_status(code, rows):
    if code == 0 and tuple(row["case"] for row in rows) == tuple(EXPECTED) \
       and all(row["state"] == "complete" for row in rows):
        return 0
    return 1


def launch():
    preflight()
    token = secrets.token_hex(16)
    command = unit_command(token)
    with ExitStack() as stack:
        run = directory_fd(stack, "/run")
        os.mkdir(f"{PREFIX}{token}", 0o700, dir_fd=run)
        work = open_work(run, token, stack)
        source = read_fixed(__file__, 64 * 1024)
        exclusive_file(work.fd, "retained.py", source)
        result = subprocess.run(command, env=ENV, timeout=45, stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        work.check()
        with Anchor(work.fd, "report.json") as report:
            private(report, 0o600)
            rows = clean_ledger(report.read(LIMIT))
        for row in rows:
            print(json.dumps(row, separators=(",", ":"), ensure_ascii=True))
        return launcher_status(result.returncode, rows)


def main(args):
    try:
        if args == ["--disposable-vm"]:
            return launch()
        if len(args) == 2 and args[0] == "--internal-worker" and hexadecimal(args[1]):
            return worker(args[1])
        return 2
    except (OSError, Unproved, LedgerError, ValueError, subprocess.SubprocessError):
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
