# Architecture

Akho is split into single-owner repositories. This repo (`akho`, branch
`test`) is the meta-repo that pins and starts them. There is no shared
package and no desktop shell.

```text
Browser
  |-- editor UI ----> gateway :8090 --+--> editor (static, Monaco)
  |                                   +--> /api, /ws --> backend :8080
  |-- chat UI ------> frontend :8091 -+--> /api, /ws --> backend :8080
  |
Chrome extension (optional, in real Chrome) --> backend (pairing pending)

Backend --> workspace volume, data volume, model endpoint (Ollama)
Backend --> akho-plugins pinned release (skills, MCP registry, hooks)
```

- The backend is the only stateful service. It owns the agent core, host
  services, workspace access, and the HTTP and WebSocket API described in
  its own README and contracts. It is not published on a host port.
- The frontend and editor are static browser apps. Each talks to the
  backend over `/api` and `/ws`; the token is injected server-side by the
  frontend's nginx and by this repo's gateway for the editor, so the
  browser never holds it.
- Plugins are content, not a service. The backend consumes the pinned
  `akho-plugins` release; MCP servers from its registry start disabled
  unless the registry says otherwise, and workspace trust still gates
  starting them.
- The Chrome extension runs inside the user's real Chrome and is the only
  part Compose cannot start. It is optional: without it, Akho loses
  real-browser control and nothing else.
- Model access is external. The backend reaches Ollama (or another
  configured endpoint) through `OLLAMA_URL`; no model is baked into an
  image and no model name is hardcoded here.

Version coherence is this repo's job: `components.yaml` pins one exact
commit per component, Compose builds from those commits, and the smoke
workflow proves the pinned combination starts and answers.
