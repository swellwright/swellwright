# A1a-P2: retained cgroup evidence canary

Test fixture only. No product path runs it. It tests whether a dedicated,
retained workload cgroup can give stronger evidence than the disappearance
observed in P1. It does not attribute that disappearance to a particular
cause. Offline tests do not prove the Linux lifecycle.

```sh
python -B -m unittest discover -s packages/ssh/test/systemd-retained-canary -v
```

## Future one-shot validation, after independent review

Use a dedicated, disposable Ubuntu **24.04** VM with the stock **systemd
255**, unified cgroup v2, and a trusted root console. No shared host,
container, SSH path, network, credentials, other services, or installation.
Use a reviewed, trusted copy of the script. Opt-in is an operator
attestation; the script cannot verify disposability or defend against
another root actor, a modified manager/kernel, or local unit overrides.
Do not rerun after an uncertain result. There is no resume or fallback.

```sh
/usr/bin/python3 -I packages/ssh/test/systemd-retained-canary/retained.py --disposable-vm
```

The launcher starts **one** uniquely named transient system service. The
launcher waits up to 45 seconds; the service has a 35-second runtime cap,
a 3-second start timeout, and a 2-second manager stop timeout. It is not
restarted. A launcher loss does not cancel accepted manager work; on a full
VM, the cap remains the bound for this service. Unit collection is not
evidence of a stopped workload. The fixture does not stop or reset any named
unit via `systemctl`, change other unit settings, modify the host's cgroup
hierarchy outside this service's delegated descendants, or run a command
supplied by the caller.

## What is measured

1. The system manager owns the transient service's cgroup. Its controller
   process is started in the `control` child by `DelegateSubgroup=control`.
   The controller alone creates each separate workload sibling under the
   delegated root. Boot ID and PID, mount and cgroup namespace identity must
   agree with local PID 1; exact unit, `InvocationID`, main PID, and active
   manager properties must still match. The mount, slice, unit, control,
   workload, and evidence/control files are opened or checked through fixed
   names and descriptor-relative identities. Identity is checked before and
   after each recursive population read.
2. Each workload is initially empty, domain type, and limited to zero further
   nesting. The only admission is a direct fork whose fixed routine closes
   inherited file descriptors except its two pipe ends, blocks on the gate
   and announces readiness. The child remains root; this is not a sandbox.
   The controller keeps its pidfd and leaves the child unreaped
   until outcome collection. It consumes enrollment before writing the
   child's PID to the pinned `cgroup.procs`, closes the writer, and verifies
   live membership, sole membership and positive recursive population
   before releasing the routine. It never enrolls again. This is an
   invariant of this fixed workload, not containment of arbitrary root code.
3. Natural and failure runs offer wait statuses 0 and 17. The stop run
   waits for readiness, requests `SIGTERM` using only the verified child's
   pidfd and requires the child's private late byte after it receives the
   signal from the controller. Only then, with the same live sole child and
   pinned domain workload controls, does it issue `cgroup.kill=1` through
   the workload descriptor. It does not signal the controller, the root of
   the service, a process group, or a remembered numeric PID. A missing or
   unproved control denies that step; normal manager enforcement of the
   transient service's own deadlines is independent and not accepted as
   evidence.
4. Outcome is written before the controller releases its retained group.
   Reaping alone is not enough: cleanup needs a positive recursive
   `populated=0` in the same retained cgroup after enrollment is closed and
   the child is reaped. Only still-populated samples may be polled (nominal
   one second plus an in-flight sample); missing/replaced or unreadable
   observations stop proof immediately. Only the verified per-case inert
   input is then removed, with a final same-group proof immediately before
   removal. `empty` and `cleanup` are separate. No effect is rolled back
   by the child or by this proof.

## Output and disposition

At most three fixed-schema JSON lines are printed (<2 KiB). No paths,
invocation IDs, tokens, PIDs, stderr, journals or other host metadata are
exported. The ledger is atomically replaced in the root-only
`/run/sw-retained-canary-*` workspace. The controller first writes an empty
ledger, then writes after reaping the child, after a confirmed empty sample,
and at the end of the case, including on a handled failure. If the controller
dies between writes, a missing case does not mean it never started, and
`retained_or_unknown` does not prove the input remains. A reported
`state=complete` means that case's outcome, positive quiescence and input
removal were observed. Exit 0 additionally requires the launcher
to receive a successful manager exit and all three completed cases. For a
nonzero exit, a missing case/row, early launcher exit, or a crashed or
rebooted VM, treat unavailable evidence as **unknown**, never as empty or as
cancelled. If a case becomes unknown, the runner stops and does not start
later cases. Reboot/crash and missing evidence are only modeled offline;
`/run` is not reboot-durable.

Keep the sanitized stdout and exit status. The bounded manager lifecycle
owns the transient service and delegated tree; the fixture never traverses
or prunes cgroups itself. The script deliberately retains its private
allocation, ledger, source copy and any unproved synthetic input until the
disposable VM is discarded; it does not remove `/run` allocations by glob
or erase journals. Do not interpret absence of the ledger or manager
collection as a cleanup result. Review actual Linux evidence before any
product design or deciding whether another OS, SSH, or reboot gate is
appropriate.

The expected primitives are documented in the Ubuntu Noble
[systemd.resource-control(5)](https://manpages.ubuntu.com/manpages/noble/en/man5/systemd.resource-control.5.html),
[systemd delegation guidance](https://systemd.io/CGROUP_DELEGATION/), and
[kernel cgroup v2 documentation](https://docs.kernel.org/admin-guide/cgroup-v2.html).
