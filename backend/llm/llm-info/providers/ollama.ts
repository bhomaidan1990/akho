import { ModelProvider } from "../types.js";
import { OsLlms } from "./os.js";

export const Ollama: ModelProvider = {
  models: OsLlms,
  id: "ollama",
  displayName: "Ollama",
  provenance:
    "Bundled catalog maintained in this repository; local model capabilities come from server metadata at runtime, not this catalog.",
};
