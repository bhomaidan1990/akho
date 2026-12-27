import { z } from "zod";

import type { PlanDocument } from "../index";

/**
 * Bounded decomposition planning contracts (issue #16, M2.S2).
 *
 * Pure module: deterministic complexity assessment, a versioned
 * subtask schema, and validation that runs before any worker starts.
 * Planner output is untrusted. Strict objects reject unknown fields,
 * so a planner cannot smuggle permissions or extra capabilities
 * past validation. Write subtasks (issue #25, M5.S2) exist in the
 * schema but validation rejects them unless the caller explicitly
 * passes allowWriteTasks after presenting the plan for approval:
 * declaring a write kind never grants write permission by itself.
 */

export const DECOMPOSITION_PLAN_SCHEMA_VERSION = 1;

export const DECOMPOSITION_CAPS = {
  maxTasks: 8,
  minTasks: 2,
  maxDependenciesPerTask: 4,
  maxDependencyDepth: 4,
  maxAcceptanceCriteria: 6,
  objectiveChars: 600,
  maxTaskContextChars: 12000,
  acceptanceChars: 300,
  idChars: 64,
  maxPlannerOutputChars: 32000,
} as const;

/** Read capabilities a subtask may request. Mirrors the Phase A allowlist. */
export const READ_CAPABILITIES = [
  "ls",
  "grep_search",
  "file_glob_search",
  "read_file",
  "read_file_range",
] as const;
export type ReadCapability = (typeof READ_CAPABILITIES)[number];

/** Write capabilities a write subtask may request. Phase B allowlist subset. */
export const WRITE_CAPABILITIES = [
  "write_file",
  "edit_file",
  "delete_file",
] as const;
export type WriteCapability = (typeof WRITE_CAPABILITIES)[number];

const budgetSchema = z
  .object({
    contextTokens: z.number().int().min(0).max(200000),
    toolCalls: z.number().int().min(0).max(100),
    timeSeconds: z.number().int().min(0).max(3600),
    costUsd: z.number().min(0).max(1000).optional(),
  })
  .strict();
export type SubtaskBudget = z.infer<typeof budgetSchema>;

export const decompositionSubtaskSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .max(DECOMPOSITION_CAPS.idChars)
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/),
    objective: z.string().min(1).max(DECOMPOSITION_CAPS.objectiveChars),
    /** Bounded task-specific context, such as user constraints and completed dependency evidence. */
    context: z.string().max(DECOMPOSITION_CAPS.maxTaskContextChars).optional(),
    /** Required workspace-relative task files; kept outside optional context truncation. */
    files: z
      .array(z.string().min(1).max(300))
      .max(40)
      .optional(),
    acceptanceCriteria: z
      .array(z.string().min(1).max(DECOMPOSITION_CAPS.acceptanceChars))
      .min(1)
      .max(DECOMPOSITION_CAPS.maxAcceptanceCriteria),
    dependencies: z
      .array(z.string().min(1).max(DECOMPOSITION_CAPS.idChars))
      .max(DECOMPOSITION_CAPS.maxDependenciesPerTask)
      .default([]),
    requiredReadCapabilities: z
      .array(z.enum(READ_CAPABILITIES))
      .min(1)
      .max(READ_CAPABILITIES.length),
    requiresVision: z.boolean().default(false),
    // Explicit task kind (issue #25). Default read: a planner that
    // omits kind gets read-only work, never write access.
    kind: z.enum(["read", "write"]).default("read"),
    writeCapabilities: z
      .array(z.enum(WRITE_CAPABILITIES))
      .max(WRITE_CAPABILITIES.length)
      .default([]),
    risk: z.enum(["low", "normal", "high"]),
    budget: budgetSchema,
    // A planner may only propose pending work. Claiming any other
    // status is a validation failure. Mode must agree with kind,
    // checked in validateDecompositionPlan.
    status: z.literal("pending").default("pending"),
    mode: z.enum(["read-only", "write"]).default("read-only"),
  })
  .strict();
export type DecompositionSubtask = z.infer<typeof decompositionSubtaskSchema>;

export const decompositionPlanSchema = z
  .object({
    schemaVersion: z.literal(DECOMPOSITION_PLAN_SCHEMA_VERSION),
    objective: z.string().min(1).max(DECOMPOSITION_CAPS.objectiveChars),
    subtasks: z
      .array(decompositionSubtaskSchema)
      .min(1)
      .max(DECOMPOSITION_CAPS.maxTasks),
  })
  .strict();
export type DecompositionPlan = z.infer<typeof decompositionPlanSchema>;

export interface DecompositionBudgetLimits {
  maxContextTokens: number;
  maxToolCalls: number;
  maxTimeSeconds: number;
  /** Undefined means no configured cost cap. Unknown cost never bypasses a cap. */
  maxCostUsd?: number;
}

export const DEFAULT_DECOMPOSITION_LIMITS: DecompositionBudgetLimits = {
  maxContextTokens: 200000,
  maxToolCalls: 120,
  maxTimeSeconds: 1800,
};

export type PlanValidationResult =
  | {
      ok: true;
      plan: DecompositionPlan;
      /** Subtask ids in stable sequential execution order. */
      order: string[];
      totals: Required<Omit<SubtaskBudget, "costUsd">> & { costUsd?: number };
      planHash: string;
    }
  | { ok: false; errors: string[] };

function stableHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * Validate untrusted planner output. Every check runs before any
 * worker could start: schema shape, string and count limits,
 * duplicate ids, unknown or self dependencies, cycles, dependency
 * depth, capability escalation (strict schema plus read-only enum),
 * and aggregate budgets.
 */
export interface DecompositionValidationOptions {
  /**
   * Permit write subtasks in the validated plan. Default false:
   * planner output alone can never grant write permission. Only a
   * caller that presents the complete write plan for explicit
   * human approval before dispatch may pass true (issue #25).
   */
  allowWriteTasks?: boolean;
  allowSingleWriteTask?: boolean;
}

export function validateDecompositionPlan(
  input: unknown,
  limits: DecompositionBudgetLimits = DEFAULT_DECOMPOSITION_LIMITS,
  options: DecompositionValidationOptions = {},
): PlanValidationResult {
  const parsed = decompositionPlanSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues
        .slice(0, 12)
        .map((issue) => `${issue.path.join(".") || "plan"}: ${issue.message}`),
    };
  }
  const plan = parsed.data;
  const errors: string[] = [];
  if (plan.subtasks.length < DECOMPOSITION_CAPS.minTasks) {
    const isApprovedSingleWrite =
      options.allowSingleWriteTask === true &&
      plan.subtasks.length === 1 &&
      plan.subtasks[0].kind === "write" &&
      options.allowWriteTasks === true;
    if (!isApprovedSingleWrite) {
      errors.push(
        `plan needs at least ${DECOMPOSITION_CAPS.minTasks} subtasks; a single task is allowed only for an explicitly approved isolated write dispatch`,
      );
    }
  }
  const ids = new Set<string>();
  for (const task of plan.subtasks) {
    if (ids.has(task.id)) errors.push(`duplicate subtask id: ${task.id}`);
    ids.add(task.id);
    const caps = new Set(task.requiredReadCapabilities);
    if (caps.size !== task.requiredReadCapabilities.length) {
      errors.push(`duplicate read capability in subtask ${task.id}`);
    }
    const deps = new Set(task.dependencies);
    if (deps.size !== task.dependencies.length) {
      errors.push(`duplicate dependency in subtask ${task.id}`);
    }
    const writeCaps = new Set(task.writeCapabilities);
    if (writeCaps.size !== task.writeCapabilities.length) {
      errors.push(`duplicate write capability in subtask ${task.id}`);
    }
    if (task.kind === "write") {
      if (task.mode !== "write") {
        errors.push(`write subtask ${task.id} must declare mode write`);
      }
      if (task.writeCapabilities.length === 0) {
        errors.push(`write subtask ${task.id} must declare writeCapabilities`);
      }
      if (!options.allowWriteTasks) {
        errors.push(
          `write subtask ${task.id} is not permitted without explicit write plan approval`,
        );
      }
    } else {
      if (task.mode !== "read-only") {
        errors.push(`read subtask ${task.id} must declare mode read-only`);
      }
      if (task.writeCapabilities.length > 0) {
        errors.push(
          `read subtask ${task.id} cannot request write capabilities`,
        );
      }
    }
  }
  for (const task of plan.subtasks) {
    for (const dep of task.dependencies) {
      if (dep === task.id) {
        errors.push(`subtask ${task.id} depends on itself`);
      } else if (!ids.has(dep)) {
        errors.push(`subtask ${task.id} depends on unknown subtask ${dep}`);
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  // Stable topological order: ready tasks keep planner order.
  const byId = new Map(plan.subtasks.map((task) => [task.id, task]));
  const depth = new Map<string, number>();
  const order: string[] = [];
  const done = new Set<string>();
  let progressed = true;
  while (order.length < plan.subtasks.length && progressed) {
    progressed = false;
    for (const task of plan.subtasks) {
      if (done.has(task.id)) continue;
      if (task.dependencies.every((dep) => done.has(dep))) {
        const taskDepth =
          task.dependencies.length === 0
            ? 1
            : Math.max(...task.dependencies.map((dep) => depth.get(dep) ?? 1)) +
              1;
        depth.set(task.id, taskDepth);
        done.add(task.id);
        order.push(task.id);
        progressed = true;
      }
    }
  }
  if (order.length < plan.subtasks.length) {
    const cyclic = plan.subtasks
      .filter((task) => !done.has(task.id))
      .map((task) => task.id);
    return {
      ok: false,
      errors: [`dependency cycle involving: ${cyclic.join(", ")}`],
    };
  }
  const maxDepth = Math.max(...depth.values());
  if (maxDepth > DECOMPOSITION_CAPS.maxDependencyDepth) {
    errors.push(
      `dependency depth ${maxDepth} exceeds limit ${DECOMPOSITION_CAPS.maxDependencyDepth}`,
    );
  }

  const totals = {
    contextTokens: plan.subtasks.reduce(
      (sum, t) => sum + t.budget.contextTokens,
      0,
    ),
    toolCalls: plan.subtasks.reduce((sum, t) => sum + t.budget.toolCalls, 0),
    timeSeconds: plan.subtasks.reduce(
      (sum, t) => sum + t.budget.timeSeconds,
      0,
    ),
    costUsd: plan.subtasks.every((t) => t.budget.costUsd !== undefined)
      ? plan.subtasks.reduce((sum, t) => sum + (t.budget.costUsd ?? 0), 0)
      : undefined,
  };
  if (totals.contextTokens > limits.maxContextTokens) {
    errors.push(
      `aggregate context budget ${totals.contextTokens} exceeds limit ${limits.maxContextTokens}`,
    );
  }
  if (totals.toolCalls > limits.maxToolCalls) {
    errors.push(
      `aggregate tool budget ${totals.toolCalls} exceeds limit ${limits.maxToolCalls}`,
    );
  }
  if (totals.timeSeconds > limits.maxTimeSeconds) {
    errors.push(
      `aggregate time budget ${totals.timeSeconds} exceeds limit ${limits.maxTimeSeconds}`,
    );
  }
  if (limits.maxCostUsd !== undefined) {
    if (totals.costUsd === undefined) {
      errors.push("aggregate cost is unknown and cannot bypass the cost cap");
    } else if (totals.costUsd > limits.maxCostUsd) {
      errors.push(
        `aggregate cost budget ${totals.costUsd} exceeds limit ${limits.maxCostUsd}`,
      );
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  const orderedPlan: DecompositionPlan = {
    ...plan,
    subtasks: order.map((id) => byId.get(id) as DecompositionSubtask),
  };
  return {
    ok: true,
    plan: orderedPlan,
    order,
    totals,
    planHash: stableHash(JSON.stringify(orderedPlan)),
  };
}

export interface ComplexitySignals {
  taskType: "simple" | "standard" | "complex";
  /** Files in scope. Alone this never triggers decomposition. */
  scopeFiles: number;
  /** Estimated context tokens for the request, when known. */
  contextTokens?: number;
  /** Usable context limit, when known. */
  contextLimit?: number;
  /** Independent areas that can be investigated separately. */
  independentAreas: number;
  /** Distinct acceptance criteria in the request. */
  acceptanceCriteria: number;
  risk: "low" | "normal" | "high";
}

export interface ComplexityAssessment {
  decompose: boolean;
  score: number;
  reasons: string[];
}

/**
 * Deterministic threshold. Decomposition needs independent areas and
 * distinct acceptance criteria plus a score from task type, context
 * pressure, areas and criteria. Multi-file scope alone scores zero.
 */
export function assessDecomposition(
  signals: ComplexitySignals,
): ComplexityAssessment {
  const reasons: string[] = [];
  let score = 0;
  if (signals.taskType === "complex") {
    score += 2;
    reasons.push("complex task type");
  } else if (signals.taskType === "standard") {
    score += 1;
    reasons.push("standard task type");
  }
  const pressure =
    signals.contextTokens !== undefined &&
    signals.contextLimit !== undefined &&
    signals.contextLimit > 0 &&
    Number.isFinite(signals.contextTokens) &&
    Number.isFinite(signals.contextLimit)
      ? signals.contextTokens / signals.contextLimit
      : undefined;
  if (pressure !== undefined && pressure >= 0.7) {
    score += 2;
    reasons.push("high context pressure");
  } else if (pressure !== undefined && pressure >= 0.5) {
    score += 1;
    reasons.push("moderate context pressure");
  }
  if (signals.independentAreas >= 3) {
    score += 2;
    reasons.push("three or more independent areas");
  } else if (signals.independentAreas === 2) {
    score += 1;
    reasons.push("two independent areas");
  }
  if (signals.acceptanceCriteria >= 4) {
    score += 2;
    reasons.push("four or more acceptance criteria");
  } else if (signals.acceptanceCriteria >= 2) {
    score += 1;
    reasons.push("multiple acceptance criteria");
  }
  if (signals.scopeFiles >= 10 && signals.independentAreas >= 2) {
    score += 1;
    reasons.push("wide scope across independent areas");
  }
  const decompose =
    score >= 4 &&
    signals.independentAreas >= 2 &&
    signals.acceptanceCriteria >= 2;
  if (!decompose) {
    reasons.push("below decomposition threshold, single-agent path");
  }
  return { decompose, score, reasons };
}

/** Map a validated plan onto the existing PLAN.md task contract. */
export function decompositionToPlanDocument(
  plan: DecompositionPlan,
  meta: { id: string; title: string; now: number },
): PlanDocument {
  return {
    id: meta.id,
    title: meta.title,
    objective: plan.objective,
    summary: `Sequential decomposition, schema v${plan.schemaVersion}, ${plan.subtasks.length} subtasks, ${plan.subtasks.filter((task) => task.kind === "write").length} write.`,
    tasks: plan.subtasks.map((task) => ({
      id: task.id,
      title: task.objective.slice(0, 120),
      description: task.objective,
      context: task.context,
      files: [...(task.files ?? [])],
      status: "pending" as const,
      execution: task.kind === "read" ? "research" : "agent",
      dependencies: task.dependencies,
      acceptanceCriteria: task.acceptanceCriteria,
    })),
    risks: plan.subtasks
      .filter((task) => task.risk === "high")
      .map((task) => `High risk subtask ${task.id}: ${task.objective}`),
    testStrategy: [],
    status: "draft",
    createdAt: meta.now,
    updatedAt: meta.now,
  };
}
