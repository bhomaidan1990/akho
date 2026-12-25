import type { JSONContent } from "@tiptap/react";

const LIST_ITEM = /^\s*(?:[-*\u2022]|\d+[.)])\s+\S/;
const PATH_LIKE =
  /(?:[\w.-]+\/)+[\w.-]+|[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|cs|php|md|json|ya?ml|toml|txt|css|scss|html|sh|sql)\b/g;

function inlineText(node: JSONContent): string {
  if (node.type === "hardBreak") return "\n";
  return node.text ?? node.content?.map(inlineText).join("") ?? "";
}

/**
 * Generic structural complexity score. No task keywords and no model
 * names: a request looks complex when its shape carries several
 * parts, constraints, or referenced files, whatever language or
 * domain it is written in. Pasted code blocks never count.
 */
export function complexityScore(draft: JSONContent): number {
  const paragraphs = (draft.content ?? [])
    .filter((node) => node.type === "paragraph")
    .map(inlineText)
    .filter((text) => text.trim());
  const text = paragraphs.join("\n").trim();
  if (!text) return 0;
  const words = text.split(/\s+/).filter(Boolean).length;
  const listItems = text
    .split("\n")
    .filter((line) => LIST_ITEM.test(line)).length;
  const sentences = text
    .split(/[.!?。！？]+/)
    .filter((part) => part.trim()).length;
  const clauses = text.split(/[,;:]/).filter((part) => part.trim()).length;
  const paths = new Set(text.match(PATH_LIKE) ?? []).size;
  const codeSpans = (text.match(/`[^`]+`/g) ?? []).length;
  let score = 0;
  if (listItems >= 3) score += 4;
  else if (listItems === 2) score += 1;
  if (words >= 90) score += 3;
  else if (words >= 55) score += 2;
  else if (words >= 35) score += 1;
  if (sentences >= 4) score += 2;
  else if (sentences === 3) score += 1;
  if (paragraphs.length >= 3) score += 2;
  if (clauses >= 5) score += 1;
  if (paths >= 3) score += 2;
  else if (paths === 2) score += 1;
  if (codeSpans >= 3) score += 1;
  return score;
}

export function looksComplex(draft: JSONContent): boolean {
  return complexityScore(draft) >= 4;
}

export type PlanSwitchPreference = "ask" | "never" | "always";

/**
 * Global preference for complex requests in Agent mode. An explicit
 * preference wins. A legacy suggestPlan false predates this card and
 * must not silently disable it forever, so without an explicit
 * preference the default is "ask". Only choosing Never disables it.
 */
export function resolvePlanSwitchPreference(
  ui:
    | { suggestPlan?: boolean; planSwitchPreference?: PlanSwitchPreference }
    | undefined,
): PlanSwitchPreference {
  if (ui?.planSwitchPreference) return ui.planSwitchPreference;
  return "ask";
}
