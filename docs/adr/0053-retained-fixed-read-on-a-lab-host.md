# ADR 0053: A retained fixed read, proved on a disposable host

Status: accepted for the internal module and its tests; not connected to any product path, route or job, and not a
general privileged step runner.

## Context

ADR 0035 describes detached SSH steps that survive a cut connection, and ADR 0054 requires that an outcome Swellwright
cannot tell is never repeated and never cleaned up on a guess. A privileged step that outlives its SSH session raises
three questions the process-table checks of the detached wrapper do not answer: whether the work stopped, which process
stopped, and whether a later session may remove the evidence. This ADR records a first, deliberately small mechanism
that answers them for **one fixed operation**, and the limits of what that proves.

## Decision

`packages/ssh` gains an internal module that reads `/etc/os-release` through a short-lived keeper.

- A trusted Python helper (digest-pinned, copied over SSH) starts the keeper as a transient system service with its own
  delegated cgroup, a hard run-time limit of 120 seconds and no state outside a private directory in `/run`. It refuses
  unless the host is Linux with Python 3.12 or newer, systemd, cgroup v2, `pidfd` and `SO_PEERPIDFD`, `/run` is a
  root-owned `tmpfs`, the boot ID is the one the caller expects, and the login UID is what the caller bound.
- The client binds the attempt to a root or sudo scope, the login UID, the destination and access revisions and the
  pinned host key before it sends `PREPARE`. A plain user login is refused. The attempt has one monotonic lifetime and
  allows one release; there is no second `PREPARE` as a check and no retry of an unconfirmed answer.
- Observation and the proof of the keeper's exit use fresh SSH sessions. The keeper's exit is proved by the pidfd of the
  very peer that answered over a kernel-proved socket, not by a name or a PID. The keeper removes its own objects, each
  only while it is still the object it recorded; an empty directory is left as the replay tombstone until reboot.
- A failed observation carries a bounded, sanitized reason (a fixed set of stages, causes and refusal codes), never
  remote text.
- The pure reducer (`retained-step-evidence`) and the intake (`retained-step-intake`) only accept evidence that is
  bound to the original attempt; a gap, a replay or a late answer never refreshes an authority.

## What is proved, and what is not

Proved on a disposable Ubuntu 24.04 host (systemd 255, cgroup v2) with a root password login and a pinned host key:
the full sequence above for this one operation, through reconnects, with the keeper's exit and tombstone confirmed
(the opt-in integration test in `retained-os-read.integration.test.ts`; offline suites cover the failure paths).

Not claimed: isolation from a hostile root or an arbitrary UID 0 payload (the keeper and the host are trusted), recovery
after the keeper dies, after the Swellwright process restarts or after a reboot (those end as `unknown`), the sudo login
(implemented, not run on a host), any other Ubuntu release, or any generic command, file or package step. A host without
the required kernel features is refused. Using this for Deploy needs a further decision and its own proof.

## Consequences

The module is not exported and has no caller. Its tests run offline in CI; the integration test is skipped without
`SW_TEST_RETAINED_R3=1` and a caller-supplied fixture and must never be enabled against a host that is not disposable.
A later ADR decides how generic privileged steps keep evidence across a keeper's death and a reboot.
