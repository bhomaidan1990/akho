import type { ModelCapability, ModelDescription } from "..";

const PROVIDER_SUPPORTS_IMAGES: string[] = [
  "openai",
  "ollama",
  "lemonade",
  "cohere",
  "gemini",
  "msty",
  "anthropic",
  "bedrock",
  "sagemaker",
  "openrouter",
  "clawrouter",
  "venice",
  "sambanova",
  "vertexai",
  "azure",
  "scaleway",
  "nebius",
  "ovhcloud",
  "watsonx",
  "zAI",
  "tensorix",
];

const MODEL_SUPPORTS_IMAGES: RegExp[] = [
  /llava/,
  /gpt-4-turbo/,
  /gpt-4o/,
  /gpt-4o-mini/,
  /claude-3/,
  /gemini-ultra/,
  /gemini-1\.5-pro/,
  /gemini-1\.5-flash/,
  /sonnet/,
  /opus/,
  /haiku/,
  /pixtral/,
  /llama-?3\.2/,
  /llama-?4/, // might use something like /llama-?(?:[4-9](?:\.\d+)?|\d{2,}(?:\.\d+)?)/ for forward compat, if needed
  /\bgemma-?[34](?!n)/, // gemma3/gemma4 support vision, but gemma3n doesn't!
  /\b(pali|med)gemma/,
  /qwen(.*)vl/,
  /[-_.]vl\b/, // lfm3-vl, *-vl vision-language models
  /\bvl[-_.]/,
  /mistral-small/,
  /mistral-medium/,
];

export type ModelVisionSupport = "vision" | "no-vision" | "unknown";

export const VISION_LIMITATION_MESSAGE =
  "This model cannot see images. Photo, screenshot, and image tools are disabled. Switch to a vision model to use them.";

export const VISION_UNKNOWN_MESSAGE =
  "Vision support is unknown for this model, so photo, screenshot, and image tools are disabled. Switch to a vision model, or add image_input to this model capabilities in config if it supports images.";

export function visionLimitationMessage(support: ModelVisionSupport): string {
  return support === "unknown"
    ? VISION_UNKNOWN_MESSAGE
    : VISION_LIMITATION_MESSAGE;
}

export function modelVisionSupport(
  provider: string,
  model: string,
  title: string | undefined,
  capabilities: ModelCapability | undefined,
): ModelVisionSupport {
  if (capabilities?.uploadImage !== undefined) {
    return capabilities.uploadImage ? "vision" : "no-vision";
  }
  // Ollama vision is probed via /api/show and stored in capabilities.
  // A "-vl"/"vision" name alone proves nothing about the installed
  // model's projector. Missing capability is unknown, not proof of
  // vision, so image features stay disabled until config or the
  // provider probe resolves it.
  if (provider === "ollama") {
    return "unknown";
  }
  if (!PROVIDER_SUPPORTS_IMAGES.includes(provider)) {
    return "unknown";
  }

  const lowerModel = (model ?? "").toLowerCase();
  const lowerTitle = title?.toLowerCase() ?? "";

  if (
    lowerModel.includes("vision") ||
    lowerTitle.includes("vision") ||
    MODEL_SUPPORTS_IMAGES.some(
      (modelrx) => modelrx.test(lowerModel) || modelrx.test(lowerTitle),
    )
  ) {
    return "vision";
  }

  return "unknown";
}

export function modelSupportsImages(
  provider: string,
  model: string,
  title: string | undefined,
  capabilities: ModelCapability | undefined,
): boolean {
  return modelVisionSupport(provider, model, title, capabilities) === "vision";
}

export function modelSupportsReasoning(
  model: ModelDescription | null | undefined,
): boolean {
  if (!model) {
    return false;
  }
  if (model.completionOptions?.reasoning !== undefined) {
    // Reasoning support is forced at the config level. Model might not necessarily support it though!
    return model.completionOptions.reasoning;
  }
  if (model.capabilities?.reasoning !== undefined) {
    return model.capabilities.reasoning;
  }
  // Seems our current way of disabling reasoning is not working for grok code so results in useless lightbulb
  // if (model.model.includes("grok-code")) {
  //   return true;
  // }
  // do not turn reasoning on by default for claude 3 models
  if (
    model.model.includes("claude") &&
    !model.model.includes("-3-") &&
    !model.model.includes("-3.5-")
  ) {
    return true;
  }
  if (model.model.includes("command-a-reasoning")) {
    return true;
  }
  if (model.model.includes("deepseek-r")) {
    return true;
  }
  // o-series reasoning models
  if (/^o[134]/.test(model.model)) {
    return true;
  }
  if (model.model.includes("codex")) {
    return true;
  }
  if (model.model.includes("magistral")) {
    return true;
  }
  if (model.model.includes("grok-4")) {
    return true;
  }

  return false;
}
