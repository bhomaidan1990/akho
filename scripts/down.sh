#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
if [ -f .akho-ollama-forwarder.pid ]; then
  kill "$(cat .akho-ollama-forwarder.pid)" 2>/dev/null || true
  rm -f .akho-ollama-forwarder.pid
fi
# Compose interpolates AKHO_TOKEN even for down; when up never ran there
# is no .env, so supply a throwaway value that is never used to serve.
if [ ! -f .env ]; then AKHO_TOKEN=down-only; export AKHO_TOKEN; fi
# Arguments are compose options (for example -f file), except
# -v/--volumes which belong to down itself, so move those after it.
volumes=""
args=""
for arg in "$@"; do
  case "$arg" in
    -v|--volumes) volumes="$arg" ;;
    *) args="$args $arg" ;;
  esac
done
profile=""
if [ "$(uname -s)" = "Linux" ]; then profile="--profile linux"; fi
# shellcheck disable=SC2086
docker compose $args $profile down $volumes
