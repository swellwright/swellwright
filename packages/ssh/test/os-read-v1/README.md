# Retained `os-release-read-v1` (internal, opt-in)

Test material for `packages/ssh/src/retained-os-read*.ts`: one fixed, bounded, built-in read of OS metadata, run by a
non-restarting transient **keeper** on the host. It is not exported from the package, not reachable from the command
or check runners and takes no program, argument, shell text or file from a caller.

## What the pieces do

- `prepareOsRead` creates the original keeper and captures the original binding (attempt, operation digest, numeric
  login and effective UID, scope, destination and access revisions, negotiated host pin, helper revision, boot,
  invocation, keeper, group, journal generation, input identity). It runs **no** workload. The caller supplies, out of
  band and separately from the target, the **expected boot id**, the **host key pin** and the **numeric login UID**
  (`OsReadExpectation`). The handshake is constrained to that pin before any credential is sent, the boot is
  validated by the helper before its first host write, and a login whose kernel audit UID (`/proc/self/loginuid`) is
  absent or unset is refused before anything is changed.
- `releaseOsReadOnce` asks that keeper, once, to run the read. Its handshake is constrained to the ORIGINAL pin. After
  the connection exists, the bound, the scope and the claim are checked and taken without an `await` in between, so two
  concurrent calls send at most once. The keeper consumes the release before any effect. An unconfirmed answer is never
  repeated; a failure after the host changed is reported as `partial-effect`, never as a clean refusal. The in-process
  bookkeeping is hard-bounded and never evicts or forgets: a full store refuses, a claim never expires by the wall clock, and
  a bound that was seen passed stays passed (latched), so a wall clock that jumps forward and back reopens nothing.
- `observeOsRead` opens a **new** connection, constrained to the original pin. The observation is bound to one original
  record before anything else, also on the early returns. The helper connects to the keeper's socket and proves the keeper
  with the kernel on that connected peer (`SO_PEERCRED` plus `SO_PEERPIDFD`, start time and control group), in the same
  exchange. The bounded journal is checked against the original binding and consumed by the retained step intake. A
  blocked keeper is propagated (sticky): its cleanup readiness is cleared in `observation.assessment` while a proved
  outcome stays. A sample is taken only from a fully accepted frame and can never change. Observation is read-only; the
  keeper alone removes its own input after it has seen closed admission and a recursive empty group.

Terminal outcome, membership and closed admission, recursive empty, and the exact-input cleanup acknowledgement are
separate journal records. A round that proves nothing is a known gap: nothing pending is joined across it.

## Limits

Trusted host, systemd, helper and the one read. **Not** isolation against an arbitrary UID 0, and **not** a sandbox: the
read runs as UID 0 in a fork of the trusted helper. **No durability**: nothing survives the death of the keeper, a restart
of the client or a reboot (the release bookkeeping is in memory and is not carried across a restart either); EOF or a lost
connection proves nothing about the host. Ubuntu 24.04, systemd 255 and cgroup v2 only (kernel support for
`SO_PEERPIDFD` is required; there is no PID-only fallback). The keeper lives at most 120 seconds, and a stale 0700 work
directory under `/run` stays until reboot if the keeper is killed before it cleans its input. A plain (non-root,
non-sudo) login is refused: there is no privilege transition proof.

Run the real-host test only on a separately authorized disposable host.

## Tests

- `test_os_read_host.py` runs the packaged helper's pure parts and the keeper state machine over a fake port. It is run
  by `retained-os-read-host.test.ts` (Python 3.11 or newer is required and a missing interpreter fails the suite).
- `simulate_host.py` serves the TypeScript adapter tests with the real request parser, keeper, encoder and client-side
  reply check over JSON lines; only the Linux anchors are fake.
- `src/retained-os-read.integration.test.ts` runs the same packaged helper against a real, disposable Ubuntu 24.04 host.
  It is skipped unless `SW_TEST_RETAINED_R3=1`; once opted in nothing is skipped and a bad fixture fails before a
  connection exists. It never calls `integrationTarget` (which would learn the pin from the target), never uses a key and
  never reads a credential from a file or from the ambient SSH settings.

### Lab fixture contract (the exact interface to private lab tooling)

The caller provides these environment variables; this repository contains no credentials and the test infers nothing.
`parseRetainedFixture` validates them strictly and throws on anything missing, malformed or contradicting.

| Variable | Meaning |
| --- | --- |
| `SW_TEST_RETAINED_R3` | must be `1` |
| `SW_TEST_RETAINED_MODE` | `root` or `sudo`, explicit |
| `SW_TEST_RETAINED_HOST`, `SW_TEST_RETAINED_PORT` | endpoint (port optional, default 22) |
| `SW_TEST_RETAINED_USER` | `root` in root mode, another user in sudo mode |
| `SW_TEST_RETAINED_PASSWORD` | login password (password login only) |
| `SW_TEST_RETAINED_SUDO_PASSWORD` or `SW_TEST_RETAINED_SUDO_NOPASSWD=1` | sudo mode only, exactly one of them |
| `SW_TEST_RETAINED_HOST_PIN` | `SHA256:` host key pin, obtained out of band |
| `SW_TEST_RETAINED_BOOT_ID` | boot id of the host, obtained out of band |
| `SW_TEST_RETAINED_LOGIN_UID` | numeric expected login UID (`0` in root mode, at least 1 in sudo mode) |
| `SW_TEST_RETAINED_DESTINATION_ID`, `_DESTINATION_REVISION`, `_ACCESS_ID`, `_ACCESS_REVISION` | the source binding |

The login mode is printed only after the run has passed and has asserted the mode it exercised.

### Cleanup and the verdict (there is no test-side deletion)

The test deletes nothing. The keeper removes its own objects itself, at the very end of its life: `sock`, `spec` and
`helper.py`, each only while it is still the very object recorded at the start (type, device, inode), by name relative
to its one pinned directory descriptor, and it stops at the first doubt without retrying. Its input is removed earlier by
the workload cleanup (with its own acknowledgement), which is **not** the end of the keeper.

`awaitOsReadExit` is a separate, read-only proof, one attempt, started while the keeper is alive: the helper repeats the
kernel UID/scope and the exact boot, proves the original live keeper over a kernel-proved peer (exact boot, invocation and
identity), keeps the pidfd of that exchange, waits for the keeper's actual exit, and then reports whether the pinned
directory is still the same object and what it contains. A lost or unusable answer is `unproved` and is never repeated.

`cleanupVerdict` passes only a run with an unblocked host, the accepted cleanup acknowledgement, a clean workload exit,
closed admission and a recursive empty group, a positive exit of the original keeper and a final tombstone that is
exactly the empty directory. Leftover payload, an unproved exit, a replaced or unreadable directory all fail; nothing is
tolerated while claiming a pass. The empty directory is the replay tombstone and lives until the disposable host reboots
(it is on a tmpfs). A stale directory may remain when a keeper is killed before it cleans up; it is reported, not forced.

### One lifetime per attempt, origin binding and the `/run` check

- **One monotonic deadline per prepared identity.** Release, observation and the exit watcher, and every independently
  deserialized copy of a record within the process, share one deadline on the monotonic clock. It is fixed when the
  identity is first seen (at prepare: the host's verified 120 seconds from the moment the request was sent; for an
  identity first seen later in this process: what is left of that, capped once by the wall clock). After that the wall
  clock plays no part: a wall that jumps forward or back neither renews nor shortens anything. The registry is hard-bounded
  (1024), never evicts, and a full registry refuses (`bookkeeping-full`) before anything is sent. **This is not a
  cold-process recovery:** a new process starts a new lifetime from the wall clock again.
- **The release window closes a margin (30 seconds) before the full, irreversible expiry**; a safe observation and the
  watcher still work in that margin. The remaining time is rechecked after the connection opens and before the request,
  every wait is limited to what is left, and any reply that arrives after the expiry is rejected, even a valid exit proof
  or a valid journal: the observation, its sample and the release claim stay as they were. Once expired in any mode, it is
  expired in all of them.
- **No PREPARE replay as a final check.** The exit watcher already reads the exact, pinned directory after the keeper's
  actual exit. A repeated PREPARE (`exists`) is covered by the offline regression only; the real-host test sends none.
- **The exit proof is bound to the complete verified origin.** A proof is issued only by this module and carries the digest
  of the whole original record; `cleanupVerdict` rejects a proof of attempt A for the observation of attempt B and any
  object that merely looks like a proof.
- **`/run` is checked before the first host write.** The helper requires the topmost mount at `/run` to be a real tmpfs and
  the directory to be root-owned and not writable by others (`run-not-tmpfs` / `run-not-root-owned`), because the
  boot-lifetime of the empty tombstone depends on it. This adds no cleanup scope.

The real-host test passed for the fixed read on disposable Ubuntu 24.04 with systemd 255, cgroup v2, password-only
authentication for the `root` test session and a pinned host key: one test passed with no skips. Fresh SSH sessions
observed the original keeper, its exit and its empty tombstone. This does not establish that the host offers no other
login methods. Sudo and other Ubuntu releases were not tested on a host. This run does not prove recovery after keeper
death, client restart or reboot.

### Failure reasons (revision 5)

The first live run ended with `unconfirmed` after release. Revision 5 reports a bounded reason without changing the
verdict. The new reason placed the next failure at the SSH handshake; the lab launcher had exhausted its connection
limit before the watcher and post-release observation could connect. The run described above passed with the launcher
corrected; no change to the adapter's decision rules was needed.

- **A fault frame.** Where a client mode used to exit with status 1 and no output, it still exits with status 1 and now prints one frame `SWRET/1 FAULT` with `stage` (one of 14 fixed stage names) and `cause` (one of 7 fixed categories: `timeout`, `empty`, `closed`, `unproved`, `os-error`, `subprocess`, `value`). Both come from the class of the error and the stage counter, never from the text of an error, a path or an identity. A non-zero status is never an answer: the adapter reads that output only for this frame.
- **The adapter's reason.** `observeOsRead` (and the watcher, as `failure` on an unproved result) carries one bounded label: `session-connect:<reason>`, `session-auth`, `session-timeout`, `session-lost`, `session-host-key`, `session-other`, `exec-timeout`, `exec-lost`, `exec-error`, `output-oversize`, `empty-answer`, `helper-exit`, `bad-frame`, `budget-exhausted`, `helper-fault:<stage>:<cause>`, `helper-refused:<code>` or `keeper-refused:<code>` (codes from a closed list, otherwise `other`). Nothing decides on it.
- **The real-host test** prints it in the failure message and as a TAP diagnostic, together with the state of the exit watcher.
- **Not inferred.** There is no `keeper-busy` label: a failure does not prove that the keeper was busy.
