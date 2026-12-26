import { ConfigYaml, configYamlSchema } from "./schemas/index.js";
import { modelSchema } from "./schemas/models.js";

export type ConfigNoticeSeverity = "error" | "warning" | "info";

export interface ConfigValidationError {
  fatal: boolean;
  message: string;
  uri?: string;
  /**
   * Display and log severity. Defaults to "error" for fatal entries
   * and "warning" otherwise. Non-fatal migration notices use "info"
   * so they never render or log as errors.
   */
  severity?: ConfigNoticeSeverity;
}

export function configNoticeSeverity(
  error: ConfigValidationError,
): ConfigNoticeSeverity {
  return error.severity ?? (error.fatal ? "error" : "warning");
}

export interface ConfigResult<T> {
  config: T | undefined;
  errors: ConfigValidationError[] | undefined;
  configLoadInterrupted: boolean;
  /** Optional display name from the app config `name` field */
  configName?: string;
}

function containsUnicode(str: string): boolean {
  return /[^\x00-\x7F]/.test(str);
}

export function validateConfigYaml(
  config: ConfigYaml,
): ConfigValidationError[] {
  const errors: ConfigValidationError[] = [];

  try {
    configYamlSchema.parse(config);
  } catch (e: any) {
    // One invalid model entry must not hide every other model.
    // Salvage the entries that parse on their own, report the
    // dropped ones by name, and only stay fatal when the rest of
    // the config still does not parse.
    const models = (config as { models?: unknown[] }).models;
    if (Array.isArray(models) && models.length > 0) {
      const valid: unknown[] = [];
      const dropped: ConfigValidationError[] = [];
      for (const model of models) {
        if (model && typeof model === "object" && "uses" in model) {
          valid.push(model);
          continue;
        }
        const parsed = modelSchema.safeParse(model);
        if (parsed.success) {
          valid.push(model);
        } else {
          const name =
            model && typeof model === "object" && "name" in model
              ? String((model as { name?: unknown }).name)
              : "unnamed";
          dropped.push({
            fatal: false,
            message: `Model "${name}" was skipped because its config entry is invalid: ${parsed.error.issues[0]?.message ?? "invalid entry"}. Other models still load.`,
          });
        }
      }
      if (valid.length > 0 && dropped.length > 0) {
        const salvaged = { ...config, models: valid } as ConfigYaml;
        if (configYamlSchema.safeParse(salvaged).success) {
          (config as { models?: unknown[] }).models = valid;
          errors.push(...dropped);
        } else {
          return [{ fatal: true, message: e.message }];
        }
      } else {
        return [{ fatal: true, message: e.message }];
      }
    } else {
      return [{ fatal: true, message: e.message }];
    }
  }

  config.models?.forEach((model) => {
    if ("uses" in model) {
      return;
    }

    // request headers to the llm api should not contain unicode characters
    if (model.apiKey && containsUnicode(model.apiKey)) {
      errors.push({
        fatal: true,
        message: `Model "${model.name}" has an API key containing unicode characters. API keys should only contain ASCII characters.`,
      });
    }

    if (model.requestOptions?.headers) {
      for (const [key, value] of Object.entries(model.requestOptions.headers)) {
        if (containsUnicode(key) || containsUnicode(value)) {
          errors.push({
            fatal: true,
            message: `Model "${model.name}" has a request header "${key}" containing unicode characters. Request headers should only contain ASCII characters.`,
          });
        }
      }
    }
    // Max tokens not too close to context length
    const effectiveContextLength =
      model.contextLength ?? model.defaultCompletionOptions?.contextLength;
    const effectiveMaxTokens = model.defaultCompletionOptions?.maxTokens;
    if (effectiveContextLength && effectiveMaxTokens) {
      const difference = effectiveContextLength - effectiveMaxTokens;

      if (difference < 1000) {
        errors.push({
          fatal: false,
          message: `Model "${model.name}" has a contextLength of ${effectiveContextLength} and a maxTokens of ${effectiveMaxTokens}. This leaves only ${difference} tokens for input context and will likely result in your inputs being truncated.`,
        });
      }
    }

    if (model.roles?.includes("autocomplete")) {
      const modelName = model.model.toLocaleLowerCase();
      const nonAutocompleteModels = [
        // "gpt",
        // "claude",
        "mistral",
        "instruct",
      ];

      if (
        nonAutocompleteModels.some((m) => modelName.includes(m)) &&
        !modelName.includes("deepseek") &&
        !modelName.includes("codestral") &&
        !modelName.toLowerCase().includes("coder")
      ) {
        errors.push({
          fatal: false,
          message: `${model.model} is not trained for tab-autocomplete, and will result in low-quality suggestions. See the docs to learn more about why: https://docs.continue.dev/features/tab-autocomplete#i-want-better-completions-should-i-use-gpt-4`,
        });
      }
    }
  });

  return errors;
}
