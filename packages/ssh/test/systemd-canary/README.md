# A1a-p0: disposable systemd evidence canary

This is a test fixture, not an SSH mechanism, installer, or support claim. The
existing SSH protocol does not run it. A completed fixture run is not permission
to implement the production transition until the Lead reviews its evidence.

## Offline (no systemd, no VM)

From the repository root:

```text
python -B -m unittest discover -s packages/ssh/test/systemd-canary -v
```

These tests use fake manager and process observations and disposable local files.
They do not call the CLI, execute systemd, or establish Linux behavior.

## Lead run: dedicated throwaway VM only

First use a clean, destroyable Ubuntu 20.04 VM with its stock systemd 245;
record the actual version and OS maintenance/update status. Use a local root
console and a reviewed copy of this source. No existing services are used as
fixtures, and no network, external logins, boot changes, or installation steps
are needed. Do not run in a shared host, production environment, or container.
Root, Linux, systemd PID 1, and matching manager namespaces are checked, but
those checks **cannot establish that a machine is disposable**. The explicit
opt-in is the operator's attestation.

```sh
/usr/bin/python3 -I packages/ssh/test/systemd-canary/canary.py --disposable-vm start
```

Keep the printed run ID. `start` queues a uniquely named transient observer and
exits; its non-inherited lease must be released before the observer starts any
payloads. A successful return only acknowledges the queue request. Do not keep a
controller running or call `report` in a loop to drive execution. Wait for the
observer independently (allow 105 seconds after `start` exits), then collect
the ledger from another local console:

```sh
/usr/bin/python3 -I packages/ssh/test/systemd-canary/canary.py --disposable-vm report RUN_ID
```

The observer and each scenario use different transient services; the observer
has no `PartOf`, `BindsTo`, or completion trigger on a payload, and runs neither
inside its cgroup nor from the returning controller. The only `ExecStopPost`
hook records synthetic stop diagnostics **inside** the stop unit. It cannot
authorize cleanup. The finalizer is the separately started observer, which
validates its cgroup separation during binding. Check this property on 245;
shared `system.slice` ancestry is not shared unit membership.

Each system manager CLI call allows 2 seconds; the observer has a 100-second
runtime cap. Payload units allow 20 seconds, a 5-second start timeout, and a
2-second stop timeout with `KillMode=control-group` and `SendSIGKILL=yes`. The
observer starts transition polls inside an 8-second window, with a 50 ms sleep
between iterations; an in-flight manager query may add up to 2 seconds.
The nominal budget is 5 seconds for the initiator lease, 27 seconds each for
natural/failure (2 launch + 6 readiness + 2 bind + 8 sample + 5 outcome + 4
cleanup), and 28 seconds for stop (2 launch + 6 readiness + 2 bind + 4 request +
10 observation + 4 cleanup): 87 seconds before scheduling, process creation,
and filesystem overhead. The runtime cap can end a delayed run before its
ledger is complete. Child fixtures have their own deadlines.
Nothing triggers a repeat or creates a replacement unit on an unknown result.

## Evidence to retain for review

Record the VM image, OS version, kernel and systemd version, manager hierarchy,
and all available JSON lines. Report whether the
initiator exited before the observer did any work. Do not export raw journals,
host identifiers, or process tables. `observer finished` means reports were
written, **not** that the canary or any scenario passed. This status goes to
stderr; stdout contains at most three JSON lines, together under 4 KiB.
Each scenario row is published atomically in the private `/run` workspace when
the scenario returns. Rows survive the initiating SSH connection, not a VM
reboot; a runtime-capped observer may leave the current row absent.

| Scenario | Outcome evidence | Separate stop/quiescence evidence | Output and cleanup |
| --- | --- | --- | --- |
| Start (all scenarios) | `started: true` requires a nonzero manager invocation matching the fixture, expected `ControlGroup`, and exactly the two live fixture processes in it | A positive populated sample in the bound cgroup | No cleanup on start alone |
| `natural` | Same invocation, `active/exited`, `Result=success`, main exit 0 | Same cgroup observed empty after release | `cleanup: removed` only with quiescence |
| `failure` | Same invocation, `failed/failed`, `Result=exit-code`, main exit 17 | Same positive emptiness requirement, independent of the nonzero outcome | Input removal does not convert failure to success |
| `stop` | `stop_requested: true` acknowledges the request, not completion. An exact, invocation-bound stop-hook marker may record a timeout after main TERM; `signal:15` refers only to the main process | Require an exact marker, a same-name/description/invocation/cgroup terminal manager observation (`failed/failed` or `inactive/dead` with `Result=timeout`), then a fresh positive empty read of the original cgroup | `late_output: true` means the exact invocation-bound fixture output was written after TERM and main exit. It is separate evidence and stays on disk even if cleanup is not authorized |

`last_sample` and `sample_ms` record the last probe result and elapsed time
from immediately before requesting stop or releasing the payload. They are
not the manager's own timestamps. `pre_marker_empty_ms` records the first
empty observation before the exact stop marker, not a completion assertion:
`ExecStopPost` may still enter the cgroup. Even a marker can be written before
that hook exits. `stop_settled` records that the subsequent manager check
matched; it does not establish cgroup emptiness. Polling can still collect the
two diagnostic files after the cgroup is gone. Any unavailable cgroup
observation breaks continuity for cleanup; neither a late marker nor a later
unverified empty read repairs it. Do not label a stop as cancelled, equate
termination with undo, or infer that the child received a particular
signal from a timeout and its disappearance.

### Reading the p1 diagnostic ledger

Each `diag` stream stores a fixed category as `[first_ms, polls]`. `first_ms`
is monotonic elapsed time from entry to that scenario (capped at 100,000 ms);
`polls` saturates at 255. `diag.last` is the latest category per stream.
`diag.late` and `diag.outcome` are independent first observation times and
appear only when verified. The older `sample_ms` and `pre_marker_empty_ms`
still use the time just before release or stop, not the scenario entry time.

- `cg`: `population` or `empty` only after both directory checks pass.
  `boot_mismatch`, `ns_mismatch` and `context_unreadable` describe the context
  check; `fd_unreadable` means the captured directory could not be statted.
  `dir_missing`, `dir_replaced` (including an unlinked original inode) and
  `dir_unreadable` describe the directory checks. `event_absent`,
  `event_unreadable` and `event_malformed` describe the observed read from an
  otherwise corroborated directory. The v1 flat-fixture check can report
  `v1_nested`. Every nonpositive reason still maps to the original `unavailable`;
  an initial `empty` is not successful binding. `dir_missing` says what a poll
  saw, not who removed the cgroup, why, or exactly when.
- `id`, `group`, `result`: normalized classes from **existing** manager queries
  at binding, the requested stop and its eligible checks, outcome collection,
  or final best-effort stop. `unbound` is a named unit before live binding.
  `no_reply` includes failed, timed-out, or unreadable command responses; it does
  not distinguish an absent unit from a failed query. `bad_reply`, `unit_other`,
  `inv_missing` and `inv_other` distinguish parse and identity checks. Group
  and result are classified only for the bound invocation: `missing` means an
  absent or empty field; `other` is not one of the expected values. Values
  from unbound/mismatched responses are not exported. If stop observation is
  no longer eligible for quiescence, a snapshot at final best-effort stop can
  still inform the ledger; the first observed transition is not the event time
  or a correlated stop-job result.
- `post`: `missing` means no marker at that poll; it does not prove that the
  hook never ran. `unreadable`, `inv_invalid`, `inv_other` and `fields_mismatch`
  distinguish other nonmatches. `match` is the original exact-byte predicate.
  No field text or invocation identifier is exported by these streams.

### 245 hierarchy questions

- **Legacy v1:** `name=systemd` must be supported by PID 1's membership and the
  aligned `/sys/fs/cgroup/systemd` mount. Compare the live unit membership
  against both known fixture processes. Read `cgroup.procs` on the same
  bound directory and reject child cgroups; v1 emptiness here depends on the
  controlled fixture staying flat and not moving tasks. It says nothing about
  an arbitrary subtree or a real payload.
- **Hybrid:** the mere presence of cgroup2 is insufficient. If PID 1 and
  the known unit members corroborate `/sys/fs/cgroup/unified` as the tracking
  mount, record `hybrid-v2` and use `cgroup.events`. Otherwise a proved
  `name=systemd` hierarchy may be usable if there was no competing v2
  candidate. A failed live membership check makes this run inconclusive;
  do not silently retry using a different hierarchy.
- **Unified v2:** same checks on the `/sys/fs/cgroup` mount; look for
  hierarchical `populated 1` then `populated 0` in `cgroup.events`. The probe
  holds the observed directory open and checks its boot, namespace, device
  and inode continuity. It does not require cgroup v2 on other systems or use
  `cgroup.kill`, `ExitType=cgroup`, `OnSuccess`, or `LoadCredential`.

An empty `ps` result, a single `inactive` state, a missing unit, and a cgroup
that disappeared before a positive empty read are **not** quiescence evidence.
On 245 specifically, check whether the manager prunes the bound cgroup before
the external observer can read it empty (even with `RemainAfterExit` or after
`ExecStopPost`), or loses the bound invocation or cgroup property before the
required post-hook manager check. If either happens, keep quiescence and cleanup
**inconclusive**, even with complete diagnostics. A pinned directory FD
can identify the observed directory; it is not a promise that systemd retains
its entries. Do not use timing, a known exit code, or a missing marker as a
replacement. If no positive observation survives, the next question for
design review is which supported manager/kernel event or ownership arrangement
can make it observable without coupling the finalizer to the stopped cgroup.

### Resource disposition and remaining gates

Each requested or best-effort emergency stop checks the exact unit name,
description, and original nonzero `InvocationID` established during binding.
No proven invocation or a mismatch means no stop: leave the existing runtime
bounds and whole-VM disposal in place. The check and name-based `systemctl
stop` are separate manager calls, not an atomic compare-and-stop; this fixture
assumes exclusive control of its units in the disposable VM. The observer
removes only the synthetic input leaf per positively quiescent scenario, never output or
the ledger. Unknown inputs and any failed unit metadata are intentionally
retained for review; the per-run `/run` directory has mode `0700`. Collect the
ledger, then discard the **entire dedicated VM**. Do not sweep prefixes, clear
journals, or reuse its workspace. A missing ledger, unexpected process, or
manager timeout is not a cleanup attestation.

This does not prove crash or reboot recovery, support for nested/custom
hierarchies or detached workloads, SSH password-root/sudo/admission behavior,
or safety of a real payload. Keep 20.04 an exploratory result regardless of
the ledger. Use separate clean VM acceptance for the intended 24.04 LTS Deploy
baseline and separately for the 26.04 candidate. Never change an OS support
claim, standard SSH, or production execution on the strength of offline tests.
