# M4a: acceptance on the emulator

This is the record of delivery slice 7 of [ADR 0057](../adr/0057-m4a-one-reversible-lab-action.md) (2026-12-28):
an independent trace from each obligation of the ADR to the test that holds it, the tests this slice added for what
was not yet held, and the mutations that show those tests notice a removed rule. **Everything here runs against the
emulator of the receiver** (`packages/steps/src/emulator`). No host, clock, SSH connection, file system of a server
or restore of a real database was involved, and nothing here is evidence about one. The product still composes no
executor: the three commands answer `m4a_disabled` in every build and no worker asks for M4a work.

## What acceptance proves and what it does not

- Proven on the emulator: the receiver decides admission on its own clock within the bound it declares, for both
  directions of skew, at both ends of the window, the end of the approval and the expiry of the evidence, and records
  the admission before any effect and before its answer; the control plane's stores, orchestration and executor carry
  a run from request to outcome on memory and on PostgreSQL with two connections, and the number of changes the
  receiver made to the slot is counted in every case.
- Run where: the memory cases run on every machine; the PostgreSQL and HTTP cases need `SW_TEST_DATABASE_URL` and run
  in CI (the `build` job). The slice's author ran the memory cases only; the PostgreSQL cases are reported by the CI
  run of the pull request, not by this document.
- Not proven: anything on a disposable host (the ADR's host items below); a genuine loss of the connection while the
  database answers a `COMMIT` (the tests inject the loss above the driver); singleness of the execution and its
  receiver authority across processes and restarts, and a durable installation state verified inside the settlement
  (the two preconditions of ever composing an execution in the product, ADR 0057 Delivery); a restore of the control
  plane's database (ADR 0056 stays deferred, and the control plane has no restore interlock of its own yet).

## Files

| Short name | File | Backends |
| --- | --- | --- |
| R | `packages/steps/src/emulator/receiver.test.ts` | the emulator alone |
| RC | `packages/steps/src/emulator/receiver-clock.test.ts` (new) | the emulator alone |
| SC | `packages/engine/src/testing/m4a-store-contract.ts` | memory (`packages/engine`), PostgreSQL (`prisma-m4a-store.test.ts`) |
| OC | `packages/engine/src/testing/m4a-orchestration-contract.ts` | memory (`packages/engine`), PostgreSQL (`prisma-m4a-orchestration.test.ts`) |
| PS | `apps/api/src/m4a/prisma-m4a-store.test.ts` | PostgreSQL, two connections |
| PO | `apps/api/src/m4a/prisma-m4a-orchestration.test.ts` | PostgreSQL, two connections |
| EX | `apps/api/src/m4a/m4a-executor.test.ts` | memory and PostgreSQL, one store per backend |
| CP | `apps/api/src/m4a/m4a-commands-pg.test.ts` | PostgreSQL, HTTP |
| AC | `apps/api/src/m4a/m4a-acceptance.test.ts` (new) | memory and PostgreSQL, two stores on two connections, two processes |
| AH | `apps/api/src/m4a/m4a-acceptance-http.test.ts` (new) | PostgreSQL, HTTP routes with a signed-in owner |

On memory, AC's two "connections" are two stores over one `MemoryEngineDatabase`; on PostgreSQL they are two actors
of the disposable database. A race that needs two transactions side by side is skipped on a one-connection test
database, as in the other files.

## Trace of the obligations

### Acceptance, first paragraph

| Obligation | Held by |
| --- | --- |
| Idempotent requests | SC "records a request once and replays it"; CP "asks for a run once per key: 201"; R "does a duplicated delivery once and answers every copy with the recorded result" |
| Two competing workers | SC "gives the claim to exactly one of many claimers"; PS "gives a send to one of several workers that claim it at the same moment"; PO "hands an approved run to one of two M4a executors"; AC "hands one approved run to one of two workers on two connections": A's claim is paused before its commit, holding the lock of the run (checked on A's backend over PostgreSQL); B asks meanwhile and gets nothing (over PostgreSQL it answers while A still holds the lock, in memory it waits its turn), and after A's commit the run is A's and the receiver is asked once |
| Audit failure | SC "writes nothing when the strict audit fails"; OC "rolls the whole request back when its audit fails, or a fault comes before the commit" (request and revocation); PO "commits no cancel on an audit number that names no event it wrote"; AC, end to end on two connections: "writes nothing when the strict audit of an approval is down on the other connection, and sends once it is back", and "keeps the stored result when the strict audit of the settlement is down after the slot changed: the next owner settles it without sending again" |
| Unknown commit acknowledgement | SC "reports a reservation whose acknowledgement was lost as unknown"; OC "keeps a commit whose answer was lost, and the repeat finds it"; PO "keeps the installation held when the client failed after the transaction asked for its COMMIT", "is known when it committed or failed before its COMMIT was asked for"; EX three cases of a lost acknowledgement (send record, settlement, reservation). In AC the memory store reports a failed strict audit as a write whose end it cannot vouch for, and the settlement case above holds that it is given up and settled by the next owner; a lost acknowledgement of a commit on two connections is component-only (EX, PO) |
| Retained guard across cancel, restart and lease takeover | SC "keeps a lost guard and the original outcome: no retry, no cancel, no restart releases it"; EX "keeps a cancel asked once a send was possible: the takeover settles lost, never cancelled" (its first owner stops before the receiver); AC "keeps a lost answer lost across a restart"; AC "keeps lost with the guard held when the receiver died between the change of the slot and its terminal record, its owner died before recording, and a cancel came: never sent again, never cancelled" (the emulator's own crash point `after_effect`: its journal reads `delivered`, `admission_recorded`, `effect_applied`, `crashed` with no terminal record and no reply, its ledger keeps the admission, the marker is in the slot; the sender's record never lands, the first process ends, a cancel is asked on the other connection, and the takeover on it, with the receiver still dead, settles `lost` with its uncertainty and asks it nothing; once the receiver starts again it quarantines the admission, and no later turn sends: one delivery, one change) |

### At the receiver

| Obligation | Held by |
| --- | --- |
| Duplicate | R "does a duplicated delivery once", "answers a changed delivery of a known attempt as unknown" |
| Stale revision | R "refuses for every revision of the authority that changed since the plan", "never goes back to an old revision" |
| Revocation races | R "refuses after a revocation that took its place in the order first", "keeps an admission that came first", "orders a revocation that arrives during an admission after it"; EX three revocation-order cases; PO "orders a revocation's acknowledgement and the admission its winner records"; AC "is decided by the receiver order" (a revocation the store has not seen) |
| Exact deadline | R "refuses exactly at the end of the approval and admits a millisecond before", "refuses exactly at the end of the window and at the expiry of the evidence" (create, exact clock); RC, for a create and for a remove, at each of the four boundaries, on an exact clock and on both skewed clocks of its table: the instant at which the receiver's reading less (start) or plus (ends) its bound reaches the boundary, one millisecond before it and one after (the start admits from that instant, every end refuses from it), with the slot checked each time |
| Delayed first delivery | R "refuses a first delivery that arrives after the deadline", "admits a delayed first delivery once if it is still in time" |
| Pause after the last clock/authority check | R "refuses on time even when the receiver stalls between its check and its record", "lets a living writer that stalls after its admission finish once"; RC and AC stall cases where the bound passes during the stall |
| Old create after undo | R "creates nothing from a copy of the create that was still queued when the undo was done"; AC the whole-chain case replays the recorded create after the rollback |
| Corrupt or remove the ledger | R "admits nothing without its ledger", "refuses when the ledger cannot be made durable", "never makes a ledger usable again once it was lost", "puts back only a ledger that really was" |
| Crash on both sides of each durable boundary | R "sends nothing when the sender dies before the send", "aborts the operation in hand when it dies during it"; EX "stopped while the receiver answers", "stopped after the claim of the send and before the receiver", "takes no step output for a send", "takes no checkpoint for a send"; AC "settles after a restart on the other connection from the result the first process stored, sending once"; AC the owner that died after the effect before its record landed (above) |
| No second mutation; uncertainty stays visible | every AC and AH case counts the receiver's changes (`emulator.mutations()`) and, apart from them, what was sent: calls of `dispatchCreate`, `dispatchRemove` and `observe` where the case may wrap the port, and otherwise the deliveries the receiver's journal records as it takes them plus those still waiting in the transport (a refused send counts as sent and changes nothing). A case that revokes uses the emulator's own frozen port, because a wrapped copy is no trusted revoker (its revocation stays pending, `receiver_unavailable`). AH reads a lost attempt over `GET /runs/{id}` with its uncertainty and held guard |

### Mandatory negative tests

| Test | Held by |
| --- | --- |
| Two approvals | R "does not let one approval admit two attempts"; SC "reserves an approval once"; PS "reserves one approval once when two workers reserve it at the same moment"; PO "lets one of two approvals with different keys decide" |
| Revocation against consumption | SC "orders a revocation against the reservation and the admission"; OC "settles nothing on an admission at or after the place of a revocation the store took first"; EX, PO and AC as under revocation races; AH revokes over `POST /runs/{id}/decisions` before the send |
| Audit failure | as above |
| A break before and after a possible commit | SC "writes nothing when a write breaks before its commit"; OC "keeps a commit whose answer was lost"; PO the two COMMIT cases above; AC a record of the receiver's answer that never lands after the slot changed (the owner that died, above). **Gap:** the loss is injected above the driver; no test cuts the connection while PostgreSQL answers a `COMMIT` |
| Takeover after the intent and after the effect | OC "settles after a takeover only as lost unless the winner recorded the answer", "settles a success after a takeover on the answer the winner recorded"; EX "never begins again a send step an earlier holder began without a claim"; AC the restart-and-recovery cases, the settlement with the audit down and the owner that died after the effect |
| Cancel between them | PO "orders a cancel and a reservation", "orders a cancel and the send"; SC "never ends a dispatched attempt as cancelled before send"; EX the pending-cancel case (before the receiver); AC the cancel asked after the slot changed (the owner that died, above) |
| A pause before and after the admission point | R and RC stall cases; AC the clock-path cases with a stall |
| Exactly the deadline | R and RC as above |
| An old apply after undo | R as above; AC whole chain |
| A foreign or pre-existing marker | R "refuses a create on any entry it did not make", "does not remove a marker that replaced the one it made", "creates nothing over an entry that appeared while an admitted writer stalled" |
| A failed check after remove | R "sees a check that fails after the remove"; SC "keeps the guard of a partial rollback that leaves it open"; OC "settles a partial rollback only on the newest current look it names"; AC (new) "ends a rollback whose check after the remove fails as rollback_partial, never rolled_back" through the executor |
| A cancel pending when the outcome becomes `lost` | EX "keeps a cancel asked once a send was possible: the takeover settles lost, never cancelled"; OC "ends a run cancelled only for a cancel it keeps"; AC, end to end on two connections with the receiver dead between the effect and its terminal record: the owner that died (above) |
| Release of a lost guard without bound evidence | SC "releases a lost guard only on bound, fresh evidence of no effect"; OC "records no evidence that is not exactly this attempt's", "refuses earlier evidence once a later look no longer supports it"; EX "proves nothing of a lost send that the receiver admitted later"; CP "refuses before evidence writing nothing, then releases the guard on prepared evidence"; AH (new) the lost run read over HTTP before and after its resolution, with its history kept and the slot then used once by a new run |
| A restored database that still says `enabled` | On the receiver side only: R "tells a restored ledger", "refuses while disarmed, also after a restart", "keeps a restored ledger restored when a revocation that waited is written after the restore". **Gap:** a restore of the control plane's database is not detected (ADR 0056 deferred); the real writer stays disabled |

### Slice 7 obligation (receiver's own clock)

RC holds it as a matrix: create and remove; window start, window end, end of the approval and expiry of the evidence;
the receiver's clock ahead and behind; a refusal where only the bound makes the difference, and an admission where
the operation is in time on every reading the bound allows. Each admission is checked to be recorded with its place
in the receiver order before the effect and before the answer, and the physical slot is checked before and after it
(a create finds it empty and leaves this attempt's marker; a remove finds its source's marker and leaves it empty). A
second matrix takes every boundary at the millisecond for a create and for a remove, as under "Exact deadline". The
first matrix's own instants are minutes from the boundary, not milliseconds. AC carries the same boundaries through the whole path
(the control plane's own checks pass and the receiver alone refuses), and AH shows one such refusal over HTTP as a
definite rejection with no admission.

### On the disposable host (not covered)

Refusal of foreign entries, a successful apply and undo, a fresh observation and restore disarm on a real lab target
are not proven: no host was contacted. They remain for the live Verify and Adopt step of M4.

## Mutations

Each rule was removed from the built code (`dist`) one at a time; the new files RC and AC were run on memory; the
file was restored byte for byte. A mutation is killed when at least one test fails. The counts are of the run after
the first review (RC 56 tests, AC 21).

| Mutation | Failing tests | Killed by |
| --- | --- | --- |
| M1 the policy ignores the clock bound | 40 | RC, AC clock path |
| M2 the receiver decides on true time, not its own clock | 34 | RC, AC clock path |
| M3 the admission is not written to the ledger before the effect | 18 | RC |
| M4 the receiver ignores revocations in its own order | 1 | AC revocation the store has not seen |
| M5 a known attempt is admitted again instead of answered from the ledger | 17 | RC, AC old create after the undo |
| M6 a takeover sends again instead of settling from the stored result | 3 | AC restart, settlement with the audit down, owner died after the effect |
| M7 a run held under a live lease can be claimed by another worker (both copies of the rule) | 1 | AC two workers: B claims after A's commit |
| M8 a run waiting for a person after a lost attempt is work for a worker (both copies) | 2 | AC lost across a restart, owner died after the effect |
| M9 a remove whose look leaves a postcondition open is settled as `rolled_back` | 1 | AC partial rollback |
| M10 a remove leaves the physical slot as it was, still logging its change | 22 | RC slot assertions of every admitted remove (the journal and the count alone pass) |
| M11 a create writes a marker that names another attempt, still logging its change | 57 | RC slot assertions, AC |
| M12 the writes of the memory stores over one database do not wait their turn | 1 | AC two workers: B answers while A holds |
| M13 a strict audit that is down does not fail the write (memory) | 2 | AC approval and settlement with the audit down |
| M14 the reservation ignores a revocation (its two checks) | 1 | AC revocation in effect before the send (no attempt): the claim of the send still refuses |
| M15 as M14, and the claim of the send and the executor's read ignore it too | 1 | AC revocation in effect before the send: one delivery reaches the receiver, which refuses it and changes nothing; the outcome `failed` still holds, and the first assertion to fail is the count of sends (`delivered: 1`). The mutation also lets the reservation through, so the check that no attempt exists, after the count, would fail too; it is not reached |

All fifteen were killed. The PostgreSQL and HTTP cases were not run under mutation: the HTTP assertions of the
sends (finding of the review: a send counted apart from a change) have the same form as AC's, which M15 exercises.

## Run numbers

AC uses the run numbers `4 * M4A_SHARED_RUNS + n` (`n` below `0x800`), above those of every other M4a file that
shares the database, and a test holds that. AH lets the server generate its run IDs and numbers its idempotency keys
from `4 * M4A_SHARED_RUNS + 0x800` to `+ 0xfff`, the upper half of the same range.

Distinct run IDs do not keep the slot apart: the lock of a physical slot is named by its target epoch and slot, and
advisory locks are shared by the whole database. AC's installation has the target epoch 71 and AH's 72; no other test
file uses either. The barriers of `prisma-m4a-orchestration.test.ts` wait for one connection (an actor with a pool of
one, by its backend PID) and, for an advisory lock, for that very lock, so a waiter from another file on the same
database cannot release them. AC's own barrier checks, on the paused transaction's backend, that it holds the lock of
that very run. Every wait for a gate or a pause is bounded to 10 s and raced with the operation it waits for: an
operation that ends or fails before it reaches its gate (a transaction timeout, say) fails the test at once with that
cause, and AC releases its gate in a `finally`, so a failed test leaves no write paused.
