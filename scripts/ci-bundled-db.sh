#!/usr/bin/env bash
# CI only: a stock, empty cluster per bundled coordinator test, never the shared build service.
set +x
set -euo pipefail
umask 077

: "${SW_CI_CLUSTER_PREFIX:?required CI cluster prefix}"
[[ $SW_CI_CLUSTER_PREFIX =~ ^sw-bundled-[0-9]+-[0-9]+$ ]]
name=
attempt=
cleanup() {
  if [[ -z $name || -z $attempt ]]; then
    return 0
  fi
  local owned
  owned="$(docker ps -aq --no-trunc --filter "name=^/${name}$" \
    --filter "label=org.swellwright.ci.attempt=$attempt")" || return 1
  if [[ -n $owned ]]; then
    [[ $owned =~ ^[a-f0-9]{64}$ ]] || return 1
    docker rm -f -v "$owned" >/dev/null || return 1
  fi
  name=
  attempt=
}
on_exit() {
  local rc=$1
  if ! cleanup; then
    echo 'Bundled CI cluster cleanup failed.' >&2
    if (( rc == 0 )); then rc=1; fi
  fi
  exit "$rc"
}
trap 'on_exit "$?"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

for layout in fresh populated; do
  owner="$(openssl rand -hex 32)"
  runtime="$(openssl rand -hex 32)"
  attempt="$(openssl rand -hex 16)"
  [[ $attempt =~ ^[a-f0-9]{32}$ ]]
  name="$SW_CI_CLUSTER_PREFIX-$layout-$attempt"
  printf '::add-mask::%s\n' "$owner" "$runtime"
  container="$(
    POSTGRES_PASSWORD="$owner" docker run -d --name "$name" \
      --label "org.swellwright.ci.attempt=$attempt" \
      -p 127.0.0.1::5432 -e POSTGRES_PASSWORD -e POSTGRES_USER=sw \
      -e POSTGRES_DB=swellwright -e POSTGRES_HOST_AUTH_METHOD=scram-sha-256 postgres:17
  )"
  [[ $container =~ ^[a-f0-9]{64}$ ]]
  timeout 60s bash -c '
    until docker exec "$1" pg_isready -h 127.0.0.1 -U sw -d swellwright >/dev/null 2>&1; do
      sleep 1
    done
  ' _ "$container"
  binding="$(docker port "$container" 5432/tcp)"
  [[ $binding =~ ^127\.0\.0\.1:[0-9]+$ ]]
  (
    cd packages/db
    SW_TEST_BUNDLED_OWNER_URL="postgresql://sw:${owner}@${binding}/swellwright?sslmode=disable" \
      SW_TEST_BUNDLED_RUNTIME_URL="postgresql://sw_app:${runtime}@${binding}/swellwright?sslmode=disable" \
      SW_TEST_BUNDLED_LAYOUT="$layout" \
      node --test --test-timeout=360000 --test-reporter=tap dist/bundled-provisioning.integration.test.js |
      node ../../scripts/check-node-test-tap.mjs
  )
  cleanup
done
