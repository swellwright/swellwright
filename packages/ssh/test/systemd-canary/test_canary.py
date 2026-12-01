"""Offline only: no test invokes the CLI, systemd, or a real process probe."""

import json
import unittest
from contextlib import ExitStack
from pathlib import Path
from types import SimpleNamespace
from tempfile import TemporaryDirectory
from unittest.mock import patch

import canary


class PolicyTests(unittest.TestCase):
    def test_guard_refuses_without_all_disposable_prerequisites(self):
        self.assertTrue(canary.admitted(True, "linux", 0, "systemd"))
        for args in [
            (False, "linux", 0, "systemd"),
            (True, "win32", 0, "systemd"),
            (True, "linux", 1000, "systemd"),
            (True, "linux", 0, "init"),
        ]:
            with self.subTest(args=args):
                self.assertFalse(canary.admitted(*args))

    def test_unit_command_is_fixed_and_bounded(self):
        root = Path("/run/sw-a1a-p0-" + "a" * 32)
        cmd = canary.unit_command(root, "stop")
        self.assertIn("--unit=sw-a1a-p0-" + "a" * 32 + "-stop.service", cmd)
        self.assertIn("--property=KillMode=control-group", cmd)
        self.assertIn("--property=TimeoutStopSec=2s", cmd)
        self.assertIn("--property=SendSIGKILL=yes", cmd)
        self.assertIn("--property=RuntimeMaxSec=20s", cmd)
        self.assertIn("--property=Restart=no", cmd)
        self.assertIn("--property=Delegate=no", cmd)
        self.assertIn("--no-block", cmd)
        self.assertEqual(
            cmd[cmd.index("--") + 1 :],
            ["/usr/bin/python3", "-I", str(root / "canary.py"), "_payload", root.name, "stop"],
        )
        for rejected_root, rejected_role in [
            (Path("/run/unrelated"), "stop"),
            (root, "unrelated.service"),
        ]:
            with self.assertRaises(ValueError):
                canary.unit_command(rejected_root, rejected_role)

    def test_control_never_addresses_a_unit_without_an_ownership_match(self):
        root = Path("/run/sw-a1a-p0-" + "a" * 32)
        original = "a" * 32
        owned = {"Id": canary.unit(root, "stop"), "Description": canary.description(root, "stop"),
                 "InvocationID": original}
        for observed in [{}, {**owned, "Description": "Other unit"}, {**owned, "Id": "other.service"}]:
            with patch.object(canary, "show_unit", return_value=observed):
                with patch.object(canary, "run_manager") as manager:
                    self.assertFalse(canary.stop_owned(root, "stop", original))
                    manager.assert_not_called()

    def test_request_and_emergency_stop_never_target_a_replaced_or_unbound_invocation(self):
        original = "a" * 32
        # Expected number of real stop requests sent to the fake manager.
        for binding, current, requests in [
            ("absent", original, 0),
            ("bound", "b" * 32, 0),
            ("bound", original, 1),
        ]:
            with self.subTest(binding=binding, current=current), TemporaryDirectory() as tmp:
                root = Path(tmp)
                label = "sw-a1a-p0-fixture-stop.service"
                desc = "Swellwright disposable canary " + label
                observed = [
                    {"Id": label, "Description": desc, "InvocationID": original},
                    {"Id": label, "Description": desc, "InvocationID": current},
                    # Even if the first request was admitted, never stop this label again.
                    {"Id": label, "Description": desc, "InvocationID": "c" * 32},
                ]
                with ExitStack() as stack:
                    for name, value in {
                        "unit_command": ["fixed-fixture"],
                        "unit": label,
                        "description": desc,
                        "context": ("boot-fixture", ("pid-fixture",)),
                    }.items():
                        stack.enter_context(patch.object(canary, name, return_value=value))
                    stack.enter_context(patch.object(canary, "os", wraps=canary.os)).close.return_value = None
                    stack.enter_context(patch.object(canary, "wait_for", side_effect=lambda _fn, s: s == 6))
                    stack.enter_context(patch.object(canary, "show_unit", side_effect=observed))
                    stack.enter_context(patch.object(canary, "sample", return_value="population"))
                    bind = stack.enter_context(patch.object(canary, "bind_group"))
                    if binding == "bound":
                        bind.return_value = ("v2", root, 42, original)
                    else:
                        bind.side_effect = ValueError("fixture not bound")
                    manager = stack.enter_context(patch.object(canary, "run_manager", return_value=""))
                    evidence = canary.inspect(root, "stop")
                calls = [call.args[0] for call in manager.call_args_list if "stop" in call.args[0]]
                self.assertEqual(len(calls), requests)
                self.assertEqual(evidence["stop_requested"], bool(requests))


class EvidenceTests(unittest.TestCase):
    def test_stop_keeps_polling_for_exact_bound_markers_but_requires_post_marker_emptiness(self):
        invocation = "a" * 32
        valid = f"{invocation} timeout killed TERM\n".encode("ascii")
        post_empty = ["population", "empty", "population", "empty", "empty"]
        for marker, samples, manager_state, proved in [
            (valid, ["population", "empty", "population", "dir_missing"], "settled", False),
            (valid, post_empty, "settled", True),
            (valid, post_empty, "hook-running", False),
            (valid, post_empty, "different-invocation", False),
            (valid, post_empty, "absent", False),
            (valid, ["population", "empty", "dir_missing", "empty", "empty"], "settled", False),
            (valid + b"\n", post_empty, "settled", False),
            (valid.replace(b"timeout", b"success"), post_empty, "settled", False),
            (valid.replace(b"a", b"b", 1), post_empty, "settled", False),
            (valid.replace(b"\n", b"\r\n"), post_empty, "settled", False),
        ]:
            label = "sw-a1a-p0-fixture-stop.service"
            desc = "Swellwright disposable canary " + label
            state = {
                "Id": label, "Description": desc, "ControlGroup": "/system.slice/" + label,
                "InvocationID": "b" * 32 if manager_state == "different-invocation" else invocation,
                "ActiveState": "deactivating" if manager_state == "hook-running" else "failed",
                "SubState": "stop-post" if manager_state == "hook-running" else "failed",
                "Result": "timeout",
            }
            with self.subTest(samples=samples, marker=marker, state=manager_state), TemporaryDirectory() as tmp:
                root = Path(tmp)
                case = root / "stop"

                def clock(predicate, seconds):
                    if seconds == 6:
                        return True
                    for tick in range(5):
                        if tick == 3:
                            (case / "stop-post").write_bytes(marker)
                        if tick == 4:
                            (case / "late-output").write_bytes(
                                f"{invocation} fixed output after TERM and main exit\n".encode("ascii")
                            )
                        if predicate():
                            return True
                    return False

                with ExitStack() as stack:
                    for name, value in {
                        "unit_command": ["fixed-fixture"],
                        "unit": label,
                        "description": desc,
                        "run_manager": "",
                        "show_unit": {} if manager_state == "absent" else state,
                        "stop_owned": True,
                        "context": ("boot-fixture", ("pid-fixture",)),
                        "bind_group": ("v2", root, 42, invocation),
                    }.items():
                        stack.enter_context(patch.object(canary, name, return_value=value))
                    # Once missing, the sample can stay missing without affecting diagnostic polls.
                    values = iter(samples)
                    stack.enter_context(
                        patch.object(canary, "sample", side_effect=lambda *args: next(values, samples[-1]))
                    )
                    stack.enter_context(patch.object(canary, "wait_for", side_effect=clock))
                    stack.enter_context(patch.object(canary, "os", wraps=canary.os)).close.return_value = None
                    evidence = canary.inspect(root, "stop")
                self.assertEqual(
                    evidence["stop_post"], "timeout-after-main-term" if marker == valid else "unknown"
                )
                self.assertEqual(evidence["outcome"], "signal:15" if marker == valid else "unknown")
                self.assertTrue(evidence["late_output"])
                self.assertEqual(evidence["quiescent"], proved)
                self.assertEqual(evidence["cleanup"], "removed" if proved else "not-authorized")
                self.assertEqual((case / "input").exists(), not proved)
                self.assertTrue((case / "late-output").exists())
                self.assertIsNotNone(evidence["pre_marker_empty_ms"])
                self.assertIn("missing", evidence["diag"]["post"])
                self.assertIn(
                    "match" if marker == valid else
                    "inv_other" if marker.startswith(b"b") else "fields_mismatch",
                    evidence["diag"]["post"],
                )
                self.assertIn("late", evidence["diag"])
                self.assertEqual("outcome" in evidence["diag"], marker == valid)
                if "dir_missing" in samples:
                    self.assertIn("dir_missing", evidence["diag"]["cg"])

    def test_fake_lifecycle_does_not_couple_cleanup_to_known_outcome_or_absent_unit(self):
        cases = [
            ("natural", "dir_missing", "exit:0", False),
            ("failure", "empty", "unknown", True),
            ("stop", "population", "unknown", False),
        ]
        for role, observed, terminal, removed in cases:
            with self.subTest(role=role), TemporaryDirectory() as tmp:
                root = Path(tmp)
                with ExitStack() as stack:
                    for name, value in {
                        "unit_command": ["fixed-fixture"],
                        "run_manager": "",
                        "show_unit": {},
                        "stop_owned": True,
                        "context": ("boot-fixture", ("pid-fixture",)),
                        "bind_group": ("v2", root, 42, "a" * 32),
                        "outcome": terminal,
                    }.items():
                        stack.enter_context(patch.object(canary, name, return_value=value))
                    stack.enter_context(patch.object(canary, "sample", side_effect=["population", observed]))
                    # Replace only the polling clock: for observation and outcome,
                    # take one real policy sample before returning the fake deadline.
                    def clock(predicate, seconds):
                        if seconds == 6:
                            (root / role / "out").write_text("synthetic output\n", encoding="ascii")
                            return True
                        return predicate()

                    stack.enter_context(patch.object(canary, "wait_for", side_effect=clock))
                    close = stack.enter_context(patch.object(canary.os, "close"))
                    evidence = canary.inspect(root, role)
                    close.assert_called_once_with(42)
                self.assertEqual(evidence["quiescent"], removed)
                self.assertEqual(evidence["outcome"], terminal)
                self.assertEqual(evidence["cleanup"], "removed" if removed else "not-authorized")
                self.assertEqual((root / role / "input").exists(), not removed)
                self.assertTrue((root / role / "out").exists())
                self.assertEqual("outcome" in evidence["diag"], terminal != "unknown")

    def test_unavailable_reasons_describe_the_failed_observation(self):
        bound = ("boot-fixture", ("pid-fixture",))
        directory = SimpleNamespace(st_dev=3, st_ino=4, st_nlink=2)
        replacement = SimpleNamespace(st_dev=3, st_ino=5, st_nlink=2)
        # Probes use only doubles for platform interactions, including error details.
        for now, fd, path, event, want in [
            (("different-boot", bound[1]), directory, directory, "", "boot_mismatch"),
            ((bound[0], ("different-ns",)), directory, directory, "", "ns_mismatch"),
            (OSError("fixture"), directory, directory, "", "context_unreadable"),
            (bound, OSError("fixture"), directory, "", "fd_unreadable"),
            (bound, directory, FileNotFoundError("fixture"), "", "dir_missing"),
            (bound, directory, replacement, "", "dir_replaced"),
            (bound, directory, directory, FileNotFoundError("fixture"), "event_absent"),
            (bound, directory, directory, PermissionError("fixture"), "event_unreadable"),
            (bound, directory, directory, "populated nope\n", "event_malformed"),
            (bound, directory, directory, "populated 0\n", "empty"),
            (bound, directory, directory, "populated 1\n", "population"),
        ]:
            with self.subTest(want=want), ExitStack() as stack:
                fake_path = stack.enter_context(patch.object(canary.Path, "lstat"))
                stack.enter_context(patch.object(canary, "os", wraps=canary.os)).fstat.configure_mock(
                    **({"side_effect": fd} if isinstance(fd, Exception) else {"return_value": fd})
                )
                for mock, value in [
                    (stack.enter_context(patch.object(canary, "context")), now),
                    (fake_path, path),
                    (stack.enter_context(patch.object(canary, "read_at")), event),
                ]:
                    if isinstance(value, Exception):
                        mock.side_effect = value
                    else:
                        mock.return_value = value
                self.assertEqual(canary.sample("v2", 42, Path("/fixture"), bound), want)

    def test_manager_transitions_are_counted_without_exporting_property_values(self):
        root = Path("/run/sw-a1a-p0-" + "a" * 32)
        role = "stop"
        invocation = "b" * 32
        header = (
            f"Id={canary.unit(root, role)}\nDescription={canary.description(root, role)}\n"
            f"InvocationID={invocation}\n"
        )
        replies = [
            header + f"ControlGroup=/system.slice/{canary.unit(root, role)}\nResult=success\n",
            header + "ControlGroup=\nResult=timeout\n",
            header + "ControlGroup=/synthetic-unexpected-path\nResult=synthetic-unexpected-result\n",
            None,
            None,
            "Id=a\nId=b\n",
            header.replace(invocation, "c" * 32),
        ]
        diag = {}
        with patch.object(canary, "run_manager", side_effect=replies):
            for i in range(len(replies)):
                canary.show_unit(root, role, diag, invocation, lambda: i * 10)
        self.assertEqual(diag["id"], {
            "match": [0, 3], "no_reply": [30, 2], "bad_reply": [50, 1], "inv_other": [60, 1],
        })
        self.assertEqual(diag["group"], {
            "match": [0, 1], "missing": [10, 1], "other": [20, 1], "unavailable": [30, 4],
        })
        self.assertEqual(diag["result"], {
            "success": [0, 1], "timeout": [10, 1], "other": [20, 1], "unavailable": [30, 4],
        })
        self.assertEqual(diag["last"]["id"], "inv_other")
        self.assertNotIn("synthetic-unexpected", json.dumps(diag))

    def test_full_normalized_ledger_fits_below_four_kib(self):
        rows = []
        for role in canary.ROLES:
            e = canary.new_evidence(role)
            diag = e["diag"]
            for stream, categories in canary.DIAG_CATEGORIES.items():
                if stream == "post" and role != "stop":
                    continue
                for category in sorted(categories, key=len):
                    for _ in range(260):
                        canary.note(diag, stream, category, 100_000)
                    self.assertEqual(diag[stream][category], [100_000, 255])
            diag["outcome"] = 100_000
            e.update(sample_ms=100_000, hierarchy="hybrid-v2", outcome="exit:255")
            if role == "stop":
                diag["late"] = 100_000
                e.update(pre_marker_empty_ms=100_000, stop_post="timeout-after-main-term",
                         outcome="signal:15")
            rows.append(canary.report_row(e))
        report = "".join(rows)
        self.assertEqual(len(report.splitlines()), 3)
        self.assertLess(len(report.encode("ascii")), 4096)

    def test_path_disappearance_after_kernel_read_invalidates_empty_sample(self):
        boot = ("boot-fixture", ("pid-fixture",))
        for final_identity, vanished_during_read in [
            ("dir_replaced", False), ("dir_missing", False), ("dir_missing", True),
        ]:
            with self.subTest(
                final_identity=final_identity, vanished_during_read=vanished_during_read
            ), ExitStack() as stack:
                stack.enter_context(patch.object(canary, "context", return_value=boot))
                stack.enter_context(patch.object(canary, "directory_status", side_effect=["same", final_identity]))
                probe = stack.enter_context(patch.object(canary, "read_at", return_value="populated 0\n"))
                if vanished_during_read:
                    probe.side_effect = FileNotFoundError("fixture only")
                self.assertEqual(canary.sample("v2", 42, Path("/fixture"), boot), final_identity)

    def test_only_bound_positive_empty_observation_allows_addressed_cleanup(self):
        for samples, bound, expected in [
            (["population", "empty"], True, True),
            (["population", "unavailable"], True, False),
            (["population"], True, False),
            (["empty"], True, False),
            (["population", "empty"], False, False),
            (["population", "unavailable", "empty"], True, False),
        ]:
            with self.subTest(samples=samples, bound=bound):
                self.assertEqual(canary.quiescent(samples, bound), expected)

    def test_outcome_is_independent_and_bound_to_the_same_invocation(self):
        invocation = "a" * 32

        def result(code, status, state, manager_result, identity=invocation):
            return canary.outcome(
                invocation,
                {
                    "InvocationID": identity,
                    "ExecMainCode": code,
                    "ExecMainStatus": status,
                    "ActiveState": state,
                    "SubState": "exited" if state == "active" else "failed",
                    "Result": manager_result,
                },
            )

        self.assertEqual(result("1", "0", "active", "success"), "exit:0")
        self.assertEqual(result("1", "17", "failed", "exit-code"), "exit:17")
        self.assertEqual(result("2", "9", "failed", "timeout"), "signal:9")
        self.assertEqual(result("2", "9", "failed", "timeout", "b" * 32), "unknown")
        self.assertEqual(result("1", "0", "activating", "success"), "unknown")
        self.assertEqual(canary.outcome(invocation, {"ActiveState": "inactive"}), "unknown")
        self.assertEqual(canary.outcome(invocation, {}), "unknown")

    def test_population_decoders_do_not_turn_bad_reads_into_empty(self):
        self.assertEqual(canary.population("v2", "populated 0\nfrozen 0\n"), "empty")
        self.assertEqual(canary.population("v2", "populated 1\n"), "population")
        self.assertEqual(canary.population("v2", "populated 0\npopulated 0\n"), "unavailable")
        self.assertEqual(canary.population("v2", "frozen 0\n"), "unavailable")
        self.assertEqual(canary.population("v1", "12\n14\n"), "population")
        self.assertEqual(canary.population("v1", ""), "empty")
        self.assertEqual(canary.population("v1", "\n"), "unavailable")

    def test_manager_hierarchy_selection_not_just_presence_of_cgroup2(self):
        legacy = "30 20 0:27 / /sys/fs/cgroup/systemd rw - cgroup cgroup rw,name=systemd\n"
        unified = "31 20 0:28 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n"
        hybrid = "32 20 0:29 / /sys/fs/cgroup/unified rw - cgroup2 cgroup rw\n"
        self.assertEqual(canary.manager_mount("1:name=systemd:/\n", legacy),
                         ("v1", Path("/sys/fs/cgroup/systemd")))
        self.assertEqual(canary.manager_mount("0::/init.scope\n", unified),
                         ("v2", Path("/sys/fs/cgroup")))
        self.assertEqual(canary.manager_mount("0::/init.scope\n1:name=systemd:/init.scope\n",
                                             legacy + hybrid),
                         ("v2", Path("/sys/fs/cgroup/unified")))
        # On hybrid systemd may use the cgroup2 tracking mount. Guessing wrong is
        # separately rejected when the bound live member PIDs cannot be matched.
        self.assertIsNone(canary.manager_mount("0::/init.scope\n", legacy))
        self.assertIsNone(canary.manager_mount("1:name=systemd:/\n", legacy + unified))


class InitiatorLeaseTests(unittest.TestCase):
    """The start path holds a non-inheritable lease for the observer and must close it on every path, but only after
    the observer start has been attempted. All facilities are replaced: no CLI, systemd or real flock is used."""

    def run_start(self, manager=None, flock=None, record_error=None):
        events = []
        lease_fds = set()
        real_open = canary.os.open
        real_close = canary.os.close

        def spy_open(path, flags, mode=0o777, *, dir_fd=None):
            fd = real_open(path, flags, mode, dir_fd=dir_fd)
            if Path(path).name == "initiator":
                lease_fds.add(fd)
            return fd

        def spy_close(fd):
            if fd in lease_fds:
                events.append("close")
            real_close(fd)
            lease_fds.discard(fd)

        def fake_manager(command):
            events.append("manager")
            return manager

        fake_fcntl = SimpleNamespace(LOCK_EX=2, LOCK_NB=4)

        def fake_flock(fd, how):
            events.append("flock")
            if flock is not None:
                raise flock

        fake_fcntl.flock = fake_flock
        real_record = canary.record

        def fake_record(path, value):
            if record_error is not None and path.name == "canary.py":
                raise record_error
            real_record(path, value)

        with TemporaryDirectory() as parent:
            root = Path(parent) / (canary.PREFIX + "a" * 32)
            with ExitStack() as stack:
                stack.enter_context(patch.object(canary, "guard"))
                stack.enter_context(patch.object(canary, "root_for", return_value=root))
                stack.enter_context(patch.object(canary, "run_manager", side_effect=fake_manager))
                stack.enter_context(patch.object(canary, "record", side_effect=fake_record))
                stack.enter_context(patch.object(canary.os, "umask"))
                stack.enter_context(patch.object(canary.os, "open", spy_open))
                stack.enter_context(patch.object(canary.os, "close", spy_close))
                stack.enter_context(patch.object(canary.os, "O_NOFOLLOW", 0, create=True))
                stack.enter_context(patch.dict("sys.modules", {"fcntl": fake_fcntl}))
                stack.enter_context(patch("builtins.print"))
                try:
                    code = canary.main(["--disposable-vm", "start"])
                except Exception as error:  # the lease must be released on this path as well
                    code = type(error).__name__
                finally:
                    # Preserve the failure signal without leaking a descriptor when testing a broken implementation.
                    for fd in lease_fds:
                        real_close(fd)
        return code, events

    def test_the_lease_is_closed_after_the_observer_start_and_never_before(self):
        self.assertEqual(self.run_start(manager="started\n"), (0, ["flock", "manager", "close"]))
        self.assertEqual(self.run_start(manager=None), (71, ["flock", "manager", "close"]))

    def test_the_lease_is_closed_when_locking_or_recording_fails_and_no_observer_is_started(self):
        code, events = self.run_start(manager="started\n", flock=BlockingIOError())
        self.assertEqual((code, events), ("BlockingIOError", ["flock", "close"]))
        code, events = self.run_start(manager="started\n", record_error=OSError(5, "io"))
        self.assertEqual((code, events), ("OSError", ["flock", "close"]))


if __name__ == "__main__":
    unittest.main()
