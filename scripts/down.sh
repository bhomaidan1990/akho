#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
if [ -f .akho-ollama-forwarder.pid ]; then
  kill "$(cat .akho-ollama-forwarder.pid)" 2>/dev/null || true
  rm -f .akho-ollama-forwarder.pid
fi
# shellcheck disable=SC2086
docker compose "$@" down
