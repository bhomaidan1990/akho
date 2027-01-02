#!/bin/sh
# Run authenticated, read-only endpoint checks from the private inference network.
# The secrets are forwarded from the caller's environment and are never printed.
set -eu

: "${LLAMARACK_INFERENCE_API_KEY:?source the inference .env and export LLAMARACK_INFERENCE_API_KEY}"
: "${LLAMARACK_INSTANCE_SLUG:?set LLAMARACK_INSTANCE_SLUG after live discovery}"
: "${LOCAL_SWARM_API_KEY:?source the inference .env and export LOCAL_SWARM_API_KEY}"

network=${AKHO_INFERENCE_NETWORK:-}
if [ -z "$network" ] && [ -f .env ]; then
  network=$(sed -n 's/^AKHO_INFERENCE_NETWORK=//p' .env | tail -n 1 | tr -d '\r')
fi
network=${network:-akho-inference}
docker network inspect "$network" >/dev/null 2>&1 || {
  echo "inference Docker network '$network' does not exist; start akho-inference first" >&2
  exit 1
}

script="$(pwd -P)/scripts/check-inference-auth.py"
test -f "$script" || {
  echo "run this target from the Akho repository root" >&2
  exit 1
}

docker run --rm --pull=missing \
  --network "$network" \
  --env LLAMARACK_INFERENCE_API_KEY \
  --env LLAMARACK_INSTANCE_SLUG \
  --env LOCAL_SWARM_API_KEY \
  --mount "type=bind,src=$script,dst=/check-inference-auth.py,readonly" \
  python:3.13-alpine@sha256:2dafa4c95926379dcc636436837cce19e084c7c42cf65f141e011529febca06e \
  python3 /check-inference-auth.py
