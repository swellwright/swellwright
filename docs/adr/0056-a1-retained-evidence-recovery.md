# ADR 0056: Recover historical evidence for a retained SSH attempt

Status: proposed (2026-12-02). This proposal authorizes no migration, caller integration or host operation.

## Context and evidence

[ADR 0053](0053-retained-fixed-read-on-a-lab-host.md) and [PR #126](https://github.com/swellwright/swellwright/pull/126)
record S0: an internal, fixed `/etc/os-release` read. Its
[integration test](../../packages/ssh/src/retained-os-read.integration.test.ts) exercised pinned root/password reconnect,
keeper exit and an empty tombstone on one disposable Ubuntu 24.04 host. In the
[S0 implementation](../../packages/ssh/src/retained-os-read.ts), sending `PREPARE` can create the keeper and work
directory before any workload starts. The host supplies the invocation, group, keeper and input identities; the
client checks generation in the verified `PREPARED` projection, not before sending `PREPARE`.

[PR #129](https://github.com/swellwright/swellwright/pull/129) added the
[historical reducer](../../packages/ssh/src/retained-step-recovery.ts) for already verified batches.
[PR #137](https://github.com/swellwright/swellwright/pull/137) exercised
[read-only reopening in a separate process](../../packages/ssh/src/retained-step-recovery.reopen.test.ts) on synthetic
saved evidence, including changed framing. None of these establishes a trusted durable source, product restart,
recovery after keeper death or reboot, or PostgreSQL durability for A1.

[ADR 0054](0054-m4-policy-admission-and-recovery.md) keeps the E4 resource guard separate from the worker lease.
[ADR 0055](0055-immutable-copy-intent-records.md) applies immutable intent to A2 copies. Its PostgreSQL verification
is for the A2 store, not A1 or loss of the database's wire acknowledgment of `COMMIT`.

## Proposed decision

Recover historical facts by a caller-known attempt ID allocated before preparation. Separate immutable intent, the
verified preparation receipt, release admission and historical evidence. The following are proposed boundaries, not
durable admission or recovery capabilities of S0.

1. **Before possible `PREPARE` send:** verify current admission and durably record immutable intent and the E4 hold
   for the exact resource and conflict set. Bind the consuming action, original attempt, independently configured
   destination and host pin, destination and access revisions, scope, expected login and effective UIDs, operation or
   payload digest, and expected boot. Record the prepare-possible boundary before handing off anything that could send
   `PREPARE`. Intent is not proof of send, receipt or effect; do not reconstruct host-assigned context from it.
2. **At verified `PREPARED`:** validate the receipt against the original intent and trusted observer, then record it
   separately and immutably. Check the observed boot against the expected boot and fix the original boot, invocation,
   group, keeper, input and generation identities from that verified projection. Reject a lost, invalid, conflicting
   or unbound receipt as an uncertain prepare effect: where the product records the attempt outcome, record `lost`
   and retain the hold. Without a verified receipt there is no authenticated retained-origin reopen, fallback, repeat,
   or release; a current observation cannot invent the missing original identity.
3. **Before possible workload release:** require an independent, once-only release admission for that exact
   already-prepared identity, not merely the preparation intent or receipt. Consume the release admission and
   durably mark launch possible before handing off anything that could send release. An uncertain handoff or
   acknowledgment retains the hold and records `lost`; it never permits another release. Workload release is
   distinct from releasing the E4 hold.

### Trust boundaries

| Boundary | Required proof and failure behavior |
| --- | --- |
| Admission and effect | Trusted admission independently establishes the target and host pin, current access, permitted action and exact immutable binding. The boundary that can send checks the applicable admission and records the relevant possible-send transition before handing off; a worker lease is not proof of admission or external exclusion. |
| Observer | A narrow observer with independently verified identity and integrity speaks only for the admitted scope and UIDs, original attempt, boot, invocation, group, generation and digest. Verify host-assigned identities through the receipt, not through payload assertions. A host pin identifies the SSH target; a digest identifies bytes. Neither authenticates the observer or proves what it measured. |
| Reader and store | A separately authorized reader opens the original by its known ID and reads immutable intent, verified receipt and authenticated framing under a consistent view with read-only permissions. Never choose the pin or trusted origin from the evidence under review, or fall back to another boot, attempt, credential binding or decoder. Current read credentials cannot amend original admission. |

Fixed, trusted privileged operations are the candidate scope, not arbitrary UID 0 programs. A host-local source
cannot protect its evidence from a payload or administrator that controls the source's trust domain. Hostile root
and arbitrary UID 0 are unsupported absent a separately verified external trust boundary that actually covers
the claims being made. This proposal selects no evidence source or trust deployment.

### Framing, continuity and retention

Keep authenticated provenance and the original ordered batches, framing version, offsets and batch boundaries,
together with an independently verified prefix boundary and known gap positions. No flattening, rechunking, sorting
or filling gaps from new observations. A gap severs partial proof across it. Missing verification is not a verified
empty prefix. On a boundary mismatch, report no trusted facts from that reopen; do not fall back to an older or
purported prefix. That is different from a conflicting batch inside the exact verified boundary: retain only the
historical facts supported by the consistent verified prefix preceding that batch.

Keep `acceptedLength` (records accepted by intake within the independently verified boundary) distinct from
`factsThrough` (the consistent prefix supporting reported history). A later accepted but contradictory batch can leave
`factsThrough` below `acceptedLength`. These are derived cursors, not authority or acknowledgment of dispatch.
An outcome, historical quiescence and historical cleanup are distinct facts and do not by themselves prove absence
of external effects or current authority. No replay, timeout, cancel, expiry or missing record proves no send,
no effect or stop.

Reopen is read-only, even if it leaves no unresolved diagnostic. Only a separate authorized writer under ADR 0054
may append an audited, linked finding; it cannot overwrite the original outcome, including `lost`. New stop,
cleanup, guard release or transfer, and compensation are outside this proposal. After reboot, any verified history
speaks only for the old boot. Absence of the old keeper on the new boot proves neither its outcome nor cleanup.
If retention removes evidence, provenance or framing necessary for a claim, fail closed for that claim. Keep
unresolved admission and the hold separate so evidence expiry cannot free the resource. The pure reducer's
`MAX_PREFIX` of 256 is an input cap, not a durable retention limit. Retention and disposal policy require a
separate operator decision.

### Candidate witness for the first fixed-read S0 trial

For this fixed S0 read only, trust the verified original client as the author of its own historical intake decision.
A separately controlled witness records that decision when intake accepts the batch and retains the expected boundary
independently of archive restoration. It does not independently observe the host. A trusted local controller binds
one verified client instance to the witness through a private, one-use capability. There is no public signing or
import endpoint. These are proposed trial requirements, not existing capabilities or permission to run the trial.

- **Register one round.** Preregister the exact attempt and operation. Bind the host-assigned `PREPARED` identity
  only after existing verification of the preparation receipt. Before admission, the controller sets the byte and
  round caps and a monotonic deadline. Durable registration of the exclusive observation round consumes the
  capability. Start at cursor zero without proof of an empty prefix. No new batch, replay, interruption, a late
  result, a cap violation, or refusal leaves the capability spent. The round cannot resume or renew after process
  death. Resolve uncertainty only by looking up the exact attempt read-only; never retry the read, redispatch, or
  reuse a terminal attempt.
- **Seal one acceptance event.** Preserve the original batch emitted by
  [PR #144](https://github.com/swellwright/swellwright/pull/144). The authenticated event binds the framing
  version, original client, round and verified `PREPARED` identity, previous cursor and accepted boundary,
  and exact ordered records, original batch boundaries and explicit gaps. Record a gap at position zero explicitly
  without fabricating a reducer break at zero. Permit at most one terminal accepted batch. Persist the archive
  durably before atomically advancing the witness conditional on the registered round and previous cursor.
  Acknowledge the seal only after the witness advance is durable. This acknowledgment is not the preparation
  receipt: it follows observation and proves neither pre-effect admission nor authority for a new effect.
- **Reopen independently.** A fresh read-only process obtains the expected boundary from the witness, not the
  untrusted archive. Compare the exact binding, order, version, framing, boundaries and gaps. A missing or
  mismatched archive yields no trusted facts, even if the seal exists. The accepted boundary records intake,
  not historical assessment: derive `factsThrough` only from the consistent prefix within that boundary.
  Retention and disposal are separate policy decisions; loss of evidence never releases the E4 hold.

The one-seal trial passes only with a positive fixed S0 observation and fresh-process reopen, and with refusal
of a switched client or altered or missing framing or gaps. A crash before durable witness advance leaves no seal
to trust; after it, only the exact sealed boundary may be recovered, read-only. A stale-boot record is historical
only. Passing this trial does not prove independent currentness. The witness itself must not be silently rolled
back. A first-seal trial cannot supply two past genuine seals: rejecting a joint rollback of the archive and witness
to an older authentic state requires a separate bounded control. Until independent currentness is demonstrated,
recovery remains blocked even if the one-seal trial passes.

## Alternatives and consequences

- **Keep S0 only.** A volatile trusted keeper serves the fixed read while its identity and continuity can be proved,
  but does not establish sufficient history after keeper death or reboot.
- **Trust runner state, reframe saved records or probe the current host.** Intent is not outcome, reframing can
  change which facts survive a conflict, and a fresh probe is not a witness to the old invocation. None is a fallback.
- **Evaluate a durable collector or authenticated target journal.** Either is a candidate only if it can prove its
  origin and the original binding and framing within the required trust boundary. Neither is selected here.

Unproved history leaves an unresolved attempt and potentially a long-lived hold. It does not manufacture a result
to unblock a resource.

## Implementation order and future gates

First agree source rules and prove them with a real source. Then design and verify separate storage and runtime
ACLs, including migration and durability. Next enforce E4 guarding and prepare/release admission at the effect
boundary. Only then connect the two distinct callers. No stage is accepted or implemented by this record.

Use the pinned migrator and exact catalog and history checks, including checksums. Reject unknown or mixed layouts
before changing the catalog. No fabricated backfill: legacy data without verified origin, scope, UID or framing
gains no evidence, admission or release eligibility. Quiesce incompatible old writers before any cutover.

| Starting state | Required evidence before integration |
| --- | --- |
| Fresh database | Install the exact proposed target layout. Attest schema, restrictive runtime grants and read-only recovery. Installation creates no attempt, evidence or admission. |
| Repeat on exact post-upgrade target layout | Reapply after fresh installation and upgrades without rewriting admission or history, duplicating holds or audit, or changing recovery results. This is not a run against the newest predecessor. |
| Populated `20261126140000_secret_destinations` | Match this exact predecessor and preserve destination/access bindings and legacy history without inferring A1 evidence. |
| Populated `20261128140000_command_launch_attempts` | Preserve legacy launch markers and outcomes. Do not adopt, replay or clean up a possibly sent legacy attempt. |
| Populated `20261129160000_panel_snapshot_equality` | Preserve snapshot observations and older data and markers. Snapshot equality does not prove a retained step. |
| Populated `20261201000000_artifact_copy_attempts` | Preserve the A2 attempt, both exact holds (`final` and `witness`), receipt and matching audit event and chain. Verify A2 recovery and constraints after upgrade and repeat. |

Future caller adoption has two distinct compare-and-set (CAS) boundaries.
[CommandRunner](../../apps/api/src/commands/command-runner.service.ts) must preserve run-then-target ordering against
cancel and bind the exact target and its revisions before any possible dispatch. Ambiguity does not permit a new
target claim to send again. [CheckRunner](../../apps/api/src/baseline/check-runner.service.ts) must bind the actual
selected access entry and revisions to the exact check run after selection and before any dispatch, including remote
probes in the proposed path. Its queued-to-running claim is not that CAS. Once dispatch is possible, do not fall
through to another access entry. Require separate denial, revision drift, competing writer and lost acknowledgment
tests for each runner.

## Unverified acceptance cases

- Prove real observer origin and exact framing. Reject substituted target, scope, UID, attempt, boot, invocation,
  group, generation, digest or observer, and independently test a lost receipt and an uncertain release.
- Test product restart on the same boot, keeper death and reboot independently. Reopen by the known ID and preserve
  original framing; verify no new dispatch or guard release, including when origin or necessary history is missing.
- Verify the matrix on native PostgreSQL with restricted runtime and concurrent connections. Distinguish process
  death before commit, death after commit before the application replies, and loss of the wire acknowledgment of
  `COMMIT`. Recovery by the original ID is read-only, including on an absent record, and cannot infer authority
  from an unknown commit outcome. Verify durability prerequisites independently of synthetic tests.
