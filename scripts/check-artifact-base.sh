#!/bin/sh
# Run the verifier of a trusted base commit against a candidate commit that is not trusted.
#
#   check-artifact-base.sh GIT_DIR BASE HEAD
#
# GIT_DIR is a git directory made by the caller (for example `trusted/.git` of a checkout of BASE, into which the candidate
# commit was fetched); BASE and HEAD are full commit ids in it. The candidate is never checked out: Git is told the directory
# with --git-dir (it never looks for a repository inside the candidate, so a repository committed by the candidate cannot
# supply a configuration or an object store), and the verifier reads the objects of both commits from there. Nothing from
# the candidate is run.
set -eu
gitdir=${1:-}
base=${2:-}
head=${3:-}
[ -d "$gitdir" ] || { echo "A git directory is required" >&2; exit 1; }
for id in "$base" "$head"; do
    case $id in
        *[!0-9a-f]*) echo "Exact commit ids are required" >&2; exit 1 ;;
    esac
    case ${#id} in
        40|64) ;;
        *) echo "Exact commit ids are required" >&2; exit 1 ;;
    esac
done
export GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1 GIT_CONFIG_NOSYSTEM=1
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
git --git-dir="$gitdir" cat-file blob "$base:scripts/artifact-manifest.mjs" >"$tmp/artifact-manifest.mjs"
SW_ARTIFACT_GIT_DIR="$gitdir" SW_ARTIFACT_BASE_REF="$base" SW_ARTIFACT_HEAD_REF="$head" \
    node "$tmp/artifact-manifest.mjs" --check
