-- Legacy checked_at rows record a comparison, not necessarily matching evidence.
ALTER TABLE "panel_snapshots" ADD COLUMN "equal_observed_at" TIMESTAMPTZ(3);

-- Start a read-order fence for existing connections without fast-default missing values.
ALTER TABLE "panel_connections"
    ADD COLUMN "snapshot_read_revision" BIGINT,
    ADD COLUMN "snapshot_applied_revision" BIGINT,
    ADD COLUMN "snapshot_published_revision" BIGINT;
UPDATE "panel_connections"
   SET "snapshot_read_revision" = 0, "snapshot_applied_revision" = 0, "snapshot_published_revision" = 0;
ALTER TABLE "panel_connections"
    ALTER COLUMN "snapshot_read_revision" SET DEFAULT 0,
    ALTER COLUMN "snapshot_read_revision" SET NOT NULL,
    ALTER COLUMN "snapshot_applied_revision" SET DEFAULT 0,
    ALTER COLUMN "snapshot_applied_revision" SET NOT NULL,
    ALTER COLUMN "snapshot_published_revision" SET DEFAULT 0,
    ALTER COLUMN "snapshot_published_revision" SET NOT NULL;
