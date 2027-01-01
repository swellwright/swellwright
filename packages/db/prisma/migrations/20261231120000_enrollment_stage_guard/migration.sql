-- The right to ONE send of the first enrollment of a clean server, without any sender (ADR 0061, block 2, package 2A):
-- the immutable plan, the binding of the physical target and generation, the attempt (which is also the guard of its
-- target), its events, and the release of a guard that was never used.
-- Five new tables and nothing else: no existing table, column, key, trigger or grant changes and no row is written (nothing
-- wrote these records before this migration). All five are history: the runtime login gets SELECT and INSERT only (see the
-- runtime ACL), so a plan, an attempt, an event and a release can be added but never changed or removed by the application.
-- There is no trigger and no routine on purpose, as in ADR 0060: every rule below is a key, a foreign key or a CHECK.
--
-- The guard. One attempt holds the guard of one physical target (`slot`, a name the operator chose, not an address) for the
-- whole of its life. Its place is `(slot, epoch)`, unique: whatever the generation, the alias or the inventory row, two
-- attempts of one target cannot have the same epoch, so two concurrent reservations meet in the database and one loses.
-- An epoch above 1 must name the release of the epoch before it (`prev_epoch`, a foreign key to the releases): there is no
-- way to take the next epoch while the last one is held. A release is possible only by an `abandon` event of the same
-- attempt (a foreign key to the event), and an attempt has at most one choice event (`choice_key`, unique), so an attempt
-- that chose to send (`dispatch`) can never be released by this migration's tables: a guard that may have sent is kept for
-- ever until a later decision (ADR 0058) adds the way. A lost attempt has no release row at all.
--
-- A relation of any of these names (a table, or the index of a key) that already exists is refused by the migration
-- coordinator before the deploy.

-- CreateTable
CREATE TABLE "enrollment_stage_plans" (
    "id" UUID NOT NULL,
    "plan_hash" VARCHAR(64) NOT NULL,
    "server_id" UUID NOT NULL,
    "access_id" UUID NOT NULL,
    "destination_revision" INTEGER NOT NULL,
    "fingerprint_sha256" VARCHAR(50) NOT NULL,
    "secret_id" UUID NOT NULL,
    "secret_revision" INTEGER NOT NULL,
    "preflight_attempt_id" UUID NOT NULL,
    "artifact_version" VARCHAR(40) NOT NULL,
    "artifact_sha256" VARCHAR(64) NOT NULL,
    "window_not_before" TIMESTAMPTZ(3) NOT NULL,
    "window_not_after" TIMESTAMPTZ(3) NOT NULL,
    "evidence" JSONB NOT NULL,
    "policy" JSONB NOT NULL,
    "host_facts" JSONB NOT NULL,
    "created_by_id" UUID NOT NULL,
    "created_by_name" VARCHAR(64),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "audit_seq" BIGINT NOT NULL,

    CONSTRAINT "enrollment_stage_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "enrollment_stage_targets" (
    "id" UUID NOT NULL,
    "slot" VARCHAR(64) NOT NULL,
    "generation" INTEGER NOT NULL,
    "cluster_id" VARCHAR(20) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "audit_seq" BIGINT NOT NULL,

    CONSTRAINT "enrollment_stage_targets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "enrollment_stage_attempts" (
    "id" UUID NOT NULL,
    "request_id" UUID NOT NULL,
    "request_digest" VARCHAR(64) NOT NULL,
    "plan_id" UUID NOT NULL,
    "target_id" UUID NOT NULL,
    "slot" VARCHAR(64) NOT NULL,
    "generation" INTEGER NOT NULL,
    "epoch" INTEGER NOT NULL,
    "prev_epoch" INTEGER,
    "server_id" UUID NOT NULL,
    "address" VARCHAR(255) NOT NULL,
    "fingerprint_sha256" VARCHAR(50) NOT NULL,
    "requested_by_id" UUID NOT NULL,
    "approved_by_id" UUID NOT NULL,
    "approved_by_name" VARCHAR(64),
    "self_approved" BOOLEAN NOT NULL,
    "decided_at" TIMESTAMPTZ(3) NOT NULL,
    "clock_uncertainty_ms" INTEGER NOT NULL,
    "audit_seq" BIGINT NOT NULL,

    CONSTRAINT "enrollment_stage_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "enrollment_stage_events" (
    "id" UUID NOT NULL,
    "attempt_id" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "kind" VARCHAR(24) NOT NULL,
    "choice_key" UUID,
    "ready_key" UUID,
    "body" JSONB NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "audit_seq" BIGINT NOT NULL,

    CONSTRAINT "enrollment_stage_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "enrollment_stage_releases" (
    "slot" VARCHAR(64) NOT NULL,
    "epoch" INTEGER NOT NULL,
    "attempt_id" UUID NOT NULL,
    "event_id" UUID NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "released_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "audit_seq" BIGINT NOT NULL,

    CONSTRAINT "enrollment_stage_releases_pkey" PRIMARY KEY ("slot", "epoch")
);

-- CreateIndex
CREATE UNIQUE INDEX "enrollment_stage_plans_hash_key" ON "enrollment_stage_plans"("plan_hash");

-- CreateIndex
CREATE UNIQUE INDEX "enrollment_stage_targets_key" ON "enrollment_stage_targets"("slot", "generation", "cluster_id");

-- CreateIndex
CREATE UNIQUE INDEX "enrollment_stage_targets_ref_key" ON "enrollment_stage_targets"("id", "slot", "generation");

-- CreateIndex
CREATE UNIQUE INDEX "enrollment_stage_attempts_request_key" ON "enrollment_stage_attempts"("request_id");

-- CreateIndex
CREATE UNIQUE INDEX "enrollment_stage_attempts_guard_key" ON "enrollment_stage_attempts"("slot", "epoch");

-- CreateIndex
CREATE UNIQUE INDEX "enrollment_stage_attempts_ref_key" ON "enrollment_stage_attempts"("id", "slot", "epoch");

-- CreateIndex
CREATE UNIQUE INDEX "enrollment_stage_events_seq_key" ON "enrollment_stage_events"("attempt_id", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "enrollment_stage_events_choice_key" ON "enrollment_stage_events"("choice_key");

-- CreateIndex
CREATE UNIQUE INDEX "enrollment_stage_events_ready_key" ON "enrollment_stage_events"("ready_key");

-- CreateIndex
CREATE UNIQUE INDEX "enrollment_stage_events_ref_key" ON "enrollment_stage_events"("id", "attempt_id", "kind");

-- AddForeignKey
ALTER TABLE "enrollment_stage_plans" ADD CONSTRAINT "enrollment_stage_plans_preflight_fkey" FOREIGN KEY ("preflight_attempt_id") REFERENCES "enrollment_preflight_attempts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "enrollment_stage_attempts" ADD CONSTRAINT "enrollment_stage_attempts_plan_fkey" FOREIGN KEY ("plan_id") REFERENCES "enrollment_stage_plans"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "enrollment_stage_attempts" ADD CONSTRAINT "enrollment_stage_attempts_target_fkey" FOREIGN KEY ("target_id", "slot", "generation") REFERENCES "enrollment_stage_targets"("id", "slot", "generation") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "enrollment_stage_attempts" ADD CONSTRAINT "enrollment_stage_attempts_prev_fkey" FOREIGN KEY ("slot", "prev_epoch") REFERENCES "enrollment_stage_releases"("slot", "epoch") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "enrollment_stage_events" ADD CONSTRAINT "enrollment_stage_events_attempt_fkey" FOREIGN KEY ("attempt_id") REFERENCES "enrollment_stage_attempts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "enrollment_stage_releases" ADD CONSTRAINT "enrollment_stage_releases_attempt_fkey" FOREIGN KEY ("attempt_id", "slot", "epoch") REFERENCES "enrollment_stage_attempts"("id", "slot", "epoch") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "enrollment_stage_releases" ADD CONSTRAINT "enrollment_stage_releases_event_fkey" FOREIGN KEY ("event_id", "attempt_id", "kind") REFERENCES "enrollment_stage_events"("id", "attempt_id", "kind") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- The forms of the values. A plan: hashes in hex, a fingerprint as the SSH layer prints it, a window that has a length, and
-- the closed shape of its JSON parts. A target: a slot the operator names with plain characters and the decimal identifier
-- of the PostgreSQL cluster. An attempt: the first epoch has no predecessor and every later one is exactly one above it;
-- a self-approval is spelled out in the row (it is the same person, and it is said so). An event: a closed kind, and the
-- choice and the READY each carry the key that makes them unique per attempt (and only they do). A release: only the
-- release of an attempt that abandoned its choice.
ALTER TABLE "enrollment_stage_plans" ADD CONSTRAINT "enrollment_stage_plans_check" CHECK (
    "plan_hash" ~ '^[0-9a-f]{64}$'
    AND "artifact_sha256" ~ '^[0-9a-f]{64}$'
    AND "fingerprint_sha256" ~ '^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$'
    AND "destination_revision" >= 1
    AND "secret_revision" >= 1
    AND "audit_seq" >= 1
    AND "window_not_after" > "window_not_before"
    AND jsonb_typeof("evidence") = 'array'
    AND jsonb_typeof("policy") = 'object'
    AND jsonb_typeof("host_facts") = 'object'
);
ALTER TABLE "enrollment_stage_targets" ADD CONSTRAINT "enrollment_stage_targets_check" CHECK (
    "slot" ~ '^[a-z0-9][a-z0-9._-]{0,63}$'
    AND "generation" >= 1
    AND "cluster_id" ~ '^[0-9]{1,20}$'
    AND "audit_seq" >= 1
);
ALTER TABLE "enrollment_stage_attempts" ADD CONSTRAINT "enrollment_stage_attempts_check" CHECK (
    "request_digest" ~ '^[0-9a-f]{64}$'
    AND "fingerprint_sha256" ~ '^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$'
    AND "generation" >= 1
    AND "epoch" >= 1
    AND (("epoch" = 1) = ("prev_epoch" IS NULL))
    AND ("prev_epoch" IS NULL OR "prev_epoch" = "epoch" - 1)
    AND "self_approved" = ("requested_by_id" = "approved_by_id")
    AND "clock_uncertainty_ms" >= 0
    AND "audit_seq" >= 1
);
ALTER TABLE "enrollment_stage_events" ADD CONSTRAINT "enrollment_stage_events_check" CHECK (
    "seq" >= 1
    AND "kind" IN ('decision', 'ready', 'dispatch', 'abandon', 'observation', 'lost', 'quarantine_resolution')
    AND jsonb_typeof("body") = 'object'
    AND (("kind" IN ('dispatch', 'abandon')) = ("choice_key" IS NOT NULL))
    AND ("choice_key" IS NULL OR "choice_key" = "attempt_id")
    AND (("kind" = 'ready') = ("ready_key" IS NOT NULL))
    AND ("ready_key" IS NULL OR "ready_key" = "attempt_id")
    AND "audit_seq" >= 1
);
ALTER TABLE "enrollment_stage_releases" ADD CONSTRAINT "enrollment_stage_releases_check" CHECK (
    "epoch" >= 1
    AND "kind" = 'abandon'
    AND "audit_seq" >= 1
);
