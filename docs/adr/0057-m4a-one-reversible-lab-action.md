# ADR 0057: M4a — one reversible action on one disposable lab target

Status: accepted on 2026-12-26. Acceptance of this ADR is not authorization to access a host.

Implemented so far (the current state is in [project status](../en/project-status.md)): the contract types and
fixtures in `packages/contracts` (`m4a.ts`, `m4a-fixtures.ts`, slice 1) and, not wired into the product, the
admission policy, the steps and the receiver emulator (slice 2, `packages/policy` and `packages/steps`) and the
records with their migration and store (slice 3). There is no route and no screen yet, and no host has been
contacted. Everything below that is phrased as a rule
describes what the slices listed under "Delivery" must build and prove; none of it has been run.

Note (2026-12-26): a prepared receiver (helper, private directory, ledger) is a precondition of this marker protocol, not
a prerequisite imposed on the user, and a test on a host where it was installed by hand is not acceptance of a clean
host. How a clean host is enrolled from an address, `root` and a password is decided in
[ADR 0058](0058-first-enrollment-of-a-clean-host.md); nothing in this ADR depends on it being accepted.

## Context

[ADR 0054](0054-m4-policy-admission-and-recovery.md) records the owner decisions on approval, the effect guard and
recovery after an uncertain effect for all of M4, and says that none of its gates has been run. M4 as a whole (Adopt,
Verify, Deploy, Rollback, Redeploy) is too large to prove at once, and the most dangerous property, that a server
refuses a command that arrives late, including the very first delivery of it, cannot be shown by an attempt number
and a lock file alone. M4a is the smallest vertical slice that exercises every one of those rules end to end on one
action that can do no harm beyond one marker file in a private directory, and that has an exact inverse. It is built
first on an emulator and in PostgreSQL, and only then, with a separate authorization, against one real disposable
host.

## Decision and scope

M4a is a vertical slice of M4, not Deploy, Redeploy, or fleet admission.
The only apply action is `lab.marker.create.v1`; its only inverse is `lab.marker.remove.v1`.
There is one configured disposable target, one private directory, and one fixed marker slot.
The required preimage is an absent marker. A pre-existing entry blocks create.
The caller supplies neither a host, path, command, credential, payload, nor an executable.
The marker contains only a protocol version and the creating attempt's public identifier.
The helper, private directory, and receiver ledger are provisioned separately before the run.
Provisioning is not a hidden workflow step. M4a never installs the helper or copies an artifact.
`helperDigest` identifies the reviewed helper provisioned before the run; it is not a payload digest or a copy
receipt. The trusted receiver admission boundary must verify that the implementation it will execute matches the
approved digest, without a replacement gap between check and use. A caller-supplied digest or an unverified helper
self-report is not evidence. If identity cannot be established, refuse; never upload, replace or repair the helper as
part of the run. ADR 0055 is not invoked.
No panel, DNS, access, service, firewall, or other node configuration is changed.
The build defaults to disabled; emulator mode cannot resolve a real destination.

## Plan, authority, and intent

Plan on the server from a registered workflow; never execute a client-supplied plan.
The immutable registry keys are `lab.marker.apply.v1` and `lab.marker.rollback.v1`. The DTO exposes the exact key and
its derived `workflowVersion` (`1`). The existing `PlanHash` covers the versioned key. An incompatible workflow or step
definition gets a new key; execution must resolve the exact planned definitions or refuse, never substitute the latest
version.
Show target alias, action, expected absence or ownership, verification, inverse, and exclusions.
For M4a v1, create and remove are both `high` risk, including in emulator mode. P-001 requires a separate interactive
owner approval and fresh step-up for each; observe is read-only and still requires current access. P-002 requires a
fresh scoped preimage (absence for create; exact attempt ownership for remove), the declared inverse or restoration
postcondition, exclusions and independent post-check. P-016 requires verified membership of the exact target and its
entire effect scope in the authorized lab set; require `sw-lab` where taggable and explicit identity and membership
otherwise. An alias, tag or lab-mode flag alone is insufficient. Evaluate at plan and receiver admission; missing or
changed evidence blocks despite approval. The client never selects the target.
Bind `PlanHash`, direction, action and attempt IDs, target installation epoch, admission generation, host pin,
access and destination revisions, the revision of the authorized lab set and the mandatory evidence it was admitted
on (with its expiry), the digest of the reviewed helper, slot, policy version, and validity window. The admission
generation is separate from the installation epoch.
Undo has a new attempt and approval and refers to the exact successful create attempt.
An interactive owner may deliberately approve their own request; record that fact.
High risk requires fresh step-up. Approval cannot override a block or grant credential delivery.
Use the normal vault and approved destination; no bearer capability or secret enters run data.
Reserve approval once, for this attempt only, with strict audit, durable intent and slot guard.
A failed or ambiguous reservation commit grants no send. Look up the original ID, never mint another.
The guard covers the physical slot across runs, directions, workers, and other product write paths.
A lease, wait, cancel, expiry, or restart never releases an unresolved guard.

## Receiver contract

Use pinned SSH to a dedicated identity restricted to a reviewed, fixed helper, not a shell.
Use a bounded, typed request. SSH authenticates the channel; the attempt ID is not a credential.
Only this helper may mutate the slot or its ledger. No legacy runner may reach it as a writer.
If that exclusion cannot be established, the real adapter stays disabled.
The helper serializes admission, create, remove, and inspection for this slot.
Its durable ledger binds each attempt to its immutable envelope and installation epoch.
Only an original create can claim an absent slot; remove requires its own live admission,
the original owner, the expected entry, and proof the create has no remaining writer.
Use an exclusive, no-replace create relative to the fixed trusted directory.
Do not follow links, adopt matching bytes, remove an unexpected entry, or clean up by prefix.
Retain consumed IDs and a terminal tombstone after removal; absence never re-arms a create.
A duplicate or changed binding cannot execute. Observation is a separate read-only operation.
If the ledger or epoch is missing, restored, inconsistent, or cannot be made durable, refuse.
A crash between ledger and filesystem updates is not atomic; quarantine any unresolved interval.
Do not resume a pending mutation from the ledger or treat an absent marker as proof of no send.

## Late dispatch: a separate requirement from deduplication

Admission is the receiver's one-use transition authorizing this exact bounded operation.
It must occur inside the window and strictly before the earliest of approval + 15 minutes,
window end, and mandatory-evidence expiry, with current authority and target revisions.
An in-time admission may finish its declared bounded operation; it cannot admit another.
The adapter must identify a linearization point for admission versus revocation and expiry.
It must account for clock uncertainty, stalled senders/receivers and queued SSH requests.
A token, exclusive create, tombstone, sender-side DB check, or offline signed expiry alone is insufficient.
Use one serialized receiver admission authority for consume and invalidation; acknowledge a
revocation as effective only under defined ordering with that authority. Never report pending as effective.
Reservation and revocation are separate facts of an approval: a reserved approval can still be revoked, or go stale,
before admission. A pending revocation leaves the approval granted (also when it has gone stale); an effective one ends
it, takes a place in the receiver order, and nothing is reserved or admitted after it.
Existing credential revocation must not be weakened to implement this protocol.
If current authority, bounded time, or safe ordering is unavailable, no new admission is allowed.
The emulator models this boundary; the SSH implementation must demonstrate it independently.
If it cannot, ship no real writer under this ADR.

## Results and recovery

Results are outcomes of an attempt. `lost` is an attempt outcome, not a new state of the run (the run states stay
those of [ADR 0048](0048-engine-core.md), see [the state table](../../packages/engine/src/run-state.ts)), and the
API shows the retained guard even while the engine waits for a decision.

Succeeded: the bound create is terminal, no late writer remains, and a fresh observation verifies ownership.
Failed: definite rejection/no possible effect, or a terminal, fully accounted failure; record which (the second needs
an answer the current receiver port does not give, see "What a receiver answer proves"). A cancel that takes
effect before any send was possible is a third kind, `cancelled_before_send`: the attempt record stays, the run ends
`cancelled`, and once a send was possible this kind is no longer available.
Lost: send, admission, effect, or writer termination is uncertain. Retain the guard and original outcome.
Use currently authorized observation only; no automatic resend, mark-done, stop, remove, or override.
Once send is possible, cancellation is a request, not evidence that the effect stopped. Record `lost`, the retained
guard and `awaiting_input` atomically, even if cancellation is pending. Under the same run and slot locks, reject
retry, mark-done, cancel-as-completion, resume and rollback on that attempt. Neither takeover nor generic worker
recovery may send again. Keep the cancellation request visible in the history.
M4a supports one post-loss release: an interactive owner with fresh step-up may record `proven_no_effect` against the
original attempt. Fresh, bound evidence must account for the sender, queued delivery and receiver, prove both no effect
and no remaining writer, and confirm current slot ownership and revision. An absent marker is insufficient, and what
"no effect" looks like depends on the attempt: a lost create leaves the slot empty, but a lost remove leaves the marker
of the create it names, still owned by that create attempt (an empty slot is equally compatible with a removal that was
performed). The observation must be of this attempt, target and installation and made after a send was possible; it uses
the access that is current now, not the revisions of the original admission. It must be no more than 300 seconds old,
inclusive, at the moment it is used as evidence. That bound limits how stale an observation may be when used; it is not
a time at which a guard is released and not a substitute for checking that the evidence is current.
Append the resolution and evidence reference, release the guard and record strict audit in one transaction. Keep the
original `lost` outcome and run history. After the release the run stays at `awaiting_input`: it is not executable, and
neither `failed` nor `cancelled` is a way to finish it; further work is a new, separately approved run. This decision
sends nothing. In every other disputed case retain the guard; there is no force-unlock.
Rolled_back: a separately approved linked rollback completed; an independent fresh observation
confirms the slot is absent, unrelated entries are unchanged, and no create can reappear.
The original successful run stays successful. A proven terminal but unverifiable inverse is partial,
not rolled_back: the writer is proven to have ended and no create can come from it, but an equivalence check (for
example that unrelated entries are unchanged) is open. A partial outcome needs a possible send, and the list of what is
open never includes the reappearance of a create. An unresolved writer is lost, not partial or cancelled. Evidence for
`succeeded`, `rolled_back` and `rollback_partial` is bound in the same way as for a resolution: this attempt, target and
installation, made after the send was possible and no more than 300 seconds before the outcome was recorded. The guard
is not released before the outcome and the proof that the writer stopped are recorded; a later release is a separate
bound record. `succeeded` and `rolled_back` also need the receiver's record of the admission (its time and its place in
the receiver order): the receiver checks the end of the approval on its own clock, and the admission comes before any
effective revocation in the receiver order. The receiver's clock and the control plane's are different clocks: a view
compares only times of one clock, and takes the order across the two from a sequence number (the receiver order, or the
number of the event in the run), never from a timestamp. A time at which a send first became possible is not an
admission.
Receiver ledger, tombstones, and audit history are declared exclusions, not rollback debris.
Release/transfer the guard with the bound evidence, outcome and strict audit in one transaction.

A rollback request creates a distinct `planned` run linked to the successful create run and attempt. It enters
`awaiting_approval`. Approval queues an apply as `queued`, but admits a linked rollback as `rollback_requested` in the
same audited transaction. Only the rollback executor may claim the latter as `rolling_back`. It finishes as
`rolled_back` or `rollback_partial`, records `failed` for a definite or fully accounted failure, or parks at
`awaiting_input` for `lost`. None of these transitions changes the source run.

### What a receiver answer proves

An outcome after a claim is only as final as the receiver answer it stands on. The store keeps one table, in its
code and in the CHECKs of its migration, and rejects any outcome the table does not permit: the caller then records
`lost`, and the guard stays held. Each answer counts only when it names this attempt and this envelope (and, for
`terminal`, the effect of the attempt's direction: `created` for an apply, `removed` for a rollback); a step checks that
binding before it hands the answer on, and the store checks it again on the answer itself, as its port gave it, before
it records the outcome.

| Answer of the receiver port | What it proves | Outcome it permits |
| --- | --- | --- |
| `refused`, recorded (a place in the receiver order), with a cause of the receiver | the attempt was not admitted | `failed` with `definite_rejection`; no admission, no observation; the guard is released |
| `terminal` for this attempt, envelope and effect, with its admission record | this very operation was admitted, ran, and its writer ended | `succeeded` (create), `rolled_back` or `rollback_partial` (remove), each with the observation it needs; never `failed` |
| `refused` with no place in the order, or with a cause of the sender, or with a check named twice | nothing | `lost` |
| `rejected`, `unknown`, an unreadable answer, or an answer for another attempt, envelope or effect | nothing | `lost` |
| none, after the store's committed abandonment | nothing was or will be sent | `failed` with `cancelled_before_send` or `definite_rejection` (the sender's reason); no confirmation |

A recorded refusal never comes with an admission, and never confirms an accounted end or a partial removal. A refused
remove is not a removal, so after its `definite_rejection` a new rollback of the same create may be requested. An
accounted end of an admitted operation (`terminal_accounted`) needs a terminal answer that says the operation ended
without effect; the current port has no such answer, so the store records no `terminal_accounted` (the value stays in
the contract's list for a port that may give one). A fresh observation alone, or an admission alone, never proves a
terminal execution, and neither does the terminal answer of another operation: the create's own answer, handed on
for the remove that undoes it, leaves the remove `lost` with its guard held, and the create may still be rolled back
(review of slice 3, fourth round). The store keeps the terminal answer whole (its envelope, a key to the request of the
attempt; its effect, which the migration checks against the direction; whether it was a replay; and the admission), and
the attempt view shows its admission exactly for `succeeded`, `rolled_back` and `rollback_partial`.

Before the send, a claim that finds the approval no longer usable (its deadline passed, or a revocation took effect,
on the store's clock) while everything else is the caller's (the reservation, the run, the envelope, the fence and the
guard) answers `approval_unusable`, not `not_owner`: the caller sent nothing and closes the attempt with
`abandonDispatch`, and only an `abandoned` answer closes it. An attempt that another executor claimed answers
`not_owner`, whatever the clock says, and its outcome is that executor's.

## Restore and trust

Trust the owner, the dedicated host and the operating database; hostile root is out of scope.
A supported restore is interlocked with the receiver admission authority outside the database restore domain. Before
the database can be replaced, that authority must durably disarm new admissions, invalidate queued grants and confirm
that admitted writers and old senders are quiescent or isolated. Disarm is serialized with consume. Restore cannot
proceed on a missing or ambiguous acknowledgement. Restart, database contents and an old binary cannot re-arm the
receiver. Re-arm is a separate operator action after reconciliation, under a fresh admission generation; it never
clears a slot guard. This is a restore interlock, not detection of silent database replacement. If replacement can
bypass the interlock without being detected before admission, the real writer stays disabled.
If continuity cannot be established, quarantine the old target; reprovisioning is not rollback.
No independent historical witness is provided. A restored database cannot prove its own currentness.

## Acceptance and relationship to prior decisions

Prove in memory and on real PostgreSQL: idempotent requests, two competing workers, audit failure,
unknown commit acknowledgement, and a retained guard across cancel, restart and lease takeover.
At the receiver test duplicate, stale revision, revocation races, exact deadline and delayed first delivery;
pause after the last clock/authority check, deliver old create after undo, and corrupt or remove the ledger.
Crash on both sides of each durable boundary. No second mutation; uncertainty must stay visible.
On the disposable host verify refusal of foreign entries, successful apply/undo, fresh observation and restore disarm.
ADR 0048 supplies the plan hash, the step journal (intent and checkpoint), the lease, the fence and the run events;
paged polling (`GET /runs/{id}/events?after=<seq>`) is sufficient for M4a, and the server-sent stream it mentions
comes later.
ADR 0054 still governs admission, strict windows, audit, uncertain effects and independent rollback checks.
ADR 0055 remains intact but unused: no SFTP and no claim that delivery to a clean host works.
ADR 0056 remains proposed and deferred: no forensic recovery after joint rollback or tampering.
Unsupported actions stay unavailable. No phase-4 acceptance criterion is removed.

The mandatory negative tests are: two approvals; revocation against consumption; audit failure; a break before and
after a possible commit; takeover after the intent and after the effect; cancel between them; a pause before and
after the admission point; exactly the deadline; an old apply after undo; a foreign or pre-existing marker; a failed
check after remove; a cancel that is pending when the outcome becomes `lost`; a release of a lost guard without bound
evidence of no effect and no remaining writer (an absent marker alone); and a restored database that still says
`enabled`. Success is zero impermissible mutations, an
unchanged history and a retained guard whenever the outcome is unknown.

## Delivery

In order of dependency. Slices 1 to 4 exist (2 to 4 are not wired into the product), and slice 5: the two reads
(PR 5a) and the three commands (PR 5b), which answer `m4a_disabled` in the product (below); slice 6, a read-only
screen; and slice 7, the acceptance on the emulator ([`docs/en/m4a-acceptance.md`](../en/m4a-acceptance.md)), which
proves nothing about a host.

| Slice | Work | Depends on |
| --- | --- | --- |
| 1 | This ADR and the contract: DTOs of the plan, decision, attempt, observation, event page and errors, with fixtures (`lost`, `rollback_partial`, a stale approval); no target, path or command in any of them. Routes are registered in slice 5. | acceptance of this ADR |
| 2 | `packages/policy` (a pure admission function over time, revisions and reasons), `packages/steps` (create, remove, observe; a port `dispatchCreate`, `dispatchRemove`, `observe` answering `refused`, `terminal` or `unknown`) and an emulator with its own clock, epoch, ledger and delivery queue. Obligation: the receiver (here the emulator) checks both bounds of the window, not before and not after, and the end of the approval, on its own clock, and records an admission, with its place in the receiver order, before any result is reported. | 1; parallel with 3 |
| 3 | One migration and the database store: request, decision, attempt, outcome, the link to a rollback, the guard keyed by `(targetEpoch, physicalSlot)`, idempotency; history is never rewritten. | 1; parallel with 2 |
| 4 | Orchestration: plan and request in one transaction without queueing; approval and audit in a second (`queued` for an apply, `rollback_requested` for a linked rollback, which is claimed only by its own executor and never by the ordinary `claimNext`); `reserveOnce` before any send; `retry`, `mark_done`, `cancel`, `resume` and rollback never leave `lost`, and a pending cancel never turns a `lost` into `cancelled`. The run table of `packages/engine` has no edge for these yet (an approved `awaiting_approval` run only becomes `queued`, and `rolling_back` has no `fail` or `await_input`), and both stores replace `await_input` by `cancel` while a cancel is pending (`memory-store.ts`, `prisma-run-store.ts`); this slice changes both. Obligation: a run is never `queued`, in the store or in anything the API shows, without an approval that was granted; the transition, the approval and the audit commit together. | 2, 3 |
| 5 | API: `POST /runs/m4a`, `POST /runs/{id}/rollback`, `POST /runs/{id}/decisions` (approve, reject, revoke, and `resolve_no_effect` for a lost attempt), `GET /runs/{id}`, `GET /runs/{id}/events?after=`; modes `disabled` and `emulator` only. Obligation: no response and no event shows `queued` for a run without a granted approval. | 4 |
| 6 | UI and EN/RU text: a separate screen that says plainly that an emulator contacted no host, polling, no raw SSH output. | mock-up after 1, integration after 5 |
| 7 | Independent acceptance: the same failure scenarios on memory and on PostgreSQL with two connections; a mutation counter at the receiver. Obligation: the receiver tests refuse an operation before the start and after the end of the window, and after the end of the approval, each on the receiver's own clock, with a clock skew in both directions, and show that an admission is recorded before the result. | designed after 1, closed after 5 and 6 |

The view schemas of the contract check that a response is consistent. Enforcement of admission, ordering and release
belongs to the policy, the receiver and the store of the later slices, with the tests listed under Delivery and in the
mandatory negative tests above.

Obligations that the review of slice 2 added (2026-12-26):

- What one call of a step did is not the outcome of the attempt. The outcome is final only when the store closed the
  attempt without a send, or when the receiver answered for this attempt, this envelope and the expected effect; every
  other result is unknown. A receiver answer `rejected` (a malformed request, the wrong operation, another installation,
  a disabled build) concerns one delivery and records nothing; it is not a refusal of the attempt.
- Slice 3: the store implements `M4aSenderPort` of `packages/steps` with two atomic compare-and-set transitions over the
  same request `{runId, attemptId, envelopeHash, fence, at}`, each in one transaction that also reads the fence and the
  current holder of the slot guard. `claimDispatch` moves `reserved` to `dispatched` (recording when a send became
  possible) and answers `claimed`, `not_owner`, `approval_unusable` (added by the review of slice 3, see "What a
  receiver answer proves") or `not_reserved`. `abandonDispatch` moves `reserved` to `abandoned` and
  answers `abandoned`, `not_owner` or `not_reserved`. The two are exclusive: of all concurrent callers of either on one
  attempt exactly one makes a transition, every other caller, then and later, gets `not_owner`, and no claim succeeds
  after `abandoned`. `not_owner` and `not_reserved` change nothing. A call that throws has an unknown commit outcome: it
  is not a refusal, the guard stays held, and the attempt is read back by its original ID without a resend.
- Slice 4: a step answer `not_owner` changes nothing about the attempt: the executor that claimed it owns its outcome.
  After `claim_unknown` or `abandon_unknown` the orchestration reads the attempt back by its original ID, never sends it
  again, and keeps the guard held. The phase it reads back says what the store committed, not who owns the outcome:
  - `reserved` (the transition did not commit): nothing was or will be sent under this read; the attempt is never sent
    by this executor, an authorized executor may close it with `abandonDispatch`, and until a transition is confirmed the
    guard stays held and the attempt has no final outcome. `lost` is not available: the contract allows it only after a
    send became possible, and no `dispatchedAt` is invented for it.
  - `dispatched` (a claim committed; `dispatchedAt` is the time the store recorded in that transaction): a send became
    possible. That is not proof that an answer was lost, nor that the reader made the claim: another executor may have
    won it and still be waiting for the receiver. The phase alone records no outcome. `lost`, with the retained guard and
    the run state `awaiting_input` in one transaction, is recorded only by the executor that claimed, when the answer to
    its own send is unknown, or by an executor that has taken the run over under a newer fence, after which the earlier
    holder can record nothing. An executor whose own claim ended in `claim_unknown` sends nothing and releases the run,
    so that a takeover settles it.
  - `abandoned`: nothing was sent and nothing can be; it is the only store fact that proves that.
  A generic worker never completes an M4a workflow as succeeded because its steps returned: `succeeded` needs the
  receiver's bound terminal answer and a fresh observation that proves no late writer for this envelope.
- Slices 3 and 4, tests: an answer lost before and after the commit of each of the two transitions, each also with a
  competing claim, and the read-back that follows; no resend and a held guard in every case. One of them delays the
  winner's successful answer while the loser, its acknowledgement lost, reads `dispatched`: the loser records no outcome
  and the winner then records its result.
- Slice 4 builds `M4aSenderPort.reserved(runId)` from the facts that hold now (current access and destination
  revisions, lab set and member, the slot as last observed, the guard and the bound of the control plane's clock), never
  from the approved plan: the step's last check is worth only what these facts are.
- An observation proves no late writer only for an attempt the receiver has a final record of, at this installation
  (host pin and epoch). For an attempt the receiver never saw it proves nothing, so the guard of such an attempt stays
  held until another proof exists; which proof that is (for example a receiver-side retirement of the attempt) is not
  decided here.
- A receiver's access, destination and lab-set revisions only grow, and every change of the lab set has a new revision:
  a revision that came back would admit a delivery that waited for it.

Obligations that the review of slice 3 added (2026-12-26):

- Time: the store reads the control plane's trusted clock itself, inside each write after its locks, for every
  decision on time (lease, approval deadline, freshness of an observation) and every time it keeps. A caller's `at` is
  checked as a UTC instant and decided on by nothing; a write copies its inputs when it is called.
- Confirmation of no effect: only the receiver's `refused` answer for this attempt and envelope with its place in the
  receiver order releases the guard of a failure after a claim, and it is kept exactly as the port gave it. The policy
  (which names a check once, however many findings it made), the receiver port, the steps, the store and its readback
  read it with one schema of the contract, `M4aReceiverRefusalSchema`: a cause of the receiver, a code and a reason of
  the contract, stale reasons and checks from its closed lists, each named once, and the attempt as a canonical UUID; the
  migration checks the same. A refusal the receiver could not record, or one with a cause of the sender, is not final
  for the step either (`unknown`), and the attempt is `lost`. What the refusal permits is the table in "What a receiver
  answer proves" (review of 2026-12-26, third round).
- Currency of evidence: the looks at one physical slot `(targetEpoch, slot)` are numbered under its lock, across runs
  and attempts and including looks with no attempt. An observation is refuted by any other look at the slot that was
  recorded after it or made no earlier than it, so a late record of an older look never becomes the latest one.
- Slice 5: the API names distinct audit actions for an approval and a rejection; the store binds each to an audit object
  of its own type (`m4a_approval`, `m4a_rejection`) and leaves the action names to the API.
- Open: the audit binding compares 32-bit transaction IDs (`xmin`); a full `xid8` stamp needs a change of the shared
  audit chain and is not decided here. The PostgreSQL tests that need several connections run only on a server with a
  pool, and the step scenarios over the PostgreSQL store need a test dependency of `apps/api` on `packages/steps`.

Obligations that the review of slice 4a added (2026-12-27):

- The product reaches no record-only writer of the M4a records. The PostgreSQL records the product builds on
  (`PrismaM4aRecords`) have reads, the send's own two transitions, the winner's send result and observations; the
  writers of slice 3 that would move a record apart from its run exist only in test support.
- The send result is a record of its own (migration `20261228000000_m4a_send_results`), bound to the attempt and to the
  fence of the claim that won the dispatch. A claim is given a fresh send token, the store keeps only its digest
  (`claim_digest`), and the token is returned only with a `claimed` answer that committed; a read back, `not_owner` and a
  lost acknowledgement give no token. Only the winner, under its live hold, records the result. On the winning fence every
  outcome, `lost` included, needs that record; a takeover may record `lost` without it, and nothing else. An outcome other
  than `lost` is the recorded answer word for word: no step checkpoint is an answer of the receiver. A legacy claim
  without a digest can never get a result.
- Time of a holder: for an M4a run, every holder write of the run store (renewal, locks, steps) and every orchestration
  transaction reads the store's trusted clock once, after it waited for its locks, decides on it (a lease is live while
  it is later than that reading, so it has run out at the exact deadline) and keeps it. The claim of the M4a executor
  computes the lease and applies a pending cancel at that reading. Generic runs keep the time their callers give.
- Claim order: a claim candidate is decided under its own run lock, which is only tried; a candidate that cannot be taken
  is dropped before any slot or resource lock, and a transaction that holds those locks never goes on to another
  candidate.
- In memory, the M4a records, keys, guards and audit belong to the shared `MemoryEngineDatabase`, with its clock: two
  stores over one database keep one guard per slot.
- A pending cancel at `claimDispatch` is the closed answer `cancel_pending` through the store and the sender port; the
  step then abandons, and only a confirmed `abandoned` closes the attempt without a send.
- A run store operation copies its input when it is called; after its check it writes only for the checked run and fence.
- A person's transaction takes an authority that the API sealed from the session it authenticated, for one operation on
  one subject, and checks it again inside the transaction, replays included: the session is live (finished sign-in, not
  expired, not revoked, the user active and of the same credential epoch), the user is the owner now, and the step-up is
  still fresh by the store's clock. PostgreSQL reads the session and user rows `FOR SHARE`. The actor and the audit
  context come from the authority, never from the caller.
- A request carries the intent and the identifiers the server chose, never a plan. The server's planner (in
  `packages/steps`, as the engine may not depend on it) plans from the registered workflow of the exact key, derives the
  run locks from its steps, seals the envelope and asks the policy at its `plan` stage; the disabled build plans and
  writes nothing.
- A run ends `cancelled` before a send only for a cancel request it keeps; the event of the request names the strict
  audit entry of the cancel, and the product's orchestration fixes the strict auditor.
- M4a refusals and errors have fixed texts and closed codes; the generic `appendEvent` writes nothing into the timeline
  of an M4a run.

Obligations that the second review of slice 4a added (2026-12-27):

- On the fence that claimed the send, every settlement needs the winner's send token, `lost` and the replay of a
  recorded outcome included: a second call of the same hold has the same claim and no token, even after the winner
  recorded its result. A later fence reads the recorded result and needs no token.
- The evidence an envelope names is the stored snapshot the planner read: its ID and expiry come with the facts of the
  slot and the lab set, never from identifiers the server chose apart from them; facts without their own snapshot ID
  plan nothing.
- For an M4a run, a failed step carries a code of the contract and the contract's text, and a step goes back to `pending`
  only for a reason of the contract's closed list; the run stores refuse anything else and never write the caller's
  text. Ordinary runs are unchanged. The send result is an answer of the receiver port in the contract's form
  (`M4aDispatchAnswerSchema`), field for field, or `null`.
- The issuer of a person's authority is not in the public index of the engine. The API issues one only for a context
  object its authentication guard produced, with the values the guard saw. **PR 5** binds an authority to the one HTTP
  request and route that carries it (done in PR 5b, below: `m4a-http-commands.ts`).
- The orchestration over PostgreSQL has one product entry, `createPrismaM4aOrchestration`, with the server's planner and
  the strict auditor; its class has a protected constructor. Whatever the auditor, the records accept an audit number
  only for the event that was just appended for the fact's object, under the chain's lock: a number that wrote nothing
  commits nothing. The record-only writers are not shipped in the runtime image.
- Trust boundary (a limit, not a control): the database does not restrict which session of the runtime role may insert
  a send result. The runtime role already writes runs, outcomes and sessions, so it is the boundary; the send token
  separates the callers of the store from one another and does not stand against code that holds the runtime
  credentials. Like the `xmin` limit above, this is stated, not solved.
- **Slice 4b**: the facts `noLateWriter` and `ledger` of an observation come only from the trusted receiver adapter,
  never from a client payload or a step checkpoint.

Slice 4b.1 (2026-12-27; the executor is not connected, slice 4b.2 connects it):

- Source of an observation: the orchestration has one product writer of an observation, `recordHeldObservation`. It
  checks the live hold and writes in one transaction, under the locks of the run, its slot and its resources and at the
  store's clock read after them. It takes only the verification of the run's own attempt in its direction, of its target
  and installation, and only an observation sealed by the receiver adapter of the API
  (`apps/api/src/m4a/m4a-emulator-adapter.ts`, issuer `@swellwright/engine/m4a-observation-issuer`, outside the
  engine's public index). The seal covers every field and the envelope hash of the binding the look was made for; the
  writer checks that hash against the run's request under its lock and does not store it (no schema change). A repeat
  of the same observation is a replay, and another one under its ID is refused. The writer of an observation with the
  findings a caller gives is in test support only.
- One composition: `createM4aAdapters` (`apps/api/src/m4a/m4a-adapters.ts`) binds the closed receiver port, the
  execution facts, the store and the control plane's clock once, and gives an executor only a send scope per call and
  the trusted look. The send and the look use the same receiver instance, and no caller hands either of them a
  receiver, a sender port, facts, a clock, an answer or an observation. Nothing in the product calls it yet.
- Static guard: `m4a-trusted-sources.test.ts` parses every non-test source under `apps/` and `packages/`. Only an
  explicit allowlist may refer to the factories (`createM4aAdapters`, `openM4aSendScope`, `createM4aEmulatorAdapter`)
  or to the seal (`observation-seal`, `m4a-observation-issuer`, `m4aIssueObservation`, `m4aUnsealObservation`), by any
  path (a package entry, a relative path, a built file, a re-export from another package) or by name. This is a static
  check of the repository. In-process code that deliberately evades it (for example an import whose specifier is
  computed at run time) is outside the trust model, as is a writer with the runtime role of the database.
- The look: the installation as the control plane holds it now is read last before the receiver is asked, after the
  planning evidence. Its identity (alias, epoch, host pin, helper digest) and the envelope hash computed again must
  equal the binding's; otherwise nothing is asked or recorded (`not_current`). The access and destination revisions
  are the ones current now, not the admission's (evidence uses the current access), and the admission generation may
  differ. The adapter runs the observe step once against the closed receiver port and builds the record from the live
  answer of that call; nothing deserializes a step output for it. The time of the observation is read before the
  receiver is asked. After the answer the installation is read again: a change of its identity or of its access or
  destination revision while the receiver was asked makes the look `not_current`, and nothing is written; the writer
  refuses a look whose binding changed meanwhile by the envelope hash under its lock.
- Every verification is one fresh look under an observation ID of its own: the adapter makes a random one per call
  (`verifyAndRecord(claim, { attemptId, purpose })`), and no caller names it. So every answered look is recorded as
  itself, with its own place among the looks at the slot, and a newer look can never be folded into an older one (two
  looks at once that saw different things are two records, and the outcome's check of the latest look refutes the
  older one in either write order). The look is written under the hold it was made under. After a write that fails,
  this call's own ID is read back: the record is the answer only when it is exactly this look (its answer was lost);
  otherwise the failure is passed on and nothing is kept. So no answer is ever written later or under another fence;
  a later call, for example after a restart or a takeover, makes a new honest look dated at its own ask, which is a
  new observation, not a re-dating. The claim and the request are copied when a call comes in, before anything is
  awaited.
- `recorded` only says that this call's look is stored. It is not proof of a live hold or that the look is still the
  latest: the outcome decides that under its locks (a look of the slot recorded after it, or made no earlier than it,
  refutes it). Obligation of slice 4b.2: after a failed or lost verification the executor takes a new look before any
  positive settlement (`succeeded`, `rolled_back`), and never settles on an older stored one.
- Facts of a send: `m4a-execution-facts.ts` builds `M4aSenderPort.reserved` from one read of the store under the live
  hold (`readExecution`) and from two other sources: the installation as the control plane holds it now, read after
  the stored planning snapshot, and that snapshot. The plan hash and the envelope hash are computed again from the
  stored run and binding. The approval comes from the decision record. Only a revocation with its receiver effect ends
  the approval. An approved self-approval is confirmed: `m4aDecide` writes one only with `confirmSelfApproval`, so no
  new field is needed. A lab set member of another alias than the installation's is no member, so an installation
  whose alias is not the plan's is refused.
- Preimage: the planning snapshot carries the time it was taken (`M4aPlanningFacts.takenAt`, a field of the facts
  source, not persisted; the planner refuses an unknown or future time). A snapshot taken after the request was made
  (`takenAt > requestedAt`) is not the one it was planned on and gives no preimage. Under the slot lock the read also
  gives the latest time any look at the physical slot was made (`slotLatestObservedAt`, whatever run made it and in
  whatever order it was recorded). The snapshot stands only when it is strictly newer than that time. Otherwise the
  last recorded look decides, and only when it is current (not contradicted by the order of the looks) and usable now;
  if not, the preimage is null, and neither the snapshot nor an older look stands in. A snapshot of unknown time, or
  one that is not the one the envelope names, gives no preimage. A missing fact makes the policy refuse, and the step
  then abandons the attempt.
- The send scope: `openSendScope` serves one call of an executor. It runs the send step of the run itself: the
  registered create or remove of the request's direction, at its place and on its input as the stored plan of the
  run has them, with the ports it builds. `dispatch` takes only a signal, which cannot change the attempt. A stopped
  call (the scope closed or the signal aborted) claims nothing, and the scope checks again at the receiver boundary:
  a stop after a committed claim asks the receiver nothing, and that attempt stays claimed with an unknown answer
  (later `lost`), never abandoned for the stop. The scope exposes only `dispatch`, `retryRecord`, `settle` and
  `close`, and since slice 4b.2 `abandon` (no argument, see below). The scope captures a copy
  of the answer when the step records it; `retryRecord` takes no argument and writes that same copy again, at most
  `M4A_RECORD_RETRIES` times, so a caller can neither invent an answer nor see the token or the handle. The scope keeps
  the token of its won claim in its closure and gives the step a handle of its own. The token never appears in a step
  output, an event, an audit entry, an error or a shared map, and the scope never reads it back from an attempt. The
  scope runs its step once and makes at most one transition. A store call that throws is passed on, not turned into a
  refusal. Two scopes on one claim are two owners; only the winner can record the result and settle.
- Takeover and recovery (a new fence, a lost send result after the scope is gone, a lost checkpoint) are slice 4b.2.
  The same applies to audit actions in the public catalogue.
- Limit of the emulator: the seal separates the callers in one process. Like the send token, it does not stand against
  code that holds the runtime credentials of the database. The emulator stands in for the receiver and contacts no host.

Slice 4b.2 (2026-12-28; execution stays disabled in every build, no route, no host):

- The worker: an optional port `M4aExecutionPort.tryRunM4a(worker, scope)` (`packages/engine/src/worker.ts`). A worker
  without it never asks for M4a work, which is how a disabled build runs. With it, one slot of concurrency serves both
  queues and the queue asked first alternates. The worker gives the executor only its name, the length of a lease, a
  stop signal (aborted on `stop`) and its way of making a call (refused once it gave up waiting, waited for by `stop`).
  `RunOutcome` gains `rolled_back` and `rollback_partial`.
- The executor: `createM4aExecution` (`apps/api/src/m4a/m4a-executor.ts`) is the one composition over the adapters. It
  splits the store into narrow ports: the executor itself holds only `claimNextM4a`, `reserveForExecution`,
  `readExecution` and the holder writes of the run store; the send commits and `settle` reach only the send scope, and
  the observation writer only the look. A turn claims one run, takes its resource locks (busy resources: no reservation,
  the lease runs out, no hand-back), reserves the approval, and goes on from what the store holds: a fresh attempt is
  sent once; a send step an earlier holder began without a claim is never begun again, only closed by
  `M4aSendScope.abandon` (one transition, before any claim, refused after the step ran); an attempt an earlier holder
  claimed is settled from the result that holder recorded, and this call sends nothing and records nothing. The engine
  runner takes the port through an injection token (`M4A_EXECUTION`); no configuration composes one, so the product
  builds none.
- Only the stored send result counts: `dispatch: 'sent'`, a step output or a checkpoint is never evidence of what the
  receiver did. A claimed attempt without a stored result (or with an answer that is not exact) is settled `lost` by a
  takeover, guard held; on the winning fence the executor only retries the record of its captured answer, and when that
  is not confirmed it lets the lease run out without a settlement. A terminal answer gets the checkpoint of its begun
  step from the stored result, then a new look.
- The receiver boundary: immediately before the receiver is asked to act, after the claim of the send, the scope
  checks that the call is not stopped, proves its hold live by a fresh read under its claim (refused once the lease ran
  out or another holder took the run, so a claim whose acknowledgement came late is no hold), and checks the stop
  again. That read answers the lease time left as it read it (the end of the lease less the store's clock); the scope
  measures, on a local monotonic clock from before it asked, how long the answer took, and asks the receiver nothing
  when that reached the time left (a proof that came back late proves nothing), or when the control plane's clock has
  reached the end of the lease that read returned. Otherwise the receiver is not asked; the attempt stays claimed without a result and the next holder settles it
  `lost`, guard held. A scope whose receiver was never asked records nothing, not even "no answer". This check narrows
  the window between the check and the send; the receiver's own admission checks remain the last line.
- The look: every positive settlement stands on a look this call made, asked strictly after the claim of the send on
  the control plane's clock (the executor waits a few milliseconds at most for the clock to pass it). Create:
  `present_owned` by the attempt with the writer proven ended is `succeeded`; remove: `absent` with unrelated entries
  unchanged is `rolled_back`; writer ended with a postcondition open is `rollback_partial` with exactly what that look
  leaves open (`m4aPartialUnverified`, one rule for the executor and the store); anything else is `lost`. A partial
  rollback names its basis look to the settlement (`basisObservationId`, internal, not in the API): under the locks of
  the run and the slot both stores refuse, writing nothing, a basis that is not the newest current look of the attempt
  or a list that is not exactly what that look leaves open.
- No look, no proof: after a stored terminal answer the executor always tries a new look first. An installation whose
  identity (alias, epoch, host pin, helper or the envelope) left the binding's, before the receiver was asked or while
  it looked, can never verify the attempt: `lost`, guard held. Any other failure (no answer, only a revision moved, a
  look not written, a positive settlement the store refused) leaves the run for a new look while the send is younger
  than the window of evidence (`M4A_EVIDENCE_MAX_AGE_SECONDS`, 300 s) on the store's clock, and is `lost`, guard held,
  once it is older and this call still got no proof. Immediately before every write of a positive or `rollback_partial`
  settlement, retries included, the executor reads the installation once more. An identity that left the binding's
  since the look is `lost`, guard held; after a write whose commit is unknown the attempt is first read back by its ID,
  and only one with no recorded outcome is settled `lost`. A failed read of the installation is no proof, handled like
  a failed look. This is a check before the transaction, not inside it: there is no durable installation state yet.
- Stop, fence and halt: the worker's stop and the loss of the call's fence (a refused renewal) abort one signal. Once it
  is aborted the call makes no new store call and asks the receiver nothing (the look takes the signal too: a stopped
  look asks nothing, and an answer that arrives after the stop is not written); there is no hand-back, requeue or
  clean-up, and a lost fence is never a reason to write `lost`. Every store call of the call, the send scope's and the
  look's included, goes through the worker's tracked call, so none starts once the worker gave up waiting (hard halt)
  and `stop` waits for the ones on their way. After a normal stop no new call to a store or a source starts either:
  each call inside one read of the facts (the store's read, the planning evidence, the installation), the send step's
  second read, the look's read of the installation and its read-back are each checked against the stop. The one write
  that may follow a stop is the scope's first record of an answer of a receiver that was asked (no retry), and only
  before the hard halt and under the live fence (the store refuses it otherwise): it is the only evidence of that send.
- Unknown acknowledgements: a reservation, a claim or an abandonment whose outcome is unknown sends nothing; the next
  holder reads back by the IDs of the plan. A checkpoint is read back. A record of the send or of a look is written or
  read back by its ID. A settlement is written again identically (the store replays it), at most
  `M4A_SETTLE_RETRIES` times; a refusal is definite. Tests cover each of these before and after the commit, over memory
  and PostgreSQL, with what the receiver was asked and the stored outcome and guard.
- One live composition per process: a second `createM4aExecution` is disabled (`null`) whatever it is given, until the
  first is closed (`close`) and none of its calls is still on its way. The process keeps its receiver authority after
  `close`: only the same receiver object may be composed again, so a delivery queued in it never misses a revocation
  made at another one. Tests start a fresh process with `m4aResetExecutionForTests`, which the source guard refuses in
  any source that is not a test.
- Preconditions of ever composing an execution in the product (none is met; no configuration enables execution):
  singleness of the execution and its receiver authority across processes and restarts; and a durable installation
  state (alias, epoch, host pin, helper) that the settlement verifies INSIDE its transaction, not only immediately
  before it.
- Audit: the nine `m4a.*` actions of `M4A_AUDIT_ACTIONS` are in the public catalogue (`AuditActionSchema`) and so in
  the API document; the document names M4a nowhere else, and no route or error code of M4a is registered.

Slice 4c.1 (2026-12-28; emulator only, no route, no UI, no migration, execution still disabled in every build):

- The request: `M4aOrchestrationStore.requestRevoke({ runId, request, authority })`, a person's transaction under the
  locks of the run and then of the key of the revocation, on the authority of the operation `revoke` for the run. The
  session is checked inside it (a live owner; no step-up, as the contract requires one for an approval and a
  resolution only), before any replay: a repeat is the same content of the same person, after the session was checked
  again, and the same key and content of another person is refused. It must name the approval the run's decision
  granted, with no revocation asked before. It writes the revocation `pending`, its event and its strict audit, needs
  no hold, asks no receiver, and moves nothing else: a pending revocation does not keep the approval from admitting.
- The pass: `advanceRevoke(runId)` is a method of the executor's one composition (`m4a-decisions.ts`), not a command of
  a person. It reads the committed revocation (none, for a request whose commit is unknown and not read back: nothing
  is carried); an effective one is returned and the receiver is not asked. Otherwise it reads the installation last,
  asks the receiver authority behind the composition's own port once (`m4aRevokerOf`: an emulator's own frozen port has
  one; a wrapper, a copy or the disabled port has none, so a revoker is never given beside a port), reads the
  installation again after the answer, and records only that answer. An identity that is not the binding's asks or
  records nothing. The revoker reaches the emulator's ledger through a private operation fixed when the emulator is
  built, never through a method that can be replaced, and it is asked for the installation the request was bound to
  (epoch and host key): the receiver checks that when it writes, a revocation that waited for an admission included,
  and refuses one of another installation without writing it. A receiver that is down, busy or lost the request or the answer leaves it `pending`, which is not
  "the revocation did not happen"; the next pass asks the same request again, which the receiver orders once. There is
  no retry loop. Every store and installation call is made only while the composition is open, the receiver is asked
  only then, an answer that arrives after the close is not recorded, and the pass counts with the composition's calls.
- The acknowledgement: the receiver's place and time reach the store only sealed by this process from the live answer
  (`@swellwright/engine/m4a-revocation-issuer`, kept out of the engine's index; the composition's decisions are its one
  product caller), with the approval that answer names: the composition never fills it in. The one writer, `recordRevocationAck`, checks the seal before any lock, and under the lock of the run
  that the revocation is of, that the acknowledgement answers exactly that request (run, approval, idempotency key, the
  installation epoch of the request). It refuses a place at or before an admission the store holds, from the winner's
  recorded send result or from a settlement (the receiver cannot have admitted after a revocation it had ordered). An
  unknown commit is read back by the approval ID before anything else. The audit is the system's. The receiver's clock
  is not compared with the store's.
- What it does not prove: an effective revocation ends future admission only. It does not undo an operation admitted
  before it in the receiver order, and it is not evidence that an attempt had no effect (an attempt the receiver never
  saw included): resolving a lost attempt is slice 4c.2. The source guard (`m4a-trusted-sources.test.ts`) and the
  product entry test hold every other module away from the issuer, the decisions and the revoker.

Slice 4c.2 (2026-12-28; emulator only, no route, no UI, no migration, execution still disabled in every build):

- The receiver's answer: the receiver authority behind the composition's own port gains `inspectRefusal`, a read-only
  inspection in one turn of the receiver (no dispatch, no ledger write). Whenever it can answer at all it answers the
  look made in that turn (slot, owner, ledger, late writer) and its installation (epoch and host key), and, separately,
  its final refusal of exactly the inspected attempt, envelope, operation, approval and source, with its place in the
  receiver order, only when it recorded one with a consistent ledger and no operation in hand; otherwise that refusal is
  null. An attempt it never saw, one it admitted (whatever the slot shows), one it refused without a record, a busy
  receiver, and an effective revocation of the approval have no refusal. A receiver that cannot answer (down, another
  installation or host key, a helper or access that is not current, an unreadable request) answers nothing.
- The owner's read: `M4aOrchestrationStore.readLost({ runId, authority })` checks, under the locks of the run and its
  slot, a live owner's authority for the operation `resolve` and that the run's attempt is `lost`, unresolved and the
  holder of its guard. It writes nothing; the composition asks its receiver only after it, so nobody else has the
  receiver asked.
- The evidence: `prepareNoEffect(runId, authority)` is a method of the executor's one composition
  (`m4a-decisions.ts`), one pass: `readLost`, the installation read last before the receiver is asked and again after
  it answered (its identity and revisions unchanged), and the answer of THIS call sealed by this process
  (`@swellwright/engine/m4a-no-effect-issuer`, outside the engine's index; the decisions are its one product caller)
  with the look's and the evidence's IDs it makes and the trusted clock read before the receiver. The one writer,
  `recordNoEffectEvidence`, checks the seal before any lock and, under the locks of the run and its slot with a live
  owner's session, only what makes the answer no look of this attempt's physical slot: the run's attempt (still lost
  and holding its guard; evidence exists and is used only for such an attempt), a reconcile look of the plan's target
  and epoch, and a time no later than now (no record is older than what it records); otherwise it writes nothing. It
  then writes the look (`purpose: 'reconcile'`) whatever it shows and whatever it was made with, under the slot lock and
  before deciding on it, so that a later look that no longer supports earlier evidence (a foreign file, a ledger that is
  restored or inconsistent, the marker of a source gone) makes that evidence stale for every resolution, also once the
  installation is back as it was. Every other mismatch only withholds the evidence, conservatively: no installation
  held, one that is not the plan's (alias, epoch, host key, helper), another host key or envelope in the answer, access
  revisions that are not current, a look not after the claim of the send. The evidence is written with it only when
  none of those holds, the receiver's refusal names the run's own
  approval, the operation of its direction and the source of a remove, the look shows the slot as no effect leaves it (a
  create: empty; a remove: the marker of its source) with no late writer and a consistent ledger, is within the
  300-second window at the clock read after the installation was held, and is the newest look of the slot; otherwise
  the look commits alone (`evidence` null, `unproven` the reason) and the composition answers `not_proven`. It
  releases nothing and has no audit of its own. Once the receiver has answered, the look is always recorded: an
  installation that changed or could not be read after the answer withholds only the evidence (its refusal is sealed
  as none). Only a stop of the composition records nothing; an answer not yet recorded is not yet a fact, so there is
  no marker of an inspection in progress, and a resolution that commits before the look is recorded is simply ordered
  before it. An unknown commit is read back by its own IDs, the look first and then the evidence (both commit
  together, so a commit between the two reads cannot show a look alone); no proof is kept for a later pass.
- The resolution: `M4aOrchestrationStore.resolve` is the one release of a lost guard (`proven_no_effect`), on the
  authority of an owner with a fresh step-up, replays included, under the locks of the run, the key and the slot. It
  needs the run's lost attempt, unresolved and the holder of its guard, and evidence the store holds for it on a
  reconcile look made with the access current now; the rules of the records check it again at that moment (unused,
  after the claim of the send, within the window, no newer look of the slot). It writes the resolution, the release,
  its event, its strict audit and the key in one transaction; the attempt keeps its `lost` outcome and the run stays
  at `awaiting_input`. A repeat of the key is only the same person's.
- The order of both writers: the run, the key (the resolution only), the slot, the installation hold, then the session
  (and its step-up) and the store's one clock reading, for a replay too. Nothing is judged by a time read before a wait
  for the installation: a step-up that runs out, or evidence that passes its 300-second window, while the hold is
  awaited is refused.
- The installation through the commit: the evidence and the resolution decide on the installation as a source holds it
  through their commit (`M4aInstallationHold`). The hold is released only when the store knows how the transaction
  ended: committed, or failed before the COMMIT was asked for. When the client fails after asking for the COMMIT, the
  COMMIT may have been applied or may still be, so the hold is kept for good (fail closed): a change of the installation
  then waits until the process is restarted. A process-local hold cannot do better. The product has no such source
  (`createPrismaM4aOrchestration` gives none), so the product writes no evidence and no resolution (a look of the slot,
  which can only refute, is still recorded): the prerequisite named above is a
  durable installation state that the database transaction itself locks (a row the evidence and the resolution lock,
  which every change of the installation must lock too), so that its lock ends exactly with the transaction, whatever
  the client learns. Only test stands pass a controlled source.
- Not covered: a real disconnect at COMMIT (the PostgreSQL test simulates a client error between the request for the
  COMMIT and the end of the transaction), the uniqueness of the receiver authority across processes, and the HTTP
  binding of the authority (PR 5).

The reads of slice 5 (PR 5a, 2026-12-28):

- `GET /runs/{id}` and `GET /runs/{id}/events` are registered (OpenAPI 0.35.0), for any session or token that holds
  `runs:read`; PR 5a registered no write route and no M4a error code (they came with PR 5b). A read is one RepeatableRead
  transaction, made read-only before its first statement, over the committed rows only
  (`apps/api/src/m4a/m4a-read-model.ts`), with the bounds of the stores' transactions (`maxWait` 10 s, `timeout` 30 s;
  Prisma's default of 5 s expired over a slow link): not the run store, the orchestration, `readExecution` or the
  executor. It asks no receiver, takes no advisory or resource lock of its own and writes nothing, not even an audit
  entry (the shared authentication and permission guards keep their own bookkeeping). Both reads start from the M4a
  request, so an unknown run and a run of the engine that is not an M4a run take the same calls and answer the same 404,
  as does an ID that is not in its lower-case form. Every field is selected and mapped by name and the result is parsed
  with the contract's schema; a stored record that does not fit answers 500 `internal_error` with the fixed text, and
  the server log names only the paths of the contract that failed. Any other failure inside a read (of the database or
  its driver) is replaced at the read's boundary by a fixed error that keeps only the class of the error and its Prisma
  code (`M4aReadFailure`, for example `PrismaClientKnownRequestError P2028`): neither the answer nor the server log has
  the driver's message, stack or details. HTTP answers (404, 503) pass unchanged; the global exception filter is not
  changed.
- What the view adds to the schema's checks: a run that is `queued`, `running`, `paused`, `succeeded`,
  `rollback_requested`, `rolling_back`, `rolled_back` or `rollback_partial` without a granted decision, or that still
  waits for a decision that was recorded, is not shown (500). `dispatchedAt` is the committed claim of the send and
  nothing else; an admission comes only from the outcome that recorded the receiver's terminal answer. A pending
  revocation leaves the approval `approved` (or `stale`); only an effective one makes it `revoked`, and it releases no
  guard; its event must be a revocation that says `effective`, or the view is not shown. Reservation and the claim of
  a send are not admission ("Late dispatch" above): a granted approval whose time ran out is `stale` with the reasons of
  the reservation (`m4aApprovalLapsed`, the engine's one rule, judged at the API's clock when the read starts) until an
  admission is proven, that is, while its attempt has no outcome with the receiver's record of an admission. The
  outcomes that cannot exist without that record (`succeeded`, `rolled_back`, `rollback_partial`: the CHECK
  `m4a_outcomes_send_check` and the contract tie them to it) carry it; a claimed send without an outcome, a refusal after
  the claim, a cancel before the send and a `lost` attempt, resolved or not, do not, so their approval goes stale at its
  deadline. At most 50 observations are shown: those that an outcome (its verifying look, or the newest look of the
  attempt before a partial rollback) or a resolution rests on, and the newest of the others by the order of their
  events; they are listed oldest first by `observedAt`, and by the order of their events at the same time.
  `rollbackRunId` is the latest rollback requested, by the order of their audit entries.
- The two reads that would otherwise scan a whole table have an index each (migration
  `20261228120000_m4a_read_indexes`, two plain b-tree indexes and nothing else): `m4a_observations (run_id, event_seq)`
  for the observations of a run and the look a partial rollback stands on, and `m4a_requests (rollback_of_run_id,
  audit_seq)` for the latest rollback of an apply run in the order of its audit entries. The exact M4a catalog that the
  migration coordinator demands and the runtime attests has them, as plain and not unique; a database with the send
  results and without them is the layout `pre_m4a_read_indexes`, which the coordinator upgrades and nothing else admits.
  In every layout that still has the migration ahead, an empty schema included, the coordinator refuses in preflight a
  schema in which any relation already has either name (an index on another table, say), before the deploy and with
  the history untouched: its `CREATE INDEX` would otherwise fail inside the deploy and its failed row block every retry.
- Accepted limit: the public numbers are counted on every read, over the run's own events, so a read costs time linear in
  the history of that one run. That history grows only by what people and the executor do with the run (a request, a
  decision, a revocation, a send, observations, an outcome, a resolution), never by reads, and no public number is
  stored.
- The public events are the eleven kinds of the contract; everything else in a run's timeline (claims, leases, steps,
  locks, the end of a run) is the engine's own and leaves no gap: the events are numbered from 1 in stored order after
  that filter and before `after` and the page, which reads `limit + 1` rows (`after` 0 and `limit` 100 by default, 200
  at most; an empty page answers `nextAfter` equal to `after`). `latestEventSeq`, `reservedEventSeq` and
  `recordedEventSeq` are on that scale, and each record's event must be of the kind the record wrote. The facts of an
  event are copied by name from its kind's list: `run.created` shows only the risk of the run row (the writer stores the
  workflow, the plan hash and the number of steps), `run.cancel_requested` shows nothing (the writer stores the number
  of its audit entry).
- Tested without a database: the projection against every example of the contract, the staleness of an approval in
  each state of its attempt, the dense cursor over a history with the engine's events, the transaction envelope and its
  bounds, that both reads start from the request and that nothing else is called, the order and the choice of the
  observations through the read itself, the error envelope over HTTP with what the server logs of a failing database,
  and that the application serves the routes behind authentication; the catalog, the layouts and the history of the new
  migration in `packages/db`. Over PostgreSQL (`m4a-reads.test.ts`, runs numbered from
  `2 * M4A_SHARED_RUNS`): a run the executor finished on the emulator, a decision committed on another connection
  between two statements of a read, sessions, a pending sign-in, tokens with and without the grant, a bad Bearer next to
  a valid cookie, the one 404, and that reads change no row.

The commands of slice 5 (PR 5b, 2026-12-28):

- `POST /runs/m4a`, `POST /runs/{id}/rollback` and `POST /runs/{id}/decisions` are registered (OpenAPI 0.36.0), with
  the codes of `M4A_ERROR_CODES` and a general `write_unknown` in `ERROR_CODES`. **In the product they answer 503
  `m4a_disabled` (`details.reason: build_disabled`) to every request that passes the checks, and reach no store**: the
  application binds the disabled port of the commands (`M4A_COMMANDS_DISABLED`), which refuses before any writer and
  reads no run, so its answer does not tell whether a run exists. No configuration composes another (an `M4A_MODE` in
  the environment changes nothing); only a test passes a port (`EngineOptions.m4aCommands`), and the composition the
  tests use (`m4a-commands.test.support.ts`) is removed from the image with every `*.test.*` file.
- Who may call them is the contract's: a cookie session of a finished sign-in, `runs:execute`, and the new route marker
  `ownerOnly` (only the owner, whatever the permission allows another role; an operator holds `runs:execute` and is
  refused with 403 `forbidden`, audited as `authz.denied` with `owner_only`); `runs:execute` is not added to the
  permissions that always need a step-up. The second marker `stepUpWhen` asks a fresh step-up only when the body's
  `decision` is `approve` or `resolve_no_effect`, read from the parsed JSON before it is validated (an own field with one
  of those values; any other body needs no code there and is then checked by the contract, which keeps every value as
  it is). The order is the origin, the session, the permission, the owner role, the step-up, then the contract of the
  path and the body. The OpenAPI document marks them `x-sw-owner-only` and `x-sw-step-up-when`.
- The authority is bound to the one request (`apps/api/src/m4a/m4a-http-commands.ts`, the only product caller of the
  issuer; the general helper of slice 4a, `m4aAuthorityOf`, is removed). The authentication guard records, by the
  identity of the request object, the registered route it reached, a frozen principal and the request's address and
  ID as they were then (`guardedRequestOf`); the contract's interceptor records a frozen deep copy of the values it
  validated (`validatedRequestOf`), only for a handler that asks for it (`KeepsValidatedRequest`: the three commands,
  so that no password, passphrase, secret or token of another route is copied). The boundary checks the route of the
  guard and the route of the copy separately against its handler's. The boundary takes the route its handler is bound to, refuses (500) a request the
  guard did not authenticate, a copy of one, a request of another route, one it carried out before and one whose
  answer has begun or ended (the context of a request is closed after its one use), derives the operation and the
  subject itself (the key of a request, the run of the path of a decision), parses the frozen copy again (a failure
  there is the server's, 500), makes the three IDs of a new run itself (UUIDv7), seals the authority with the address
  and the ID the guard saw and the digest of exactly that command (`m4aCommandDigest`: the operation, the subject, the
  validated body and, for a rollback, the run of its path), and hands the command to the port. Each write of a command
  (`requestRun`, `decide`, `requestRevoke`, `resolve`) recomputes the digest from its own input and refuses any other
  authority (`authority_mismatch`), before the session is read; a cancel, the owner's read of a lost attempt and the
  gathering of evidence take only an authority for no command, and refuse one sealed for a command (`authority_mismatch`,
  before a receiver is asked or anything is read or written). Nothing makes an authority single-use: a copy keeps its seal,
  and bound to one exact command it can only ask for that command again, which is idempotent by its key and checked
  again under the store's locks, the session, its epoch, the role and the step-up included. Every identifier a command
  names (the run of its path, the key, the source attempt, the approval, the attempt and the evidence) is a lower-case
  UUID by the contract (400 `validation_failed` otherwise, never folded); the reads keep their 404. A change to the request afterwards is not what is
  carried out or sealed. The idempotency is the key of the body over the existing tables; `x-request-id` binds nothing, and an
  incoming one with a dot is accepted, as `M4aErrorSchema` now does too.
- The rollback names the run of its path: `requestRun` takes `sourceRunId` (required for a rollback, refused for a new
  run) and, under the locks and after the session check, before a replay and before any write, refuses with
  `m4a_rollback_unavailable` (`source_not_succeeded`) a source attempt whose request is not that run's
  (`requestByAttempt`, a unique index). A repeat through another run is refused too. The shared orchestration contract
  runs this over memory and PostgreSQL.
- Where a port is composed (the tests), a command calls `requestRun`, `decide`, `requestRevoke` or `resolve` with that
  authority, the store checks the session, the user, its epoch, the owner role and the step-up again under its locks, a
  repeat included, and the answer is the view of the run read afterwards from committed records by the read side (201
  for a new run, 200 for a repeat or a decision; the view of the rollback run for a rollback). A new revocation the store
  recorded as pending is carried to the receiver at most once by the test composition, and never on a replay (even a
  replay of one still pending); the answer shows what was committed afterwards, never that it took effect on its own; no
  POST prepares evidence of no effect. An owner's approval of their own request without `confirmSelfApproval: true` is
  400 `m4a_self_approval_unconfirmed` (a code only a command answers with: it is not in `M4A_KEPT_ERROR_CODES`, the
  list the database checks for a kept refusal, so no migration changes); a revocation of the run's own approval before it
  was granted is 409 `conflict`, and of an approval that is not the run's 404.
- Errors are closed, through an exception filter of the commands' controller: a refusal of the store is its code with
  the text of the catalogue, its details checked against `M4aErrorSchema` and its status (`M4A_ERROR_STATUS`; a refusal
  whose details do not fit is 500); a commit that may or may not have happened (`M4aCommitUnknownError`) is 503
  `write_unknown`, whose text says to repeat the request with the same key and nothing about a send (the reservation's
  `m4a_commit_unknown` keeps its own text), and the server log keeps a fixed note with the operation and the class and
  Prisma code of its cause; a command that committed but whose view cannot be read is 500, never 404; what the session no longer allows answers as the guards would (401, 403
  `forbidden`, 403 `step_up_required`); an unknown run is 404 and a run in another state 409 `conflict`, both with fixed
  text; a body or path that does not fit is 400 `validation_failed` whose issues name only paths and kinds. Anything else
  is 500 `internal_error`, logged as `M4aCommandFailure` with the class and the Prisma code only. The global filter is
  not changed; an audit note that cannot be recorded (`AuditService.note`) now logs only the action and the class and
  Prisma code of the failure (`errorKind`), never the driver's message.
- Tested without a database (`m4a-commands.test.ts`, the product's module with synthetic sessions, audit and reads):
  the disabled answer for every command and that it reads nothing and tells nothing about a run; no session, a pending
  sign-in, a token, another origin, the operator and the observer, the step-up of exactly two decisions after the role
  and before the body, extra fields (target, plan, actor, step-up and others) refused by the contract, the command and
  the authority each request carries (equal to the issuer's seal for that session, operation, subject, request ID and
  address), 201 and 200, two requests of one session with one request ID at the same time, the error answers, and the
  boundary on request objects (a copy, another route, the route of the guard and the route of the copy each alone, a
  handler that keeps no copy, a second call, a change after validation, an address or ID changed after the guard, an
  answer that has begun), upper-case identifiers in the path and the body, and the authority bound to each command. Over PostgreSQL (`m4a-commands-pg.test.ts`, keys numbered from
  `3 * M4A_SHARED_RUNS`; not run on the developer's Windows host): a run approved over HTTP and carried out against
  the emulator, then its rollback through another run and through no run (refused, nothing written), through its own
  run (201) and again (200, nothing written), and that repeat through another run (refused), in an instance of its
  own; a request and its repeat with one record and one audit entry, the key of another owner, two requests of one key
  at once, an approval with a fresh code, a rejection, a revocation, a role change, a moved credential epoch and the end
  of a step-up while a decision waits for the lock of its run (a repeat included), the end of exactly one session while
  a repeat of a request waits for the lock of its key, an unconfirmed self-approval and the revocation of an approval not
  granted yet (nothing written), a pending revocation replayed once the receiver answers again (nobody asked, nothing
  written), the resolution of a lost held send in an instance of its own (refused before evidence with nothing written,
  evidence gathered outside the POST, the guard released with the attempt still `lost`, a replay with no audit entry),
  and the product's disabled answer with no row written. The rollback case moves the one shared clock during the send,
  as the executor's tests do: a look is taken as the effect only when it is later than the send, so a clock that stands
  still makes the attempt `lost` (`verification_unavailable`), which fails closed.
- Not covered: a real disconnect at COMMIT of a command; the uniqueness of the receiver authority across processes.

Slice 6 (2026-12-28; read only, no API, database or executor change; execution still disabled in every build):

- The console has a screen "Operations, M4a lab marker" (`/dashboard/operations/m4a?run=<run ID>`, behind `runs:read`) that
  opens one saved run by its ID and shows what the server recorded: the plan, the approval with its revocation, the
  attempt, its guard, the observations, the resolution, the link to a rollback and the events. There is no list of
  runs, so "no runs" is never said. It makes exactly two kinds of request, `GET /runs/{id}` and
  `GET /runs/{id}/events?after=`; the client has no function that sends anything else, and the source is held by a test
  to contain none (no verb other than GET, no switch, no environment variable, no stored flag, no import of a fixture).
- The controls the design needs (request a run, approve, reject, revoke, request a rollback, resolve a lost attempt)
  are drawn off, each with the reason, and have no handler. The working confirmations (the step-up with its code, the
  evidence reference, the fresh read before a decision) come with the slice that connects execution in the product,
  not with slice 7 (whose proof is against the emulator only): this slice neither builds nor probes them.
- Wording follows the rules of this ADR and is held by tests on the contract's own fixtures: a claimed send is not an
  admission (only the receiver's record is); an unknown outcome is never drawn as success; staleness is the server's
  `stale` state, never a deadline compared with the browser's clock; a revocation that is pending is only "asked for, not confirmed as in effect" (never that the approval stays in force: it may be out of date at once), and one in effect neither undoes an admission nor releases the slot; a `rollback_partial` is "only partly confirmed" with what is still open and no claim about the marker, and a linked run is not said to undo the other; a `lost` attempt stays `lost` after its guard is
  released, and the release is not a success; an emulator run says that no host was contacted, and every run says that
  this build does not execute.
- The poll is serial: one request at a time, the snapshot and then the events after the last number seen, page by
  page, and the snapshot again even when there is no new event (an approval goes stale without one). A change of run
  starts from nothing: the request under way is stopped (both reads take an abort signal), a late answer for the run
  before is ignored. The watch has no notion of a session: the API gives the client no session identity, and the console
  keeps one cache per account, so a new sign-in of the same account does not restart it (an end of the session shows as
  a 401, which takes the data away). Every request is bounded (10 seconds); one that hangs
  blocks neither the next poll nor a change of run. A failed poll keeps what was read and marks it out of date; 401, 403
  and 404 take the data away by their status, read from the headers without waiting for the body (an envelope, a page,
  nothing, or a body that never ends; the two reads ask for that, the shared client is unchanged for every other call); an answer for another run than the one asked for, events that do
  not continue the ones read, and an empty page whose `nextAfter` is not the `after` asked for are refused as invalid
  and never move the cursor.
- A look at the screen with made-up runs is `apps/web/dev/m4a-preview.html`, served only by the development server
  (the product build starts from `index.html`); it answers every `/api/` call itself and has no fall-back to a real
  server. See `apps/web/README.md`.
- Not covered: the screen in a browser against a real API with a real session; the console's confirmations, which come with the slice that connects execution.

Slice 7 (2026-12-28; tests and documentation only, emulator only; no product code, route, migration or screen
changes, and execution stays disabled in every build):

- The trace from every obligation of "Acceptance and relationship to prior decisions" and of the mandatory negative
  tests to the test that holds it is [`docs/en/m4a-acceptance.md`](../en/m4a-acceptance.md), with the gaps named there.
- Added: `packages/steps/src/emulator/receiver-clock.test.ts`, the slice's obligation as a matrix (create and remove;
  start and end of the window, end of the approval, expiry of the evidence; the receiver's clock ahead and behind;
  admission recorded with its place in the receiver order before the effect and the answer);
  `apps/api/src/m4a/m4a-acceptance.test.ts`, the same failure scenarios through the product's executor and stores, on
  memory and on PostgreSQL with two stores on two connections and two processes, counting the receiver's changes; and
  `apps/api/src/m4a/m4a-acceptance-http.test.ts`, apply and rollback, revocation, a lost send with its evidence and
  resolution, and a refusal on the receiver's clock through the registered routes with a signed-in owner (PostgreSQL
  only; the commands are carried out by the test composition, as in `m4a-commands-pg.test.ts`).
- After the first review: the two-worker race pauses the first claim before its commit with the run's lock held and
  asks the second meanwhile; a strict audit that is down (approval; settlement after the effect), and an owner that
  died before recording while the receiver died between the effect and its terminal record (the emulator's `after_effect` crash), with a cancel pending, run on both backends with two connections; every
  boundary of the receiver's clock is taken at the millisecond for a create and a remove, and the physical slot is
  checked; sends are counted apart from changes; the acceptance files have target epochs of their own (71, 72), and
  the barriers of `prisma-m4a-orchestration.test.ts` wait for one connection's PID on the named lock.
- Fifteen mutations of the built code (clock bound, receiver clock, admission record, revocation order, ledger replay,
  takeover path, live lease, lost run as work, partial rollback, the physical slot of a remove and of a create, the
  turn of the memory writes, a strict audit that is down, a revocation at the reservation, and at the claim of the
  send too) are each killed by the new memory tests; the PostgreSQL and HTTP cases were not run under mutation.
- No product defect was found.
- Not covered: everything on a disposable host; a connection cut while PostgreSQL answers a `COMMIT`; a restore of the
  control plane's database; the two preconditions of composing an execution in the product (above, slice 4b.2), which
  local recomposition in a test does not prove; and the working confirmations in the console, which come with the
  slice that connects execution (slice 6, above) and are not built here.

Reused rather than rebuilt: `planRun` (creation and `queue` are separate steps there), the PostgreSQL run store with
its lock, fence and events, and strict audit inside a caller's transaction. No new scheduler, queue or general policy
framework is part of M4a.

Running M4a against a real host is a later stage with its own authorization naming one disposable host and an
independent way in for the operator; this ADR neither grants it nor depends on a particular host. Not yet shown, and
therefore not claimed: that the revocation boundary can be built on a real host over SSH, that the receiver refuses
when it cannot make its ledger durable, and that writes stay blocked after a restore.

## Consequences

The first M4 write is small enough to be proved in every failure mode before anything larger is attempted, at the cost
of an action that is useful only as a proof. If the receiver cannot demonstrate the late-dispatch boundary, M4a ships
no real writer and the owner decides how to continue. The emulator proves the behavior of the engine and the store,
not the behavior of any server.
