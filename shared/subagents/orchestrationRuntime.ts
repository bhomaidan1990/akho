import type { CapacitySnapshot } from "./capacityTelemetry";
import type { ModelOrigin } from "../llm/modelRouter";

/** Runtime capacity as resolved by the backend dispatch adapters. */
export interface OrchestrationResourceRuntime {
  configuredLimit: number;
  effectiveConcurrency: number;
  capacity: CapacitySnapshot;
  explanation: string;
}

export interface OrchestrationRuntimeState {
  selectedModel: {
    title: string;
    origin: ModelOrigin;
  } | null;
  research: OrchestrationResourceRuntime | null;
  writes: OrchestrationResourceRuntime | null;
  unavailableReason?: string;
}
