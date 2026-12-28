# packages/db

The schema now also supports the phase-2 and phase-3 features listed in
[current project status](../../docs/en/project-status.md). The introductory model list below is historical;
`prisma/schema.prisma` and its migrations are authoritative for the current models.

The Prisma schema, the SQL migrations and the database client shared by the API and the worker. Decisions: [ADR 0013](../../docs/adr/0013-prisma-for-the-data-layer.md). Data model design: `docs/en/design/02-data-model.md`.

Status: `User`, `Credential` (password hash, sealed TOTP secret, lockout counters), `RecoveryCode`, `Session` (with `elevated_until` for step-up, [ADR 0017](../../docs/adr/0017-step-up-authentication.md)), `Invitation` (the one open invitation of a user, [ADR 0016](../../docs/adr/0016-users-invitations-and-credential-reset.md)) and `AuditEvent` (the append-only audit chain; its migration installs triggers that refuse update, delete and truncate, [ADR 0015](../../docs/adr/0015-permissions-and-the-audit-chain.md)). `VaultMeta` and `Secret` (the vault, [ADR 0018](../../docs/adr/0018-the-vault-key-hierarchy-and-its-first-slice.md); only ciphertext and wrapped keys are stored). Raw SQL in a test must name the schema of the isolated database (`isolated.schema`): the client qualifies its own queries, raw SQL is not.

`@swellwright/db/testing` makes a database of its own for a test file (a fresh schema with every migration applied); it is for tests only.

## Use

```ts
import { Database } from '@swellwright/db';

const db = new Database({ url: process.env.SW_DATABASE_URL });
await db.assertRuntimeReady(); // the runtime policy and shipped migrations match
await db.client.user.findMany();
await db.close();
```

Create one `Database` per process and share it. `assertReady` is the migration-only check for
owner-side tools and legacy test injections. `/ready` reports `MIGRATIONS_PENDING` or
`SCHEMA_AHEAD` for a migration-version mismatch.

Configured API and admin commands call `Database.assertRuntimeReady()` before initializing
the application or accessing data. It uses the application pool, not the migrator connection.
The runtime must be the authenticated login, still in its original role, and match the scoped
ACL policy below. The readiness endpoint checks again without caching successful results;
overlapping PostgreSQL checks share the same work. The probe has a transaction-local statement
timeout and discards its checked-out connection on failure. Only short reason codes are
reported. Liveness remains independent of PostgreSQL.

The probe also checks effective database `CONNECT` (including `PUBLIC`) on an already
authenticated connection, and refuses recovery servers and sessions whose
`default_transaction_read_only` is on. It never writes to test writability. Changing a role's
default settings does not change existing sessions; reconnect the application to pick them up.
The owner-side ACL primitive does not set or require `CONNECT`: provision access separately
before starting the application.

The application database schema is the `schema` query parameter of the database URL, defaulting
to `public`; Prisma model operations and the migration-history check use that schema explicitly.
This does not change unrelated unqualified raw SQL. The admission check does not provision roles,
remove database `TEMP` or global grants, audit other schemas, or fence privilege changes after a
successful check. Deployment provisioning and any cluster-wide restrictions must be managed separately.

## Scoped runtime ACLs

`applyRuntimeAcl(pgClient, { schema, runtimeRole, mode })` is an owner-side primitive, not a
migration runner or a startup check. Call it on a dedicated client inside an open transaction
as the owner of the named schema and its migrated objects. In `public`, the PostgreSQL 17
`pg_database_owner` schema ownership also works for the database owner. The runtime must be a
separate login with no role memberships, database CREATE, or privileged role attributes.
Roles and connection credentials are provisioned separately; the primitive does not depend on role names.

Use `mode: 'managed'` after migrating the target schema. The runtime receives only the
three SELECT columns used for readiness on `_prisma_migrations`. `mode: 'fixture'` is for a
fresh schema built from the SQL files without migration history, and refuses a history table.
Both modes reconcile and verify `PUBLIC` and direct runtime ACLs on the known schema, tables,
table columns and audit trigger function. They do not change ownership or either audit trigger.
Unexpected relations, routines or rewrite rules, missing or wrongly owned objects, incompatible
trigger metadata, and explicit owner defaults granting in-scope rights to the runtime role or
`PUBLIC` cause refusal. The audit routine check validates catalog metadata, not the function body.
Grants to `PUBLIC` or the runtime must come from the catalog owner of each object (the table owner
for columns). A grant from any other role causes refusal before ACL edits; revocation uses
`RESTRICT`, not `CASCADE`. Default ACLs are not rewritten; a global default may affect other
schemas. A failed application rolls back to its savepoint. The caller owns the outer commit or
rollback.

Serialize migration and ACL changes and keep the runtime stopped until reconciliation commits.
This is not a check of the whole database, active sessions, enum ACLs, other schemas, or grants made
after commit. In particular, PostgreSQL can give a future routine `PUBLIC` EXECUTE by default;
reconciliation covers only the current audited function. Keep the migrated catalog, ACL registry
and the PostgreSQL integration test together when changing the database schema.

The ACL integration test requires `SW_TEST_RUNTIME_ACL_DATABASE_URL` for a **disposable PostgreSQL
17 database** with an administrator that can create test roles and schemas and switch to the test
role. It is separate from `SW_TEST_DATABASE_URL` and is skipped when not explicitly configured.
The configured API/CLI integration test (`apps/api/dist/runtime-database.integration.test.js`)
also requires `SW_TEST_RUNTIME_DATABASE_URL`, a separately provisioned, unprivileged login to the
same disposable database. Its fixture commits a private test schema and ACLs so the runtime can
authenticate independently; it does not provision that login. Legacy API fixtures still inject
their database directly without a configured URL.
To exercise `CONNECT` revocation in the integration test, provision only a direct owner
`CONNECT` grant without grant option for the runtime login and no `PUBLIC` `CONNECT` on the
disposable database. The test temporarily revokes and restores that direct grant; it skips
this subtest rather than changing `PUBLIC` or any unrelated ACLs.
Run that file serially with any other tests using the same runtime login and database.

### Everyday API test fixtures

With both explicit URLs above, the shared API fixtures apply the migrations and ACLs on a
disposable schema using the owner. Each application actor (initial, restart, joined worker,
and independent overlap transaction) opens and admits its own runtime connection. A fixture
never retries a failed runtime admission with the owner. Configure both URLs or neither:
one URL on its own is a configuration error even when `SW_TEST_DATABASE_URL` is present.
With neither, `SW_TEST_DATABASE_URL` alone selects the legacy owner-only run for local
development; that run is not evidence about the runtime grants.

For the managed API admission test, `SW_TEST_CONNECT_RUNTIME_URL` can select a
dedicated restricted login on the same disposable database. CI uses it to test
`CONNECT` revocation without interrupting other fixtures. Grant this login direct
`CONNECT` from the owner, with no `PUBLIC CONNECT`. Do not share it with concurrent
tests or with a running application.

Use `withOwner` only for privileged fixture work. The existing audit trigger and damaged
history scenarios, snapshot-content corruption, invitation expiry injection, and
the dashboard's deliberately unavailable table use it. The API that consumes those
fixtures still uses its ordinary actor. The DB migration/schema tests and the API's
migration-only readiness smoke test keep their original owner-side purpose.

## Migration job (Linux)

Launch a dedicated, one-shot job. The launcher must provide a private Linux PID
namespace for that job and execute `node packages/db/dist/migrate-runtime-cli.js`
directly as its PID 1, with no script arguments and no automatic restart. Do not
use `docker exec`, host/shared PID mode, a shell or `pnpm` as a parent, or an
injected init process. The CLI rejects non-Linux, non-PID-1 and extra-argument
invocations before parsing URLs or connecting. PID 1 alone does not verify that
the namespace is dedicated; that is the launcher's responsibility. No environment
setting bypasses this check. The CLI does not load an env file. Its environment
must include:

| Variable | Purpose |
| --- | --- |
| `SW_DB_MIGRATION_MODE` | `external` for pre-provisioned PostgreSQL 17, or `bundled` for the dedicated installation described below. |
| `SW_DB_RUNTIME_STOPPED=1` | Confirm maintenance mode: stop the API and other runtime clients before invoking the coordinator and keep them stopped on failure. |
| `SW_DATABASE_OWNER_URL` | Existing schema and object owner, also the Prisma migrator. Never give this variable to the API. |
| `SW_DATABASE_URL` | Separate application login. In external mode it must already have `CONNECT`; in bundled mode the job provisions it. The same URL goes to the API. |
| `SW_DB_BUNDLED_INSTALLATION_ID` | For bundled only: persistent lowercase version-4 UUID identifying the dedicated installation. This is not a password. |

Both URLs must point directly to the same single PostgreSQL primary, database and
existing schema (`schema` defaults to `public`). The coordinator requires canonical
ASCII database, role and schema names (`[a-z_][a-z0-9_]{0,62}`), without escapes
in those names. This restriction does not change the application client's schema
support. Only `schema` and explicit `sslmode=disable` are accepted: use this mode
only over already secured private transport. Direct TLS in the coordinator is
pending validation of the native engine, not silently downgraded. Use a direct
endpoint, not a pooler, load-balanced endpoint or server selected by libpq
environment overrides. The coordinator rejects inherited `PG*` settings and
disabled Node TLS verification.

### Bundled provisioning and restore

Use `bundled` only for the installation's dedicated stock PostgreSQL 17 cluster,
initialized with `sw` as the bootstrap superuser and owner of `swellwright`; the
managed schema is `public`. No other login or non-stock database is admitted.
These catalog checks are safeguards, not proof that this is your cluster. The
launcher must positively select the installation's DB/volume and retain its
installation UUID. Matching DNS, database or role names alone never authorize
use of bundled mode on an external or shared cluster.

Provide `sw_app` in `SW_DATABASE_URL` with a separately generated, persistent
32–128 character ASCII base64url password (letters, digits, `-`, `_`; no
percent escapes). New installs should generate at least 32 random bytes and
encode them as unpadded base64url. The owner URL must carry a nonempty printable
ASCII password; URL escapes must be valid. The coordinator compares the decoded
passwords and rejects reuse, including when the owner URL escapes some of the
same characters. External URL handling is unchanged. The launcher must enforce
SCRAM password authentication for both actual logins on the job's database
connections, not `trust` or passwordless auth: comparing URLs does not prove
the owner password is correct. The job does not read the owner verifier or
change `pg_hba.conf`. Keep the owner URL and installation UUID
out of the API environment. Pass the runtime URL to both the job and API,
and never put either URL on a command line.

After the read-only catalog/history checks, with the same owner session and
outer mutex, bundled either creates `sw_app` or verifies its existing binding.
Creation requires both an absent role and an unmarked database. One transaction
creates the restricted role, grants it direct non-grantable `CONNECT` to this
database and adds matching database and role comments. Both record the
installation UUID, cluster system identifier, and database, owner and runtime
role OIDs. The role must not have effective `SELECT` on the system password
column, whether granted at table or column level, directly or via `PUBLIC`.
The job reads only binding metadata until both markers, OIDs and role policy
match, then checks the configured runtime secret against that bound role's
SCRAM verifier. It never adopts, repairs, reassigns or rotates an existing role.
Creation SQL contains a SCRAM verifier, not plaintext. Privileged PostgreSQL
statement/audit logging may still capture sensitive DDL; restrict its collection
and access. The coordinator does not log SQL, passwords or verifiers. Provisioning does not
change `PUBLIC`, `TEMP`, other databases, default ACLs, or existing ownership.

Physical restore is supported only when it preserves the full bound cluster and
its identities, using the same installation UUID and password. For a logical
restore, use a new dedicated cluster initialized with `sw`, a clean database
without the old database comment, and neither a pre-created `sw_app` nor imported
global roles. Restore application objects and data as `sw`, without old owner
or ACL restoration or database-level metadata, and select a new installation
UUID and runtime secret. The restored managed catalog/history still has to
pass the normal checks. A copied marker, replaced role, or lone marker is
refused; do not delete markers to recover. Keep clients stopped and use a
separately verified recovery or restore procedure.

One dedicated owner session sets a trusted search path before inspecting the catalog
or acquiring a database-wide advisory mutex without waiting. Preflight is read-only.
It checks the authenticated database, ownership, runtime role policy, owner defaults
and the managed catalog before reading migration history. Supported starting layouts
are an empty schema, the current catalog, the predecessor through
`20261129160000_panel_snapshot_equality` (before the three `artifact_copy_*` tables),
the predecessor through `20261128140000_command_launch_attempts` (before
`equal_observed_at`), and the previously supported layout through
`20261126140000_secret_destinations` (before `launch_attempted_at`). Each populated
layout requires exactly the matching set of successfully applied SQL checksums, and
every predecessor lacks all three copy tables: some of them without the rest is refused.
The M4a records (ADR 0057) add the predecessors through `20261201000000_artifact_copy_attempts`
(no M4a table), through `20261227000000_m4a_records` and through `20261228000000_m4a_send_results`
(the send results without the two plain indexes of the reads that `20261228120000_m4a_read_indexes`
adds); each must match its exact M4a catalog (`m4a-catalog.ts`), the indexes included. While that
migration is ahead, a schema in which any relation already has the name of one of its indexes is refused in preflight.
In the current catalog `artifact_copy_attempts`, `artifact_copy_holds` and
`artifact_copy_receipts` (ADR 0055) must match their columns and defaults, CHECK
expressions, primary keys, unique indexes and every foreign key exactly (referenced
columns, RESTRICT, and the deferrability of the three keys from an attempt to its exact
entries and its receipt that make the database refuse a parent without them), with no extra constraint, index, trigger or rule; the
runtime login receives `SELECT` and `INSERT` on them and nothing else. The runtime
login attests the same catalog itself, read-only, in `assertRuntimeReady()` (after the
history check): a database whose history and grants are right but whose unique index,
CHECK or foreign key on these tables is missing or changed is refused as
`DATABASE_ACL_INVALID`. The catalog
check verifies
the `panel_snapshots` column definitions, primary key and absence of other local
constraints. Independently it verifies the permanent, owner-managed
`panel_connections` write target, including its columns, known indexes and
constraints (the primary key, token foreign key and canonical binding-source
check). The three revision columns must be present together or absent together
as determined by the migration history. The equality and revision columns
must not carry an `atthasmissing` value, even
when the current default expression matches the declared schema. On both
predecessors, preflight also compares all five `command_run_targets`
CHECK constraints against their PostgreSQL 17 canonical expressions and metadata
using the target relation's catalog OID under the trusted search path.
An older, partial, unfamiliar or failed migration history is not adopted; arrange
a separately checked upgrade or recovery first. The structural check is not a full
schema diff, a function-body review, or a check of unrelated database objects.

The independent runtime session also sets a trusted search path first. It checks the
actual database and must see a per-run lock witness before any migrations. This
witness compares the two JS service connections, **not** the native Prisma session.
The pinned Prisma wrapper applies migrations using only the owner URL, handing Prisma
the absolute path of the exact platform engine it just verified. The coordinator then
rechecks the catalog before reading history and reconciles ACLs in one owner transaction.
The owner compares each recorded checksum with the lowercase SHA-256 of the exact
shipped `migration.sql` bytes, before Prisma on populated layouts and again after
deploy before ACL changes. The coordinator does not normalize LF/CRLF or accept
alternate historical encodings; a mismatch requires separate verification, not an
edit to the migration or its history. The runtime login cannot read checksums.
Only after commit can a new runtime connection run the normal `assertRuntimeReady()`
gate. The owner session retains the lock through this gate; closing it releases both locks.

Prisma has a five-minute deadline. A termination signal, lost owner session,
deadline, abnormal wrapper exit, or surviving process group after an otherwise
successful wrapper prevents ACL reconciliation and runtime admission. The
coordinator sends `SIGKILL` to the migration group and waits up to three seconds
to observe that the group is gone. Wrapper exit alone is not that observation.
If cleanup cannot be verified, the job fails with `JOB_UNCLEAR` and PID 1 exits.
When the namespace init exits or is killed, Linux tears down the dedicated
namespace. Neither group cleanup nor namespace teardown rolls back SQL that
PostgreSQL has already accepted.

Do not start the API on a nonzero exit. Busy or refused preflight has not run
Prisma. A Prisma failure may leave its normal migration history; handle a failed
migration before retrying. ACL failure rolls back that transaction, not already
applied migrations. Failed post-commit admission returns nonzero with committed ACLs
intact. After any uncertain outcome, a single authorized launch controller must
keep runtime clients stopped, confirm that the previous job and its PostgreSQL
sessions are gone, and check the catalog and migration history before retrying.
A free advisory lock and the maintenance flag do not establish those conditions.
The maintenance flag is an assertion, not a PostgreSQL connection fence. External mode
does not alter database `CONNECT`/`TEMP` or create roles. Bundled provisioning commits
before the independent runtime login, so a later login or migration failure can leave
a bound role; retry with the same identity and secret only after resolving the cause.
Neither mode adopts roles, rotates credentials, transfers ownership or rewrites
default ACLs. Use this coordinator for all concurrent
deployment actors targeting this database; a manual Prisma run or an independent
administrator is not fenced by the outer mutex.

The Linux integration test `dist/migration-driver.integration.test.js` calls
the coordinator and its real production ports directly (not the PID-1 CLI). It requires
`SW_TEST_MIGRATION_OWNER_URL` and `SW_TEST_MIGRATION_RUNTIME_URL` for a separate
disposable PostgreSQL 17 database and a preinstalled pinned engine; the owner must
be able to create and remove the test schema. The upgrade case that keeps a written send claim also inserts its
fixture row with `session_replication_role = replica`, so the owner needs the right to set it: a superuser, as in CI,
or `GRANT SET ON PARAMETER session_replication_role`. Run it in a disposable test job.
The upgrade cases prepare each populated predecessor with the pinned native
engine and unchanged migrations. They verify refusal before deploy for
unexpected CHECK constraints, a changed binding-source check, a nonpermanent
write target, a column not backed by matching migration history, a wrong
checksum, and a fast-default missing value no longer visible
as a default in the catalog. They also verify the launch-attempt backfill
and that upgrading snapshot history leaves `equal_observed_at` null and
starts existing connections' read revisions at zero. A further case upgrades the
populated predecessor of the copy-intent migration (with an existing `server_artifacts`
row), checks that nothing is backfilled and that the runtime login can read and append
the three tables but not update, delete or truncate them, that under that login the database
refuses a user binding with a NULL revision, a malformed version, equal keys, a parent alone,
entries in the wrong roles and a missing receipt, and that a stray one of the three is refused
before deploy. `dist/copy-catalog.integration.test.js`
(with `SW_TEST_DATABASE_URL`) applies the shipped migrations to an isolated schema and
checks that the attestation passes and refuses each of twenty-seven dropped or changed walls (an index, a CHECK, a foreign key made
immediate or not deferred, a role default, and so on).
For bundled acceptance, start a new stock disposable cluster for each run of
`dist/bundled-provisioning.integration.test.js`, with `SW_TEST_BUNDLED_OWNER_URL`,
`SW_TEST_BUNDLED_RUNTIME_URL`, and `SW_TEST_BUNDLED_LAYOUT=fresh` or `populated`.
The test creates the owner-only data in populated mode using pinned Prisma.
Dispose of the whole test cluster afterward; do not point the test at a deployment.
Launcher acceptance is separate: use an inert waiting fixture in a dedicated
Docker job to verify `SIGTERM`, loss of PID 1, and abnormal wrapper exit. Check
that there is no remaining fixture process and no continuation to the simulated
next phase. Also check that the real CLI refuses an ordinary child invocation.

## Commands (from the repository root)

| Command                                    | What it does                                                          |
| ------------------------------------------ | --------------------------------------------------------------------- |
| `pnpm run db:migrate:deploy`               | Applies the committed migrations for owner-side schema and test work. |
| `pnpm run db:migrate:dev -- --name <name>` | Creates a migration from a schema change (needs a database).          |
| `pnpm run db:status`                       | Shows which migrations are applied.                                   |
| `pnpm run db:schema:check`                 | Fails when the database built from the migrations differs from the schema. |
| `pnpm run db:generate`                     | Regenerates the client (the package build does it too).               |

The database commands read `SW_DATABASE_URL` from the environment or from `.env` at the
repository root. Give schema commands the owner URL only in their own environment; the
root API `.env` must not contain it. Production uses the coordinated migration job above,
not these standalone owner commands.

## The schema engine and its pinned checksums

`migrate` runs a native binary, the Prisma schema engine. The Prisma CLI downloads it on first use, so `pnpm install --ignore-scripts` does not cover it. `scripts/prisma.mjs` therefore checks it against `engine-checksums.json` before any command that can run it, and deletes it on a mismatch.

After upgrading Prisma, pin the new binaries:

1. Take the engine commit from `@prisma/engines-version` (the part after the last dot of its version) and put it into `engine`.
2. For every platform in `sha256`, download `https://binaries.prisma.sh/all_commits/<commit>/<platform>/schema-engine.gz` (`schema-engine.exe.gz` for `windows`), unpack it and compute the SHA-256 of the unpacked file. The published `schema-engine.sha256` next to it must agree.
3. To add a platform, do the same for it. Its name is the part of `schema-engine-<platform>` the CLI puts into `node_modules/@prisma/engines`.
