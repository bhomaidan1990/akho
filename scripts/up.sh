#!/bin/sh
# One-command zero-config bringup: generate the token env file when
# missing, connect the backend to the private akho-inference network
# (LlamaRack llama.cpp inference, local-swarm-mcp), and start the
# pinned stack. Ollama is deprecated legacy and starts only when
# AKHO_LEGACY_OLLAMA=1 is set explicitly.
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

# Default local inference: LlamaRack on the external akho-inference
# network. Create the empty network when the inference deployment has
# not started yet, so the backend connects now and live discovery
# finds LlamaRack models as soon as akho-inference joins the network.
# The network is external and shared: make down never removes it.
inference_network=${AKHO_INFERENCE_NETWORK:-akho-inference}
if ! docker network inspect "$inference_network" >/dev/null 2>&1; then
  docker network create "$inference_network" >/dev/null
  echo "created inference network $inference_network (start akho-inference so LlamaRack joins it)"
fi
echo "backend inference endpoint http://llamarack:8000/v1 on network $inference_network"

if [ "${AKHO_LEGACY_OLLAMA:-}" = "1" ]; then
  # Deprecated legacy Ollama, explicit only. On Linux the
  # ollama-forwarder profile service forwards host loopback Ollama to
  # the bridge gateway only, with restart unless-stopped.
  echo "warning: AKHO_LEGACY_OLLAMA=1, Ollama is deprecated legacy, prefer LlamaRack (llama.cpp)"
  OLLAMA_URL=${OLLAMA_URL:-http://host.docker.internal:${AKHO_OLLAMA_PORT:-11434}}
  export OLLAMA_URL
  if [ "$(uname -s)" = "Linux" ]; then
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
    docker compose "$@" --profile legacy-ollama up -d --build
    echo "forwarding host Ollama 127.0.0.1:${AKHO_OLLAMA_PORT:-11434} to Compose bridge $gateway:${AKHO_OLLAMA_PORT:-11434} (legacy ollama-forwarder service)"
  else
    # shellcheck disable=SC2086
    docker compose "$@" --profile legacy-ollama up -d --build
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
