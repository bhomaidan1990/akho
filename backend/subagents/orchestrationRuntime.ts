import type { OrchestrationRuntimeState } from "@continuedev/shared/subagents/orchestrationRuntime";
import { deriveOrchestrationAvailability } from "@continuedev/shared/subagents/orchestrationAvailability";

import type { ContinueConfig, ILLM } from "../index";
import { capacitySnapshotForModel } from "../config/capacityTelemetry";
import { modelOrigin } from "../config/chatModelRouting";
import { providerConcurrency } from "./orchestrator";

/**
 * Resolve the same resource snapshots and concurrency policy used by the
 * dispatchers. Preserve the existing adapter semantics: research dispatch
 * supplies subagentsMaxWorkers as its configured capacity ceiling, while
 * Phase C writes require workerCapacity.providerConcurrencyLimit (or a
 * measured local override). No separate UI-only capacity heuristic is used.
 */
export function buildOrchestrationRuntimeState(
  config: ContinueConfig | undefined,
): OrchestrationRuntimeState {
  if (!config) {
    return {
      selectedModel: null,
      research: null,
      writes: null,
      unavailableReason:
        "Continue configuration is unavailable; effective model capacity cannot be inspected.",
    };
  }

  const model: ILLM | undefined = config.selectedModelByRole.chat ?? undefined;
  if (!model) {
    return {
      selectedModel: null,
      research: null,
      writes: null,
      unavailableReason:
        "No chat model is selected. Select a chat model to inspect its execution capacity.",
    };
  }

  const availability = deriveOrchestrationAvailability(
    config.experimental ?? {},
  );
  const researchCapacity = capacitySnapshotForModel(model, config, {
    explicitMaxWorkers: config.experimental?.subagentsMaxWorkers,
  });
  const writeCapacity = capacitySnapshotForModel(model, config);

  const researchConcurrency = availability.researchWorkers.active
    ? providerConcurrency(
        model,
        availability.researchWorkerLimit,
        researchCapacity,
      )
    : 0;
  const writerConcurrency = !availability.writeWorkers.active
    ? 0
    : availability.parallelWriters.active
      ? providerConcurrency(model, availability.writerLimit, writeCapacity)
      : 1;

  const researchExplanation = availability.researchWorkers.active
    ? `Effective research concurrency: ${researchConcurrency} of ${availability.researchWorkerLimit}. ${researchCapacity.explanation}`
    : `Effective research concurrency: 0 of ${availability.researchWorkerLimit}. ${availability.researchWorkers.explanation} ${researchCapacity.explanation}`;
  const writeExplanation = !availability.writeWorkers.active
    ? `Effective write concurrency: 0 of ${availability.writerLimit}. ${availability.writeWorkers.explanation} ${writeCapacity.explanation}`
    : !availability.parallelWriters.active
      ? `Effective write concurrency: 1 of ${availability.writerLimit}. ${availability.parallelWriters.explanation} ${writeCapacity.explanation}`
      : `Effective write concurrency: ${writerConcurrency} of ${availability.writerLimit}. ${writeCapacity.explanation}`;

  return {
    selectedModel: {
      title: model.title ?? model.model,
      origin: modelOrigin(model) ?? "unknown",
    },
    research: {
      configuredLimit: availability.researchWorkerLimit,
      effectiveConcurrency: researchConcurrency,
      capacity: researchCapacity,
      explanation: researchExplanation,
    },
    writes: {
      configuredLimit: availability.writerLimit,
      effectiveConcurrency: writerConcurrency,
      capacity: writeCapacity,
      explanation: writeExplanation,
    },
  };
}
