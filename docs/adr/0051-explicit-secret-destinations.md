# ADR 0051: Explicit destinations for stored credentials

Status: accepted and implemented (merged in PR #85 with its migration and the `ServerSecretDestination` model; the
text below keeps the wording of the original proposal)

## Context

An inventory entry or saved URL is configuration, not authorization to send a
stored credential. Editing a destination, checking a connection or upgrading
Swellwright must not silently authorize the new or carried-over destination.

## Proposal

- A stored SSH login or sudo secret requires an explicit `ssh` grant for the
  server's current destination revision. That revision changes when the address,
  port or pinned host keys change. Access selection does not replace the grant and
  both login and sudo secrets must pass independently. The checked pins and address
  are the only inputs used to connect. The permission to manage inventory does
  not grant the permission to send a secret to a new destination.
- Saving a panel destination requires `panel:write`, `vault:manage` and fresh
  second factor. The saved URL (origin and path prefix), CA and token reference
  belong to one connection ID. The write must name the current ID or explicitly
  expect no connection. An ordinary test checks connectivity of a confirmed
  destination; it is never a grant. Raw Console requests follow no redirects.
  Typed reads may redirect only within the approved origin and path prefix.
- Vault admission rejects a sealed or stale-key process before evaluating the
  destination. The lock order is the shared vault-generation lock, then the
  destination lock, before an audit lock where applicable. A bound read holds
  the necessary locks only while it captures the checked destination and
  encrypted rows. Network I/O happens outside the transaction. Revocation
  blocks subsequent admissions, even if a pooled connection is available. It
  does not recall an already admitted operation or prove a detached process
  was stopped.
- A compound panel read selects one connection ID; its subreads and cache
  entries cannot switch to a replacement. A new snapshot records the ID from
  the admitted read. Live comparison, scheduling and the dashboard use the
  exact confirmed connection ID. A URL groups local history only; comparing
  two stored snapshots at the same URL makes no remote request and establishes
  no live identity. Confirming carried-over settings creates a new ID, so an
  old snapshot cannot become the current snapshot by matching its old stamp.
- Baseline runs store the selected SSH destination revision when queued.
  Scheduled enqueue requires pinned keys and at least one eligible access
  entry with confirmed approvals for its stored login and sudo secrets. The
  runner rechecks the revision before SSH and discards observations if the
  destination changed before publication. The schedule, fleet view and
  automatic trends do not reuse results from another or unknown revision.
- A command target commits its destination and the first access entry by
  priority with confirmed login and sudo grants and unexpired secrets, under
  the inventory lock. If all confirmed entries need an expired secret, the
  target fails with `secret_expired` before any login. The admission check
  still refuses a selected access that expires before launch.
  A durable dispatch timestamp is committed before SSH sends the launch; it
  does not acknowledge execution. An unacknowledged launch is only looked up
  by its original step ID and script hash, never resent. This is not an
  exactly-once guarantee: a failure after committing the timestamp may leave
  the command unsent, or may leave a remote process running. Launch, status,
  output reads, cancellation and cleanup use only the selected access. A
  missing or different remote script SHA-256 marker permits at most bounded
  status polling; it does not authorize acknowledgement or output collection.
  The remote operations check the marker again before reading output,
  signalling a process or removing files, including through sudo. This
  check is not atomic against arbitrary concurrent changes on the host.
  There is no fallback on refusal. Changes to the username, authentication method or
  either vault reference advance the entry's binding revision without changing
  its ID; priority, verification and rotation within the same vault reference
  do not. Missing or stale bindings fail before launch or mark a launched
  target lost if dispatch may have happened; a detached script might still be
  running. A cancellation request does not hide a lost result. Login checks
  are recorded for the destination and access revisions actually tried, and
  saved on that entry only if both still match. Binding changes clear the
  saved result; changing priority alone preserves it.
- An artifact copy records the SSH revision from the admitted session. A user
  copy also records that session's access ID and binding revision; its recorded
  path must agree with the current home of that login before using the file.
  Reading metadata is local. Verify, remove and repeated push reject a stale
  or unknown binding instead of using the replacement, including when the
  replacement would use the same path. A system copy is bound to the machine,
  not to one login account.

## Upgrade and operation

The upgrade preserves encrypted values, inventory, access entries, pins, saved
panel settings and prior check data, snapshots, run history and audit records.
It creates no active grant. Do not infer approval or an old run's revision from
the state of the inventory at upgrade time.

Do not run old API instances alongside the enforcing version: they do not
consult these grants. Plan the change as a cutover, not a rolling compatibility
mode, and account for detached work before stopping the old instances.

1. For SSH, open the server drawer and find **SSH credential approvals**, or
   inspect `GET /servers/{id}/secret-destinations`. Verify the address, port
   and pinned fingerprints against a trusted source. A vault manager with
   step-up can approve each needed login or sudo secret for the shown SSH
   revision, or revoke the shown approval even if it is stale. In the API,
   approve with `PUT /servers/{id}/secret-destinations/{secretId}/ssh` and
   `expectedRevision` set to the reviewed SSH revision; for `DELETE`, set
   `expectedRevision` to the approval revision instead. After a conflict the
   drawer reloads the list; review the new data and confirm again. No SSH
   connection is needed to grant access.
2. For the panel, `GET /panel/connection` shows `confirmation_required` for a
   carried-over configuration. Review the address, token secret ID and CA
   against trusted configuration records. Use `PUT /panel/connection` with
   the reviewed `baseUrl`, `tokenSecretId`, any trusted CA in PEM form, and
   the returned ID as `expectedConnectionId`. An authorized, elevated save
   confirms even unchanged settings; it creates a new connection ID. A custom
   CA must be supplied from a trusted copy if still needed: the API only
   indicates its presence, and omission selects system trust. Do not use
   test or background probe to confirm, and do not reveal the stored token.
3. A queued command target without a recorded destination and access binding,
   or a baseline check without a recorded SSH revision, does not start SSH
   work. Pre-upgrade running targets are conservatively treated as possibly
   dispatched, even if no acknowledgement was saved. For a lost command,
   verify what actually happened through independent authorized access; do
   not assume the script did not run or was stopped. Start a new run for work
   known not to have been sent once its destination is confirmed.
4. Existing artifact copies have no recorded SSH revision, and no attempt is
   made to infer one. Their metadata remains visible. Verify, remove and push
   of that same server/name/version return `destination_changed` without
   contacting the current destination. If necessary, handle a known old file
   through separately authorized access. Do not remove the inventory record
   just to clear a conflict; the API has no operation to adopt or forget a
   historical copy. A different artifact version can be pushed independently.

## Compatibility and rollback

- Snapshot and baseline response shapes are unchanged. Historical snapshots
  remain browsable and exportable without the vault or a panel request.
  Live comparison of a snapshot from another connection returns
  `snapshot_other_panel`, even at the same URL. Take a fresh snapshot after a
  connection changes. The existing snapshot count and daily retention rules
  now apply only to the admitted connection; another connection's history is
  not pruned by its activity. Long-term retention of inactive history is open.
- Existing baseline rows keep a null revision; there is no backfill. History
  and explicit stored-run comparisons remain available under the existing
  permissions and per-server retention. A new revision has no current result
  until it is checked.
- No new public request or response fields are required for copy and command
  bindings. An all-versions verify is refused before SSH if any selected copy
  is historical or if selected user copies require different access entries;
  verify eligible versions individually.
- Keep the migration and the history in place if the application must be
  stopped. Recover with an enforcing build compatible with the migrated schema;
  do not restart a pre-enforcement binary against it, run mixed versions, infer
  approvals, or backfill old identities. If no compatible enforcing build is
  available, keep credential-bearing operations offline until one is available.

## Follow-up contracts, not decided here

- A local-only workflow for retiring or adopting historical artifact records
  and any change to the unique server/name/version key would need a separate
  decision. The policy for secrets deliberately handed to scripts and the
  general engine ports remain separate.
- The raw API Console's authorization and masking rules are unchanged.
