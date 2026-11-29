#!/usr/bin/env bash
# Test only the selected, disposable CI project. Never print the resolved environment or logs.
set +x
set -euo pipefail
umask 077

: "${COMPOSE_PROJECT_NAME:?required CI project}"
: "${RUNNER_TEMP:?required CI temporary directory}"
[[ $COMPOSE_PROJECT_NAME =~ ^sw-image-[0-9]+-[0-9]+$ ]]
work="$(mktemp -d "$RUNNER_TEMP/sw-image-records.XXXXXXXX")"
mkdir "$work/refused" "$work/admitted"
cd deploy/compose
owner="$(sed -n 's/^POSTGRES_PASSWORD=//p' .env)"
runtime="$(sed -n 's/^SW_DATABASE_RUNTIME_PASSWORD=//p' .env)"
[[ -n $owner && -n $runtime && $owner != "$runtime" ]]

fail() {
  printf 'Image admission failed: %s\n' "$1" >&2
  exit 1
}

report_outcome() {
  local phase=$1 rc=$2 directory=$3 records
  printf 'Image admission: phase=%s launcher_exit=%s\n' "$phase" "$rc" >&2
  shopt -s nullglob
  records=("$directory"/sw-migrate.*/outcome)
  shopt -u nullglob
  if (( ${#records[@]} != 1 )) || [[ ! -r ${records[0]} ]]; then
    echo 'outcome=unknown' >&2
    return
  fi
  # Select only fixed statuses and a bounded exit code. Never replay a record or command output.
  awk '
    /^migration=(pending|confirmed|unconfirmed)$/ { migration = $0 }
    /^migration_exit=([0-9]{1,3}|unknown)$/ { migration_exit = $0 }
    /^api_start=([0-9]{1,3}|pending)$/ { api_start = $0 }
    /^failure=(CONFIGURATION|JOB_REQUIRED|JOB_UNCLEAR|OWNER_CONNECTION|LOCK_BUSY|LOCK_LOST|PREFLIGHT|MIGRATION|RECONCILE|RUNTIME_ADMISSION|CLEANUP|INTERNAL)$/ { failure = $0 }
    END {
      if (!migration) print "outcome=unknown"
      else {
        print migration
        if (migration_exit) print migration_exit
        if (api_start) print api_start
        if (failure) print failure
      }
    }
  ' "${records[0]}" >&2 2>/dev/null || echo 'outcome=unknown' >&2
}

assert_removed() {
  local job containers
  job="$(sed -n 's/^job=//p' "$1")"
  [[ $job =~ ^sw-migrate\.[A-Za-z0-9]+$ ]] || fail 'missing job identity'
  containers="$(docker ps -aq --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME" \
    --filter "name=^/${job}$")"
  [[ -z $containers ]] || fail 'one-shot migration container remains'
}

# Equal credentials are refused before contacting PostgreSQL. The actual launcher must
# report the coordinator failure and leave the API absent, not merely return a Docker error.
refused_rc=0
SW_DATABASE_RUNTIME_PASSWORD="$owner" timeout 7m \
  sh ./migrate-and-start.sh --clients-stopped "$work/refused" >/dev/null 2>&1 || refused_rc=$?
refused=("$work"/refused/sw-migrate.*/outcome)
if (( refused_rc != 1 )) || ! grep -qsx 'failure=CONFIGURATION' "${refused[@]}"; then
  report_outcome refused "$refused_rc" "$work/refused"
  if (( refused_rc != 0 )); then exit "$refused_rc"; fi
  fail 'the launcher accepted the refused configuration'
fi
if grep -q '^api_start=' "${refused[@]}"; then fail 'the launcher attempted an API start'; fi
api_containers="$(docker compose ps -a -q swellwright)"
[[ -z $api_containers ]] || fail 'an API container exists after refusal'
assert_removed "${refused[0]}"
echo 'Coordinator refused before API start; the failed job was removed.'

admitted_rc=0
timeout 7m sh ./migrate-and-start.sh --clients-stopped "$work/admitted" >/dev/null 2>&1 || admitted_rc=$?
admitted=("$work"/admitted/sw-migrate.*/outcome)
if (( admitted_rc != 0 )) || ! grep -qsx 'migration=confirmed' "${admitted[@]}" ||
  ! grep -qsx 'api_start=0' "${admitted[@]}"; then
  report_outcome admitted "$admitted_rc" "$work/admitted"
  if (( admitted_rc != 0 )); then exit "$admitted_rc"; fi
  fail 'migration and API start were not confirmed'
fi
assert_removed "${admitted[0]}"
echo 'PID-1 coordinator completed and its disposable job was removed.'

check_scram() {
  local role=$1 password=$2 actual
  actual="$(printf '%s\n' "$password" | docker compose exec -T postgres sh -ec '
    IFS= read -r PGPASSWORD
    export PGPASSWORD
    exec psql -X -w -At \
      "host=postgres dbname=swellwright user=$1 sslmode=disable require_auth=scram-sha-256" \
      -c "SELECT session_user"
  ' sh "$role" 2>/dev/null)" || fail 'SCRAM authentication'
  [[ $actual == "$role" ]] || fail 'SCRAM login identity'
}
check_scram sw "$owner"
check_scram sw_app "$runtime"
echo 'Both database logins authenticated using SCRAM.'

docker compose exec -T swellwright node -e '
  try {
    const url = new URL(process.env.SW_DATABASE_URL);
    const forbidden = ["SW_DATABASE_OWNER_URL", "POSTGRES_PASSWORD", "SW_DATABASE_RUNTIME_PASSWORD",
      "SW_DB_MIGRATION_MODE", "SW_DB_BUNDLED_INSTALLATION_ID", "SW_DB_RUNTIME_STOPPED"];
    if (url.username !== "sw_app" || url.hostname !== "postgres" ||
        forbidden.some((key) => Object.hasOwn(process.env, key))) process.exitCode = 1;
  } catch {
    process.exitCode = 1;
  }
' || fail 'API environment isolation'
echo 'API environment isolation passed.'
