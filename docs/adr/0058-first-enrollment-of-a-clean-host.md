# ADR 0058: First enrollment of a clean host from an address, `root` and a password

Status: accepted on 2026-12-26 (revised after a security review). Nothing in this ADR is implemented or proven.
Acceptance of this ADR is not authorization to access a host.

## Context

The product requirement is that the only things known about a new server are its address, `root` and a password. The
host provider gives nothing more, and the operator does no manual preparation. Swellwright must start from exactly that.

[ADR 0057](0057-m4a-one-reversible-lab-action.md) assumes a reviewed helper, a private directory and a receiver ledger
that are "provisioned separately before the run", and [ADR 0054](0054-m4-policy-admission-and-recovery.md) requires that
no new effect is admitted late. Both are about hosts that already have a receiver. A clean host has no receiver, so the
very first delivery has nothing on the server that can refuse it. No reservation, clock or lock file on the control
plane closes that gap: a first command can pause in a queue and still run later. This ADR decides how a clean host is
enrolled and what is accepted about that one command.

What exists in the product today (checked against the code of this branch, which starts at `920836a`):

- Host-key scan without a credential, a confirmation, a second read that pins the key only if it is exactly the
  confirmed one, the audit records `server.host_key.scanned` and `.pinned`, and a changed key only by an explicit
  `replace` ([ADR 0037](0037-servers-over-ssh.md)). The `accept` route has `auth: 'any'` and `servers:write`
  (`packages/contracts/src/routes.ts`, `acceptHostKeyRoute`): an API token may call it, so a successful `accept` is not
  by itself evidence that a person looked at the fingerprint.
- Approval of a stored secret for one destination revision, which a new address, port or key invalidates
  ([ADR 0051](0051-explicit-secret-destinations.md)). The route is session-only, needs `vault:manage` and step-up
  (`approveSecretDestinationRoute`).
- An SSH client that offers the `password` method only (`tryKeyboard: false` in `packages/ssh/src/connection.ts`).
  A single login is not retried by the SSH layer, but the facts refresh moves on to the next access entry after an
  authentication failure (`apps/api/src/servers/server-ssh.service.ts`, the loop over `info.access`). Enrollment must
  not use that path.
- `SshConnection.execRaw` writes all of its stdin in one go and ends it (`channel.end(...)` in `connection.ts`), so a
  program that must answer before it receives its second message cannot be run with it.

Nothing else of this ADR exists: no receiver for a clean host, no staging, no state, no screen.

## Decision

1. **Three separate human decisions; none implies another.**
   - (a) *Confirmation of the host key*: interactive, by a person in a session, recorded in the audit chain, as with the
     `yes/no` question of an SSH client. An accept made with an API token is not this evidence for enrollment; enrollment
     requires its own interactive-session confirmation (a new guard, not a change of `accept`). Independent verification
     of the fingerprint is advised by the screen, not required.
   - (b) *Authorization to send this password to this destination revision*: the existing ADR 0051 approval
     (`vault:manage`, step-up, session only), for the current address, port and pinned keys.
   - (c) *Approval of the concrete effect* (the staging plan), by an interactive owner with fresh step-up, per ADR 0054
     (P-001).
   - Activation of the restricted SSH identity is not part of (c). It needs its own new plan, attempt and approval per
     ADR 0054.
   - Order: (a) and (b) come first; then the read-only preflight and the plan; then (c); only then the executor
     channel. Without (c), facts may be read but the executor cannot be launched. A missing or stale decision refuses
     the step that needs it before anything further is sent or any executor channel is opened; each is tested
     separately.
2. **Password.** Changing the password is advice on the screen, nothing more: no forced-change flow, no separate
   scenario. The login for enrollment is **one attempt with the chosen access entry**: no automatic retry, no guessing
   and no move to another entry. A refused login is an ordinary error.
3. **One action on a clean host.** Enrollment is one boot-bound, single-send action that may stage only an inert receiver
   in an exclusively claimed private directory. Staging writes the listed files and a closed journal. It changes no
   password, SSH setting, account, service, network or firewall rule, installs no key and starts no listener or autostart.
4. **The explicit exception (owner decision of 2026-12-26).** The residual risk that this first command starts late is
   accepted for initial staging only, and the design must reduce it as far as possible. The exception covers the first
   write of the inert files described below, nothing else. It does **not** authorize:
   - a second dispatch of any command, including a retry of the first;
   - activation of the receiver, installation of any credential or SSH identity, or any later operation;
   - a cancellation write, a poison marker, cleanup, or rollback sent on the unproven path;
   - hardening, closing `root` or password login;
   - any weakening of ADR 0054 or 0057 for hosts that already have a receiver.
5. **What stays as it is:** `root` access and foreign state are preserved; on uncertainty the guard is kept; after
   staging, a strict receiver admission, independent verification and proof that no writer remains come before any
   retry or later operation.

## Protocol

Principle: the first command can only place an inactive helper. If it runs late it changes nothing that can lock the
operator out or alter the host's behaviour. Write permission is enabled only by strict admission at the receiver;
without it the outcome is "helper placed, writes disabled".

1. **Preflight, plan, approval.** After decisions (a) and (b), a read-only preflight (no write) establishes the image
   profile. The only supported profile in v1 is a clean Ubuntu 24.04 with `/usr/bin/python3` present. It also reads the
   items that run before the interpreter starts (see step 2). The plan lists the exact objects, their expected prior
   absence, the package version and digest, the launch profile, the risk and the stated recovery (see "Partial
   staging"). It refuses a foreign object, an unsafe parent, an unsuitable filesystem or an exclusion of another writer
   that is not shown. Decision (c) is given on that plan, and the executor channel is opened only after it.
2. **Who runs before `GO`.** A fixed program text, reviewed and pinned, is started as
   `exec /usr/bin/python3 -I -S -B -c <program>` (isolated mode, no `site`, no bytecode), importing only the standard
   library. Stdin stays open for the `READY`/`GO` exchange. The launch writes nothing to its working directory or
   anywhere else. This needs a new narrow two-way operation in `packages/ssh` (not `execRaw`, which closes stdin after
   writing). If the operation or the profile is missing, the enrollment is refused. There is no fallback that uploads a
   script, and no PTY, no temporary file and no background process. The program receives and checks the whole bounded
   package **before** acting, then answers `READY` with a one-use ID, `boot_id` and `/proc/uptime` as `U0`.
   - **Boundary of a login.** No SSH session on a stock `sshd` can be opened without whatever the server runs at every
     login. An authenticated login (the product already does this for fact collection since phase 2, here only after
     decisions (a) and (b)) runs the server's own PAM, `sshd` and shell startup. That is the server's behaviour, not a
     product effect: authentication and login logs and any hook of the server are not product writes, and the product
     does not claim that a login writes nothing. No hook-free path is required.
   - The read-only preflight issues only reading commands. Its startup-file list (the shell of `root`, a
     `ForceCommand` or `Match` override of the SSH server, `~/.ssh/rc`, `/etc/ssh/sshrc`, and for bash `~/.bashrc` and
     `/etc/bash.bashrc`) is a **compatibility filter** that refuses a non-stock profile before the executor is
     launched. It is not a proof that nothing ran, and anything it does not read is not covered. The preflight login
     itself has already gone through the server's hooks.
3. **Deadline.** The control plane records the time `T_ready` at which it received `READY`. The deadline is
   `U0 + min(install limit, E - T_ready - margin)`, where `E` is the earliest end of the approval, the window and the
   freshness of the evidence, all on the control plane's clock. It is conservative because `U0` was read before
   `T_ready`. It is never extended; a time equal to the deadline refuses. With no positive value nothing is sent. The
   wall clock of the host is not used.
4. **Go.** The control plane records the intent and audit, takes the lock on the physical server (by pseudonym) and makes
   the one-time `reserved → dispatched` transition. In that same transition it checks that the window has opened, that
   the approval, the secret destination and the host-key trust are still valid and not revoked, and that the
   control-plane clock bound is known; otherwise no `GO` is sent. Only the call that confirmed it sends **one** `GO`, bound to the
   `READY`, the attempt, the package and the deadline. An unknown commit is read back, not resent. A new channel does
   not accept an old `GO`.
5. **First write.** The program checks `boot_id` and the deadline, opens and holds a descriptor of the trusted parent
   (existing, root-owned, local filesystem), exclusively creates the private directory (mode `0700`), holds a descriptor
   of it for the whole operation, and re-checks the deadline. Nothing is written before: no `/tmp` file, no parent, no
   unit, no product log. The directory name is **fixed for the product on a host**, not per attempt; the attempt ID is
   recorded inside. A second enrollment from a restored database, an alias record or a second instance therefore
   collides on the target and is refused. An existing name of any type is a refusal. Only a listed set of regular files
   with fixed names, sizes, modes and digests is created, each exclusively, relative to the held descriptor, with no
   links and no overwrite; then the initial **closed** journal. The deadline is checked before each write; files and
   directories are fsynced. No autostart, key, account or listener.
6. **Handoff.** From a new pinned connection the control plane independently checks owner, mode, digest (no swap between
   check and start), the journal and that the program ended. This proves the staging; the server is then "staged, writes
   disabled". `root` and the password keep working. Creating the restricted SSH identity is a separate operation
   (decision 1): its own plan, attempt and approval, performed through the fixed receiver with strict deadline, single
   use and revocation, followed by a check of the new login and that an arbitrary command is refused. Only then is the
   server "ready".

## Failure handling

- **Cancel before `GO`:** close the channel; the right to send is spent; nothing was written. **After a send was
  possible:** "cancel requested, stop not confirmed"; the attempt is `lost`, the guard stays with no TTL, no new ID is
  minted (ADR 0057 rules).
- **Lost connection or acknowledgement (SSH or database):** observation by the original ID only; reconnecting is not a
  resend; an unknown commit is read, not retried.
- **Reboot:** a new `boot_id` ends the deadline of the old attempt but proves neither that nothing was written nor that
  no writer is left.
- **Retry:** none in v1 for an attempt after a possible send.
- **No automatic cancellation write in v1.** A "poison" marker would be a second remote write that can itself arrive
  late, and the exception does not cover it. Reconnecting is observation only.

### Partial staging

A new `root` login proves that access still works. It does not prove who owns what is left on the host, nor that no late
writer exists. So a failure after a send was possible can leave the server blocked with **no in-product recovery**. In
v1 there is no `rolled_back` and no retry for it. The only release is: the owner wipes the system (the same machine
reinstalled at the provider; the host being enrolled holds nothing else) or deletes it, then confirms the new host key
by an explicit `replace` (decision 1a). A new host key and `boot_id` describe the new system; they do not prove that the
old executor stopped. The guard of the old attempt is released only when all of these hold:

- the control plane confirms that no sender process and no channel of that attempt remains;
- a fresh connection shows the new host key and a `boot_id` different from the one the attempt was bound to; and
- the owner gives an explicit attestation, recorded with fresh step-up, that the previous system was wiped (the same
  machine reinstalled) or deleted, not merely replaced at the address.

The attestation is a trusted human statement, not a technical proof. The old executor is also bound by its own uptime
deadline and can act only on the old system. Without the attestation (the fate of the old machine unknown) the old
generation stays quarantined, even if a new machine answers and the channel is closed. The old outcome stays `lost`;
it is not rewritten. Admission of the new installation is a separate, new generation with its own plan and approvals;
any older `GO` or attempt of the old generation stays refused. The user is told this **before approval**.

### Restore interlock

After a database restore, enrollment (every inventory record of the physical server, whatever its alias) is disabled
until an operator confirms that every old sender process and channel is stopped. What enforces this **outside the
restored database** is not designed and not proven: a restored database cannot know about a `GO` that was already in
flight. Until a mechanism that lives outside it exists (for example a marker kept with the instance's configuration, not
in the database) and is proven, real enrollment stays disabled. Partial protection exists on the target: the fixed
directory name collides, and a `GO` is bound to one `READY` and one boot. This is the same restore rule as ADR 0057
(disarm before restore; re-arm only by an operator under a new generation; a restored database cannot prove its own
currentness).

## Text the user sees before approval

"This new server has no Swellwright protection yet. In a rare case the first command can start writing after you cancel
or after the window ends. It can leave only a closed directory and inactive helper files; the password, `root` login and
SSH settings are not changed. If the confirmation is lost, the command is not repeated. A failure can leave the server
blocked, and Swellwright has no way to clean it. The only release is that you wipe or delete the old system (for
example reinstall the same machine at your provider), confirm the new host key and attest, with a fresh confirmation,
that the old system is gone. Reinstalling and replacing the key alone is not enough, and the attestation is your
statement, not something Swellwright can check. This server must hold nothing you need."

## Rejected alternatives

- A transient systemd unit, `flock`, the project's detached runner and a second full in-memory receiver as the
  admission authority: each can start late or leave a writer, and none is a strict boundary. Only the `READY/GO`
  exchange is kept.
- Uploading a script when the interpreter is missing: no fallback; refuse.
- Requiring a prepared receiver, a key or a manual step from the user: contradicts the requirement.
- Requiring independent verification of the host key, or a forced password change: not required (decisions 1 and 2).
- Letting an API-token `accept`, the staging approval or the secret approval stand for another decision: rejected.
- A poison marker or automatic cancel write; a per-attempt directory name; trying the next access entry.
- Treating `(targetEpoch, physicalSlot)` as the lock of a whole server: it guards one marker slot; a server-wide lock is
  a separate contract and a later additive migration.

## Clarification of ADR 0057

A prepared receiver is a precondition of the marker protocol of ADR 0057, not a requirement placed on the user. A test
on a host where the helper was installed by hand is not acceptance of a clean host.

## Delivery

M4a slices 3 to 7 are not widened. They continue under ADR 0057 with `disabled` and `emulator` modes only.

| Slice | Work |
| --- | --- |
| B1 | State model, the three decisions and the deadline calculation, with tests of pauses, in memory and in PostgreSQL. |
| B2 | The two-way `packages/ssh` operation, single send, inert staging and observation, on an emulator first. |
| B3 | The strict real receiver, handoff, and the separate activation operation. |
| B4 | UI and a clean disposable VPS, the normal acceptance path: password login by the product itself, install, marker, marker rollback, removal of the helper (only our own objects), comparison with the initial state, a new `root` password login. A host prepared by hand does not replace it. The reinstall release is exercised only as the separate partial-staging case. |

Negative tests (each a refusal with zero writes unless stated):

- Decisions: no interactive host-key confirmation (API-token `accept` only); no secret approval or one for another
  revision; no effect approval or a stale one (facts can be read, the executor channel is not opened); activation
  attempted with the staging approval.
- Program start: incomplete package; stdin closed after `READY`, and a run with empty caches: no file is created or
  changed by the executor; an image that is not the verified profile; no `/usr/bin/python3`; a preflight deviation
  (`ForceCommand`, `~/.ssh/rc`, a changed shell startup file); no two-way operation available (never an uploaded
  script). A harmless test hook: refusal before the executor is launched and before any product write (the hook itself
  has run, and the test states that).
- Window and authority at `GO`: before the window opens; the approval, secret destination or host-key trust revoked
  between `READY` and `GO`; the control-plane clock bound unknown: in each case zero `GO`.
- Deadline: a delay of the start, of `READY` and of `GO`, each separately; exactly the deadline; a changed `boot_id`; a
  shift of the host's wall clock; reboot before `GO`.
- Directory: the fixed name already present (any type, including a link); substitution of the parent or the directory
  between steps; collision from a second instance or an alias record; a pause between the last check and the create and
  between every pair of writes (the most that can appear is the listed inactive files); a full disk.
- Concurrency and loss: two workers; a repeated `GO`; a lost database and SSH acknowledgement; cancel.
- Restore: restore from a snapshot that holds a reserved attempt while the old `GO` is in flight: no second `GO` takes
  effect and enrollment stays disabled until the operator's confirmation.
- Partial staging: a failure after possible send leaves the server blocked; no `rolled_back`, no retry; the release by
  reinstall needs the explicit key `replace`, confirmation that no sender or channel of the attempt remains, a fresh
  connection with the new host key and another `boot_id`, and the owner's recorded attestation with step-up; while the
  old channel is alive, replace plus attestation release nothing; a new machine that answers, with the channel closed
  and no attestation: the guard is kept; the old outcome stays `lost`; the old generation stays refused; the text
  above is shown before approval.
- Password path: a wrong password is one attempt and no other entry is tried; a host that offers only
  keyboard-interactive (not supported today) fails clearly; no `sudo`; a ban or a foreign account of the host provider
  (stop, change nothing); a reinstall with a new key (refuse before authentication until the explicit replacement and a
  new approval); no secret in output, API or audit.

## Not proven

No host has been contacted. Unproven: that the first write can be made to refuse after the deadline on a stock image;
that `/usr/bin/python3` is present and usable as described on real clean images, and that the program text fits the
command-length limits of the SSH server and the shell; that the preflight filter covers everything a login runs before
`exec` (it does not claim to); that the owner's attestation is true (it is trusted, not checked); that `U0 + min(...)` holds across a stalled
sender; that the handoff has no swap between check and start; that an unfinished staging can be detected without a
second unbounded write; any enforcement of the restore interlock outside the database. A hostile root on the host is out
of scope, as in ADR 0057. The exception accepts a residual risk; it does not reduce it to zero.

## Consequences

A clean host can be enrolled from the stated minimum, at the cost of one accepted risk on one first command and, after
an unknown outcome, a server that stays blocked until the old system is reinstalled or deleted and every condition of
*Partial staging* above is met. Operations after the helper exists keep the full "do not repeat and do not be late"
rule.
