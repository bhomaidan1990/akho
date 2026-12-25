import type { ContextItem } from "..";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { redactSecrets } from "@continuedev/shared/util/errorReport";

import { compressCode } from "./codeCompressor";
import { compressCommandOutput } from "./commands";
import { commandSegments } from "./commands/commandLine";
import { crushJson } from "./jsonCrusher";
import { compressLog } from "./logCompressor";
import { originalStore } from "./originalStore";
import { ToolOutputCompressionSettings } from "./settings";

export interface ToolOutput {
  toolName: string;
  args: Record<string, unknown>;
  content: string;
  filepath?: string;
  isMcp: boolean;
}

export interface CompressedToolOutput {
  content: string;
  method: string;
}

type Compressor = (
  output: ToolOutput,
  settings: ToolOutputCompressionSettings,
) =>
  Promise<CompressedToolOutput | undefined> | CompressedToolOutput | undefined;

const VERBATIM_COMMAND =
  /^(cat|bat|batcat|less|more|nl|head|tail|sed\s+-n|awk|xxd|od|diff|git\s+(-\S+\s+)*(diff|show|blame|cat-file)|jq)\b/;

function isProse(text: string, minWords: number): boolean {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length < minWords) return false;
  const letters = (text.match(/\p{L}/gu) ?? []).length;
  const visible = text.replace(/\s/g, "").length;
  return visible > 0 && letters / visible >= 0.6;
}

const commandFilter: Compressor = (output) => {
  const command =
    typeof output.args.command === "string" ? output.args.command : "";
  return compressCommandOutput(command, output.content);
};

const json: Compressor = (output, settings) => {
  const content = crushJson(output.content, {
    targetChars: settings.targetChars,
    ...settings.json,
  });
  return content === undefined ? undefined : { content, method: "json" };
};

const log: Compressor = (output, settings) => ({
  content: compressLog(output.content, settings),
  method: "log",
});

const code: Compressor = async (output, settings) => {
  if (!settings.code.enabled || !output.filepath) return undefined;
  if (output.content.length <= settings.targetChars) return undefined;
  const content = await compressCode(
    output.filepath,
    output.content,
    settings.code.minBodyLines,
  );
  return content === undefined ? undefined : { content, method: "code" };
};

const kompress: Compressor = async (output, settings) => {
  if (
    !settings.kompress.enabled ||
    !isProse(output.content, settings.kompress.minWords)
  ) {
    return undefined;
  }
  const { defaultKompressModelDir, getKompressModel, kompressText } =
    await import("./kompress");
  const model = await getKompressModel(
    settings.kompress.modelDir ?? defaultKompressModelDir(),
  );
  const content = await kompressText(model, output.content, settings.kompress);
  return { content, method: `kompress:${model.modelFile}` };
};

function compressorsFor(output: ToolOutput): Compressor[] {
  if (output.isMcp) return [json, kompress, log];
  switch (output.toolName) {
    case BuiltInToolNames.RunTerminalCommand: {
      const command =
        typeof output.args.command === "string" ? output.args.command : "";
      if (
        commandSegments(command).some((segment) =>
          VERBATIM_COMMAND.test(segment),
        )
      )
        return [];
      return [commandFilter, json, log];
    }
    case BuiltInToolNames.ReadFile:
      return [code];
    case BuiltInToolNames.FetchUrlContent:
    case BuiltInToolNames.SearchWeb:
      return [kompress];
    default:
      return [];
  }
}

export async function compressToolOutput(
  output: ToolOutput,
  settings: ToolOutputCompressionSettings,
): Promise<CompressedToolOutput | undefined> {
  if (!settings.enabled || output.content.length < settings.minChars)
    return undefined;
  const limit = output.content.length * (1 - settings.minSavingsPercent / 100);
  for (const compressor of compressorsFor(output)) {
    try {
      const result = await compressor(output, settings);
      if (result && result.content.length <= limit) return result;
    } catch (error) {
      console.debug(
        `Tool output compression step failed for ${output.toolName}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }
  return undefined;
}

/**
 * Total model-view character cap for one tool result, by tool type.
 * Sized for a 32768-token context: the default 12000 chars is roughly
 * 3000 tokens, so one verbose result cannot evict the task context.
 * Search and list results are pointers, so they get less. Read and
 * diff results are the requested payload, so they get more.
 * expand_tool_output is exempt because it pages by targetChars.
 */
export function toolResultCharCap(toolName: string, isMcp: boolean): number {
  if (toolName === BuiltInToolNames.ExpandToolOutput) {
    return Number.POSITIVE_INFINITY;
  }
  if (isMcp) return 12_000;
  switch (toolName) {
    case BuiltInToolNames.GrepSearch:
    case BuiltInToolNames.FileGlobSearch:
    case BuiltInToolNames.LSTool:
    case BuiltInToolNames.SearchWeb:
    case BuiltInToolNames.SearchSkills:
    case BuiltInToolNames.SearchSessions:
    case BuiltInToolNames.SearchMcpTools:
    case BuiltInToolNames.RecallMemory:
      return 8_000;
    case BuiltInToolNames.CodebaseTool:
    case BuiltInToolNames.DelegateResearch:
    case BuiltInToolNames.DelegateWrite:
      return 16_000;
    case BuiltInToolNames.FetchUrlContent:
      return 20_000;
    case BuiltInToolNames.ReadFile:
    case BuiltInToolNames.ReadFileRange:
    case BuiltInToolNames.ReadCurrentlyOpenFile:
    case BuiltInToolNames.ViewDiff:
      return 24_000;
    default:
      return 12_000;
  }
}

function allocateCharBudget(lengths: number[], cap: number): number[] {
  const allocations = lengths.map(() => 0);
  let remaining = cap;
  let active = lengths
    .map((length, index) => index)
    .filter((index) => lengths[index] > 0);
  while (remaining > 0 && active.length > 0) {
    const share = Math.floor(remaining / active.length);
    if (share === 0) {
      for (const index of active) {
        if (remaining === 0) break;
        allocations[index]++;
        remaining--;
      }
      break;
    }
    const nextActive: number[] = [];
    for (const index of active) {
      const give = Math.min(
        share,
        lengths[index] - allocations[index],
        remaining,
      );
      allocations[index] += give;
      remaining -= give;
      if (allocations[index] < lengths[index]) nextActive.push(index);
    }
    active = nextActive;
  }
  return allocations;
}

function safeHead(text: string, chars: number): string {
  let end = Math.min(chars, text.length);
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end--;
  }
  return text.slice(0, end);
}

function safeTail(text: string, chars: number): string {
  let start = Math.max(0, text.length - chars);
  if (start < text.length) {
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start++;
  }
  return text.slice(start);
}

function budgetedView(
  view: string,
  originalLength: number,
  allocation: number,
  cap: number,
  ref: string,
): string {
  const markerFor = (shown: number) =>
    `\n[Result budgeted: showing ${shown} of ${view.length} chars, middle omitted to fit the ${cap}-char per-tool cap for a 32768-token context. Full original stored for this app session only (${originalLength} chars): call ${BuiltInToolNames.ExpandToolOutput} with ref "${ref}" and a query, startLine, or startChar to read the omitted part.]\n`;
  let shown = Math.max(0, allocation - markerFor(0).length);
  for (let attempt = 0; attempt < 3; attempt++) {
    const next = Math.max(0, allocation - markerFor(shown).length);
    if (next === shown) break;
    shown = next;
  }
  if (shown < 200) {
    return `[Result budgeted: this result item (${view.length} chars) was omitted to fit the ${cap}-char per-tool cap for a 32768-token context. Full original stored for this app session only (${originalLength} chars): call ${BuiltInToolNames.ExpandToolOutput} with ref "${ref}" and a query, startLine, or startChar to read it.]`;
  }
  const headChars = Math.ceil(shown * 0.6);
  const tailChars = shown - headChars;
  return `${safeHead(view, headChars)}${markerFor(shown)}${safeTail(view, tailChars)}`;
}

function budgetContextItems(
  toolName: string,
  isMcp: boolean,
  contextItems: ContextItem[],
  settings: ToolOutputCompressionSettings,
): void {
  const cap = toolResultCharCap(toolName, isMcp);
  if (!Number.isFinite(cap)) return;
  const textItems = contextItems.filter(
    (item) => !item.imageUrl && typeof item.content === "string",
  );
  const views = textItems.map((item) => item.modelContent ?? item.content);
  const total = views.reduce((sum, view) => sum + view.length, 0);
  if (total <= cap) return;
  const allocations = allocateCharBudget(
    views.map((view) => view.length),
    cap,
  );
  textItems.forEach((item, index) => {
    const view = views[index];
    if (view.length <= allocations[index]) return;
    const ref = originalStore.put(item.content, settings.storeMaxChars);
    item.modelContent = budgetedView(
      view,
      item.content.length,
      allocations[index],
      cap,
      ref,
    );
  });
}

/**
 * Budget a tool error message returned to the model. Errors are an
 * eviction path too: a verbose MCP or terminal failure can evict the
 * task context exactly like a verbose success. Conservative cap: the
 * smaller of the per-tool cap and 8000 chars, head and tail preserved
 * so the failure and the recovery guidance both stay visible, middle
 * omitted with an explicit marker, original stored for
 * expand_tool_output. Explicit enabled: false is a full opt-out.
 */
export function budgetToolErrorMessage(
  toolName: string,
  isMcp: boolean,
  message: string,
  settings: ToolOutputCompressionSettings,
): string {
  // Redact before budgeting or storing: expand must never become a
  // path back to a secret the error classification already removed.
  const redacted = redactSecrets(message);
  if (!settings.enabled) return redacted;
  const cap = Math.min(toolResultCharCap(toolName, isMcp), 8_000);
  if (!Number.isFinite(cap) || redacted.length <= cap) return redacted;
  const ref = originalStore.put(redacted, settings.storeMaxChars);
  return budgetedView(redacted, redacted.length, cap, cap, ref);
}

export async function compressContextItems(
  toolName: string,
  args: Record<string, unknown>,
  isMcp: boolean,
  contextItems: ContextItem[],
  settings: ToolOutputCompressionSettings,
): Promise<void> {
  if (!settings.enabled) return;
  for (const item of contextItems) {
    if (item.imageUrl || typeof item.content !== "string") continue;
    const result = await compressToolOutput(
      {
        toolName,
        args,
        content: item.content,
        filepath: item.uri?.type === "file" ? item.description : undefined,
        isMcp,
      },
      settings,
    );
    if (!result) continue;
    const ref = originalStore.put(item.content, settings.storeMaxChars);
    item.modelContent = `${result.content}\n[Compressed (${result.method}) from ${item.content.length} to ${result.content.length} chars. Full original: call ${BuiltInToolNames.ExpandToolOutput} with ref "${ref}".]`;
  }
  budgetContextItems(toolName, isMcp, contextItems, settings);
}
