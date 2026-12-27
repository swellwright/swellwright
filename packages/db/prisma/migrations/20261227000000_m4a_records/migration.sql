-- The records of M4a: one reversible action on one disposable lab target (ADR 0057, delivery slice 3). Nothing existing
-- is changed and nothing is backfilled. The runtime login gets SELECT and INSERT only (see the runtime ACL), and every
-- table refuses UPDATE, DELETE and TRUNCATE with a trigger, like the audit chain: the history of a request, a decision,
-- an attempt, its outcome and the release of its guard is appended and never rewritten.
--
-- What the database holds, whoever writes (the store checks the same first and says why it refuses):
--   - a decision names exactly the plan and envelope hashes, the window and the evidence expiry of its request, and an
--     approval lasts at most 15 minutes and no longer than either; one decision per run;
--   - an approval is reserved once, for the one attempt its plan was bound to, by a granted decision and strictly before
--     its deadline;
--   - the slot guard: the attempts on one (target epoch, physical slot) form a chain of generations, and an attempt can
--     take the next generation only when the previous one has a release. So at most one attempt holds the slot, and
--     two writers that look at the same time meet at the unique (epoch, slot, generation);
--   - a release exists only for an outcome that releases its guard, or for the resolution of a `lost` attempt; a `lost`
--     outcome, and a partial rollback that keeps the guard, cannot be released by an outcome. An outcome that releases
--     and a resolution cannot commit without their release (deferred foreign keys);
--   - the send of an attempt is claimed or abandoned once, never both (one row per attempt), for the envelope of its
--     request; every outcome names that row, an outcome that needs a send only a claim, a cancel before send only an
--     abandonment;
--   - an outcome is one of those its direction allows, with the fields each outcome requires; a resolution is only for a
--     `lost` outcome, with a step-up, on evidence of the same attempt;
--   - a failure after a claim names the receiver's recorded refusal for the envelope of its request, as its port gave it
--     (and a terminal, accounted one also its observation); after an abandonment only a cancel before send or a definite
--     rejection can follow;
--   - the observations of one physical slot (target epoch, slot of the run), in any run, are numbered in one chain
--     without gaps, so which look at the slot came later is a fact of the database, not of a clock;
--   - an approval is decided under the audit object of its kind (`m4a_approval` or `m4a_rejection`);
--   - a linked rollback names a successful create attempt of the same target epoch and slot; earlier rollback requests stay
--     in the history, and at most one outcome per create records a performed (or partial) removal;
--   - one registry of idempotency keys: a key has exactly one owner, of one kind, for one run and one request digest;
--   - a request names its run row with the workflow key and the plan hash it was planned for;
--   - every record that the ADR requires to be audited names its audit event by sequence number (a foreign key), and a
--     trigger accepts it only when that event names this record as its object (type and ID), succeeded and was written
--     by the same transaction (its xmin is the current top-level transaction: an event written earlier, by another
--     transaction or inside a subtransaction is refused, fail closed); the run events it names exist.
-- What only the store checks (the database cannot see it): the freshness, the causal order and the findings of an
-- observation used as evidence and whether a newer one refutes it, the order of a reservation and an effective
-- revocation, the receiver order of an admission and a revocation, self-approval, the holder, state, lease and fence of
-- the run and the holder of the guard at a claim or an abandonment, whether an earlier rollback can still remove the
-- marker, and that the events named are of the right type.

-- CreateTable
CREATE TABLE "m4a_idempotency_keys" (
    "idempotency_key" UUID NOT NULL,
    "kind" VARCHAR(10) NOT NULL,
    "run_id" UUID NOT NULL,
    "request_digest" VARCHAR(67) NOT NULL,

    CONSTRAINT "m4a_idempotency_keys_pkey" PRIMARY KEY ("idempotency_key")
);

-- CreateTable
CREATE TABLE "m4a_requests" (
    "run_id" UUID NOT NULL,
    "idempotency_key" UUID NOT NULL,
    "key_kind" VARCHAR(10) NOT NULL,
    "request_digest" VARCHAR(67) NOT NULL,
    "direction" VARCHAR(8) NOT NULL,
    "action" VARCHAR(32) NOT NULL,
    "workflow_key" VARCHAR(32) NOT NULL,
    "mode" VARCHAR(16) NOT NULL,
    "plan_hash" VARCHAR(64) NOT NULL,
    "envelope_hash" VARCHAR(64) NOT NULL,
    "approval_id" UUID NOT NULL,
    "attempt_id" UUID NOT NULL,
    "rollback_of_run_id" UUID,
    "rollback_of_attempt_id" UUID,
    "source_outcome" VARCHAR(16),
    "target_alias" VARCHAR(32) NOT NULL,
    "target_epoch" INTEGER NOT NULL,
    "slot" VARCHAR(16) NOT NULL,
    "not_before" TIMESTAMPTZ(3) NOT NULL,
    "not_after" TIMESTAMPTZ(3) NOT NULL,
    "evidence_expires_at" TIMESTAMPTZ(3) NOT NULL,
    "plan" JSONB NOT NULL,
    "requested_by_id" UUID,
    "requested_by_name" VARCHAR(100),
    "requested_at" TIMESTAMPTZ(3) NOT NULL,
    "audit_seq" BIGINT NOT NULL,

    CONSTRAINT "m4a_requests_pkey" PRIMARY KEY ("run_id")
);

-- CreateTable
CREATE TABLE "m4a_decisions" (
    "approval_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "idempotency_key" UUID NOT NULL,
    "key_kind" VARCHAR(10) NOT NULL,
    "request_digest" VARCHAR(67) NOT NULL,
    "decision" VARCHAR(8) NOT NULL,
    "plan_hash" VARCHAR(64) NOT NULL,
    "envelope_hash" VARCHAR(64) NOT NULL,
    "not_after" TIMESTAMPTZ(3) NOT NULL,
    "evidence_expires_at" TIMESTAMPTZ(3) NOT NULL,
    "decided_by_id" UUID NOT NULL,
    "decided_by_name" VARCHAR(100) NOT NULL,
    "self_approval" BOOLEAN NOT NULL,
    "step_up" BOOLEAN NOT NULL,
    "decided_at" TIMESTAMPTZ(3) NOT NULL,
    "valid_until" TIMESTAMPTZ(3),
    "event_seq" INTEGER NOT NULL,
    "audit_seq" BIGINT NOT NULL,

    CONSTRAINT "m4a_decisions_pkey" PRIMARY KEY ("approval_id")
);

-- CreateTable
CREATE TABLE "m4a_revocations" (
    "approval_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "decision" VARCHAR(8) NOT NULL,
    "decided_at" TIMESTAMPTZ(3) NOT NULL,
    "idempotency_key" UUID NOT NULL,
    "key_kind" VARCHAR(10) NOT NULL,
    "request_digest" VARCHAR(67) NOT NULL,
    "requested_by_id" UUID NOT NULL,
    "requested_by_name" VARCHAR(100) NOT NULL,
    "requested_at" TIMESTAMPTZ(3) NOT NULL,
    "event_seq" INTEGER NOT NULL,
    "audit_seq" BIGINT NOT NULL,

    CONSTRAINT "m4a_revocations_pkey" PRIMARY KEY ("approval_id")
);

-- CreateTable
CREATE TABLE "m4a_revocation_effects" (
    "approval_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "receiver_seq" INTEGER NOT NULL,
    "effective_at" TIMESTAMPTZ(3) NOT NULL,
    "recorded_at" TIMESTAMPTZ(3) NOT NULL,
    "event_seq" INTEGER NOT NULL,
    "audit_seq" BIGINT NOT NULL,

    CONSTRAINT "m4a_revocation_effects_pkey" PRIMARY KEY ("approval_id")
);

-- CreateTable
CREATE TABLE "m4a_attempts" (
    "attempt_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "approval_id" UUID NOT NULL,
    "direction" VARCHAR(8) NOT NULL,
    "rollback_of_attempt_id" UUID,
    "target_epoch" INTEGER NOT NULL,
    "slot" VARCHAR(16) NOT NULL,
    "decision" VARCHAR(8) NOT NULL,
    "decided_at" TIMESTAMPTZ(3) NOT NULL,
    "valid_until" TIMESTAMPTZ(3) NOT NULL,
    "generation" INTEGER NOT NULL,
    "previous_generation" INTEGER,
    "reserved_at" TIMESTAMPTZ(3) NOT NULL,
    "reserved_by_id" UUID,
    "reserved_by_name" VARCHAR(100),
    "event_seq" INTEGER NOT NULL,
    "audit_seq" BIGINT NOT NULL,

    CONSTRAINT "m4a_attempts_pkey" PRIMARY KEY ("attempt_id")
);

-- CreateTable
CREATE TABLE "m4a_dispatches" (
    "attempt_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "reserved_at" TIMESTAMPTZ(3) NOT NULL,
    "kind" VARCHAR(10) NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL,
    "envelope_hash" VARCHAR(64) NOT NULL,
    "fence" INTEGER NOT NULL,
    "event_seq" INTEGER,

    CONSTRAINT "m4a_dispatches_pkey" PRIMARY KEY ("attempt_id")
);

-- CreateTable
CREATE TABLE "m4a_observations" (
    "observation_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "attempt_id" UUID,
    "purpose" VARCHAR(16) NOT NULL,
    "observed_at" TIMESTAMPTZ(3) NOT NULL,
    "target_alias" VARCHAR(32) NOT NULL,
    "target_epoch" INTEGER NOT NULL,
    "access_revision" INTEGER NOT NULL,
    "destination_revision" INTEGER NOT NULL,
    "slot_finding" VARCHAR(16) NOT NULL,
    "owner_attempt_id" UUID,
    "unrelated_entries" VARCHAR(16) NOT NULL,
    "no_late_writer" VARCHAR(16) NOT NULL,
    "ledger" VARCHAR(16) NOT NULL,
    "event_seq" INTEGER NOT NULL,
    "slot" VARCHAR(16) NOT NULL,
    "slot_seq" INTEGER NOT NULL,
    "previous_slot_seq" INTEGER,

    CONSTRAINT "m4a_observations_pkey" PRIMARY KEY ("observation_id")
);

-- CreateTable
CREATE TABLE "m4a_evidence" (
    "evidence_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "attempt_id" UUID NOT NULL,
    "observation_id" UUID NOT NULL,
    "sender_accounted" BOOLEAN NOT NULL,
    "queued_delivery_accounted" BOOLEAN NOT NULL,
    "receiver_accounted" BOOLEAN NOT NULL,
    "no_effect_proven" BOOLEAN NOT NULL,
    "no_remaining_writer_proven" BOOLEAN NOT NULL,
    "slot_ownership_confirmed" BOOLEAN NOT NULL,
    "slot_revision_confirmed" BOOLEAN NOT NULL,
    "recorded_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "m4a_evidence_pkey" PRIMARY KEY ("evidence_id")
);

-- CreateTable
CREATE TABLE "m4a_outcomes" (
    "attempt_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "direction" VARCHAR(8) NOT NULL,
    "outcome" VARCHAR(16) NOT NULL,
    "failure" VARCHAR(24),
    "uncertainty" VARCHAR(24),
    "open_slot_absent" BOOLEAN NOT NULL,
    "open_unrelated_entries" BOOLEAN NOT NULL,
    "open_guard_retained" BOOLEAN NOT NULL,
    "dispatch_kind" VARCHAR(10) NOT NULL,
    "dispatch_at" TIMESTAMPTZ(3) NOT NULL,
    "admitted_at" TIMESTAMPTZ(3),
    "admission_receiver_seq" INTEGER,
    "terminal_envelope_hash" VARCHAR(64),
    "terminal_effect" VARCHAR(8),
    "terminal_replayed" BOOLEAN,
    "verified_by_observation_id" UUID,
    "confirmation_envelope_hash" VARCHAR(64),
    "confirmation_receiver_seq" INTEGER,
    "confirmation_refusal" JSONB,
    "confirmation_replayed" BOOLEAN,
    "removal_of_attempt_id" UUID,
    "guard" VARCHAR(8) NOT NULL,
    "release_kind" VARCHAR(10),
    "resolved_at" TIMESTAMPTZ(3) NOT NULL,
    "event_seq" INTEGER NOT NULL,
    "audit_seq" BIGINT NOT NULL,

    CONSTRAINT "m4a_outcomes_pkey" PRIMARY KEY ("attempt_id")
);

-- CreateTable
CREATE TABLE "m4a_resolutions" (
    "attempt_id" UUID NOT NULL,
    "resolution_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "outcome" VARCHAR(16) NOT NULL,
    "evidence_id" UUID NOT NULL,
    "observation_id" UUID NOT NULL,
    "idempotency_key" UUID NOT NULL,
    "key_kind" VARCHAR(10) NOT NULL,
    "request_digest" VARCHAR(67) NOT NULL,
    "resolved_by_id" UUID NOT NULL,
    "resolved_by_name" VARCHAR(100) NOT NULL,
    "step_up" BOOLEAN NOT NULL,
    "release_kind" VARCHAR(10) NOT NULL,
    "resolved_at" TIMESTAMPTZ(3) NOT NULL,
    "event_seq" INTEGER NOT NULL,
    "audit_seq" BIGINT NOT NULL,

    CONSTRAINT "m4a_resolutions_pkey" PRIMARY KEY ("attempt_id")
);

-- CreateTable
CREATE TABLE "m4a_guard_releases" (
    "attempt_id" UUID NOT NULL,
    "target_epoch" INTEGER NOT NULL,
    "slot" VARCHAR(16) NOT NULL,
    "generation" INTEGER NOT NULL,
    "kind" VARCHAR(10) NOT NULL,
    "outcome_guard" VARCHAR(8),
    "resolution_kind" VARCHAR(16),
    "released_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "m4a_guard_releases_pkey" PRIMARY KEY ("attempt_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "m4a_idempotency_keys_owner_key" ON "m4a_idempotency_keys"("idempotency_key", "kind", "run_id", "request_digest");

-- CreateIndex
CREATE UNIQUE INDEX "runs_m4a_binding_key" ON "runs"("id", "workflow_key", "plan_hash");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_requests_idempotency_key_key" ON "m4a_requests"("idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_requests_approval_id_key" ON "m4a_requests"("approval_id");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_requests_attempt_id_key" ON "m4a_requests"("attempt_id");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_requests_audit_seq_key" ON "m4a_requests"("audit_seq");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_requests_source_key" ON "m4a_requests"("run_id", "attempt_id", "target_epoch", "slot");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_requests_attempt_key" ON "m4a_requests"("attempt_id", "run_id", "approval_id", "direction", "target_epoch", "slot");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_requests_rollback_key" ON "m4a_requests"("attempt_id", "rollback_of_attempt_id");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_requests_envelope_key" ON "m4a_requests"("attempt_id", "run_id", "envelope_hash");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_requests_decision_key" ON "m4a_requests"("approval_id", "run_id", "plan_hash", "envelope_hash", "not_after", "evidence_expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_decisions_run_id_key" ON "m4a_decisions"("run_id");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_decisions_idempotency_key_key" ON "m4a_decisions"("idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_decisions_audit_seq_key" ON "m4a_decisions"("audit_seq");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_decisions_revocation_key" ON "m4a_decisions"("approval_id", "run_id", "decision", "decided_at");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_decisions_reservation_key" ON "m4a_decisions"("approval_id", "decision", "decided_at", "valid_until");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_revocations_idempotency_key_key" ON "m4a_revocations"("idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_revocations_audit_seq_key" ON "m4a_revocations"("audit_seq");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_revocations_effect_key" ON "m4a_revocations"("approval_id", "run_id");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_revocation_effects_audit_seq_key" ON "m4a_revocation_effects"("audit_seq");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_attempts_run_id_key" ON "m4a_attempts"("run_id");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_attempts_approval_id_key" ON "m4a_attempts"("approval_id");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_attempts_audit_seq_key" ON "m4a_attempts"("audit_seq");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_attempts_slot_generation_key" ON "m4a_attempts"("target_epoch", "slot", "generation");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_attempts_dispatch_key" ON "m4a_attempts"("attempt_id", "run_id", "reserved_at");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_attempts_outcome_key" ON "m4a_attempts"("attempt_id", "run_id", "direction");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_attempts_release_key" ON "m4a_attempts"("attempt_id", "target_epoch", "slot", "generation");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_attempts_run_key" ON "m4a_attempts"("attempt_id", "run_id");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_dispatches_outcome_key" ON "m4a_dispatches"("attempt_id", "kind", "at");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_requests_slot_key" ON "m4a_requests"("run_id", "slot");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_observations_attempt_key" ON "m4a_observations"("observation_id", "attempt_id");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_observations_slot_seq_key" ON "m4a_observations"("target_epoch", "slot", "slot_seq");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_evidence_resolution_key" ON "m4a_evidence"("evidence_id", "attempt_id", "observation_id");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_outcomes_audit_seq_key" ON "m4a_outcomes"("audit_seq");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_outcomes_outcome_key" ON "m4a_outcomes"("attempt_id", "outcome");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_outcomes_guard_key" ON "m4a_outcomes"("attempt_id", "guard");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_outcomes_removal_of_attempt_id_key" ON "m4a_outcomes"("removal_of_attempt_id");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_resolutions_resolution_id_key" ON "m4a_resolutions"("resolution_id");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_resolutions_evidence_id_key" ON "m4a_resolutions"("evidence_id");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_resolutions_idempotency_key_key" ON "m4a_resolutions"("idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_resolutions_audit_seq_key" ON "m4a_resolutions"("audit_seq");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_resolutions_release_key" ON "m4a_resolutions"("attempt_id", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_guard_releases_slot_generation_key" ON "m4a_guard_releases"("target_epoch", "slot", "generation");

-- CreateIndex
CREATE UNIQUE INDEX "m4a_guard_releases_kind_key" ON "m4a_guard_releases"("attempt_id", "kind");

-- AddForeignKey
ALTER TABLE "m4a_idempotency_keys" ADD CONSTRAINT "m4a_idempotency_keys_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_requests" ADD CONSTRAINT "m4a_requests_run_fkey" FOREIGN KEY ("run_id", "workflow_key", "plan_hash") REFERENCES "runs"("id", "workflow_key", "plan_hash") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_requests" ADD CONSTRAINT "m4a_requests_key_fkey" FOREIGN KEY ("idempotency_key", "key_kind", "run_id", "request_digest") REFERENCES "m4a_idempotency_keys"("idempotency_key", "kind", "run_id", "request_digest") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_requests" ADD CONSTRAINT "m4a_requests_audit_seq_fkey" FOREIGN KEY ("audit_seq") REFERENCES "audit_events"("seq") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_requests" ADD CONSTRAINT "m4a_requests_source_fkey" FOREIGN KEY ("rollback_of_run_id", "rollback_of_attempt_id", "target_epoch", "slot") REFERENCES "m4a_requests"("run_id", "attempt_id", "target_epoch", "slot") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_requests" ADD CONSTRAINT "m4a_requests_source_outcome_fkey" FOREIGN KEY ("rollback_of_attempt_id", "source_outcome") REFERENCES "m4a_outcomes"("attempt_id", "outcome") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_decisions" ADD CONSTRAINT "m4a_decisions_request_fkey" FOREIGN KEY ("approval_id", "run_id", "plan_hash", "envelope_hash", "not_after", "evidence_expires_at") REFERENCES "m4a_requests"("approval_id", "run_id", "plan_hash", "envelope_hash", "not_after", "evidence_expires_at") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_decisions" ADD CONSTRAINT "m4a_decisions_key_fkey" FOREIGN KEY ("idempotency_key", "key_kind", "run_id", "request_digest") REFERENCES "m4a_idempotency_keys"("idempotency_key", "kind", "run_id", "request_digest") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_decisions" ADD CONSTRAINT "m4a_decisions_event_fkey" FOREIGN KEY ("run_id", "event_seq") REFERENCES "run_events"("run_id", "seq") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_decisions" ADD CONSTRAINT "m4a_decisions_audit_seq_fkey" FOREIGN KEY ("audit_seq") REFERENCES "audit_events"("seq") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_revocations" ADD CONSTRAINT "m4a_revocations_decision_fkey" FOREIGN KEY ("approval_id", "run_id", "decision", "decided_at") REFERENCES "m4a_decisions"("approval_id", "run_id", "decision", "decided_at") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_revocations" ADD CONSTRAINT "m4a_revocations_key_fkey" FOREIGN KEY ("idempotency_key", "key_kind", "run_id", "request_digest") REFERENCES "m4a_idempotency_keys"("idempotency_key", "kind", "run_id", "request_digest") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_revocations" ADD CONSTRAINT "m4a_revocations_event_fkey" FOREIGN KEY ("run_id", "event_seq") REFERENCES "run_events"("run_id", "seq") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_revocations" ADD CONSTRAINT "m4a_revocations_audit_seq_fkey" FOREIGN KEY ("audit_seq") REFERENCES "audit_events"("seq") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_revocation_effects" ADD CONSTRAINT "m4a_revocation_effects_revocation_fkey" FOREIGN KEY ("approval_id", "run_id") REFERENCES "m4a_revocations"("approval_id", "run_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_revocation_effects" ADD CONSTRAINT "m4a_revocation_effects_event_fkey" FOREIGN KEY ("run_id", "event_seq") REFERENCES "run_events"("run_id", "seq") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_revocation_effects" ADD CONSTRAINT "m4a_revocation_effects_audit_seq_fkey" FOREIGN KEY ("audit_seq") REFERENCES "audit_events"("seq") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_attempts" ADD CONSTRAINT "m4a_attempts_request_fkey" FOREIGN KEY ("attempt_id", "run_id", "approval_id", "direction", "target_epoch", "slot") REFERENCES "m4a_requests"("attempt_id", "run_id", "approval_id", "direction", "target_epoch", "slot") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_attempts" ADD CONSTRAINT "m4a_attempts_rollback_fkey" FOREIGN KEY ("attempt_id", "rollback_of_attempt_id") REFERENCES "m4a_requests"("attempt_id", "rollback_of_attempt_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_attempts" ADD CONSTRAINT "m4a_attempts_decision_fkey" FOREIGN KEY ("approval_id", "decision", "decided_at", "valid_until") REFERENCES "m4a_decisions"("approval_id", "decision", "decided_at", "valid_until") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_attempts" ADD CONSTRAINT "m4a_attempts_previous_fkey" FOREIGN KEY ("target_epoch", "slot", "previous_generation") REFERENCES "m4a_guard_releases"("target_epoch", "slot", "generation") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_attempts" ADD CONSTRAINT "m4a_attempts_event_fkey" FOREIGN KEY ("run_id", "event_seq") REFERENCES "run_events"("run_id", "seq") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_attempts" ADD CONSTRAINT "m4a_attempts_audit_seq_fkey" FOREIGN KEY ("audit_seq") REFERENCES "audit_events"("seq") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_dispatches" ADD CONSTRAINT "m4a_dispatches_attempt_fkey" FOREIGN KEY ("attempt_id", "run_id", "reserved_at") REFERENCES "m4a_attempts"("attempt_id", "run_id", "reserved_at") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_dispatches" ADD CONSTRAINT "m4a_dispatches_request_fkey" FOREIGN KEY ("attempt_id", "run_id", "envelope_hash") REFERENCES "m4a_requests"("attempt_id", "run_id", "envelope_hash") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_dispatches" ADD CONSTRAINT "m4a_dispatches_event_fkey" FOREIGN KEY ("run_id", "event_seq") REFERENCES "run_events"("run_id", "seq") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_observations" ADD CONSTRAINT "m4a_observations_request_fkey" FOREIGN KEY ("run_id", "slot") REFERENCES "m4a_requests"("run_id", "slot") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_observations" ADD CONSTRAINT "m4a_observations_previous_fkey" FOREIGN KEY ("target_epoch", "slot", "previous_slot_seq") REFERENCES "m4a_observations"("target_epoch", "slot", "slot_seq") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_observations" ADD CONSTRAINT "m4a_observations_attempt_fkey" FOREIGN KEY ("attempt_id", "run_id") REFERENCES "m4a_attempts"("attempt_id", "run_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_observations" ADD CONSTRAINT "m4a_observations_event_fkey" FOREIGN KEY ("run_id", "event_seq") REFERENCES "run_events"("run_id", "seq") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_evidence" ADD CONSTRAINT "m4a_evidence_attempt_fkey" FOREIGN KEY ("attempt_id", "run_id") REFERENCES "m4a_attempts"("attempt_id", "run_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_evidence" ADD CONSTRAINT "m4a_evidence_observation_fkey" FOREIGN KEY ("observation_id", "attempt_id") REFERENCES "m4a_observations"("observation_id", "attempt_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_outcomes" ADD CONSTRAINT "m4a_outcomes_attempt_fkey" FOREIGN KEY ("attempt_id", "run_id", "direction") REFERENCES "m4a_attempts"("attempt_id", "run_id", "direction") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_outcomes" ADD CONSTRAINT "m4a_outcomes_dispatch_fkey" FOREIGN KEY ("attempt_id", "dispatch_kind", "dispatch_at") REFERENCES "m4a_dispatches"("attempt_id", "kind", "at") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_outcomes" ADD CONSTRAINT "m4a_outcomes_observation_fkey" FOREIGN KEY ("verified_by_observation_id", "attempt_id") REFERENCES "m4a_observations"("observation_id", "attempt_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_outcomes" ADD CONSTRAINT "m4a_outcomes_confirmation_fkey" FOREIGN KEY ("attempt_id", "run_id", "confirmation_envelope_hash") REFERENCES "m4a_requests"("attempt_id", "run_id", "envelope_hash") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_outcomes" ADD CONSTRAINT "m4a_outcomes_terminal_fkey" FOREIGN KEY ("attempt_id", "run_id", "terminal_envelope_hash") REFERENCES "m4a_requests"("attempt_id", "run_id", "envelope_hash") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_outcomes" ADD CONSTRAINT "m4a_outcomes_removal_fkey" FOREIGN KEY ("attempt_id", "removal_of_attempt_id") REFERENCES "m4a_requests"("attempt_id", "rollback_of_attempt_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_outcomes" ADD CONSTRAINT "m4a_outcomes_event_fkey" FOREIGN KEY ("run_id", "event_seq") REFERENCES "run_events"("run_id", "seq") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_outcomes" ADD CONSTRAINT "m4a_outcomes_audit_seq_fkey" FOREIGN KEY ("audit_seq") REFERENCES "audit_events"("seq") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_resolutions" ADD CONSTRAINT "m4a_resolutions_attempt_fkey" FOREIGN KEY ("attempt_id", "run_id") REFERENCES "m4a_attempts"("attempt_id", "run_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_resolutions" ADD CONSTRAINT "m4a_resolutions_outcome_fkey" FOREIGN KEY ("attempt_id", "outcome") REFERENCES "m4a_outcomes"("attempt_id", "outcome") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_resolutions" ADD CONSTRAINT "m4a_resolutions_evidence_fkey" FOREIGN KEY ("evidence_id", "attempt_id", "observation_id") REFERENCES "m4a_evidence"("evidence_id", "attempt_id", "observation_id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_resolutions" ADD CONSTRAINT "m4a_resolutions_key_fkey" FOREIGN KEY ("idempotency_key", "key_kind", "run_id", "request_digest") REFERENCES "m4a_idempotency_keys"("idempotency_key", "kind", "run_id", "request_digest") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_resolutions" ADD CONSTRAINT "m4a_resolutions_event_fkey" FOREIGN KEY ("run_id", "event_seq") REFERENCES "run_events"("run_id", "seq") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_resolutions" ADD CONSTRAINT "m4a_resolutions_audit_seq_fkey" FOREIGN KEY ("audit_seq") REFERENCES "audit_events"("seq") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_guard_releases" ADD CONSTRAINT "m4a_guard_releases_attempt_fkey" FOREIGN KEY ("attempt_id", "target_epoch", "slot", "generation") REFERENCES "m4a_attempts"("attempt_id", "target_epoch", "slot", "generation") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_guard_releases" ADD CONSTRAINT "m4a_guard_releases_outcome_fkey" FOREIGN KEY ("attempt_id", "outcome_guard") REFERENCES "m4a_outcomes"("attempt_id", "guard") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "m4a_guard_releases" ADD CONSTRAINT "m4a_guard_releases_resolution_fkey" FOREIGN KEY ("attempt_id", "resolution_kind") REFERENCES "m4a_resolutions"("attempt_id", "kind") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- The two reverse keys: an outcome that releases its guard, and a resolution, cannot commit without their release. Prisma
-- cannot express DEFERRABLE, so these are written here and the schema describes the same keys without it.
ALTER TABLE "m4a_outcomes" ADD CONSTRAINT "m4a_outcomes_release_fkey" FOREIGN KEY ("attempt_id", "release_kind") REFERENCES "m4a_guard_releases"("attempt_id", "kind") ON DELETE RESTRICT ON UPDATE RESTRICT DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "m4a_resolutions" ADD CONSTRAINT "m4a_resolutions_release_fkey" FOREIGN KEY ("attempt_id", "release_kind") REFERENCES "m4a_guard_releases"("attempt_id", "kind") ON DELETE RESTRICT ON UPDATE RESTRICT DEFERRABLE INITIALLY DEFERRED;

-- Rules the schema language cannot express. A CHECK passes on NULL (unknown), so each branch names what must not be NULL
-- and a comparison with a nullable value uses IS [NOT] DISTINCT FROM.
ALTER TABLE "m4a_idempotency_keys" ADD CONSTRAINT "m4a_idempotency_keys_check" CHECK (
    "kind" IN ('request', 'decision', 'revocation', 'resolution') AND "request_digest" ~ '^v1:[0-9a-f]{64}$'
);
-- Each record that uses a key names the kind of its owner, so a key of one kind cannot be used for another.
ALTER TABLE "m4a_requests" ADD CONSTRAINT "m4a_requests_key_kind_check" CHECK ("key_kind" = 'request');
ALTER TABLE "m4a_decisions" ADD CONSTRAINT "m4a_decisions_key_kind_check" CHECK ("key_kind" = 'decision');
ALTER TABLE "m4a_revocations" ADD CONSTRAINT "m4a_revocations_key_kind_check" CHECK ("key_kind" = 'revocation');
ALTER TABLE "m4a_resolutions" ADD CONSTRAINT "m4a_resolutions_key_kind_check" CHECK ("key_kind" = 'resolution');
ALTER TABLE "m4a_requests" ADD CONSTRAINT "m4a_requests_direction_check" CHECK (
    ("direction" = 'apply' AND "action" = 'lab.marker.create.v1' AND "workflow_key" = 'lab.marker.apply.v1'
        AND "rollback_of_run_id" IS NULL AND "rollback_of_attempt_id" IS NULL AND "source_outcome" IS NULL)
    OR ("direction" = 'rollback' AND "action" = 'lab.marker.remove.v1' AND "workflow_key" = 'lab.marker.rollback.v1'
        AND "rollback_of_run_id" IS NOT NULL AND "rollback_of_attempt_id" IS NOT NULL
        AND "source_outcome" IS NOT DISTINCT FROM 'succeeded'
        AND "rollback_of_run_id" <> "run_id" AND "rollback_of_attempt_id" <> "attempt_id")
);
ALTER TABLE "m4a_requests" ADD CONSTRAINT "m4a_requests_binding_check" CHECK (
    "mode" IN ('disabled', 'emulator')
    AND "slot" = 'lab-marker'
    AND "target_alias" ~ '^[a-z][a-z0-9-]{0,31}$'
    AND "target_epoch" > 0
    AND "plan_hash" ~ '^[0-9a-f]{64}$'
    AND "envelope_hash" ~ '^[0-9a-f]{64}$'
    AND "request_digest" ~ '^v1:[0-9a-f]{64}$'
    AND "not_after" > "not_before"
    AND "evidence_expires_at" > "not_before"
    AND "approval_id" <> "attempt_id"
    AND ("requested_by_id" IS NULL) = ("requested_by_name" IS NULL)
);
ALTER TABLE "m4a_requests" ADD CONSTRAINT "m4a_requests_plan_check" CHECK (
    jsonb_typeof("plan") = 'object'
    AND ("plan" ->> 'planHash') IS NOT DISTINCT FROM "plan_hash"
    AND ("plan" ->> 'direction') IS NOT DISTINCT FROM "direction"
    AND ("plan" ->> 'action') IS NOT DISTINCT FROM "action"
    AND ("plan" ->> 'workflowKey') IS NOT DISTINCT FROM "workflow_key"
    AND ("plan" ->> 'mode') IS NOT DISTINCT FROM "mode"
    AND ("plan" ->> 'targetAlias') IS NOT DISTINCT FROM "target_alias"
    AND ("plan" -> 'binding' ->> 'envelopeHash') IS NOT DISTINCT FROM "envelope_hash"
    AND ("plan" -> 'binding' ->> 'runId') IS NOT DISTINCT FROM ("run_id")::text
    AND ("plan" -> 'binding' ->> 'attemptId') IS NOT DISTINCT FROM ("attempt_id")::text
    AND ("plan" -> 'binding' ->> 'rollbackOfAttemptId') IS NOT DISTINCT FROM ("rollback_of_attempt_id")::text
    AND ("plan" -> 'binding' ->> 'targetEpoch') IS NOT DISTINCT FROM ("target_epoch")::text
    AND ("plan" -> 'binding' ->> 'slot') IS NOT DISTINCT FROM "slot"
);
ALTER TABLE "m4a_decisions" ADD CONSTRAINT "m4a_decisions_decision_check" CHECK (
    "request_digest" ~ '^v1:[0-9a-f]{64}$'
    AND (
        ("decision" = 'approved' AND "step_up" AND "valid_until" IS NOT NULL
            AND "valid_until" > "decided_at"
            AND "valid_until" <= "decided_at" + interval '900 seconds'
            AND "valid_until" <= "not_after"
            AND "valid_until" <= "evidence_expires_at")
        OR ("decision" = 'rejected' AND "valid_until" IS NULL)
    )
);
ALTER TABLE "m4a_revocations" ADD CONSTRAINT "m4a_revocations_check" CHECK (
    "decision" = 'approved' AND "requested_at" >= "decided_at" AND "request_digest" ~ '^v1:[0-9a-f]{64}$'
);
ALTER TABLE "m4a_revocation_effects" ADD CONSTRAINT "m4a_revocation_effects_check" CHECK ("receiver_seq" > 0);
ALTER TABLE "m4a_attempts" ADD CONSTRAINT "m4a_attempts_reservation_check" CHECK (
    "decision" = 'approved'
    AND "reserved_at" >= "decided_at"
    AND "reserved_at" < "valid_until"
    AND ("direction" = 'apply') = ("rollback_of_attempt_id" IS NULL)
    AND ("reserved_by_id" IS NULL) = ("reserved_by_name" IS NULL)
);
ALTER TABLE "m4a_attempts" ADD CONSTRAINT "m4a_attempts_generation_check" CHECK (
    ("generation" = 1 AND "previous_generation" IS NULL)
    OR ("generation" > 1 AND "previous_generation" IS NOT NULL AND "previous_generation" = "generation" - 1)
);
-- One row per attempt: a claim (a send may follow, with its run event) or an abandonment (nothing was or will be sent).
ALTER TABLE "m4a_dispatches" ADD CONSTRAINT "m4a_dispatches_check" CHECK (
    "kind" IN ('claimed', 'abandoned')
    AND "at" >= "reserved_at"
    AND "fence" >= 0
    AND "envelope_hash" ~ '^[0-9a-f]{64}$'
    AND ("kind" = 'claimed') = ("event_seq" IS NOT NULL)
);
ALTER TABLE "m4a_observations" ADD CONSTRAINT "m4a_observations_check" CHECK (
    "purpose" IN ('verify_apply', 'verify_rollback', 'reconcile', 'inspect')
    AND "slot_finding" IN ('absent', 'present_owned', 'present_foreign', 'unknown')
    AND "unrelated_entries" IN ('unchanged', 'changed', 'unknown')
    AND "no_late_writer" IN ('proven', 'not_proven')
    AND "ledger" IN ('consistent', 'missing', 'restored', 'inconsistent', 'unreadable')
    AND ("slot_finding" = 'present_owned') = ("owner_attempt_id" IS NOT NULL)
    AND ("ledger" = 'consistent' OR ("slot_finding" = 'unknown' AND "no_late_writer" = 'not_proven'))
    AND "target_alias" ~ '^[a-z][a-z0-9-]{0,31}$'
    AND "target_epoch" > 0
    AND "access_revision" > 0
    AND "destination_revision" > 0
);
-- The observations of one physical slot, in any run, form a chain without gaps: the n-th names the (n-1)-th, so two
-- writers that number at the same time meet at the unique (epoch, slot, number), and a later look always has a higher one.
ALTER TABLE "m4a_observations" ADD CONSTRAINT "m4a_observations_slot_seq_check" CHECK (
    ("slot_seq" = 1 AND "previous_slot_seq" IS NULL)
    OR ("slot_seq" > 1 AND "previous_slot_seq" IS NOT NULL AND "previous_slot_seq" = "slot_seq" - 1)
);
ALTER TABLE "m4a_evidence" ADD CONSTRAINT "m4a_evidence_check" CHECK (
    "sender_accounted" AND "queued_delivery_accounted" AND "receiver_accounted" AND "no_effect_proven"
    AND "no_remaining_writer_proven" AND "slot_ownership_confirmed" AND "slot_revision_confirmed"
);
ALTER TABLE "m4a_outcomes" ADD CONSTRAINT "m4a_outcomes_outcome_check" CHECK (
    (("direction" = 'apply' AND "outcome" IN ('succeeded', 'failed', 'lost'))
        OR ("direction" = 'rollback' AND "outcome" IN ('rolled_back', 'rollback_partial', 'failed', 'lost')))
    AND ("outcome" = 'failed') = ("failure" IS NOT NULL)
    AND ("failure" IS NULL OR "failure" IN ('definite_rejection', 'terminal_accounted', 'cancelled_before_send'))
    AND ("outcome" = 'lost') = ("uncertainty" IS NOT NULL)
    AND ("uncertainty" IS NULL OR "uncertainty" IN ('send', 'admission', 'effect', 'writer_termination'))
    AND ("outcome" = 'rollback_partial') = ("open_slot_absent" OR "open_unrelated_entries" OR "open_guard_retained")
    -- No answer of the current receiver port proves an accounted end of an admitted operation (ADR 0057, "What a
    -- receiver answer proves"): the list of the contract names it, the table holds none.
    AND "failure" IS DISTINCT FROM 'terminal_accounted'
    AND ("outcome" IN ('succeeded', 'rolled_back')) = ("verified_by_observation_id" IS NOT NULL)
    AND ("outcome" IN ('rolled_back', 'rollback_partial')) = ("removal_of_attempt_id" IS NOT NULL)
);
-- Every outcome follows the claim or the abandonment of its send (the key above names it); only a claim can be followed
-- by an outcome that needs a send, only an abandonment by a cancel before any send.
ALTER TABLE "m4a_outcomes" ADD CONSTRAINT "m4a_outcomes_send_check" CHECK (
    "dispatch_kind" IN ('claimed', 'abandoned')
    AND ("outcome" NOT IN ('succeeded', 'rolled_back', 'rollback_partial', 'lost') OR "dispatch_kind" = 'claimed')
    AND ("failure" IS DISTINCT FROM 'cancelled_before_send' OR "dispatch_kind" = 'abandoned')
    AND ("dispatch_kind" <> 'abandoned'
        OR ("failure" IS NOT NULL AND "failure" IN ('cancelled_before_send', 'definite_rejection')))
    AND "resolved_at" >= "dispatch_at"
    AND ("admitted_at" IS NULL) = ("admission_receiver_seq" IS NULL)
    AND ("admission_receiver_seq" IS NULL OR "admission_receiver_seq" > 0)
    -- The receiver's terminal answer for this very operation (its record of the admission) is what a success, a
    -- rollback and a partial rollback stand on, and only they: a refused, cancelled or lost attempt has none.
    AND ("outcome" IN ('succeeded', 'rolled_back', 'rollback_partial')) = ("admitted_at" IS NOT NULL)
);
-- The terminal answer is kept as its port gave it, bound as a refusal is: to this attempt (the key of the row), to the
-- envelope of its request (a key to it) and to the effect of its direction, a create's for an apply and a remove's for a
-- rollback. The admission of another operation, the create a remove undoes say, cannot stand for this one's.
ALTER TABLE "m4a_outcomes" ADD CONSTRAINT "m4a_outcomes_terminal_check" CHECK (
    (("admitted_at" IS NULL) = ("terminal_envelope_hash" IS NULL))
    AND (("admitted_at" IS NULL) = ("terminal_effect" IS NULL))
    AND (("admitted_at" IS NULL) = ("terminal_replayed" IS NULL))
    AND ("terminal_effect" IS NULL
        OR ("direction" = 'apply' AND "terminal_effect" = 'created')
        OR ("direction" = 'rollback' AND "terminal_effect" = 'removed'))
);
-- A failure after a claim names the receiver's recorded refusal (the `refused` answer of its port, with its place in the
-- receiver order: an unrecorded one confirms nothing). What it proves is that the attempt was not admitted, so it
-- confirms a definite rejection and nothing else, and never comes with an admission (ADR 0057, "What a receiver answer
-- proves"). The refusal is kept as the port gave it, with exactly its fields, as the contract's
-- `M4aReceiverRefusalSchema` reads it: a cause of the receiver (never one of the sender's own), a code and a reason of
-- the contract, stale reasons and checks from its closed lists, each named once, and the attempt as a canonical
-- (lower-case) UUID (M4A_RECEIVER_REFUSAL_CAUSES, M4A_ERROR_CODES, M4A_ERROR_REASON_LIST, M4A_STALE_REASONS,
-- M4A_POLICY_CHECKS; a test keeps them equal).
ALTER TABLE "m4a_outcomes" ADD CONSTRAINT "m4a_outcomes_confirmation_check" CHECK (
    (("outcome" = 'failed' AND "dispatch_kind" = 'claimed') = ("confirmation_receiver_seq" IS NOT NULL))
    AND ("confirmation_receiver_seq" IS NULL
        OR ("failure" = 'definite_rejection' AND "admitted_at" IS NULL AND "admission_receiver_seq" IS NULL))
    AND (("confirmation_receiver_seq" IS NULL) = ("confirmation_envelope_hash" IS NULL))
    AND (("confirmation_receiver_seq" IS NULL) = ("confirmation_refusal" IS NULL))
    AND (("confirmation_receiver_seq" IS NULL) = ("confirmation_replayed" IS NULL))
    AND ("confirmation_refusal" IS NULL OR (
        jsonb_typeof("confirmation_refusal") = 'object'
        AND "confirmation_refusal" ?& ARRAY['cause', 'code', 'reason', 'staleReasons', 'checks', 'attemptId']
        AND ("confirmation_refusal" - ARRAY['cause', 'code', 'reason', 'staleReasons', 'checks', 'attemptId'])
            = '{}'::jsonb
        AND jsonb_typeof("confirmation_refusal" -> 'cause') = 'string'
        AND ("confirmation_refusal" ->> 'cause') IN (
            'disabled', 'request_invalid', 'other_installation', 'ledger_unusable', 'disarmed', 'helper_unverified',
            'authority_unavailable', 'approval_consumed', 'slot_quarantined', 'source_unknown', 'source_unresolved',
            'source_removed', 'access_not_current', 'policy')
        AND jsonb_typeof("confirmation_refusal" -> 'code') = 'string'
        AND ("confirmation_refusal" ->> 'code') IN (
            'm4a_disabled', 'm4a_disarmed', 'm4a_unsupported_action', 'm4a_approval_stale', 'm4a_decision_conflict',
            'm4a_idempotency_mismatch', 'm4a_slot_blocked', 'm4a_guard_held', 'm4a_commit_unknown',
            'm4a_admission_refused', 'm4a_rollback_unavailable', 'm4a_resolution_refused')
        AND (jsonb_typeof("confirmation_refusal" -> 'reason') = 'null'
            OR (jsonb_typeof("confirmation_refusal" -> 'reason') = 'string'
                AND ("confirmation_refusal" ->> 'reason') IN (
                    'build_disabled', 'disarm_confirmed', 'disarm_unconfirmed', 'entry_present', 'entry_unexpected',
                    'window_closed', 'approval_too_old', 'evidence_expired', 'authority_unavailable',
                    'ledger_unavailable', 'epoch_unknown', 'generation_stale', 'source_not_succeeded',
                    'already_rolled_back', 'source_unresolved', 'attempt_not_lost', 'already_resolved',
                    'evidence_insufficient', 'evidence_stale')))
        AND (jsonb_typeof("confirmation_refusal" -> 'attemptId') = 'null'
            OR (jsonb_typeof("confirmation_refusal" -> 'attemptId') = 'string'
                AND ("confirmation_refusal" ->> 'attemptId')
                    ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'))
        -- Each name once: no quoted name of the array comes back later in it (the names are of the closed lists,
        -- lower-case letters and underscores, so a quote always starts or ends one).
        AND ("confirmation_refusal" -> 'staleReasons')::text !~ '("[a-z_]+"), (.*, )?\1[],]'
        AND ("confirmation_refusal" -> 'checks')::text !~ '("[a-z_]+"), (.*, )?\1[],]'
        AND jsonb_typeof("confirmation_refusal" -> 'staleReasons') = 'array'
        AND ("confirmation_refusal" -> 'staleReasons') <@ '[
            "plan_changed", "envelope_changed", "target_epoch_changed", "admission_generation_changed",
            "lab_set_changed", "host_pin_changed", "access_revision_changed", "destination_revision_changed",
            "helper_digest_changed", "policy_version_changed", "approval_age_exceeded", "window_closed",
            "evidence_expired"]'::jsonb
        AND jsonb_typeof("confirmation_refusal" -> 'checks') = 'array'
        AND ("confirmation_refusal" -> 'checks') <@ '[
            "build_disabled", "mode_mismatch", "plan_invalid", "binding_invalid", "action_not_in_catalogue",
            "risk_not_high", "inverse_missing", "post_check_missing", "exclusions_missing", "lab_set_changed",
            "lab_member_missing", "lab_member_mismatch", "lab_identity_unverified", "lab_tag_missing",
            "lab_scope_incomplete", "approval_required", "approval_missing", "approval_rejected",
            "approval_for_other_plan", "approval_for_other_envelope", "approver_not_interactive_owner",
            "step_up_missing", "self_approval_unconfirmed", "approval_revoked", "approval_not_yet_decided",
            "revision_changed", "generation_stale", "clock_unbounded", "window_not_open", "window_closed",
            "approval_too_old", "evidence_expired", "preimage_missing", "preimage_unknown", "entry_present",
            "expected_entry_missing", "entry_not_owned", "guard_held", "guard_not_reserved", "guard_unknown"]'::jsonb))
    AND ("confirmation_receiver_seq" IS NULL OR "confirmation_receiver_seq" > 0)
);
ALTER TABLE "m4a_outcomes" ADD CONSTRAINT "m4a_outcomes_guard_check" CHECK (
    "guard" IN ('released', 'retained')
    AND ("guard" = 'retained') = ("outcome" = 'lost' OR ("outcome" = 'rollback_partial' AND "open_guard_retained"))
    AND ("release_kind" IS NOT NULL) = ("guard" = 'released')
    AND ("release_kind" IS NULL OR "release_kind" = 'outcome')
);
ALTER TABLE "m4a_resolutions" ADD CONSTRAINT "m4a_resolutions_check" CHECK (
    "kind" = 'proven_no_effect' AND "outcome" = 'lost' AND "step_up" AND "release_kind" = 'resolution'
    AND "request_digest" ~ '^v1:[0-9a-f]{64}$'
);
ALTER TABLE "m4a_guard_releases" ADD CONSTRAINT "m4a_guard_releases_check" CHECK (
    "kind" IN ('outcome', 'resolution')
    AND ("kind" = 'outcome') = ("outcome_guard" IS NOT NULL)
    AND ("outcome_guard" IS NULL OR "outcome_guard" = 'released')
    AND ("kind" = 'resolution') = ("resolution_kind" IS NOT NULL)
    AND ("resolution_kind" IS NULL OR "resolution_kind" = 'proven_no_effect')
);

-- Append-only, like the audit chain (ADR 0015): Prisma does not model triggers, so they live only here. They stop
-- mistakes and a writer that has the application's database access but not the tables' owner.
CREATE FUNCTION "m4a_records_refuse_change"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION '% is append-only (% refused)', TG_TABLE_NAME, TG_OP;
END;
$$;

CREATE TRIGGER "m4a_idempotency_keys_append_only" BEFORE UPDATE OR DELETE ON "m4a_idempotency_keys" FOR EACH ROW EXECUTE FUNCTION "m4a_records_refuse_change"();
CREATE TRIGGER "m4a_idempotency_keys_no_truncate" BEFORE TRUNCATE ON "m4a_idempotency_keys" FOR EACH STATEMENT EXECUTE FUNCTION "m4a_records_refuse_change"();
CREATE TRIGGER "m4a_requests_append_only" BEFORE UPDATE OR DELETE ON "m4a_requests" FOR EACH ROW EXECUTE FUNCTION "m4a_records_refuse_change"();
CREATE TRIGGER "m4a_requests_no_truncate" BEFORE TRUNCATE ON "m4a_requests" FOR EACH STATEMENT EXECUTE FUNCTION "m4a_records_refuse_change"();
CREATE TRIGGER "m4a_decisions_append_only" BEFORE UPDATE OR DELETE ON "m4a_decisions" FOR EACH ROW EXECUTE FUNCTION "m4a_records_refuse_change"();
CREATE TRIGGER "m4a_decisions_no_truncate" BEFORE TRUNCATE ON "m4a_decisions" FOR EACH STATEMENT EXECUTE FUNCTION "m4a_records_refuse_change"();
CREATE TRIGGER "m4a_revocations_append_only" BEFORE UPDATE OR DELETE ON "m4a_revocations" FOR EACH ROW EXECUTE FUNCTION "m4a_records_refuse_change"();
CREATE TRIGGER "m4a_revocations_no_truncate" BEFORE TRUNCATE ON "m4a_revocations" FOR EACH STATEMENT EXECUTE FUNCTION "m4a_records_refuse_change"();
CREATE TRIGGER "m4a_revocation_effects_append_only" BEFORE UPDATE OR DELETE ON "m4a_revocation_effects" FOR EACH ROW EXECUTE FUNCTION "m4a_records_refuse_change"();
CREATE TRIGGER "m4a_revocation_effects_no_truncate" BEFORE TRUNCATE ON "m4a_revocation_effects" FOR EACH STATEMENT EXECUTE FUNCTION "m4a_records_refuse_change"();
CREATE TRIGGER "m4a_attempts_append_only" BEFORE UPDATE OR DELETE ON "m4a_attempts" FOR EACH ROW EXECUTE FUNCTION "m4a_records_refuse_change"();
CREATE TRIGGER "m4a_attempts_no_truncate" BEFORE TRUNCATE ON "m4a_attempts" FOR EACH STATEMENT EXECUTE FUNCTION "m4a_records_refuse_change"();
CREATE TRIGGER "m4a_dispatches_append_only" BEFORE UPDATE OR DELETE ON "m4a_dispatches" FOR EACH ROW EXECUTE FUNCTION "m4a_records_refuse_change"();
CREATE TRIGGER "m4a_dispatches_no_truncate" BEFORE TRUNCATE ON "m4a_dispatches" FOR EACH STATEMENT EXECUTE FUNCTION "m4a_records_refuse_change"();
CREATE TRIGGER "m4a_observations_append_only" BEFORE UPDATE OR DELETE ON "m4a_observations" FOR EACH ROW EXECUTE FUNCTION "m4a_records_refuse_change"();
CREATE TRIGGER "m4a_observations_no_truncate" BEFORE TRUNCATE ON "m4a_observations" FOR EACH STATEMENT EXECUTE FUNCTION "m4a_records_refuse_change"();
CREATE TRIGGER "m4a_evidence_append_only" BEFORE UPDATE OR DELETE ON "m4a_evidence" FOR EACH ROW EXECUTE FUNCTION "m4a_records_refuse_change"();
CREATE TRIGGER "m4a_evidence_no_truncate" BEFORE TRUNCATE ON "m4a_evidence" FOR EACH STATEMENT EXECUTE FUNCTION "m4a_records_refuse_change"();
CREATE TRIGGER "m4a_outcomes_append_only" BEFORE UPDATE OR DELETE ON "m4a_outcomes" FOR EACH ROW EXECUTE FUNCTION "m4a_records_refuse_change"();
CREATE TRIGGER "m4a_outcomes_no_truncate" BEFORE TRUNCATE ON "m4a_outcomes" FOR EACH STATEMENT EXECUTE FUNCTION "m4a_records_refuse_change"();
CREATE TRIGGER "m4a_resolutions_append_only" BEFORE UPDATE OR DELETE ON "m4a_resolutions" FOR EACH ROW EXECUTE FUNCTION "m4a_records_refuse_change"();
CREATE TRIGGER "m4a_resolutions_no_truncate" BEFORE TRUNCATE ON "m4a_resolutions" FOR EACH STATEMENT EXECUTE FUNCTION "m4a_records_refuse_change"();
CREATE TRIGGER "m4a_guard_releases_append_only" BEFORE UPDATE OR DELETE ON "m4a_guard_releases" FOR EACH ROW EXECUTE FUNCTION "m4a_records_refuse_change"();
CREATE TRIGGER "m4a_guard_releases_no_truncate" BEFORE TRUNCATE ON "m4a_guard_releases" FOR EACH STATEMENT EXECUTE FUNCTION "m4a_records_refuse_change"();

-- The strict audit of a record is its own: the event it names has this record as its object (type and ID), succeeded,
-- and was written by this transaction. A record cannot borrow an earlier event (of another record, or one written ahead
-- of time), so an audit event that exists proves nothing more than it says. The audit table is read in the schema of the
-- record (never through the search path, where a temporary table could stand in for it). An event written inside a
-- subtransaction (a savepoint) is refused too: its xmin is not the top-level transaction (fail closed). The refusal is
-- SQLSTATE 23000, distinct from the CHECKs (23514), the keys (23503, 23505) and the append-only walls (P0001).
-- Known limit (open, ADR 0057 slice 3): the comparison is of 32-bit transaction IDs (`xmin` has no epoch), so an event
-- written 2^32 transactions earlier with the same low bits, naming this very object, with this sequence number, would
-- pass. The binding attests that this transaction wrote a success event for this object, not that the event is true (a
-- writer with the runtime's INSERT on `audit_events` can write a fresh one anyway). A full `xid8` stamp would need a
-- column and a trigger on the shared audit chain, which this migration does not change.
CREATE FUNCTION "m4a_records_audit_bound"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    expected_type text;
    expected_id text;
    bound boolean;
BEGIN
    CASE TG_TABLE_NAME
        WHEN 'm4a_requests' THEN expected_type := 'm4a_request'; expected_id := NEW.run_id::text;
        -- An approval and a rejection are objects of their own type: a decision cannot borrow the audit of the other.
        WHEN 'm4a_decisions' THEN
            expected_type := CASE NEW.decision WHEN 'approved' THEN 'm4a_approval' ELSE 'm4a_rejection' END;
            expected_id := NEW.approval_id::text;
        WHEN 'm4a_revocations' THEN expected_type := 'm4a_revocation'; expected_id := NEW.approval_id::text;
        WHEN 'm4a_revocation_effects' THEN expected_type := 'm4a_revocation_effect'; expected_id := NEW.approval_id::text;
        WHEN 'm4a_attempts' THEN expected_type := 'm4a_attempt'; expected_id := NEW.attempt_id::text;
        WHEN 'm4a_outcomes' THEN expected_type := 'm4a_outcome'; expected_id := NEW.attempt_id::text;
        WHEN 'm4a_resolutions' THEN expected_type := 'm4a_resolution'; expected_id := NEW.attempt_id::text;
    END CASE;
    EXECUTE pg_catalog.format(
        'SELECT EXISTS (SELECT 1 FROM %I.audit_events a WHERE a.seq = $1 AND a.object_type = $2 AND a.object_id = $3'
        ' AND a.outcome = ''success'' AND a.xmin = pg_catalog.pg_current_xact_id()::xid)',
        TG_TABLE_SCHEMA)
        INTO bound USING NEW.audit_seq, expected_type, expected_id;
    IF NOT bound THEN
        RAISE EXCEPTION '% needs its own audit event (% %) written by the same transaction', TG_TABLE_NAME,
            expected_type, expected_id USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER "m4a_requests_audit_bound" BEFORE INSERT ON "m4a_requests" FOR EACH ROW EXECUTE FUNCTION "m4a_records_audit_bound"();
CREATE TRIGGER "m4a_decisions_audit_bound" BEFORE INSERT ON "m4a_decisions" FOR EACH ROW EXECUTE FUNCTION "m4a_records_audit_bound"();
CREATE TRIGGER "m4a_revocations_audit_bound" BEFORE INSERT ON "m4a_revocations" FOR EACH ROW EXECUTE FUNCTION "m4a_records_audit_bound"();
CREATE TRIGGER "m4a_revocation_effects_audit_bound" BEFORE INSERT ON "m4a_revocation_effects" FOR EACH ROW EXECUTE FUNCTION "m4a_records_audit_bound"();
CREATE TRIGGER "m4a_attempts_audit_bound" BEFORE INSERT ON "m4a_attempts" FOR EACH ROW EXECUTE FUNCTION "m4a_records_audit_bound"();
CREATE TRIGGER "m4a_outcomes_audit_bound" BEFORE INSERT ON "m4a_outcomes" FOR EACH ROW EXECUTE FUNCTION "m4a_records_audit_bound"();
CREATE TRIGGER "m4a_resolutions_audit_bound" BEFORE INSERT ON "m4a_resolutions" FOR EACH ROW EXECUTE FUNCTION "m4a_records_audit_bound"();