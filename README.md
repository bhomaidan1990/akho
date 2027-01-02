# Akho

Akho is a local-first AI coding agent. This branch is the entry point and
bringup for the split architecture. It contains no component source code:
each part lives in its own repository, and this repo pins the exact versions
that are known to work together and starts them as one stack.

The previous desktop application remains on the `devel` and `main` branches
of this repository. Check those out explicitly if you want the old app.
Pull requests to this meta-repo intentionally target `test`, its default
branch. Component repositories, including akho-inference, intentionally
target their own `devel` branch. The different bases are by design, not a
branch mistake to normalize.

## Components

| Component | Repository | Role |
| --- | --- | --- |
| Backend | [akho-backend](https://github.com/bhomaidan1990/akho-backend) | Agent core, host services, HTTP and WebSocket API |
| Frontend | [akho-frontend](https://github.com/bhomaidan1990/akho-frontend) | Chat UI in the browser |
| Code editor | [akho-code-editor](https://github.com/bhomaidan1990/akho-code-editor) | Monaco workbench in the browser |
| Plugins | [akho-plugins](https://github.com/bhomaidan1990/akho-plugins) | Skills, MCP registry, and hooks per Agent Plugins |
| Chrome extension | [akho-chrome-extension](https://github.com/bhomaidan1990/akho-chrome-extension) | Optional real-Chrome control, installed separately |
| Inference | [akho-inference](https://github.com/bhomaidan1990/akho-inference) | LlamaRack (llama.cpp) local inference and local-swarm-mcp, private Docker network |

Exact pinned versions live in [components.yaml](components.yaml). Nothing
here tracks a floating branch: a component update lands by bumping its pin
in a pull request to this repo after that component's own CI passes, and
rollback is reverting that bump.

## Quickstart

Requirements: Docker with the Compose plugin. Local inference is
LlamaRack (llama.cpp), started by `make up` and discovered live on
the private akho-inference network, no model names are hardcoded.
Ollama is deprecated legacy and explicit only, see below.

```bash
git clone https://github.com/bhomaidan1990/akho.git
cd akho
make up
```

That is the whole setup. `make up` generates `.env` with a random
`AKHO_TOKEN` when missing, builds the pinned components, binds
`127.0.0.1:8090` and `127.0.0.1:8091`, allows the localhost and
127.0.0.1 browser origins for those ports, and starts bundled
LlamaRack on the private `akho-inference` Docker network unless an
external LlamaRack already serves that network, in which case it is
reused. Only the backend and LlamaRack join the inference network,
and local models are discovered live at `http://llamarack:8000/v1`.
Register models in the LlamaRack management UI at
http://127.0.0.1:8888. No Ollama forwarder runs by default.
`make down` stops this stack, including the bundled LlamaRack it
started, and never removes the shared inference network or the
LlamaRack config and models volumes. Every value can still be
overridden in `.env`, see `.env.example`, but none has to be.

Then open:

- Editor: http://127.0.0.1:8090
- Chat frontend: http://127.0.0.1:8091

Open Folder browses the whole host filesystem: Compose mounts the host
root at `/host` in the backend (`AKHO_HOST_MOUNT`, default `/`, narrow
it in `.env` to reduce exposure) and the SSH config read-only, so SSH
machines from your SSH config are listed in Settings, disconnected
machines publish no models, and connecting tunnels that machine's
loopback LlamaRack / llama.cpp server (remote port 8888 by default)
only on your explicit click. Cloud provider keys entered in
Settings are stored encrypted in the backend data volume and never
returned by the API.

Warning: workspace access is equivalent to shell access. Opening a
folder makes it writable by the agent wherever your OS user permissions
allow, including system folders and SSH keys under your home. Only open
folders you trust the agent to modify, and never expose these loopback
ports publicly. The backend is not published on a host port: Caddy is
the single ingress and injects the backend token server-side, browser
JavaScript never receives it, and the backend rejects untrusted origins
on every API request.

Useful commands: `make ps`, `make logs`, `make smoke`, `make down`.

## Local inference (default)

`make up` starts bundled LlamaRack (llama.cpp inference and GPU
lifecycle) at the image digest pinned in `components.yaml`, which
matches the pinned akho-inference deployment. If an external
akho-inference deployment is already running and its LlamaRack holds
the `llamarack` alias on the effective inference network, `make up`
reuses it and starts no duplicate; local-swarm-mcp from that
deployment stays reachable at http://local-swarm-mcp:8090/mcp. The
backend joins the external akho-inference network by default in
`compose.yaml` and reaches http://llamarack:8000/v1 on that private
network. Bundled LlamaRack config and models persist in the
`llamarack-config` and `llamarack-models` volumes across
`make down` and `make up`; volumes are deleted only by an explicit
`make down COMPOSE_ARGS=-v` style volume removal. Management binds
`127.0.0.1:8888` only and no inference port is published on the LAN.
When the Docker NVIDIA runtime is available the GPU variant runs,
otherwise the CPU variant runs and up does not hard-fail. A short
actionable error is printed only if LlamaRack start or health fails.
Canonical deployment is `compose.yaml` alone, with no temporary
compose override. `AKHO_INFERENCE_NETWORK` from the environment or
`.env` (environment wins) names the effective network; bundled
LlamaRack joins that name, while an external akho-inference
deployment is fixed to `akho-inference` by its own verify script.
Run `make validate-inference` to render the Compose config and
verify only the backend and LlamaRack join the external network,
the LlamaRack endpoint is the default, and no legacy Ollama service
or URL is present. The network name has one precedence everywhere,
environment then `.env` then `akho-inference`, in `scripts/up.sh`,
Compose, and `scripts/validate-inference-auth.sh`.

After renaming a LlamaRack Instance slug in akho-inference, restart
consumers that cache the slug: recreate local-swarm-mcp with the new
`LLAMARACK_INSTANCE_SLUG`, then restart the Akho backend with
`make up`. Verify no old slug remains in any deployment config file
or discovery, and that the Instance UUID and endpoint survived:
`make verify-slug NEW=<new-slug> OLD=<old-slug> DISCOVERY=models.json UUID=<instance-uuid> ENDPOINT=<endpoint>`
where models.json is a saved `/v1/models` response, or use
`DISCOVERY_URL=<live-models-url>` instead of `DISCOVERY`, with
`LLAMARACK_INFERENCE_API_KEY` in the environment for authenticated
live discovery. The scan includes `.env` consumer config and never
prints its contents. Rollback is
renaming back in akho-inference, restarting the same consumers in the
same order, and running the same check with NEW and OLD swapped.

Component pins move together in one run:
`make bump-pins PINS="backend=<sha> frontend=<sha> plugins=<sha>"`
updates `components.yaml` and `compose.yaml` together and rejects
floating refs. When sibling `frontend/contracts/backend.json` and
`backend/Dockerfile` surfaces are present in the fixture or coordinated
checkout layout, the same run updates the frontend vendored contract
commit and the backend plugins pin too. Then `make check-pins` verifies
every surface and fails closed naming the mismatched surface and values.

For a live, authenticated, read-only qualification of an external
akho-inference deployment (LlamaRack plus local-swarm-mcp), start
that deployment and run this from the Akho repository root:

```bash
set -a
. ../akho-inference/.env
set +a
make validate-inference-auth
```

The check runs in a short-lived container on the private inference
network. It verifies that the configured LlamaRack Instance appears in
authenticated `/v1/models` discovery and that local-swarm-mcp accepts
MCP initialization and `tools/list` with its bearer key, including the
required delegation tools and withheld-tool policy. It does not generate
tokens, spawn tasks, or invoke tools. Credentials are forwarded only to
that temporary container and are never printed or committed. This live
check is intentionally separate from GitHub Actions: hosted runners do
not have access to the private network or local `.env` credentials.

Migration from Ollama: pull or create the model as a LlamaRack
Instance in the management UI (Ollama blobs are not assumed compatible,
use official GGUF), save the LlamaRack inference key in Akho secret
storage, then restart with `make up`. Model names are discovered
live, never hardcoded here.

## Legacy Ollama (deprecated, explicit only)

Ollama is deprecated in favor of LlamaRack and never starts, is
never auto-selected, and has no default URL in this stack. Only if
you explicitly need it on Linux:

```bash
AKHO_LEGACY_OLLAMA=1 make up
```

That sets `OLLAMA_URL` to the host gateway and enables the
`legacy-ollama` Compose profile, whose `ollama-forwarder` service
binds only the Compose bridge gateway and forwards to loopback
Ollama, so Ollama stays unreachable from the LAN. `make down` stops
the forwarder too. Remove `AKHO_LEGACY_OLLAMA` and any `OLLAMA_URL`
from `.env` to return to the LlamaRack default.

If a legacy forwarder from an earlier explicit run is still running
during a later default `make up`, startup loads no Ollama (the backend
`OLLAMA_URL` stays empty) and does not stop that container silently.
It warns with the container and Compose project name and leaves it
running. A stopped forwarder orphan from this Compose project is
removed and reported; forwarders belonging to other Compose projects
are ignored and never touched. To stop a running one explicitly, run
`AKHO_STOP_LEGACY_OLLAMA_FORWARDER=1 make up` or `make down`. A stale
host-process pid file is likewise never killed blindly: only a process
whose command line contains the exact `ollama-forwarder.py` script
token is stopped, any
other live pid is warned about and left alone.

## Plugins

`akho-plugins` is a content package (skills, MCP registry, hooks), not a
service, so Compose does not run it as a container. Its exact commit and
release are recorded in `components.yaml`; the pinned backend Dockerfile
fetches that commit, verifies its SHA and manifest versions, and copies it
into the backend image. CI rejects any mismatch between the component
manifest, backend Dockerfile, and plugin package.

## Chrome extension

The extension is optional and is not part of the Compose stack, because it
must run inside your real Chrome with your profile, tabs, and sessions.
Akho works without it; you only lose control of your real browser.

To install it, clone
[akho-chrome-extension](https://github.com/bhomaidan1990/akho-chrome-extension),
build it there, and load it as an unpacked extension from
`chrome://extensions` with Developer mode enabled. The matching
extension version for this stack is pinned in `components.yaml`.

Status at the pinned version: WebSocket pairing to the backend is not
implemented yet, and the extension still carries its extracted native
messaging transport. This section will gain pairing steps when that lands.

## Development

Clone the component repositories as siblings of this repo and use the dev
override to build from your local checkouts instead of the pinned commits:

```bash
docker compose -f compose.yaml -f compose.dev.yaml up -d --build
```

See [docs/development.md](docs/development.md) for the sibling layout and
the pin-bump procedure, and [docs/architecture.md](docs/architecture.md)
for how the parts talk to each other.

## Where things belong

Bugs and features go to the repository that owns the behavior (see the
table above). This repo only takes issues about bringup, pinning, the
gateway, and documentation. No component code is copied or edited here.
