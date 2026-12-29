# AGENTS.md

This branch is the Akho meta-repo: entry point, bringup, and version pins
for the split architecture. It owns no component source code.

## Ownership

- Agent core, host services, HTTP and WebSocket API: `akho-backend`
- Chat UI: `akho-frontend`
- Monaco editor: `akho-code-editor`
- Skills, MCP registry, hooks: `akho-plugins`
- Real-Chrome control: `akho-chrome-extension`
- This repo: README, `components.yaml` pins, Compose bringup, gateway
  config, docs, smoke workflow. Nothing else.

Never copy component code into this repo, and never fix a component bug
here. Fix it in the owning repo, then bump the pin.

## Rules

- Pins in `components.yaml` and the build contexts in `compose.yaml` move
  together in one pull request, only to commits whose own CI passed.
  Never pin a branch name, a floating tag, or `latest`.
- The old desktop application lives on `devel` and `main`. Do not merge
  those branches into this one.
- Secrets stay in `.env`, which is never committed. The browser never
  holds `AKHO_TOKEN`; the gateway and frontend inject it server-side.
- Ports bind to `127.0.0.1` only. Workspace access is shell access.
