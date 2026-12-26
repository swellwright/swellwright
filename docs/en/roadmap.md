# Roadmap

As of 2026-12-26: phases 0–3 are largely built (what is missing from them is listed in [project status](project-status.md)), phase 4 has the engine core and protective slices but no workflow a person can start, and phases 5–10 have not begun. The original estimates below are planning estimates, not remaining-time forecasts.

Rough estimates (plus or minus 50%) for a single full-time maintainer: **42 to 53 weeks** to 1.0. A usable deploy-and-rollback slice appears after phase 4.

| Phase | Weeks | Contents | Acceptance | Status (2026-12-26) |
|---|---|---|---|---|
| 0. Preparation | 1-2 | repository, license, DCO, CI skeleton, ADRs, lab (real VMs for nodes plus a test panel) | empty skeleton builds, hygiene checks green, lab reachable | done (hygiene is a repository script, not gitleaks) |
| 1. Skeleton and plugin runtime | 4-5 | monorepo, API with OpenAPI pipeline, auth (password, TOTP), vault, audit chain, plugin runtime (manifest, permissions, declarative drivers, container sidecars), UI shell and theme, i18n | sealed vault unreadable; a sidecar plugin works under restrictions | largely built; no metrics endpoint, manual DNS/hosting mode or Scalar docs; one official plugin with code |
| 2. Inventory and SSH core | 3-4 | servers, host-key pinning, facts, detached steps, SFTP, ad-hoc commands, script library, artifacts | a dropped SSH session does not kill a step | largely built; no `node-engine` artifact, no terminal |
| 3. Panel integration | 3-4 | connection wizard, typed client, read-only browsers, snapshots and diff, convention linter, impact calculator, API console (read), baseline checks | dry run of a profile edit shows "restarts N nodes" | largely built; the wizard takes a pasted token and does not create one; drift is checked, not fixed |
| 4. Engine and first workflows | 4-6 | durable engine, policies, approvals, events, run UI; adopt, verify, deploy, redeploy, rollback; golden tests; fault injection | rollback restores the pre-run snapshot (original wording; the exact meaning is in [ADR 0054](../adr/0054-m4-policy-admission-and-recovery.md)); killed worker resumes | in progress: engine core and protective slices exist (ADR 0048, 0051–0055); the workflow catalogue is empty |
| 5. DNS, certificates, lifecycle | 3-4 | DNS plugins, certificate distribution plugins, rename with finalize, decommission, replace, change IP, profile moves | rename with a hop-profile reference and rollback on the lab | not started |
| 6. Fleet operations | 4-5 | rolling image/OS/kernel updates, reboot cycles, drift repair, ACL rollout, firewall/SSH policies, key rotation, bulk framework, schedules, Telegram notifications, advisory feed | wave update stops on a failed gate and rolls back | not started |
| 7. Remnawave power features | 5-7 | profile editor and linter, REALITY rotation, convention sync, templates and rules, hop chains, plugins and snippets, billing, optional users module, panel backups and upgrade planner, snapshots and GitOps export, console writes | hop chain created and removed by the wizard | not started (reading is built in phase 3) |
| 8. Probes and monitoring | 3-4 | probe agents, tests, availability matrix, alerts, incident log, recommendations | time-of-day matrix and a blocked-node alert | not started |
| 9. Security hardening and terminal | 3-4 | web terminal, SSH CA, audit verifier, incident wizards, rotations, pen-test checklist, recovery drills | terminal unusable without step-up; recovery from a lost instance | not started |
| 10. Release | 4-5 | MCP, webhooks, CLI polish, reports, localization, hosting drivers, optional ACME, multi-panel, English docs, demo mode, release pipeline | a clean clone runs from the README in 15 minutes | not started |

Phase 8 can run in parallel with phases 5 to 7. The terminal (phase 9) starts only after the access policies of phase 6 exist.

## Phase 4 delivery order (planned, not built)

Phase 4 grew beyond its original description: after the full review of 2026-11-25 it also carries protective work (ADR 0049–0052), the admission and recovery design of [ADR 0054](../adr/0054-m4-policy-admission-and-recovery.md), the internal fixed read ([ADR 0053](../adr/0053-retained-fixed-read-on-a-lab-host.md)) and copy-intent store ([ADR 0055](../adr/0055-immutable-copy-intent-records.md)), and the proposal of [ADR 0056](../adr/0056-a1-retained-evidence-recovery.md). The agreed order for the rest is:

1. A narrow, lab-only slice: one change, an independent check and a rollback, first against an emulator, then against a disposable server.
2. Live Verify and Adopt.
3. Deploy and Rollback.
4. Redeploy and M4 acceptance.

The M4 acceptance criteria are unchanged. Their rollback wording ("restores the pre-run snapshot") is read as ADR 0054 defines it: restore only the state the run touched, and confirm it with a fresh independent check after proof that the earlier operation can no longer write. Proving evidence against a restored or rolled-back database (ADR 0056) is not part of M4; after a database restore, writes stay disabled until a person has checked the result, and that manual check does not remove uncertainty about external effects already sent. This order is a plan: none of these workflows exists yet.
