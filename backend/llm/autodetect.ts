import { ChatMessage, ModelCapability, TemplateType } from "../index.js";

import {
  anthropicTemplateMessages,
  chatmlTemplateMessages,
  codeLlama70bTemplateMessages,
  codestralTemplateMessages,
  deepseekTemplateMessages,
  gemmaTemplateMessage,
  graniteTemplateMessages,
  llama2TemplateMessages,
  llama3TemplateMessages,
  llavaTemplateMessages,
  neuralChatTemplateMessages,
  openchatTemplateMessages,
  phi2TemplateMessages,
  phindTemplateMessages,
  templateAlpacaMessages,
  xWinCoderTemplateMessages,
  zephyrTemplateMessages,
} from "./templates/chat.js";
import {
  claudeEditPrompt,
  codeLlama70bEditPrompt,
  gptEditPrompt,
  osModelsEditPrompt,
  simplifiedEditPrompt,
} from "./templates/edit.js";

const PROVIDER_HANDLES_TEMPLATING: string[] = [
  "lmstudio",
  "lemonade",
  "openai",
  "nvidia",
  "ollama",
  "together",
  "novita",
  "msty",
  "anthropic",
  "bedrock",
  "cohere",
  "sagemaker",
  "mistral",
  "mimo",
  "sambanova",
  "vertexai",
  "watsonx",
  "nebius",
  "relace",
  "openrouter",
  "clawrouter",
  "deepseek",
  "xAI",
  "minimax",
  "groq",
  "gemini",
  "docker",
  "nous",
  "zAI",
  "tensorix",
  "azure",
  "cerebras",
  "cometapi",
  "deepinfra",
  "fireworks",
  "function-network",
  "inception",
  "kindo",
  "llamastack",
  "moonshot",
  "ncompass",
  "ovhcloud",
  "scaleway",
  "siliconflow",
  "text-gen-webui",
  "venice",
  "vllm",
  "voyage",
  // TODO add these, change to inverted logic so only the ones that need templating are hardcoded
  // Asksage.ts
  // Azure.ts
  // BedrockImport.ts
  // Cerebras.ts
  // Cloudflare.ts
  // CometAPI.ts
  // DeepInfra.ts
  // Fireworks.ts
  // Flowise.ts
  // FunctionNetwork.ts
  // HuggingFaceInferenceAPI.ts
  // HuggingFaceTEI.ts
  // HuggingFaceTGI.ts
  // Inception.ts
  // Kindo.ts
  // LlamaCpp.ts
  // LlamaStack.ts
  // Llamafile.ts
  // Mock.ts
  // Moonshot.ts
  // NCompass.ts
  // OVHcloud.ts
  // Replicate.ts
  // Scaleway.ts
  // SiliconFlow.ts
  // TARS.ts
  // Test.ts
  // TextGenWebUI.ts
  // TransformersJsEmbeddingsProvider.ts
  // Venice.ts
  // Vllm.ts
  // Voyage.ts
  // etc
];

const PARALLEL_PROVIDERS: string[] = [
  "openai",
  "anthropic",
  "bedrock",
  "cohere",
  "sagemaker",
  "deepinfra",
  "gemini",
  "huggingface-inference-api",
  "huggingface-tgi",
  "mistral",
  "moonshot",
  "replicate",
  "together",
  "novita",
  "sambanova",
  "ovhcloud",
  "nebius",
  "vertexai",
  "function-network",
  "scaleway",
  "minimax",
  "tensorix",
  "azure",
  "cerebras",
  "cometapi",
  "deepinfra",
  "fireworks",
  "function-network",
  "inception",
  "kindo",
  "llamastack",
  "moonshot",
  "ncompass",
  "ovhcloud",
  "scaleway",
  "siliconflow",
  "text-gen-webui",
  "venice",
  "vllm",
  "voyage",
];

function llmCanGenerateInParallel(provider: string): boolean {
  return PARALLEL_PROVIDERS.includes(provider);
}

/**
 * Next-edit support is capability metadata only: user override, then
 * server metadata, then catalog metadata, merged into capabilities
 * before this call. Unknown fails closed; a familiar model name or
 * title grants nothing.
 */
function modelSupportsNextEdit(
  capabilities: ModelCapability | undefined,
): boolean {
  return capabilities?.nextEdit ?? false;
}

/**
 * Resolve a chat template from explicit metadata only. The caller
 * passes the user override first and the catalog template second.
 * There is no name-based fallback: unknown returns undefined and the
 * provider templating path or the generic template applies.
 */
function resolveTemplateType(
  userTemplate: TemplateType | undefined,
  catalogTemplate: TemplateType | undefined,
): TemplateType | undefined {
  return userTemplate ?? catalogTemplate;
}

function templateFunctionForType(templateType: TemplateType) {
  const mapping: Record<TemplateType, null | ((msg: ChatMessage[]) => string)> =
    {
      llama2: llama2TemplateMessages,
      alpaca: templateAlpacaMessages,
      phi2: phi2TemplateMessages,
      phind: phindTemplateMessages,
      zephyr: zephyrTemplateMessages,
      anthropic: anthropicTemplateMessages,
      chatml: chatmlTemplateMessages,
      deepseek: deepseekTemplateMessages,
      openchat: openchatTemplateMessages,
      "xwin-coder": xWinCoderTemplateMessages,
      "neural-chat": neuralChatTemplateMessages,
      llava: llavaTemplateMessages,
      "codellama-70b": codeLlama70bTemplateMessages,
      gemma: gemmaTemplateMessage,
      granite: graniteTemplateMessages,
      llama3: llama3TemplateMessages,
      codestral: codestralTemplateMessages,
      none: null,
    };
  return mapping[templateType];
}

function autodetectTemplateFunction(
  provider: string,
  explicitTemplate: TemplateType | undefined = undefined,
) {
  if (explicitTemplate !== undefined) {
    return templateFunctionForType(explicitTemplate);
  }
  if (PROVIDER_HANDLES_TEMPLATING.includes(provider)) {
    return null;
  }
  // Generic fallback for providers that need client-side templating
  // and carry no template metadata. Not keyed by model name.
  return chatmlTemplateMessages;
}

const USES_OS_MODELS_EDIT_PROMPT: TemplateType[] = [
  "alpaca",
  "chatml",
  "deepseek",
  "gemma",
  "llama2",
  "llava",
  "neural-chat",
  "openchat",
  "phi2",
  "phind",
  "xwin-coder",
  "zephyr",
  "llama3",
];

function autodetectPromptTemplates(
  explicitTemplate: TemplateType | undefined = undefined,
) {
  const templates: Record<string, any> = {};
  let editTemplate = null;

  if (
    explicitTemplate &&
    USES_OS_MODELS_EDIT_PROMPT.includes(explicitTemplate)
  ) {
    editTemplate = osModelsEditPrompt;
  } else if (explicitTemplate === "phi2") {
    editTemplate = simplifiedEditPrompt;
  } else if (explicitTemplate === "anthropic") {
    editTemplate = claudeEditPrompt;
  } else if (explicitTemplate === "codellama-70b") {
    editTemplate = codeLlama70bEditPrompt;
  } else if (explicitTemplate === "none") {
    editTemplate = null;
  } else if (explicitTemplate) {
    editTemplate = gptEditPrompt;
  } else {
    // Generic edit prompt when no template metadata is known.
    editTemplate = osModelsEditPrompt;
  }

  if (editTemplate !== null) {
    templates.edit = editTemplate;
  }
  return templates;
}

export {
  autodetectPromptTemplates,
  autodetectTemplateFunction,
  llmCanGenerateInParallel,
  modelSupportsNextEdit,
  resolveTemplateType,
};
export {
  modelSupportsImages,
  modelSupportsReasoning,
} from "@continuedev/shared/llm/modelCapabilities";
