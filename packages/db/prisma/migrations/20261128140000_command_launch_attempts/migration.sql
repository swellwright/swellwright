-- A command can reach SSH before its launch acknowledgement reaches Swellwright.
ALTER TABLE "command_run_targets" ADD COLUMN "launch_attempted_at" TIMESTAMPTZ(3);

-- Older runners did not mark the dispatch boundary. Treat any active target that might have been
-- claimed as uncertain. Do not infer a destination from today's inventory or change finished history.
UPDATE "command_run_targets"
SET "launch_attempted_at" = COALESCE("started_at", "last_contact_at", CURRENT_TIMESTAMP)
WHERE "state" IN ('pending', 'running')
  AND ("state" = 'running' OR "launched" OR "started_at" IS NOT NULL OR "last_contact_at" IS NOT NULL);
