# ADR 0054: M4 policy, action admission and recovery

Status: accepted for M4 design; implementation and acceptance tests pending.

## Context and scope

This records the accepted owner decisions on M4 approval, E4 recovery after an
uncertain effect, and the limits of N03/N04 rollback. The enforcement design below
is proposed, not implemented or accepted as an implementation. This ADR does not
authorize production changes, provider-side reinstall, or access to live systems.

[ADR 0048](0048-engine-core.md) supplies the plan hash, ordered locks, worker
lease and fence, recovery and undo contracts. At `9008acc`, the
[lock planner](../../packages/engine/src/locks.ts) allows takeover of an expired
lock and the [PostgreSQL run store](../../apps/api/src/engine/prisma-run-store.ts)
can release run locks on a wait or finish, including when a pending cancel takes
precedence over a wait. Those rules coordinate workers; they do not establish the
fate of an external writer. M4 needs a separate effect guard, not a longer lease.

This specification narrows the [engine design](../en/design/08-engine.md#8-policies-guardrails)
to staged enforcement in named M4 workflows. Read-only observation is the default;
only bounded, typed actions may write. A general editable policy system, bulk
rollout, arbitrary panel writes, and DNS and cert-sync plugins are not part of
this slice. The general owner-editable policy model in the design is deferred:
M4 would ship versioned rules, not an editor or an approval override. This ADR
does not specify new product UX.

## Policy decisions

Evaluate policy for the action and its full resource and impact set, first when
preparing the plan and again before a new effect. Precedence is
`block` > `require-approval` > `warn`. A warning is recorded, not a grant; retain
the applicable reasons even if a stricter verdict wins. `not applicable` means a
rule has no matching M4 operation, not that the operation is allowed. An
unsupported effect is blocked by the action catalogue. Unknown identity, impact,
or missing mandatory evidence must not be interpreted as safe.

| ID | M4 verdict and applicability |
| --- | --- |
| P-001 | `require-approval` for every effecting action, including undo; `block` outside the named write catalogue. Read-only actions still require normal access and destination checks. |
| P-002 | `block` a write without a scoped capture of current state, an actionable rollback or explicitly bounded exclusions, and a declared post-check. A required state that cannot be captured or safely restored blocks admission. |
| P-003 | `block` shared-profile or multi-node inbound writes in M4 lab, regardless of approval. Outside the lab rule, shared writes are outside the M4 catalogue; the future rule is `require-approval` with exact impacted nodes, timing and a window, preferring a dedicated profile or clone. Reading a shared reference for a dedicated clone is not a shared write. |
| P-004 | `block` bulk and fleet-wide restart, reboot or hardening in M4. A supported single-node action remains subject to its own impact checks and approval; a future rollout must start with a canary and bound concurrency. |
| P-005 | `block` SSH hardening without a separately verified fallback login that survives the planned change. Do not remove the initial access path before the fallback works. |
| P-006 | `block` a combined fingerprint and transport change, or one without a recorded before/after and time. No generic transport editor in M4. An explicitly pinned host-key change after reinstall belongs to the destination admission, not a bypass of it. |
| P-007 | `block` unreviewed or unapproved third-party code, extensions or packages. An M4 install may use only the reviewed, pinned inputs and sources allowed by the action; workflow approval does not review a new dependency. |
| P-008 | `warn` when an external recommendation is only community evidence or an assumption; label external claims `measured`, `community`, or `assumption`. Missing classification does not upgrade a claim to evidence, and a warning cannot stand in for a required check. |
| P-009 | `block` node mutation outside the reviewed, versioned artifact and its approved action and digest. An approved external DNS or cert-sync handoff is not permission for ad hoc shell mutations on the node. |
| P-010 | `not applicable`: future, explicit opt-in for chain-exit protection. Protect the service user, require a nonzero `vlessRoute` outside `0x4000`–`0x4FFF`, and forbid Torrent Blocker on the exit. M4 neither manages these changes nor assumes the rule is active. |
| P-011 | `not applicable` to test-object exclusions in bulk: M4 blocks bulk under P-004. Future bulk must exclude marked test objects; this does not prevent a separately admitted single-target lab action under P-016. |
| P-012 | `not applicable`: future, explicit opt-in for a dedicated scenario on a co-located panel/node host, without touching the panel stack. M4 lab uses dedicated targets and does not admit such a host. |
| P-013 | `block` disabling SSH password authentication until a fresh key login has been verified to each affected node. P-005 also applies; a verified password login does not satisfy P-013. |
| P-014 | `require-approval` and an exact-object confirmation phrase where typed undo deletes a node or dedicated profile created by the attempt; `block` if ownership or references do not permit deletion. General node, profile, DNS zone and user deletion is outside M4. Reverting a scoped DNS record is not zone deletion. |
| P-015 | `not applicable`: future, explicit opt-in for changing the external panel address, with node ACLs changed and verified first. M4 does not change it. |
| P-016 | `block` any lab write outside the exact authorized lab set, including implicit side effects. Require `sw-lab` on taggable objects and explicit membership and identity for resources without that tag field; names or tags alone are not proof. Shared-profile writes remain blocked even if tagged. |

Lab mode is an independent boundary, not a risk score or a way to acquire
production authority. Check both existing objects and planned creations,
connections and downstream effects against the authorized lab set. A dedicated
profile must not have non-lab dependants. Missing coverage blocks a lab write.

## Action admission

An operator may prepare and request an action. An owner in an interactive
session approves that specific effect, not a workflow-wide write grant.
A single-owner installation may use a separate, deliberate self-approval,
recorded as such; there is no compulsory two-person rule. High-risk actions
require fresh step-up under [ADR 0017](0017-step-up-authentication.md) and the
explicit confirmation required for the action. Neither a worker nor a retry
may approve an action. Approval cannot override a block, replace fallback
access, or authorize credential delivery; destination checks remain separate
as described in [ADR 0051](0051-explicit-secret-destinations.md).

Keep `PlanHash` as the ADR 0048 plan identity. Bind each decision to a separate,
versioned, canonical action admission envelope:

- Run, action kind and stable action ID, action/plan revision, and `PlanHash`;
  distinguish apply, undo and any effecting recovery action.
- Workflow, policy and artifact versions and applicable content digests,
  including the concrete artifact action and inputs by safe reference.
- Exact resource identities and expected revisions, destination and
  authorization revisions, affected resources, impact, environment and
  window. For creations, bind reserved identity and absence/ownership
  predicates; record the actual resulting identity against the attempt.
- Scoped preimage, coverage, checkpoint and evidence references, with
  freshness bounds, mandatory postconditions and declared exclusions.
  The envelope and audit carry no secret values; a reference is not a grant.

The first dispatch must be admitted at the port's trusted enforcement boundary
once the window opens and **strictly before** the earliest of approval plus 15
minutes, window end and expiry of any mandatory evidence. This boundary is where
the operation first becomes authorized to produce the external effect. If the
downstream service admits the operation after delivery, that is the boundary:
sending bytes or getting a transport acknowledgement does not prove admission
or application. Revalidate policy, revision, live authorization, evidence and
window at that boundary. Changes to the envelope, invalid evidence, expiry or
revocation invalidate unused admission; never replay it against a new revision,
attempt or action.

Each strict-window port must prove that no new effect can be admitted at or
after the deadline, even if an old sender pauses after its last check or a
request is already in flight. The existing [worker's last lease check](../../packages/engine/src/worker.ts)
explicitly does not close the pause-after-check race. Local polling, a database
reservation or a check just before send is not proof of timely enforcement. If
the boundary cannot enforce the deadline, or cannot reject stale or revoked
authority, the action is unavailable; do not relax the window. An operation
already admitted in time may finish within its declared bound and safety
conditions; it cannot independently admit another action. Observation of the
original attempt can continue with currently valid read credentials. See E4
for the separate rules on stopping or compensating an operation.

Persist request creation, a decision or revocation, and its strict audit
record in the same transaction as the corresponding state change. Use stable
idempotency identities: an identical retry returns the recorded outcome;
reuse with different parameters is rejected. Serialize approval, revocation
and the pre-send reservation. Before external send, atomically reserve the
unused approval for the original attempt and record its intent and guard with
strict audit. If that commit or audit fails, do not send. The reservation only
prevents another attempt from claiming the approval: it is not evidence of use
or a grant that survives the deadline. The trusted boundary must enforce
single use and distinguish admission from application. A database transaction
does not make an external request atomic. If admission or delivery is uncertain,
retain the guard until the original attempt can be resolved; do not infer its
outcome from the reservation or transport acknowledgement.

## E4: durable guard and recovery

1. **Bind before possible send.** Under an ordered lock over the exact resource
   and conflict set, persist the consuming action, original attempt identity,
   admitted destination and revision, operation and evidence binding, and durable
   product guard before sending anything that could write. Include aliases or
   shared dependencies that make writes conflict. The worker lease/fence selects
   the worker that can update run state; it is not proof of external exclusion.
   Swellwright's guard must cover all product write paths to the resource. It does
   not fence another client: block if concurrent external writers cannot be
   excluded by a verified control and the port has no usable conditional update.
   A read-before-write is not a conditional update. If the exclusion or
   condition no longer holds, fail closed and do not clobber intervening work.
2. **Retain on uncertainty.** No TTL, lease takeover, wait, restart or cancel
   releases the durable guard. Block conflicting writes, including by a different
   run; independent resources remain available. Observation must reference the
   original attempt and verify its identity, destination, scope and relevant
   artifact or payload digest. A lost acknowledgement, timeout, missing result,
   lease expiry or cancel request is not proof of no effect or stop. No default
   resend, mark-done, or reporting cancellation in place of an unknown result.
3. **Separate armed safety from a new stop or compensation.** If applicable,
   specifically authorize, arm and verify autonomous safety behavior before the
   effect. Bind it to the original attempt, exact target, trigger and time bound;
   only that proven behavior may run under the original admission after the
   dispatch window closes. It is part of the disclosed operation, not authority
   to dispatch another action. If arming itself is a separate external effect,
   it needs its own timely admission. A new external stop or compensation requires its
   own timely admission. A typed stop may target only the original writer under
   the retained guard, without releasing or transferring it first, if the port
   proves that the stop cannot affect unrelated work and can verify its outcome.
   E4 still blocks unrelated writers; there is no generic stop exception for
   unknown targets, and compensation writes require proof of no late writer
   before guard transfer. If safety depends on a later external stop and no
   admissible, proven stop path exists, block before the first effect. If a
   safety or stop outcome is uncertain, retain the guard. A cancel request is not
   proof of stop.
4. **Resolve on evidence.** Distinguish a trusted result bound to the original
   attempt, proof that its writer and any delegated work can no longer mutate,
   and proof that there was no effect. These are not interchangeable: a stopped
   writer may have applied a change; matching observed values alone do not prove
   it stopped or that it never wrote. No-send or no-late-writer evidence must
   account for the originating sender, any transport or queued handoff, and
   remote and delegated work, not just the visible payload. Record fresh,
   resource-specific evidence by safe reference, with independent verification
   for rollback.
   If a disputed case has no sufficient evidence, keep the guard. An interactive
   owner with fresh step-up may record an evidence-based resolution, not waive
   the evidence or rewrite history.
5. **Release or transfer atomically.** Under the same ordered resource lock,
   verify the originating attempt, evidence and current ownership/revision;
   require proof that the original writer cannot make further changes (including
   proof of no send when applicable) and account for any effect already made.
   Commit the outcome, strict audit, and guard release or direct transfer to a
   separately admitted recovery action together. If audit or transfer fails,
   retain the old guard. There is no gap in which a conflicting write may enter.
   An effecting recovery or undo action gets a new attempt and guard binding.
   A known apply and a known undo have separate approvals and immutable attempt
   histories. Preserve the recorded attempt outcome, including `lost`; append
   later resolution and supporting evidence as linked records, never overwrite
   the original outcome. Rollback of a succeeded run creates a linked new
   rollback run; it does not change the source run's success.

| Outcome | Required meaning |
| --- | --- |
| Block before the first effect | Admission or a mandatory precondition failed and no effect could have been sent. This is not a rollback. If send was possible, use the uncertainty path. |
| Lost attempt with guard | Delivery, result or continued ability to write is unknown. Retain the guard and reconcile the original attempt; a cancel request cannot turn this into `cancelled`. |
| `rollback_partial` | The relevant writer is proved stopped or terminal with no further writes possible, but mandatory equivalence is unconfirmed. List failed, skipped or unverifiable postconditions and any remaining guard or recovery obligations; the label does not itself release a guard. |
| `rolled_back` | After proof that no relevant writer can still act, a fresh, independent check, not an undo exit code or an old diff, confirms every mandatory scoped postcondition. Only exclusions declared before approval may be omitted. |

Until there is proof of no late writer, neither terminal rollback result is
available. After that proof, compare the mandatory scoped postconditions; a
later rollback result is not a rewrite of a lost attempt.

## N03/N04 rollback equivalence

The [scenario catalogue](../en/design/03-scenarios.md) describes the target
workflows. Here, “equivalent” means the predeclared observable state on the
specific resources affected by the attempt, not equality of an entire host or
panel. Bind server/provider instance and pinned SSH destination, panel instance
and active authorization revision, exact object identities, and external
record identities. Never decide ownership or equivalence from a name or IP alone.

| Scope | N03: deploy new node | N04: redeploy existing node |
| --- | --- | --- |
| Target identity and baseline | Restore the touched state of the original server from before the first Swellwright effect. Remove only resources proved created by this attempt; do not decommission or wipe the server. | Preserve logical node identity. For same-IP after an external reinstall, the server baseline is the pinned **post-reinstall, pre-Swellwright** state. This does not restore the old OS or promise old-node service/online without a separately verified image and restore path. If old service is a mandatory postcondition and cannot be restored and proved, do not claim full rollback. For new IP or provider, reversal is conditional on retaining the old target and authorized access as described below. Restore the old binding and verify the old target, not only the new target's cleanup. |
| Panel node, profile, inbound and REALITY | Remove attempt-created node, dedicated profile/inbound and bindings only if ownership, current state and references still match. Preserve reference/shared profiles and any unrelated objects; restore only touched fields. | Preserve the existing profile, inbound binding and REALITY identity; verify they were not replaced. Node-to-panel authentication is separate from REALITY: restore or rebind it through an approved secret mechanism and verify it at the intended target. A masked key or a restored node address is not authentication proof. |
| Hosts and squads | Remove only attempt-owned hosts and membership edges; restore any prior touched values. Verify affected host bindings and squad edges independently. | Restore changed host addresses or mappings and any touched squad edges; preserve existing identities and unrelated members. Verify the exact host-to-node/inbound and squad-to-inbound relationships. |
| Metadata, billing and inventory | Remove only attempt-owned records/links and restore pre-existing fields touched by the attempt. Check metadata directly, not through the masked snapshot; verify billing and inventory associations separately. | Restore touched node metadata, provider/billing and inventory fields and links to the old scoped target. Verify against each authoritative source; panel snapshot equality does not cover metadata. |
| Server access, Docker, ACL and publication | Restore scoped config and effective state: SSH/admin/fallback access, files and services changed by the artifact, Docker/container bindings and published ports, firewall/ACL reachability from allowed and denied sources. Remove only attempt-owned additions. | Restore those same scoped states on every touched server against its own baseline; for new IP/provider also prove the preserved old target still authenticates and serves the restored binding where required. Verify configured and effective behavior, not just file text or a container exit status. |
| Manual DNS and cert-sync | Restore the scoped RRsets and cert-sync entry/trust to their recorded preimage, including prior absence. Independently verify DNS and effective certificate/sync behavior. | For an address change, restore the old RRsets and sync target/trust and verify at the restored destination. For same IP, check any changed trust binding against the admitted server identity; never blindly re-trust the destroyed installation's key. If a mandatory previous binding cannot be made effective, report partial. |

For a new IP or provider, retain the old target and a working, currently
authorized means of access at least through the rollback window **and** until the
relevant cutover or rollback and E4 uncertainty are resolved, whichever is later.
This retention obligation does not extend any dispatch window or approval.
Expiry or revocation does not permit disposal of the old target or reuse of
revoked credentials. Keep any required guard, use only currently authorized
access, and obtain fresh authority for any further effects. Retention does not
assume provider spending, renewal, or an infrastructure change; do not offer a
reversible plan if the retention and access capability cannot be agreed and
proved before cutover.

For manual DNS and cert-sync, require an approved, bounded handoff with a
preimage, named responsible actor, window, and recorded forward and inverse
events. Verify both outcomes independently: e.g. authoritative RRsets and,
where required, resolver behavior; cert-sync target identity/trust and the
effective served certificate where affected. An operator's confirmation is not
by itself proof. Do not claim automatic DNS or cert-sync mutation.

[ADR 0043](0043-panel-snapshots-and-diff.md) snapshots are masked audit and
comparison evidence, not secret backups. Do not infer equality from denied or
failed coverage or from a changed masking key for protected values; collect
fresh evidence for mandatory fields outside the projection. Capture only
narrow, approved preimages for actual undo fields, before changing them, and
keep sensitive material out of logs, snapshots and undo payloads. Secret
restoration needs a dedicated authorized source and destination; if mandatory
preimages or safe restoration are unavailable, block before effect. During undo,
recheck exact identity, ownership, references and current values or conditional
revision. Do not overwrite external drift, sweep by tag, or restore a whole
panel. The [installer artifact](0036-node-installer-artifact.md) is the source
for versioned server actions, not proof that a given undo achieved equivalence.

Declare exclusions before approval: installed packages or versions, kernel,
reboot and historical logs can remain if explicitly listed. Exclusions cannot
hide affected access, ACL, publication, scoped configuration or panel bindings.
Never erase historical journals to achieve equivalence.

## Implementation and acceptance gates

Starting from `9008acc`, establish the following before claiming enforcement,
using the [testing design](../en/design/10-testing.md):

- Exercise the same run/approval/guard contract in memory and on real
  PostgreSQL: competing claims and guard acquisition, independent resources,
  wait/cancel/lease takeover, atomic release/transfer with strict audit, and
  external revision conflict or lack of exclusion. Database concurrency is not
  established by the memory store or PGlite.
- Inject faults before commit, after durable intent but before send, after
  possible delivery but before acknowledgement, during recovery and around
  audit commit. Prove no effect can escape without durable intent and audit;
  an ambiguous attempt keeps its guard and no retry duplicates the write.
  Exercise failure of audit itself, rather than treating logs as a substitute.
- Race owner decision, idempotent retry, revocation, revision and expiry
  against dispatch; test all three expiry bounds and the exact deadline,
  self-approval audit, step-up, and block precedence over a valid approval.
  Pause a sender after its final DB check and deliver an in-flight request
  at and after expiry: both must fail admission. A reservation or send ack
  must not count as use; a timely admitted operation may finish only under its
  stated bound. Verify observation can continue without starting a new effect.
- Exercise autonomous safety armed before effect, a typed stop under the
  retained guard, and denial before effect when a required later stop has no
  proven path. Run lost cancel/stop acknowledgement and queued or delegated
  work cases: no rollback result while a late writer is possible, no unrelated
  write bypass, and no rewriting the original outcome on later resolution.
- Test exact-resource undo with changed ownership, unavailable preimage,
  missing coverage, external drift and a writer that cannot be proved stopped.
  Include partial rollback after proven stop, fresh independent verification
  for a full rollback, and a linked rollback run after success.
- Use a disposable root/password VPS after explicit host pin and destination
  admission, a verified separate fallback before SSH hardening, and an isolated
  test panel with a dedicated profile. Exercise N03 and N04 variants, real
  SSH/Docker/ACL behavior, downstream checks and lab refusal for a shared
  profile even with approval. Use provisioned disposable targets to establish
  the same-IP boundary; this ADR does not authorize a reinstall or a
  production run. Verify cleanup of test resources without clearing journals.
- In the new-IP/provider variant, let the rollback window or authorization
  expire while cutover or E4 is unresolved. Verify retention remains required
  without permitting disposal, stale credential reuse or a new dispatch.
  Do not label the plan reversible when retention or authorized access cannot
  be assured.
- Test upgrade from the exact populated predecessor at delivery, including
  migration checksums, ACLs and schema admission under
  [ADR 0052](0052-postgresql-owner-and-runtime-roles.md). Reject unknown histories.
  Do not silently convert legacy pending actions into admissible sends or infer
  that a legacy nonterminal effect is safe. Define a drain or quarantine path.
  An older binary that ignores new guards must not perform writes on the upgraded
  state; prove refusal or a documented quiesced restore procedure. A database
  restore cannot undo external effects and must not discard live uncertainty.

Before implementation review closes, prove the canonical envelope format and
transaction and lock ordering; the exact conflict keys and cross-writer exclusion
or conditional-update guarantees for each port; the evidence lifetime and stop,
result and no-effect proofs on each supported host; the scoped verification and
preimage access rules per workflow; and upgrade/downgrade behavior. If a port
cannot provide its required proof, keep that effect unavailable. None of these
gates has been run as part of this ADR.
