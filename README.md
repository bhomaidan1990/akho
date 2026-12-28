# Akho

## Plugins

MCP integrations use [Agent Plugins 1.1.0](https://agent-plugins.org/specification): root `plugin.json`, root `mcp.json`, and `skills/<name>/SKILL.md` where applicable. Akho-specific settings belong under `com.akho.desktop`; credentials stay in the secret store.

## Dependencies

```bash
sudo apt install xdotool
# MCP server
uv tool install code-review-graph==2.4.0.1
#  run from the repo root
code-review-graph build
```

## Setup

```bash
npm install
npm run build -w gui && npm run build --prefix desktop
```

## Start

```bash
npm run start --prefix desktop
```

If Electron fails to start because the sandbox is unavailable in your
Linux environment, retry with `ELECTRON_DISABLE_SANDBOX=1` prefixed.
That disables the Chromium sandbox, so prefer the plain command.
