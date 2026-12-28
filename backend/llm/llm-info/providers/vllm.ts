import { ModelProvider } from "../types.js";
import { OsLlms } from "./os.js";

export const Vllm: ModelProvider = {
  models: OsLlms,
  id: "vllm",
  displayName: "vLLM",
  provenance:
    "Bundled catalog maintained in this repository; served model capabilities come from server metadata or user override, not this catalog.",
};
