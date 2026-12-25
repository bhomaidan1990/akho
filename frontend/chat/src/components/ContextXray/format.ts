// Design adapted from aaif-goose/goose (Apache-2.0) Context X-Ray
// (ui/desktop/src/components/context_xray); reimplemented for Continue.

import {
  ContextTokenBreakdown,
  ContextTokenCategory,
} from "@continuedev/shared";

export const CATEGORY_LABELS: Record<ContextTokenCategory, string> = {
  system: "System + rules",
  summary: "Compaction summary",
  user: "User (incl. context items)",
  assistant: "Assistant",
  thinking: "Thinking",
  toolOutputs: "Tool outputs",
  toolDefinitions: "Tool definitions",
  other: "Other",
};

export const CATEGORY_COLORS: Record<ContextTokenCategory, string> = {
  system: "#7c6ff0",
  summary: "#2ea8a0",
  user: "#4c9aff",
  assistant: "#57ab5a",
  thinking: "#b083f0",
  toolOutputs: "#e8a13a",
  toolDefinitions: "#d1603d",
  other: "#8b949e",
};

export interface CategoryRow {
  category: ContextTokenCategory;
  label: string;
  color: string;
  tokens: number;
  /** Share of the request total, 0-100. */
  percentOfTotal: number;
  /** Share of usable context, 0-100 (for the capacity meter segments). */
  percentOfAvailable: number;
}

export function categoryRows(breakdown: ContextTokenBreakdown): CategoryRow[] {
  return (Object.keys(CATEGORY_LABELS) as ContextTokenCategory[])
    .map((category) => {
      const tokens = breakdown.categories[category] ?? 0;
      return {
        category,
        label: CATEGORY_LABELS[category],
        color: CATEGORY_COLORS[category],
        tokens,
        percentOfTotal:
          breakdown.totalTokens > 0
            ? (tokens / breakdown.totalTokens) * 100
            : 0,
        percentOfAvailable:
          breakdown.availableTokens > 0
            ? (tokens / breakdown.availableTokens) * 100
            : 0,
      };
    })
    .filter((row) => row.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens);
}

export function formatTokens(tokens: number): string {
  if (tokens >= 1000) {
    return `${(tokens / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return `${tokens}`;
}
