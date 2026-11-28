-- Stored secrets go only to approved destinations (ADR 0051).
--
-- Preserve the previous configuration and history, but do not authorize a destination from mutable inventory.
-- Existing access entries have no grants and queued targets have no recorded revision. Existing panel connections
-- retain their settings and last check, but their token cannot be used until an authorized person saves the connection.

-- CreateEnum
CREATE TYPE "server_secret_purpose" AS ENUM ('ssh');

-- AlterEnum: a saved connection that has not been tested yet. Appended; nothing below uses it.
ALTER TYPE "panel_connection_state" ADD VALUE 'pending_check';

-- AlterTable
ALTER TABLE "servers" ADD COLUMN     "ssh_destination_revision" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "server_access" ADD COLUMN "binding_revision" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "server_access" ADD CONSTRAINT "server_access_binding_revision_check" CHECK ("binding_revision" > 0);
ALTER TABLE "command_run_targets"
    ADD COLUMN "ssh_destination_revision" INTEGER,
    ADD COLUMN "access_binding_revision" INTEGER;
ALTER TABLE "command_run_targets" ADD CONSTRAINT "command_run_targets_access_binding_check" CHECK (
    "access_binding_revision" IS NULL OR
      ("access_binding_revision" > 0 AND "access_id" IS NOT NULL AND "ssh_destination_revision" IS NOT NULL)
);

-- Do not infer where an already-recorded copy was placed, or which account placed it.
ALTER TABLE "server_artifacts"
    ADD COLUMN "ssh_destination_revision" INTEGER,
    ADD COLUMN "access_id" UUID,
    ADD COLUMN "access_binding_revision" INTEGER;
ALTER TABLE "server_artifacts" ADD CONSTRAINT "server_artifacts_destination_binding_check" CHECK (
    ("access_id" IS NULL AND "access_binding_revision" IS NULL AND
      ("ssh_destination_revision" IS NULL OR ("ssh_destination_revision" > 0 AND "destination" = 'system')))
    OR ("destination" = 'user' AND "ssh_destination_revision" IS NOT NULL AND "ssh_destination_revision" > 0
      AND "access_id" IS NOT NULL AND "access_binding_revision" IS NOT NULL AND "access_binding_revision" > 0)
);

-- Existing baseline runs are history, not evidence for the server's current destination.
ALTER TABLE "check_runs" ADD COLUMN "ssh_destination_revision" INTEGER;
CREATE INDEX "check_runs_server_destination_queued_idx" ON "check_runs"("server_id", "ssh_destination_revision", "queued_at" DESC);
ALTER TABLE "check_runs" ADD CONSTRAINT "check_runs_ssh_destination_revision_check" CHECK ("ssh_destination_revision" IS NULL OR "ssh_destination_revision" > 0);

-- AlterTable
ALTER TABLE "panel_connections" ADD COLUMN     "binding_source" VARCHAR(16) NOT NULL DEFAULT 'migration';
CREATE INDEX "panel_snapshots_connection_created_idx" ON "panel_snapshots"("connection_id", "created_at" DESC);

-- CreateTable
CREATE TABLE "server_secret_destinations" (
    "server_id" UUID NOT NULL,
    "secret_id" UUID NOT NULL,
    "purpose" "server_secret_purpose" NOT NULL,
    "approved_revision" INTEGER NOT NULL,
    "approved_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "approved_by_id" UUID,
    "source" VARCHAR(16) NOT NULL DEFAULT 'confirmed',

    CONSTRAINT "server_secret_destinations_pkey" PRIMARY KEY ("server_id","secret_id","purpose")
);

-- CreateIndex
CREATE INDEX "server_secret_destinations_secret_id_idx" ON "server_secret_destinations"("secret_id");

-- AddForeignKey
ALTER TABLE "server_secret_destinations" ADD CONSTRAINT "server_secret_destinations_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "servers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "server_secret_destinations" ADD CONSTRAINT "server_secret_destinations_secret_id_fkey" FOREIGN KEY ("secret_id") REFERENCES "secrets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Rules the schema language cannot express: the application checks them first, the database is the second wall.
ALTER TABLE "servers" ADD CONSTRAINT "servers_ssh_destination_revision_check" CHECK ("ssh_destination_revision" > 0);
ALTER TABLE "command_run_targets" ADD CONSTRAINT "command_run_targets_ssh_destination_revision_check" CHECK ("ssh_destination_revision" IS NULL OR "ssh_destination_revision" > 0);
ALTER TABLE "server_secret_destinations" ADD CONSTRAINT "server_secret_destinations_revision_check" CHECK ("approved_revision" > 0);
ALTER TABLE "server_secret_destinations" ADD CONSTRAINT "server_secret_destinations_source_check" CHECK ("source" IN ('confirmed', 'migration'));
ALTER TABLE "server_secret_destinations" ADD CONSTRAINT "server_secret_destinations_confirmed_check" CHECK ("source" = 'migration' OR "approved_by_id" IS NOT NULL);
ALTER TABLE "panel_connections" ADD CONSTRAINT "panel_connections_binding_source_check" CHECK ("binding_source" IN ('confirmed', 'migration'));
