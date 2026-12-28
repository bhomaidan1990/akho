import { diffArrays } from "diff";

export interface DiffSummary {
  added: number;
  removed: number;
}

export const DIFF_INPUT_BUDGET = {
  maxCharacters: 1_000_000,
  maxLines: 30_000,
  maxParts: 20_000,
} as const;

function lineCount(content: string): number {
  if (content.length === 0) return 0;
  let count = 1;
  for (let index = 0; index < content.length; index++) {
    if (content.charCodeAt(index) === 10) count++;
  }
  return count;
}

export function isWithinDiffBudget(original: string, modified: string) {
  return (
    original.length + modified.length <= DIFF_INPUT_BUDGET.maxCharacters &&
    lineCount(original) + lineCount(modified) <= DIFF_INPUT_BUDGET.maxLines
  );
}

/**
 * Calculates line counts with the existing diff package's Myers-based
 * implementation. The renderer only receives the bounded summary, never
 * the complete diff or syntax-highlighted source.
 */
export function computeDiffSummary(
  original: string,
  modified: string,
): DiffSummary | null {
  if (!isWithinDiffBudget(original, modified)) return null;

  const before = original.length === 0 ? [] : original.split("\n");
  const after = modified.length === 0 ? [] : modified.split("\n");
  const parts = diffArrays(before, after);
  if (parts.length > DIFF_INPUT_BUDGET.maxParts) return null;

  let added = 0;
  let removed = 0;
  for (const part of parts) {
    if (part.added) added += part.count ?? part.value.length;
    else if (part.removed) removed += part.count ?? part.value.length;
  }
  return { added, removed };
}
