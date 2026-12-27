export interface ComplexityAssessment {
  schemaVersion: 1;
  band: "trivial" | "single_step" | "multi_step" | "complex";
  estimatedSteps: number;
  independentSubtasks: number;
  dependencyDepth: number;
  ambiguity: "low" | "medium" | "high";
  risk: "low" | "medium" | "high";
  contextPressure: "low" | "medium" | "high";
  needsInvestigation: boolean;
  splitRecommended: boolean;
  planRecommended: boolean;
  explicitPlanRequest: boolean;
  confidence: number;
  rationale: string;
  subtaskOutline: string[];
}

const BANDS = ["trivial", "single_step", "multi_step", "complex"];
const LEVELS = ["low", "medium", "high"];
const KEYS = new Set([
  "schemaVersion",
  "band",
  "estimatedSteps",
  "independentSubtasks",
  "dependencyDepth",
  "ambiguity",
  "risk",
  "contextPressure",
  "needsInvestigation",
  "splitRecommended",
  "planRecommended",
  "explicitPlanRequest",
  "confidence",
  "rationale",
  "subtaskOutline",
]);

function intIn(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
  );
}

export function parseComplexityAssessment(
  raw: string,
): ComplexityAssessment | undefined {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return undefined;
  let value: any;
  try {
    value = JSON.parse(match[0]);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  if (Object.keys(value).some((key) => !KEYS.has(key))) return undefined;
  if (value.schemaVersion !== 1 || !BANDS.includes(value.band))
    return undefined;
  if (!intIn(value.estimatedSteps, 1, 50)) return undefined;
  if (!intIn(value.independentSubtasks, 0, 12)) return undefined;
  if (!intIn(value.dependencyDepth, 0, 6)) return undefined;
  if (
    !LEVELS.includes(value.ambiguity) ||
    !LEVELS.includes(value.risk) ||
    !LEVELS.includes(value.contextPressure)
  )
    return undefined;
  for (const key of [
    "needsInvestigation",
    "splitRecommended",
    "planRecommended",
    "explicitPlanRequest",
  ]) {
    if (typeof value[key] !== "boolean") return undefined;
  }
  if (
    typeof value.confidence !== "number" ||
    value.confidence < 0 ||
    value.confidence > 1
  )
    return undefined;
  if (typeof value.rationale !== "string" || value.rationale.length > 280)
    return undefined;
  if (
    !Array.isArray(value.subtaskOutline) ||
    value.subtaskOutline.length > 8 ||
    value.subtaskOutline.some(
      (x: unknown) => typeof x !== "string" || x.length > 120,
    )
  )
    return undefined;
  return value as ComplexityAssessment;
}

/** Deterministic policy. Model output is evidence, not authority. */
export function planOffered(a: ComplexityAssessment): boolean {
  if (a.explicitPlanRequest) return true;
  if (a.band === "trivial" || a.band === "single_step") {
    return a.dependencyDepth >= 3 || a.independentSubtasks >= 3;
  }
  if (a.planRecommended && a.confidence >= 0.6) return true;
  if (a.band === "complex") return true;
  if (a.dependencyDepth >= 3 || a.independentSubtasks >= 3) return true;
  if (a.risk === "high" && a.ambiguity === "high") return true;
  if (a.confidence < 0.45) return true;
  return false;
}

/**
 * Explain deterministic Agent routing using the exact assessment fields
 * consumed by planOffered. Model-provided rationale is not trusted as the
 * sole explanation for a policy decision.
 */
export function explainAgentRoute(a: ComplexityAssessment): string {
  const shape =
    `Assessment: ${a.band}, dependency depth ${a.dependencyDepth}, ${a.independentSubtasks} independent subtask(s), confidence ${a.confidence.toFixed(2)}.`;
  if (
    (a.band === "trivial" || a.band === "single_step") &&
    a.dependencyDepth < 3 &&
    a.independentSubtasks < 3
  ) {
    return `Continuing in Agent: the request was assessed as ${a.band} and does not meet the Plan threshold for dependency depth or independent subtasks. ${shape}`;
  }
  return `Continuing in Agent: the request did not meet the deterministic Plan-routing policy. ${shape}`;
}

export function assessmentPrompt(promptText: string): string {
  return [
    "Assess this user request before any tool runs. Reply with one JSON object only, no markdown.",
    "Judge semantic structure, not length or punctuation. One operation with constraints and verification is single_step.",
    "Dependent phases across investigation, design, implementation and tests are multi_step or complex.",
    "Schema: {schemaVersion:1,band:trivial|single_step|multi_step|complex,estimatedSteps:1-50,independentSubtasks:0-12,dependencyDepth:0-6,ambiguity:low|medium|high,risk:low|medium|high,contextPressure:low|medium|high,needsInvestigation:boolean,splitRecommended:boolean,planRecommended:boolean,explicitPlanRequest:boolean,confidence:0-1,rationale:string max 280 chars,subtaskOutline:string[] max 8}",
    "Request:",
    promptText.slice(0, 8000),
  ].join("\n");
}

/** Exactly-once decision resolver keyed by turnId. */
export class PlanDecisionGate {
  private pending = new Map<string, (decision: "plan" | "agent") => void>();
  private settled = new Set<string>();
  wait(turnId: string, timeoutMs: number): Promise<"plan" | "agent"> {
    if (this.settled.has(turnId)) return Promise.resolve("agent");
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.resolve(turnId, "agent"), timeoutMs);
      this.pending.set(turnId, (decision) => {
        clearTimeout(timer);
        resolve(decision);
      });
    });
  }
  resolve(turnId: string, decision: "plan" | "agent"): boolean {
    if (this.settled.has(turnId)) return false;
    this.settled.add(turnId);
    const waiter = this.pending.get(turnId);
    this.pending.delete(turnId);
    waiter?.(decision);
    return true;
  }
}
export const planDecisionGate = new PlanDecisionGate();
