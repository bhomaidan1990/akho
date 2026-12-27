import type { ILLM, Tool } from "@continuedev/shared";
import {
  DecompositionBudgetLimits,
  DecompositionPlan,
  DecompositionSubtask,
  DEFAULT_DECOMPOSITION_LIMITS,
  validateDecompositionPlan,
} from "@continuedev/shared/subagents/decompositionPlan";
import {
  checkTypedWorkerResult,
  isTerminalSubtaskStatus,
  SequentialSynthesis,
  SubtaskExecutionRecord,
  SubtaskUsage,
  synthesizeSequentialEvidence,
  waitingReasonFor,
  ZERO_USAGE,
} from "@continuedev/shared/subagents/sequentialExecution";
import {
  FailureCategory,
  MAX_REPAIR_ATTEMPTS,
  RepairHistoryEntry,
  RepairOutcome,
} from "@continuedev/shared/subagents/repairReplan";
import {
  emptyWorkerResult,
  WorkerResult,
  WorkerSnapshot,
  WorkerRoutingTrace,
  WorkerSchedulingState,
} from "@continuedev/shared/subagents/workerResult";

import {
  PoolRequirement,
  ReservationManager,
  requirementFromSnapshot,
} from "@continuedev/shared/subagents/admission";
import type { CapacitySnapshot } from "@continuedev/shared/subagents/capacityTelemetry";

import {
  registerOrchestrator,
  SubagentOrchestrator,
  WorkerToolExecutor,
} from "./orchestrator";
import { workerToolDefinitions } from "./toolExecutor";

/**
 * Sequential read-only decomposition execution (issue #17, M2.S3).
 *
 * Subtasks run one at a time in validated dependency order through
 * the existing Phase A worker loop. No parallel scheduling in M2.
 * Each worker gets only its objective, acceptance criteria, required
 * read capabilities, and bounded typed findings from dependencies.
 * Invalid typed results get at most two bounded repair runs per
 * subtask across all retries (issue #20), then BLOCKED with the
 * evidence and next action. Repair history is provenance only and
 * never feeds adaptive routing. Blocked tools and unavailable
 * evidence stay blockers.
 */

export interface SubtaskRunOutcome {
  result: WorkerResult;
  usage: SubtaskUsage;
  worker?: WorkerSnapshot;
}

export type SubtaskRunner = (args: {
  subtask: DecompositionSubtask;
  prompt: string;
  attempt: number;
  repair?: { errors: string[] };
  signal: AbortSignal;
  onWorkerSnapshot?: (worker: WorkerSnapshot) => void;
}) => Promise<SubtaskRunOutcome>;

/**
 * Admission policy (issue #22, M4.S2). When present, independent
 * ready subtasks run concurrently, each holding atomic reservations
 * on every required pool before it starts. Pools come from issue
 * #21 capacity snapshots, so local and unknown capacity stay
 * serial and only trusted independent capacity parallelizes.
 * requirementsFor adds per-subtask pools, for example an MCP
 * tool-server pool, which constrains admission independently of
 * model capacity. The global manager is shared across runs, so
 * pool and global limits hold across concurrent plan runs too.
 */
export interface AdmissionOptions {
  pools: CapacitySnapshot[];
  perRunLimit?: number;
  globalLimit?: number;
  globalManager?: ReservationManager;
  requirementsFor?: (subtask: DecompositionSubtask) => PoolRequirement[];
  /**
   * Resolve model-specific admission pools asynchronously before a
   * worker starts. The result is cached for retries so the same task
   * keeps its model assignment and resource reservation identity.
   */
  prepareRequirementsFor?: (
    subtask: DecompositionSubtask,
    records: ReadonlyMap<string, SubtaskExecutionRecord>,
  ) => Promise<PoolRequirement[]>;
}

export interface SequentialExecutionResult {
  mode: "single-agent" | "decomposed";
  notice: string;
  workersStarted: number;
  records: SubtaskExecutionRecord[];
  repairHistory: RepairHistoryEntry[];
  synthesis?: SequentialSynthesis;
  planHash?: string;
}

/** Bounded relevant context for one worker. No parent transcript. */
export function buildSubtaskPrompt(
  plan: DecompositionPlan,
  subtask: DecompositionSubtask,
  records: ReadonlyMap<string, SubtaskExecutionRecord>,
): string {
  const lines = [
    `Overall objective: ${plan.objective}`,
    `Subtask ${subtask.id}: ${subtask.objective}`,
    ...(subtask.context ? ["Task-specific context:", subtask.context] : []),
    "Acceptance criteria:",
    ...subtask.acceptanceCriteria.map((criterion) => `- ${criterion}`),
    `Allowed read tools only: ${subtask.requiredReadCapabilities.join(", ")}. Terminal, MCP, browser, web, screenshots, external reads, writes, and nested delegation are unavailable. If a needed tool or evidence is unavailable, submit a blocked result naming the blocker instead of guessing.`,
  ];
  for (const dep of subtask.dependencies) {
    const record = records.get(dep);
    if (record?.result) {
      lines.push(`Dependency ${dep} typed findings:`);
      for (const finding of record.result.findings.slice(0, 4)) {
        const evidence = finding.evidence[0];
        lines.push(
          `- ${finding.claim}${evidence ? ` (${evidence.path}${evidence.line ? `:${evidence.line}` : ""})` : ""}`,
        );
      }
    }
  }
  const prompt = lines.join("\n");
  // Context budget is in tokens, roughly 4 chars per token. The
  // objective and criteria come first, dependency evidence is cut.
  const maxChars = Math.max(400, subtask.budget.contextTokens * 4);
  return prompt.length > maxChars
    ? prompt.slice(0, maxChars - 14) + "\n[truncated]"
    : prompt;
}

export class SequentialPlanExecutor {
  private readonly plan: DecompositionPlan;
  private readonly order: string[];
  private readonly runSubtask: SubtaskRunner;
  private readonly limits: DecompositionBudgetLimits;
  private readonly onState?: (records: SubtaskExecutionRecord[]) => void;
  private readonly modelId?: string;
  private readonly onRepairHistory?: (entry: RepairHistoryEntry) => void;
  private readonly records = new Map<string, SubtaskExecutionRecord>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly admission?: AdmissionOptions;
  private readonly runReservations = new ReservationManager();
  private readonly capacityWaiting = new Map<string, string>();
  private readonly preparedAdmission = new Map<string, PoolRequirement[]>();
  private readonly inFlightBudget = {
    contextTokens: 0,
    toolCalls: 0,
    timeSeconds: 0,
  };
  private schedulerWake?: () => void;
  private aggregate: SubtaskUsage = { ...ZERO_USAGE, costUsd: 0 };
  workersStarted = 0;

  constructor(args: {
    plan: DecompositionPlan;
    order: string[];
    runSubtask: SubtaskRunner;
    limits?: DecompositionBudgetLimits;
    onState?: (records: SubtaskExecutionRecord[]) => void;
    modelId?: string;
    /** Prior repair history for this run, so retries and restarts cannot reset the cap. */
    initialRepairHistory?: RepairHistoryEntry[];
    onRepairHistory?: (entry: RepairHistoryEntry) => void;
    admission?: AdmissionOptions;
  }) {
    this.plan = args.plan;
    this.order = args.order;
    this.runSubtask = args.runSubtask;
    this.limits = args.limits ?? DEFAULT_DECOMPOSITION_LIMITS;
    this.onState = args.onState;
    this.modelId = args.modelId;
    this.onRepairHistory = args.onRepairHistory;
    this.admission = args.admission;
    for (const task of args.plan.subtasks) {
      const history = (args.initialRepairHistory ?? []).filter(
        (entry) => entry.subtaskId === task.id,
      );
      this.records.set(task.id, {
        id: task.id,
        objective: task.objective,
        status: task.dependencies.length > 0 ? "waiting" : "pending",
        attempt: 0,
        waitingReason: waitingReasonFor(task, this.records),
        usage: { ...ZERO_USAGE },
        repairTurns: history.length,
        repairHistory: history,
      });
    }
    this.refreshWaiting();
  }

  snapshotRecords(): SubtaskExecutionRecord[] {
    return this.order.map((id) =>
      structuredClone(this.records.get(id) as SubtaskExecutionRecord),
    );
  }

  synthesis(): SequentialSynthesis {
    return synthesizeSequentialEvidence(this.plan, this.snapshotRecords());
  }

  private emit(): void {
    this.refreshWaiting();
    this.onState?.(this.snapshotRecords());
  }

  private refreshWaiting(): void {
    for (const task of this.plan.subtasks) {
      const record = this.records.get(task.id);
      if (!record || isTerminalSubtaskStatus(record.status)) {
        continue;
      }
      if (record.status === "running") {
        record.waitingReason = undefined;
        continue;
      }
      const dependencyReason = waitingReasonFor(task, this.records);
      const capacityReason = this.capacityWaiting.get(task.id);
      record.waitingReason = dependencyReason ?? capacityReason;
      record.status = record.waitingReason ? "waiting" : "pending";
    }
  }

  /** Cancel one subtask without touching independent subtasks. */
  cancelSubtask(id: string): boolean {
    const record = this.records.get(id);
    if (!record || isTerminalSubtaskStatus(record.status)) {
      return false;
    }
    const controller = this.controllers.get(id);
    if (controller) {
      controller.abort();
      return true;
    }
    record.status = "cancelled";
    record.waitingReason = undefined;
    this.capacityWaiting.delete(id);
    record.result = emptyWorkerResult(
      "cancelled",
      "Cancelled before it started.",
    );
    this.emit();
    this.schedulerWake?.();
    return true;
  }

  cancelAll(): number {
    let count = 0;
    for (const id of this.order) {
      if (this.cancelSubtask(id)) count++;
    }
    return count;
  }

  async run(parentSignal?: AbortSignal): Promise<SequentialSynthesis> {
    const onAbort = () => this.cancelAll();
    if (parentSignal?.aborted) {
      onAbort();
    } else {
      parentSignal?.addEventListener("abort", onAbort, { once: true });
    }
    try {
      this.emit();
      if (this.admission) {
        await this.scheduleAdmitted();
      } else {
        for (const id of this.order) {
          await this.executeOne(id);
        }
      }
      return this.synthesis();
    } finally {
      parentSignal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Explicit retry of one terminal non-completed subtask as a new
   * attempt, then blocked dependents whose dependencies now pass.
   */
  async retrySubtask(id: string): Promise<SequentialSynthesis> {
    const record = this.records.get(id);
    if (
      !record ||
      !isTerminalSubtaskStatus(record.status) ||
      record.status === "completed"
    ) {
      return this.synthesis();
    }
    if (record.repairTurns >= MAX_REPAIR_ATTEMPTS || record.attempt >= 3) {
      // Bounded repair: explicit worker retries cannot loop past
      // the two-repair cap or three total attempts per subtask.
      record.status = "blocked";
      record.decisionReason =
        record.decisionReason ??
        `Repair limit reached (${MAX_REPAIR_ATTEMPTS} attempts). The subtask is BLOCKED and retries cannot reset the count.`;
      record.result = emptyWorkerResult("blocked", record.decisionReason, [
        record.decisionReason,
        "Next action: review the repair evidence manually or propose an evidence-linked replan.",
      ]);
      this.emit();
      return this.synthesis();
    }
    record.status = "pending";
    record.result = undefined;
    record.waitingReason = undefined;
    await this.executeWithAdmission(id, true);
    for (const nextId of this.order) {
      const next = this.records.get(nextId);
      if (next?.status === "blocked" && next.attempt === 0) {
        next.status = "waiting";
        next.result = undefined;
        await this.executeWithAdmission(nextId);
      }
    }
    return this.synthesis();
  }

  private budgetBlocker(
    subtask: DecompositionSubtask,
    usage?: SubtaskUsage,
  ): string | undefined {
    const budget = subtask.budget;
    if (!usage) {
      if (budget.contextTokens <= 0) {
        return `Subtask ${subtask.id} has no context budget.`;
      }
      if (
        this.aggregate.contextTokens +
          this.inFlightBudget.contextTokens +
          budget.contextTokens >
        this.limits.maxContextTokens
      ) {
        return `Aggregate context budget would exceed limit ${this.limits.maxContextTokens}.`;
      }
      if (
        this.aggregate.toolCalls +
          this.inFlightBudget.toolCalls +
          budget.toolCalls >
        this.limits.maxToolCalls
      ) {
        return `Aggregate tool budget would exceed limit ${this.limits.maxToolCalls}.`;
      }
      if (
        this.aggregate.wallMs / 1000 +
          this.inFlightBudget.timeSeconds +
          budget.timeSeconds >
        this.limits.maxTimeSeconds
      ) {
        return `Aggregate time budget would exceed limit ${this.limits.maxTimeSeconds}s.`;
      }
      if (
        this.limits.maxCostUsd !== undefined &&
        budget.costUsd === undefined
      ) {
        return "Subtask cost is unknown and cannot bypass the aggregate cost cap.";
      }
      return undefined;
    }
    if (usage.contextTokens > budget.contextTokens) {
      return `Context usage ${usage.contextTokens} exceeds subtask budget ${budget.contextTokens}.`;
    }
    if (usage.toolCalls > budget.toolCalls) {
      return `Tool calls ${usage.toolCalls} exceed subtask budget ${budget.toolCalls}.`;
    }
    if (usage.wallMs > budget.timeSeconds * 1000) {
      return `Wall time ${usage.wallMs}ms exceeds subtask budget ${budget.timeSeconds}s.`;
    }
    if (budget.costUsd !== undefined) {
      if (usage.costUsd === undefined) {
        return "Worker cost is unknown and cannot bypass the subtask cost budget.";
      }
      if (usage.costUsd > budget.costUsd) {
        return `Cost ${usage.costUsd} exceeds subtask budget ${budget.costUsd}.`;
      }
    }
    if (this.aggregate.contextTokens > this.limits.maxContextTokens) {
      return `Aggregate context usage exceeds limit ${this.limits.maxContextTokens}.`;
    }
    if (this.aggregate.toolCalls > this.limits.maxToolCalls) {
      return `Aggregate tool usage exceeds limit ${this.limits.maxToolCalls}.`;
    }
    if (this.aggregate.wallMs / 1000 > this.limits.maxTimeSeconds) {
      return `Aggregate time usage exceeds limit ${this.limits.maxTimeSeconds}s.`;
    }
    if (this.limits.maxCostUsd !== undefined) {
      if (this.aggregate.costUsd === undefined) {
        return "Aggregate cost is unknown and cannot bypass the cost cap.";
      }
      if (this.aggregate.costUsd > this.limits.maxCostUsd) {
        return `Aggregate cost exceeds limit ${this.limits.maxCostUsd}.`;
      }
    }
    return undefined;
  }

  private addUsage(usage: SubtaskUsage): void {
    this.aggregate = {
      contextTokens: this.aggregate.contextTokens + usage.contextTokens,
      toolCalls: this.aggregate.toolCalls + usage.toolCalls,
      tokens: this.aggregate.tokens + usage.tokens,
      wallMs: this.aggregate.wallMs + usage.wallMs,
      costUsd:
        this.aggregate.costUsd === undefined || usage.costUsd === undefined
          ? undefined
          : this.aggregate.costUsd + usage.costUsd,
    };
  }

  private async prepareAdmissionRequirements(
    id: string,
  ): Promise<PoolRequirement[]> {
    const cached = this.preparedAdmission.get(id);
    if (cached) {
      return cached;
    }
    const subtask = this.plan.subtasks.find((task) => task.id === id);
    if (!subtask) {
      throw new Error(`Cannot resolve admission for unknown subtask ${id}.`);
    }
    const prepared = this.admission?.prepareRequirementsFor
      ? await this.admission.prepareRequirementsFor(subtask, this.records)
      : [];
    const requirements = [...this.requirementsFor(id), ...prepared];
    this.preparedAdmission.set(id, requirements);
    return requirements;
  }

  private blockPreparationFailure(id: string, error: unknown): void {
    const record = this.records.get(id);
    if (!record || isTerminalSubtaskStatus(record.status)) {
      return;
    }
    const message = (
      error instanceof Error ? error.message : String(error)
    ).slice(0, 512);
    const cancelled =
      (error instanceof Error && error.name === "AbortError") ||
      message.toLowerCase().includes("cancelled before model selection");
    record.status = cancelled ? "cancelled" : "blocked";
    record.waitingReason = undefined;
    record.decisionReason =
      message || "Model selection or resource admission failed.";
    record.result = emptyWorkerResult(
      cancelled ? "cancelled" : "blocked",
      record.decisionReason,
      [record.decisionReason],
    );
    this.capacityWaiting.delete(id);
    this.emit();
  }

  private requirementsFor(id: string): PoolRequirement[] {
    const subtask = this.plan.subtasks.find((task) => task.id === id);
    const pools = (this.admission?.pools ?? [])
      .filter((pool) => pool.kind === "model-host")
      .map(requirementFromSnapshot);
    const extra =
      subtask && this.admission?.requirementsFor
        ? this.admission.requirementsFor(subtask)
        : [];
    return [...pools, ...extra];
  }

  /**
   * Atomic admission across the per-run manager (pools, per-run
   * limit, MCP pools) and the shared global manager (same pools,
   * global limit). Both acquisitions are synchronous with no await
   * between them, and a global refusal releases the per-run
   * reservation, so admission is all-or-nothing.
   */
  private tryAdmit(
    id: string,
    requirements: PoolRequirement[] = this.requirementsFor(id),
  ): { ok: true; release: () => void } | { ok: false; waitReason: string } {
    const holder = `${id}:attempt-${(this.records.get(id)?.attempt ?? 0) + 1}`;
    const perRunRequirements = [
      ...requirements,
      ...(this.admission?.perRunLimit !== undefined
        ? [
            {
              poolKey: "per-run:workers",
              capacity: this.admission.perRunLimit,
            },
          ]
        : []),
    ];
    const perRun = this.runReservations.tryAcquire(holder, perRunRequirements);
    if (!perRun.ok) {
      return { ok: false, waitReason: perRun.waitReason };
    }
    const globalManager = this.admission?.globalManager;
    if (!globalManager) {
      return { ok: true, release: () => perRun.reservation.release() };
    }
    const globalRequirements = [
      ...requirements,
      ...(this.admission?.globalLimit !== undefined
        ? [
            {
              poolKey: "global:workers",
              capacity: this.admission.globalLimit,
            },
          ]
        : []),
    ];
    const global = globalManager.tryAcquire(holder, globalRequirements);
    if (!global.ok) {
      perRun.reservation.release();
      return { ok: false, waitReason: global.waitReason };
    }
    return {
      ok: true,
      release: () => {
        global.reservation.release();
        perRun.reservation.release();
      },
    };
  }

  /** Run one subtask holding its reservations, released on every path. */
  private async executeWithAdmission(
    id: string,
    isRetry = false,
  ): Promise<void> {
    if (!this.admission) {
      await this.executeOne(id, isRetry);
      return;
    }
    for (;;) {
      const record = this.records.get(id);
      if (!record || isTerminalSubtaskStatus(record.status)) {
        this.capacityWaiting.delete(id);
        return;
      }
      let requirements: PoolRequirement[];
      try {
        requirements = await this.prepareAdmissionRequirements(id);
      } catch (error) {
        this.blockPreparationFailure(id, error);
        return;
      }
      const admitted = this.tryAdmit(id, requirements);
      if (admitted.ok) {
        this.capacityWaiting.delete(id);
        try {
          await this.executeOne(id, isRetry);
        } finally {
          admitted.release();
        }
        return;
      }
      if (this.capacityWaiting.get(id) !== admitted.waitReason) {
        this.capacityWaiting.set(id, admitted.waitReason);
        this.emit();
      }
      await this.waitForCapacityChange();
    }
  }

  private waitForCapacityChange(): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        offRun();
        offGlobal();
        if (this.schedulerWake === done) {
          this.schedulerWake = undefined;
        }
        resolve();
      };
      const timer = setTimeout(done, 250);
      const offRun = this.runReservations.onRelease(done);
      const offGlobal =
        this.admission?.globalManager?.onRelease(done) ?? (() => {});
      this.schedulerWake = done;
    });
  }

  /**
   * Dependency-aware parallel scheduler (issue #22). Only subtasks
   * whose dependencies completed successfully are admitted, each
   * with reservations held for its whole execution including
   * repairs. Capacity-refused subtasks stay queued with an
   * explicit wait reason. Failed, blocked, or cancelled
   * dependencies mark dependents blocked and they never start.
   * Per-subtask cancellation touches only that subtask; global
   * cancellation reaches queued and running subtasks alike.
   */
  private async scheduleAdmitted(): Promise<void> {
    const running = new Map<string, Promise<void>>();
    const allTerminal = () =>
      this.order.every((id) => {
        const record = this.records.get(id);
        return record && isTerminalSubtaskStatus(record.status);
      });
    while (!allTerminal()) {
      let started = false;
      for (const id of this.order) {
        const record = this.records.get(id);
        const subtask = this.plan.subtasks.find((task) => task.id === id);
        if (
          !record ||
          !subtask ||
          running.has(id) ||
          isTerminalSubtaskStatus(record.status) ||
          waitingReasonFor(subtask, this.records) !== undefined
        ) {
          continue;
        }
        let requirements: PoolRequirement[];
        try {
          requirements = await this.prepareAdmissionRequirements(id);
        } catch (error) {
          this.blockPreparationFailure(id, error);
          started = true;
          continue;
        }
        const admitted = this.tryAdmit(id, requirements);
        if (!admitted.ok) {
          if (this.capacityWaiting.get(id) !== admitted.waitReason) {
            this.capacityWaiting.set(id, admitted.waitReason);
            this.emit();
          }
          continue;
        }
        this.capacityWaiting.delete(id);
        started = true;
        const promise = (async () => {
          try {
            await this.executeOne(id);
          } finally {
            admitted.release();
            running.delete(id);
            this.schedulerWake?.();
          }
        })();
        running.set(id, promise);
      }
      if (allTerminal()) {
        break;
      }
      if (running.size === 0 && !started) {
        const queuedForCapacity = this.order.some((id) => {
          const record = this.records.get(id);
          return (
            record &&
            !isTerminalSubtaskStatus(record.status) &&
            this.capacityWaiting.has(id)
          );
        });
        if (queuedForCapacity) {
          // Capacity is held outside this run (global pool). Stay
          // queued with the wait reason until a release or cancel.
          await this.waitForCapacityChange();
          continue;
        }
        // Nothing can start: remaining subtasks are blocked by
        // terminal dependencies. Mark them blocked, never start.
        for (const id of this.order) {
          const record = this.records.get(id);
          if (record && !isTerminalSubtaskStatus(record.status)) {
            await this.executeOne(id);
          }
        }
        break;
      }
      if (running.size > 0) {
        await this.waitForCapacityChange();
      }
    }
    await Promise.all([...running.values()]);
  }

  private async executeOne(id: string, isRetry = false): Promise<void> {
    const subtask = this.plan.subtasks.find((task) => task.id === id);
    const record = this.records.get(id);
    if (!subtask || !record || isTerminalSubtaskStatus(record.status)) {
      return;
    }
    const waiting = waitingReasonFor(subtask, this.records);
    if (waiting) {
      const depFailed = subtask.dependencies.some((dep) => {
        const depRecord = this.records.get(dep);
        return (
          depRecord &&
          isTerminalSubtaskStatus(depRecord.status) &&
          depRecord.status !== "completed"
        );
      });
      record.status = depFailed ? "blocked" : "waiting";
      record.waitingReason = waiting;
      if (depFailed) {
        record.result = emptyWorkerResult("blocked", waiting, [waiting]);
      }
      this.emit();
      return;
    }
    const preBlocker = this.budgetBlocker(subtask);
    if (preBlocker) {
      record.status = "budget_exhausted";
      record.result = emptyWorkerResult("budget_exhausted", preBlocker, [
        preBlocker,
      ]);
      this.emit();
      return;
    }
    if (record.repairTurns >= MAX_REPAIR_ATTEMPTS) {
      record.status = "blocked";
      record.decisionReason = `Repair limit reached (${MAX_REPAIR_ATTEMPTS} attempts) for subtask ${id}. The subtask is BLOCKED and retries cannot reset the count.`;
      record.result = emptyWorkerResult("blocked", record.decisionReason, [
        record.decisionReason,
        "Next action: review the repair evidence manually or propose an evidence-linked replan.",
      ]);
      this.emit();
      return;
    }
    const prompt = buildSubtaskPrompt(this.plan, subtask, this.records);
    if (Math.ceil(prompt.length / 4) > subtask.budget.contextTokens) {
      const blocker = `Bounded worker context exceeds subtask context budget ${subtask.budget.contextTokens}.`;
      record.status = "budget_exhausted";
      record.result = emptyWorkerResult("budget_exhausted", blocker, [blocker]);
      this.emit();
      return;
    }

    this.inFlightBudget.contextTokens += subtask.budget.contextTokens;
    this.inFlightBudget.toolCalls += subtask.budget.toolCalls;
    this.inFlightBudget.timeSeconds += subtask.budget.timeSeconds;
    record.attempt += 1;
    record.status = "running";
    record.waitingReason = undefined;
    const controller = new AbortController();
    this.controllers.set(id, controller);
    this.emit();
    try {
      let repairErrors: string[] | undefined;
      let pendingRepair:
        | {
            repairAttempt: number;
            failureCategory: FailureCategory;
            startedAt: number;
            errors: string[];
          }
        | undefined;
      const categoryFor = (errors: string[]): FailureCategory => {
        const text = errors.join(" ").toLowerCase();
        if (text.includes("out of scope")) return "scope-mismatch";
        if (text.includes("no evidence") || text.includes("unverified")) {
          return "missing-evidence";
        }
        return "unsupported-claim";
      };
      const finishRepair = (
        outcomeKind: RepairOutcome,
        outcome: SubtaskRunOutcome,
      ) => {
        if (!pendingRepair) {
          return;
        }
        const entry: RepairHistoryEntry = {
          schemaVersion: 1,
          id: `repair:${id}:${record.attempt}:${pendingRepair.repairAttempt}`,
          subtaskId: id,
          attempt: record.attempt,
          repairAttempt: pendingRepair.repairAttempt,
          failureCategory: pendingRepair.failureCategory,
          modelId: this.modelId ?? outcome.worker?.modelTitle,
          outcome: outcomeKind,
          tokens: outcome.usage.tokens,
          latencyMs: outcome.usage.wallMs,
          ...(outcome.usage.costUsd !== undefined
            ? { costUsd: outcome.usage.costUsd }
            : {}),
          checkIds: ["typed-result-check"],
          provenanceRef: `repair:${id}:attempt-${record.attempt}:repair-${pendingRepair.repairAttempt}`,
          startedAt: pendingRepair.startedAt,
          endedAt: Date.now(),
          reason: pendingRepair.errors.slice(0, 4).join("; ").slice(0, 512),
        };
        record.repairHistory = [...(record.repairHistory ?? []), entry];
        this.onRepairHistory?.(entry);
        pendingRepair = undefined;
      };
      for (;;) {
        this.workersStarted++;
        let outcome: SubtaskRunOutcome;
        try {
          outcome = await this.runSubtask({
            subtask,
            prompt: repairErrors
              ? `${prompt}\n\nYour previous typed result was rejected: ${repairErrors.join("; ")}. Submit one corrected typed result with verified file and line evidence, or a blocked result naming the blocker.`
              : prompt,
            attempt: record.attempt,
            repair: repairErrors ? { errors: repairErrors } : undefined,
            signal: controller.signal,
          });
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          outcome = {
            result: emptyWorkerResult(
              controller.signal.aborted ? "cancelled" : "failed",
              controller.signal.aborted
                ? "Cancelled by the user."
                : "Worker failed.",
              [message.slice(0, 400)],
            ),
            usage: { ...ZERO_USAGE },
          };
        }
        record.usage = {
          contextTokens:
            record.usage.contextTokens + outcome.usage.contextTokens,
          toolCalls: record.usage.toolCalls + outcome.usage.toolCalls,
          tokens: record.usage.tokens + outcome.usage.tokens,
          wallMs: record.usage.wallMs + outcome.usage.wallMs,
          costUsd:
            record.usage.costUsd === undefined &&
            outcome.usage.costUsd === undefined
              ? undefined
              : (record.usage.costUsd ?? 0) + (outcome.usage.costUsd ?? 0),
        };
        this.addUsage(outcome.usage);
        record.result = outcome.result;

        if (controller.signal.aborted) {
          finishRepair("blocked", outcome);
          record.status = "cancelled";
          record.result = emptyWorkerResult(
            "cancelled",
            "Cancelled by the user.",
          );
          break;
        }
        const budgetBlocker = this.budgetBlocker(subtask, outcome.usage);
        if (budgetBlocker) {
          finishRepair("blocked", outcome);
          record.status = "budget_exhausted";
          record.decisionReason = budgetBlocker;
          record.result = emptyWorkerResult("budget_exhausted", budgetBlocker, [
            budgetBlocker,
            "Next action: approve a larger budget explicitly or continue as a single agent.",
          ]);
          break;
        }
        const check = checkTypedWorkerResult(outcome.result, subtask);
        if (check.ok) {
          finishRepair(
            outcome.result.status === "completed" ? "repaired" : "blocked",
            outcome,
          );
          record.status =
            outcome.result.status === "completed"
              ? "completed"
              : outcome.result.status;
          if (record.repairTurns > 0 && record.status === "completed") {
            record.decisionReason = `Repaired after ${record.repairTurns} repair attempt(s).`;
          }
          break;
        }
        finishRepair("still-failing", outcome);
        if (record.repairTurns < MAX_REPAIR_ATTEMPTS) {
          record.repairTurns += 1;
          repairErrors = check.errors;
          pendingRepair = {
            repairAttempt: record.repairTurns,
            failureCategory: categoryFor(check.errors),
            startedAt: Date.now(),
            errors: check.errors,
          };
          record.decisionReason = `Typed result failed deterministic checking. Repair attempt ${record.repairTurns} of ${MAX_REPAIR_ATTEMPTS}.`;
          this.emit();
          continue;
        }
        record.status = "blocked";
        record.decisionReason = `Typed worker result still fails deterministic checking after ${MAX_REPAIR_ATTEMPTS} repair attempts. The subtask is BLOCKED.`;
        record.result = emptyWorkerResult("blocked", record.decisionReason, [
          ...check.errors.slice(0, 8),
          "Next action: review the check evidence manually or propose an evidence-linked replan if an assumption or dependency is wrong.",
        ]);
        break;
      }
    } finally {
      this.inFlightBudget.contextTokens -= subtask.budget.contextTokens;
      this.inFlightBudget.toolCalls -= subtask.budget.toolCalls;
      this.inFlightBudget.timeSeconds -= subtask.budget.timeSeconds;
      this.controllers.delete(id);
      if (!isRetry) {
        // Sequential order is the caller's loop; nothing parallel here.
      }
      this.emit();
    }
  }
}

/**
 * Flag and validation gate. Disabled or invalid starts zero workers
 * and restores ordinary single-agent behavior with a visible notice.
 */
export async function executeSequentialPlan(args: {
  enabled: boolean;
  planInput: unknown;
  runSubtask: SubtaskRunner;
  limits?: DecompositionBudgetLimits;
  onState?: (records: SubtaskExecutionRecord[]) => void;
  parentSignal?: AbortSignal;
  onExecutor?: (executor: SequentialPlanExecutor) => void;
  modelId?: string;
  initialRepairHistory?: RepairHistoryEntry[];
  onRepairHistory?: (entry: RepairHistoryEntry) => void;
  admission?: AdmissionOptions;
}): Promise<SequentialExecutionResult> {
  if (!args.enabled) {
    return {
      mode: "single-agent",
      notice:
        "Decomposition is disabled, using the ordinary single-agent path. No workers started.",
      workersStarted: 0,
      records: [],
      repairHistory: [],
    };
  }
  const validation = validateDecompositionPlan(args.planInput, args.limits);
  if (!validation.ok) {
    return {
      mode: "single-agent",
      notice: `Decomposition plan invalid (${validation.errors.join("; ")}), falling back to the single-agent path. No workers started.`,
      workersStarted: 0,
      records: [],
      repairHistory: [],
    };
  }
  const executor = new SequentialPlanExecutor({
    plan: validation.plan,
    order: validation.order,
    runSubtask: args.runSubtask,
    limits: args.limits,
    onState: args.onState,
    modelId: args.modelId,
    initialRepairHistory: args.initialRepairHistory,
    onRepairHistory: args.onRepairHistory,
    admission: args.admission,
  });
  args.onExecutor?.(executor);
  const synthesis = await executor.run(args.parentSignal);
  return {
    mode: "decomposed",
    notice: args.admission
      ? `Dependency-aware read-only decomposition ${synthesis.status}: ${validation.order.join(", ")}.`
      : `Sequential read-only decomposition ${synthesis.status}: ${validation.order.join(", ")}.`,
    workersStarted: executor.workersStarted,
    records: executor.snapshotRecords(),
    repairHistory: executor
      .snapshotRecords()
      .flatMap((record) => record.repairHistory ?? []),
    synthesis,
    planHash: validation.planHash,
  };
}

export interface PhaseASubtaskModelAssignment {
  llm: ILLM;
  capacitySnapshot?: CapacitySnapshot;
  routing?: WorkerRoutingTrace;
  scheduling?: WorkerSchedulingState;
}

/**
 * Phase A adapter: one subtask per orchestrator run, so the plan
 * cap of 8 subtasks is not cut by the Phase A parallel worker cap,
 * and execution stays strictly sequential. Tools are filtered to
 * the subtask required read capabilities, which are a subset of the
 * Phase A allowlist enforced again inside the orchestrator.
 */
export function createPhaseASubtaskRunner(deps: {
  llm: ILLM;
  /** Resolved once per task before scheduler admission. */
  modelForSubtask?: (
    subtask: DecompositionSubtask,
  ) => PhaseASubtaskModelAssignment | undefined;
  executeTool: WorkerToolExecutor;
  verifyEvidenceFile?: (path: string) => Promise<number | undefined>;
  recordDir?: string;
  sessionId?: string;
  runId?: string;
  onWorkerSnapshot?: (worker: WorkerSnapshot) => void;
}): SubtaskRunner {
  return async ({ subtask, prompt, attempt, signal, onWorkerSnapshot }) => {
    const assignment = deps.modelForSubtask?.(subtask);
    const workerLlm = assignment?.llm ?? deps.llm;
    const tools: Tool[] = workerToolDefinitions().filter((tool) =>
      subtask.requiredReadCapabilities.includes(
        tool.function.name as (typeof subtask.requiredReadCapabilities)[number],
      ),
    );
    const orchestrator = new SubagentOrchestrator({
      llm: workerLlm,
      capacitySnapshot: assignment?.capacitySnapshot,
      tools,
      executeTool: deps.executeTool,
      toolAllowlist: subtask.requiredReadCapabilities,
      maxWorkers: 1,
      maxStepsPerWorker: Math.max(2, subtask.budget.toolCalls + 3),
      submitAfterToolSteps: Math.max(1, subtask.budget.toolCalls),
      runTimeoutMs: Math.max(1000, subtask.budget.timeSeconds * 1000),
      recordDir: deps.recordDir,
      attempt,
      runId: deps.runId,
      verifyEvidenceFile: deps.verifyEvidenceFile,
      onSnapshot: (snapshot) => {
        const worker = snapshot.workers[0];
        if (worker) {
          if (assignment?.routing) {
            worker.routing = assignment.routing;
          }
          if (assignment?.scheduling) {
            worker.scheduling = assignment.scheduling;
          }
          onWorkerSnapshot?.(worker);
          deps.onWorkerSnapshot?.(worker);
        }
      },
    });
    const unregister = registerOrchestrator(orchestrator);
    try {
      const snapshot = await orchestrator.startRun(
        [
          {
            workerId: subtask.id,
            title: subtask.objective.slice(0, 80),
            prompt,
          },
        ],
        { sessionId: deps.sessionId, parentSignal: signal },
      );
      const worker = snapshot.workers[0];
      return {
        result:
          worker.result ??
          emptyWorkerResult("failed", "Worker returned no result."),
        usage: {
          contextTokens: worker.contextTokens,
          toolCalls: worker.toolsCalled.filter(
            (name) => name !== "submit_result",
          ).length,
          tokens: worker.tokensUsed,
          wallMs: worker.elapsedMs,
        },
        worker,
      };
    } finally {
      unregister();
    }
  };
}
