-- Immutable records of the intent to place one copy of an artifact version on a server (ADR 0055). Nothing existing
-- is changed and nothing is backfilled: a copy that predates these tables simply has no attempt. The runtime login
-- gets SELECT and INSERT only (see the runtime ACL), so a record is never changed or released by the application.
--
-- Three tables, one invariant, enforced by the database and not by the writer: an attempt (the parent) cannot be
-- committed unless, at that commit, BOTH of its exact held entries exist (its final entry under the final role and its
-- witness entry under the witness role, with the namespace and key the attempt names) AND its receipt exists. The
-- three foreign keys from the attempt are DEFERRABLE INITIALLY DEFERRED, so the parent is written first and the
-- entries and the receipt follow in the same transaction; every entry has one (namespace, entry_key) in a single
-- unique registry, so a physical key is held by exactly one attempt in exactly one role. A privileged role that
-- drops these constraints is outside what the records protect.

-- CreateTable
CREATE TABLE "artifact_copy_attempts" (
    "id" UUID NOT NULL,
    "action_id" UUID NOT NULL,
    "server_id" UUID NOT NULL,
    "ssh_destination_revision" INTEGER NOT NULL,
    "destination" "artifact_destination" NOT NULL,
    "access_id" UUID,
    "access_binding_revision" INTEGER,
    "expected_uid" INTEGER NOT NULL,
    "name" VARCHAR(64) NOT NULL,
    "version" VARCHAR(32) NOT NULL,
    "file_name" VARCHAR(128) NOT NULL,
    "mode" INTEGER NOT NULL,
    "size" INTEGER NOT NULL,
    "sha256" VARCHAR(64) NOT NULL,
    "namespace" VARCHAR(255) NOT NULL,
    "final_role" VARCHAR(8) NOT NULL DEFAULT 'final',
    "final_key" VARCHAR(512) NOT NULL,
    "witness_role" VARCHAR(8) NOT NULL DEFAULT 'witness',
    "witness_key" VARCHAR(512) NOT NULL,
    "reserved_by_id" UUID,
    "reserved_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "artifact_copy_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "artifact_copy_holds" (
    "attempt_id" UUID NOT NULL,
    "role" VARCHAR(8) NOT NULL,
    "namespace" VARCHAR(255) NOT NULL,
    "entry_key" VARCHAR(512) NOT NULL,
    "held_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "artifact_copy_holds_pkey" PRIMARY KEY ("attempt_id","role")
);

-- CreateTable
CREATE TABLE "artifact_copy_receipts" (
    "attempt_id" UUID NOT NULL,
    "audit_seq" BIGINT NOT NULL,
    "binding_digest" VARCHAR(67) NOT NULL,
    "recorded_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "artifact_copy_receipts_pkey" PRIMARY KEY ("attempt_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "artifact_copy_attempts_action_id_key" ON "artifact_copy_attempts"("action_id");

-- CreateIndex
CREATE UNIQUE INDEX "artifact_copy_attempts_server_id_name_version_key" ON "artifact_copy_attempts"("server_id", "name", "version");

-- CreateIndex
CREATE UNIQUE INDEX "artifact_copy_attempts_id_namespace_key" ON "artifact_copy_attempts"("id", "namespace");

-- CreateIndex
CREATE UNIQUE INDEX "artifact_copy_holds_namespace_entry_key_key" ON "artifact_copy_holds"("namespace", "entry_key");

-- CreateIndex
CREATE UNIQUE INDEX "artifact_copy_holds_attempt_id_role_namespace_entry_key_key" ON "artifact_copy_holds"("attempt_id", "role", "namespace", "entry_key");

-- CreateIndex
CREATE UNIQUE INDEX "artifact_copy_receipts_audit_seq_key" ON "artifact_copy_receipts"("audit_seq");

-- AddForeignKey
ALTER TABLE "artifact_copy_holds" ADD CONSTRAINT "artifact_copy_holds_attempt_id_namespace_fkey" FOREIGN KEY ("attempt_id", "namespace") REFERENCES "artifact_copy_attempts"("id", "namespace") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "artifact_copy_receipts" ADD CONSTRAINT "artifact_copy_receipts_attempt_id_fkey" FOREIGN KEY ("attempt_id") REFERENCES "artifact_copy_attempts"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- The invariant: the reverse, deferred foreign keys. Prisma cannot express DEFERRABLE, so these are written here and
-- the schema describes the same keys (columns, referenced columns, RESTRICT) without it.
ALTER TABLE "artifact_copy_attempts" ADD CONSTRAINT "artifact_copy_attempts_final_hold_fkey" FOREIGN KEY ("id", "final_role", "namespace", "final_key") REFERENCES "artifact_copy_holds"("attempt_id", "role", "namespace", "entry_key") ON DELETE RESTRICT ON UPDATE RESTRICT DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "artifact_copy_attempts" ADD CONSTRAINT "artifact_copy_attempts_witness_hold_fkey" FOREIGN KEY ("id", "witness_role", "namespace", "witness_key") REFERENCES "artifact_copy_holds"("attempt_id", "role", "namespace", "entry_key") ON DELETE RESTRICT ON UPDATE RESTRICT DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "artifact_copy_attempts" ADD CONSTRAINT "artifact_copy_attempts_receipt_fkey" FOREIGN KEY ("id") REFERENCES "artifact_copy_receipts"("attempt_id") ON DELETE RESTRICT ON UPDATE RESTRICT DEFERRABLE INITIALLY DEFERRED;

-- Rules the schema language cannot express: the application checks them first, the database is the second wall.
-- A CHECK passes on NULL (unknown), so each branch names what must not be NULL instead of relying on a comparison.
ALTER TABLE "artifact_copy_attempts" ADD CONSTRAINT "artifact_copy_attempts_binding_check" CHECK (
    "ssh_destination_revision" > 0
    AND "expected_uid" >= 0
    AND (
        ("destination"::text = 'user' AND "access_id" IS NOT NULL AND "access_binding_revision" IS NOT NULL AND "access_binding_revision" > 0)
        OR ("destination"::text = 'system' AND "access_id" IS NULL AND "access_binding_revision" IS NULL AND "expected_uid" = 0)
    )
);
ALTER TABLE "artifact_copy_attempts" ADD CONSTRAINT "artifact_copy_attempts_artifact_check" CHECK (
    "name" ~ '^[a-z]([a-z0-9-]{0,62}[a-z0-9])?$'
    AND "version" ~ '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$'
    AND "file_name" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
    AND "file_name" !~ '\.\.'
    AND "sha256" ~ '^[0-9a-f]{64}$'
    AND "size" BETWEEN 1 AND 1073741824
    AND "mode" BETWEEN 1 AND 511
    AND ("mode" & 2) = 0
);
ALTER TABLE "artifact_copy_attempts" ADD CONSTRAINT "artifact_copy_attempts_namespace_check" CHECK (
    "namespace" ~ '^/' AND "namespace" !~ '[[:cntrl:]]'
);
ALTER TABLE "artifact_copy_attempts" ADD CONSTRAINT "artifact_copy_attempts_keys_check" CHECK (
    "final_key" <> "witness_key"
    AND "final_key" <> ''
    AND "witness_key" <> ''
    AND "final_key" !~ '[[:cntrl:]]'
    AND "witness_key" !~ '[[:cntrl:]]'
);
ALTER TABLE "artifact_copy_attempts" ADD CONSTRAINT "artifact_copy_attempts_roles_check" CHECK (
    "final_role"::text = 'final' AND "witness_role"::text = 'witness'
);
ALTER TABLE "artifact_copy_holds" ADD CONSTRAINT "artifact_copy_holds_role_check" CHECK ("role" IN ('final', 'witness'));
ALTER TABLE "artifact_copy_holds" ADD CONSTRAINT "artifact_copy_holds_entry_key_check" CHECK (
    "entry_key" <> '' AND "entry_key" !~ '[[:cntrl:]]'
);
ALTER TABLE "artifact_copy_receipts" ADD CONSTRAINT "artifact_copy_receipts_digest_check" CHECK (
    "binding_digest" ~ '^v1:[0-9a-f]{64}$'
);
ALTER TABLE "artifact_copy_receipts" ADD CONSTRAINT "artifact_copy_receipts_seq_check" CHECK ("audit_seq" > 0);
