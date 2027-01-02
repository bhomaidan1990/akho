# Architecture

Akho is split into single-owner repositories. This repo (`akho`, branch
`test`) is the meta-repo that pins and starts them. There is no shared
package and no desktop shell.

```text
Browser
  |-- editor UI ----> Caddy :8090 --+--> / --> editor (static, Monaco)
  |                                +--> /chat/ --> frontend (static chat)
  |                                +--> /api, /ws --> backend :8080
  |-- chat UI ------> frontend :8091 --> /api, /ws --> backend :8080
  |
Chrome extension (optional, in real Chrome) --> backend (pairing pending)

Backend --> workspace volume, data volume, LlamaRack (llama.cpp) on akho-inference network
Backend --> akho-plugins pinned release (skills, MCP registry, hooks)
```

- The backend is the only stateful service. It owns the agent core, host
  services, workspace access, and the HTTP and WebSocket API described in
  its own README and contracts. It is not published on a host port.
- The frontend and editor are static browser apps. Caddy is the single
  browser ingress on port 8090: it routes `/` to the editor, `/chat/`
  directly to the frontend, and `/api` plus `/ws` to the backend. It
  injects the token server-side, so browser JavaScript never holds it.
  Port 8091 remains the compatibility chat URL, served by the same Caddy
  gateway with identical origin checks and credential injection.
- Plugins are content, not a service. The backend image consumes the exact
  `akho-plugins` commit and release pinned in `components.yaml`. MCP
  servers from its registry start disabled unless the registry says
  otherwise, and workspace trust still gates starting them.
- The Chrome extension runs inside the user's real Chrome and is the only
  part Compose cannot start. It is optional: without it, Akho loses
  real-browser control and nothing else.
- Model access is local by default. Only the backend and LlamaRack
  join the private external `akho-inference` network; the backend
  reaches LlamaRack (llama.cpp) at `http://llamarack:8000/v1` and,
  when an external akho-inference deployment provides it,
  local-swarm-mcp at `http://local-swarm-mcp:8090/mcp`.
  `scripts/up.sh` creates the network when absent and starts bundled
  LlamaRack unless an external one already holds the alias there.
  Ollama is deprecated legacy, explicit only through
  `AKHO_LEGACY_OLLAMA=1` and the `legacy-ollama` profile, with no
  default `OLLAMA_URL`. No model is baked into an image and no model
  name is hardcoded here.

Version coherence is this repo's job: `components.yaml` is authoritative.
CI verifies every pinned repository commit, Compose build context and image
tag, the backend's consumed plugin commit and release, and the frontend's
vendored protocol files against the pinned backend. The smoke workflow then
builds and exercises the pinned combination on the default inference
network, with no legacy Ollama forwarder running.
