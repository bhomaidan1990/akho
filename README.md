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

Requirements: Docker with the Compose plugin, and a local model endpoint
(Ollama on the host by default).

```bash
git clone https://github.com/bhomaidan1990/akho.git
cd akho
cp .env.example .env
# Edit .env: set AKHO_TOKEN to a long random value and WORKSPACE_DIR
# to the folder Akho may read and edit.
docker compose up -d --build
```

Compose builds the backend, frontend, and editor images directly from the
pinned commits in `components.yaml`, so the first start takes a while.
Later starts reuse the built images.

Then open:

- Editor: http://127.0.0.1:8090
- Chat frontend: http://127.0.0.1:8091

The backend is not published on a host port. Caddy is the single ingress
for the editor (`/`), chat (`/chat/`), API (`/api/`), and WebSocket (`/ws`)
on port 8090; it injects the backend token server-side. Port 8091 remains
the compatibility entry point for the chat frontend, now served by the same
Caddy gateway with identical origin checks and credential injection. Browser
JavaScript never receives the backend token. Everything binds to `127.0.0.1` only. Workspace access
is equivalent to shell access: do not expose these ports publicly.

Useful commands:

```bash
docker compose ps
docker compose logs -f
docker compose down
```

Or the same through `make up`, `make logs`, `make down`, `make smoke`.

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
