"""A scripted stand-in for the host, driven by the TypeScript tests over JSON lines.

It runs the packaged helper's real request parser, keeper state machine, frame encoder and client-side reply
check; only the Linux anchors (cgroups, pidfds, systemd) are replaced by the fake port. It exists to prove that
the TypeScript encoders and parsers agree with the host's, not to prove anything about a real host.

Usage: python simulate_host.py <path to the extracted helper source>
Input lines are JSON objects; every input line gets exactly one JSON line in answer.
"""

import base64
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fake_port import Clock, FakePort, load_helper  # noqa: E402

H = load_helper(sys.argv[1])
MODES = {"prepare": "PREPARE", "release": "RELEASE", "observe": "OBSERVE", "await-exit": "AWAIT"}
BOOT = "01234567-89ab-cdef-0123-456789abcdef"


class World:
    def __init__(self):
        self.helper_sha = None
        self.scope = "sudo"
        self.login = 1001
        self.keeper = None
        self.port = None
        self.clock = Clock()
        self.lose_replies = 0
        self.facts_ok = True
        self.exit_report = ("positive", "empty", "0")

    def expected(self, values, attempt):
        expected = H.expected_identity(self.helper_sha, attempt, (self.login, self.scope), values)
        return expected

    def prepare(self, values, raw):
        if (str(self.login), self.scope) != (values["login"], values["scope"]):
            raise H.Refuse("scope-mismatch")
        attempt = values["attempt"]
        if values["boot"] != BOOT:
            raise H.Refuse("boot-mismatch")
        if values["digest"] != H.operation_digest(self.helper_sha, attempt):
            raise H.Refuse("digest-mismatch")
        if self.keeper is not None:
            raise H.Refuse("exists")
        token = H.token_for(attempt)
        ident = {
            "op": H.OP, "helper": self.helper_sha, "digest": values["digest"], "binding": values["binding"],
            "attempt": attempt, "scope": self.scope, "login": str(self.login), "euid": "0",
            "boot": BOOT, "inv": "e" * 32, "unit": H.unit_for(token),
            "keeper": "4242:987654", "group": "cg-777", "gen": "1",
            "input": H.make_input_id(64769, 1234, "f" * 64), "workdir": "64769:555",
        }
        self.port = FakePort(H)
        self.keeper = H.Keeper(self.port, ident, self.clock)
        reply = self.keeper.handle("IDENT", {"attempt": attempt, "binding": values["binding"]})
        expected = self.expected(values, attempt)
        expected.update({key: ident[key] for key in ("boot", "inv", "keeper", "group", "input", "workdir")})
        return H.finish_frame(reply, expected, "pidfd-v1:" + ident["keeper"], "PREPARED")

    def client(self, command, values, raw):
        if self.keeper is None:
            raise H.Refuse("keeper-gone")
        if (str(self.login), self.scope) != (values["login"], values["scope"]):
            raise H.Refuse("scope-mismatch")
        if values["boot"] != self.keeper.ident["boot"]:
            raise H.Refuse("boot-mismatch")
        if values["workdir"] != self.keeper.ident["workdir"]:
            raise H.Refuse("workdir-mismatch")
        peer = "pidfd-v1:" + self.keeper.ident["keeper"]
        expected = self.expected(values, values["attempt"])
        if command == "AWAIT":
            # The watcher proves the live keeper with an identity request, then reports the exit it waited for.
            reply = self.keeper.handle("IDENT", {"attempt": values["attempt"], "binding": values["binding"]})
            checked = H.finish_frame(reply, expected, peer, "PREPARED")
            return H.exited_frame(checked, self.exit_report)
        reply = self.keeper.handle(command, values)
        return H.finish_frame(reply, expected, peer, H.WANT[command])

    def exec(self, mode, raw):
        try:
            command, values = H.parse_request(raw)
            if command != MODES[mode]:
                raise H.Refuse("request")
            frame = self.prepare(values, raw) if command == "PREPARE" else self.client(command, values, raw)
        except H.Refuse as refusal:
            frame = H.refused(refusal.reason, "helper")
        if self.lose_replies > 0:
            self.lose_replies -= 1
            return None
        return frame


def answer(world, message):
    op = message["op"]
    if op == "config":
        world.helper_sha = message["helperSha"]
        world.scope = message.get("scope", world.scope)
        world.login = message.get("login", world.login)
        return {}
    if op == "reset":
        world.keeper = None
        world.port = None
        world.lose_replies = 0
        return {}
    if op == "exec":
        frame = world.exec(message["mode"], message["request"].encode("latin-1"))
        return {"none": True} if frame is None else {"frame": base64.b64encode(frame).decode("ascii")}
    if op == "advance":
        world.port.status = tuple(message["status"]) if message.get("status") else None
        world.keeper.step()
        return {"state": world.keeper.state, "records": len(world.keeper.journal)}
    if op == "clock":
        world.clock.now += message["delta"]
        return {}
    if op == "fail":
        world.port.fail = set(message["names"])
        return {}
    if op == "lose":
        world.lose_replies = message["count"]
        return {}
    if op == "set_exit":
        world.exit_report = tuple(message["report"])
        return {}
    if op == "has_keeper":
        return {"present": world.keeper is not None}
    if op == "inspect":
        return {"state": world.keeper.state, "calls": world.port.calls, "records": len(world.keeper.journal)}
    if op == "frame":
        return {"frame": base64.b64encode(H.frame(message["kind"], message.get("fields", []),
                                                 [tuple(r) for r in message.get("records", [])])).decode("ascii")}
    return {"error": "unknown op"}


def main():
    world = World()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            reply = answer(world, json.loads(line))
        except Exception as error:  # the harness must always answer
            reply = {"error": type(error).__name__ + ": " + str(error)}
        sys.stdout.write(json.dumps(reply) + "\n")
        sys.stdout.flush()


main()
