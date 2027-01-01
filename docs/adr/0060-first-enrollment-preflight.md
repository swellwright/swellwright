# ADR 0060: First enrollment, block 1: confirm the host key and look once with the stored password

Status: proposed on 2026-12-31. Implemented in the API (`apps/api/src/enrollment`), the SSH package
(`packages/ssh/src/enrollment-preflight.ts`) and the server drawer of the console. It places nothing on a server, installs
nothing and changes nothing there. Acceptance of this ADR is not authorization to access a host. [ADR 0058](0058-first-enrollment-of-a-clean-host.md)
is accepted and unchanged; this ADR is the first block of its path from the product.

## Context

The product starts from a server of which only an address, `root` and a password are known. Before anything can be placed
on it, a person has to say which machine is answering (its host key), and the stored password may be sent to it only after
that and only with the separate approval of [ADR 0051](0051-explicit-secret-destinations.md). A first look must also show
whether the server can take the node installer 1.3.0 ([ADR 0036](0036-node-installer-artifact.md),
[ADR 0059](0059-node-installer-uninstall.md)) at all, before a second step is built on a server that cannot.

The installer has a `preflight` of its own, but on `main` its entry point opens a journal and a lock first (it creates and
changes files), so it is not read-only and is not run here: this block reads the same facts with a fixed script of its own.

## Decision

**The path from the product has seven blocks**, each a separate change with its own acceptance:

1. This one: confirm the key, look once with the password (no change to the server).
2. Place the inert helper (ADR 0058) and prove what was placed.
3. Activate the helper and prove that it runs as placed.
4. Install the node through the activated helper (installer 1.3.0), with its way back.
5. Verify and Adopt in the panel; the screens of the plan and of recovery are shown to the owner first.
6. Deploy and Rollback as workflows with a disposable lab; the panel objects that Deploy creates are created as the owner's decision below describes.
7. Redeploy and the acceptance of M4.

Only block 1 exists. Blocks 2 and 3 are shown in the console as dimmed, unavailable steps with no control.

**Three routes** (contract-first, in `packages/contracts`, with OpenAPI):

- `GET /servers/{id}/enrollment` (`servers:read`): the confirmation for the destination as it is now, the access entries
  that qualify (a `root` login with a password and no sudo) with whether the stored password is approved for this
  destination, the newest attempt and the newest report. It never connects.
- `POST /servers/{id}/enrollment/confirm-host-key` (`servers:write`, a signed-in session; a token cannot confirm). The
  person's choice of the fingerprint they saw is the request; the server is asked again and must show exactly that key. It
  is then pinned as `host-keys/accept` pins it, with the same `replace` rule (a different key revokes the pinned ones only
  when the person says so), and the confirmation is recorded for the revision the pinning leaves. The pinning, the
  confirmation row and its audit event are one transaction under the exclusive lock of the servers, so no other revision can
  slip between them and nothing stands when a part fails. A confirmation does **not** approve the password: that is the
  separate decision of ADR 0051, in its own card.
- `POST /servers/{id}/enrollment/preflight` (`servers:exec`, a signed-in session, a fresh second factor): the body is
  `accessId`, `expectedRevision` and `requestId` and nothing else.

**The guarantees of the check, in order:**

1. Refused before anything is recorded: a stale revision, an unknown access entry, an entry that is not a `root` password
   login, a key that was not confirmed for this revision or other keys pinned besides it.
2. The intent of the attempt and its audit event are committed in one transaction under a per-server advisory lock
   **before** the login. When the audit store fails, nothing was committed and no connection is made, not even a TCP one.
3. One request ID is one attempt (a unique key in the database). A repeat returns what was recorded and never connects:
   the report; 409 `enrollment_request_refused` for a request refused before sending; 409 `enrollment_busy` while it may
   still be running; 409 `enrollment_outcome_unknown` when its end was not recorded. After an unknown outcome nothing
   logs in again for that request, and a new request does not step over the unfinished attempt until its window
   (the deadline of the check and a margin) has passed.
4. At most one attempt per server is under way, on whichever instance takes the request: a second request meets the
   unfinished intent under the same lock and is refused as `enrollment_busy`.
5. One connection, one password attempt, no fallback to another method or entry, no retry. The connection is pinned to
   the single confirmed key and checked before any credential leaves; it is never pooled. The vault password is read
   through the existing bound read (ADR 0051), with the access binding revision that was current when the intent was
   written.
6. One overall deadline of 60 seconds, counted from the commit of the intent. When too little is left before the connection
   would be made, nothing is sent (`enrollment_deadline`). The command's own timeout and an output bound of 32 KB sit inside it.
   The deadline cannot cancel a handshake that is already past the pinned-key check; the connection's own connect timeout is
   always shorter than the overall one.
7. A failure to record the end is `enrollment_outcome_unknown`, never a guess and never a repeat.

**The check** is one fixed POSIX `sh` script (its SHA-256 is in the audit event) that writes no file, no directory and no
package, and starts and stops no service; its only network use is reading the three repositories the installer downloads
from. Its output is data of a fixed form: it must start with `SWPF 1`, end with `END`, hold only lines of a closed form with
plain characters, not be cut off, and come from an exit code 0; anything else is `unreadable`, and a fact that is missing,
repeated or malformed makes its check `unchecked`, never `ok`. The answer carries no password, no raw output and no text
the server chose: only closed codes, numbers and short plain values.

Each check has one status: `ok`, `will_fix` (the installation fixes it), `warning`, `blocks`, `unchecked`. The verdict is
`blocked` when something blocks, `incomplete` when nothing blocks but a check could not be made, and `ready` only when all
were made and none blocks. The product's profile is **Ubuntu 24.04 with `/usr/bin/python3`**; Ubuntu 22.04 and Debian 12 are
accepted by the installer and are reported as `installer_only`, which blocks here. A listener that names itself `nginx` or
`haproxy` is a warning to look at where an earlier installation left traces, and blocks like any other where it left none; it
is not proof that it is a component of the node. A listener that names itself `docker-proxy` always blocks (Docker publishing
a required port is a container of somebody else), and every process that holds a listener is named, so none can hide behind
another.

A Docker that an uninstall of the installer stopped and left disabled is a warning only when what it would start by itself is
known the way the installer's `docker_disk_safe` and `docker_disk_others` know it: the store is the standard one (no `data-root`
or `graph` in `daemon.json`, none of `--data-root`, `--graph`, `-g`, `--config-file` and no variable in the `ExecStart` of the
unit, no link in place of the store), it can be read, and no container in it has a restart policy. Anything else is `unchecked`,
never a promise. Traces of an earlier node are the ones `node_state_on_disk` of the installer looks at (the compose file, the
ACL file and unit, the node unit, the runtime mark and the phase file), not the directory `/opt/remnanode`, which may be empty.

**Limits that are stated, not hidden.** The read-only property is a property of the script. It does not prove that `sshd`,
PAM or the shell start-up files of `root` do nothing at login; the check looks for a forced command, `~/.ssh/rc`,
`/etc/ssh/sshrc`, a non-stock shell and, for bash, `.bashrc` of `root` against either pristine copy that Ubuntu ships
(`/etc/skel/.bashrc`, `/usr/share/base-files/dot.bashrc`) and blocks on what it finds, which is a filter, not a proof. A file
that could not be looked at (for example the home of `root` for a login that is not root) is `unknown`, never "none". The script
calls the tools of Ubuntu 24.04 the way they accept (no `--` for `fuser` of psmisc 23.7), starts every `curl` with `-q` and drops
`SSLKEYLOGFILE` from its environment. It is run against a real shell and `sshd` in CI (`enrollment-preflight.integration.test.ts`),
where only what a container without systemd and a user who is not `root` cannot show may be `unchecked`; the password login of
`root` on Ubuntu 24.04 through PAM remains unverified outside the disposable server.

## Decisions of the owner on 2026-12-31 (recorded here, not new design)

- **Creation of new objects in the panel is the one narrow exception to the rule against late effects.** A workflow may
  create a new panel object (the node, its host, its profile entry) with one POST, never repeated; when the answer is lost
  the step stops as `lost` and a person checks the panel by hand. A late, unused, empty object left by a lost request is
  accepted. That it is empty is an inference from how the panel relates objects, to be verified on a disposable panel before
  block 6. **Changes to existing panel objects, including a new address at Redeploy, are not covered**; they are asked
  about before block 7.
- The four-step connection screen is approved. The screens of the plan and of recovery are shown to the owner before block 5.
- What an uninstall may leave behind (packages, the kernel setting, caches, journals, the receipt and old journald archives)
  is accepted; access, ACL, ports and files of other people are always restored or left untouched.
- Hosts that the owner took out of service are not used.

## Consequences

- One migration (`20261231000000_enrollment_preflight`) adds three append-only tables: the confirmation of a key, the
  intent of an attempt and its result. They have no foreign key to the inventory, so the record survives the deletion of a
  server. The wall is the **privilege of the runtime login**: it holds SELECT and INSERT on them and nothing else, so UPDATE,
  DELETE and TRUNCATE are refused by PostgreSQL (`42501`; a test on a real PostgreSQL 17 shows it). There are **no
  triggers**, unlike the audit table and the M4a records, which add a trigger as a second wall against the owner's own role;
  this was left out on purpose to keep the attested catalog small, and the exact catalog (the migration coordinator and the
  runtime readiness probe) fails when any user trigger, routine or extra grant appears. The owner role that migrates can still
  change the rows; that is the trusted role of the deployment. Each row also names the audit event (`audit_seq`) that was
  committed in the same transaction.
- **Upgrade and rollback.** The migration is additive: three new tables, no change to an existing table, trigger or grant, and
  no row written. A populated predecessor keeps its rows and rights (Linux CI test). The readiness probe is strict: an older
  image refuses to start against the upgraded database. **Rollback is therefore stopping the new version and restoring the
  backup taken before the migration**, not running the older image on the upgraded database; the three tables are then gone
  with the restore, and the records they held are lost with it (the audit events remain in the restored audit chain only up
  to the backup).
- Console texts are in `packages/i18n` (`connect`, English and Russian), and the screen is a section at the top of the
  server drawer.
- **The one-attempt-per-server rule rests on time.** An unfinished intent blocks the next attempt for the deadline plus a
  margin of 30 seconds (90 seconds in all). The process checks the deadline before and after the name lookup and before
  the handshake, and the connection's own timeouts are shorter than the deadline, but the wait for the vault, the lookup
  and a handshake already under way cannot be cancelled, and the clocks of two instances, or a process that is suspended
  for longer than the margin, can make a second attempt overlap the first. That is a stated limit, not a proof; the
  console also keeps one request ID per request and never reuses it for another (`AttemptIds`).
- **Covered:** the probe is run against a real `sshd` and a real `/bin/sh` by key login as an unprivileged user
  (`enrollment-preflight.integration.test.ts`, the `sshd` job of CI): it is read as a report and no file under the watched
  directories is newer than a marker taken before it. The script's POSIX syntax is checked on Linux (skipped on Windows).
- **Observed on the disposable Ubuntu 24.04 server (acceptance of block 1):** the preflight's read of `NTPSynchronized` through
  `timedatectl` woke `systemd-timedated` for about 30 seconds; the probe installed no service and changed no persistent
  configuration. It was the only trace of the check seen on that server.
- **Not proven:** the password login of `root` on **Ubuntu 24.04** through PAM, and the facts only `root` can read (the CI
  image is Ubuntu 26.04 and logs in by key); the script's behaviour on a real Ubuntu 24.04 server; the one-connection
  guarantee under a connection that is cut at the very moment of the deadline.
- ADR 0059 stays proposed. This ADR does not accept it.
