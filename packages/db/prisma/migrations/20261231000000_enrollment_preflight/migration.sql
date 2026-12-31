-- The first steps of enrolling a clean server (ADR 0060): a person confirms the host key of a server for one revision
-- of its destination, and one read-only look at the server is made with a stored password, exactly once per request.
-- Three new tables and nothing else: no existing table, column, key, trigger or grant changes and no row is written
-- (nothing in the product wrote these records before this migration). All three are history: the runtime login gets
-- SELECT and INSERT only (see the runtime ACL), so a confirmation, the intent of an attempt and its result can be added
-- but never changed or removed by the application. The intent is a row of its own, written (with its audit event) before
-- the login; the result is another row, so an attempt without a result is exactly one whose outcome is not known.
-- There is no foreign key to `servers` on purpose: the record of a login outlives the server it was made to.
-- A relation of any of these names (a table, or the index of a key) that already exists is refused by the migration
-- coordinator before the deploy.

-- CreateTable
CREATE TABLE "enrollment_confirmations" (
    "id" UUID NOT NULL,
    "server_id" UUID NOT NULL,
    "destination_revision" INTEGER NOT NULL,
    "algorithm" VARCHAR(32) NOT NULL,
    "fingerprint_sha256" VARCHAR(50) NOT NULL,
    "confirmed_by_id" UUID NOT NULL,
    "confirmed_by_name" VARCHAR(64),
    "confirmed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "audit_seq" BIGINT NOT NULL,

    CONSTRAINT "enrollment_confirmations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "enrollment_preflight_attempts" (
    "id" UUID NOT NULL,
    "request_id" UUID NOT NULL,
    "server_id" UUID NOT NULL,
    "access_id" UUID NOT NULL,
    "destination_revision" INTEGER NOT NULL,
    "fingerprint_sha256" VARCHAR(50) NOT NULL,
    "script_sha256" VARCHAR(64) NOT NULL,
    "requested_by_id" UUID NOT NULL,
    "requested_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "audit_seq" BIGINT NOT NULL,

    CONSTRAINT "enrollment_preflight_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "enrollment_preflight_results" (
    "attempt_id" UUID NOT NULL,
    "finished_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "duration_ms" INTEGER NOT NULL,
    "outcome" VARCHAR(16) NOT NULL,
    "error_code" VARCHAR(40),
    "login_error" VARCHAR(32),
    "verdict" VARCHAR(16),
    "report" JSONB,
    "audit_seq" BIGINT NOT NULL,

    CONSTRAINT "enrollment_preflight_results_pkey" PRIMARY KEY ("attempt_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "enrollment_confirmations_key" ON "enrollment_confirmations"("server_id", "destination_revision", "fingerprint_sha256", "confirmed_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "enrollment_preflight_attempts_request_key" ON "enrollment_preflight_attempts"("request_id");

-- CreateIndex
CREATE INDEX "enrollment_preflight_attempts_server_idx" ON "enrollment_preflight_attempts"("server_id", "requested_at");

-- AddForeignKey
ALTER TABLE "enrollment_preflight_results" ADD CONSTRAINT "enrollment_preflight_results_attempt_fkey" FOREIGN KEY ("attempt_id") REFERENCES "enrollment_preflight_attempts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- The forms of the values: a fingerprint as the SSH layer prints it, a revision from 1, a hash in hex, and the closed
-- lists of the outcomes. Only a result that was `checked` has a verdict and a report; only a failed login has the reason
-- of the failure; only a refusal (nothing was sent) has an error code.
ALTER TABLE "enrollment_confirmations" ADD CONSTRAINT "enrollment_confirmations_check" CHECK (
    "destination_revision" >= 1
    AND "audit_seq" >= 1
    AND "fingerprint_sha256" ~ '^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$'
);
ALTER TABLE "enrollment_preflight_attempts" ADD CONSTRAINT "enrollment_preflight_attempts_check" CHECK (
    "destination_revision" >= 1
    AND "audit_seq" >= 1
    AND "fingerprint_sha256" ~ '^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$'
    AND "script_sha256" ~ '^[0-9a-f]{64}$'
);
ALTER TABLE "enrollment_preflight_results" ADD CONSTRAINT "enrollment_preflight_results_check" CHECK (
    "duration_ms" >= 0
    AND "audit_seq" >= 1
    AND "outcome" IN ('checked', 'login_failed', 'unreadable', 'refused')
    AND ("outcome" = 'checked') = ("verdict" IS NOT NULL)
    AND ("outcome" = 'checked') = ("report" IS NOT NULL)
    AND ("verdict" IS NULL OR "verdict" IN ('ready', 'blocked', 'incomplete'))
    AND ("outcome" = 'login_failed') = ("login_error" IS NOT NULL)
    AND ("outcome" = 'refused') = ("error_code" IS NOT NULL)
);
