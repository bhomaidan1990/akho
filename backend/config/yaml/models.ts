import { mergeConfigYamlRequestOptions, ModelConfig } from "../yaml-schema";

import { ContinueConfig, ILLMLogger, LLMOptions } from "../..";
import { BaseLLM } from "../../llm";
import { LLMClasses } from "../../llm/llms";

const AUTODETECT = "AUTODETECT";

const ENV_STRING_KEYS = [
  "apiType",
  "apiVersion",
  "deployment",
  "deploymentId",
  "projectId",
  "region",
  "profile",
  "accessKeyId",
  "secretAccessKey",
  "modelArn",
  "aiGatewaySlug",
  "accountId",
] as const;

function applyEnvOptions(
  options: LLMOptions,
  env: Record<string, string | boolean | number>,
): void {
  if (
    "useLegacyCompletionsEndpoint" in env &&
    typeof env.useLegacyCompletionsEndpoint === "boolean"
  ) {
    options.useLegacyCompletionsEndpoint = env.useLegacyCompletionsEndpoint;
  }
  for (const key of ENV_STRING_KEYS) {
    if (key in env && typeof env[key] === "string") {
      (options as any)[key] = env[key];
    }
  }
}

function getModelClass(
  model: ModelConfig,
): (typeof LLMClasses)[number] | undefined {
  return LLMClasses.find((llm) => llm.providerName === model.provider);
}

async function modelConfigToBaseLLM({
  model,
  uniqueId,
  llmLogger,
  config,
  isFromAutoDetect,
  detectedContextLength,
}: {
  model: ModelConfig;
  uniqueId: string;
  llmLogger: ILLMLogger;
  config: ContinueConfig;
  isFromAutoDetect?: boolean;
  detectedContextLength?: number;
}): Promise<BaseLLM | undefined> {
  const cls = getModelClass(model);

  if (!cls) {
    return undefined;
  }

  const { capabilities, ...rest } = model;

  const mergedRequestOptions = mergeConfigYamlRequestOptions(
    rest.requestOptions,
    config.requestOptions,
  );

  const contextLength =
    model.contextLength ?? model.defaultCompletionOptions?.contextLength;

  let options: LLMOptions = {
    ...rest,
    contextLength,
    detectedContextLength,
    completionOptions: {
      ...(model.defaultCompletionOptions ?? {}),
      model: model.model,
      maxTokens:
        model.defaultCompletionOptions?.maxTokens ??
        cls.defaultOptions?.completionOptions?.maxTokens,
    },
    logger: llmLogger,
    uniqueId,
    title: model.name,
    template: model.promptTemplates?.chat,
    promptTemplates: model.promptTemplates,
    baseAgentSystemMessage: model.chatOptions?.baseAgentSystemMessage,
    basePlanSystemMessage: model.chatOptions?.basePlanSystemMessage,
    baseChatSystemMessage: model.chatOptions?.baseSystemMessage,
    toolOverrides: model.chatOptions?.toolOverrides
      ? Object.entries(model.chatOptions.toolOverrides).map(([name, o]) => ({
          name,
          ...o,
        }))
      : undefined,
    // Absence in the config list means "unspecified", not "unsupported":
    // keep it undefined so capability autodetection (name heuristics,
    // Ollama /api/show) can still apply. A hand-written
    // `capabilities: [tool_use]` must not silently disable image input
    // for a vision model.
    capabilities: {
      tools: model.capabilities?.includes("tool_use") ? true : undefined,
      uploadImage: model.capabilities?.includes("image_input")
        ? true
        : undefined,
      nextEdit: model.capabilities?.includes("next_edit") ? true : undefined,
    },
    routing: model.routing,
    autocompleteOptions: model.autocompleteOptions,
    isFromAutoDetect,
    requestOptions: mergedRequestOptions,
  };

  // Model capabilities - need to be undefined if not found
  // To fallback to our autodetection
  if (capabilities?.includes("tool_use")) {
    options.capabilities = {
      ...options.capabilities,
      tools: true,
    };
  }

  if (capabilities?.includes("image_input")) {
    options.capabilities = {
      ...options.capabilities,
      uploadImage: true,
    };
  }

  if (model.embedOptions?.maxBatchSize) {
    options.maxEmbeddingBatchSize = model.embedOptions.maxBatchSize;
  }
  if (model.embedOptions?.maxChunkSize) {
    options.maxEmbeddingChunkSize = model.embedOptions.maxChunkSize;
  }

  // These are params that are at model config level in JSON
  // But we decided to move to nested `env` in YAML
  // Since types vary and we don't want to blindly spread env for now,
  // Each one is handled individually here
  if (model.env) {
    applyEnvOptions(options, model.env);
  }

  const llm = new cls(options);

  // Explicitly configured Ollama models: the server knows whether the
  // model supports vision/tools (/api/show capabilities). Merge that in
  // when the config did not declare it, so e.g. a vision model configured
  // with only `capabilities: [tool_use]` still gets the image tools.
  // Fail-open: unreachable/slow Ollama leaves config/heuristic detection.
  const detect = (
    llm as {
      detectModelCapabilities?: (
        model: string,
      ) => Promise<string[] | undefined>;
    }
  ).detectModelCapabilities;
  if (
    model.provider === "ollama" &&
    !model.unavailable &&
    model.model !== AUTODETECT &&
    typeof detect === "function"
  ) {
    try {
      const reported = await detect.call(llm, model.model);
      if (reported) {
        // Ollama /api/show is authoritative: a config-declared
        // image_input or a "-vl" name must not claim vision when the
        // installed model has no vision encoder/projector, and a
        // vision model must not lose it because config omitted it.
        llm.capabilities = {
          ...llm.capabilities,
          uploadImage: reported.includes("vision"),
          tools: reported.includes("tools"),
          reasoning: reported.includes("thinking"),
        };
      }
    } catch {
      // Detection is best-effort; config loading must not fail on it.
    }
  }

  return llm;
}

async function autodetectModels({
  llm,
  model,
  uniqueId,
  llmLogger,
  config,
}: {
  llm: BaseLLM;
  model: ModelConfig;
  uniqueId: string;
  llmLogger: ILLMLogger;
  config: ContinueConfig;
}): Promise<BaseLLM[]> {
  try {
    const modelNames = await llm.listModels();
    const detectedModels = await Promise.all(
      modelNames.map(async (modelName) => {
        // To ensure there are no infinite loops
        if (modelName === AUTODETECT) {
          return undefined;
        }
        const reported = (
          llm as { detectedCapabilities?: Record<string, string[]> }
        ).detectedCapabilities?.[modelName];
        const detectedContextLength = (
          llm as { detectedContextLengths?: Record<string, number> }
        ).detectedContextLengths?.[modelName];
        // Huge-context thinking models (e.g. Mistral on a Jetson,
        // 1M trained context) must not run uncapped: a 224k prompt at
        // high thinking burned the whole output budget. Cap context
        // at 131072 and give a 16384 output budget by default.
        // SSH autodetect otherwise keeps the 32768 cap that protects
        // small remote GPUs. Explicit per-model overrides always win.
        const hugeThinking =
          !!reported?.includes("thinking") &&
          (detectedContextLength ?? 0) >= 262144;
        const discoveredOverride = model.modelOverrides?.[modelName];
        const contextLength =
          discoveredOverride?.contextLength ??
          model.contextLength ??
          model.defaultCompletionOptions?.contextLength ??
          (hugeThinking ? 131072 : model.origin === "ssh" ? 32768 : undefined);
        const detected = await modelConfigToBaseLLM({
          model: {
            ...model,
            ...(contextLength ? { contextLength } : {}),
            ...(discoveredOverride?.maxTokens
              ? {
                  defaultCompletionOptions: {
                    ...model.defaultCompletionOptions,
                    maxTokens: discoveredOverride.maxTokens,
                  },
                }
              : hugeThinking && !model.defaultCompletionOptions?.maxTokens
                ? {
                    defaultCompletionOptions: {
                      ...model.defaultCompletionOptions,
                      // Derive from effective context so an explicit
                      // smaller contextLength keeps the quarter-context
                      // clamp instead of a 16384 reservation.
                      maxTokens: Math.min(
                        16384,
                        Math.floor((contextLength ?? 131072) / 4),
                      ),
                    },
                  }
                : {}),
            modelOverrides: undefined,
            model: modelName,
            // Clean model name only: SSH is shown by the yellow icon
            // and grouping from origin metadata, never in the name.
            name: modelName,
            capabilities: model.capabilities ?? detectedCapabilities(reported),
          },
          detectedContextLength,
          uniqueId,
          llmLogger,
          config,
          isFromAutoDetect: true,
        });
        if (detected) {
          detected.capabilities = {
            ...detected.capabilities,
            // Unknown probe result is not vision: never guess from
            // the model name for Ollama autodetect models.
            uploadImage: reported ? reported.includes("vision") : false,
            tools: reported ? reported.includes("tools") : false,
            reasoning: reported ? reported.includes("thinking") : false,
          };
        }
        return detected;
      }),
    );
    return detectedModels.filter((x) => typeof x !== "undefined") as BaseLLM[];
  } catch (e) {
    console.warn("Error listing models: ", e);
    return [];
  }
}

function detectedCapabilities(reported: string[] | undefined) {
  if (!reported) {
    return undefined;
  }
  return [
    ...(reported.includes("tools") ? ["tool_use"] : []),
    ...(reported.includes("vision") ? ["image_input"] : []),
  ];
}

export async function llmsFromModelConfig({
  model,
  uniqueId,
  llmLogger,
  config,
}: {
  model: ModelConfig;
  uniqueId: string;
  llmLogger: ILLMLogger;
  config: ContinueConfig;
}): Promise<BaseLLM[]> {
  const baseLlm = await modelConfigToBaseLLM({
    model,
    uniqueId,
    llmLogger,
    config,
  });
  if (!baseLlm) {
    return [];
  }

  if (model.model === AUTODETECT && !model.unavailable) {
    const models = await autodetectModels({
      llm: baseLlm,
      model,
      uniqueId,
      llmLogger,
      config,
    });
    return models;
  } else {
    return [baseLlm];
  }
}
