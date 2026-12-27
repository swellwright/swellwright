-- The send result of M4a (ADR 0057, delivery slice 4a). A claim of a send now keeps the digest of a send token that
-- only its committed answer carried, and the winner of the claim records what its send did in a table of its own,
-- bound by its key to exactly that claim: its attempt, its run, its fence, its digest and its time. A holder after a
-- takeover can read the result and settle on it, but has no token, so it can never write one. Nothing existing is
-- changed and nothing is backfilled: the new column is nullable, and a claim written before has no digest and so no
-- way to a send result (nothing in the product wrote M4a records before this migration). The runtime login gets
-- SELECT and INSERT only on the new table (see the runtime ACL), and it refuses UPDATE, DELETE and TRUNCATE with the
-- routine of the M4a records.

-- AlterTable
ALTER TABLE "m4a_dispatches" ADD COLUMN "claim_digest" VARCHAR(67);

-- CreateTable
CREATE TABLE "m4a_send_results" (
    "attempt_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "fence" INTEGER NOT NULL,
    "claim_digest" VARCHAR(67) NOT NULL,
    "dispatched_at" TIMESTAMPTZ(3) NOT NULL,
    "answer" JSONB NOT NULL,
    "recorded_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "m4a_send_results_pkey" PRIMARY KEY ("attempt_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "m4a_dispatches_claim_key" ON "m4a_dispatches"("attempt_id", "run_id", "fence", "claim_digest", "at");

-- AddForeignKey
ALTER TABLE "m4a_send_results" ADD CONSTRAINT "m4a_send_results_claim_fkey" FOREIGN KEY ("attempt_id", "run_id", "fence", "claim_digest", "dispatched_at") REFERENCES "m4a_dispatches"("attempt_id", "run_id", "fence", "claim_digest", "at") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Only a claim has a digest, of the form of the store's digests. A result follows its claim and has the digest of it
-- (the key above), so an abandonment, a claim without a digest and another fence have none.
ALTER TABLE "m4a_dispatches" ADD CONSTRAINT "m4a_dispatches_claim_digest_check" CHECK (
    "claim_digest" IS NULL
    OR ("kind" = 'claimed' AND "claim_digest" ~ '^v1:[0-9a-f]{64}$')
);
ALTER TABLE "m4a_send_results" ADD CONSTRAINT "m4a_send_results_check" CHECK (
    "recorded_at" >= "dispatched_at"
    AND "fence" >= 0
    AND "claim_digest" ~ '^v1:[0-9a-f]{64}$'
);

-- Append-only, like the other M4a records.
CREATE TRIGGER "m4a_send_results_append_only" BEFORE UPDATE OR DELETE ON "m4a_send_results" FOR EACH ROW EXECUTE FUNCTION "m4a_records_refuse_change"();
CREATE TRIGGER "m4a_send_results_no_truncate" BEFORE TRUNCATE ON "m4a_send_results" FOR EACH STATEMENT EXECUTE FUNCTION "m4a_records_refuse_change"();
