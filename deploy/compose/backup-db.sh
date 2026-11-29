#!/bin/sh
# Run from the source Compose project with all application writers quiesced.
set -eu
umask 077

if [ "$#" -ne 1 ] || [ ! -d "$1" ]; then
  printf '%s\n' 'Usage: sh backup-db.sh <private-backup-directory>' >&2
  exit 2
fi

backup=$(mktemp -d "${1%/}/swellwright-backup.XXXXXXXX")
trap 'rm -f -- "$backup/swellwright.sql.partial" "$backup/swellwright.sql" "$backup/SHA256SUMS" "$backup/COMPLETE"; rmdir -- "$backup"' EXIT
trap 'exit 1' HUP INT TERM

# Use the PostgreSQL service's existing owner credential, never a password argument.
# Stream directly into the new private directory; no shared file in the container.
if ! docker compose exec -T postgres sh -ec '
  PGPASSWORD="$POSTGRES_PASSWORD" exec pg_dump -w -U sw -d swellwright --no-owner --no-acl --no-comments
' </dev/null >"$backup/swellwright.sql.partial" 2>/dev/null; then
  printf '%s\n' 'Database dump or transfer failed; no backup published.' >&2
  exit 1
fi
(
  cd "$backup"
  test -s swellwright.sql.partial
  mv -- swellwright.sql.partial swellwright.sql
  sha256sum -b swellwright.sql >SHA256SUMS
)
# COMPLETE is the publication boundary. An interrupted attempt without it is not a backup.
: >"$backup/COMPLETE"
trap - EXIT
printf '%s\n' "$backup"
