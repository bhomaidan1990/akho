import {
  ChatHistoryItem,
  ContextTokenBreakdown,
  MessageModes,
  ModelDescription,
  ToolCallState,
  Usage,
} from "@continuedev/shared";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { redactSecrets } from "@continuedev/shared/util/errorReport";
import {
  classifyModelLocation,
  ModelLocationKind,
} from "../modelSelection/modelLocation";

/**
 * Pure builder for a turn trace: what a response's Run details show (and
 * their Copy / Save buttons export) for the turn that ends the given
 * history, derived only from redux state the frontend already has. No image data URLs are
 * copied into the trace, only image counts, so an exported trace cannot
 * balloon with base64 payloads.
 */

export const TRACE_TEXT_CAP = 20_000;
export const TRACE_PREVIEW_CHARS = 600;

export interface TurnTraceInput {
  history: ChatHistoryItem[];
  mode: MessageModes;
  contextBreakdown?: ContextTokenBreakdown;
  model?: ModelDescription | null;
  inlineErrorMessage?: string;
  redact?: boolean;
}

export interface TraceContextItem {
  name: string;
  description?: string;
  providerTitle: string;
  itemId?: string;
  uri?: string;
  hidden?: boolean;
  hasImage: boolean;
  chars: number;
  /** Rough text-only estimate: ceil(chars / 4). Images are not counted. */
  approxTokens: number;
  contentPreview: string;
}

export interface TraceToolCall {
  id: string;
  name: string;
  status: string;
  args: string;
  result: string;
  durationMs?: number;
  hasImage: boolean;
  mcp?: string;
  /** Set when the call was repaired before policy evaluation. */
  repairNote?: string;
}

export interface TraceSkill {
  name: string;
  source: "preloaded" | "read";
}

export interface TraceModelCall {
  model: string;
  provider: string;
  prompt: string;
  completion: string;
}

export interface TraceWarning {
  code: "image-no-vision" | "tools-not-supported" | "context-over-limit";
  message: string;
}

export interface TurnTrace {
  /** Index in history of the user message that started this turn. */
  turnStartIndex: number;
  mode: MessageModes;
  prompt: string;
  promptApproxTokens: number;
  imageCount: number;
  contextItems: TraceContextItem[];
  contextApproxTokens: number;
  breakdown?: {
    totalTokens: number;
    availableTokens: number;
    contextLength?: number;
    contextPercentage: number;
    demandTokens?: number;
    prunedTokens: number;
    summarizedToolOutputs: number;
    categories: Record<string, number>;
  };
  model?: {
    title: string;
    model: string;
    provider: string;
    originKind: ModelLocationKind;
    originLabel: string;
    originTooltip: string;
    originName?: string;
    host?: string;
    port?: number;
    contextLength?: number;
    capabilities: {
      /** undefined = not declared by the model config. */
      vision?: boolean;
      tools?: boolean;
      thinking?: boolean;
    };
  };
  warnings: TraceWarning[];
  skills: TraceSkill[];
  tools: TraceToolCall[];
  response: string;
  thinking: string;
  usage?: Usage;
  /** Wall time from reasoning start/end when recorded, else undefined. */
  durationMs?: number;
  errors: string[];
}

export function approxTokens(text: string): number {
  return text ? Math.ceil(text.length / 4) : 0;
}

export function truncateText(
  text: string,
  maxChars: number = TRACE_PREVIEW_CHARS,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  return { text: text.slice(0, maxChars), truncated: true };
}

function capText(text: string): string {
  if (text.length <= TRACE_TEXT_CAP) {
    return text;
  }
  return `${text.slice(0, TRACE_TEXT_CAP)}\n[truncated in trace: ${text.length.toLocaleString()} chars total]`;
}

function messageText(item: ChatHistoryItem): string {
  const { message } = item;
  if (message.role === "tool" || message.role === "system") {
    return message.content;
  }
  if (typeof message.content === "string") {
    return message.content;
  }
  return message.content
    .filter((part) => part.type === "text")
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
}

function messageImageCount(item: ChatHistoryItem): number {
  const { message } = item;
  if (message.role === "tool" || message.role === "system") {
    return 0;
  }
  if (typeof message.content === "string") {
    return 0;
  }
  return message.content.filter((part) => part.type === "imageUrl").length;
}

function stringifyArgs(value: unknown): string {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value === "string") {
    // Pretty-print JSON argument strings when they parse.
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      return value;
    }
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function lastTurnStart(history: ChatHistoryItem[]): number {
  return history.findLastIndex((item) => item.message.role === "user");
}

function receivedText(item: ChatHistoryItem): string {
  const { message } = item;
  if (message.role !== "assistant" && message.role !== "thinking") {
    return "";
  }
  return [
    item.reasoning?.text && `<thinking>\n${item.reasoning.text}`,
    messageText(item) && `<${message.role}>\n${messageText(item)}`,
    ...(message.toolCalls ?? []).map(
      (call) =>
        `<tool call>\n${call.function?.name}(${stringifyArgs(call.function?.arguments)})`,
    ),
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function buildModelCalls(history: ChatHistoryItem[]): TraceModelCall[] {
  const calls: TraceModelCall[] = [];
  let received: string[] = [];
  for (const item of history.slice(Math.max(0, lastTurnStart(history)))) {
    received.push(receivedText(item));
    for (const log of item.promptLogs ?? []) {
      calls.push({
        model: log.modelTitle,
        provider: log.modelProvider,
        prompt: redactSecrets(log.prompt),
        completion: redactSecrets(received.filter(Boolean).join("\n\n")),
      });
      received = [];
    }
  }
  return calls;
}

function mcpLabel(state: ToolCallState): string | undefined {
  const name = state.toolCall?.function?.name;
  if (name === BuiltInToolNames.SearchMcpTools) {
    return "tool discovery";
  }
  if (name === BuiltInToolNames.CallMcpTool) {
    const { server_id, tool_name } = state.parsedArgs ?? {};
    return [server_id, tool_name].filter(Boolean).join(" / ") || "unknown";
  }
  return state.tool?.uri?.startsWith("mcp://") ? state.tool.group : undefined;
}

export function toolsUsed(trace: TurnTrace): string[] {
  const counts = new Map<string, number>();
  for (const { name, status } of trace.tools) {
    if (status !== "done" && status !== "errored" && status !== "calling") {
      continue;
    }
    const label = status === "errored" ? `${name} (failed)` : name;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts].map(([label, count]) =>
    count > 1 ? `${label} x${count}` : label,
  );
}

/**
 * Build the trace for the last turn: from the last user message to the
 * end of history. Returns undefined when there is no user message yet.
 */
export function buildTurnTrace(input: TurnTraceInput): TurnTrace | undefined {
  const { history, mode, contextBreakdown, model, inlineErrorMessage } = input;

  const clean = input.redact ? redactSecrets : (text: string) => text;

  const turnStartIndex = lastTurnStart(history);
  if (turnStartIndex < 0) {
    return undefined;
  }
  const turn = history.slice(turnStartIndex);
  const userItem = turn[0];
  const prompt = messageText(userItem);

  // Context items attached anywhere in the turn (normally the user item).
  const contextItems: TraceContextItem[] = [];
  for (const item of turn) {
    for (const ctx of item.contextItems ?? []) {
      contextItems.push({
        name: clean(ctx.name),
        description: clean(ctx.description ?? "") || undefined,
        providerTitle: ctx.id?.providerTitle ?? "unknown",
        itemId: ctx.id?.itemId,
        uri: ctx.uri && clean(ctx.uri.value),
        hidden: ctx.hidden || undefined,
        hasImage: Boolean(ctx.imageUrl),
        chars: ctx.content?.length ?? 0,
        approxTokens: approxTokens(ctx.content ?? ""),
        contentPreview: truncateText(clean(ctx.content ?? "")).text,
      });
    }
  }

  // Tool calls: prefer toolCallStates (status, output, timing), fall back
  // to raw message toolCalls, and merge role:"tool" result messages.
  const toolResultsById = new Map<string, string>();
  for (const item of turn) {
    if (item.message.role === "tool") {
      toolResultsById.set(item.message.toolCallId, item.message.content);
    }
  }
  const tools: TraceToolCall[] = [];
  const skills = new Map<string, TraceSkill>();
  for (const item of turn) {
    for (const log of item.promptLogs ?? []) {
      for (const name of log.preloadedSkills ?? []) {
        skills.set(name, { name, source: "preloaded" });
      }
    }
  }
  const seenToolIds = new Set<string>();
  for (const item of turn) {
    for (const state of item.toolCallStates ?? []) {
      const id = state.toolCallId || state.toolCall?.id || "";
      if (id && seenToolIds.has(id)) {
        continue;
      }
      if (id) {
        seenToolIds.add(id);
      }
      const outputText = (state.output ?? [])
        .map((out) =>
          out.status ? `${out.content}\n[Status: ${out.status}]` : out.content,
        )
        .join("\n\n");
      const skillName = state.parsedArgs?.skillName;
      if (
        state.status === "done" &&
        state.toolCall?.function?.name === BuiltInToolNames.ReadSkill &&
        typeof skillName === "string" &&
        !skills.has(skillName)
      ) {
        skills.set(skillName, { name: skillName, source: "read" });
      }
      tools.push({
        id,
        name:
          state.toolCall?.function?.name ??
          state.tool?.function?.name ??
          "unknown",
        status: state.status,
        args: capText(
          clean(
            stringifyArgs(
              state.parsedArgs ?? state.toolCall?.function?.arguments,
            ),
          ),
        ),
        result: capText(clean(outputText || toolResultsById.get(id) || "")),
        durationMs:
          state.startedAt !== undefined && state.endedAt !== undefined
            ? Math.max(0, state.endedAt - state.startedAt)
            : undefined,
        hasImage: (state.output ?? []).some((out) => Boolean(out.imageUrl)),
        mcp: mcpLabel(state),
        repairNote: state.repairNote
          ? capText(clean(state.repairNote))
          : undefined,
      });
    }
  }
  for (const item of turn) {
    const { message } = item;
    if (
      (message.role === "assistant" || message.role === "thinking") &&
      message.toolCalls?.length
    ) {
      for (const call of message.toolCalls) {
        const id = call.id ?? "";
        if (id && seenToolIds.has(id)) {
          continue;
        }
        if (id) {
          seenToolIds.add(id);
        }
        tools.push({
          id,
          name: call.function?.name ?? "unknown",
          status: "generated",
          args: capText(clean(stringifyArgs(call.function?.arguments))),
          result: capText(clean(toolResultsById.get(id) ?? "")),
          hasImage: false,
        });
      }
    }
  }

  const imageCount =
    turn.reduce((sum, item) => sum + messageImageCount(item), 0) +
    contextItems.filter((ctx) => ctx.hasImage).length +
    tools.filter((tool) => tool.hasImage).length;

  const responseParts: string[] = [];
  const thinkingParts: string[] = [];
  let usage: Usage | undefined = contextBreakdown?.providerUsage;
  let durationMs: number | undefined;
  const errors: string[] = [];

  for (const item of turn) {
    const { message } = item;
    if (message.role === "assistant") {
      const text = messageText(item);
      if (text) {
        responseParts.push(text);
      }
      if (message.usage) {
        usage = message.usage;
      }
    } else if (message.role === "thinking") {
      const text = messageText(item);
      if (text) {
        thinkingParts.push(text);
      }
    }
    if (item.reasoning?.text && !thinkingParts.includes(item.reasoning.text)) {
      thinkingParts.push(item.reasoning.text);
    }
    if (
      item.reasoning?.startAt !== undefined &&
      item.reasoning?.endAt !== undefined
    ) {
      durationMs = Math.max(0, item.reasoning.endAt - item.reasoning.startAt);
    }
    for (const log of item.promptLogs ?? []) {
      if (log.usage) {
        usage = log.usage;
      }
    }
  }
  for (const tool of tools) {
    if (tool.status === "errored") {
      // Tool results already carry a "<name> failed with the
      // message:" wrapper for the model. Strip it here so the
      // run-details error does not repeat the same prefix twice.
      const detail = tool.result
        ?.replace(
          new RegExp(
            `^${tool.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} failed with the message:\\s*`,
          ),
          "",
        )
        .replace(
          /\n\nPlease try something else or request further instructions\.?\s*$/,
          "",
        );
      errors.push(
        `Tool ${tool.name} errored${detail ? `: ${truncateText(detail, 300).text}` : ""}`,
      );
    }
  }
  if (inlineErrorMessage === "out-of-context") {
    errors.push("Message exceeds context limit (out-of-context).");
  } else if (inlineErrorMessage) {
    errors.push(clean(inlineErrorMessage));
  }

  const location = model
    ? classifyModelLocation(
        model.provider,
        model.apiBase,
        model.title,
        model.origin,
        model.originName,
      )
    : undefined;

  const warnings: TraceWarning[] = [];
  if (imageCount > 0 && model?.capabilities?.uploadImage === false) {
    warnings.push({
      code: "image-no-vision",
      message: `${imageCount} image${imageCount === 1 ? "" : "s"} in this turn, but model "${model.title}" declares uploadImage: false (no vision). The image was likely dropped or ignored.`,
    });
  }
  if (
    tools.length > 0 &&
    model?.capabilities?.tools === false &&
    !tools.every((tool) => tool.name === "computer_control")
  ) {
    warnings.push({
      code: "tools-not-supported",
      message: `${tools.length} tool call${tools.length === 1 ? "" : "s"} in this turn, but model "${model.title}" declares tools: false.`,
    });
  }
  if (
    contextBreakdown &&
    (contextBreakdown.totalTokens > contextBreakdown.availableTokens ||
      contextBreakdown.contextPercentage > 1)
  ) {
    warnings.push({
      code: "context-over-limit",
      message: `Context over limit: ${contextBreakdown.totalTokens.toLocaleString()} estimated input tokens vs ${contextBreakdown.availableTokens.toLocaleString()} usable tokens.`,
    });
  }

  return {
    turnStartIndex,
    mode,
    prompt: capText(clean(prompt)),
    promptApproxTokens: approxTokens(prompt),
    imageCount,
    contextItems,
    contextApproxTokens: contextItems.reduce(
      (sum, ctx) => sum + ctx.approxTokens,
      0,
    ),
    breakdown: contextBreakdown
      ? {
          totalTokens: contextBreakdown.totalTokens,
          availableTokens: contextBreakdown.availableTokens,
          contextLength: contextBreakdown.contextLength,
          contextPercentage: contextBreakdown.contextPercentage,
          demandTokens: contextBreakdown.demandTokens,
          prunedTokens: contextBreakdown.prunedTokens,
          summarizedToolOutputs: contextBreakdown.summarizedToolOutputs,
          categories: { ...contextBreakdown.categories },
        }
      : undefined,
    model:
      model && location
        ? {
            title: model.title,
            model: model.model,
            provider: model.provider,
            originKind: location.kind,
            originLabel: location.badgeLabel,
            originTooltip: location.tooltip,
            originName: model.originName,
            host: location.host || undefined,
            port: location.port,
            contextLength: model.contextLength,
            capabilities: {
              vision: model.capabilities?.uploadImage,
              tools: model.capabilities?.tools,
              thinking: model.capabilities?.reasoning,
            },
          }
        : undefined,
    warnings,
    skills: [...skills.values()],
    tools,
    response: capText(clean(responseParts.join("\n\n"))),
    thinking: capText(clean(thinkingParts.join("\n\n"))),
    usage,
    durationMs,
    errors,
  };
}

function capabilityText(value: boolean | undefined): string {
  return value === undefined ? "unknown" : value ? "yes" : "no";
}

export function turnTraceToMarkdown(trace: TurnTrace): string {
  const lines: string[] = [];
  lines.push("# Turn trace");
  lines.push("");
  lines.push(`- Mode: ${trace.mode}`);
  if (trace.model) {
    lines.push(
      `- Model: ${trace.model.title} (${trace.model.model}, ${trace.model.provider})`,
    );
    lines.push(
      `- Origin: ${trace.model.originLabel} (${trace.model.originKind})`,
    );
    lines.push(
      `- Capabilities: vision ${capabilityText(trace.model.capabilities.vision)}, tools ${capabilityText(trace.model.capabilities.tools)}, thinking ${capabilityText(trace.model.capabilities.thinking)}, context ${trace.model.contextLength?.toLocaleString() ?? "unknown"}`,
    );
  } else {
    lines.push("- Model: none selected");
  }
  if (trace.breakdown) {
    lines.push(
      `- Context: ${trace.breakdown.totalTokens.toLocaleString()} / ${trace.breakdown.availableTokens.toLocaleString()} usable tokens (${Math.round(trace.breakdown.contextPercentage * 100)}%)`,
    );
  }
  if (trace.usage) {
    lines.push(
      `- Usage: prompt ${trace.usage.promptTokens.toLocaleString()}, completion ${trace.usage.completionTokens.toLocaleString()}`,
    );
  }
  if (trace.durationMs !== undefined) {
    lines.push(`- Reasoning time: ${(trace.durationMs / 1000).toFixed(1)}s`);
  }
  lines.push(`- Images in turn: ${trace.imageCount}`);
  lines.push(
    `- Skills used: ${trace.skills.map(({ name, source }) => `${name} (${source})`).join(", ") || "none"}`,
  );
  lines.push(`- Tools used: ${toolsUsed(trace).join(", ") || "none"}`);
  lines.push("");

  if (trace.warnings.length) {
    lines.push("## Alignment warnings");
    for (const warning of trace.warnings) {
      lines.push(`- [${warning.code}] ${warning.message}`);
    }
    lines.push("");
  }

  lines.push("## 1. Prompt");
  lines.push("");
  lines.push(trace.prompt || "(empty)");
  lines.push("");

  lines.push(
    `## 2. Context items (${trace.contextItems.length}, ~${trace.contextApproxTokens.toLocaleString()} tokens)`,
  );
  lines.push("");
  if (!trace.contextItems.length) {
    lines.push("(none)");
  }
  for (const ctx of trace.contextItems) {
    lines.push(
      `- ${ctx.name} [${ctx.providerTitle}] ~${ctx.approxTokens.toLocaleString()} tokens${ctx.hasImage ? ", has image" : ""}${ctx.uri ? `, ${ctx.uri}` : ""}`,
    );
  }
  lines.push("");

  if (trace.breakdown) {
    lines.push("## 3. Context breakdown");
    lines.push("");
    for (const [category, tokens] of Object.entries(
      trace.breakdown.categories,
    )) {
      if (tokens > 0) {
        lines.push(`- ${category}: ${tokens.toLocaleString()} tokens`);
      }
    }
    lines.push("");
  }

  lines.push(`## 4. Tools called (${trace.tools.length})`);
  lines.push("");
  if (!trace.tools.length) {
    lines.push("(none)");
  }
  for (const tool of trace.tools) {
    lines.push(
      `### ${tool.name} (${tool.status}${tool.durationMs !== undefined ? `, ${(tool.durationMs / 1000).toFixed(1)}s` : ""})`,
    );
    if (tool.repairNote) {
      lines.push("", `Repair: ${tool.repairNote}`);
    }
    if (tool.args) {
      lines.push("", "Args:", "", "```", tool.args, "```");
    }
    if (tool.result) {
      lines.push("", "Result:", "", "```", tool.result, "```");
    }
    lines.push("");
  }

  lines.push("## 5. Response");
  lines.push("");
  lines.push(trace.response || "(no assistant response yet)");
  lines.push("");

  if (trace.errors.length) {
    lines.push("## Errors");
    for (const error of trace.errors) {
      lines.push(`- ${error}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}
