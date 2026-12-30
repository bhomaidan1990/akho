#!/bin/sh
# One-command zero-config bringup: generate the token env file when
# missing, start the pinned stack, and forward a loopback-only host
# Ollama to the Compose bridge gateway on Linux so the backend default
# http://host.docker.internal:11434 works with no manual configuration.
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

# shellcheck disable=SC2086
docker compose "$@" up -d --build

# Forward host loopback Ollama to the bridge gateway only. The bind
# address is the Compose network gateway, not a LAN address.
if [ "$(uname -s)" = "Linux" ] && command -v python3 >/dev/null 2>&1; then
  if curl -fsS --max-time 2 http://127.0.0.1:11434/api/tags >/dev/null 2>&1; then
    gateway=$(docker compose "$@" exec -T backend getent hosts host.docker.internal | awk '{print $1; exit}')
    if [ -n "$gateway" ] && ! curl -fsS --max-time 2 "http://$gateway:11434/api/tags" >/dev/null 2>&1; then
      if [ -f .akho-ollama-forwarder.pid ] && kill -0 "$(cat .akho-ollama-forwarder.pid)" 2>/dev/null; then
        kill "$(cat .akho-ollama-forwarder.pid)" || true
      fi
      nohup python3 scripts/ollama-forwarder.py "$gateway" 11434 127.0.0.1 11434 >.akho-ollama-forwarder.log 2>&1 &
      echo $! > .akho-ollama-forwarder.pid
      echo "forwarding host Ollama 127.0.0.1:11434 to Compose bridge $gateway:11434"
    fi
  else
    echo "note: no Ollama answering on host 127.0.0.1:11434, local models will be empty until it runs"
  fi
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
