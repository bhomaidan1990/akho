# Scheduler + headless run

Design adapted from aaif-goose/goose scheduler and `goose run`
(Apache-2.0): <https://github.com/aaif-goose/goose/tree/main/crates/goose/src/scheduler>
and <https://github.com/aaif-goose/goose/blob/main/documentation/docs/guides/running-tasks.md>.
Reimplemented in TypeScript; no goose code copied and no goose branding.

## What it does

- **Schedules**: run an inline prompt on a 5-field cron expression
  (local time). Managed from the GUI **Schedules**
  tab (cron presets + custom expression, enable/disable, run now, delete,
  run history with expandable output) or the CLI.
- **Headless CLI** in the desktop engine binary:

  ```sh
  node out/engine.cjs run --prompt "Summarize the changelog" [--json]
  node out/engine.cjs run --prompt "Summarize {{topic}}" --param topic=git [--json]
  node out/engine.cjs schedule list|add|enable|disable|remove|run-now|history|on|off
  ```

  Exit codes: `0` success, `1` run failed, `2` usage error. `--json` prints
  exactly one JSON object to stdout; engine logging goes to stderr.
  `--mock` (or `CONTINUE_RUN_MOCK=1`) runs a deterministic echo executor
  without a configured model, for smoke tests/CI.

## Safety defaults (deliberate)

- **Off by default**: the global scheduler switch defaults to off, and a
  newly created schedule is disabled until explicitly enabled.
- **Only while running**: schedules fire only while the desktop app / core
  engine process hosting the scheduler is running. There is no OS daemon
  or crontab integration; closing the app pauses schedules.
- **Missed-run policy** per schedule: `skip` (default; audit-logged, advance
  to the next future slot) or `run-once` (execute once on next start).
- **Chat-only unattended runs**: no tools are offered to the model, so no
  tool approval is bypassed and MCP workspace trust / tool pinning are
  never circumvented. Config loads through the normal `ConfigHandler`
  path; an untrusted workspace `.mcp.json` is not started for a run.
- **Named model applied fail-closed**: a schedule/CLI `--model` must
  match a configured chat model; a named model that is not configured
  fails the run (no silent fallback to the selected model).
- **Audit log**: enable/disable, create/update/delete, run
  started/succeeded/failed, overlap skips, and missed runs are recorded.
- **Store**: `~/.continue/scheduler.json` (override with
  `CONTINUE_SCHEDULER_PATH`), written atomically with `0600` permissions;
  run history and audit entries are capped. Overlapping runs of the same
  schedule are skipped and audit-logged. At most two scheduled runs execute
  at once; a further due schedule starts when a slot is free. Runs time out after 10 minutes
  by default (per-schedule `timeoutMs`).

## Known limits

- No OS-level scheduling, no notifications, no tool-using unattended runs.
  Those need a separate security decision (explicit per-schedule opt-in
  plus a permission policy), not a schedule field.
