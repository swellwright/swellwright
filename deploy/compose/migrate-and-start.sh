#!/bin/sh
# Run from the selected Compose project after verifying all database clients are stopped.
set -eu
umask 077

if [ "$#" -ne 2 ] || [ "$1" != --clients-stopped ] || [ ! -d "$2" ]; then
  printf '%s\n' 'Usage: sh migrate-and-start.sh --clients-stopped <private-record-directory>' >&2
  exit 2
fi

attempt=$(mktemp -d "${2%/}/sw-migrate.XXXXXXXX")
job=${attempt##*/}
outcome=$attempt/outcome
printf 'job=%s\nmigration=pending\n' "$job" >"$outcome"
printf 'Migration attempt record: %s\n' "$outcome"
# If the controller is interrupted, the pending record identifies the original job.
trap 'exit 1' HUP INT TERM

(
  rc=0
  docker compose --profile migration run --rm -T --interactive=false --no-deps \
    -e SW_DB_RUNTIME_STOPPED=1 --name "$job" migrate </dev/null 2>&1 || rc=$?
  printf '%s\n' "$rc" >"$attempt/migration-exit"
) | awk '
  $0 == "Database migration and runtime admission complete." { success = 1 }
  /^Database migration coordinator failed \((CONFIGURATION|JOB_REQUIRED|JOB_UNCLEAR|OWNER_CONNECTION|LOCK_BUSY|LOCK_LOST|PREFLIGHT|MIGRATION|RECONCILE|RUNTIME_ADMISSION|CLEANUP|INTERNAL)\)[.]$/ {
    failure = $0
    sub(/^.*\(/, "", failure)
    sub(/\)[.]$/, "", failure)
  }
  END {
    if (success && !failure) print "success"
    else if (failure) print failure
  }
' >"$attempt/coordinator-status"

rc=$(cat "$attempt/migration-exit" 2>/dev/null) || rc=unknown
status=$(cat "$attempt/coordinator-status")
printf 'migration_exit=%s\n' "$rc" >>"$outcome"
if [ "$rc" != 0 ] || [ "$status" != success ]; then
  printf 'migration=unconfirmed\n' >>"$outcome"
  case "$status" in
    ''|success) ;;
    *) printf 'failure=%s\n' "$status" >>"$outcome" ;;
  esac
  printf '%s\n' 'Migration not confirmed; leave all clients stopped and review the attempt record.' >&2
  exit 1
fi

printf 'migration=confirmed\napi_start=pending\n' >>"$outcome"
rc=0
docker compose up -d --no-build swellwright </dev/null >/dev/null 2>&1 || rc=$?
printf 'api_start=%s\n' "$rc" >>"$outcome"
if [ "$rc" != 0 ]; then
  printf '%s\n' 'API start failed; keep ingress closed and review the attempt record.' >&2
  exit 1
fi
