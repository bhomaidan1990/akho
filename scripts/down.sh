#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
if [ -f .akho-ollama-forwarder.pid ]; then
  forwarder_pid=$(cat .akho-ollama-forwarder.pid 2>/dev/null || true)
  case "$forwarder_pid" in
    ''|*[!0-9]*)
      echo "warning: ignoring invalid legacy ollama-forwarder pid file, not killing any process" >&2
      ;;
    *)
      forwarder_cmdline=$(tr '\0' ' ' < "/proc/$forwarder_pid/cmdline" 2>/dev/null || true)
      case "$forwarder_cmdline" in
        *ollama-forwarder*)
          kill "$forwarder_pid" 2>/dev/null || true
          echo "stopped verified legacy ollama-forwarder host process $forwarder_pid"
          ;;
        *)
          if kill -0 "$forwarder_pid" 2>/dev/null; then
            echo "warning: legacy ollama-forwarder pid $forwarder_pid is not a verified ollama-forwarder process, not killing it" >&2
          else
            echo "removed stale legacy ollama-forwarder pid file for dead process $forwarder_pid"
          fi
          ;;
      esac
      ;;
  esac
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
# Always include the legacy profile so an explicitly started legacy
# Ollama forwarder stops too. The external akho-inference network is
# shared with the inference deployment and is never removed here.
profile="--profile legacy-ollama"
# shellcheck disable=SC2086
docker compose $args $profile down $volumes
