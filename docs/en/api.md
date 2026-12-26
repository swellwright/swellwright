# API and OpenAPI

OpenAPI 3.1 is a first-class artifact. The route registry and the generated document are built; documentation (Scalar), SDKs, the CLI, the MCP server and generated contract tests are planned.

The authoritative description of what exists is the generated document `docs/api/openapi.json`. This page has two parts: the contract that is built, and the target design that is not.

## Built

- Base path `/api/v1`, JSON. Zod schemas in `packages/contracts` define validation, types and the OpenAPI document at the same time, through the route registry (ADR 0012).
- The document is committed as `docs/api/openapi.json` and served at `GET /api/v1/openapi.json`. A normal build does not regenerate it: `pnpm run openapi` rewrites it, and `pnpm run openapi:check` (also run in CI) fails when the file is out of date.
- Errors use one envelope, `{ error: { code, … } }`, with a stable error `code` and a request id.
- Authentication: a cookie session (password and TOTP, `Origin` and `SameSite` protection, step-up for sensitive routes, ADR 0014 to 0017) and Bearer API tokens (ADR 0023). Routes declare who may call them; a token is accepted only by routes that opt in, it cannot be given the permissions listed in `STEP_UP_PERMISSIONS`, and it is not accepted by routes that need a step-up.
- Extensions in the document: `x-sw-permission` and `x-sw-step-up`.
- `pnpm run openapi:check` and the `api-compat` CI job (`oasdiff`) report changes of the API description; the job does not yet gate merges (ADR 0012).

## Target design, not built

- Scalar docs at `/docs`.
- Errors as RFC 9457 (`application/problem+json`).
- Uniform cursor pagination, filter and sort parameters (cursors exist on some lists today, such as users and the audit log), `ETag` and `If-Match` for optimistic updates.
- Long operations returning `202 Accepted` and a run resource, with an `Idempotency-Key`; there is no route to start a workflow run today (`POST /command-runs` starts commands).
- Extensions `x-sw-risk`, `x-sw-approval`, `x-sw-scopes`, `x-sw-locks`, `x-sw-plugin`.
- `Deprecation` and `Sunset` headers when a route is retired (the path already carries the major version).
- Passkeys, agent tokens (write-only probe results) and signed outgoing webhooks (HMAC-SHA256).
- Resource groups not in the document yet: `terminal`, `files`, `chains`, `dns`, `certs`, `blueprints`, `workflows`, `runs` (stages, steps, events, logs, approve, reject, cancel, pause, resume, retry, rollback, undo plan), `approvals`, `policies`, `probes`, `alerts`, `reports`, `advisories`, `webhooks`, `import-export`, and plugin routes under `/ext/{pluginId}`.

### Real-time (target)

WebSocket `/ws` (channels `runs/{id}`, `fleet`, `alerts`, `servers/{id}`, `terminal/{id}`) with SSE as a fallback. Events carry a monotonic id for replay (`Last-Event-ID`): `run.created`, `run.awaiting_approval`, `stage.started`, `stage.progress`, `stage.finished`, `step.log`, `run.finished`, `run.rolled_back`, `alert.fired`, `server.drift_detected`, `panel.object_changed`, `probe.result`, `vault.sealed`. Neither endpoint exists today.

### Governance (target)

Spectral linting, `oasdiff` to forbid breaking changes in `v1`, Schemathesis contract tests, generated SDK compile checks, the spec published as a release artifact.
