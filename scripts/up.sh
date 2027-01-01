#!/bin/sh
# One-command zero-config bringup: generate the token env file when
# missing, connect the backend to the private akho-inference network
# (LlamaRack llama.cpp inference, local-swarm-mcp), and start the
# pinned stack. Ollama is deprecated legacy and starts only when
# AKHO_LEGACY_OLLAMA=1 is set explicitly. Default up never stops a
# running legacy forwarder silently; see the orphan handling below.
set -eu
cd "$(dirname "$0")/.."

env_file=${AKHO_ENV_FILE:-.env}
env_value() {
  [ -f "$env_file" ] || return 0
  sed -n "s/^$1=//p" "$env_file" | tail -n 1 | tr -d '\r' | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
}
legacy_ollama=${AKHO_LEGACY_OLLAMA:-$(env_value AKHO_LEGACY_OLLAMA)}
stop_legacy_forwarder=${AKHO_STOP_LEGACY_OLLAMA_FORWARDER:-$(env_value AKHO_STOP_LEGACY_OLLAMA_FORWARDER)}
compose_project=${COMPOSE_PROJECT_NAME:-$(env_value COMPOSE_PROJECT_NAME)}
previous_arg=
for arg in "$@"; do
  case "$previous_arg" in
    -p|--project-name) compose_project=$arg ;;
  esac
  case "$arg" in
    --project-name=*) compose_project=${arg#--project-name=} ;;
  esac
  previous_arg=$arg
done
if [ -z "$compose_project" ]; then
  compose_project=$(basename "$PWD")
fi
compose_project=$(printf '%s' "$compose_project" | tr '[:upper:]' '[:lower:]' | sed -e 's/[^a-z0-9_-]/-/g' -e 's/^[^a-z0-9]*//')
stop_stale_forwarder_pid() {
  [ -f .akho-ollama-forwarder.pid ] || return 0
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
  rm -f .akho-ollama-forwarder.pid .akho-ollama-forwarder.log
}
ollama_url_input=${OLLAMA_URL:-$(env_value OLLAMA_URL)}
inference_network=${AKHO_INFERENCE_NETWORK:-$(env_value AKHO_INFERENCE_NETWORK)}
inference_network=${inference_network:-akho-inference}
AKHO_INFERENCE_NETWORK=$inference_network
export AKHO_INFERENCE_NETWORK
if [ "$legacy_ollama" = "1" ]; then
  AKHO_LEGACY_OLLAMA=1
  export AKHO_LEGACY_OLLAMA
  if [ -n "$ollama_url_input" ]; then
    OLLAMA_URL=$ollama_url_input
    export OLLAMA_URL
  fi
else
  AKHO_LEGACY_OLLAMA=
  export AKHO_LEGACY_OLLAMA
  if [ -n "$ollama_url_input" ]; then
    echo "warning: ignoring stale OLLAMA_URL because AKHO_LEGACY_OLLAMA is not 1; Ollama is deprecated legacy, prefer LlamaRack (llama.cpp). Set AKHO_LEGACY_OLLAMA=1 in the environment or .env to enable it explicitly." >&2
  fi
  OLLAMA_URL=
  export OLLAMA_URL
fi
if [ "${AKHO_UP_VALIDATE_ENV:-}" = "1" ]; then
  if [ "$legacy_ollama" = "1" ]; then
    echo "legacy_ollama=1 ollama_url_set=$([ -n "${OLLAMA_URL:-}" ] && echo 1 || echo 0) inference_network=$inference_network"
  else
    echo "legacy_ollama=0 ollama_url_set=0 inference_network=$inference_network"
  fi
  exit 0
fi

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
if [ "$inference_network" != "akho-inference" ]; then
  echo "warning: custom inference network $inference_network; akho-inference is fixed to akho-inference by default and its verify script rejects a rename, so LlamaRack and local-swarm-mcp join this network only after a matching change in that deployment" >&2
fi
if ! docker network inspect "$inference_network" >/dev/null 2>&1; then
  docker network create "$inference_network" >/dev/null
  echo "created inference network $inference_network (start akho-inference so LlamaRack joins it)"
fi
echo "backend inference endpoint http://llamarack:8000/v1 on network $inference_network"

if [ "$legacy_ollama" = "1" ]; then
  # Deprecated legacy Ollama, explicit only. On Linux the
  # ollama-forwarder profile service forwards host loopback Ollama to
  # the bridge gateway only, with restart unless-stopped.
  echo "warning: AKHO_LEGACY_OLLAMA=1, Ollama is deprecated legacy, prefer LlamaRack (llama.cpp)"
  OLLAMA_URL=${OLLAMA_URL:-http://host.docker.internal:${AKHO_OLLAMA_PORT:-11434}}
  export OLLAMA_URL
  if [ "$(uname -s)" = "Linux" ]; then
    stop_stale_forwarder_pid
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
  # Already-running legacy forwarder decision: default up loads no
  # Ollama (OLLAMA_URL stays empty above) and never stops a running
  # container silently. Only containers from this Compose project are
  # ours to report or remove; other projects are left untouched. A
  # stopped orphan from this project is removed and reported. A
  # running one is warned about, and stops only on the explicit
  # AKHO_STOP_LEGACY_OLLAMA_FORWARDER=1 opt-in or make down.
  for forwarder_id in $(docker ps -aq --filter label=com.docker.compose.service=ollama-forwarder 2>/dev/null || true); do
    forwarder_info=$(docker inspect -f '{{.Name}}|{{index .Config.Labels "com.docker.compose.project"}}|{{.State.Running}}' "$forwarder_id" 2>/dev/null || true)
    forwarder_name=${forwarder_info%%|*}
    forwarder_name=${forwarder_name#/}
    forwarder_rest=${forwarder_info#*|}
    forwarder_project=${forwarder_rest%%|*}
    forwarder_running=${forwarder_rest##*|}
    if [ "$forwarder_project" != "$compose_project" ]; then
      continue
    fi
    if [ "$forwarder_running" = "true" ]; then
      if [ "$stop_legacy_forwarder" = "1" ]; then
        docker stop "$forwarder_id" >/dev/null
        docker rm "$forwarder_id" >/dev/null
        echo "stopped and removed running legacy ollama-forwarder $forwarder_name from Compose project $compose_project because AKHO_STOP_LEGACY_OLLAMA_FORWARDER=1"
      else
        echo "warning: legacy ollama-forwarder container $forwarder_name from Compose project $compose_project is still running without AKHO_LEGACY_OLLAMA=1; default up does not stop it and does not load Ollama because OLLAMA_URL is empty. Stop it explicitly with AKHO_STOP_LEGACY_OLLAMA_FORWARDER=1 make up, or make down." >&2
      fi
    else
      docker rm "$forwarder_id" >/dev/null
      echo "removed stopped legacy ollama-forwarder orphan $forwarder_name from Compose project $compose_project"
    fi
  done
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
