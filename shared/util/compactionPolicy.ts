// Design adapted from aaif-goose/goose (Apache-2.0) context management:
// auto-compaction at a configurable share of the context window (default
// 80%), manual compaction, and summarization of older tool outputs.
// Reimplemented in TypeScript for Continue; no goose code copied.
// See https://github.com/aaif-goose/goose (context_mgmt /
// ui/desktop/src/components/context_xray).

import { ChatMessage, ExperimentalConfig } from "../index.js";

export const DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT = 80;
export const MIN_AUTO_COMPACT_THRESHOLD_PERCENT = 50;
export const MAX_AUTO_COMPACT_THRESHOLD_PERCENT = 95;

/** Tool outputs kept verbatim (most recent ones) in each request. */
export const KEEP_RECENT_TOOL_OUTPUTS = 4;
/** Older tool outputs longer than this are extractively summarized. */
export const OLD_TOOL_OUTPUT_MAX_CHARS = 1200;

export interface AutoCompactSettings {
  enabled: boolean;
  /** 50-95 */
  thresholdPercent: number;
  /** 0.5-0.95 */
  threshold: number;
}

export function resolveAutoCompactSettings(
  experimental: ExperimentalConfig | undefined,
): AutoCompactSettings {
  const raw = experimental?.autoCompactThresholdPercent;
  const thresholdPercent =
    typeof raw === "number" && Number.isFinite(raw)
      ? Math.min(
          MAX_AUTO_COMPACT_THRESHOLD_PERCENT,
          Math.max(MIN_AUTO_COMPACT_THRESHOLD_PERCENT, Math.round(raw)),
        )
      : DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT;
  return {
    enabled: experimental?.autoCompactEnabled !== false,
    thresholdPercent,
    threshold: thresholdPercent / 100,
  };
}

/**
 * Decide whether the conversation should be auto-compacted before the next
 * request. `contextPercentage` is the share of the usable context window the
 * previous compiled request occupied (see compileChatMessages).
 * `messagesSinceSummary` counts history items after the latest compaction
 * summary, so we never compact twice without new conversation in between.
 */
export function shouldAutoCompact(args: {
  contextPercentage: number | undefined;
  settings: AutoCompactSettings;
  historyLength: number;
  messagesSinceSummary: number;
}): boolean {
  if (!args.settings.enabled) {
    return false;
  }
  if (args.contextPercentage === undefined) {
    return false;
  }
  if (args.historyLength < 4 || args.messagesSinceSummary < 4) {
    return false;
  }
  return args.contextPercentage >= args.settings.threshold;
}

/**
 * Share of the current effective window the last compiled request
 * needs, recomputed from its token counts whenever the selected
 * model, machine, override, or resolved window changed since that
 * compile. The stored percentage alone goes stale on a model switch:
 * it was divided by the previous window, so a small loaded window
 * made auto-compact fire far below the true model maximum.
 */
export function effectiveContextPercentage(args: {
  storedPercentage: number | undefined;
  breakdown?:
    | {
        demandTokens?: number;
        totalTokens: number;
        outputReserve?: number;
        contextLength?: number;
      }
    | undefined;
  currentWindow: number | undefined;
}): number | undefined {
  const { breakdown, currentWindow } = args;
  if (
    breakdown &&
    currentWindow !== undefined &&
    Number.isSafeInteger(currentWindow) &&
    currentWindow > 0
  ) {
    const required =
      (breakdown.demandTokens ?? breakdown.totalTokens) +
      (breakdown.outputReserve ?? 0);
    return required / currentWindow;
  }
  return args.storedPercentage;
}

export function countMessagesSinceSummary(
  history: { conversationSummary?: string }[],
): number {
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].conversationSummary) {
      return history.length - 1 - i;
    }
  }
  return history.length;
}

/**
 * Extractive summary of a long tool output: keep the head and tail lines
 * (where commands usually print the invocation context and the final
 * result/error) and replace the middle with an explicit omission marker.
 * Deterministic and local - no model call, no content logged.
 */
export function summarizeToolOutputText(
  text: string,
  maxChars: number = OLD_TOOL_OUTPUT_MAX_CHARS,
): string {
  if (text.length <= maxChars) {
    return text;
  }
  const lines = text.split("\n");
  const marker = (omittedLines: number, omittedChars: number) =>
    `[... older tool output summarized for context: ${omittedLines} lines / ${omittedChars} chars omitted; original output remains in chat history ...]`;

  // Reserve room for the marker, split the rest head/tail (tail gets more:
  // errors and summaries usually land at the end).
  const budget = Math.max(200, maxChars - 160);
  const headBudget = Math.floor(budget * 0.4);
  const tailBudget = budget - headBudget;

  const head: string[] = [];
  let headChars = 0;
  for (const line of lines) {
    if (headChars + line.length + 1 > headBudget) {
      break;
    }
    head.push(line);
    headChars += line.length + 1;
  }
  const tail: string[] = [];
  let tailChars = 0;
  for (let i = lines.length - 1; i >= head.length; i--) {
    const line = lines[i];
    if (tailChars + line.length + 1 > tailBudget) {
      break;
    }
    tail.unshift(line);
    tailChars += line.length + 1;
  }

  const omittedLines = lines.length - head.length - tail.length;
  if (omittedLines <= 0) {
    // Few very long lines: fall back to char slicing.
    const omittedChars = text.length - budget;
    return [
      text.slice(0, headBudget),
      marker(0, omittedChars),
      text.slice(text.length - tailBudget),
    ].join("\n");
  }
  const omittedChars = text.length - headChars - tailChars;
  return [...head, marker(omittedLines, omittedChars), ...tail].join("\n");
}

export interface SummarizeOldToolOutputsResult {
  messages: ChatMessage[];
  summarizedCount: number;
  originalChars: number;
  summarizedChars: number;
}

/**
 * Summarize tool outputs older than the most recent `keepRecent` tool
 * messages. Only the request copy is changed; chat history (and therefore
 * the user's view of the original output) is untouched.
 */
export function summarizeOldToolOutputs(
  messages: ChatMessage[],
  options?: { keepRecent?: number; maxChars?: number },
): SummarizeOldToolOutputsResult {
  const keepRecent = options?.keepRecent ?? KEEP_RECENT_TOOL_OUTPUTS;
  const maxChars = options?.maxChars ?? OLD_TOOL_OUTPUT_MAX_CHARS;

  const toolIndexes = messages
    .map((m, i) => (m.role === "tool" ? i : -1))
    .filter((i) => i >= 0);
  const summarizable = new Set(
    toolIndexes.slice(0, Math.max(0, toolIndexes.length - keepRecent)),
  );

  let summarizedCount = 0;
  let originalChars = 0;
  let summarizedChars = 0;
  const out = messages.map((message, i) => {
    if (
      !summarizable.has(i) ||
      message.metadata?.contextRequired === true ||
      message.metadata?.reviewDiff === true ||
      typeof message.content !== "string"
    ) {
      return message;
    }
    if (message.content.length <= maxChars) {
      return message;
    }
    const summarized = summarizeToolOutputText(message.content, maxChars);
    summarizedCount++;
    originalChars += message.content.length;
    summarizedChars += summarized.length;
    return { ...message, content: summarized };
  });

  return { messages: out, summarizedCount, originalChars, summarizedChars };
}
