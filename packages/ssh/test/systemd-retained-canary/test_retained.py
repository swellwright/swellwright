"""Deterministic traces; never start systemd or read the host's cgroups."""

import json
import os
import stat
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import retained as r


class Trace:
    def __init__(self, *, pin="owned", outcome="exit_0", fault=None):
        self.pin = pin
        self.outcome = outcome
        self.fault = fault
        self.log = []

    def act(self, operation, pin=None):
        self.log.append(operation)
        if pin is not None:
            assert pin == self.pin
        if self.fault == operation:
            raise r.Unproved()

    def observe(self, phase):
        self.act(phase)
        return self.pin, int(phase == "admitted")

    def admit(self, pin):
        self.act("admit", pin)

    def release(self, pin):
        self.act("release", pin)

    def request(self, pin):
        self.act("request", pin)

    def late(self):
        self.act("late")

    def escalate(self, pin):
        self.act("escalate", pin)

    def reap(self):
        self.act("reap")
        return self.outcome

    def cleanup(self, pin):
        self.act("cleanup", pin)

    def save(self, row):
        self.log.append(("save", row.copy()))


class EvidenceTests(unittest.TestCase):
    def test_exact_recursive_population_value(self):
        self.assertEqual(r.population(b"populated 1\nfrozen 0\n"), 1)
        self.assertEqual(r.population(b"populated 0\nfrozen 0\n"), 0)

    def test_missing_ambiguous_incomplete_or_frozen_samples(self):
        for raw in (b"", b"frozen 0\n", b"populated 0\npopulated 1\n",
                    b"populated 2\n", b"populated 0\nfrozen 1\n",
                    b"populated 0\nfrozen 0", b"populated 0\n", b"populated \xff\n"):
            with self.subTest(raw=raw):
                with self.assertRaises(r.Unproved):
                    r.population(raw)

    def test_natural_and_failure_remain_distinct_from_quiescence(self):
        for case, outcome in (("natural", "exit_0"), ("failure", "exit_17")):
            with self.subTest(case=case):
                trace = Trace(outcome=outcome)
                row = r.execute_case(case, trace, trace.save)
                self.assertEqual(row, dict(case=case, started=True, requested=False,
                                           late=False, outcome=outcome, empty=True,
                                           cleanup="removed", state="complete"))
                self.assertLess(trace.log.index("admit"), trace.log.index("admitted"))
                self.assertLess(trace.log.index("admitted"), trace.log.index("release"))
                saved = next(i for i, item in enumerate(trace.log)
                             if isinstance(item, tuple) and item[1]["outcome"] == outcome)
                self.assertLess(saved, trace.log.index("finished"))
                self.assertLess(trace.log.index("finished"), trace.log.index("cleanup"))
                self.assertNotIn("escalate", trace.log)

    def test_stop_requires_gentle_request_late_proof_and_addressed_escalation(self):
        trace = Trace(outcome="signal_kill")
        row = r.execute_case("stop", trace, trace.save)
        self.assertEqual(row, dict(case="stop", started=True, requested=True,
                                   late=True, outcome="signal_kill", empty=True,
                                   cleanup="removed", state="complete"))
        self.assertEqual([item for item in trace.log if isinstance(item, str)],
                         ["vacant", "admit", "admitted", "release", "request",
                          "late", "escalate", "reap", "finished", "cleanup"])

    def test_no_cleanup_after_missing_crashed_or_rebooted_observation(self):
        for phase in ("vacant", "admitted", "finished"):
            with self.subTest(phase=phase):
                trace = Trace(fault=phase)
                row = r.execute_case("natural", trace, trace.save)
                self.assertEqual(row["state"], "unknown")
                self.assertEqual(row["cleanup"], "retained_or_unknown")
                self.assertNotIn("cleanup", trace.log)
                if phase == "finished":
                    self.assertEqual(row["outcome"], "exit_0")

    def test_replaced_anchor_and_empty_live_sample_are_not_start_evidence(self):
        for replacement in (("replacement", 1), ("owned", 0), ("owned", True)):
            with self.subTest(replacement=replacement):
                trace = Trace()
                real = trace.observe
                trace.observe = lambda phase: replacement if phase == "admitted" else real(phase)
                row = r.execute_case("natural", trace, trace.save)
                self.assertEqual(row["state"], "unknown")
                self.assertNotIn("release", trace.log)
                self.assertNotIn("cleanup", trace.log)

    def test_absence_or_still_populated_after_return_cannot_authorize_cleanup(self):
        for replacement in (("another-boot", 0), ("owned", 1), ("owned", None)):
            with self.subTest(replacement=replacement):
                trace = Trace()
                real = trace.observe
                trace.observe = lambda phase: replacement if phase == "finished" else real(phase)
                row = r.execute_case("natural", trace, trace.save)
                self.assertEqual(row["outcome"], "exit_0")
                self.assertFalse(row["empty"])
                self.assertNotIn("cleanup", trace.log)

    def test_no_escalation_without_exact_stop_proof_and_no_late_cleanup_retry(self):
        for phase in ("request", "late", "escalate", "cleanup"):
            with self.subTest(phase=phase):
                trace = Trace(outcome="signal_kill", fault=phase)
                row = r.execute_case("stop", trace, trace.save)
                self.assertEqual(row["state"], "unknown")
                self.assertEqual(row["cleanup"], "retained_or_unknown")
                if phase in ("request", "late"):
                    self.assertNotIn("escalate", trace.log)
                self.assertEqual(trace.log.count("cleanup"), int(phase == "cleanup"))

    def test_unexpected_wait_status_is_not_success_or_cleanup(self):
        trace = Trace(outcome="exit_17")
        row = r.execute_case("natural", trace, trace.save)
        self.assertEqual(row["outcome"], "exit_17")
        self.assertEqual(row["state"], "unknown")
        self.assertNotIn("cleanup", trace.log)

    def test_unknown_case_never_touches_port(self):
        trace = Trace()
        with self.assertRaises(r.Unproved):
            r.execute_case("other", trace, trace.save)
        self.assertFalse(trace.log)

    def test_bounded_ledger_rejects_extra_fields_duplicates_and_private_values(self):
        row = dict(case="natural", started=False, requested=False, late=False,
                   outcome="unknown", empty=False, cleanup="retained_or_unknown", state="unknown")
        self.assertEqual(r.clean_ledger(json.dumps([row]).encode()), [row])
        for raw in (json.dumps([row | {"unit": "foreign.service"}]).encode(),
                    json.dumps([row | {"outcome": "private/path"}]).encode(),
                    json.dumps([row, row]).encode(),
                    json.dumps([row | {"started": 0}]).encode(),
                    json.dumps([row | {"state": "complete"}]).encode(),
                    json.dumps([row]).replace('"started": false', '"started": false, "started": false').encode(),
                    b"[" + b" " * 4096 + b"]"):
            with self.subTest(raw=raw[:40]):
                with self.assertRaises(r.Unproved):
                    r.clean_ledger(raw)


class BoundaryTests(unittest.TestCase):
    def test_cleanup_rechecks_without_polling_away_repopulation(self):
        case = object.__new__(r.Case)
        case.pin = "bound"
        case.host = Mock()
        case.input = Mock()
        case.input.read.return_value = b"inert-canary-input\n"
        with patch.object(case, "observe", return_value=("bound", 1)) as observe:
            with self.assertRaises(r.Unproved):
                case.cleanup("bound")
            observe.assert_called_once_with("cleanup")

    def test_wait_for_same_positive_empty_is_bounded_and_does_not_retry_identity_loss(self):
        with patch.object(r.time, "sleep"), \
             patch.object(r.time, "monotonic", side_effect=[10, 10.2]):
            sample = Mock(side_effect=[1, 0])
            self.assertEqual(r.wait_empty(sample), 0)
            self.assertEqual(sample.call_count, 2)
        with patch.object(r.time, "monotonic", side_effect=[10, 12]):
            sample = Mock(return_value=1)
            with self.assertRaises(r.Unproved):
                r.wait_empty(sample)
            sample.assert_called_once()
        sample = Mock(side_effect=[r.Unproved(), 0])
        with self.assertRaises(r.Unproved):
            r.wait_empty(sample)
        sample.assert_called_once()

    def test_no_zero_if_context_changes_during_the_kernel_read(self):
        state = {"owned": True}

        def check():
            if not state["owned"]:
                raise r.Unproved()

        def read():
            state["owned"] = False
            return b"populated 0\nfrozen 0\n"

        with self.assertRaises(r.Unproved):
            r.sample_with_liveness(check, read)

    def test_bound_escalation_cannot_target_a_different_or_unproven_child(self):
        case = object.__new__(r.Case)
        case.late_proof = True
        case.requested = True
        case.closed = True
        case.pin = "bound"
        case.name = "stop"
        with patch.object(case, "check"), \
             patch.object(case, "child_live", side_effect=r.Unproved), \
             patch.object(r, "addressed_kill", side_effect=AssertionError):
            for pin in ("bound", "replacement"):
                with self.assertRaises(r.Unproved):
                    case.escalate(pin)

    def test_gentle_request_uses_only_live_bound_pidfd(self):
        case = object.__new__(r.Case)
        case.requested = False
        case.name = "stop"
        case.child = type("Child", (), {"proof": 123, "pidfd": 456})()
        with patch.object(r, "byte_from") as ready, \
             patch.object(case, "require_child") as bound, \
             patch.object(r.signal, "pidfd_send_signal", create=True) as send:
            bound.side_effect = r.Unproved
            with self.assertRaises(r.Unproved):
                case.request("unbound")
            send.assert_not_called()
            bound.side_effect = None
            case.request("bound")
            ready.assert_called_with(123, b"R")
            bound.assert_called_with("bound")
            send.assert_called_once_with(456, r.signal.SIGTERM)
            with self.assertRaises(r.Unproved):
                case.request("bound")
            send.assert_called_once()

    def test_unknown_is_reported_for_setup_loss_and_no_later_case_starts(self):
        names = []
        saved = []

        def create(name, _):
            names.append(name)
            raise r.Unproved()

        self.assertEqual(r.run_cases(create, lambda rows: saved.append(rows)), 1)
        self.assertEqual(names, ["natural"])
        self.assertEqual(saved[-1], [r.unknown("natural")])

    def test_ledger_error_prevents_cleanup_without_retrying_persistence(self):
        trace = Trace()

        def fail(row):
            trace.save(row)
            raise r.LedgerError()

        with self.assertRaises(r.LedgerError):
            r.execute_case("natural", trace, fail)
        self.assertNotIn("finished", trace.log)
        self.assertNotIn("cleanup", trace.log)
        self.assertEqual(sum(isinstance(row, tuple) for row in trace.log), 1)

    def test_partial_or_uncertain_ledger_cannot_claim_success(self):
        completed = [r.execute_case(name, trace, trace.save)
                     for name, outcome in r.EXPECTED.items()
                     for trace in [Trace(outcome=outcome)]]
        self.assertEqual(r.launcher_status(0, completed), 0)
        self.assertEqual(r.launcher_status(1, completed), 1)
        self.assertEqual(r.launcher_status(0, completed[:2]), 1)
        self.assertEqual(r.launcher_status(0, completed[:2] + [r.unknown("stop")]), 1)

    def test_manager_snapshot_requires_only_exact_same_running_invocation(self):
        unit = "sw-retained-canary-" + "1" * 32 + ".service"
        invocation = "2" * 32
        group = f"/system.slice/{unit}"
        raw = (f"Id={unit}\nInvocationID={invocation}\nControlGroup={group}\n"
               "MainPID=123\nActiveState=active\nSubState=running\nDelegate=yes\n")
        # Success is the absence of an exception (the function returns nothing); the negative controls follow.
        r.match_manager(raw.encode(), unit, invocation, 123)
        for bad in (raw.replace(invocation, "3" * 32), raw.replace(group, "/another/one"),
                    raw.replace("MainPID=123", "MainPID=124"),
                    raw.replace("SubState=running", "SubState=exited"),
                    raw.replace("Delegate=yes", "Delegate=no"), raw + "MainPID=123\n",
                    raw.rstrip(), raw.replace("ControlGroup=", "Wrong=")):
            with self.subTest(bad=bad):
                with self.assertRaises(r.Unproved):
                    r.match_manager(bad.encode(), unit, invocation, 123)

    def test_no_other_named_unit_or_unsafe_workspace_is_admissible(self):
        token = "1" * 32
        self.assertEqual(r.unit_for(token), f"sw-retained-canary-{token}.service")
        for invalid in ("a.service", "", "../" + token, "0" * 32, "A" * 32, f"{token}/"):
            with self.subTest(invalid=invalid):
                with self.assertRaises(r.Unproved):
                    r.unit_for(invalid)

    def test_only_fixed_unit_and_bounded_runtime_are_requested(self):
        token = "1" * 32
        command = r.unit_command(token)
        self.assertEqual(command[0], "/usr/bin/systemd-run")
        self.assertIn(f"--unit={r.unit_for(token)}", command)
        for option in ("--wait", "--service-type=exec", "--property=Delegate=yes",
                       "--property=DelegateSubgroup=control", "--property=RuntimeMaxSec=35s",
                       "--property=TimeoutStopSec=2s", "--property=Restart=no",
                       "--property=KillMode=control-group"):
            self.assertIn(option, command)
        self.assertEqual(command[command.index("--") + 1:], [
            "/usr/bin/python3", "-I", f"/run/sw-retained-canary-{token}/retained.py",
            "--internal-worker", token,
        ])

    def test_no_worker_without_disposable_or_internal_envelope(self):
        with patch.object(r, "launch", side_effect=AssertionError), \
             patch.object(r, "worker", side_effect=AssertionError):
            self.assertEqual(r.main([]), 2)
            self.assertEqual(r.main(["--disposable-vm", "extra"]), 2)
            self.assertEqual(r.main(["--internal-worker", "1" * 32, "extra"]), 2)
            self.assertEqual(r.main(["--internal-worker", "../illegal"]), 2)

    def test_addressed_escalation_rechecks_identity_and_does_not_fallback(self):
        calls = []

        def check():
            calls.append("check")

        def write(raw):
            calls.append(raw)

        r.addressed_kill(check, write)
        self.assertEqual(calls, ["check", b"1", "check"])

        def unknown():
            raise r.Unproved()

        calls.clear()
        with self.assertRaises(r.Unproved):
            r.addressed_kill(unknown, write)
        self.assertEqual(calls, [])

        def failed(raw):
            calls.append(raw)
            raise OSError()

        with self.assertRaises(r.Unproved):
            r.addressed_kill(check, failed)
        self.assertEqual(calls, ["check", b"1"])

    def test_descriptor_identity_rejects_replacement_unlink_and_wrong_type(self):
        original = SimpleNamespace(st_dev=2, st_ino=3, st_mode=stat.S_IFDIR, st_nlink=2)
        anchor = object.__new__(r.Anchor)
        anchor.fd, anchor.parent, anchor.name = 11, 10, "workload-natural"
        anchor.key, anchor.kind = (2, 3), stat.S_ISDIR
        with patch.object(r.os, "fstat", return_value=original), \
             patch.object(r.os, "stat", return_value=original) as lookup:
            anchor.check()
            lookup.assert_called_once_with("workload-natural", dir_fd=10, follow_symlinks=False)
            for changes in ({"st_ino": 4}, {"st_nlink": 0}, {"st_mode": stat.S_IFLNK}):
                lookup.return_value = SimpleNamespace(**(vars(original) | changes))
                with self.assertRaises(r.Unproved):
                    anchor.check()
            lookup.side_effect = FileNotFoundError
            with self.assertRaises(FileNotFoundError):
                anchor.check()

    @unittest.skipUnless(os.name == "posix", "real dir_fd requires POSIX")
    def test_descriptor_requires_current_exact_inode_and_type(self):
        from pathlib import Path
        import tempfile

        with tempfile.TemporaryDirectory() as root:
            base = Path(root)
            (base / "held").mkdir()
            fd = os.open(root, os.O_RDONLY)
            try:
                with r.Anchor(fd, "held", directory=True) as anchor:
                    anchor.check()
                    (base / "held").rename(base / "moved")
                    (base / "held").mkdir()
                    with self.assertRaises(r.Unproved):
                        anchor.check()
                (base / "link").symlink_to(base / "moved", target_is_directory=True)
                with self.assertRaises(OSError):
                    r.Anchor(fd, "link", directory=True)
            finally:
                os.close(fd)


if __name__ == "__main__":
    unittest.main()
