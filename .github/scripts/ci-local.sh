#!/usr/bin/env bash
# Local/CI-gate dependency installs without the node-gyp cache race.
#
# The root npm workspace (backend, shared, chat, editor) and desktop/ both
# install native modules (@vscode/sqlite3, @lancedb/lancedb,
# onnxruntime-node). Running `npm ci` for them in parallel -- including from
# two different worktrees/gates on the same machine -- races on the shared
# ~/.cache/node-gyp header cache and corrupts the extraction. Native trees
# therefore install one at a time under a machine-wide flock.
#
# Usage:
#   .github/scripts/ci-local.sh                 # root workspace + desktop
#   .github/scripts/ci-local.sh .               # only the root workspace
#   .github/scripts/ci-local.sh --dry-run desktop
#
# Extra npm flags can be passed after --, e.g.:
#   .github/scripts/ci-local.sh . -- --no-fund
#
# The lock file defaults to ${TMPDIR:-/tmp}/continue-npm-ci-native.lock and
# can be overridden with CONTINUE_NPM_CI_LOCK. All gates/worktrees on one
# machine must share the same lock path for serialization to hold.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
lock_file="${CONTINUE_NPM_CI_LOCK:-${TMPDIR:-/tmp}/continue-npm-ci-native.lock}"

# Trees whose install builds/downloads native modules into the shared
# node-gyp cache. Keep in sync with allowScripts in their package.json.
native_trees=("." "desktop")

dry_run=0
trees=()
npm_args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run)
      dry_run=1
      shift
      ;;
    --)
      shift
      npm_args=("$@")
      break
      ;;
    -h | --help)
      sed -n '2,21p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      trees+=("$1")
      shift
      ;;
  esac
done
if [ "${#trees[@]}" -eq 0 ]; then
  trees=("." "desktop")
fi

is_native() {
  local tree="$1" native
  for native in "${native_trees[@]}"; do
    [ "$tree" = "$native" ] && return 0
  done
  return 1
}

# Validate every tree before installing anything.
for tree in "${trees[@]}"; do
  case "$tree" in
    /* | *".."* )
      echo "ci-local: tree must be a repo-relative path: $tree" >&2
      exit 2
      ;;
  esac
  if [ ! -f "$repo_root/$tree/package.json" ] ||
    [ ! -f "$repo_root/$tree/package-lock.json" ]; then
    echo "ci-local: $tree has no package.json/package-lock.json" >&2
    exit 2
  fi
done

run_npm_ci() {
  local tree="$1"
  echo "==> npm ci ($tree)"
  if [ "$dry_run" -eq 1 ]; then
    echo "    (dry run) cd $tree && npm ci ${npm_args[*]:-}"
    return 0
  fi
  (cd "$repo_root/$tree" && npm ci ${npm_args[@]+"${npm_args[@]}"})
}

run_native_npm_ci() {
  local tree="$1"
  if [ "$dry_run" -eq 1 ]; then
    echo "==> npm ci ($tree) [native: flock $lock_file]"
    echo "    (dry run) flock $lock_file npm ci ${npm_args[*]:-}"
    return 0
  fi
  if ! command -v flock >/dev/null 2>&1; then
    echo "ci-local: flock not found; refusing to install native tree" >&2
    echo "  $tree without serialization (parallel npm ci corrupts the" >&2
    echo "  shared node-gyp cache). Install util-linux flock, or run" >&2
    echo "  'npm ci' in $tree manually, one native tree at a time." >&2
    return 1
  fi
  echo "==> npm ci ($tree) [native: waiting for flock $lock_file]"
  # Hold the lock for the whole install; a second gate/worktree blocks here
  # instead of racing on ~/.cache/node-gyp.
  (
    flock -x 9
    echo "==> npm ci ($tree) [native: lock held]"
    cd "$repo_root/$tree" && npm ci ${npm_args[@]+"${npm_args[@]}"}
  ) 9>"$lock_file"
}

# Non-native trees in parallel; native trees serially under the lock.
# Start the non-native installs first so they overlap the native ones.
pids=()
pid_trees=()
for tree in "${trees[@]}"; do
  if ! is_native "$tree"; then
    run_npm_ci "$tree" &
    pids+=($!)
    pid_trees+=("$tree")
  fi
done

status=0
for tree in "${trees[@]}"; do
  if is_native "$tree"; then
    if ! run_native_npm_ci "$tree"; then
      echo "ci-local: npm ci failed in $tree" >&2
      status=1
      break
    fi
  fi
done

if [ "${#pids[@]}" -gt 0 ]; then
  for i in "${!pids[@]}"; do
    if ! wait "${pids[$i]}"; then
      echo "ci-local: npm ci failed in ${pid_trees[$i]}" >&2
      status=1
    fi
  done
fi
exit "$status"
