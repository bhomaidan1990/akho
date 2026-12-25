import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  createConfigExecutor,
  createMockExecutor,
  runSchedulerCli,
  SchedulerStore,
} from "core/scheduler";

/**
 * Headless `continue run` / `continue schedule …` entry for the desktop
 * engine binary: `node out/engine.cjs run --prompt "…" [--json]`.
 *
 * Design adapted from aaif-goose/goose `goose run` (Apache-2.0):
 * https://github.com/aaif-goose/goose/blob/main/documentation/docs/guides/running-tasks.md
 * Reimplemented in TypeScript; no goose code copied.
 *
 * stdout carries only the run output (or one JSON object with --json);
 * all engine/core logging goes to stderr. Exit codes: 0 ok, 1 run
 * failed, 2 usage error. `--mock` (or CONTINUE_RUN_MOCK=1) runs without
 * a model for smoke tests. Real runs are chat-only and respect MCP
 * workspace trust / permission defaults (see backend/scheduler/runner.ts).
 */
export async function runHeadlessCli(argv: string[]): Promise<number> {
  const useMock =
    argv.includes("--mock") || process.env.CONTINUE_RUN_MOCK === "1";
  const workspaceFlag = argv.indexOf("--workspace");
  const workspaceDir =
    workspaceFlag >= 0 && argv[workspaceFlag + 1]
      ? argv[workspaceFlag + 1]
      : process.cwd();
  const store = new SchedulerStore();
  // Lazily load ConfigHandler/NodeIde on first real execution: the
  // config graph pulls native indexing dependencies (@vscode/sqlite3
  // etc.) that `--mock`, `schedule list/history`, and usage errors must
  // not require in a headless terminal.
  const executor = useMock
    ? createMockExecutor()
    : {
        label: "config",
        async execute(
          input: Parameters<
            ReturnType<typeof createConfigExecutor>["execute"]
          >[0],
        ) {
          const [{ ConfigHandler, LLMLogger }, { NodeIde }] = await Promise.all(
            [import("core/engine"), import("./NodeIde")],
          );
          const ide = new NodeIde(
            pathToFileURL(resolve(input.workspaceDir ?? workspaceDir)).href,
          );
          return createConfigExecutor(
            new ConfigHandler(ide, new LLMLogger()),
          ).execute(input);
        },
      };
  const result = await runSchedulerCli(argv, { store, executor });
  if (result.stdout) {
    process.stdout.write(
      result.stdout.endsWith("\n") ? result.stdout : `${result.stdout}\n`,
    );
  }
  if (result.stderr) {
    process.stderr.write(
      result.stderr.endsWith("\n") ? result.stderr : `${result.stderr}\n`,
    );
  }
  return result.exitCode;
}
