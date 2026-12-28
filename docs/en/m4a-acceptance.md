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
| Two competing workers | SC "gives the claim to exactly one of many claimers"; PS "gives a send to one of several workers that claim it at the same moment"; PO "hands an approved run to one of two M4a executors"; AC "hands one approved run to one of two workers on two connections, and the receiver is asked once" |
| Audit failure | SC "writes nothing when the strict audit fails"; OC "rolls the whole request back when its audit fails, or a fault comes before the commit" (request and revocation); PO "commits no cancel on an audit number that names no event it wrote" |
| Unknown commit acknowledgement | SC "reports a reservation whose acknowledgement was lost as unknown"; OC "keeps a commit whose answer was lost, and the repeat finds it"; PO "keeps the installation held when the client failed after the transaction asked for its COMMIT", "is known when it committed or failed before its COMMIT was asked for"; EX three cases of a lost acknowledgement (send record, settlement, reservation) |
| Retained guard across cancel, restart and lease takeover | SC "keeps a lost guard and the original outcome: no retry, no cancel, no restart releases it"; EX "keeps a cancel asked once a send was possible: the takeover settles lost, never cancelled"; AC "keeps a lost answer lost across a restart: the next process sends nothing, the guard stays held" |

### At the receiver

| Obligation | Held by |
| --- | --- |
| Duplicate | R "does a duplicated delivery once", "answers a changed delivery of a known attempt as unknown" |
| Stale revision | R "refuses for every revision of the authority that changed since the plan", "never goes back to an old revision" |
| Revocation races | R "refuses after a revocation that took its place in the order first", "keeps an admission that came first", "orders a revocation that arrives during an admission after it"; EX three revocation-order cases; PO "orders a revocation's acknowledgement and the admission its winner records"; AC "is decided by the receiver order" (a revocation the store has not seen) |
| Exact deadline | R "refuses exactly at the end of the approval and admits a millisecond before", "refuses exactly at the end of the window and at the expiry of the evidence"; RC every boundary at the exact millisecond |
| Delayed first delivery | R "refuses a first delivery that arrives after the deadline", "admits a delayed first delivery once if it is still in time" |
| Pause after the last clock/authority check | R "refuses on time even when the receiver stalls between its check and its record", "lets a living writer that stalls after its admission finish once"; RC and AC stall cases where the bound passes during the stall |
| Old create after undo | R "creates nothing from a copy of the create that was still queued when the undo was done"; AC the whole-chain case replays the recorded create after the rollback |
| Corrupt or remove the ledger | R "admits nothing without its ledger", "refuses when the ledger cannot be made durable", "never makes a ledger usable again once it was lost", "puts back only a ledger that really was" |
| Crash on both sides of each durable boundary | R "sends nothing when the sender dies before the send", "aborts the operation in hand when it dies during it"; EX "stopped while the receiver answers", "stopped after the claim of the send and before the receiver", "takes no step output for a send", "takes no checkpoint for a send"; AC "settles after a restart on the other connection from the result the first process stored, sending once" |
| No second mutation; uncertainty stays visible | every AC and AH case counts the receiver's changes (`emulator.mutations()`); AH reads a lost attempt over `GET /runs/{id}` with its uncertainty and held guard |

### Mandatory negative tests

| Test | Held by |
| --- | --- |
| Two approvals | R "does not let one approval admit two attempts"; SC "reserves an approval once"; PS "reserves one approval once when two workers reserve it at the same moment"; PO "lets one of two approvals with different keys decide" |
| Revocation against consumption | SC "orders a revocation against the reservation and the admission"; OC "settles nothing on an admission at or after the place of a revocation the store took first"; EX, PO and AC as under revocation races; AH revokes over `POST /runs/{id}/decisions` before the send |
| Audit failure | as above |
| A break before and after a possible commit | SC "writes nothing when a write breaks before its commit"; OC "keeps a commit whose answer was lost"; PO the two COMMIT cases above. **Gap:** the loss is injected above the driver; no test cuts the connection while PostgreSQL answers a `COMMIT` |
| Takeover after the intent and after the effect | OC "settles after a takeover only as lost unless the winner recorded the answer", "settles a success after a takeover on the answer the winner recorded"; EX "never begins again a send step an earlier holder began without a claim"; AC the restart-and-recovery cases |
| Cancel between them | PO "orders a cancel and a reservation", "orders a cancel and the send"; SC "never ends a dispatched attempt as cancelled before send"; EX the pending-cancel case |
| A pause before and after the admission point | R and RC stall cases; AC the clock-path cases with a stall |
| Exactly the deadline | R and RC as above |
| An old apply after undo | R as above; AC whole chain |
| A foreign or pre-existing marker | R "refuses a create on any entry it did not make", "does not remove a marker that replaced the one it made", "creates nothing over an entry that appeared while an admitted writer stalled" |
| A failed check after remove | R "sees a check that fails after the remove"; SC "keeps the guard of a partial rollback that leaves it open"; OC "settles a partial rollback only on the newest current look it names"; AC (new) "ends a rollback whose check after the remove fails as rollback_partial, never rolled_back" through the executor |
| A cancel pending when the outcome becomes `lost` | EX "keeps a cancel asked once a send was possible: the takeover settles lost, never cancelled"; OC "ends a run cancelled only for a cancel it keeps" |
| Release of a lost guard without bound evidence | SC "releases a lost guard only on bound, fresh evidence of no effect"; OC "records no evidence that is not exactly this attempt's", "refuses earlier evidence once a later look no longer supports it"; EX "proves nothing of a lost send that the receiver admitted later"; CP "refuses before evidence writing nothing, then releases the guard on prepared evidence"; AH (new) the lost run read over HTTP before and after its resolution, with its history kept and the slot then used once by a new run |
| A restored database that still says `enabled` | On the receiver side only: R "tells a restored ledger", "refuses while disarmed, also after a restart", "keeps a restored ledger restored when a revocation that waited is written after the restore". **Gap:** a restore of the control plane's database is not detected (ADR 0056 deferred); the real writer stays disabled |

### Slice 7 obligation (receiver's own clock)

RC holds it as a matrix: create and remove; window start, window end, end of the approval and expiry of the evidence;
the receiver's clock ahead and behind; a refusal where only the bound makes the difference, and an admission where
the operation is in time on every reading the bound allows. Each admission is checked to be recorded with its place
in the receiver order before the effect and before the answer. AC carries the same boundaries through the whole path
(the control plane's own checks pass and the receiver alone refuses), and AH shows one such refusal over HTTP as a
definite rejection with no admission.

### On the disposable host (not covered)

Refusal of foreign entries, a successful apply and undo, a fresh observation and restore disarm on a real lab target
are not proven: no host was contacted. They remain for the live Verify and Adopt step of M4.

## Mutations

Each rule was removed from the built code (`dist`) one at a time; the new files RC and AC were run on memory; the
file was restored byte for byte. A mutation is killed when at least one test fails.

| Mutation | Failing tests |
| --- | --- |
| M1 the policy ignores the clock bound | 24 |
| M2 the receiver decides on true time, not its own clock | 18 |
| M3 the admission is not written to the ledger before the effect | 18 |
| M4 the receiver ignores revocations in its own order | 1 |
| M5 a known attempt is admitted again instead of answered from the ledger | 17 |
| M6 a takeover sends again instead of settling from the stored result | 1 |
| M7 a run held under a live lease can be claimed by another worker (both copies of the rule) | 1 |
| M8 a run waiting for a person after a lost attempt is work for a worker (both copies) | 1 |
| M9 a remove whose look leaves a postcondition open is settled as `rolled_back` | 1 |

All nine were killed. The PostgreSQL and HTTP cases were not run under mutation.

## Run numbers

AC uses the run numbers `4 * M4A_SHARED_RUNS + n` (`n` below `0x800`), above those of every other M4a file that
shares the database, and a test holds that. AH lets the server generate its run IDs and numbers its idempotency keys
from `4 * M4A_SHARED_RUNS + 0x800` to `+ 0xfff`, the upper half of the same range.
