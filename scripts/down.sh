#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
. ./scripts/legacy-ollama-pid.sh
stop_stale_forwarder_pid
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
# Always include the legacy and bundled LlamaRack profiles so the
# containers this stack started stop too. Compose down only touches
# this project, so an external akho-inference deployment is never
# stopped, the shared external network is never removed, and data
# volumes are deleted only with explicit -v.
profile="--profile legacy-ollama --profile bundled-llamarack --profile bundled-llamarack-gpu"
# shellcheck disable=SC2086
docker compose $args $profile down $volumes
