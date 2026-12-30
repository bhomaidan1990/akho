#!/bin/sh
# One-command zero-config bringup: generate the token env file when
# missing, start the pinned stack, and on Linux start the durable
# ollama-forwarder Compose service so the backend default
# http://host.docker.internal:11434 works with no manual configuration
# and survives reboots.
set -eu
cd "$(dirname "$0")/.."

if [ ! -f .env ] || ! grep -q '^AKHO_TOKEN=.' .env; then
  umask 077
  if command -v openssl >/dev/null 2>&1; then
    token=$(openssl rand -hex 32)
  else
    token=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
  fi
  printf 'AKHO_TOKEN=%s\n' "$token" >> .env
  echo "generated AKHO_TOKEN in .env"
fi
mkdir -p "${WORKSPACE_DIR:-$HOME/workspace}"
mkdir -p "${AKHO_GH_CONFIG:-$HOME/.config/gh}"

# On Linux the ollama-forwarder Compose service forwards host loopback
# Ollama to the bridge gateway only, with restart unless-stopped, so it
# survives reboots. Start the backend first to create the network and
# learn the gateway address host.docker.internal resolves to, then start
# the whole stack with the linux profile and that one bind address.
if [ "$(uname -s)" = "Linux" ]; then
  # Migration: stop the legacy host-process forwarder, if any, so the
  # Compose service can bind the gateway port.
  if [ -f .akho-ollama-forwarder.pid ]; then
    kill "$(cat .akho-ollama-forwarder.pid)" 2>/dev/null || true
    rm -f .akho-ollama-forwarder.pid .akho-ollama-forwarder.log
  fi
  # shellcheck disable=SC2086
  docker compose "$@" up -d --build backend
  gateway=""
  for i in $(seq 1 30); do
    gateway=$(docker compose "$@" exec -T backend getent hosts host.docker.internal 2>/dev/null | awk '{print $1; exit}') || true
    if [ -n "$gateway" ]; then break; fi
    sleep 2
  done
  if [ -z "$gateway" ]; then
    echo "could not resolve host.docker.internal in the backend container" >&2
    exit 1
  fi
  AKHO_OLLAMA_FORWARD_BIND=$gateway
  export AKHO_OLLAMA_FORWARD_BIND
  # shellcheck disable=SC2086
  docker compose "$@" --profile linux up -d --build
  echo "forwarding host Ollama 127.0.0.1:${AKHO_OLLAMA_PORT:-11434} to Compose bridge $gateway:${AKHO_OLLAMA_PORT:-11434} (ollama-forwarder service, restart unless-stopped)"
  if ! curl -fsS --max-time 2 "http://127.0.0.1:${AKHO_OLLAMA_PORT:-11434}/api/tags" >/dev/null 2>&1; then
    echo "note: no Ollama answering on host 127.0.0.1:${AKHO_OLLAMA_PORT:-11434}, local models will be empty until it runs"
  fi
else
  # shellcheck disable=SC2086
  docker compose "$@" up -d --build
fi

port=${AKHO_PORT:-8090}
for i in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:$port/healthz" >/dev/null 2>&1; then
    echo "Akho ready: http://127.0.0.1:$port (chat http://127.0.0.1:${AKHO_FRONTEND_PORT:-8091})"
    echo "warning: Open Folder can browse the whole host filesystem, and opening a folder makes it writable by the agent wherever your OS user permissions allow."
    exit 0
  fi
  sleep 2
done
echo "backend did not become healthy, see: docker compose logs" >&2
exit 1
