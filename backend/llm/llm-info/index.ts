import { Anthropic } from "./providers/anthropic.js";
import { Azure } from "./providers/azure.js";
import { Bedrock } from "./providers/bedrock.js";
import { Cohere } from "./providers/cohere.js";
import { CometAPI } from "./providers/cometapi.js";
import { Gemini } from "./providers/gemini.js";
import { Inception } from "./providers/inception.js";
import { MiniMax } from "./providers/minimax.js";
import { Mistral } from "./providers/mistral.js";
import { Ollama } from "./providers/ollama.js";
import { OpenAi } from "./providers/openai.js";
import { Vllm } from "./providers/vllm.js";
import { Voyage } from "./providers/voyage.js";
import { xAI } from "./providers/xAI.js";
import { zAI } from "./providers/zai.js";
import { LlmInfoWithProvider, ModelProvider, UseCase } from "./types.js";

export const allModelProviders: ModelProvider[] = [
  OpenAi,
  Gemini,
  Anthropic,
  Mistral,
  Voyage,
  Azure,
  Ollama,
  Vllm,
  Bedrock,
  Cohere,
  CometAPI,
  Inception,
  MiniMax,
  xAI,
  zAI,
];

export const allLlms: LlmInfoWithProvider[] = allModelProviders.flatMap(
  (provider) =>
    provider.models.map((model) => ({
      ...model,
      provider: provider.id,
      provenance: provider.provenance,
      defaultCapabilities: provider.defaultCapabilities,
    })),
);

function matchInProvider(
  provider: ModelProvider,
  model: string,
): LlmInfoWithProvider | undefined {
  const exact = provider.models.find((llm) => llm.model === model);
  const info = exact ?? provider.models.find((llm) => llm.regex?.test(model));
  if (!info) {
    return undefined;
  }
  return {
    ...info,
    provider: provider.id,
    provenance: provider.provenance,
    defaultCapabilities: provider.defaultCapabilities,
  };
}

export function findLlmInfo(
  model: string,
  preferProviderId?: string,
): LlmInfoWithProvider | undefined {
  if (preferProviderId) {
    const provider = allModelProviders.find((p) => p.id === preferProviderId);
    const info = provider && matchInProvider(provider, model);
    if (info) {
      return info;
    }
  }
  for (const provider of allModelProviders) {
    if (provider.models.some((llm) => llm.model === model)) {
      return matchInProvider(provider, model);
    }
  }
  for (const provider of allModelProviders) {
    const info = matchInProvider(provider, model);
    if (info) {
      return info;
    }
  }
  return undefined;
}

export function getAllRecommendedFor(useCase: UseCase): LlmInfoWithProvider[] {
  return allLlms.filter((llm) => llm.recommendedFor?.includes(useCase));
}
