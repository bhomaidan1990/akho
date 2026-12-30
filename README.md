# Akho

Akho is a local-first AI coding agent. This branch is the entry point and
bringup for the split architecture. It contains no component source code:
each part lives in its own repository, and this repo pins the exact versions
that are known to work together and starts them as one stack.

The previous desktop application remains on the `devel` and `main` branches
of this repository. Check those out explicitly if you want the old app.

## Components

| Component | Repository | Role |
| --- | --- | --- |
| Backend | [akho-backend](https://github.com/bhomaidan1990/akho-backend) | Agent core, host services, HTTP and WebSocket API |
| Frontend | [akho-frontend](https://github.com/bhomaidan1990/akho-frontend) | Chat UI in the browser |
| Code editor | [akho-code-editor](https://github.com/bhomaidan1990/akho-code-editor) | Monaco workbench in the browser |
| Plugins | [akho-plugins](https://github.com/bhomaidan1990/akho-plugins) | Skills, MCP registry, and hooks per Agent Plugins |
| Chrome extension | [akho-chrome-extension](https://github.com/bhomaidan1990/akho-chrome-extension) | Optional real-Chrome control, installed separately |

Exact pinned versions live in [components.yaml](components.yaml). Nothing
here tracks a floating branch: a component update lands by bumping its pin
in a pull request to this repo after that component's own CI passes, and
rollback is reverting that bump.

## Quickstart

Requirements: Docker with the Compose plugin. Ollama on the host is
optional and discovered live when it runs, no model names are hardcoded.

```bash
git clone https://github.com/bhomaidan1990/akho.git
cd akho
make up
```

That is the whole setup. `make up` generates `.env` with a random
`AKHO_TOKEN` when missing, builds the pinned components, binds
`127.0.0.1:8090` and `127.0.0.1:8091`, allows the localhost and
127.0.0.1 browser origins for those ports, defaults the model endpoint
to `http://host.docker.internal:11434`, and on Linux runs a durable
`ollama-forwarder` Compose service (host networking, restart
unless-stopped) that binds only the Compose bridge gateway address and
forwards it to loopback Ollama, so local models appear with no manual
`OLLAMA_URL`, origin, or port configuration and keep working after a
reboot. Ollama itself stays unreachable from the LAN. `make down`
stops the stack and the forwarder. Every value can still be
overridden in `.env`, see `.env.example`, but none has to be.

Then open:

- Editor: http://127.0.0.1:8090
- Chat frontend: http://127.0.0.1:8091

Open Folder browses the whole host filesystem: Compose mounts the host
root at `/host` in the backend (`AKHO_HOST_MOUNT`, default `/`, narrow
it in `.env` to reduce exposure) and the SSH config read-only, so SSH
machines from your SSH config are listed in Settings, disconnected
machines publish no models, and connecting tunnels that machine's
loopback Ollama only on your click. Cloud provider keys entered in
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

## Optional local inference

The separate akho-inference deployment owns LlamaRack (inference and GPU
lifecycle) and local-swarm-mcp (bounded delegated execution only). Akho
retains planning, dispatch, scheduling, persistence, cancellation and
result acceptance. Start akho-inference first so its external
akho-inference Docker network exists, then attach only the backend:

```bash
docker compose -f compose.yaml -f compose.inference.yaml up -d
```

The backend then reaches http://llamarack:8000/v1 and
http://local-swarm-mcp:8090/mcp on the private network. Without the
override the base stack starts unchanged and Ollama or cloud providers
keep working. With the override but no inference network, Compose
fails clearly instead of silently starting disconnected. Set
AKHO_INFERENCE_NETWORK only if the inference deployment uses a
different network name, for example
AKHO_INFERENCE_NETWORK=custom-inference docker compose -f compose.yaml -f compose.inference.yaml up -d.
Run make validate-inference to render base and override Compose
config and verify only the backend joins the external network. No inference or MCP port is published.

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
`chrome://extensions` with Developer mode enabled. The matching extension
version for this stack is pinned in `components.yaml`.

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
