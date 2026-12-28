# apps/web

React web UI built on Mantine, styled after the Remnawave panel (phase 1).

Status: the application shell in the panel's visual language, an overview page that reads the API status, and the screens before it: first-run setup, sign-in, the authenticator (QR code and recovery codes) and sign-out ([ADR 0014](../../docs/adr/0014-sign-in-with-password-and-authenticator.md)), navigation that shows only what the role may open, the Roles page and the Audit page with the chain check ([ADR 0015](../../docs/adr/0015-permissions-and-the-audit-chain.md)), the Users page (invite, change, reset credentials), the invitation screen (`#invite=<token>`) and the change-password dialog ([ADR 0016](../../docs/adr/0016-users-invitations-and-credential-reset.md)), and the confirmation dialog that asks for an authenticator code and retries the action when the server answers `step_up_required` ([ADR 0017](../../docs/adr/0017-step-up-authentication.md); every sensitive call goes through `useStepUp().run`), and the Vault page: set up with a recovery key shown once, unseal, store, change, delete and reveal secrets (the value hides itself after 30 seconds) ([ADR 0018](../../docs/adr/0018-the-vault-key-hierarchy-and-its-first-slice.md)), and the Servers page of the fleet (the panel's Hosts and Nodes datatable and its edit-host drawer, with host keys, access entries and facts; [ADR 0034](../../docs/adr/0034-the-server-inventory.md)). Run it with `pnpm --filter @swellwright/web dev`; design in `docs/en/design/wireframes/`.

The page "Operations, M4a lab marker" (`/dashboard/operations/m4a?run=<run ID>`, [ADR 0057](../../docs/adr/0057-m4a-one-reversible-lab-action.md), slice 6) opens one saved run and only reads it (`GET /runs/{id}` and `GET /runs/{id}/events`); its controls are drawn off with their reason and have no handler.

## Looking at the M4a screen with made-up runs

`dev/m4a-preview.html` loads the real console with every `/api/` call answered in the browser from synthetic runs (`dev/m4a-scenarios.ts`, derived from the contract's fixtures and parsed by its schemas). Nothing reaches an API, and any call it does not know is a 404. The development server serves it; the product build starts from `index.html` and does not contain it. The session is an observer with `runs:read` only.

```text
pnpm --filter @swellwright/web exec vite --host 127.0.0.1 --port 5199 --strictPort
```

Then open `http://127.0.0.1:5199/dev/m4a-preview.html`. The selector at the bottom right switches between the scenarios without a reload. A reload of the address it has moved to loads the product page, which has no stub: open the preview address again. Stop the server with Ctrl+C.
