export const MAX_PLAN_CORRECTIONS = 2;
export const PLAN_INVESTIGATION_BUDGET = 12;

const PLAN_INTENT =
  /\b(plan|review|implement|fix|build|refactor|investigate|audit|design|add|create|change|migrate)\b/i;

export function planCorrection(input: {
  mode?: string;
  question: string;
  assistantText: string;
  toolNamesSinceInput: string[];
  corrections: number;
}): string | undefined {
  if (input.mode !== "plan") return undefined;
  if (input.corrections >= MAX_PLAN_CORRECTIONS) return undefined;
  if (input.toolNamesSinceInput.includes("create_plan")) return undefined;
  if (!PLAN_INTENT.test(input.question)) return undefined;
  const text = input.assistantText.trim();
  // A single open question with a recommendation is a valid Plan turn.
  if (text.endsWith("?") && /recommend/i.test(text)) return undefined;
  const used = input.toolNamesSinceInput.length;
  return [
    "You ended a Plan turn without calling create_plan. That is not a completed plan.",
    `Investigation budget: at most ${PLAN_INVESTIGATION_BUDGET} read-only tool calls per plan request; ${used} already used. Stop investigating unless one named fact is still missing.`,
    "Call create_plan now in this turn, as a native tool call, not prose and not [TOOL_CALLS] text.",
    'Exact shape: {"title":"...","objective":"...","summary":"...","tasks":[{"title":"...","description":"...","files":["workspace/relative/path"],"acceptance_criteria":["..."]}],"risks":["..."],"test_strategy":["..."]}.',
    "Use evidence already gathered, including any skill you read and any read-only MCP result. Do not install skills or servers. If a skill or MCP tool was unavailable, record that in risks and plan without it.",
  ].join("\n");
}
