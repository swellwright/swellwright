# Development with Codex and Claude Code

Both agents use `AGENTS.md` directly; this repository keeps no separate per-tool
instructions file. Claude Code's UI skill entry point reads
`.agents/skills/swellwright-ui/SKILL.md`, the canonical Codex skill. Keep changes
to shared instructions there, rather than maintaining two different policies.
Project status is in [project-status.md](project-status.md); accepted decisions are in `../adr/`.
Codex discovery is documented in [AGENTS.md](https://learn.chatgpt.com/docs/agent-configuration/agents-md)
and [skills](https://learn.chatgpt.com/docs/build-skills); point a Claude Code session
at this file through its own project configuration, outside this repository.

## Clean setup

Use Node 26 and pnpm 10.34.9 (the authoritative pin is `package.json`). Corepack is
not assumed. Do not copy node_modules from another directory or machine: Windows
junctions can retain absolute targets. Reinstall dependencies after moving the repository.

```text
pnpm install --frozen-lockfile --ignore-scripts
pnpm run doctor
pnpm run check
pnpm run openapi:check
python scripts/check-hygiene.py
pnpm run artifacts:check
```

The doctor checks local prerequisites without contacting the panel or reading `.env`.
It does not install anything. On Windows, use PowerShell; `bash` from Git for Windows
can run DCO checks, but is not a replacement for the Linux SSH test environment.
Git's dubious-ownership error may need a `safe.directory` exception for this exact
trusted checkout (or `git -c safe.directory=<absolute-checkout> ...` for one command).
Never use `safe.directory=*`.

## Run the console

For a persistent local API and console, follow the [Compose runbook](../../deploy/compose/README.md)
on a disposable, dedicated stack with Linux containers. Use `SW_TRUSTED_PROXIES=false`
for direct loopback use without a proxy. Use its setup token to create the local app
owner and enroll TOTP. Keep `SW_AUTH_KEY` stable and keep setup credentials out of logs,
screenshots and commits.

For host editing without authentication or persisted data, use the DB-free shell.
Copy the root `.env.example` to `.env` and leave `SW_DATABASE_URL` and `SW_VALKEY_URL`
empty in both the file and the launching environment:

```text
pnpm run build
pnpm --filter @swellwright/api dev
pnpm --filter @swellwright/web dev
```

API: `http://127.0.0.1:3000/api/v1/ready`; UI: `http://127.0.0.1:5173`.
For live frontend development against the admitted Compose API, set `SW_DEV_API` to
`http://127.0.0.1:3100` (or the configured `SW_LISTEN`) for the Vite process. For a
host API with a database, use only an admitted runtime URL. The
[external migration contract](../../packages/db/README.md#migration-job-linux) requires
pre-provisioned, distinct owner/runtime logins on PostgreSQL 17 and protected direct
transport. Run the coordinator as PID 1 in a dedicated Linux job, not as a regular
Windows or Linux shell command. Do not work around admission by using the owner URL.
Never copy a private administration `.env` into this repository.

For synthetic panel data use `pnpm --filter @swellwright/remnawave run fake-panel -- --port 8801`.
See `packages/remnawave/README.md` for the explicit loopback/HTTP development flags.
Live panel credentials are not required for normal development.

## Validation levels

| Level | Required environment | What it establishes |
| --- | --- | --- |
| Local static/unit | Node/pnpm and installed dependencies | Format, lint, typecheck, build, unit tests, generated contracts and artifact consistency |
| API/database integration | Disposable PostgreSQL and Valkey; `SW_TEST_DATABASE_URL`, `SW_TEST_VALKEY_URL`; migrations applied | Real database behavior, authentication and integration cases |
| SSH/shell | Linux POSIX tools; real sshd for integration suites | Detached processes, sudo, reconnect, cancellation and SFTP |
| Container | Docker/Compose | Image, migrations, health, smoke and container restrictions |
| UI | Running local API/web and browser | Interaction, layout, responsive widths and accessibility |

The web console (`apps/web`) has unit tests of its logic without a browser: `test/*.test.ts`
compiled by `test/tsconfig.json` into `test-dist/` and run with `node --test`. Rendering,
layout and accessibility still need the UI level below.

`pnpm run check` includes tests, but database and POSIX suites deliberately skip if
their prerequisites are absent. Report the skip counts; do not call that a full acceptance.
To test the API with restricted PostgreSQL grants, configure both
`SW_TEST_RUNTIME_ACL_DATABASE_URL` and `SW_TEST_RUNTIME_DATABASE_URL` for the same
disposable PostgreSQL 17 database. `SW_TEST_DATABASE_URL` alone runs the legacy
owner-only fixtures and does not verify the runtime grants. See the
[database test fixtures](../../packages/db/README.md#everyday-api-test-fixtures).
For database work also run `pnpm run db:schema:check`. For installer changes run
`pnpm run artifacts:test`, `sh -n`, `dash -n` and shellcheck as in CI. A changed `install.sh`
needs a new version: `pnpm run artifacts:build` records it in `releases.json`, and
`artifacts:check` fails when a recorded version has other bytes, also compared with
`origin/main` (or `SW_ARTIFACT_BASE_REF`; CI uses the target branch). DCO is checked by
`bash scripts/check-dco.sh <base> HEAD` for the actual commit range.
Use a disposable Linux host to validate real firewall and SSH behavior. A non-interactive
`ssh` step cannot close root or password login; confirm a fresh named-administrator login
and `sudo id -u` returning `0` from a second window before and after applying the change.
The enabled rollback timer starts its deadline again after a reboot. Verify that path
on the disposable host. The separate **Released artifact integrity** workflow uses the
trusted base verifier, fetches the pull request commit as Git objects without checking it out,
and becomes available after it lands on the target branch.
The `api-compat` CI job currently reports oasdiff changes; it is not a blocking gate.
The broader tools listed in the design testing document are targets, not all installed gates.

`docker-compose.dev.yml` supplies loopback dependencies for test and schema work, not
an admitted API login. For owner-side `db:migrate:deploy` and `db:schema:check`, inject
the disposable owner URL as `SW_DATABASE_URL` only into those commands. CI leaves
`SW_TEST_DATABASE_URL` for owner-side suites, supplies explicit runtime fixture URLs
and a distinct `SW_TEST_CONNECT_RUNTIME_URL` for revocation, and fails if the API run
skips tests or suites. The Linux coordinator tests use the verified preinstalled
Prisma engine; bundled layouts use independent disposable clusters.

## Optional connections

Neither GitHub MCP nor a live Remnawave MCP is required to build. Configure private
connections outside this public repository. Codex uses `[mcp_servers.NAME]` in its
trusted configuration; Claude Code uses `.mcp.json`. Never embed tokens in either.
Keep live read-only connections and local synthetic test servers clearly distinguished.
Do not copy another agent's sandbox, permission overrides or previous approvals.
