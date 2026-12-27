import { clampMaxWriters, clampMaxWorkers } from "./workerResult";

/** Only configuration that is authoritative for orchestration gates. */
export interface OrchestrationFeatureFlags {
  enableSubagentsPhaseA?: boolean;
  enableDecompositionPlanning?: boolean;
  enableParallelReadOnlyWorkers?: boolean;
  enableSubagentsPhaseB?: boolean;
  enableSubagentsPhaseBTestExecution?: boolean;
  enableSubagentsPhaseC?: boolean;
  subagentsMaxWorkers?: number;
  subagentsMaxWriters?: number;
}

export type OrchestrationCapabilityStatus =
  "enabled" | "disabled" | "requires" | "serial";

export interface OrchestrationCapabilityState {
  /** Whether the corresponding backend operation may be invoked. */
  active: boolean;
  status: OrchestrationCapabilityStatus;
  /** User-facing prerequisite or effect, also safe to surface on failure. */
  explanation: string;
}

export interface OrchestrationAvailability {
  researchWorkers: OrchestrationCapabilityState;
  writeWorkers: OrchestrationCapabilityState;
  researchPlanDecomposition: OrchestrationCapabilityState;
  writePlanDecomposition: OrchestrationCapabilityState;
  parallelResearchPlanSubtasks: OrchestrationCapabilityState;
  researchBatchWorkers: OrchestrationCapabilityState;
  asynchronousResearchLaunch: OrchestrationCapabilityState;
  runTrackingAndControl: OrchestrationCapabilityState;
  parallelWriters: OrchestrationCapabilityState;
  hostTestExecution: OrchestrationCapabilityState;
  researchWorkerLimit: number;
  writerLimit: number;
}

const enabled = (explanation: string): OrchestrationCapabilityState => ({
  active: true,
  status: "enabled",
  explanation,
});

const disabled = (explanation: string): OrchestrationCapabilityState => ({
  active: false,
  status: "disabled",
  explanation,
});

const requires = (explanation: string): OrchestrationCapabilityState => ({
  active: false,
  status: "requires",
  explanation,
});

const serial = (explanation: string): OrchestrationCapabilityState => ({
  active: true,
  status: "serial",
  explanation,
});

const serialFallback = (
  explanation: string,
): OrchestrationCapabilityState => ({
  active: false,
  status: "serial",
  explanation,
});

/**
 * Canonical orchestration feature matrix. Settings rendering and backend
 * dispatch gates use this same derivation so displayed availability cannot
 * drift from the prerequisites enforced before a worker starts.
 *
 * Capacity is deliberately not inferred here. Dispatchers use the trusted
 * model-host capacity snapshot for effective lanes; this module describes
 * feature-flag prerequisites and configured per-run caps only.
 */
export function deriveOrchestrationAvailability(
  flags: OrchestrationFeatureFlags = {},
): OrchestrationAvailability {
  const researchEnabled = flags.enableSubagentsPhaseA === true;
  const writeEnabled = flags.enableSubagentsPhaseB === true;
  const decompositionEnabled = flags.enableDecompositionPlanning === true;
  const parallelPlanResearchEnabled =
    flags.enableParallelReadOnlyWorkers === true;
  const asyncEnabled = flags.enableSubagentsPhaseC === true;
  const hostTestsEnabled = flags.enableSubagentsPhaseBTestExecution === true;
  const researchWorkerLimit = clampMaxWorkers(flags.subagentsMaxWorkers);
  const writerLimit = clampMaxWriters(flags.subagentsMaxWriters);

  const researchWorkers = researchEnabled
    ? enabled(
        `Multi-task research batches can use up to ${researchWorkerLimit} workers, subject to trusted model-host capacity.`,
      )
    : disabled(
        "Read-only research workers are off. Enable “Enable read-only research workers” in Settings > Experimental. No research workers can start.",
      );

  const writeWorkers = writeEnabled
    ? enabled(
        `Isolated write workers are enabled, with a configured cap of up to ${writerLimit} writers per batch. Actual concurrency is limited by trusted model-host capacity.`,
      )
    : disabled(
        "Isolated write workers are off. Enable “Enable isolated write workers” in Settings > Experimental. No write worker can start.",
      );

  const researchPlanDecomposition = !decompositionEnabled
    ? disabled(
        "Task decomposition is off (disabled). Research plans use the single-agent fallback and start no workers.",
      )
    : !researchEnabled
      ? requires(
          "Research-plan decomposition requires read-only research workers. Enable “Enable read-only research workers” in Settings > Experimental.",
        )
      : enabled(
          "Validated research plans can run through read-only workers with dependency and budget checks.",
        );

  const writePlanDecomposition = !decompositionEnabled
    ? disabled(
        "Task decomposition is off (disabled). Write plans are blocked before any worker starts.",
      )
    : !writeEnabled
      ? requires(
          "Write-plan decomposition requires isolated write workers. Enable “Enable isolated write workers” in Settings > Experimental.",
        )
      : enabled(
          "Validated write plans can use isolated worktrees and the existing human Apply/Reject gate.",
        );

  const parallelResearchPlanSubtasks = !decompositionEnabled
    ? requires(
        "Parallel research-plan subtasks require “Enable task decomposition”. No decomposed research worker starts until that prerequisite is enabled.",
      )
    : !researchEnabled
      ? requires(
          "Parallel research-plan subtasks require “Enable read-only research workers”. No research worker starts until that prerequisite is enabled.",
        )
      : !parallelPlanResearchEnabled
        ? serialFallback(
            "Parallel research-plan subtasks are off; eligible independent subtasks still run serially. Regular multi-task research batches use a separate setting.",
          )
        : enabled(
            `Independent ready subtasks in validated research plans may run concurrently, up to ${researchWorkerLimit} workers and trusted host capacity. Regular multi-task research batches are a separate path.`,
          );

  const researchBatchWorkers = researchEnabled
    ? enabled(
        `Regular multi-task research batches can use up to ${researchWorkerLimit} workers, even when parallel research-plan subtasks are off. Trusted host capacity still applies.`,
      )
    : disabled(
        `Regular multi-task research batches cannot start because read-only research workers are off. Enable “Enable read-only research workers” in Settings > Experimental. The configured cap is ${researchWorkerLimit} workers once enabled.`,
      );

  const asynchronousResearchLaunch = !asyncEnabled
    ? disabled(
        "Asynchronous research launch is off. Research calls wait for workers to finish before returning.",
      )
    : !researchEnabled
      ? requires(
          "Asynchronous research launch requires read-only research workers.",
        )
      : enabled(
          "Regular multi-task research calls can return a run reference while workers continue independently.",
        );

  const runTrackingAndControl = !asyncEnabled
    ? disabled(
        "Run inspection, cancellation, and retry controls are off. Enable “Enable async research, run tracking, and parallel writers” in Settings > Experimental.",
      )
    : !researchEnabled && !writeEnabled
      ? requires(
          "Run tracking requires read-only research workers or isolated write workers.",
        )
      : enabled(
          "The delegate_status tool can inspect runs and, with normal user permission, cancel or retry eligible workers.",
        );

  const parallelWriters = !asyncEnabled
    ? disabled(
        "Parallel writing is off; writes remain single-worker. Enable “Enable async research, run tracking, and parallel writers” to activate parallel write scheduling.",
      )
    : !writeEnabled
      ? requires(
          "Parallel writing requires isolated write workers. Enable “Enable isolated write workers” in Settings > Experimental.",
        )
      : writerLimit === 1
        ? serial(
            "Parallel writing is enabled but the configured writer cap is 1, so each batch remains serial. Trusted host capacity can lower the effective cap further.",
          )
        : enabled(
            `Up to ${writerLimit} writers may run in one batch; trusted model-host capacity can reduce the effective lane count. Diffs still require human Apply or Reject.`,
          );

  const hostTestExecution = !hostTestsEnabled
    ? disabled(
        "Write workers cannot run repository tests with host permissions. Their test-execution tool remains blocked.",
      )
    : !writeEnabled
      ? requires(
          "Host test execution is configured but inactive until isolated write workers are enabled.",
        )
      : enabled(
          "Write workers may run repository tests with your user permissions. This is not an OS sandbox; enable only for repositories you trust.",
        );

  return {
    researchWorkers,
    writeWorkers,
    researchPlanDecomposition,
    writePlanDecomposition,
    parallelResearchPlanSubtasks,
    researchBatchWorkers,
    asynchronousResearchLaunch,
    runTrackingAndControl,
    parallelWriters,
    hostTestExecution,
    researchWorkerLimit,
    writerLimit,
  };
}
