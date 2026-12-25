import fs from "fs";
import os from "os";

import { ModelConfig } from "./yaml-schema";
import {
  ContinueConfig,
  ExperimentalModelRoles,
  IDE,
  ILLM,
  JSONModelDescription,
  PromptTemplate,
} from "../";
import { GlobalContext } from "../util/GlobalContext";
import { editConfigFile } from "../util/paths";

function stringify(obj: any, indentation?: number): string {
  return JSON.stringify(
    obj,
    (key, value) => {
      return value === null ? undefined : value;
    },
    indentation,
  );
}

const SECRET_REF_RE = /^\$\{\{\s*secrets\.[A-Za-z0-9_./-]+\s*\}\}$/;

/**
 * PR-1.3 deny path: the engine never writes a plaintext apiKey to a
 * config file. Desktop main stores the key in SecretStore and forwards
 * only a `${{ secrets.NAME }}` reference; anything else is refused.
 */
export function assertNoPlaintextApiKey(apiKey: unknown): void {
  if (
    typeof apiKey === "string" &&
    apiKey.trim() !== "" &&
    !SECRET_REF_RE.test(apiKey.trim())
  ) {
    throw new Error(
      "Refusing to write a plaintext API key to config. Store it in the " +
        "system keychain via the desktop app, or use a " +
        "${{ secrets.NAME }} reference to an environment variable.",
    );
  }
}

export function addModel(
  model: JSONModelDescription,
  role?: keyof ExperimentalModelRoles,
) {
  assertNoPlaintextApiKey(model.apiKey);
  editConfigFile(
    (config) => {
      if (config.models?.some((m) => stringify(m) === stringify(model))) {
        return config;
      }

      const numMatches = config.models?.reduce(
        (prev, curr) => (curr.title.startsWith(model.title) ? prev + 1 : prev),
        0,
      );
      if (numMatches !== undefined && numMatches > 0) {
        model.title = `${model.title} (${numMatches})`;
      }

      config.models.push(model);

      // Set the role for the model
      if (role) {
        if (!config.experimental) {
          config.experimental = {};
        }
        if (!config.experimental.modelRoles) {
          config.experimental.modelRoles = {};
        }
        config.experimental.modelRoles[role] = model.title;
      }

      return config;
    },
    (config) => {
      const numMatches = config.models?.reduce(
        (prev, curr) =>
          "name" in curr && curr.name.startsWith(model.title) ? prev + 1 : prev,
        0,
      );
      if (numMatches !== undefined && numMatches > 0) {
        model.title = `${model.title} (${numMatches})`;
      }

      if (!config.models) {
        config.models = [];
      }

      const capabilities: string[] = [];
      if (model.capabilities?.tools) capabilities.push("tool_use");
      if (model.capabilities?.uploadImage) capabilities.push("image_input");

      const desc: ModelConfig = {
        name: model.title,
        provider: model.provider,
        model: model.model,
        apiKey: model.apiKey,
        apiBase: model.apiBase,
        contextLength: model.contextLength,
        maxStopWords: model.maxStopWords,
        defaultCompletionOptions: model.completionOptions,
        ...(capabilities.length > 0 ? { capabilities } : {}),
      };
      config.models.push(desc);
      return config;
    },
  );
}

/**
 * Remove a model by title/name. Returns secret names that no remaining
 * model references, so desktop main can delete them from the
 * SecretStore (Phase 3 slice 3A) and strip the names before the result
 * reaches a renderer. A secret shared with another model is kept.
 */
export function deleteModel(title: string): { removedSecretNames: string[] } {
  const refName = (value: unknown) =>
    typeof value === "string"
      ? /^\$\{\{\s*secrets\.([A-Za-z0-9_./-]+)\s*\}\}$/.exec(value.trim())?.[1]
      : undefined;
  let removedSecretNames: string[] = [];
  const collect = (models: any[], key: "title" | "name") => {
    const removed = models.filter((m) => m?.[key] === title);
    const kept = models.filter((m) => m?.[key] !== title);
    const stillUsed = new Set(
      kept.map((m) => refName(m?.apiKey)).filter(Boolean),
    );
    removedSecretNames = [
      ...new Set(
        removed
          .map((m) => refName(m?.apiKey))
          .filter((n): n is string => Boolean(n) && !stillUsed.has(n)),
      ),
    ];
    return kept;
  };
  editConfigFile(
    (config) => {
      config.models = collect(config.models ?? [], "title") as any;
      return config;
    },
    (config) => {
      config.models = collect(config.models ?? [], "name") as any;
      return config;
    },
  );
  return { removedSecretNames };
}

export function getModelByRole<T extends keyof ExperimentalModelRoles>(
  config: ContinueConfig,
  role: T,
): ILLM | undefined {
  const roleTitle = config.experimental?.modelRoles?.[role];

  if (!roleTitle) {
    return undefined;
  }

  const matchingModel = config.modelsByRole.chat.find(
    (model) => model.title === roleTitle,
  );

  return matchingModel;
}

/**
 * This check is to determine if the user is on an unsupported CPU
 * target for LanceDB vector indexing.
 *
 * See here for details: https://github.com/continuedev/continue/issues/940
 */
export function isSupportedLanceDbCpuTargetForLinux(ide?: IDE) {
  const CPU_FEATURES_TO_CHECK = ["avx2", "fma"] as const;

  const globalContext = new GlobalContext();
  const arch = os.arch();

  const globalContextVal = globalContext.get(
    "isSupportedLanceDbCpuTargetForLinux",
  );

  // If we've already checked the CPU target, return the cached value
  if (globalContextVal !== undefined) {
    return globalContextVal;
  }

  // This check only applies to x64
  //https://github.com/lancedb/lance/issues/2195#issuecomment-2057841311
  if (arch !== "x64") {
    globalContext.update("isSupportedLanceDbCpuTargetForLinux", true);
    return true;
  }

  try {
    const cpuFlags = fs.readFileSync("/proc/cpuinfo", "utf-8").toLowerCase();

    const isSupportedLanceDbCpuTargetForLinux = cpuFlags
      ? CPU_FEATURES_TO_CHECK.every((feature) => cpuFlags.includes(feature))
      : true;

    // If it's not a supported CPU target, and it's the first time we are checking,
    // show a toast to inform the user that we are going to disable indexing.
    if (!isSupportedLanceDbCpuTargetForLinux && ide) {
      // We offload our async toast to `showUnsupportedCpuToast` to prevent making
      // our config loading async upstream of `isSupportedLanceDbCpuTargetForLinux`
      void showUnsupportedCpuToast(ide);
    }

    globalContext.update(
      "isSupportedLanceDbCpuTargetForLinux",
      isSupportedLanceDbCpuTargetForLinux,
    );

    return isSupportedLanceDbCpuTargetForLinux;
  } catch (error) {
    // If we can't determine CPU features, default to true
    return true;
  }
}

async function showUnsupportedCpuToast(ide: IDE) {
  const shouldOpenLink = await ide.showToast(
    "warning",
    "Codebase indexing disabled - Your Linux system lacks required CPU features (AVX2, FMA)",
    "Learn more",
  );

  if (shouldOpenLink) {
    void ide.openUrl(
      "https://docs.continue.dev/troubleshooting#i-received-a-codebase-indexing-disabled---your-linux-system-lacks-required-cpu-features-avx2-fma-notification",
    );
  }
}

/**
 * This is required because users are only able to define prompt templates as a
 * string, while internally we also allow prompt templates to be functions
 * @param templates
 * @returns
 */
export function serializePromptTemplates(
  templates: Record<string, PromptTemplate> | undefined,
): Record<string, string> | undefined {
  if (!templates) return undefined;

  return Object.fromEntries(
    Object.entries(templates).map(([key, template]) => {
      const serialized = typeof template === "function" ? "" : template;
      return [key, serialized];
    }),
  );
}
