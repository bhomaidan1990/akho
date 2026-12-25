import { describeCron, nextCronRun } from "@continuedev/shared/scheduler/cron";
import { executeHeadlessRun, RunExecutor } from "./runner";
import { Scheduler } from "./scheduler";
import { SchedulerStore } from "./store";

/**
 * `continue run` / `continue schedule …` command implementation.
 *
 * Design adapted from aaif-goose/goose `goose run` (Apache-2.0):
 * https://github.com/aaif-goose/goose/blob/main/documentation/docs/guides/running-tasks.md
 * Reimplemented in TypeScript; no goose code copied.
 *
 * Exit codes: 0 success, 1 run failed, 2 usage error.
 * `--json` prints exactly one JSON object to stdout (logs go to stderr
 * in the desktop engine), suitable for scripts/CI.
 */

export const CLI_USAGE = `Usage:
  continue run --prompt <text> [--model <title>]
               [--workspace <dir>] [--timeout <ms>] [--param k=v ...]
               [--mock] [--json]
  continue schedule list [--json]
  continue schedule add --name <name> --cron "<5-field cron>"
               --prompt <text> [--enable]
               [--missed skip|run-once] [--model <title>] [--json]
  continue schedule enable|disable|remove|run-now <id> [--json]
  continue schedule history [--limit <n>] [--json]
  continue schedule on|off [--json]   (global switch, default off)

Notes:
  Schedules only fire while the desktop app/engine is running.
  A named --model must exist in config: a missing named model fails
  the run (no fallback). Unattended runs are chat-only, so autonomous
  permission is never implicit and untrusted MCP never starts.
  --mock runs without a model (deterministic echo) for smoke tests.`;

export interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface ParsedArgs {
  positional: string[];
  flags: Map<string, string | true>;
  params: Record<string, string>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  const params: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      const inlineValue = eq >= 0 ? arg.slice(eq + 1) : undefined;
      if (key === "param") {
        const value = inlineValue ?? argv[++i];
        const sep = value?.indexOf("=") ?? -1;
        if (!value || sep < 1) {
          throw new Error("--param expects key=value");
        }
        params[value.slice(0, sep)] = value.slice(sep + 1);
        continue;
      }
      if (
        inlineValue === undefined &&
        ["json", "mock", "enable", "help"].includes(key)
      ) {
        flags.set(key, true);
      } else {
        const value = inlineValue ?? argv[++i];
        if (value === undefined) {
          throw new Error(`--${key} expects a value`);
        }
        flags.set(key, value);
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags, params };
}

function flagString(
  flags: Map<string, string | true>,
  key: string,
): string | undefined {
  const value = flags.get(key);
  return typeof value === "string" ? value : undefined;
}

function ok(json: boolean, payload: unknown, human: string): CliResult {
  return {
    exitCode: 0,
    stdout: json ? JSON.stringify(payload, null, 2) : human,
    stderr: "",
  };
}

export async function runSchedulerCli(
  argv: string[],
  deps: { store: SchedulerStore; executor: RunExecutor },
): Promise<CliResult> {
  const { store, executor } = deps;
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    return {
      exitCode: 2,
      stdout: "",
      stderr: `${err instanceof Error ? err.message : String(err)}\n${CLI_USAGE}`,
    };
  }
  const json = parsed.flags.has("json");
  const [command, sub, ...rest] = parsed.positional;

  try {
    if (!command || command === "help" || parsed.flags.has("help")) {
      return { exitCode: command ? 0 : 2, stdout: CLI_USAGE, stderr: "" };
    }

    if (command === "run") {
      const prompt = flagString(parsed.flags, "prompt");
      if (!prompt) {
        return {
          exitCode: 2,
          stdout: "",
          stderr: `Provide --prompt <text>\n${CLI_USAGE}`,
        };
      }
      const timeoutRaw = flagString(parsed.flags, "timeout");
      const run = await executeHeadlessRun(
        executor,
        {
          name: flagString(parsed.flags, "name") ?? "continue run",
          prompt,
          params: parsed.params,
          workspaceDir: flagString(parsed.flags, "workspace"),
          modelTitle: flagString(parsed.flags, "model"),
          timeoutMs: timeoutRaw ? Number(timeoutRaw) : undefined,
          trigger: "cli",
        },
        (r) => store.recordRun(r),
      );
      if (run.status === "succeeded") {
        return ok(json, run, run.output ?? "");
      }
      return {
        exitCode: run.exitCode ?? 1,
        stdout: json ? JSON.stringify(run, null, 2) : "",
        stderr: run.error ?? "Run failed",
      };
    }

    if (command === "schedule") {
      switch (sub) {
        case "list": {
          const state = store.getState();
          const human = [
            `Scheduler: ${state.enabled ? "ON" : "OFF (default)"} — fires only while desktop/engine is running`,
            ...state.schedules.map(
              (s) =>
                `${s.id}  ${s.enabled ? "enabled " : "disabled"}  ${describeCron(s.cron)}  next=${s.nextRunAt ?? "-"}  ${s.name}`,
            ),
          ].join("\n");
          return ok(json, state, human);
        }
        case "add": {
          const name = flagString(parsed.flags, "name");
          const cron = flagString(parsed.flags, "cron");
          if (!name || !cron) {
            return {
              exitCode: 2,
              stdout: "",
              stderr: `schedule add needs --name and --cron\n${CLI_USAGE}`,
            };
          }
          const missed = flagString(parsed.flags, "missed");
          if (missed && missed !== "skip" && missed !== "run-once") {
            return {
              exitCode: 2,
              stdout: "",
              stderr: "--missed must be skip or run-once",
            };
          }
          const schedule = store.createSchedule({
            name,
            cron,
            prompt: flagString(parsed.flags, "prompt"),
            params: parsed.params,
            workspaceDir: flagString(parsed.flags, "workspace"),
            modelTitle: flagString(parsed.flags, "model"),
            enabled: parsed.flags.has("enable"),
            missedRunPolicy: missed as "skip" | "run-once" | undefined,
          });
          return ok(
            json,
            schedule,
            `Created ${schedule.id} (${describeCron(schedule.cron)}, enabled=${schedule.enabled}, next=${schedule.nextRunAt ?? "-"})`,
          );
        }
        case "enable":
        case "disable": {
          const id = rest[0];
          if (!id) return { exitCode: 2, stdout: "", stderr: CLI_USAGE };
          const schedule = store.updateSchedule(id, {
            enabled: sub === "enable",
          });
          return ok(
            json,
            schedule,
            `${schedule.name}: enabled=${schedule.enabled} next=${schedule.nextRunAt ?? "-"}`,
          );
        }
        case "remove": {
          const id = rest[0];
          if (!id) return { exitCode: 2, stdout: "", stderr: CLI_USAGE };
          store.deleteSchedule(id);
          return ok(json, { deleted: id }, `Deleted ${id}`);
        }
        case "run-now": {
          const id = rest[0];
          if (!id) return { exitCode: 2, stdout: "", stderr: CLI_USAGE };
          const scheduler = new Scheduler(store, executor);
          const run = await scheduler.runNow(id);
          return run.status === "succeeded"
            ? ok(json, run, run.output ?? "")
            : {
                exitCode: run.exitCode ?? 1,
                stdout: json ? JSON.stringify(run, null, 2) : "",
                stderr: run.error ?? "Run failed",
              };
        }
        case "history": {
          const limit = Number(flagString(parsed.flags, "limit") ?? 20);
          const runs = store.listRuns(limit);
          const human = runs
            .map(
              (r) =>
                `${r.startedAt}  ${r.status}  exit=${r.exitCode ?? "-"}  ${r.scheduleName} (${r.trigger})${r.error ? ` — ${r.error}` : ""}`,
            )
            .join("\n");
          return ok(json, runs, human || "No runs yet");
        }
        case "on":
        case "off": {
          const state = store.setEnabled(sub === "on");
          return ok(
            json,
            { enabled: state.enabled },
            `Scheduler ${state.enabled ? "ON — fires only while desktop/engine is running" : "OFF"}`,
          );
        }
        case "next": {
          const cron = rest.join(" ");
          const next = nextCronRun(cron);
          return ok(
            json,
            { cron, nextRunAt: next?.toISOString() ?? null },
            next ? next.toISOString() : "never",
          );
        }
        default:
          return { exitCode: 2, stdout: "", stderr: CLI_USAGE };
      }
    }

    return { exitCode: 2, stdout: "", stderr: CLI_USAGE };
  } catch (err) {
    return {
      exitCode: 1,
      stdout: json
        ? JSON.stringify(
            { error: err instanceof Error ? err.message : String(err) },
            null,
            2,
          )
        : "",
      stderr: err instanceof Error ? err.message : String(err),
    };
  }
}
