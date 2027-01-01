# Restoring the database when the right to one send exists

Applies only to an installation that uses `deploy/compose/docker-compose.enrollment-control.yml` ([ADR 0061](../adr/0061-right-to-one-send.md)).
A default installation has no such control and none of this. **This build has no sender**: nothing can place a file on a
server, so today the steps below are rehearsals of what must be true before a sender exists.

## Why this exists

A database restored from a copy has forgotten any send that happened after the copy. The one place that remembers is the
ledger of the host, outside the database. After a restore the application must not be able to send to a server it may already
have written to until a person has looked at that server and said so.

## The two directories

`SW_ENROLLMENT_CONTROL_DIR` on the host, outside the volumes of PostgreSQL and Valkey, outside your dumps, and outside the
project directory, with two subdirectories owned by uid 1000 (the user of the image), on a durable disk (not `tmpfs`):

```sh
install -d -m 0750 -o 1000 -g 1000 "$SW_ENROLLMENT_CONTROL_DIR" "$SW_ENROLLMENT_CONTROL_DIR/operator" "$SW_ENROLLMENT_CONTROL_DIR/ledger"
```

- `operator/` is yours: `designation.json` (the one test server that may be written to) and `permission.json` (the permission).
  The application sees it read-only. Keep a copy of it **separate from the ledger and from database backups**.
- `ledger/` is the application's single writer: `ledger.jsonl` (its first line is the header you wrote with `init-ledger`; the
  others are an append-only chain of possible sends) and `state.json` (what the running application says it is, rewritten every
  second). **Keep it when you restore the database. Never restore it from the same backup as the database**: that rolls the only
  memory back together with the database, and nothing detects it. Never edit or remove it: a damaged ledger disarms everything
  until a person has examined it.

## Commands (on the host)

The interlock runs in the application that was started with the override, so start it first:

```sh
cd deploy/compose
COMPOSE="docker compose -f docker-compose.yml -f docker-compose.enrollment-control.yml"
$COMPOSE up -d
# once, ever: write the header of the ledger. It pins the ONE slot (a name for one physical machine) of this installation.
# It is refused if a ledger is there, and nothing else creates one; without it nothing can be armed, reserved or sent.
$COMPOSE run --rm enrollment-control init-ledger --slot lab-vps
# the one test server that may be written to; the slot must be the pinned one. Raise --generation when the machine is reinstalled:
$COMPOSE run --rm enrollment-control designate --slot lab-vps --generation 1 --server-id <server UUID> --address <name or IP>
# what the running application is (its launch, its cluster, armed or not and why) and whether a permission names it:
$COMPOSE run --rm enrollment-control status
# give the permission to the launch `status` shows (and only to it):
$COMPOSE run --rm enrollment-control arm --launch <launch ID from status>
# withdraw it, and wait until no transaction that issues the right is still in flight:
$COMPOSE run --rm enrollment-control disarm
```

A launch is armed only for that launch, the designated generation, the cluster it was opened to and the designation as it was
when you armed (take an address away and the permission is void). **Every start of the application needs a new `arm`** (the
owner's decision of 2026-12-31). `docker compose up`, a migration or a variable never arms. `"armed": false` and its `reasons`
are the normal state. `arm` refuses to write a permission while the application says it is disarmed for a reason a permission
does not cure (for example `ledger_database_mismatch`, `ledger_damaged`, `second_instance`, `database_session_lost`).

`disarm` removes the permission and then waits. Exit 0 means: the permission is gone **and** no transaction that issues the
right is in flight. Exit 3 means the permission is gone but the wait could not be completed (the database did not answer, or a
transaction did not end): do not treat the installation as disarmed until a later `disarm` says so.

## Restoring the database

1. `disarm`, and wait for exit 0. Stop intake (the reverse proxy), then stop the application (`docker compose stop swellwright`)
   and anything else that holds a connection to the database. **Confirm yourself that the previous application is stopped;
   nothing enforces it.** `second_instance` appears only when another application holds the lock of the same database: one
   still connected to the database you are replacing is not seen by the restored stack.
2. Keep the whole `ledger/` and `operator/` directories as they are, **not replaced from the backup**. Do not recreate them: a
   new empty control directory is not the same installation (the ledger comes back `ledger_uninitialised`, and nothing is
   armed, reserved or abandoned until an operator has examined it).
3. Replace the database: the logical way (`pg_restore` into a new cluster) or the physical way (the volume put back with every
   client stopped). The cluster identifier and the advisory locks belong to the database; neither is carried over by a dump.
4. `up`. A new launch is disarmed. Run `status`.
5. If the ledger holds a possible send that the restored database does not know, the answer is
   `ledger_database_mismatch`: the target is quarantined and stays so, and `arm` will not write a permission. **Look at the
   server** (does the receiver, a part of it, or a file exist?) before anything else. Releasing a partial installation is ADR
   0058's replacement path, which is not built.
6. Only when the state is understood: `status`, then `arm --launch <id>`.

Reasons you may meet: `control_dir_missing`, `control_dir_damaged`, `control_dir_not_durable`, `operator_dir_writable`,
`second_instance`, `database_session_lost`, `designation_missing`, `designation_damaged`, `ledger_uninitialised`,
`ledger_damaged`, `slot_pin_mismatch`, `ledger_database_mismatch`, `ledger_failed`, `permission_absent`, `permission_damaged`,
`permission_other_launch`, `permission_other_generation`, `permission_other_cluster`, `permission_other_designation`.

## What this does not protect against

- A compromised application process: it has the ledger mounted read-write. It can damage the ledger (which disarms everything),
  but it cannot write the operator's directory.
- **Rolling the ledger back together with the database** (restoring both from one backup), or an administrator who rewrites the
  database and the control directory and the host at the same moment. Nothing remembers a send then.
- A previous application left running on the replaced database: it has a lock of its own there.
- A ledger whose last lines were cut off: a possible send whose `COMMIT` never reached the database is remembered nowhere
  else, and the chain does not show that it is gone.
- A control directory on a filesystem that lies about `fsync` is not detected (`tmpfs` and `ramfs` are refused).
- v1 permits writing only to the one designated test server. An IP, a server ID or a host key alone does not identify a
  physical machine; paths that could write to that target other than the right (ad-hoc commands, SFTP push, background jobs)
  must be closed while it is in use. **This is a development restriction to lift by a separate decision before release.**
- The disk of the host: if the ledger is lost with the host, nothing remembers.

## Acceptance on a disposable stack

Tests of the interlock, the command and the store on PostgreSQL 17 cover an old permission, a new control directory, a
missing ledger, a second writer of one database and the refusal to re-arm over a mismatch. A restore is only **simulated** there
(another schema is substituted): **neither `pg_restore` into a new cluster nor a rollback of the database volume has been
run.** An end-to-end run of both on a disposable Compose stack has been prepared by the maintainers and not run yet; until it
is, treat the restore steps as unproven.
