import {
  assessDecomposition,
  ComplexityAssessment,
  ComplexitySignals,
  DECOMPOSITION_CAPS,
  DecompositionBudgetLimits,
  DecompositionPlan,
  validateDecompositionPlan,
} from "../../shared/subagents/decompositionPlan";

/**
 * Decomposition planning seam (issue #16, M2.S2).
 *
 * Planning only: this module never launches a worker. Sequential
 * execution is M2.S3. The planner callback returns untrusted output
 * (object or JSON text). One bounded repair attempt is allowed.
 * Invalid, unavailable, or throwing planner output falls back to the
 * single-agent path with an explicit notice and never blocks chat.
 */

export type PlannerFn = (repair?: {
  errors: string[];
  previousOutput: string;
}) => Promise<unknown>;

export interface DecompositionDecision {
  mode: "single-agent" | "decomposed";
  assessment: ComplexityAssessment;
  plan?: DecompositionPlan;
  /** Sequential execution order when decomposed. */
  order?: string[];
  planHash?: string;
  /** Explicit user-visible explanation, always present on fallback. */
  notice: string;
  /** Planning starts no workers. Execution is a later slice. */
  workersStarted: 0;
  repairAttempted: boolean;
}

function parsePlannerOutput(raw: unknown): { value?: unknown; error?: string } {
  if (typeof raw !== "string") return { value: raw };
  if (raw.length > DECOMPOSITION_CAPS.maxPlannerOutputChars) {
    return { error: "planner output exceeds size limit" };
  }
  try {
    return { value: JSON.parse(raw) };
  } catch {
    return { error: "planner output is not valid JSON" };
  }
}

export async function planDecomposition(args: {
  enabled: boolean;
  signals: ComplexitySignals;
  planner: PlannerFn;
  limits?: DecompositionBudgetLimits;
  onNotice?: (notice: string) => void;
}): Promise<DecompositionDecision> {
  const assessment = assessDecomposition(args.signals);
  const fallback = (
    notice: string,
    repairAttempted: boolean,
  ): DecompositionDecision => {
    args.onNotice?.(notice);
    return {
      mode: "single-agent",
      assessment,
      notice,
      workersStarted: 0,
      repairAttempted,
    };
  };

  if (!args.enabled) {
    return fallback(
      "Decomposition planning is disabled, using the single-agent path.",
      false,
    );
  }
  if (!assessment.decompose) {
    return fallback(
      `Task stays single-agent: ${assessment.reasons.join(", ")}.`,
      false,
    );
  }

  let repairAttempted = false;
  let lastErrors: string[] = [];
  let previousOutput = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    let raw: unknown;
    try {
      raw = await args.planner(
        attempt === 0 ? undefined : { errors: lastErrors, previousOutput },
      );
    } catch {
      return fallback(
        "Decomposition planner unavailable, falling back to the single-agent path.",
        repairAttempted,
      );
    }
    if (raw === undefined || raw === null) {
      return fallback(
        "Decomposition planner returned no plan, falling back to the single-agent path.",
        repairAttempted,
      );
    }
    previousOutput =
      typeof raw === "string"
        ? raw.slice(0, DECOMPOSITION_CAPS.maxPlannerOutputChars)
        : "";
    const parsed = parsePlannerOutput(raw);
    const result = parsed.error
      ? { ok: false as const, errors: [parsed.error] }
      : validateDecompositionPlan(parsed.value, args.limits);
    if (result.ok) {
      const notice = `Decomposed into ${result.plan.subtasks.length} sequential read-only subtasks: ${result.order.join(", ")}.`;
      args.onNotice?.(notice);
      return {
        mode: "decomposed",
        assessment,
        plan: result.plan,
        order: result.order,
        planHash: result.planHash,
        notice,
        workersStarted: 0,
        repairAttempted,
      };
    }
    lastErrors = result.errors;
    if (attempt === 0) repairAttempted = true;
  }
  return fallback(
    `Decomposition plan invalid after one repair (${lastErrors.join("; ")}), falling back to the single-agent path. No workers started.`,
    repairAttempted,
  );
}
