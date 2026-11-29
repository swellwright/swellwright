# ADR 0052: Separate PostgreSQL owner and runtime logins

Status: accepted

## Context

The original Compose deployment used its database owner for migrations and the API
(ADR 0019). An application login does not need ownership, DDL, access to Prisma's
migration records, or the ability to bypass the audit chain's append-only triggers.
Splitting logins also means an upgrade must coordinate migrations and runtime
admission rather than start either process against an unknown schema.

## Decision

- PostgreSQL 17 has an existing schema/object owner for migrations and a separate
  restricted login for the API and its configured admin commands. The owner-side
  reconciler grants operation-specific rights on the known schema; it does not
  transfer ownership, grant broad schema/default access, or change the audit triggers.
  Runtime startup and readiness check the actual login, writability, catalog and
  effective grants. A failed check does not fall back to the owner.
- Run the coordinator once as Node PID 1 in a dedicated Linux PID namespace without
  an injected init or restart policy. Under one owner-session advisory lock it checks
  catalog and migration history/checksums, tests the independent runtime connection,
  runs Prisma with the pinned native engine, reconciles ACLs transactionally and
  admits a fresh runtime connection. This is not a full schema drift detector and
  does not make Prisma and ACL changes one database transaction.
- Bundled Compose keeps `sw` as owner and provisions or verifies `sw_app` on a
  dedicated cluster. An explicit installation UUID and paired database/role markers
  bind the runtime role to the catalog identities. The coordinator does not adopt
  an unmarked or replaced role or rotate a mismatched password. Database-level
  `PUBLIC` `CONNECT` and `TEMP` are unchanged; ACL reconciliation can revoke
  `PUBLIC` grants on the managed schema and its objects.
  The two direct logins use SCRAM and the protected internal network. The API
  receives explicit application settings and only its runtime database URL.
- External mode uses pre-provisioned owner and runtime logins; it does not provision
  roles or change database-level admission. Direct connections must name the same
  PostgreSQL primary, database and schema over already secured private transport.
  The coordinator currently requires `sslmode=disable`; direct PostgreSQL TLS is
  not part of the validated contract. An ordinary host shell, including Windows,
  is not a PID-1 launcher.
- In Compose the `migration` profile is not part of an ordinary restart. The
  authorized operator stops/fences clients, builds the image and runs the disposable
  migration job. The launcher starts the API only after this attempt succeeds.
  A maintenance assertion is not a database connection fence. A missing or ambiguous
  result does not authorize a retry: confirm job termination, absence of its sessions,
  and catalog/history consistency before a single new attempt. Namespace teardown
  cannot undo SQL already accepted by PostgreSQL.
- Existing volumes require a verified backup and owner credential rotation: the old
  API had the owner secret and changing `.env` does not rotate it. Logical restore
  uses a new, dedicated cluster, restores data and history as `sw` without old roles,
  ACLs or markers, and retains `SW_AUTH_KEY` and the independent audit checkpoint.
  See the [Compose runbook](../../deploy/compose/README.md) and
  [database job contract](../../packages/db/README.md#migration-job-linux).

## Alternatives and consequences

Keeping one owner login would make startup simpler but leave the application with
unneeded authority. Transferring existing tables to a new owner would complicate
cutover and restore without being needed for the role split. A long-running
migrator, a reusable exited container, and retry on a free advisory lock do not
provide evidence that the intended attempt succeeded. Separating the roles instead
requires controlled maintenance, dedicated credentials, and a verified restore path.

## Evidence and limits

The restricted fixtures and coordinator were exercised on disposable PostgreSQL 17.
A disposable fresh Compose run exercised the actual image, PID-1 job, refusal before
API start, removal of the one-shot containers, SCRAM for both logins, runtime
readiness/admin, API restart and a checksummed backup. Those checks are evidence
for the fresh path, not for a live release or deployment. Full restricted API,
existing-volume upgrade and logical restore acceptance are separate gates.
