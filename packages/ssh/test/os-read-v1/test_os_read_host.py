"""Unit tests of the packaged os-release-read-v1 host helper, over a fake port (no Linux facilities needed).

Usage: python test_os_read_host.py <path to the extracted helper source>
"""

import io
import os
import sys
import unittest
from contextlib import redirect_stdout
from types import SimpleNamespace

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fake_port import Clock, FakePort, load_helper, synthetic_ident  # noqa: E402

HELPER_PATH = sys.argv.pop(1)
H = load_helper(HELPER_PATH)
HELPER_SHA = "d" * 64
BINDING = "c" * 64
NOT_ROOT = b"not-root"


def keeper_with(port=None, ident=None, clock=None):
    port = port or FakePort(H)
    clock = clock or Clock()
    return H.Keeper(port, ident or synthetic_ident(H), clock), port, clock


def request(command, **values):
    keys = H.COMMANDS[command]
    return (command + "\n" + "".join(key + "=" + values[key] + "\n" for key in keys)).encode("ascii")


def keeper_values(ident, **extra):
    values = {key: ident[key] for key in H.KEEPER_KEYS}
    values.update(extra)
    return values


def observe(keeper, start=0, upto=64):
    ident = keeper.ident
    values = keeper_values(ident, **{"from": str(start), "upto": str(upto)})
    return keeper.handle("OBSERVE", values)


def kinds(keeper):
    return [record[2] for record in keeper.journal]


def run_to_cleaned(keeper, port, clock):
    keeper.handle("RELEASE", keeper_values(keeper.ident))
    port.status = ("exit", 0)
    keeper.step()


class DigestTests(unittest.TestCase):
    def test_golden_vectors_shared_with_typescript(self):
        self.assertEqual(
            H.operation_digest("a" * 64, "attempt-a"),
            "252618d90317384357ff3e8525bf86a74224914c7d1a27b6a03df050ac4756b8",
        )
        self.assertEqual(H.token_for("attempt-a"), "55b6d2acab035b0908d4688dbd055465")

    def test_input_id_is_opaque_and_exact(self):
        self.assertEqual(H.make_input_id(5, 6, "ab" * 32), "in-5-6-abababababababab")


class RequestTests(unittest.TestCase):
    def ident_request(self):
        return request("IDENT", attempt="attempt-a", binding=BINDING)

    def test_accepts_the_closed_grammar(self):
        self.assertEqual(
            H.parse_request(self.ident_request()),
            ("IDENT", {"attempt": "attempt-a", "binding": BINDING}),
        )
        ident = synthetic_ident(H)
        command, values = H.parse_request(
            request("OBSERVE", **keeper_values(ident, **{"from": "0", "upto": "64"}))
        )
        self.assertEqual(command, "OBSERVE")
        self.assertEqual(values["from"], "0")

    def test_refuses_everything_else(self):
        good = self.ident_request()
        bad = [
            b"",
            b"IDENT\n",
            good[:-1],
            good + b"extra\n",
            good.replace(b"\n", b"\r\n"),
            good.replace(b"attempt=attempt-a", b"attempt=Attempt-a"),
            good.replace(b"attempt=attempt-a\nbinding=" + BINDING.encode(), b"binding=" + BINDING.encode() + b"\nattempt=attempt-a"),
            good.replace(b"IDENT", b"ident"),
            good.replace(b"IDENT", b"PREPAREX"),
            good.replace(b"attempt-a", "attempt-\u00e4".encode("utf-8")),
            good.replace(BINDING.encode(), b"g" * 64),
            b"IDENT\nattempt=attempt-a\nbinding=" + BINDING.encode() + b" \n",
            b"x" * (H.REQUEST_LIMIT + 1) + b"\n",
            None,
        ]
        for raw in bad:
            with self.assertRaises(H.Refuse, msg=repr(raw)):
                H.parse_request(raw)

    def test_numbers_are_canonical(self):
        ident = synthetic_ident(H)
        base = request("OBSERVE", **keeper_values(ident, **{"from": "0", "upto": "64"}))
        for field, value in (("login", "01"), ("gen", "0"), ("from", "00"), ("upto", "-1"), ("keeper", "0:5")):
            changed = base.replace(
                (field + "=").encode() + ident.get(field, "0" if field == "from" else "64").encode(),
                (field + "=" + value).encode(),
            )
            if changed == base:
                continue
            with self.assertRaises(H.Refuse, msg=field):
                H.parse_request(changed)


class FrameTests(unittest.TestCase):
    def test_roundtrip(self):
        raw = H.frame("OBSERVED", [("from", 0), ("to", 2)], [(0, 1, "member-populated"), (1, 2, "admission-closed")])
        kind, fields, records = H.parse_frame(raw)
        self.assertEqual(kind, "OBSERVED")
        self.assertEqual(fields, [("from", "0"), ("to", "2")])
        self.assertEqual(records, [("0", "1", "member-populated"), ("1", "2", "admission-closed")])

    def test_refuses_partial_and_malformed_frames(self):
        good = H.frame("REFUSED", [("reason", "consumed")])
        cases = {
            "truncated": good[:-5],
            "no end": good.replace(b"SWRET/1 END 2\n", b""),
            "wrong count": good.replace(b"END 2", b"END 3"),
            "trailing": good + b"x\n",
            "after end": good + good,
            "non ascii": good.replace(b"consumed", "consum\u00e9d".encode("utf-8")),
            "duplicate": good.replace(b"reason=consumed\n", b"reason=consumed\nreason=again\n").replace(b"END 2", b"END 3"),
            "lowercase kind": good.replace(b"REFUSED", b"refused"),
            "bad key": good.replace(b"reason=", b"Reason="),
            "field after record": b"SWRET/1 X1Z\nr 0 1 a\nk=v\nSWRET/1 END 3\n".replace(b"X1Z", b"XYZ"),
            "space value": good.replace(b"consumed", b"con sumed"),
            "oversize": b"SWRET/1 ABC\n" + b"k=v\n" * 3000 + b"SWRET/1 END 3001\n",
        }
        for name, raw in cases.items():
            with self.assertRaises(H.Unproved, msg=name):
                H.parse_frame(raw)

    def test_encoder_refuses_unrepresentable_values(self):
        for fields in ([("k", "has space")], [("k", "")], [("K", "v")], [("k", "line\nbreak")]):
            with self.assertRaises(H.Unproved):
                H.frame("OBSERVED", fields)
        with self.assertRaises(H.Unproved):
            H.frame("OBSERVED", [], [("a b",)])

    def test_record_grammar_is_closed_and_gapless(self):
        ok = [("0", "1", "member-populated"), ("1", "2", "exit-observed", "0")]
        H.check_records(ok, 0, 2)
        H.check_records([("3", "9", "cleanup-ack", "in-1-2-aaaaaaaaaaaaaaaa", "4")], 3, 4)
        for records, start, stop in (
            (ok, 0, 3),
            ([("1", "1", "member-populated")], 0, 1),
            ([("0", "1", "member-populated"), ("1", "1", "admission-closed")], 0, 2),
            ([("0", "1", "unknown-kind")], 0, 1),
            ([("0", "1", "member-populated", "x")], 0, 1),
            ([("0", "1", "exit-observed")], 0, 1),
            ([("0", "01", "member-populated")], 0, 1),
        ):
            with self.assertRaises(H.Unproved):
                H.check_records(records, start, stop)


class KeeperTests(unittest.TestCase):
    def test_full_lifecycle_has_the_exact_distinct_evidence(self):
        keeper, port, clock = keeper_with()
        self.assertEqual(kinds(keeper), [])
        reply = keeper.handle("RELEASE", keeper_values(keeper.ident))
        self.assertEqual(H.parse_frame(reply)[0], "RELEASED")
        self.assertEqual(kinds(keeper), ["member-populated", "admission-closed"])
        self.assertEqual(keeper.state, "running")
        port.status = None
        keeper.step()
        self.assertEqual(kinds(keeper), ["member-populated", "admission-closed"])
        port.status = ("exit", 0)
        keeper.step()
        self.assertEqual(
            kinds(keeper),
            ["member-populated", "admission-closed", "exit-observed", "recursive-empty", "cleanup-recheck",
             "cleanup-ack"],
        )
        self.assertEqual(keeper.journal[2], (2, 3, "exit-observed", "0"))
        self.assertEqual(keeper.journal[4][3], keeper.ident["input"])
        self.assertEqual(keeper.journal[5], (5, 6, "cleanup-ack", keeper.ident["input"], "5"))
        self.assertEqual(keeper.state, "cleaned")
        self.assertEqual(keeper.sample, port.sample)
        # Exactly one workload was created and one input removed.
        self.assertEqual(port.count("spawn_gated"), 1)
        self.assertEqual(port.count("open_gate"), 1)
        self.assertEqual(port.count("unlink_input"), 1)

    def test_release_is_consumed_before_any_effect_and_never_repeats(self):
        keeper, port, _ = keeper_with()
        values = keeper_values(keeper.ident)
        first = keeper.handle("RELEASE", values)
        second = keeper.handle("RELEASE", values)
        self.assertEqual(H.parse_frame(first)[0], "RELEASED")
        kind, fields, _ = H.parse_frame(second)
        self.assertEqual((kind, dict(fields)["reason"]), ("REFUSED", "consumed"))
        self.assertEqual(port.count("spawn_gated"), 1)
        self.assertEqual(port.count("open_gate"), 1)

    def test_failure_after_a_host_change_is_a_partial_effect_not_a_clean_refusal(self):
        for step in ("spawn_gated", "admit", "verify_member", "open_gate"):
            keeper, port, _ = keeper_with(FakePort(H, fail=[step]))
            kind, fields, _ = H.parse_frame(keeper.handle("RELEASE", keeper_values(keeper.ident)))
            self.assertEqual((kind, dict(fields)["reason"]), ("REFUSED", "partial-effect"), step)
            self.assertEqual(keeper.state, "blocked", step)
            self.assertTrue(port.aborted, step)
            # The journal keeps what really happened, and a blocked keeper is reported as blocked.
            observed = H.parse_frame(observe(keeper))
            self.assertEqual(dict(observed[1])["state"], "blocked", step)
        keeper, port, _ = keeper_with(FakePort(H, fail=["open_gate"]))
        keeper.handle("RELEASE", keeper_values(keeper.ident))
        self.assertEqual(kinds(keeper), ["member-populated", "admission-closed"])

    def test_failure_before_the_gate_refuses_blocks_and_never_allows_a_retry(self):
        for step in ("check", "spawn_gated", "admit", "verify_member", "open_gate"):
            keeper, port, _ = keeper_with(FakePort(H, fail=[step]))
            kind, fields, _ = H.parse_frame(keeper.handle("RELEASE", keeper_values(keeper.ident)))
            clean = "failed-before-dispatch" if step == "check" else "partial-effect"
            self.assertEqual((kind, dict(fields)["reason"]), ("REFUSED", clean), step)
            self.assertEqual(keeper.state, "blocked", step)
            self.assertTrue(port.aborted, step)
            if step != "open_gate":
                self.assertEqual(port.count("open_gate"), 0, step)
            port.fail.clear()
            again = H.parse_frame(keeper.handle("RELEASE", keeper_values(keeper.ident)))
            self.assertEqual(dict(again[1])["reason"], "consumed", step)
            self.assertEqual(port.count("spawn_gated"), 1 if step != "check" else 0, step)
            keeper.step()
            self.assertNotIn("unlink_input", port.calls, step)

    def test_even_an_unexpected_error_leaves_the_release_consumed(self):
        class Broken(FakePort):
            def spawn_gated(self):
                self.calls.append("spawn_gated")
                raise ValueError("not an OSError or Unproved")

        keeper, port, _ = keeper_with(Broken(H))
        with self.assertRaises(ValueError):
            keeper.handle("RELEASE", keeper_values(keeper.ident))
        self.assertEqual(keeper.state, "consumed")
        kind, fields, _ = H.parse_frame(keeper.handle("RELEASE", keeper_values(keeper.ident)))
        self.assertEqual((kind, dict(fields)["reason"]), ("REFUSED", "consumed"))
        self.assertEqual(port.count("spawn_gated"), 1)

    def test_observation_is_read_only(self):
        keeper, port, _ = keeper_with()
        keeper.handle("RELEASE", keeper_values(keeper.ident))
        before = (list(keeper.journal), keeper.state, list(port.calls), keeper.sample)
        for start, upto in ((0, 64), (1, 64), (2, 2), (0, 1)):
            observe(keeper, start, upto)
        self.assertEqual(before, (list(keeper.journal), keeper.state, list(port.calls), keeper.sample))

    def test_observe_returns_the_requested_slice_and_refuses_a_bad_range(self):
        keeper, port, _ = keeper_with()
        keeper.handle("RELEASE", keeper_values(keeper.ident))
        kind, fields, records = H.parse_frame(observe(keeper, 1, 64))
        self.assertEqual(kind, "OBSERVED")
        self.assertEqual(dict(fields)["from"], "1")
        self.assertEqual(dict(fields)["to"], "2")
        self.assertEqual(records, [("1", "2", "admission-closed")])
        kind, fields, records = H.parse_frame(observe(keeper, 2, 64))
        self.assertEqual(records, [])
        kind, fields, _ = H.parse_frame(observe(keeper, 3, 64))
        self.assertEqual((kind, dict(fields)["reason"]), ("REFUSED", "range"))

    def test_every_identity_key_must_match_and_a_mismatch_changes_nothing(self):
        keeper, port, _ = keeper_with()
        for key in H.KEEPER_KEYS:
            values = keeper_values(keeper.ident)
            values[key] = {"scope": "root", "login": "1002", "gen": "2"}.get(key, "9" * 5 if key == "keeper" else values[key][:-1] + ("0" if values[key][-1] != "0" else "1"))
            for command in ("RELEASE", "OBSERVE"):
                send = dict(values, **({"from": "0", "upto": "64"} if command == "OBSERVE" else {}))
                kind, fields, _ = H.parse_frame(keeper.handle(command, send))
                self.assertEqual((kind, dict(fields)["reason"]), ("REFUSED", "identity"), key)
        self.assertEqual(keeper.state, "ready")
        self.assertEqual(port.calls, [])

    def test_nonzero_exit_is_a_terminal_fact_without_a_sample(self):
        keeper, port, _ = keeper_with()
        keeper.handle("RELEASE", keeper_values(keeper.ident))
        port.status = ("exit", 3)
        keeper.step()
        self.assertEqual(keeper.journal[2], (2, 3, "exit-observed", "3"))
        self.assertIsNone(keeper.sample)
        self.assertEqual(keeper.state, "cleaned")

    def test_deadline_requests_one_addressed_kill_then_records_the_kill(self):
        keeper, port, clock = keeper_with()
        keeper.handle("RELEASE", keeper_values(keeper.ident))
        clock.now += H.WORK_SECONDS - 1
        keeper.step()
        self.assertEqual(kinds(keeper), ["member-populated", "admission-closed"])
        clock.now += 2
        keeper.step()
        keeper.step()
        self.assertEqual(kinds(keeper)[2:], ["stop-requested"])
        self.assertEqual(port.count("kill_group"), 1)
        port.status = ("signal", 9)
        keeper.step()
        self.assertEqual(
            kinds(keeper)[2:], ["stop-requested", "kill-observed", "recursive-empty", "cleanup-recheck", "cleanup-ack"]
        )

    def test_a_workload_that_never_ends_blocks_the_keeper_without_cleanup(self):
        keeper, port, clock = keeper_with()
        keeper.handle("RELEASE", keeper_values(keeper.ident))
        clock.now += H.WORK_SECONDS + 1
        keeper.step()
        clock.now += H.KILL_SECONDS + 1
        keeper.step()
        self.assertEqual(keeper.state, "blocked")
        self.assertNotIn("unlink_input", port.calls)
        self.assertNotIn("recursive-empty", kinds(keeper))

    def test_unexpected_status_records_no_terminal_fact_and_never_cleans(self):
        for status in (("signal", 11), ("signal", 15), ("unexpected", 0)):
            keeper, port, _ = keeper_with()
            keeper.handle("RELEASE", keeper_values(keeper.ident))
            port.status = status
            keeper.step()
            self.assertEqual(keeper.state, "blocked", status)
            self.assertEqual(kinds(keeper), ["member-populated", "admission-closed"], status)
            self.assertNotIn("unlink_input", port.calls, status)

    def test_each_cleanup_precondition_failure_stops_before_the_next_effect(self):
        cases = {
            "check": 3,
            "verify_empty": 3,
            "recheck_input": 4,
            "unlink_input": 5,
            "verify_input_absent": 5,
        }
        for step, kept in cases.items():
            keeper, port, _ = keeper_with(FakePort(H, fail=[]))
            keeper.handle("RELEASE", keeper_values(keeper.ident))
            port.fail.add(step)
            port.status = ("exit", 0)
            keeper.step()
            self.assertEqual(keeper.state, "blocked", step)
            self.assertEqual(len(keeper.journal), kept, step)
            self.assertNotIn("cleanup-ack", kinds(keeper), step)
            if step in ("check", "verify_empty"):
                self.assertNotIn("unlink_input", port.calls, step)
                self.assertNotIn("recursive-empty", kinds(keeper), step)
            if step == "recheck_input":
                self.assertNotIn("unlink_input", port.calls)
                self.assertNotIn("cleanup-recheck", kinds(keeper))
            if step == "unlink_input":
                self.assertIn("cleanup-recheck", kinds(keeper))
            # a blocked keeper never retries
            port.fail.clear()
            before = list(port.calls)
            keeper.step()
            self.assertEqual(before, port.calls, step)

    def test_a_terminal_fact_survives_a_failed_follow_up_check(self):
        keeper, port, _ = keeper_with()
        keeper.handle("RELEASE", keeper_values(keeper.ident))
        port.fail.add("check")
        port.status = ("exit", 0)
        keeper.step()
        self.assertEqual(kinds(keeper), ["member-populated", "admission-closed", "exit-observed"])

    def test_the_journal_is_bounded(self):
        keeper, _, _ = keeper_with()
        for _ in range(H.MAX_RECORDS):
            keeper.add("stop-requested")
        with self.assertRaises(H.Unproved):
            keeper.add("stop-requested")


class ClientTests(unittest.TestCase):
    def setUp(self):
        self.keeper, self.port, _ = keeper_with()
        self.expected = {key: value for key, value in self.keeper.ident.items()}
        self.peer = "pidfd-v1:4242:987654"

    def finish(self, raw, want="OBSERVED", expected=None):
        return H.finish_frame(raw, self.expected if expected is None else expected, self.peer, want)

    def test_accepts_a_consistent_reply_and_adds_the_kernel_proved_peer(self):
        self.keeper.handle("RELEASE", keeper_values(self.keeper.ident))
        kind, fields, records = H.parse_frame(self.finish(observe(self.keeper)))
        keys = [key for key, _ in fields]
        self.assertEqual(keys[: len(H.IDENTITY_KEYS)], list(H.IDENTITY_KEYS))
        self.assertEqual(keys[len(H.IDENTITY_KEYS)], "peer")
        self.assertEqual(dict(fields)["peer"], self.peer)
        self.assertEqual(keys[len(H.IDENTITY_KEYS) + 1 :], list(H.OBSERVED_KEYS))
        self.assertEqual(len(records), 2)

    def test_refuses_a_reply_whose_identity_differs_from_the_expectation(self):
        raw = observe(self.keeper)
        for key in H.IDENTITY_KEYS:
            expected = dict(self.expected)
            expected[key] = "different"
            with self.assertRaises(H.Unproved, msg=key):
                self.finish(raw, expected=expected)

    def test_refuses_structural_tampering(self):
        raw = observe(self.keeper)
        kind, fields, records = H.parse_frame(raw)
        swapped = [fields[1], fields[0]] + fields[2:]
        cases = {
            "reordered": H.frame(kind, swapped, records),
            "missing": H.frame(kind, fields[:-1], records),
            "extra": H.frame(kind, fields + [("extra", "x")], records),
            "wrong kind": H.frame("RELEASED", fields[: len(H.IDENTITY_KEYS)]),
            "unit mismatch": raw.replace(self.keeper.ident["unit"].encode(), (PREFIX_UNIT).encode()),
            "bad state": raw.replace(b"state=ready", b"state=zzzz"),
            "bad count": raw.replace(b"to=0", b"to=1"),
        }
        for name, bad in cases.items():
            with self.assertRaises(H.Unproved, msg=name):
                self.finish(bad)

    def test_a_keeper_refusal_is_forwarded_with_its_origin(self):
        kind, fields, _ = H.parse_frame(self.finish(observe(self.keeper, 5, 64)))
        self.assertEqual((kind, dict(fields)), ("REFUSED", {"reason": "range", "origin": "keeper"}))

    def test_a_sample_must_have_the_closed_shape(self):
        self.keeper.sample = ("ubuntu", "24.04", "a" * 64)
        H.parse_frame(self.finish(observe(self.keeper)))
        self.keeper.sample = ("Ubuntu", "24.04", "a" * 64)
        with self.assertRaises(H.Unproved):
            self.finish(observe(self.keeper))
        self.keeper.sample = ("ubuntu", "24.04", "a" * 63)
        with self.assertRaises(H.Unproved):
            self.finish(observe(self.keeper))


PREFIX_UNIT = "sw-retained-os-" + "1" * 32 + ".service"


class FactsTests(unittest.TestCase):
    def test_root_and_sudo_scopes_bind_the_numeric_login(self):
        self.assertEqual(H.process_facts(0, 0, {}, b"0"), (0, "root"))
        self.assertEqual(H.process_facts(0, 0, {"SUDO_UID": "1001"}, b"1001"), (1001, "sudo"))

    def test_an_unset_or_absent_kernel_login_uid_leaves_the_login_unproved(self):
        for loginuid in (b"", b"4294967295"):
            for env in ({}, {"SUDO_UID": "1001"}):
                with self.assertRaises(H.Refuse, msg=repr((loginuid, env))) as caught:
                    H.process_facts(0, 0, env, loginuid)
                self.assertEqual(caught.exception.reason, "login-uid-unproved")
        original = H.read_fixed

        def missing(path, limit):
            raise OSError(2, "no such file")

        H.read_fixed = missing
        try:
            with self.assertRaises(H.Refuse) as caught:
                H.process_facts(0, 0, {})
            self.assertEqual(caught.exception.reason, "login-uid-unproved")
        finally:
            H.read_fixed = original

    def test_everything_else_is_refused(self):
        cases = [
            (1001, 1001, {}, b""),
            (1001, 0, {"SUDO_UID": "1001"}, b""),
            (0, 1001, {}, b""),
            (0, 0, {"SUDO_UID": "0"}, b""),
            (0, 0, {"SUDO_UID": "01"}, b""),
            (0, 0, {"SUDO_UID": "4294967295"}, b""),
            (0, 0, {"SUDO_UID": "abc"}, b""),
            (0, 0, {"SUDO_UID": "1001"}, b"1002"),
            (0, 0, {}, b"1001"),
        ]
        for case in cases:
            with self.assertRaises(H.Refuse, msg=repr(case)):
                H.process_facts(*case)


class PeerTests(unittest.TestCase):
    def setUp(self):
        self.closed = []
        self.originals = {name: getattr(H, name) for name in ("read_fixed", "start_ticks", "same_group")}
        self.readable = False
        self.ticks = "987654"
        self.group = None
        H.read_fixed = lambda path, limit: ("Pid:\t%d\nNSpid:\t%d\n" % (self.info_pid, self.info_pid)).encode()
        H.start_ticks = lambda pid: self.ticks
        H.same_group = lambda pid, group: self.assert_group(group)
        self.select = H.select.select
        H.select.select = lambda r, w, x, t=None: ([r[0]] if self.readable else [], [], [])
        self.info_pid = 4242
        self.uid = 0
        self.stack = SimpleNamespace(callback=lambda fn, *a: self.closed.append(a))

    def tearDown(self):
        for name, value in self.originals.items():
            setattr(H, name, value)
        H.select.select = self.select

    def assert_group(self, group):
        if group != "/system.slice/" + PREFIX_UNIT + "/control":
            raise H.Unproved()

    def sock(self, pid=4242, uid=0, pidfd=99, fail=False):
        outer = self

        class Fake:
            def getsockopt(self, level, name, size):
                if name == H.SO_PEERCRED:
                    return H.struct.pack("3i", pid, uid, 0)
                if fail:
                    raise OSError(92, "unsupported")
                return H.struct.pack("i", pidfd)

        return Fake()

    def test_accepts_the_expected_keeper_and_pins_start_time(self):
        proof = H.peer_proof(self.sock(), self.stack, PREFIX_UNIT, (4242, "987654"))
        self.assertEqual((proof.pid, proof.ticks), (4242, "987654"))
        self.assertEqual(self.closed, [(99,)])

    def test_refuses_each_unproved_peer(self):
        with self.assertRaises(H.Unproved):
            H.peer_proof(self.sock(uid=1000), self.stack, PREFIX_UNIT)
        with self.assertRaises(H.Unproved):
            H.peer_proof(self.sock(pid=-1), self.stack, PREFIX_UNIT)
        self.info_pid = 4243
        with self.assertRaises(H.Unproved):
            H.peer_proof(self.sock(), self.stack, PREFIX_UNIT)
        self.info_pid = 4242
        with self.assertRaises(H.Unproved):
            H.peer_proof(self.sock(), self.stack, PREFIX_UNIT, (4243, "987654"))
        with self.assertRaises(H.Unproved):
            H.peer_proof(self.sock(), self.stack, PREFIX_UNIT, (4242, "1"))
        with self.assertRaises(H.Unproved):
            H.peer_proof(self.sock(fail=True), self.stack, PREFIX_UNIT)
        self.readable = True
        with self.assertRaises(H.Unproved):
            H.peer_proof(self.sock(), self.stack, PREFIX_UNIT)

    def test_a_peer_that_changed_after_the_exchange_is_refused(self):
        proof = H.peer_proof(self.sock(), self.stack, PREFIX_UNIT)
        proof.check(PREFIX_UNIT)
        self.ticks = "1"
        with self.assertRaises(H.Unproved):
            proof.check(PREFIX_UNIT)
        self.ticks = "987654"
        self.readable = True
        with self.assertRaises(H.Unproved):
            proof.check(PREFIX_UNIT)


class FakeDirectory:
    """A directory of named objects (type, device, inode) with the two operations the cleanup is allowed to use."""

    def __init__(self, objects):
        self.objects = dict(objects)
        self.calls = []
        self.fail_unlink = set()
        self.stubborn = set()

    def stat(self, name):
        self.calls.append(("stat", name))
        if name not in self.objects:
            raise FileNotFoundError(name)
        kind, device, inode = self.objects[name]
        return SimpleNamespace(st_mode=kind, st_dev=device, st_ino=inode)

    def unlink(self, name):
        self.calls.append(("unlink", name))
        if name in self.fail_unlink:
            raise OSError(13, "denied")
        if name not in self.stubborn:
            del self.objects[name]


REG = 0o100000
SOCK = 0o140000
OWNED = {"sock": (SOCK, 7, 11), "spec": (REG, 7, 12), "helper.py": (REG, 7, 13)}


class SourceOwnedCleanupTests(unittest.TestCase):
    def directory(self, **extra):
        objects = dict(OWNED)
        objects.update(extra)
        return FakeDirectory(objects)

    def test_removes_exactly_the_three_owned_objects_in_order_and_nothing_else(self):
        directory = self.directory(input=(REG, 7, 14), stranger=(REG, 7, 99))
        H.remove_owned_files(OWNED, directory.stat, directory.unlink)
        self.assertEqual([c[1] for c in directory.calls if c[0] == "unlink"], ["sock", "spec", "helper.py"])
        self.assertEqual(sorted(directory.objects), ["input", "stranger"])

    def test_every_misidentity_stops_before_that_object_is_touched(self):
        for name in OWNED:
            for index in range(3):
                changed = list(OWNED[name])
                # Index 0 is the object type: a symlink in place of a regular file or socket.
                changed[index] = 0o120000 if index == 0 else changed[index] + 1
                directory = self.directory()
                directory.objects[name] = tuple(changed)
                with self.assertRaises(H.Unproved, msg=(name, index)):
                    H.remove_owned_files(OWNED, directory.stat, directory.unlink)
                self.assertNotIn(("unlink", name), directory.calls, (name, index))
                later = list(OWNED)[list(OWNED).index(name) + 1:]
                for other in later:
                    self.assertNotIn(("unlink", other), directory.calls, (name, other))

    def test_a_missing_object_a_failed_unlink_or_a_survivor_is_never_repaired_or_retried(self):
        missing = self.directory()
        del missing.objects["spec"]
        with self.assertRaises(OSError):
            H.remove_owned_files(OWNED, missing.stat, missing.unlink)
        self.assertEqual([c for c in missing.calls if c[0] == "unlink"], [("unlink", "sock")])
        denied = self.directory()
        denied.fail_unlink.add("spec")
        with self.assertRaises(OSError):
            H.remove_owned_files(OWNED, denied.stat, denied.unlink)
        self.assertEqual(sum(1 for c in denied.calls if c == ("unlink", "spec")), 1)
        self.assertNotIn(("unlink", "helper.py"), denied.calls)
        survivor = self.directory()
        survivor.stubborn.add("sock")
        with self.assertRaises(H.Unproved):
            H.remove_owned_files(OWNED, survivor.stat, survivor.unlink)
        self.assertNotIn(("unlink", "spec"), survivor.calls)

    def test_the_keeper_finishes_its_own_cleanup_once_and_reports_failure(self):
        keeper, port, _ = keeper_with()
        self.assertTrue(keeper.finish())
        self.assertFalse(keeper.finish())
        self.assertEqual(port.count("remove_owned"), 1)
        failing, port, _ = keeper_with(FakePort(H, fail=["remove_owned"]))
        self.assertFalse(failing.finish())
        self.assertFalse(failing.finish())
        self.assertEqual(port.count("remove_owned"), 1)

    def test_the_workload_cleanup_ack_is_not_the_end_of_the_keeper(self):
        keeper, port, clock = keeper_with()
        run_to_cleaned(keeper, port, clock)
        self.assertEqual(keeper.state, "cleaned")
        self.assertEqual(port.count("remove_owned"), 0)


class ExitProofTests(unittest.TestCase):
    def test_exit_fields_distinguish_every_outcome(self):
        self.assertEqual(H.exit_fields(False, True, []), ("timeout", "unknown", "-"))
        self.assertEqual(H.exit_fields(True, False, []), ("positive", "replaced", "-"))
        self.assertEqual(H.exit_fields(True, True, None), ("positive", "unknown", "-"))
        self.assertEqual(H.exit_fields(True, True, []), ("positive", "empty", "0"))
        self.assertEqual(H.exit_fields(True, True, ["input", "x"]), ("positive", "entries", "2"))

    def test_the_await_request_is_a_closed_grammar(self):
        ident = synthetic_ident(H)
        good = request("AWAIT", **keeper_values(ident, wait="60"))
        command, values = H.parse_request(good)
        self.assertEqual((command, values["wait"]), ("AWAIT", "60"))
        self.assertEqual(H.WANT["AWAIT"], "EXITED")
        for bad in (b"wait=abc", b"wait=0", b"wait=100", b"wait=06", b"wait="):
            with self.assertRaises(H.Refuse, msg=bad):
                H.parse_request(good.replace(b"wait=60", bad))

    def test_the_exited_frame_is_built_only_from_a_verified_live_identity_reply(self):
        keeper, _, _ = keeper_with()
        reply = keeper.handle("IDENT", {"attempt": keeper.ident["attempt"], "binding": keeper.ident["binding"]})
        checked = H.finish_frame(reply, dict(keeper.ident), "pidfd-v1:4242:987654", "PREPARED")
        built = H.exited_frame(checked, ("positive", "empty", "0"))
        kind, fields, records = H.parse_frame(built)
        keys = [key for key, _ in fields]
        self.assertEqual(kind, "EXITED")
        self.assertEqual(keys[: len(H.IDENTITY_KEYS)], list(H.IDENTITY_KEYS))
        self.assertEqual(keys[len(H.IDENTITY_KEYS):], ["peer", "exit", "tombstone", "entries"])
        self.assertEqual(records, [])
        refusal = H.refused("consumed", "keeper")
        self.assertEqual(H.exited_frame(refusal, ("positive", "empty", "0")), refusal)
        with self.assertRaises(H.Unproved):
            H.exited_frame(H.frame("OBSERVED", []), ("positive", "empty", "0"))

    def test_the_await_mode_refuses_a_different_boot_before_touching_anything(self):
        touched = []
        saved = {name: getattr(H, name) for name in ("preflight", "process_facts", "directory_fd", "exchange")}
        H.preflight = lambda: ("ffffffff-ffff-ffff-ffff-ffffffffffff", ())
        H.process_facts = lambda *a, **k: (1001, "sudo")
        H.directory_fd = lambda *a, **k: touched.append("directory_fd")
        H.exchange = lambda *a, **k: touched.append("exchange")
        ident = synthetic_ident(H)
        values = keeper_values(ident, wait="60")
        try:
            with self.assertRaises(H.Refuse) as caught:
                H.run_await("AWAIT", values, b"x", HELPER_SHA)
            self.assertEqual(caught.exception.reason, "boot-mismatch")
            self.assertEqual(touched, [])
        finally:
            for name, value in saved.items():
                setattr(H, name, value)

    def run_await_with(self, selected, named=None, fstat=None, listing=None):
        """Runs the real run_await over fakes of the Linux facilities and records what it waited on and looked at."""
        keeper, _, _ = keeper_with()
        ident = keeper.ident
        seen = {"select": [], "stat": 0, "listdir": 0}
        peer = SimpleNamespace(pid=4242, ticks="987654", pidfd=77)
        work = SimpleNamespace(fd=9, key=(64769, 555))
        saved = {name: getattr(H, name) for name in (
            "preflight", "process_facts", "directory_fd", "open_work", "manager_show", "match_manager", "exchange")}
        real_os, real_select = H.os, H.select

        class FakeOs:
            def __getattr__(self, name):
                return getattr(real_os, name)

            def stat(self, path, dir_fd=None, follow_symlinks=True):
                seen["stat"] += 1
                if named is Exception:
                    raise OSError(5, "io")
                return SimpleNamespace(st_dev=(named or work.key)[0], st_ino=(named or work.key)[1])

            def fstat(self, fd):
                return SimpleNamespace(st_dev=(fstat or work.key)[0], st_ino=(fstat or work.key)[1])

            def listdir(self, fd):
                seen["listdir"] += 1
                if listing is Exception:
                    raise OSError(5, "io")
                return list(listing or [])

        class FakeSelect:
            def select(self, r, w, x, timeout=None):
                seen["select"].append((tuple(r), timeout))
                return (list(r) if selected else [], [], [])

        reply = keeper.handle("IDENT", {"attempt": ident["attempt"], "binding": ident["binding"]})
        H.preflight = lambda: (ident["boot"], ())
        H.process_facts = lambda *a, **k: (1001, "sudo")
        H.directory_fd = lambda *a, **k: 3
        H.open_work = lambda *a, **k: work
        H.manager_show = lambda unit: b""
        H.match_manager = lambda *a, **k: None
        H.exchange = lambda *a, **k: (peer, reply)
        H.os, H.select = FakeOs(), FakeSelect()
        try:
            out = H.run_await("AWAIT", keeper_values(ident, wait="42"), b"x", HELPER_SHA)
        finally:
            H.os, H.select = real_os, real_select
            for name, value in saved.items():
                setattr(H, name, value)
        return dict(H.parse_frame(out)[1]), seen, peer

    def test_the_exit_is_waited_for_on_the_pidfd_of_the_verified_live_exchange(self):
        fields, seen, peer = self.run_await_with(True, listing=[])
        self.assertEqual((fields["exit"], fields["tombstone"], fields["entries"]), ("positive", "empty", "0"))
        self.assertEqual(seen["select"], [((peer.pidfd,), 42)])
        self.assertEqual(fields["peer"], "pidfd-v1:4242:987654")
        self.assertEqual((seen["stat"], seen["listdir"]), (1, 1))

    def test_no_exit_means_a_timeout_and_the_directory_is_not_even_looked_at(self):
        fields, seen, _ = self.run_await_with(False, listing=[])
        self.assertEqual((fields["exit"], fields["tombstone"], fields["entries"]), ("timeout", "unknown", "-"))
        self.assertEqual((seen["stat"], seen["listdir"]), (0, 0))

    def test_leftovers_a_replaced_directory_and_an_unreadable_one_are_each_reported_as_such(self):
        fields, _, _ = self.run_await_with(True, listing=["input", "sock"])
        self.assertEqual((fields["tombstone"], fields["entries"]), ("entries", "2"))
        fields, seen, _ = self.run_await_with(True, named=(64769, 556), listing=[])
        self.assertEqual((fields["tombstone"], fields["entries"]), ("replaced", "-"))
        self.assertEqual(seen["listdir"], 0)
        fields, _, _ = self.run_await_with(True, fstat=(1, 2), listing=[])
        self.assertEqual(fields["tombstone"], "replaced")
        fields, _, _ = self.run_await_with(True, listing=Exception)
        self.assertEqual((fields["tombstone"], fields["entries"]), ("unknown", "-"))
        fields, _, _ = self.run_await_with(True, named=Exception, listing=[])
        self.assertEqual((fields["tombstone"], fields["entries"]), ("unknown", "-"))

    def test_the_await_mode_is_reachable_and_refused_on_an_unsupported_host(self):
        if sys.platform == "linux" and hasattr(os, "geteuid") and os.geteuid() == 0:
            self.skipTest("a real Linux root host would run its own preflight")
        ident = synthetic_ident(H)
        raw = request("AWAIT", **keeper_values(ident, wait="60"))
        out = io.BytesIO()
        real = sys.stdout
        sys.stdout = SimpleNamespace(buffer=out)
        try:
            code = H.main(["await-exit"], b"helper-source", raw)
        finally:
            sys.stdout = real
        self.assertEqual(code, 0)
        self.assertEqual(H.parse_frame(out.getvalue())[0], "REFUSED")


class FaultFrameTests(unittest.TestCase):
    """Revision 5: a client mode that fails after the request left says where and in which fixed category, never why."""

    def run_main_failing(self, stage, error, argv=("observe",)):
        ident = synthetic_ident(H)
        raw = request("OBSERVE", **keeper_values(ident, **{"from": "0", "upto": "32"}))

        def failing(*a, **k):
            if stage is not None:
                H.at(stage)
            raise error

        saved = H.run_client
        H.run_client = failing
        out = io.BytesIO()
        real = sys.stdout
        sys.stdout = SimpleNamespace(buffer=out)
        try:
            code = H.main(list(argv), b"helper-source", raw)
        finally:
            sys.stdout = real
            H.run_client = saved
        return code, out.getvalue()

    def test_every_failure_class_has_one_fixed_cause_and_the_exit_stays_non_zero(self):
        import socket
        import struct
        import subprocess

        cases = (
            (socket.timeout("timed out"), "timeout"),
            (subprocess.TimeoutExpired(["systemctl"], 2), "timeout"),
            (H.Empty(), "empty"),
            (BrokenPipeError(32, "pipe"), "closed"),
            (ConnectionResetError(104, "reset"), "closed"),
            (H.Unproved(), "unproved"),
            (subprocess.CalledProcessError(1, ["systemctl"]), "subprocess"),
            (OSError(5, "io"), "os-error"),
            (ValueError("x"), "value"),
            (struct.error("x"), "value"),
        )
        for error, cause in cases:
            code, out = self.run_main_failing("read", error)
            self.assertEqual(code, 1, repr(error))
            kind, fields, records = H.parse_frame(out)
            self.assertEqual((kind, fields, records), ("FAULT", [("stage", "read"), ("cause", cause)], []), repr(error))

    def test_the_frame_never_carries_the_text_of_the_error_or_anything_not_in_the_closed_sets(self):
        secret = "synthetic-secret-/run/x token=abcdef"
        for error in (OSError(5, secret), ValueError(secret), H.Unproved(secret)):
            code, out = self.run_main_failing("peer", error)
            self.assertEqual(code, 1)
            self.assertNotIn(b"synthetic", out)
            self.assertNotIn(b"/run", out)
            kind, fields, _ = H.parse_frame(out)
            self.assertEqual(kind, "FAULT")
            self.assertIn(dict(fields)["stage"], H.FAULT_STAGES)
            self.assertIn(dict(fields)["cause"], H.FAULT_CAUSES)
        # A stage that is not one of the fixed ones can never be written.
        with self.assertRaises(ValueError):
            H.at("not-a-stage")

    def test_a_refusal_is_still_a_refusal_with_status_zero_and_a_fault_only_replaces_a_silent_exit(self):
        code, out = self.run_main_failing("workdir", H.Refuse("keeper-gone"))
        self.assertEqual(code, 0)
        self.assertEqual(H.parse_frame(out)[0], "REFUSED")

    def test_the_stage_is_where_the_failure_happened(self):
        code, out = self.run_main_failing(None, OSError(5, "io"))
        # Nothing recorded after the request was parsed: the stage is the first one.
        self.assertEqual(dict(H.parse_frame(out)[1])["stage"], "preflight")

    def exchange_with(self, recv, check=None):
        calls = []

        class FakeSock:
            def __init__(self, *a):
                pass

            def settimeout(self, value):
                calls.append(("timeout", value))

            def connect(self, path):
                calls.append("connect")

            def sendall(self, data):
                calls.append("send")

            def shutdown(self, how):
                calls.append("shutdown")

            def recv(self, size):
                calls.append("read")
                return recv()

            def close(self):
                pass

        peer = SimpleNamespace(pid=4242, ticks="1", pidfd=3, check=check or (lambda unit: None))
        real_socket, real_proof = H.socket.socket, H.peer_proof
        # Not every platform has AF_UNIX (a Windows Python does not): the fake needs only the constant.
        added = not hasattr(H.socket, "AF_UNIX")
        if added:
            H.socket.AF_UNIX = 1
        H.socket.socket = FakeSock
        H.peer_proof = lambda *a, **k: peer
        try:
            with H.ExitStack() as stack:
                try:
                    return H.exchange("/run/x/sock", b"IDENT\n", stack, "unit", (4242, "1")), calls
                except Exception as error:
                    return error, calls
        finally:
            H.socket.socket, H.peer_proof = real_socket, real_proof
            if added:
                del H.socket.AF_UNIX

    def test_an_empty_answer_and_a_timed_wait_for_it_are_told_apart_at_the_read_stage(self):
        import socket

        error, calls = self.exchange_with(lambda: b"")
        self.assertIsInstance(error, H.Empty)
        self.assertEqual(H.fault_cause(error), "empty")
        self.assertEqual(H.STAGE[0], "read")
        self.assertIn("send", calls)

        def stall():
            raise socket.timeout("timed out")

        error, _ = self.exchange_with(stall)
        self.assertEqual((H.fault_cause(error), H.STAGE[0]), ("timeout", "read"))

    def test_a_peer_that_changed_while_it_answered_is_the_verify_stage(self):
        replies = iter([b"x", b""])

        def changed(unit):
            raise H.Unproved()

        error, _ = self.exchange_with(lambda: next(replies), check=changed)
        self.assertEqual((H.fault_cause(error), H.STAGE[0]), ("unproved", "verify"))


TMPFS_RUN = b"36 25 0:30 / /run rw,nosuid,nodev,noexec - tmpfs tmpfs rw,size=1638400k,mode=755\n"
ROOT_MOUNT = b"25 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n"
DIRECTORY = 0o040000


class RunFilesystemTests(unittest.TestCase):
    def refusal(self, mountinfo, uid=0, mode=DIRECTORY | 0o755):
        with self.assertRaises(H.Refuse) as caught:
            H.check_run_filesystem(mountinfo, uid, mode)
        return caught.exception.reason

    def test_accepts_a_root_owned_tmpfs_that_is_not_writable_by_others(self):
        H.check_run_filesystem(ROOT_MOUNT + TMPFS_RUN, 0, DIRECTORY | 0o755)
        H.check_run_filesystem(ROOT_MOUNT + TMPFS_RUN, 0, DIRECTORY | 0o700)

    def test_refuses_every_other_filesystem_and_every_doubt(self):
        for fstype in (b"ext4", b"overlay", b"xfs", b"ramfs", b"9p", b"btrfs"):
            wrong = TMPFS_RUN.replace(b"- tmpfs tmpfs", b"- " + fstype + b" /dev/x")
            self.assertEqual(self.refusal(ROOT_MOUNT + wrong), "run-not-tmpfs", fstype)
        # /run that is not a mount of its own lives on the root filesystem, which is not a boot-lifetime tmpfs.
        self.assertEqual(self.refusal(ROOT_MOUNT), "run-not-tmpfs")
        self.assertEqual(self.refusal(b""), "run-not-tmpfs")
        self.assertEqual(self.refusal(b"not a mountinfo at all\n"), "run-not-tmpfs")
        # Only an exact mount point counts, and the topmost mount at /run decides.
        other = TMPFS_RUN.replace(b" /run ", b" /run/lock ")
        self.assertEqual(self.refusal(ROOT_MOUNT + other), "run-not-tmpfs")
        over = ROOT_MOUNT + TMPFS_RUN + b"40 36 8:2 / /run rw - ext4 /dev/sdb rw\n"
        self.assertEqual(self.refusal(over), "run-not-tmpfs")
        self.assertEqual(self.refusal(ROOT_MOUNT + TMPFS_RUN, uid=1000), "run-not-root-owned")
        for mode in (0o777, 0o775, 0o757, 0o722):
            self.assertEqual(
                self.refusal(ROOT_MOUNT + TMPFS_RUN, mode=DIRECTORY | mode), "run-not-root-owned", oct(mode))
        self.assertEqual(self.refusal(ROOT_MOUNT + TMPFS_RUN, mode=0o100644), "run-not-root-owned")

    def test_prepare_refuses_under_the_wrong_filesystem_before_any_write(self):
        touched = []
        saved = {name: getattr(H, name) for name in (
            "preflight", "process_facts", "directory_fd", "read_fixed", "exclusive_file", "subprocess")}
        real_os = H.os

        class FakeOs:
            def __getattr__(self, name):
                return getattr(real_os, name)

            def fstat(self, fd):
                return SimpleNamespace(st_uid=0, st_mode=DIRECTORY | 0o755, st_dev=1, st_ino=2)

            def mkdir(self, *a, **k):
                touched.append("mkdir")

        boot = "01234567-89ab-cdef-0123-456789abcdef"
        values = {"attempt": "attempt-a", "op": H.OP, "digest": H.operation_digest(HELPER_SHA, "attempt-a"),
                  "binding": BINDING, "scope": "sudo", "login": "1001", "boot": boot}
        H.preflight = lambda: (boot, ())
        H.process_facts = lambda *a, **k: (1001, "sudo")
        H.directory_fd = lambda *a, **k: 3
        H.exclusive_file = lambda *a, **k: touched.append("exclusive_file")
        H.subprocess = SimpleNamespace(run=lambda *a, **k: touched.append("run"), SubprocessError=Exception)
        H.os = FakeOs()
        try:
            for mountinfo in (ROOT_MOUNT, ROOT_MOUNT + TMPFS_RUN.replace(b"- tmpfs tmpfs", b"- ext4 /dev/x")):
                H.read_fixed = lambda path, limit, data=mountinfo: data
                with self.assertRaises(H.Refuse) as caught:
                    H.run_prepare("PREPARE", values, b"x", HELPER_SHA, b"source")
                self.assertEqual(caught.exception.reason, "run-not-tmpfs")
            def unreadable(path, limit):
                raise OSError(5, "io")
            H.read_fixed = unreadable
            with self.assertRaises(H.Refuse) as caught:
                H.run_prepare("PREPARE", values, b"x", HELPER_SHA, b"source")
            self.assertEqual(caught.exception.reason, "run-not-tmpfs")
            self.assertEqual(touched, [])
        finally:
            H.os = real_os
            for name, value in saved.items():
                setattr(H, name, value)


class PrepareTests(unittest.TestCase):
    def values(self, **extra):
        base = {"attempt": "attempt-a", "op": H.OP, "digest": H.operation_digest("d" * 64, "attempt-a"),
                "binding": BINDING, "scope": "sudo", "login": "1001", "boot": "01234567-89ab-cdef-0123-456789abcdef"}
        base.update(extra)
        return base

    def test_the_prepare_request_carries_the_expected_boot(self):
        raw = request("PREPARE", **self.values())
        command, values = H.parse_request(raw)
        self.assertEqual((command, values["boot"]), ("PREPARE", "01234567-89ab-cdef-0123-456789abcdef"))
        with self.assertRaises(H.Refuse):
            H.parse_request(raw.replace(b"boot=01234567-89ab-cdef-0123-456789abcdef", b"boot=nope"))

    def test_a_different_boot_is_refused_before_the_first_host_write(self):
        touched = []
        saved = {name: getattr(H, name) for name in ("preflight", "process_facts", "directory_fd", "subprocess")}
        H.preflight = lambda: ("ffffffff-ffff-ffff-ffff-ffffffffffff", ())
        H.process_facts = lambda *a, **k: (1001, "sudo")
        H.directory_fd = lambda *a, **k: touched.append("directory_fd")
        H.subprocess = SimpleNamespace(run=lambda *a, **k: touched.append("run"), SubprocessError=Exception)
        try:
            with self.assertRaises(H.Refuse) as caught:
                H.run_prepare("PREPARE", self.values(digest=H.operation_digest(HELPER_SHA, "attempt-a")),
                              b"x", HELPER_SHA, b"source")
            self.assertEqual(caught.exception.reason, "boot-mismatch")
            self.assertEqual(touched, [])
        finally:
            for name, value in saved.items():
                setattr(H, name, value)


class OsReleaseTests(unittest.TestCase):
    def test_summary_is_closed_and_bounded(self):
        raw = b'PRETTY_NAME="Ubuntu 24.04 LTS"\nID=ubuntu\nVERSION_ID="24.04"\nHOME_URL="https://x"\n'
        body = H.summarize_os_release(raw)
        self.assertEqual(H.parse_result(body), ("ubuntu", "24.04", H.hashlib.sha256(raw).hexdigest()))
        for bad in (b"", b"ID=ubuntu\n", b"ID=ubuntu\nID=debian\nVERSION_ID=1\n", b"ID=Ubuntu\nVERSION_ID=1\n",
                    "ID=ubuntu\nVERSION_ID=1\nX=\u00e9\n".encode(), b"ID=ubuntu\nVERSION_ID=1\n" + b"#" * 5000,
                    b'ID="a b"\nVERSION_ID=1\n'):
            with self.assertRaises(H.Unproved, msg=repr(bad)):
                H.summarize_os_release(bad)
        for bad in (b"", body + b"x", body.replace(b"id=", b"ID="), body.replace(b"\nsha256", b"\n\nsha256")):
            with self.assertRaises(H.Unproved, msg=repr(bad)):
                H.parse_result(bad)


class MainTests(unittest.TestCase):
    def run_main(self, argv, raw):
        out = io.BytesIO()
        fake = SimpleNamespace(buffer=out)
        real = sys.stdout
        sys.stdout = fake
        try:
            code = H.main(argv, b"helper-source", raw)
        finally:
            sys.stdout = real
        return code, out.getvalue()

    def test_a_bad_mode_or_request_changes_nothing_and_answers_a_helper_refusal(self):
        self.assertEqual(self.run_main(["bogus"], b"")[0], 2)
        self.assertEqual(self.run_main([], b"")[0], 2)
        self.assertEqual(self.run_main(["--keeper", "zz"], b"")[0], 2)
        for argv, raw in (
            (["observe"], b"garbage"),
            (["observe"], request("IDENT", attempt="attempt-a", binding=BINDING)),
            (["prepare"], request("IDENT", attempt="attempt-a", binding=BINDING)),
        ):
            code, out = self.run_main(argv, raw)
            self.assertEqual(code, 0)
            kind, fields, _ = H.parse_frame(out)
            self.assertEqual((kind, dict(fields)["reason"], dict(fields)["origin"]), ("REFUSED", "request", "helper"))

    def test_a_valid_request_on_an_unsupported_host_is_refused_before_any_effect(self):
        if sys.platform == "linux" and hasattr(os, "geteuid") and os.geteuid() == 0:
            self.skipTest("a real Linux root host would run its own preflight")
        ident = synthetic_ident(H)
        raw = request("OBSERVE", **keeper_values(ident, **{"from": "0", "upto": "64"}))
        code, out = self.run_main(["observe"], raw)
        self.assertEqual(code, 0)
        kind, fields, _ = H.parse_frame(out)
        self.assertEqual(kind, "REFUSED")
        self.assertIn(dict(fields)["reason"], ("unsupported-host", "not-root"))


if __name__ == "__main__":
    unittest.main(argv=[sys.argv[0]] + sys.argv[1:], verbosity=1)
