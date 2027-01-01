# ADR 0061: First enrollment, block 2, package 2A: the right to one send, and the interlock that survives a restore

Status: proposed on 2026-12-31. Implemented as a foundation only: one additive migration (five tables), the deadline arithmetic
in `packages/policy`, the contracts in `packages/contracts`, a store with a strict audit and a host-side interlock in
`apps/api/src/enrollment/stage`, and an optional Compose file. **Nothing in this build can send anything**: there is no
sender, no channel to a server, no route, no screen, and nothing calls the store. Acceptance of this ADR is not authorization
to access a host. [ADR 0058](0058-first-enrollment-of-a-clean-host.md) is accepted and unchanged; [ADR 0060](0060-first-enrollment-preflight.md)
is the block before this one.

## Context

ADR 0058 allows one boot-bound action that may place an inert receiver on a clean host, once, and says what happens when the
outcome is not known: the right is not used again and not given back. Two things make that hard to keep. A database can be
put back from a copy, and a copy has forgotten that a send may have happened. And two requests, two sessions or two machines
can all believe they hold the one right. Both have to be settled before any sender is written, so that the sender, when it
comes, has nothing to get wrong.

## Decision

**The right is a row, and a row can be added but never changed.** Five tables (`enrollment_stage_plans`, `_targets`,
`_attempts`, `_events`, `_releases`), history in the sense of ADR 0060: the runtime login holds `SELECT` and `INSERT` only, there
is no trigger or routine, every rule is a key, a foreign key or a CHECK, and the exact catalog is attested by the readiness
probe and the migration coordinator like the other record tables.

- **The plan** is immutable and named by the SHA-256 of its canonical body (server, access, destination revision, pinned
  fingerprint, secret and its revision, the preflight it rests on, the artifact version and hash, the window, the evidence with
  its clock bounds, the policy numbers, the facts read from the host). A changed fact is a new plan. A plan is written only on a
  preflight that finished as `checked` with the verdict `ready` and that read exactly this server, access, destination
  revision and pinned key. What the plan says about freshness and about the secret is **derived from what the preflight stored**,
  never from what the caller wrote: the evidence must be that preflight's ID and the instant it finished, on a clock bounded at
  least as widely as this one; a preflight older than the policy allows is stale; and the access entry and the value of its
  secret must not have changed since the preflight began (the preflight stored no revision of the secret it logged in with, so
  this is read from the stored instants `valueChangedAt` and `updatedAt`, written by the application's clock, see the open
  items below). The access, the pinned key, the secret and the
  destination are read again at the reservation and at the decision to send. The actor's owner role and step-up are **not**
  checked by this store (there is no caller yet); the first caller must check them inside the transaction of the decision.
- **The physical target** is a name the operator chose (the `slot`), not an address, a server ID or a host key. A `generation`
  is the generation of the installation; the cluster is the PostgreSQL system identifier. **The slot is pinned for the life of
  the installation**: the operator's `init-ledger` writes it into the first line of the ledger, and a designation, an arming or
  a reservation under another slot is refused, so that the same machine cannot get a second guard by a new name and another
  inventory ID. Only the names (IDs, addresses) and the generation may change.
- **One guard per physical target.** An attempt holds `(slot, epoch)`, unique across generations, aliases and inventory
  rows. An epoch above 1 names, by foreign key, the release of the epoch before it. A release names, by foreign key, the
  `abandon` event of the same attempt. An attempt has at most one choice event (`choice_key` equals the attempt's ID, only for
  `dispatch` and `abandon`, and is unique) and at most one `READY` (`ready_key`, the same way). So an attempt that chose to
  send cannot be released by these tables, and a lost attempt has no release row at all. Releasing a partial installation is
  ADR 0058's replacement path and is not built here.
- **A request is one reservation.** The same request ID with the same body is the same answer; with another body it is refused
  (`request_mismatch`); a new ID meets the guard (`guard_held`, or `target_quarantined` when a send may have happened).
- **Time.** The deadline is fixed once at `READY` by the pure arithmetic of `packages/policy/src/enrollment-deadline.ts`, from the
  approval, the window, the evidence and the host's uptime, with the declared error of every clock; equality refuses and an
  unknown clock bound is zero sends. The decision to dispatch computes it again from the immutable inputs and refuses unless it
  is exactly the recorded one.
- **Audit.** Every transition is one transaction with its audit event, written by `AuditService.recordSequenced`; the audit
  error propagates, so no audit means no transition.
- **The grant.** The one transaction that records `dispatch` runs **on the dedicated session itself** (one connection, no
  checkout from a pool) and does, in this order: take the issue lock (what `disarm` waits on); `SET LOCAL synchronous_commit TO
  on` and read `fsync` and `full_page_writes` in the transaction; read both clocks and the monotonic stopwatch only now that its
  locks are held; check the READY (recorded under this launch, for the plan's boot and installation), the designation as the
  approval saw it (the digest of the whole of it), the access, the key, the secret and the destination; write the audit event
  and the `dispatch` event; and last, write the possible send into the ledger of the host (see below). A `COMMIT` whose answer is
  lost is `outcome_unknown`: it is read, not repeated and not taken as permission. After the commit is acknowledged the
  permission, the designation and the session are read **once more**: if any is gone the right is withheld
  (`interlock_disarmed`), while the record and the guard stay.

**The interlock (the restore problem).** Two directories on the host, outside PostgreSQL, Valkey, the dumps and the project: the
operator's (read-only to the application) holds `designation.json` (the one test server that may be written to, with all its
server IDs and addresses; v1 only) and `permission.json`; the ledger's (the one writer) holds `ledger.jsonl`, a hash chain whose
first line is a header the operator wrote (`init-ledger`: it pins the slot) and whose other lines are possible sends, fsynced
with its directory, and `state.json`, which the running application rewrites every second to say which launch it is, whether it
is armed and why not. The interlock runs only in the application that is started with the opt-in Compose override (which names
both directories); a default installation never starts it.

- **The one writer is a session-level advisory lock of PostgreSQL**, taken by the dedicated session when it opens and held for
  as long as that connection lives. It is a lock of the database that holds the records, of one schema of it: a restored
  database is another cluster and has locks of its own, and a second application on the same database is not the writer
  (`second_instance`). Only the writer publishes `state.json`; one whose session was lost says so once and stops. (An
  earlier draft used a socket in the ledger directory; it is gone.)
- **Every start of the application is a new launch and is disarmed.** An operator, by a local command (`arm --launch <id>`),
  names that launch, the one `status` shows; the permission is valid only for that launch, the designated generation, the
  cluster the dedicated session was opened to and **the digest of the whole designation** (every server ID and address), so that
  taking an alias away voids it. `compose up`, a migration, a variable or an old file never arms. The command also writes no
  permission over a state the application published as disarmed for any reason a permission does not cure (a ledger that
  disagrees with the database, a damaged one, a second writer, a lost session). The owner decided on 2026-12-31 that this is
  strict: it is given again after every start. The rule is one function (`apps/api/src/enrollment/stage/arm-policy.ts`).
- **The ledger is initialised by an operator, explicitly.** A ledger that is missing, empty, without its header, or unreadable
  is not "a ledger that holds nothing": it refuses to arm, reserve, dispatch or abandon, and nothing creates it by itself. A
  database restored while the host's directory is absent therefore releases nothing.
- **The permission is lost with the dedicated session.** The interlock opens a connection of its own to PostgreSQL
  (`Database.openSession`), outside the pool, which reads the cluster identifier, takes the writer lock and refuses a cluster
  that is not durable. The transaction that issues the right runs on that connection, so when it ends the commit fails by
  construction; the launch is disarmed for good and a reconnect does not re-arm it.
- **`disarm` is a barrier.** It removes the permission, then waits on the issue lock (from a connection of its own) until no
  transaction that issues the right is in flight, and only then says "confirmed"; it says "not confirmed" (exit 3) if the
  database cannot be asked or the transaction does not end. The issuing transaction, after its commit is acknowledged, reads the
  permission again: a permission withdrawn while the answer was on its way withholds the right.
- **Disarmed means nothing is written to the ledger and nothing is granted:** a missing, damaged, volatile (tmpfs) or non-durable
  control directory, a writable operator directory, a second instance, a lost session, a missing or damaged designation, a
  ledger that is uninitialised or damaged, a designation of another slot than the ledger's, a ledger entry the connected
  database does not hold as a `dispatch` with the **same attempt, plan hash, slot and generation** (or one of another cluster),
  a `dispatch` the database holds that the ledger lacks (the ledger was lost or cut back), a failed write, and a permission that
  is absent, damaged or for another launch, generation, cluster or designation. An attempt whose possible send is in the ledger
  (or whose ledger cannot be read) is never abandoned: its guard is not released, whether or not its own `COMMIT` is visible.
- **Restore** is: withdraw the permission (and wait for the confirmation), stop intake, stop the writer and the channels, keep
  the ledger, replace the database, start (a new launch, disarmed). A restored database that lacks a dispatch the ledger holds
  is disarmed by the mismatch, which also quarantines the target and stops `arm` from writing a permission; arming again is a
  person's decision after the server has been looked at. See [the runbook](../en/enrollment-restore.md).
- **Outside the boundary.** A compromised application process (it has the ledger mounted read-write, so it can write or damage
  the ledger; damage disarms everything, and it can fabricate nothing the operator's directory holds). **Rolling the ledger
  directory back together with the database** (restoring the ledger from the same backup as the database) is a restore of both
  and removes the only memory there is: the runbook forbids it, nothing detects it. Likewise an administrator who rewrites the
  database and the control directory and the host at the same moment.

**Limits stated, not hidden.** v1 allows a write only to one explicitly designated test server; an IP, a server ID or a host
key alone does not identify a physical machine. Paths that could write to that target (ad-hoc commands, SFTP push, background
jobs) must be closed while the right is in use; this build has nothing that uses the right, and the designation must be
removed or the right left unused until a separate decision lifts the restriction before release.

## Open before a sender is connected

Independent review of this package found these. None can send anything here, because nothing calls the store and there is no
sender. **Each must be closed, with a test that fails without it, before anything consumes the right.**

1. **A writer of the replaced database.** The writer lock lives in the database, so an application still connected to the old
   one and another on the restored one can both be writers. There is one permission file and it names one launch, and the
   runbook requires `disarm` and a stop before the replacement, but nothing enforces the stop. Needed: exclusion outside the
   replaceable database, or proof that the old writer stopped, checked by the sender.
2. **`disarm` against the handing over.** Its confirmation covers the issuing transaction, not the moment between the last
   read of the permission and the return of the right. Needed: the barrier covers the transfer to the channel, tested with a
   pause after the last read.
3. **The tail of the ledger.** The hash chain does not show that its last lines were cut off. A possible send whose `COMMIT`
   never arrived is only there; without it both sides agree again and the attempt can be abandoned. This takes a deliberate
   change or a rollback of the ledger's storage. Needed: a durable witness of the tail outside the ledger file.
4. **The revision of the secret.** The preflight stores no revision of the access and the secret it used, so the binding
   compares instants written by processes, and a rotation between the check and the commit is not excluded. Needed: the
   preflight stores the revisions (a new migration), and they are checked under locks shared with their change.
5. **READY and the channel.** READY is bound to the launch, the boot and the installation, not yet to one channel and its
   challenge.
6. **What `status` and `state.json` say.** Neither grants anything, but both can be briefly wrong: a session that breaks
   while `status` reads the files can be reported as armed once, and the last publication of a writer that lost its session
   can replace a successor's state for one cycle. Needed before anything reads them as more than a report: check the session
   again after the reads, and write no shared state once the lock is lost.

## Consequences

- **Upgrade and rollback.** The migration `20261231120000_enrollment_stage_guard` is additive: five new tables, nothing changed,
  no row written. A populated database of the previous release keeps its rows and rights. The readiness probe is strict, so
  an older image refuses to start against the upgraded database: **rollback is stopping the new version and restoring the
  backup taken before the migration**. Default Compose installs and upgrades are unchanged: no new variable, mount or service
  (`docker-compose.enrollment-control.yml` is opt-in).
- The public audit enum gains six `enrollment.stage.*` actions (OpenAPI changes; no route is added).
- `@swellwright/policy` becomes a direct dependency of the API (it was already in the image through `@swellwright/steps`).
- The ledger is evidence kept for ever by the host: it is only ever appended to by the application, and removing it is an
  operator's decision with the consequences above.
- **Proven:** PostgreSQL 17, independent sessions: one winner for the guard and for the choice, aliases and generations meet
  one guard, a repeat and another body, a refused audit leaves nothing, the deciding transaction on the session's own backend
  holding the issue lock during the ledger write, `disarm` held behind it, a permission withdrawn while the answer of the
  `COMMIT` is on its way, a real loss of the connection around `COMMIT` (answer lost after the commit, and the commit never
  delivered), a real loss of the dedicated session, one writer per schema, the interlock against a database that no longer
  agrees with the ledger (a restore **simulated** by substituting another schema; no `pg_restore` and no volume rollback) and
  a missing ledger, the plan's freshness and secret binding from stored evidence. **Not proven:** the Linux CI proof of the
  upgrade of a populated database; the one-off Compose acceptance of a restore (written, not run); the real Docker mounts
  (read-only operator directory, `fsync` of a bind mount); everything about a sender, a channel and a server, which does not
  exist yet.
