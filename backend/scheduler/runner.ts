import { randomUUID } from "node:crypto";

import type { ConfigHandler } from "../config/ConfigHandler";

import {
  DEFAULT_RUN_TIMEOUT_MS,
  RunTrigger,
  Schedule,
  ScheduleRun,
} from "@continuedev/shared/scheduler/types";

/**
 * A headless run executor: prompt in, text out. Injected so the scheduler
 * and CLI can be tested with a mock and no model configured.
 */
export interface RunExecutor {
  readonly label: string;
  execute(input: {
    prompt: string;
    /** Schedule/CLI model override. A named model must exist in config. */
    modelTitle?: string;
    workspaceDir?: string;
    signal: AbortSignal;
  }): Promise<{ output: string; modelTitle?: string }>;
}

/** Deterministic executor for smoke tests / CI without a model. */
export function createMockExecutor(): RunExecutor {
  return {
    label: "mock",
    async execute({ prompt, modelTitle }) {
      return { output: `MOCK: ${prompt}`, modelTitle: modelTitle ?? "mock" };
    },
  };
}

/**
 * Real executor backed by the user's configured chat model.
 *
 * Unattended-safety contract:
 * - Chat-only: no `tools` are passed in completion options, so the model
 *   cannot invoke tools/MCP during a scheduled or headless run and no
 *   tool-approval prompt is bypassed (there is nobody to approve).
 * - Config loads through the normal ConfigHandler path, so MCP workspace
 *   trust (#24) and tool pinning (#25) apply exactly as in the GUI; this
 *   code never grants trust or starts an untrusted workspace MCP server.
 * - Permission defaults are untouched: nothing here widens what the
 *   interactive agent may do.
 */
export function createConfigExecutor(
  configHandler: ConfigHandler,
): RunExecutor {
  return {
    label: "config",
    async execute({ prompt, modelTitle, signal }) {
      const { config } = await configHandler.loadConfig();
      if (!config) {
        throw new Error(
          "No Continue config loaded; configure a chat model first (or use --mock)",
        );
      }
      const candidates = config.modelsByRole.chat ?? [];
      // Fail-closed model selection: a named model must exist in config
      // (no silent fallback); otherwise the selected chat model is used.
      const effectiveModelTitle =
        modelTitle ?? config.selectedModelByRole.chat?.title;
      const model = candidates.find(
        (m) =>
          m.title === effectiveModelTitle || m.model === effectiveModelTitle,
      );
      if (!model) {
        // Validation passed but selection vanished: still fail, never guess.
        throw new Error(
          `Chat model "${effectiveModelTitle ?? "(none selected)"}" is not in config`,
        );
      }
      let output = "";
      const gen = model.streamChat(
        [{ role: "user", content: prompt }],
        signal,
        {}, // no tools: unattended runs must not bypass approvals/trust
      );
      for await (const chunk of gen) {
        if (chunk.role !== "assistant") continue;
        if (typeof chunk.content === "string") {
          output += chunk.content;
        } else if (Array.isArray(chunk.content)) {
          for (const part of chunk.content) {
            if (part.type === "text") output += part.text;
          }
        }
      }
      return { output, modelTitle: model.title };
    },
  };
}

/** Substitute {{param}} placeholders; unknown ones stay visible. */
export function substituteParams(
  text: string,
  params?: Record<string, string>,
): string {
  if (!params) return text;
  return text.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (match, key: string) =>
    key in params ? params[key] : match,
  );
}

export interface HeadlessRunInput {
  name: string;
  prompt?: string;
  params?: Record<string, string>;
  workspaceDir?: string;
  modelTitle?: string;
  timeoutMs?: number;
  trigger: RunTrigger;
  scheduleId?: string | null;
}

/**
 * Execute one headless run and return its record. Never throws for run
 * failures: they are captured as status "failed" + exitCode 1 so callers
 * (scheduler, CLI) can persist/report uniformly.
 */
export async function executeHeadlessRun(
  executor: RunExecutor,
  input: HeadlessRunInput,
  onUpdate?: (run: ScheduleRun) => void,
): Promise<ScheduleRun> {
  const run: ScheduleRun = {
    id: randomUUID(),
    scheduleId: input.scheduleId ?? null,
    scheduleName: input.name,
    trigger: input.trigger,
    status: "running",
    startedAt: new Date().toISOString(),
  };
  onUpdate?.({ ...run });
  const timeoutMs = input.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    if (!input.prompt?.trim()) {
      throw new Error("A headless run needs a prompt");
    }
    const result = await Promise.race([
      executor.execute({
        prompt: substituteParams(input.prompt, input.params),
        modelTitle: input.modelTitle,
        workspaceDir: input.workspaceDir,
        signal: controller.signal,
      }),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener("abort", () =>
          reject(new Error(`Run timed out after ${timeoutMs}ms`)),
        );
      }),
    ]);
    run.status = "succeeded";
    run.exitCode = 0;
    run.output = result.output;
    run.modelTitle = result.modelTitle;
  } catch (err) {
    run.status = "failed";
    run.exitCode = 1;
    run.error = err instanceof Error ? err.message : String(err);
  } finally {
    clearTimeout(timer);
    run.finishedAt = new Date().toISOString();
    onUpdate?.({ ...run });
  }
  return run;
}

export function scheduleToRunInput(
  schedule: Schedule,
  trigger: RunTrigger,
): HeadlessRunInput {
  return {
    name: schedule.name,
    prompt: schedule.prompt,
    params: schedule.params,
    workspaceDir: schedule.workspaceDir,
    modelTitle: schedule.modelTitle,
    timeoutMs: schedule.timeoutMs,
    trigger,
    scheduleId: schedule.id,
  };
}
