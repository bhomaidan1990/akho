// Design adapted from aaif-goose/goose (Apache-2.0) Context X-Ray
// (ui/desktop/src/components/context_xray): a capacity meter plus a
// per-category breakdown of what fills the context window.
// Reimplemented in TypeScript for Continue; no goose code copied.

import {
  ChatMessage,
  ContextTokenBreakdown,
  ContextTokenCategory,
  Tool,
} from "../index.js";
export interface ContextTokenCounters {
  countMessageTokens: (message: ChatMessage) => number;
  countTextTokens: (text: string) => number;
  countToolDefinitionTokens: (tools: Tool[]) => number;
}

export const CONTEXT_TOKEN_CATEGORIES: ContextTokenCategory[] = [
  "system",
  "summary",
  "user",
  "assistant",
  "thinking",
  "toolOutputs",
  "toolDefinitions",
  "other",
];

const SUMMARY_MARKER = "Previous conversation summary:";

function emptyCategories(): Record<ContextTokenCategory, number> {
  return {
    system: 0,
    summary: 0,
    user: 0,
    assistant: 0,
    thinking: 0,
    toolOutputs: 0,
    toolDefinitions: 0,
    other: 0,
  };
}

/**
 * Split a system message into base system/rules tokens and compaction
 * summary tokens. constructMessages appends the summary after
 * "Previous conversation summary:"; everything before it is system+rules.
 * The per-message framing tokens stay with the system category, so the
 * categories still sum to the request total.
 */
function addSystemMessage(
  categories: Record<ContextTokenCategory, number>,
  counters: ContextTokenCounters,
  message: ChatMessage,
): void {
  const total = counters.countMessageTokens(message);
  const content = typeof message.content === "string" ? message.content : "";
  const markerIndex = content.indexOf(SUMMARY_MARKER);
  if (markerIndex < 0) {
    categories.system += total;
    return;
  }
  const summaryTokens = counters.countTextTokens(
    content.slice(markerIndex + SUMMARY_MARKER.length),
  );
  categories.summary += Math.min(summaryTokens, total);
  categories.system += total - Math.min(summaryTokens, total);
}

export function computeContextTokenBreakdown(args: {
  counters: ContextTokenCounters;
  /** The exact messages that will be sent (post-prune/post-summarize). */
  messages: ChatMessage[];
  tools?: Tool[];
  responseSchema?: Record<string, unknown>;
  contextLength?: number;
  contextLengthSource?: ContextTokenBreakdown["contextLengthSource"];
  trainedContextLength?: number;
  availableTokens: number;
  prunedTokens?: number;
  summarizedToolOutputs?: number;
}): ContextTokenBreakdown {
  const categories = emptyCategories();

  for (const message of args.messages) {
    switch (message.role) {
      case "system":
        addSystemMessage(categories, args.counters, message);
        break;
      case "user":
        // Context items are merged into user message parts by
        // constructMessages, so they are counted here.
        categories.user += args.counters.countMessageTokens(message);
        break;
      case "assistant":
        categories.assistant += args.counters.countMessageTokens(message);
        break;
      case "thinking":
        categories.thinking += args.counters.countMessageTokens(message);
        break;
      case "tool":
        categories.toolOutputs += args.counters.countMessageTokens(message);
        break;
      default:
        categories.other += args.counters.countMessageTokens(message);
    }
  }

  if (args.tools && args.tools.length > 0) {
    categories.toolDefinitions += args.counters.countToolDefinitionTokens(
      args.tools,
    );
  }
  if (args.responseSchema) {
    categories.toolDefinitions += args.counters.countTextTokens(
      JSON.stringify(args.responseSchema),
    );
  }

  const totalTokens = CONTEXT_TOKEN_CATEGORIES.reduce(
    (sum, category) => sum + categories[category],
    0,
  );

  return {
    categories,
    totalTokens,
    contextLength: args.contextLength,
    contextLengthSource: args.contextLengthSource,
    trainedContextLength: args.trainedContextLength,
    availableTokens: args.availableTokens,
    contextPercentage:
      args.availableTokens > 0 ? totalTokens / args.availableTokens : 0,
    prunedTokens: args.prunedTokens ?? 0,
    summarizedToolOutputs: args.summarizedToolOutputs ?? 0,
  };
}
