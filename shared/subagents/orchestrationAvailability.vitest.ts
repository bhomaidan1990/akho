import { describe, expect, it } from "vitest";

import { deriveOrchestrationAvailability } from "./orchestrationAvailability";

describe("deriveOrchestrationAvailability", () => {
  it("keeps all capabilities off by default and exposes the configured caps", () => {
    const availability = deriveOrchestrationAvailability();

    expect(availability.researchWorkers.active).toBe(false);
    expect(availability.writeWorkers.active).toBe(false);
    expect(availability.researchPlanDecomposition.active).toBe(false);
    expect(availability.writePlanDecomposition.active).toBe(false);
    expect(availability.parallelResearchPlanSubtasks.active).toBe(false);
    expect(availability.asynchronousResearchLaunch.active).toBe(false);
    expect(availability.runTrackingAndControl.active).toBe(false);
    expect(availability.parallelWriters.active).toBe(false);
    expect(availability.hostTestExecution.active).toBe(false);
    expect(availability.researchWorkerLimit).toBe(3);
    expect(availability.writerLimit).toBe(2);
  });

  it("allows write-only plan decomposition without pretending research plans are available", () => {
    const availability = deriveOrchestrationAvailability({
      enableSubagentsPhaseB: true,
      enableDecompositionPlanning: true,
    });

    expect(availability.writePlanDecomposition.active).toBe(true);
    expect(availability.researchPlanDecomposition.active).toBe(false);
    expect(availability.researchPlanDecomposition.status).toBe("requires");
    expect(availability.researchPlanDecomposition.explanation).toContain(
      "read-only research workers",
    );
  });

  it("makes parallel plan research depend on both decomposition and research workers", () => {
    const parallelWithoutDecomposition = deriveOrchestrationAvailability({
      enableSubagentsPhaseA: true,
      enableParallelReadOnlyWorkers: true,
    });
    expect(
      parallelWithoutDecomposition.parallelResearchPlanSubtasks.status,
    ).toBe("requires");
    expect(
      parallelWithoutDecomposition.parallelResearchPlanSubtasks.explanation,
    ).toContain("task decomposition");

    const parallelWithoutResearch = deriveOrchestrationAvailability({
      enableDecompositionPlanning: true,
      enableParallelReadOnlyWorkers: true,
    });
    expect(parallelWithoutResearch.parallelResearchPlanSubtasks.status).toBe(
      "requires",
    );
    expect(
      parallelWithoutResearch.parallelResearchPlanSubtasks.explanation,
    ).toContain("read-only research workers");

    const active = deriveOrchestrationAvailability({
      enableSubagentsPhaseA: true,
      enableDecompositionPlanning: true,
      enableParallelReadOnlyWorkers: true,
    });
    expect(active.parallelResearchPlanSubtasks.active).toBe(true);
  });

  it("keeps regular multi-task research distinct from the plan-parallel toggle", () => {
    const availability = deriveOrchestrationAvailability({
      enableSubagentsPhaseA: true,
      enableParallelReadOnlyWorkers: false,
    });
    expect(availability.researchBatchWorkers.active).toBe(true);
    expect(availability.parallelResearchPlanSubtasks.active).toBe(false);
    expect(availability.researchBatchWorkers.explanation).toContain(
      "even when parallel research-plan subtasks are off",
    );
  });

  it("models async research launch separately from run tracking", () => {
    const phaseCOnly = deriveOrchestrationAvailability({
      enableSubagentsPhaseC: true,
    });
    expect(phaseCOnly.asynchronousResearchLaunch.status).toBe("requires");
    expect(phaseCOnly.runTrackingAndControl.status).toBe("requires");

    const writeOnlyAsync = deriveOrchestrationAvailability({
      enableSubagentsPhaseB: true,
      enableSubagentsPhaseC: true,
    });
    expect(writeOnlyAsync.asynchronousResearchLaunch.active).toBe(false);
    expect(writeOnlyAsync.runTrackingAndControl.active).toBe(true);
    expect(writeOnlyAsync.parallelWriters.active).toBe(true);
  });

  it("enables asynchronous research only with both research workers and async launch", () => {
    const availability = deriveOrchestrationAvailability({
      enableSubagentsPhaseA: true,
      enableSubagentsPhaseC: true,
    });
    expect(availability.asynchronousResearchLaunch.active).toBe(true);
    expect(availability.runTrackingAndControl.active).toBe(true);
    expect(availability.parallelWriters.active).toBe(false);
    expect(availability.parallelWriters.status).toBe("requires");
  });

  it("treats test execution as configured but inert until write workers are on", () => {
    const availability = deriveOrchestrationAvailability({
      enableSubagentsPhaseBTestExecution: true,
    });
    expect(availability.hostTestExecution.active).toBe(false);
    expect(availability.hostTestExecution.status).toBe("requires");
    expect(availability.hostTestExecution.explanation).toContain(
      "inactive until isolated write workers are enabled",
    );

    const enabled = deriveOrchestrationAvailability({
      enableSubagentsPhaseB: true,
      enableSubagentsPhaseBTestExecution: true,
    });
    expect(enabled.hostTestExecution.active).toBe(true);
    expect(enabled.hostTestExecution.explanation).toContain(
      "not an OS sandbox",
    );
  });

  it("shows a serial writer configuration when the writer cap is one", () => {
    const availability = deriveOrchestrationAvailability({
      enableSubagentsPhaseB: true,
      enableSubagentsPhaseC: true,
      subagentsMaxWriters: 1,
      subagentsMaxWorkers: 2,
    });
    expect(availability.parallelWriters.active).toBe(true);
    expect(availability.parallelWriters.status).toBe("serial");
    expect(availability.writerLimit).toBe(1);
    expect(availability.researchWorkerLimit).toBe(2);
  });

  it("keeps every capability state aligned with the full feature-flag matrix", () => {
    const keys = [
      "enableSubagentsPhaseA",
      "enableSubagentsPhaseB",
      "enableDecompositionPlanning",
      "enableParallelReadOnlyWorkers",
      "enableSubagentsPhaseC",
      "enableSubagentsPhaseBTestExecution",
    ] as const;

    for (let mask = 0; mask < 2 ** keys.length; mask++) {
      const flags = Object.fromEntries(
        keys.map((key, index) => [key, (mask & (1 << index)) !== 0]),
      ) as NonNullable<Parameters<typeof deriveOrchestrationAvailability>[0]>;
      const research = flags.enableSubagentsPhaseA;
      const writes = flags.enableSubagentsPhaseB;
      const decomposition = flags.enableDecompositionPlanning;
      const parallel = flags.enableParallelReadOnlyWorkers;
      const asyncRuns = flags.enableSubagentsPhaseC;
      const hostTests = flags.enableSubagentsPhaseBTestExecution;
      const actual = deriveOrchestrationAvailability(flags);

      expect(actual.researchWorkers.active).toBe(research);
      expect(actual.writeWorkers.active).toBe(writes);
      expect(actual.researchBatchWorkers.active).toBe(research);
      expect(actual.researchPlanDecomposition.active).toBe(
        decomposition && research,
      );
      expect(actual.writePlanDecomposition.active).toBe(
        decomposition && writes,
      );
      expect(actual.parallelResearchPlanSubtasks.active).toBe(
        parallel && decomposition && research,
      );
      expect(actual.asynchronousResearchLaunch.active).toBe(
        asyncRuns && research,
      );
      expect(actual.runTrackingAndControl.active).toBe(
        asyncRuns && (research || writes),
      );
      expect(actual.parallelWriters.active).toBe(asyncRuns && writes);
      expect(actual.hostTestExecution.active).toBe(hostTests && writes);

      expect(actual.parallelResearchPlanSubtasks.status).toBe(
        !decomposition || !research
          ? "requires"
          : parallel
            ? "enabled"
            : "serial",
      );
      expect(actual.researchPlanDecomposition.status).toBe(
        !decomposition ? "disabled" : research ? "enabled" : "requires",
      );
      expect(actual.writePlanDecomposition.status).toBe(
        !decomposition ? "disabled" : writes ? "enabled" : "requires",
      );
      expect(actual.asynchronousResearchLaunch.status).toBe(
        !asyncRuns ? "disabled" : research ? "enabled" : "requires",
      );
      expect(actual.runTrackingAndControl.status).toBe(
        !asyncRuns ? "disabled" : research || writes ? "enabled" : "requires",
      );
      expect(actual.hostTestExecution.status).toBe(
        !hostTests ? "disabled" : writes ? "enabled" : "requires",
      );

      for (const state of [
        actual.researchWorkers,
        actual.writeWorkers,
        actual.researchPlanDecomposition,
        actual.writePlanDecomposition,
        actual.parallelResearchPlanSubtasks,
        actual.researchBatchWorkers,
        actual.asynchronousResearchLaunch,
        actual.runTrackingAndControl,
        actual.parallelWriters,
        actual.hostTestExecution,
      ]) {
        expect(state.explanation.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it("clamps configured caps to their backend limits", () => {
    const availability = deriveOrchestrationAvailability({
      subagentsMaxWorkers: 100,
      subagentsMaxWriters: 100,
    });
    expect(availability.researchWorkerLimit).toBe(3);
    expect(availability.writerLimit).toBe(3);
  });
});
