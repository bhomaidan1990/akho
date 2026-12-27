import type { OrchestrationRuntimeState } from "@continuedev/shared/subagents/orchestrationRuntime";
import { deriveOrchestrationAvailability } from "@continuedev/shared/subagents/orchestrationAvailability";

import type { ContinueConfig, ILLM } from "../index";
import { capacitySnapshotForModel } from "../config/capacityTelemetry";
import { modelOrigin } from "../config/chatModelRouting";
import { providerConcurrency } from "./orchestrator";

/**
 * Resolve the same per-resource snapshots and concurrency limits used by
 * research dispatch and Phase C write scheduling. Configured worker counts
 * are upper bounds, never evidence of model-host capacity.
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

  const researchConcurrency = providerConcurrency(
    model,
    availability.researchWorkerLimit,
    researchCapacity,
  );
  const writerConcurrency = providerConcurrency(
    model,
    availability.writerLimit,
    writeCapacity,
  );

  return {
    selectedModel: {
      title: model.title,
      origin: modelOrigin(model),
    },
    research: {
      configuredLimit: availability.researchWorkerLimit,
      effectiveConcurrency: researchConcurrency,
      capacity: researchCapacity,
      explanation:
        `Effective research concurrency: ${researchConcurrency} of ${availability.researchWorkerLimit}. ${researchCapacity.explanation}`,
    },
    writes: {
      configuredLimit: availability.writerLimit,
      effectiveConcurrency: writerConcurrency,
      capacity: writeCapacity,
      explanation:
        `Effective write concurrency: ${writerConcurrency} of ${availability.writerLimit}. ${writeCapacity.explanation}`,
    },
  };
}
