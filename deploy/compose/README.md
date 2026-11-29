# deploy/compose

Docker Compose files. The decisions are in [ADR 0019](../../docs/adr/0019-container-image-and-deployment.md); the design is `docs/en/design/09-ops-docker.md`.

| File | What it is |
| --- | --- |
| `docker-compose.yml` | Swellwright with PostgreSQL and Valkey, built from this checkout. For running it. |
| `.env.example` | The settings of that stack. Copy it to `.env`, set the two database passwords, installation UUID, authentication key, setup token and proxy trust. |
| `pg_hba.conf` | The dedicated database's SCRAM-only authentication rules, used for fresh and existing volumes. |
| `migrate-and-start.sh` | Launch one disposable migration job and start the API only if that attempt succeeds. |
| `backup-db.sh` | Write a logical database backup to a new private directory and mark it complete after a successful transfer. |
| `docker-compose.dev.yml` | Only PostgreSQL and Valkey on `127.0.0.1`, for developing on the host. Not a deployment. |

## Fresh installation

Use Docker with Linux containers and Compose v2, and put a TLS reverse proxy in front (see `deploy/nginx`). This stack owns a dedicated PostgreSQL 17 cluster. Do not attach other workloads to its internal `backend` network or publish PostgreSQL or Valkey. The migration and runtime URLs intentionally use `sslmode=disable` **only** on that protected network. For an external cluster, see the separate [migration job contract](../../packages/db/README.md#migration-job-linux).

These commands are for a new, empty installation. If `pgdata` already contains a database, follow [the cutover](#cut-over-an-existing-volume) or [the maintenance procedure](#build-migrate-and-start) instead.

```sh
cd deploy/compose
umask 077
cp .env.example .env
# Fill in the protected .env as described below; do not print its contents.
docker compose --profile migration config --quiet
docker compose up -d --wait postgres valkey
```

Confirm that there are no application clients or outstanding jobs, then follow [Build, migrate and start](#build-migrate-and-start).

| Setting | Use |
| --- | --- |
| `POSTGRES_PASSWORD` | Owner/migrator `sw` password. Use an independently generated hex secret (`openssl rand -hex 32`). PostgreSQL and the one-shot job receive it; the API does not. |
| `SW_DATABASE_RUNTIME_PASSWORD` | Different password for restricted `sw_app`; 32–128 base64url characters, e.g. independently generated with `openssl rand -hex 32`. The job provisions it and the API uses it. Save it for reapply. |
| `SW_DB_BUNDLED_INSTALLATION_ID` | Lowercase version-4 UUID (`node -p 'crypto.randomUUID()'`). Save this identifier with the installation; reuse it with the same bound cluster. |
| `SW_AUTH_KEY`, `SW_SETUP_TOKEN` | Keep the 32-byte base64 authentication key in secure backup. Use a fixed one-time setup token on a fresh install and remove it after creating the app owner, applying the change during maintenance. Do not set a new setup token for populated upgrades or restores. |
The API container has a read-only filesystem and no capabilities and runs as a normal user. Only the API port is published, on loopback by default (`SW_LISTEN`). Once `/api/v1/ready` returns 200, use the console through the proxy to enter the one-time setup token.

**Compose refuses to start with missing or empty `SW_TRUSTED_PROXIES`.** Behind a proxy, set it to the proxy's exact peer address as seen by the API, or an exclusive proxy CIDR. A proxy running on the Docker host may appear as the bridge gateway rather than loopback. Make the proxy overwrite the forwarded header (see `deploy/nginx`). Do not trust `uniquelocal`, a whole shared bridge, or the plugin network: sidecars reach the same API port. Set `false` only for direct access, such as the CI smoke stack. Behind a proxy with trust disabled, all clients share its source limits: five wrong passwords for the same account can delay a legitimate login even when every request carries a different forwarded address. The API warns once if it ignores `X-Forwarded-For` from a private peer.

Compose uses `.env` for interpolation, not as an API `env_file`. The invoking shell takes precedence over `.env` for Compose interpolation and by-name environment values, including credentials and explicit feature overrides. Use a controlled shell and review overrides without dumping values. The API receives only its explicit settings, including the generated `sw_app` URL and bundled Valkey address. Optional API settings are passed through by name; absence keeps the default, and an explicit empty value is interpreted by the API as before. The template fixes `NODE_ENV=production`, `SW_HTTP_HOST=0.0.0.0`, `SW_HTTP_PORT=3000` and `SW_WEB_DIR=/app/web` regardless of shell or `.env` values. Change `SW_LISTEN` to adjust the host port or address. Outside-allowlist settings (including arbitrary `PG*` or Node process options) are not forwarded. Review previously inherited settings before cutover.

Set image metadata (`SW_VERSION`, `SW_COMMIT`, `SW_BUILD_TIME`, `SW_BUILD_NUMBER`, `SW_GIT_BRANCH`, `SW_GIT_COMMIT`) as build arguments, not API runtime overrides. The production template accepts them at build time from the Compose environment. Rebuild to change them; an unset argument leaves the Dockerfile default in place. The server also asks `api.github.com` once a day for the newest release and the star count; `SW_UPDATE_CHECK=off` in `.env` stops that.

## Cut over an existing volume

1. Schedule downtime. Verify the existing Compose project, host, `pgdata` and `valkeydata` volume identities and database version; keep the same project/volumes for an upgrade. Record the source image and configuration for rollback. Block ingress and stop scheduled jobs and other writers. Save an independent [audit checkpoint](../../docs/adr/0025-audit-export-and-checkpoints.md) securely off-host, then stop the old API, any old migrate container, admin CLI jobs and all other database/cache clients. Prevent automation or external clients from reconnecting. `depends_on` does not stop an already running API. Confirm the old containers and old client sessions are gone and take tested PostgreSQL and Valkey backups of the quiescent installation; keep the original `SW_AUTH_KEY` and checkpoint with the backup set (separately protected). Do not remove or replace either volume.
2. **Before switching the PostgreSQL container to the new template**, use the known old administrative connection while all other clients stay stopped. Treat its owner password as exposed to the old API. Generate a new hex owner password and rotate it directly in PostgreSQL. For example, with the old template, open an interactive `docker compose exec postgres psql -X -U sw -d swellwright` session (use `-W` if the old setup requires a password); enter `SET password_encryption = 'scram-sha-256';`, then `\password sw`, and use its hidden prompt. Keep recovery access until verified. Do not use a SQL password literal, shell argument or command transcript. Close the session when done. Changing `POSTGRES_PASSWORD` in `.env` or setting `POSTGRES_*` initialization options **does not** rotate an existing PostgreSQL password. Privileged statement/audit logging may capture verifier material; restrict collection and access before rotating.
3. Keep ingress and clients stopped. Remove the stopped legacy API and migrate containers with the old template (`docker compose rm -f swellwright migrate`) so the API's old environment is not retained in a container. Switch to this checkout, update protected `.env` with the rotated `POSTGRES_PASSWORD`, a new independent runtime password and a new installation UUID for the first cutover. Retain `SW_AUTH_KEY` and the existing supported API options. Check for conflicting overrides in the launching environment without dumping it. Start **only** the backing services and test the rotated owner login:

   ```sh
   docker compose config --quiet
   docker compose up -d --wait postgres valkey
   docker compose exec postgres psql -X -W \
     'host=postgres port=5432 dbname=swellwright user=sw sslmode=disable require_auth=scram-sha-256' \
     -Atc 'SELECT session_user'
   ```

   Wait for PostgreSQL to be healthy before probing. Require a new TCP connection as `sw` with the rotated credential and refusal of the previous credential on the same path. If either outcome is wrong, **leave the API stopped** and resolve or restore under maintenance. Do not relax HBA to get past a failure. For a populated volume the mounted `pg_hba.conf`, not the initialization environment, enforces SCRAM. Check that it is active and that there are no extra connection paths or writers.
4. Follow [Build, migrate and start](#build-migrate-and-start) once. The coordinator uses the same SCRAM-only path for `sw` and `sw_app`; it creates `sw_app` if absent and verifies actual runtime authentication before admitting it. Do not pre-create `sw_app`. Confirm `/api/v1/ready`, restored operability and audit continuity before restoring ingress. An independently prompted TCP probe with `user=sw_app` and `require_auth=scram-sha-256` can confirm the runtime login; neither password belongs in the command.

If rotation or cutover fails, keep traffic and writers stopped. Do not put the retired password back into service. Roll back only with the verified pre-cutover recovery set, a compatible image/catalog, and a fresh rotated owner credential; verify login and audit continuity in isolation before reopening. A rollback to the old API again gives that API owner access, so it is a separate, explicitly authorized recovery, not a normal retry.

## Build, migrate and start

Use one trusted Docker operator or launch controller. For subsequent upgrades, stop ingress, run `docker compose stop swellwright`, stop admin CLI, workers and all other clients, and prevent reconnects. Take backups for upgrades. Make sure all old client sessions are gone, no earlier migration is outstanding, and only the healthy backing services are running. `pg_isready` is not an authentication check. Keep clients stopped during the job. From the selected project's Compose directory, using the same project and configuration for all commands:

```sh
# SW_MIGRATION_RECORD_DIR must already name a private local directory outside the build context.
docker compose --profile migration build migrate swellwright &&
  sh ./migrate-and-start.sh --clients-stopped "$SW_MIGRATION_RECORD_DIR"
```

Keep the build and launch joined by `&&`: if the build fails, the launcher must not run against a previously built tag. Do not rebuild or retag the image during the launch. The launcher records the unique job name before starting `docker compose --profile migration run --rm -T --interactive=false --no-deps -e SW_DB_RUNTIME_STOPPED=1 --name <job> migrate`. Node runs directly as PID 1; the maintenance assertion is not inherited from `.env` and does not fence connections. The launcher saves the exit status and sanitized coordinator outcome before it runs `docker compose up -d --no-build swellwright`. It requires both exit zero and the coordinator's success message. Only the backing services are Compose dependencies of the API; the launcher does not reuse another container's migration result. Use `/api/v1/ready` to confirm readiness before restoring ingress; the launcher confirms the Compose start command, not application readiness.

Leave the `migration` profile disabled for ordinary operations; never use `up`, `restart`, `exec` or `start` to launch `migrate`. Once a version is admitted, `docker compose restart swellwright` restarts only the API; it does not run migrations or reload changed Compose settings. For changes to an already admitted version's API settings, recreate only that service with `docker compose up -d --no-build swellwright` after confirming the image and database are unchanged. Docker administrators are trusted: a manual API start against an already admissible database is possible, and the API's own database startup admission still applies on every start.

## Failed or uncertain launch

Keep the same project, volumes, installation UUID and runtime password on a bound cluster. The job refuses an unmarked or replaced role, inconsistent binding, unexpected catalog, or wrong password; do not delete roles or markers, hand-edit migration history, run raw Prisma, or share the job's PID namespace.

On a nonzero or unknown migration outcome, do not start the API. Keep clients stopped and ingress closed. Preserve the attempt record; use the recorded job name, `docker compose ps -a` and restricted Docker diagnostics that show only state, not environments. Confirm that the **original** job has terminated and its PostgreSQL sessions are gone. Have an authorized DBA verify the database, catalog, migration history/checksums and bindings against the intended image and recovery point before any retry. A free mutex, a disconnected launcher, or the maintenance flag cannot establish that accepted SQL rolled back. Provisioning can commit before a later failure, and a failed migration may leave a recorded failure. There is no automatic retry. Correct the cause, retain the binding if committed, and authorize one new attempt only after those checks; otherwise keep it offline and use a verified restore or reviewed recovery. If the record instead confirms migration and reports an API start failure, keep ingress closed and check the API/backend state before selectively recovering the API; do not automatically rerun the migration.

## When `binaries.prisma.sh` is not reachable

The build downloads the Prisma schema engine from `binaries.prisma.sh`. If that host is unreachable, use the following in place of the command block in [Build, migrate and start](#build-migrate-and-start), with the same maintenance checks and private record directory:

```sh
docker compose --profile migration build \
  --build-arg PRISMA_ENGINES_MIRROR=https://cdn.npmmirror.com/binaries/prisma migrate swellwright &&
  sh ./migrate-and-start.sh --clients-stopped "$SW_MIGRATION_RECORD_DIR"
```

Any mirror that keeps the layout of `binaries.prisma.sh` works. The downloaded engine is still compared with the pinned checksum.

## Backups and logical restore

Keep the application data and migration history, consistent Valkey backup where needed, the original `SW_AUTH_KEY` and independent audit checkpoint. `SW_AUTH_KEY` is required to recover existing authenticators and verify the old checkpoint. To recover a physical backup of the fully bound cluster, retain its cluster identity, original installation UUID and matching credentials. Rehearse restores on disposable resources before relying on a backup.

From the **source** Compose project, with clients quiesced, make a plain SQL dump of the database (not cluster globals). `SW_BACKUP_DIR` must name an existing private host directory outside source control and the build context. The helper streams the dump out of the container using its configured owner credential without a password argument or a shared temporary file. It creates a new private directory for each attempt and publishes `COMPLETE` only after a nonempty transfer succeeds and the checksum is written. A failed attempt does not touch any earlier copy; discard any incomplete directory left by abrupt interruption. The owner credential in the PostgreSQL container must match the active database password.

```sh
sh ./backup-db.sh "$SW_BACKUP_DIR"
```

Use a **new, isolated** stock PostgreSQL 17 cluster initialized by this template as `sw`, with a different Compose project and new volumes. Verify these identities and select the trusted completed backup as `SW_BACKUP_SET` (the absolute directory printed by the helper). Set fresh database passwords and a new installation UUID, but keep the backed-up `SW_AUTH_KEY`. From the **target** project, start only PostgreSQL and Valkey and verify the new `sw` SCRAM login first. Then restore into its empty `swellwright` database as `sw` with the following gated command:

```sh
if (cd "$SW_BACKUP_SET" && test -f COMPLETE &&
    expected=$(cat SHA256SUMS) && actual=$(sha256sum -b swellwright.sql) &&
    test "$expected" = "$actual") &&
  docker compose exec -T postgres sh -ec '
    PGPASSWORD="$POSTGRES_PASSWORD" exec psql -X -w -U sw -d swellwright \
      --set=ON_ERROR_STOP=1 --single-transaction --file=-
  ' <"$SW_BACKUP_SET/swellwright.sql" >/dev/null 2>&1
then
  printf '%s\n' 'Database restore completed.'
else
  printf '%s\n' 'Backup verification or restore failed; leave all clients stopped.' >&2
  false
fi
```

Do not use `--create`, `pg_dumpall`, old global roles, old ACLs, or old database/role comments. Do not pre-create `sw_app`. The restored objects belong to `sw`; `_prisma_migrations`, the data and audit chain must be present and consistent. The checksum checks the bytes, not the dump's authenticity or restore compatibility. Use only your own trusted backup. Do not publish restore errors, which can include database content. Only after a successful restore, run the gated launch. Verify `/api/v1/ready` and compare the restored audit chain to the saved checkpoint before reopening ingress. Keep the source and restore isolated from each other, including from external write targets, during validation.

## Everyday commands

```sh
docker compose ps                      # state and health of the services
docker compose logs -f swellwright     # the server log
docker compose exec swellwright node apps/api/dist/admin.js users
docker compose exec swellwright node apps/api/dist/admin.js reset-credentials <login name>
```

The last two are the way back in when nobody can sign in (ADR 0016).

## Checking a deployment

A non-mutating readiness check is `curl -fsS -o /dev/null http://127.0.0.1:3100/api/v1/ready`. Use only disposable data and synthetic inputs for a full smoke test: it creates the app owner. Do not print resolved Compose configuration, environment data or setup credentials in smoke logs.
