"""Test doubles shared by the unit tests and the TypeScript simulation of the host.

The fake port stands in for the Linux-only anchors of the keeper. It records every call, so a test can prove
which effects did and did not happen, and it can be told to fail at one named step.
"""

import importlib.util
import sys


def load_helper(path):
    spec = importlib.util.spec_from_file_location("swhelper_under_test", path)
    module = importlib.util.module_from_spec(spec)
    sys.modules["swhelper_under_test"] = module
    spec.loader.exec_module(module)
    return module


class Clock:
    def __init__(self, now=1000.0):
        self.now = now

    def __call__(self):
        return self.now


class FakePort:
    STEPS = ("check", "spawn_gated", "admit", "verify_member", "open_gate", "poll_child", "result", "kill_group",
             "verify_empty", "recheck_input", "unlink_input", "verify_input_absent")

    def __init__(self, helper, fail=()):
        self.helper = helper
        self.fail = set(fail)
        self.calls = []
        self.status = None
        self.sample = ("ubuntu", "24.04", "b" * 64)
        self.aborted = False

    def _step(self, name):
        self.calls.append(name)
        if name in self.fail:
            raise self.helper.Unproved()

    def check(self):
        self._step("check")

    def spawn_gated(self):
        self._step("spawn_gated")

    def admit(self):
        self._step("admit")

    def verify_member(self):
        self._step("verify_member")

    def open_gate(self):
        self._step("open_gate")

    def poll_child(self):
        self._step("poll_child")
        return self.status

    def result(self):
        self._step("result")
        return self.sample

    def kill_group(self):
        self._step("kill_group")

    def verify_empty(self):
        self._step("verify_empty")

    def recheck_input(self):
        self._step("recheck_input")

    def unlink_input(self):
        self._step("unlink_input")

    def verify_input_absent(self):
        self._step("verify_input_absent")

    def remove_owned(self):
        self._step("remove_owned")

    def abort(self):
        self.calls.append("abort")
        self.aborted = True

    def count(self, name):
        return self.calls.count(name)


def synthetic_ident(helper, attempt="attempt-a", binding="c" * 64, scope="sudo", login="1001",
                    helper_sha="d" * 64):
    token = helper.token_for(attempt)
    return {
        "op": helper.OP, "helper": helper_sha, "digest": helper.operation_digest(helper_sha, attempt),
        "binding": binding, "attempt": attempt, "scope": scope, "login": login, "euid": "0",
        "boot": "01234567-89ab-cdef-0123-456789abcdef", "inv": "e" * 32, "unit": helper.unit_for(token),
        "keeper": "4242:987654", "group": "cg-777", "gen": "1",
        "input": helper.make_input_id(64769, 1234, "f" * 64), "workdir": "64769:555",
    }
