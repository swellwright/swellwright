# ADR 0055: Immutable copy-intent records

Status: accepted and implemented for the internal store; not connected to any product path. The PostgreSQL 17 schema
check and populated-predecessor upgrade passed in PR #124 (see Verification).

## Context

ADR 0054 requires a durable record of an intended write, bound to what it was admitted against, before anything that
could write is sent, and requires that nothing releases it while the effect is unknown. `ServerArtifact` cannot serve
that purpose: it is the projection of a copy that is confirmed, it is written after the effect, and a missing row does
not prove a missing copy. `ResourceLock` expires and its lifetime follows mutable rows. This ADR records the storage
decision for the first slice of that record. It does not connect it to `DistributionService`, a job, a route or an E4
step, and it does not change what push, verify or remove do.

## Decision

Three tables, created by one migration, hold the record. All are append-only for the runtime login (`SELECT`, `INSERT`;
no `UPDATE`, `DELETE` or `TRUNCATE`) and none is backfilled.

- `artifact_copy_attempts` (the parent): one row per intended copy. Its primary key is the attempt ID, which **the caller
  chooses before the first call** and keeps with the action ID (unique), so a process that knows only those two can
  read the original back after the writer is gone. It holds the server and the SSH destination revision, the scope
  (`destination`), the expected numeric user, for a user copy the access entry and its binding revision, the artifact
  name, version, file, mode, size and SHA-256, the canonical namespace, the two constant roles (`final`, `witness`, held
  by a CHECK) and **the two entry keys the attempt was made with**. No state, no expiry, no release; a logical slot
  (server, name, version, unique) belongs to its attempt for as long as the row exists. No foreign key to the server,
  the access entry or the user, so deleting any of them frees nothing. CHECKs name every NULL branch explicitly (a CHECK
  passes on an unknown result), fix the version shape and require two different, non-empty keys.
- `artifact_copy_holds`: the two physical entries, `final` and `witness` (primary key attempt and role). `(namespace,
  entry_key)` is **the one registry of physical keys**: unique across both roles and all attempts, so a key is held by
  exactly one attempt in exactly one role.
- `artifact_copy_receipts`: one row per attempt, naming the audit event of the reservation by its exact sequence number
  (unique) and the digest of the full original binding.

**The invariant is the database's, not the writer's.** The attempt has three foreign keys that are `DEFERRABLE INITIALLY
DEFERRED`: one to its exact final entry (`id`, `final_role`, `namespace`, `final_key` → the hold with that attempt, role,
namespace and key), one the same for the witness entry (a unique index covers exactly those four columns on the holds), and
one to its receipt. A parent therefore cannot be committed unless, at that commit, both exact entries and its receipt exist.
The roles are constant columns so the key names the role too: an entry of the right key in the wrong role, an entry of
another key, or an entry that another attempt holds does not satisfy it. The writer inserts the parent first and the
entries, the audit event and the receipt after it, in one transaction; nothing in the application is what stops a
parent-only, wrong-role or wrong-key row from committing, whoever writes it. Deleting any row of a record is refused by
the restricting foreign keys (the immediate ones from entries and receipts to the attempt, and the reverse ones). A
privileged role that drops these constraints (an administrator, the schema owner) is outside what the records protect.

**The audit binding is by exact number and full digest.** The store appends the event through the same trusted append
path as every other event (`AuditService.recordSequenced` returns the sequence number the event got under the chain's
lock; `record` is unchanged) and writes the receipt with that number. The event's details carry a canonical, versioned
digest (`v1:` and a SHA-256) of the full binding: both IDs, the server, the revisions, the scope, the expected user, the
access entry, the artifact, version, file, mode, size and whole SHA-256, the namespace and both keys, in one fixed order
and one spelling of the UUIDs. Recovery reads, in one `REPEATABLE READ` snapshot, the attempt, both entries, the receipt
and the event by its primary key, and accepts the record as the original only if the entries are exactly the attempt's
keys, its binding has the shape the store writes, the receipt's digest is the digest of that record, and the event is of
the right action, outcome, server and actor with exactly the expected details (digest included). There is no search of
the chain. This is evidence against mistakes and other writers; it is **not proof against code that can write as the
runtime SQL principal or as an administrator**: such a writer can append a matching event and receipt as well. Nothing
here is remote authority, and the store stays disconnected from every caller.

The store writes under an explicit `READ COMMITTED` (the read for recovery is `REPEATABLE READ`), so a writer that waits
for the servers lock a destination change holds sees the latest committed revision afterwards, not a snapshot it
inherited; a replay of an already written intent never applies the present revision, and it wins over a baseline refusal
that arose because the original committed meanwhile.

**Durability.** The write transaction requires `current_setting('fsync')` to be `on` on the very connection it uses and
refuses with `durability_unproven` before writing anything otherwise, and it sets `synchronous_commit` to `on` locally
whatever the session inherited. A successful commit therefore means the commit record is on stable storage of this server
(local WAL). Nothing is claimed about a standby: after a failover to an asynchronous replica the record can be lost. The
check is scoped to the reserve connection; the readiness probe and the coordinator do not require `fsync`, because
that would refuse every development and test cluster for a property only a writer of these records needs.

**Lost confirmation of the commit.** An error whose outcome cannot be told (a transport error, an error at COMMIT, a lost
reply) is `outcome_unknown`: the store neither retries nor rereads by itself. The caller recovers by the attempt ID it
kept; a fresh process then finds the committed original or nothing, and writes nothing either way. A hook that fails
after the commit models a lost reply to the client only; a cut between sending COMMIT and receiving its answer on the wire
is not exercised by the tests that can run without a controllable network.

The migration follows the structural catalog rules of ADR 0052: the coordinator recognizes the new layout exactly
(columns, defaults, CHECK expressions, keys, every unique index, every foreign key with its referenced columns, its
actions and its deferrability) and still admits each previously supported populated layout (through `20261126140000`,
`20261128140000` and `20261129160000`), in which none of the tables exists. The **runtime login attests the same catalog
itself**, read-only, in its readiness probe: history, inventory and grants can all look right while a wall of these records
has been dropped, and such a database is refused.

## Verification

### Initial embedded and synthetic checks

The initial checks used embedded PostgreSQL 17.5 (PGlite, single connection) and synthetic fakes. They covered the
invariant (parent-only, wrong role, wrong key, missing receipt, cross-role claim, restricted deletes), recovery and the
audit binding (a mutation of every bound field, decoy events), `READ COMMITTED` and `synchronous_commit` of the
transaction, refusal before any write when `fsync` is reported off, the lost-reply contract, and the catalog (one
catalog change at a time). That run did not exercise cases requiring several PostgreSQL backends or
a restricted login (concurrent writers, a waiting writer that must see the latest revision, process deaths at an
observed barrier, the runtime's readiness refusal), the populated-predecessor upgrade with the pinned Prisma engine,
a server started with `fsync=off`, or `db:schema:check`.

### PostgreSQL 17 CI for PR #124

[PR #124](https://github.com/swellwright/swellwright/pull/124) passed all 14 checks on head
`1b0b9e7124cfd77683c8ff034f5897b4a623148a` and landed as squash commit
[`7462a2d`](https://github.com/swellwright/swellwright/commit/7462a2d732f1535fa7986e307bd9dd7cc230f0b6).
The [build job](https://github.com/swellwright/swellwright/actions/runs/46717580269/job/142893799237) recorded:

- `db:schema:check` passed with the pinned Prisma engine and reported `No difference detected.` Prisma cannot express
  `DEFERRABLE`; the migration adds deferral to the three reverse relations, and runtime attestation remains responsible
  for checking it.
- The populated-predecessor migration test passed. This does not establish that every admitted predecessor layout was
  exercised.
- Separate tests passed for a real writer process killed before commit and for one killed after commit but before the
  application returned a response.

The second process-death test did not interrupt the PostgreSQL connection between sending `COMMIT` and receiving its
acknowledgment. That wire-level case and refusal on a native PostgreSQL server started with `fsync=off` remain
unverified. A bound SFTP adapter and integration with product callers remain open.

## Consequences

- This record does not protect the existing push and remove: they do not consult it, and the confirmed-copy row is still
  written after the effect. Connecting a caller needs, separately, the source of the physical keys, the current admission
  of the action and the conditions on the target (ADR 0054, E4).
- Rolling an older writer back after the tables exist would ignore the held entries; that needs its own gate before any
  caller depends on them.
- There is no way for the application to free a held entry. Resolving an attempt (a confirmed outcome, a verified absence)
  is a later migration and a later decision, not an `UPDATE` of these rows.
- The caller must keep the attempt ID with the action. With only the action, a retry under a new ID is refused as a
  different binding (it cannot find the original ID); deriving the ID from the action is a possible caller convention.
- Adding an audit action extends the OpenAPI enum of audit actions by `artifact.copy.reserved`.
