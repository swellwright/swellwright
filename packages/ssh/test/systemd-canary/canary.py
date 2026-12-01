"""One-shot synthetic systemd probe. Do not run outside a disposable VM."""

import argparse
import json
import os
import re
import secrets
import signal
import stat
import subprocess
import sys
import time
from pathlib import Path


PREFIX = "sw-a1a-p0-"
ROLES = ("natural", "failure", "stop")
RUN_ID = re.compile(PREFIX + r"[0-9a-f]{32}")
INVOCATION = re.compile(r"[0-9a-f]{32}")
OPT_IN = "SW_A1A_P0_DISPOSABLE"
MANAGER_ENV = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "SYSTEMD_COLORS": "0"}
FIELDS = ("Id", "Description", "InvocationID", "ControlGroup", "MainPID", "ActiveState",
          "SubState", "Result", "ExecMainCode", "ExecMainStatus")
LATE_OUTPUT = "fixed output after TERM and main exit"
REPORT_LIMIT = {"natural": 1280, "failure": 1280, "stop": 1500}
DIAG_CATEGORIES = {
    "cg": ("population", "empty", "boot_mismatch", "ns_mismatch", "context_unreadable",
           "fd_unreadable", "dir_missing", "dir_replaced", "dir_unreadable",
           "event_absent", "event_unreadable", "event_malformed", "v1_nested"),
    "id": ("match", "unbound", "no_reply", "bad_reply", "unit_other", "inv_missing", "inv_other"),
    "group": ("match", "missing", "other", "unavailable"),
    "result": ("success", "exit-code", "signal", "timeout", "missing", "other", "unavailable"),
    "post": ("missing", "unreadable", "inv_invalid", "inv_other", "fields_mismatch", "match"),
}


def note(diag, stream, category, elapsed_ms):
    if category not in DIAG_CATEGORIES[stream]:
        raise ValueError("unknown observation category")
    bucket = diag.setdefault(stream, {}).setdefault(category, [elapsed_ms, 0])
    bucket[1] = min(255, bucket[1] + 1)
    diag.setdefault("last", {})[stream] = category


def admitted(opt_in, platform, uid, pid1):
    return opt_in and platform == "linux" and uid == 0 and pid1 == "systemd"


def guard(opt_in):
    if not opt_in or sys.platform != "linux":
        raise ValueError("disposable Linux VM opt-in required")
    if not admitted(opt_in, sys.platform, os.geteuid(), read(Path("/proc/1/comm")).strip()):
        raise ValueError("root and systemd PID 1 required")
    if context() is None:
        raise ValueError("same PID and mount namespaces as PID 1 required")


def read(path, newline=None):
    with path.open(encoding="ascii", newline=newline) as handle:
        text = handle.read(65537)
    if len(text) > 65536:
        raise ValueError("evidence exceeds size limit")
    return text


def record(path, value):
    tmp = path.with_name(path.name + ".tmp")
    with tmp.open("x", encoding="ascii") as handle:
        handle.write(value)
    tmp.replace(path)


def root_for(token):
    if not RUN_ID.fullmatch(token):
        raise ValueError("invalid run identifier")
    return Path("/run") / token


def require_workspace(root):
    meta = root.lstat()
    if meta.st_uid != 0 or not stat.S_ISDIR(meta.st_mode) or stat.S_IMODE(meta.st_mode) != 0o700:
        raise ValueError("not a private canary workspace")


def unit(root, role):
    if root != root_for(root.name) or role not in (*ROLES, "observer"):
        raise ValueError("invalid canary unit")
    return f"{root.name}-{role}.service"


def description(root, role):
    return "Swellwright disposable canary " + unit(root, role)


def unit_command(root, role):
    name = unit(root, role)
    command = [
        "/bin/systemd-run", "--system", "--quiet", "--no-block", f"--unit={name}",
        f"--description={description(root, role)}", f"--setenv={OPT_IN}=yes",
        "--property=Type=exec", "--property=KillMode=control-group", "--property=SendSIGKILL=yes",
        "--property=Restart=no", "--property=Delegate=no", "--property=Slice=system.slice",
        "--property=TimeoutStartSec=5s", "--property=TimeoutStopSec=2s",
        "--property=UMask=0077", "--property=StandardOutput=null", "--property=StandardError=null",
        "--property=RuntimeMaxSec=" + ("100s" if role == "observer" else "20s"),
    ]
    worker = ["/usr/bin/python3", "-I", str(root / "canary.py")]
    if role != "observer":
        if role != "stop":
            command.append("--property=RemainAfterExit=yes")
        else:
            # Diagnostic outcome only. This hook is INSIDE the payload cgroup.
            command.append("--property=ExecStopPost=" + " ".join(worker + ["_post", root.name, role]))
    return command + ["--", *worker, "_observer" if role == "observer" else "_payload", root.name, role]


def run_manager(command):
    try:
        result = subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=2, env=MANAGER_ENV, check=False)
        if result.returncode == 0 and len(result.stdout) <= 4096:
            return result.stdout.decode("ascii")
    except (OSError, subprocess.TimeoutExpired, UnicodeError):
        # Deliberate: an absent or unusable manager reply is not an error here. It becomes None and callers treat
        # it as unavailable evidence (show_unit records no_reply); nothing is substituted and nothing is retried.
        pass
    return None


def show_unit(root, role, diag=None, invocation=None, elapsed=None):
    text = run_manager(["/bin/systemctl", "--system", "show",
                        *("--property=" + field for field in FIELDS), "--", unit(root, role)])
    values = {}
    identity = "no_reply" if text is None else "bad_reply"
    if text:
        for line in text.splitlines():
            key, sep, value = line.partition("=")
            if not sep or key not in FIELDS or key in values:
                values = {}
                break
            values[key] = value
    if values:
        if (values.get("Id"), values.get("Description")) != (unit(root, role), description(root, role)):
            identity, values = "unit_other", {}
        elif invocation is None:
            identity = "unbound"
        elif values.get("InvocationID") in (None, "", "0" * 32):
            identity = "inv_missing"
        else:
            identity = "match" if values["InvocationID"] == invocation else "inv_other"
    if diag is not None:
        ms = elapsed()
        note(diag, "id", identity, ms)
        group, result = "unavailable", "unavailable"
        if identity == "match":
            cg = values.get("ControlGroup", "")
            group = "missing" if not cg else "match" if cg == f"/system.slice/{unit(root, role)}" else "other"
            raw_result = values.get("Result", "")
            result = (
                raw_result if raw_result in ("success", "exit-code", "signal", "timeout")
                else "missing" if not raw_result else "other"
            )
        note(diag, "group", group, ms)
        note(diag, "result", result, ms)
    return values


def owned_invocation(root, role, invocation, values):
    return (
        bool(invocation and INVOCATION.fullmatch(invocation) and invocation != "0" * 32)
        and values.get("Id") == unit(root, role)
        and values.get("Description") == description(root, role)
        and values.get("InvocationID") == invocation
    )


def stop_owned(root, role, invocation, snapshot=None):
    if not invocation:
        return False
    values = snapshot() if snapshot is not None else show_unit(root, role)
    if not owned_invocation(root, role, invocation, values):
        return False
    # systemctl stop is name-based, not an atomic compare-and-stop. The VM must be exclusive.
    return run_manager(["/bin/systemctl", "--system", "--no-block", "stop",
                        "--", unit(root, role)]) is not None


def outcome(invocation, values):
    if not invocation or values.get("InvocationID") != invocation:
        return "unknown"
    state, sub = values.get("ActiveState"), values.get("SubState")
    if (state, sub) not in {("active", "exited"), ("failed", "failed")}:
        return "unknown"
    code, status, result = (values.get(k, "") for k in ("ExecMainCode", "ExecMainStatus", "Result"))
    if code == "1" and re.fullmatch(r"0|[1-9][0-9]{0,2}", status) and int(status) <= 255:
        if (state, result, status) == ("active", "success", "0") or (
            state == "failed" and result == "exit-code" and status != "0"
        ):
            return "exit:" + status
    if state == "failed" and code == "2" and status in {"9", "15"} and result in {"signal", "timeout"}:
        return "signal:" + status
    return "unknown"


def population(kind, text):
    if kind == "v2":
        populated = [row for row in text.splitlines() if row.split()[:1] == ["populated"]]
        if populated == ["populated 0"]:
            return "empty"
        if populated == ["populated 1"]:
            return "population"
    if kind == "v1":
        if text == "":
            return "empty"
        if all(re.fullmatch(r"[1-9][0-9]*", row) for row in text.splitlines()):
            return "population"
    return "unavailable"


def quiescent(samples, bound):
    # An unavailable observation breaks the chain; never infer absence from disappearance.
    return bound and samples[:1] == ["population"] and samples[-1:] == ["empty"] and (
        "unavailable" not in samples
    )


def membership(text, kind):
    matches = []
    for row in text.splitlines():
        index, sep, tail = row.partition(":")
        controllers, sep2, path = tail.partition(":")
        if sep and sep2 and ((kind == "v2" and index == "0" and not controllers) or
                             (kind == "v1" and controllers == "name=systemd")):
            matches.append(path)
    return matches[0] if len(matches) == 1 else None


def manager_mount(pid1, mounts):
    candidates = []
    for row in mounts.splitlines():
        left, sep, right = row.partition(" - ")
        pre, post = left.split(), right.split()
        if not sep or len(pre) < 6 or len(post) < 3 or pre[3] != "/":
            continue
        mount = pre[4]
        if mount not in ("/sys/fs/cgroup", "/sys/fs/cgroup/systemd", "/sys/fs/cgroup/unified"):
            continue
        if post[0] == "cgroup2" and mount == "/sys/fs/cgroup" and not membership(pid1, "v2"):
            return None
        if post[0] == "cgroup2" and membership(pid1, "v2"):
            candidates.append(("v2", Path(mount)))
        if post[0] == "cgroup" and "name=systemd" in post[2].split(",") and membership(pid1, "v1"):
            candidates.append(("v1", Path(mount)))
    v2 = [entry for entry in candidates if entry[0] == "v2"]
    choices = v2 or candidates
    return choices[0] if len(choices) == 1 else None


class NamespaceMismatch(ValueError):
    pass


def context():
    namespaces = ("pid", "mnt", "cgroup")
    current = tuple(os.readlink("/proc/self/ns/" + name) for name in namespaces)
    manager = tuple(os.readlink("/proc/1/ns/" + name) for name in namespaces)
    boot = read(Path("/proc/sys/kernel/random/boot_id")).strip()
    if current != manager:
        raise NamespaceMismatch("observer and manager namespaces differ")
    return (boot, current) if re.fullmatch(r"[0-9a-f-]{36}", boot) else None


def same_dir(fd, path):
    return directory_status(fd, path) == "same"


def directory_status(fd, path):
    try:
        first = os.fstat(fd)
    except OSError:
        return "fd_unreadable"
    try:
        second = path.lstat()
    except FileNotFoundError:
        return "dir_missing"
    except OSError:
        return "dir_unreadable"
    if first.st_nlink <= 0 or (first.st_dev, first.st_ino) != (second.st_dev, second.st_ino):
        return "dir_replaced"
    return "same"


def read_at(fd, name):
    handle = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=fd)
    with os.fdopen(handle, encoding="ascii") as source:
        text = source.read(4097)
    if len(text) > 4096:
        raise ValueError("cgroup evidence exceeds size limit")
    return text


def proc_cgroup(pid):
    return read(Path("/proc") / str(pid) / "cgroup")


def bind_group(values, root, role, case):
    invocation = values.get("InvocationID", "")
    cg = values.get("ControlGroup", "")
    if (
        not owned_invocation(root, role, invocation, values)
        or read(case / "invocation").strip() != invocation
        or cg != f"/system.slice/{unit(root, role)}"
    ):
        raise ValueError("payload identity not proved")
    main, child = values.get("MainPID", ""), read(case / "child-pid").strip()
    if main == child or not all(re.fullmatch(r"[1-9][0-9]{0,9}", pid) for pid in (main, child)):
        raise ValueError("member identities not proved")
    mount = manager_mount(proc_cgroup(1), read(Path("/proc/self/mountinfo")))
    if mount is None:
        raise ValueError("manager hierarchy not selected")
    kind, base = mount
    if any(membership(proc_cgroup(pid), kind) != cg for pid in (main, child)):
        raise ValueError("live members do not corroborate the manager hierarchy")
    if membership(proc_cgroup("self"), kind) != f"/system.slice/{unit(root, 'observer')}":
        raise ValueError("observer not in its own manager cgroup")
    path = base / cg.lstrip("/")
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        if set(read_at(fd, "cgroup.procs").splitlines()) != {main, child} or not same_dir(fd, path):
            raise ValueError("live member set not proved")
    except BaseException:
        os.close(fd)
        raise
    return kind, path, fd, invocation


def sample(kind, fd, path, original_context):
    try:
        current = context()
    except NamespaceMismatch:
        return "ns_mismatch"
    except (OSError, ValueError):
        return "context_unreadable"
    if current is None:
        return "context_unreadable"
    if current[0] != original_context[0]:
        return "boot_mismatch"
    if current[1] != original_context[1]:
        return "ns_mismatch"
    status = directory_status(fd, path)
    if status != "same":
        return status
    if kind == "v1":
        try:
            # This is a fixed, flat, non-delegated two-process fixture, not recursive v1 proof.
            if any(stat.S_ISDIR(os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode)
                   for name in os.listdir(fd)):
                return "v1_nested"
        except OSError:
            return "dir_unreadable"
    name = "cgroup.events" if kind == "v2" else "cgroup.procs"
    try:
        result = population(kind, read_at(fd, name))
    except FileNotFoundError:
        result = "event_absent"
    except OSError:
        result = "event_unreadable"
    except ValueError:
        result = "event_malformed"
    status = directory_status(fd, path)
    if status != "same":
        return status
    return "event_malformed" if result == "unavailable" else result


def wait_for(check, seconds):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if check():
            return True
        time.sleep(0.05)
    return False


def child(case, role):
    term = False
    parent = os.getppid()

    def on_term(_number, _frame):
        nonlocal term
        term = True

    if role == "stop":
        signal.signal(signal.SIGTERM, on_term)
    record(case / "ready", "ready\n")
    if role != "stop":
        return 0 if wait_for(lambda: (case / "release").is_file(), 14) else 71
    if wait_for(lambda: term, 14):
        if wait_for(lambda: os.getppid() != parent, 1):
            invocation = os.environ.get("INVOCATION_ID", "")
            if INVOCATION.fullmatch(invocation):
                record(case / "late-output", f"{invocation} {LATE_OUTPUT}\n")
        # Deliberately outlive the 2s stop deadline; self-exit even if the manager fails.
        time.sleep(5)
    return 71


def payload(root, role, case):
    invocation = os.environ.get("INVOCATION_ID", "")
    if not INVOCATION.fullmatch(invocation) or read(case / "input") != "synthetic input\n":
        return 71
    record(case / "invocation", invocation + "\n")
    proc = subprocess.Popen(
        ["/usr/bin/python3", "-I", str(root / "canary.py"), "_child", root.name, role],
        env={**MANAGER_ENV, OPT_IN: "yes", "INVOCATION_ID": invocation},
    )
    record(case / "child-pid", str(proc.pid) + "\n")
    if role == "stop":
        # The main process exits on systemd TERM while the child stays live.
        time.sleep(15)
        return 71
    if proc.wait(timeout=16) != 0:
        return 71
    return 0 if role == "natural" else 17


def stop_post(case):
    names = ("INVOCATION_ID", "SERVICE_RESULT", "EXIT_CODE", "EXIT_STATUS")
    fields = [os.environ.get(name, "") for name in names]
    if INVOCATION.fullmatch(fields[0]) and all(re.fullmatch(r"[A-Za-z0-9-]{1,24}", word)
                                               for word in fields[1:]):
        record(case / "stop-post", " ".join(fields) + "\n")


def marker_matches(path, *expected):
    try:
        return read(path, newline="") in expected
    except (OSError, ValueError):
        return False


def stop_post_status(path, invocation):
    try:
        text = read(path, newline="")
    except FileNotFoundError:
        return "missing"
    except (OSError, ValueError):
        return "unreadable"
    if text in (f"{invocation} timeout killed TERM\n", f"{invocation} timeout killed 15\n"):
        return "match"
    token = text.partition(" ")[0]
    if not INVOCATION.fullmatch(token) or token == "0" * 32:
        return "inv_invalid"
    return "inv_other" if token != invocation else "fields_mismatch"


def stop_manager_settled(root, role, invocation, values):
    return (
        owned_invocation(root, role, invocation, values)
        and values.get("ControlGroup") == f"/system.slice/{unit(root, role)}"
        and (values.get("ActiveState"), values.get("SubState"))
        in {("failed", "failed"), ("inactive", "dead")}
        and values.get("Result") == "timeout"
    )


def new_evidence(role):
    return {"scenario": role, "started": False, "hierarchy": "unknown",
            "outcome": "unknown", "stop_post": "unknown", "quiescent": False,
            "last_sample": "not-observed", "sample_ms": None, "pre_marker_empty_ms": None,
            "stop_requested": False, "stop_settled": False,
            "late_output": False, "cleanup": "not-authorized", "phase": "prepare", "diag": {}}


def inspect(root, role):
    case = root / role
    evidence = new_evidence(role)
    diag = evidence["diag"]
    epoch = time.monotonic()
    invocation = None
    fd = None

    def elapsed():
        return max(0, min(100_000, int((time.monotonic() - epoch) * 1000)))

    def snapshot():
        return show_unit(root, role, diag, invocation, elapsed)

    try:
        case.mkdir(mode=0o700)
        record(case / "input", "synthetic input\n")
        evidence["phase"] = "launch"
        if run_manager(unit_command(root, role)) is None:
            return evidence
        evidence["phase"] = "bind"
        if not wait_for(lambda: all((case / name).is_file()
                                   for name in ("ready", "child-pid", "invocation")), 6):
            return evidence
        original_context = context()
        if original_context is None:
            return evidence
        kind, path, fd, invocation = bind_group(snapshot(), root, role, case)

        def sample_state():
            reason = sample(kind, fd, path, original_context)
            note(diag, "cg", reason, elapsed())
            return reason if reason in ("population", "empty") else "unavailable"

        samples = [sample_state()]
        evidence["last_sample"] = samples[0]
        if samples != ["population"]:
            return evidence
        hierarchy = "hybrid-v2" if Path("/sys/fs/cgroup/unified") in path.parents else kind
        evidence.update({"started": True, "hierarchy": hierarchy,
                         "phase": "stop" if role == "stop" else "release"})
        start = time.monotonic()
        if role == "stop":
            if not stop_owned(root, role, invocation, snapshot):
                return evidence
            evidence["stop_requested"] = True
        else:
            record(case / "release", "release\n")
        evidence["phase"] = "observe"

        def observe_sample():
            state = sample_state()
            if state != samples[-1]:
                samples.append(state)
            evidence["last_sample"] = state
            evidence["sample_ms"] = int((time.monotonic() - start) * 1000)
            return state

        if role == "stop":
            def observe_stop():
                # Read markers even after a failed cgroup read. They are diagnostics, not a substitute.
                if evidence["stop_post"] == "unknown":
                    post = stop_post_status(case / "stop-post", invocation)
                    note(diag, "post", post, elapsed())
                    if post == "match":
                        evidence["stop_post"] = "timeout-after-main-term"
                        evidence["outcome"] = "signal:15"
                        diag["outcome"] = elapsed()
                if not evidence["late_output"]:
                    evidence["late_output"] = marker_matches(
                        case / "late-output", f"{invocation} {LATE_OUTPUT}\n"
                    )
                    if evidence["late_output"]:
                        diag["late"] = elapsed()
                marked = evidence["stop_post"] != "unknown"
                # A hook can publish its marker before exiting. Require a fresh manager
                # terminal observation BEFORE the post-marker kernel sample.
                settled = (
                    marked and "unavailable" not in samples
                    and stop_manager_settled(root, role, invocation, snapshot())
                )
                evidence["stop_settled"] = evidence["stop_settled"] or settled
                state = observe_sample()
                if not marked and state == "empty" and evidence["pre_marker_empty_ms"] is None:
                    evidence["pre_marker_empty_ms"] = evidence["sample_ms"]
                evidence["quiescent"] = settled and quiescent(samples, True)
                return (
                    marked and evidence["late_output"]
                    and (evidence["quiescent"] or "unavailable" in samples)
                )

            wait_for(observe_stop, 8)
        else:
            if wait_for(lambda: observe_sample() != "population", 8) and quiescent(samples, True):
                evidence["quiescent"] = True

            def terminal():
                evidence["outcome"] = outcome(invocation, snapshot())
                if evidence["outcome"] != "unknown":
                    diag["outcome"] = elapsed()
                    return True
                return False

            wait_for(terminal, 3)
        if evidence["quiescent"]:
            evidence["cleanup"] = "not-confirmed"
            # This is a fixed synthetic leaf, in the observer's exclusive attempt directory.
            (case / "input").unlink()
            evidence["cleanup"] = "removed"
        evidence["phase"] = "collected"
    except (OSError, ValueError, subprocess.SubprocessError):
        pass  # The last fixed phase is sufficient; never emit raw host data.
    finally:
        if fd is not None:
            os.close(fd)
        if invocation is not None:
            stop_owned(root, role, invocation, snapshot)
    return evidence


def report_row(evidence):
    text = json.dumps(evidence, sort_keys=True, ensure_ascii=True, separators=(",", ":")) + "\n"
    if len(text) > REPORT_LIMIT[evidence["scenario"]]:
        raise ValueError("normalized report exceeds row limit")
    return text


def observe_run(root):
    import fcntl

    fd = os.open(root / "initiator", os.O_RDONLY | os.O_NOFOLLOW)
    try:
        def released():
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return True
            except BlockingIOError:
                return False

        if not wait_for(released, 5):
            return 71
        for role in ROLES:
            evidence = inspect(root, role)
            record(root / (role + ".json"), report_row(evidence))
        record(root / "done", "observer finished\n")
    finally:
        os.close(fd)
    return 0


def main(argv):
    if argv[:1] in (["_observer"], ["_payload"], ["_post"], ["_child"]):
        action, token, role = argv
        guard(os.environ.get(OPT_IN) == "yes")
        root = root_for(token)
        require_workspace(root)
        if action == "_observer" and role == "observer":
            return observe_run(root)
        if role not in ROLES or (action == "_post" and role != "stop"):
            raise ValueError("invalid worker role")
        case = root / role
        if action == "_payload":
            return payload(root, role, case)
        if action == "_child":
            return child(case, role)
        if action == "_post":
            stop_post(case)
            return 0
        raise ValueError("invalid worker action")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--disposable-vm", action="store_true")
    parser.add_argument("action", choices=("start", "report"))
    parser.add_argument("run_id", nargs="?")
    args = parser.parse_args(argv)
    guard(args.disposable_vm)
    os.umask(0o077)
    if args.action == "start" and args.run_id is None:
        import fcntl

        root = root_for(PREFIX + secrets.token_hex(16))
        root.mkdir(mode=0o700)
        print(root.name, flush=True)
        fd = os.open(root / "initiator", os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        # The non-inheritable lease is held while the observer is recorded and started, and is closed explicitly on
        # every path once that has been attempted (it used to be released only by process exit). The observer
        # waits for the release and never needs a callback.
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            record(root / "canary.py", Path(__file__).read_text(encoding="ascii"))
            return 0 if run_manager(unit_command(root, "observer")) is not None else 71
        finally:
            os.close(fd)
    if args.action == "report" and args.run_id:
        root = root_for(args.run_id)
        require_workspace(root)
        for role in ROLES:
            path = root / (role + ".json")
            if path.is_file():
                row = read(path, newline="")
                if len(row) > REPORT_LIMIT[role] or row.count("\n") != 1 or not row.endswith("\n"):
                    raise ValueError("invalid report row")
                print(row, end="")
        print("observer finished" if (root / "done").is_file() else "incomplete", file=sys.stderr)
        return 0 if (root / "done").is_file() else 71
    raise ValueError("invalid canary action")


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (OSError, ValueError, subprocess.SubprocessError):
        sys.exit("canary refused or evidence unavailable")
