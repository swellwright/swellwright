# packages/steps

Steps of the engine. Today it holds only the steps of the M4a lab action (ADR 0057) and an emulator of its receiver.

- `src/m4a/`: the versioned workflows `lab.marker.apply.v1` and `lab.marker.rollback.v1`, the steps that create and
  remove the marker and observe the slot (`m4aCreateStep`, `m4aRemoveStep`, `m4aObserveStep`, `registerM4a`), the
  canonical admission envelope and its hash, `M4aReceiverPort`, the narrow port to the receiver, and `M4aSenderPort`,
  the port to the store (`reserved`, and the exclusive transitions `claimDispatch` and `abandonDispatch`). A step's
  output keeps what this call did apart from what is known about the attempt, which is final only when the store closed
  the attempt or the receiver answered for this attempt, envelope and effect. The default mode is `disabled`: its
  receiver takes no delivery. There is no mode that reaches a real host.
- `src/emulator/` (`@swellwright/steps/emulator`): an in-memory receiver that keeps the receiver contract of ADR 0057
  (its own clock with a declared bound, a receiver order, revisions that only grow, a ledger whose changes are single
  atomic writes and a sealed write counter, single use, revocation, disarm and re-arm, quarantine after a crash) and
  lets a test inject faults: held, duplicated and lost deliveries and replies, sender and receiver crashes on each side
  of each durable write, a pause before the admission and a pause of a living writer after it, clock skew, a missing,
  unreadable, restored or unwritable ledger, a replaced helper and foreign entries. It counts every change it makes to
  the slot.

Not built yet: the store and orchestration that own run outcomes and guards, routes, screens and a real receiver. The
emulator proves the behaviour of the engine, policy and steps against a receiver that keeps the contract; it proves
nothing about a server, its file system, its clock or a restore.
