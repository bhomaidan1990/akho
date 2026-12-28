import { ModelProvider } from "../types.js";

export const Azure: ModelProvider = {
  id: "azure",
  displayName: "Azure",
  provenance:
    "Bundled catalog maintained in this repository from Azure OpenAI model documentation; verify against Azure docs before updating.",
  defaultCapabilities: { tools: true, uploadImage: true },
  extraParameters: [],
  models: [
    {
      model: "gpt-4o",
      displayName: "GPT-4o",
      contextLength: 128_000,
      recommendedFor: ["chat"],
    },
    {
      model: "gpt-4o-mini",
      displayName: "GPT-4o Mini",
      contextLength: 128_000,
      recommendedFor: ["chat"],
    },
  ],
};
