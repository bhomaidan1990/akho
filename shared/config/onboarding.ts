import type { ConfigYaml } from "./yaml-schema/browser";

export const LOCAL_ONBOARDING_PROVIDER_TITLE = "Ollama";

/**
 * Discovered local model names selected by the user during
 * onboarding. Names come from server discovery (api/tags) at runtime
 * and are stored as settings data. No local model name is a literal
 * default, preference, or selection rule in code.
 */
export interface LocalOnboardingModels {
  chat?: string;
  autocomplete?: string;
  embed?: string;
}

type OnboardingModel = NonNullable<ConfigYaml["models"]>[number];

/**
 * Cloud onboarding catalog data with provenance: maintained in this
 * repository from each provider model documentation; verify model
 * ids, limits, and capabilities against provider docs before
 * updating. These entries are catalog data offered for explicit user
 * selection during onboarding, not name-based logic or defaults
 * applied to discovered models.
 */
const ANTHROPIC_ONBOARDING_MODELS = (apiKey: string): OnboardingModel[] => [
  {
    name: "Claude Sonnet 4.6",
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    apiKey,
    roles: ["chat", "edit", "apply"],
    defaultCompletionOptions: { contextLength: 200000, maxTokens: 64000 },
    capabilities: ["tool_use", "image_input"],
  },
  {
    name: "Claude Opus 4.6",
    provider: "anthropic",
    model: "claude-opus-4-6",
    apiKey,
    roles: ["chat", "edit", "apply"],
    defaultCompletionOptions: { contextLength: 200000, maxTokens: 64000 },
    capabilities: ["tool_use", "image_input"],
  },
];

const OPENAI_ONBOARDING_MODELS = (apiKey: string): OnboardingModel[] => [
  {
    name: "OpenAI GPT-4.1",
    provider: "openai",
    model: "gpt-4.1-2025-04-14",
    apiKey,
    roles: ["chat", "edit", "apply"],
    defaultCompletionOptions: { contextLength: 1047576, maxTokens: 32768 },
    useLegacyCompletionsEndpoint: false,
  },
  {
    name: "o3",
    provider: "openai",
    model: "o3",
    apiKey,
    roles: ["chat"],
    defaultCompletionOptions: { contextLength: 200000, maxTokens: 100000 },
    capabilities: ["image_input"],
  },
  {
    name: "OpenAI GPT-4.1 mini",
    provider: "openai",
    model: "gpt-4.1-mini-2025-04-14",
    apiKey,
    roles: ["chat", "edit", "apply"],
    defaultCompletionOptions: { contextLength: 1047576, maxTokens: 32768 },
    useLegacyCompletionsEndpoint: false,
  },
];

const GEMINI_ONBOARDING_MODELS = (apiKey: string): OnboardingModel[] => [
  {
    name: "Gemini 3 Pro Preview",
    provider: "gemini",
    model: "gemini-3-pro-preview",
    apiKey,
    roles: ["chat", "edit", "apply"],
    defaultCompletionOptions: { contextLength: 1048576, maxTokens: 65536 },
    capabilities: ["tool_use", "image_input"],
  },
  {
    name: "Gemini 3 Flash Preview",
    provider: "gemini",
    model: "gemini-3-flash-preview",
    apiKey,
    roles: ["chat", "edit", "apply"],
    defaultCompletionOptions: { contextLength: 1048576, maxTokens: 65536 },
    capabilities: ["tool_use", "image_input"],
  },
];

export function setupLocalConfig(
  config: ConfigYaml,
  localModels?: LocalOnboardingModels,
): ConfigYaml {
  const selected: OnboardingModel[] = [];
  if (localModels?.chat) {
    selected.push({
      name: localModels.chat,
      provider: "ollama",
      model: localModels.chat,
      roles: ["chat", "edit", "apply"],
    });
  }
  if (localModels?.autocomplete) {
    selected.push({
      name: localModels.autocomplete,
      provider: "ollama",
      model: localModels.autocomplete,
      roles: ["autocomplete"],
    });
  }
  if (localModels?.embed) {
    selected.push({
      name: localModels.embed,
      provider: "ollama",
      model: localModels.embed,
      roles: ["embed"],
    });
  }
  if (selected.length === 0) {
    // No selection yet: discover whatever the local server reports.
    selected.push({
      name: LOCAL_ONBOARDING_PROVIDER_TITLE,
      provider: "ollama",
      model: "AUTODETECT",
      roles: ["chat", "edit", "apply", "autocomplete", "embed"],
    });
  }
  const existing = (config.models ?? []).filter(
    (model) =>
      !(
        "provider" in model &&
        model.provider === "ollama" &&
        selected.some(
          (entry) => "model" in entry && entry.model === model.model,
        )
      ),
  );
  return { ...config, models: [...selected, ...existing] };
}

export function setupQuickstartConfig(config: ConfigYaml): ConfigYaml {
  return config;
}

export function setupProviderConfig(
  config: ConfigYaml,
  provider: string,
  apiKey: string,
): ConfigYaml {
  // PR-1.3: onboarding receives only a secret reference from desktop
  // main (key in SecretStore); never write a plaintext key to config.
  if (!/^\$\{\{\s*secrets\.[A-Za-z0-9_./-]+\s*\}\}$/.test(apiKey.trim())) {
    throw new Error(
      "Refusing to write a plaintext API key to config during onboarding",
    );
  }
  let newModels: OnboardingModel[];

  switch (provider) {
    case "openai":
      newModels = OPENAI_ONBOARDING_MODELS(apiKey);
      break;
    case "anthropic":
      newModels = ANTHROPIC_ONBOARDING_MODELS(apiKey);
      break;
    case "gemini":
      newModels = GEMINI_ONBOARDING_MODELS(apiKey);
      break;
    default:
      throw new Error(`Unknown provider: ${provider}`);
  }

  const existingModels = config.models ?? [];

  const isSameModel = (m: OnboardingModel, n: OnboardingModel) =>
    "provider" in m &&
    "provider" in n &&
    m.provider === n.provider &&
    m.model === n.model;

  // Update API key on existing models; add new entries for any missing models
  const updatedModels = existingModels.map((m) => {
    const match = newModels.find((n) => isSameModel(m, n));
    return match ? { ...m, apiKey } : m;
  });
  const modelsToAdd = newModels.filter(
    (n) => !existingModels.some((m) => isSameModel(m, n)),
  );

  return { ...config, models: [...updatedModels, ...modelsToAdd] };
}
