# Project status

Pre-alpha, not a production release. Phases 1–3 are largely built, phase 4 has its engine
core and protective slices but no workflow a person can start, and phases 5–10 have not
begun. Status as of 2026-12-26, `main` at `c3657fb`. API description version: 0.38.0.
Current code, contracts and accepted ADRs establish what is implemented; the design
documents describe the target.

## Phases 1–3: largely built, not everything that was planned

- Phase 1: API/web shell, password and TOTP, users/roles/sessions/tokens, step-up, audit,
  vault, i18n, container packaging, plugin discovery/approval/runtime, declarative drivers
  and the sidecar gateway.
- Phase 2: server inventory, pinned SSH host keys, access/facts, detached command runs,
  scripts, SFTP and the versioned node installer artifact.
- Phase 3: read-only Remnawave 3.4 client and browsers, snapshots/diff, conventions,
  reconciliation, impact calculation, read API console, baseline checks and dashboard.

Missing from the original content of these phases (checked against the code):

- Phase 1: no Prometheus metrics endpoint; no manual-mode DNS/hosting in the core; of the
  planned official plugins only `notify-telegram` has code, and no product feature calls a
  plugin's extension methods yet (plugins can be discovered, approved, configured and
  checked); plugin code does not run in a separate worker: a plugin with code runs in a
  restricted Node process started by the API (ADR 0028), a declarative driver (this is
  what `notify-telegram` is) is executed by the core itself without a process of its own
  (ADR 0030), and a sidecar is a container the operator starts from an exported Compose
  fragment (ADR 0031); no Scalar docs at `/docs`, no RFC 9457 error format (errors use
  the envelope in `packages/contracts/src/errors.ts`), no WebSocket or SSE endpoint.
- Phase 2: no `node-engine` artifact (snapshot, undo plan and safety timer on the node), no
  web terminal.
- Phase 3: the connection wizard accepts a token that the operator pastes; creating a
  scoped token through an administrator login is not built (ADR 0041). Drift is checked,
  not fixed.

## Phase 4: engine core and protective slices, no workflows

What exists:

- The pure engine core in `packages/engine` and the loop over a PostgreSQL store, running
  inside the API process (ADR 0048). A run is made from a workflow and its parameters
  (`EngineRunsService`), but the catalogue of workflows is empty and there is no route to
  start a run. There is no durable workflow system for people yet.
- Accepted design for policies P-001–P-016, action admission, recovery after an uncertain
  effect and the limits of rollback ([ADR 0054](../adr/0054-m4-policy-admission-and-recovery.md));
  enforcement and acceptance tests are pending.
- Internal, not connected to any product path, route or job:
  - a fixed, retained SSH read of `/etc/os-release` proved on a disposable host
    ([ADR 0053](../adr/0053-retained-fixed-read-on-a-lab-host.md));
  - an immutable store of copy intents for artifact placement, with the PostgreSQL 17 schema
    check passed in PR #124 ([ADR 0055](../adr/0055-immutable-copy-intent-records.md)).
- Proposed only: recovery of historical evidence for a retained SSH attempt
  ([ADR 0056](../adr/0056-a1-retained-evidence-recovery.md)). It authorizes no migration,
  caller or host operation.
- Defensive work from the full review of 2026-11-25: explicit secret destinations
  ([ADR 0051](../adr/0051-explicit-secret-destinations.md)), PostgreSQL owner/runtime roles
  ([ADR 0052](../adr/0052-postgresql-owner-and-runtime-roles.md)), soft lockout and the
  credential epoch (ADR 0049) and plugin boundaries (ADR 0050).

Not built: workflows (Adopt, Verify, Deploy, Redeploy, Rollback), SSH and panel ports for
the engine, undo execution, delivery of secret values to steps with a check of their
output, policy enforcement and approvals, a public run events API (the engine's internal
journal of run events exists: the PostgreSQL store writes and reads `run_events`), workflow
screens (the existing Runs screen shows command runs only), and acceptance on a disposable
lab. Other limits in the code: Valkey is used only for the readiness check; an
artifact push writes its `ServerArtifact` record after the copy, so a lost confirmation can
leave a file without a record (the intent store above is meant to close this, but is not
wired in).

### Plan for phase 4 delivery (planned, not built)

This is the agreed order of work, not a description of the code. The acceptance criteria of
M4 are unchanged.

1. A narrow slice that is lab-only: one change, an independent check and a rollback,
   first against an emulator, then against a disposable server.
2. Live Verify and Adopt.
3. Deploy and Rollback.
4. Redeploy and M4 acceptance.

The first step is defined by [ADR 0057](../adr/0057-m4a-one-reversible-lab-action.md)
(accepted on 2026-12-26): one reversible action on one disposable lab target. Its contract
types and fixtures exist, and so do, unconnected to any route or job, the pure admission
policy (`packages/policy`), the versioned steps and workflows with a narrow receiver port
whose default mode is `disabled`, an in-memory receiver emulator with fault injection
(`packages/steps`), and the records: one migration of append-only tables with the slot guard
and an internal store (in memory and over PostgreSQL) that the steps do not use yet. The
orchestration transactions (delivery slice 4a) move an M4a run together with its records and
their audit, plan a request on the server from its intent alone, check the person's session
again inside each transaction, and settle after a send only on the result its winner recorded
(a second migration); every generic entry point of the run stores refuses an M4a run. The
executor inside the worker loop (slices 4b.1 and 4b.2) exists and is tested against the emulator,
but no configuration composes it, so every build stays disabled and no worker asks for M4a work.
The revocation of an approval (slice 4c.1) is a transaction of the orchestration and a pass of
that composition which asks the emulator behind its own port; it ends future admission only. The
resolution of a lost attempt (slice 4c.2) releases a lost guard only on the emulator's recorded
refusal of exactly that attempt and an owner's fresh step-up; it needs a source that holds the
installation through the commit, which the product does not have, so there it writes no evidence
and resolves nothing (a look of the slot can still be recorded, which only refutes).
Two read routes exist (PR 5a, OpenAPI 0.35.0): `GET /runs/{id}` and `GET /runs/{id}/events`
show an M4a run and its public events from committed records, in one read-only snapshot, to a
session or token with `runs:read`; they ask no receiver and write nothing. An approval whose
time ran out shows as stale until the receiver's record of an admission is proven (a claimed
send alone is not one), and a database failure is logged as a fixed error with only its class
and Prisma code. A migration (`20261228120000_m4a_read_indexes`) adds two plain indexes for
these reads and nothing else. Three command routes exist (PR 5b, OpenAPI 0.36.0):
`POST /runs/m4a`, `POST /runs/{id}/rollback` and `POST /runs/{id}/decisions` (approve, reject,
revoke, resolve a lost attempt), for the owner only, with a cookie session, `runs:execute` and a
fresh step-up for an approval or a resolution. **In every build they answer 503 `m4a_disabled`
after those checks and write or read nothing**: only tests compose a port that carries the
commands out, against the emulator. The authority of a command is bound to the one HTTP request
and its route, and a rollback is checked inside its transaction against the run of its path. The
console has a read-only screen of one saved run (PR 6; "Operations, M4a lab marker",
`/dashboard/operations/m4a?run=<run ID>`, for `runs:read`): it only reads the two routes above,
polls them one request at a time, and draws every control off with its reason; the confirmations
that would send a command come with the slice that connects execution; the screen has no code that could send one. A look with
made-up runs is served by the development server only (`apps/web/dev/m4a-preview.html`).
The acceptance on the emulator (slice 7, [m4a-acceptance.md](m4a-acceptance.md)) traces each
obligation of the ADR to its test and adds tests for the receiver's own clock with skew in both
directions, the whole path on memory and PostgreSQL with two connections, and the routes over
HTTP, counting every change the emulator made; its PostgreSQL cases run only where a test database
is configured (CI). It proves nothing about a host, a real `COMMIT` loss or a database restore,
and the product still composes no executor.
No route cancels, retries or resumes a run, and there is no real receiver; no action has
been run and no host was contacted: the emulator proves nothing about a server, its clock or a
restore.

### The path from the product: seven blocks (block 1 built, the others planned)

[ADR 0060](../adr/0060-first-enrollment-preflight.md) (proposed) records the order of the work that makes a clean server
(address, `root`, password) a node from the console, and builds the first block:

1. Confirm the host key by a person, then one login with the stored password and a read-only look at the server. **Built**
   (the server drawer; three routes under `/servers/{id}/enrollment`; one migration). It changes nothing on a server. Proven
   against an in-process SSH server, and against a real `sshd` by key login as an unprivileged user (CI `sshd` job); not run on
   a real server, nor with the `root` password through PAM on Ubuntu 24.04.
2. Place the inert helper. **Foundation only (package 2A of block 2, [ADR 0061](../adr/0061-right-to-one-send.md), proposed):**
   the records of the right to one send (plan, physical target and generation, attempt with its guard, events, release; one
   additive migration), the deadline arithmetic, the strict-audit store and the restore interlock on the host (a ledger of
   possible sends outside the database, a one-writer advisory lock of PostgreSQL held by the dedicated session, a ledger an operator initialises
   explicitly, a permission given by a local command to one launch, generation, cluster and designation and lost with the dedicated PostgreSQL session; the runbook is [enrollment-restore.md](enrollment-restore.md)). **No
   sender, no channel, no route and no screen exist**: nothing in this build can send a `GO` or place a file, and nothing calls
   the store. Proven on PostgreSQL 17 with independent sessions and a real loss of the connection at `COMMIT`; a restore is
   only simulated there, and the Compose restore acceptance is written and has **not** been run. ADR 0061 lists what must be
   closed before a sender is connected. 3. Activate it. 4. Install the node through it. 5. Verify and Adopt. 6. Deploy and Rollback.
   7. Redeploy and the acceptance of M4. **Not built.**

Owner decisions of 2026-12-31 that the later blocks rest on: new panel objects may be created by one POST that is never
repeated, a lost answer stops the step as `lost` for a human check, and a late empty unused object is accepted (that it is
empty is an inference to verify on a disposable panel before block 6; changes to existing panel objects, such as a new
address at Redeploy, are not covered and are asked about before block 7); the four-step connection screen is approved and
the screens of the plan and of recovery are shown before block 5; what an uninstall leaves (packages, the kernel setting,
caches, journals, the receipt, old journald archives) is accepted, while access, ACL, ports and others' files are always
restored. ADR 0059 (node installer uninstall) is still proposed.

The M4 rollback criterion ("restores the pre-run snapshot") is read as
[ADR 0054](../adr/0054-m4-policy-admission-and-recovery.md) defines it: restore only the
state the run touched, and confirm it with a fresh independent check after proof that the
earlier operation can no longer write.

Proving evidence against a restored or rolled-back database (ADR 0056) is not part of M4.
After a database restore, writes stay disabled until a person has checked the result; that
manual check does not remove uncertainty about external effects already sent.

Phases 5–10 (DNS and certificates, fleet operations, Remnawave write features, probes,
terminal and hardening, release) are not started. `apps/worker`, `apps/cli` and
`apps/probe-agent` are skeletons; `packages/policy` and `packages/steps` hold only the M4a
pieces above. See the
[roadmap](roadmap.md).

## Other notes

- Commands currently run through the API's command runner; its existence does not mean the
  general engine is ready.
- The credential destination rules are described in
  [ADR 0051](../adr/0051-explicit-secret-destinations.md). Carried-over SSH references and
  panel settings need explicit approval before credentials can be used. Legacy command and
  baseline work without a recorded destination revision does not start SSH work. Panel live
  comparisons and scheduling, and current baseline fleet results, are scoped to the
  recorded connection or revision; historical records remain readable under existing access
  controls.
- The [PostgreSQL role split](../adr/0052-postgresql-owner-and-runtime-roles.md) keeps the
  owner out of the API and admits a separate runtime login on startup. The
  [Compose runbook](../../deploy/compose/README.md) is the source for first launch,
  maintenance and restore. PR #86 merged as `9008acc` after all 14 CI checks passed on
  `817cb76`. On a separate disposable Linux setup with PostgreSQL 17 and Valkey, the full
  API suite passed under the restricted runtime role (1,409/1,409, no skips or TODOs).
  Disposable tests of the shipped Compose setup verified a fresh launch, a cutover from a
  populated owner-only deployment that preserved the original volume, and logical backup
  and restore into a new volume with verification of the pre-cutover audit checkpoint.
  Physical restore and direct TLS to an external PostgreSQL server were not tested. This
  was not a production deployment or acceptance of phase 4.
- The real-sshd test fixture of `packages/ssh` (`packages/ssh/test/sshd/`) runs Ubuntu
  26.04. Ubuntu 24.04, the OS the design targets for nodes, is not covered by that suite.
  The retained-read module of ADR 0053 was proved separately on a disposable Ubuntu 24.04
  host.

This page records state; it does not authorize live fleet operations. Update it when a
finding is resolved. Historical ADRs remain records of the decisions at that time.

## Found and fixed before phase 4 (historical)

Every intermittent CI failure had a cause in the code or in the test; none was retried away.

- **A step that ran twice** (`does not start a step twice`). Ubuntu 25.10 and the current
  `ubuntu-latest` runner ship the Rust coreutils (uutils), whose `mkdir` answers success to
  both of two callers that race for one path (measured: 344 of 600 and 173 of 600 tight
  races). The launch and the wrapper used `mkdir` as the claim, so both became the owner.
  The owner is now decided by an exclusive create done by the shell (`set -C`: none in
  600). Servers that run Ubuntu 25.10 or later (nodes included) must never rely on `mkdir`
  as a lock; the node installer uses `flock`.
- **The last line of a run's output missing** (the command-shell streaming test). The step
  status measured the size of `out` and `err` before it looked at the exit marker, and the
  command runner reads no further than that size. A script that wrote its last line and
  ended between the two looks was reported as over with the size from before that line.
  The state is now decided first and the sizes measured after. A test makes `wc` end the
  step right after it has counted: it failed in CI (`6 !== 11`) before the fix.
- **The cancel test counted every `sleep 60` of the machine** (`ps | grep`). Other test
  files, and the SSH package that turbo runs beside them, run `sleep 60` of their own. The
  script now says the pid of its sleeper and the test waits for that process; a
  `sleep 60` that belongs to nobody there is left running next to it. Whether this caused
  the one failure seen on 22 November was not proven (12 repeats of the whole test run, six
  of them with the machine kept busy, did not reproduce it); the dependence is removed.
- **The SSH pool's acquire-timeout test**: `acquireTimeoutMs: 150` bounded establishing
  the *first* connection too, not just waiting for a busy one; a real handshake
  occasionally exceeds 150ms on a loaded shared CI runner. Raised to 1000ms (held
  connection to 3000ms, same ratio) rather than retried away.
- **`reconciliation.drift` on an empty inventory** was a warning ("13 differences") on a
  new installation, where every node of the panel is simply not in the inventory yet. While
  that is the only difference it is now `info`; any other difference, or an inventory with
  even one server, keeps the warning.
- **Sign-in, tokens and contract (review of 2026-11-25, first part).** The "last owner"
  rule counts only active owners with a confirmed authenticator, also for a credential
  reset from the console (the host command stays the way back in). A credential reset,
  a password change and disabling an account revoke the user's live API tokens in the
  same transaction (`tokens_revoked` in the audit record; enabling the account again does
  not bring them back), and token issuance re-reads the session, the role and the
  elevation under a per-account PostgreSQL lock, so the quota of 20 holds under
  concurrency. A token's address list compares an address only with ranges of its own
  family (`::/0` no longer admits IPv4). `Authorization: Basic` from a proxy no longer
  breaks the routes that take a session or a token, and a handler without a route of the
  registry is refused with 500 instead of being public. A body that cannot be read is
  answered with a fixed envelope that carries the request id. A chosen password is
  counted after NFKC normalization. An audit export ends at the head of its first page
  (`through`), the offline checkpoint lookup no longer depends on the order of the JSON
  members, and the Valkey readiness probe closes its own connection when it times out.
  The OpenAPI document marks fields with a default as optional in requests, declares the
  sidecar gateway's token and the JSON type of a snapshot export, and a script run can
  name the revision the person confirmed (`expectedScriptRevision`). Still open from the
  same review: the one-time rotation of API tokens issued before this change (an owner
  decision).
- **Sign-in: soft lockout and the credential epoch (review of 2026-11-25, second part;
  ADR 0049).** Wrong passwords no longer lock an account or end its sessions: five from
  one source (an IPv4 address, an IPv6 /64) in fifteen minutes make that source wait, and
  twenty from all sources make the account wait 1, 2, 4 and at most 8 seconds between
   checks. A password-only session is bound to its source. Wrong second factors at
   sign-in or enrollment lock the account/source pair and end its pending sessions at
   `SW_LOCKOUT_ATTEMPTS`. Twice that many failures across sources pause new factor checks
   for the account until its fixed 15-minute window ends. Already authenticated sessions
   have independent step-up budgets and keep any current elevation. Every browser session
   carries the user's credential epoch. A reset, disabling, a password change, an accepted
   invitation or bulk revocation advances it so an earlier sign-in cannot leave a session
   behind. Sign-in, the second step, enrollment, invitations,
   setup and session revocation take a per-account PostgreSQL lock and re-read what they
   depend on. Most per-source request budgets run before session lookup; step-up uses a
   separate budget after lookup so anonymous requests do not spend a signed-in person's
   allowance. A full ingress address map evicts its oldest window; only setup and
   invitation acceptance have shared budgets across sources. Known and unknown logins
   use the same source admission budget before lookup. Argon2 reserves work and queue capacity for authenticated
   and known-account requests. Audit notes for unknown attempts cannot spend the known-account
   budget; summaries report suppressed counts and the log records when account-wide password
   throttling starts. Compose requires the reverse proxy's peer address or exclusive CIDR,
   or explicit `false` for direct access. The migration ends all browser sessions once.
