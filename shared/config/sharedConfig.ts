import z from "zod";

import type {
  BrowserSerializedContinueConfig,
  Config,
  ContinueConfig,
  SerializedContinueConfig,
} from "../index";

export const sharedConfigSchema = z
  .object({
    // boolean fields in config.json
    allowAnonymousTelemetry: z.boolean(),
    disableIndexing: z.boolean(),
    disableSessionTitles: z.boolean(),

    // `experimental` in `ContinueConfig`
    useChromiumForDocsCrawling: z.boolean(),
    readResponseTTS: z.boolean(),
    promptPath: z.string(),
    webSearchPreset: z.enum(["exa", "ddgs", "ddgs-duckduckgo", "crawl4ai"]),
    webSearchOrder: z.array(
      z.enum(["exa", "ddgs", "ddgs-duckduckgo", "crawl4ai"]),
    ),
    webSearchConnectedEngines: z.array(
      z.enum(["exa", "ddgs", "ddgs-duckduckgo", "crawl4ai"]),
    ),
    webReaderMode: z.enum(["automatic", "free", "crawl4ai"]),
    enableExperimentalTools: z.boolean(),
    enableToolOutputCompression: z.boolean(),
    enableSkillCatalog: z.boolean(),
    enableModelRouting: z.boolean(),
    enableModelRoutingTrace: z.boolean(),
    enableSubagentsPhaseA: z.boolean(),
    enableDecompositionPlanning: z.boolean(),
    enableParallelReadOnlyWorkers: z.boolean(),
    enableSubagentsPhaseB: z.boolean(),
    enableSubagentsPhaseBTestExecution: z.boolean(),
    enableSubagentsPhaseC: z.boolean(),
    imageDescriptionModel: z.string(),
    onlyUseSystemMessageTools: z.boolean(),
    codebaseToolCallingOnly: z.boolean(),
    enableStaticContextualization: z.boolean(),
    autoCompactEnabled: z.boolean(),
    autoCompactThresholdPercent: z.number().min(50).max(95),

    // `ui` in `ContinueConfig`
    showSessionTabs: z.boolean(),
    codeBlockToolbarPosition: z.enum(["top", "bottom"]),
    fontSize: z.number(),
    codeWrap: z.boolean(),
    displayRawMarkdown: z.boolean(),
    showChatScrollbar: z.boolean(),
    continueAfterToolRejection: z.boolean(),
    planCheckAttempts: z.number().int().min(1).max(10),
    suggestPlan: z.boolean(),
    planSwitchPreference: z.enum(["ask", "never", "always"]),
    implementationModel: z.string(),
    localRequestLimit: z.number().int().min(1).max(10),
    cloudRequestLimit: z.number().int().min(1).max(10),

    // `tabAutocompleteOptions` in `ContinueConfig`
    useAutocompleteCache: z.boolean(),
    useAutocompleteMultilineCompletions: z.enum(["always", "never", "auto"]),
    disableAutocompleteInFiles: z.array(z.string()),
    modelTimeout: z.number(),
    debounceDelay: z.number(),
  })
  .partial();

export type SharedConfigSchema = z.infer<typeof sharedConfigSchema>;

// For security in case of damaged config file, try to salvage any security-related values
export function salvageSharedConfig(sharedConfig: object): SharedConfigSchema {
  const salvagedConfig: SharedConfigSchema = {};
  if ("allowAnonymousTelemetry" in sharedConfig) {
    const val = z.boolean().safeParse(sharedConfig.allowAnonymousTelemetry);
    if (val.success) {
      salvagedConfig.allowAnonymousTelemetry = val.data;
    }
  }
  if ("disableIndexing" in sharedConfig) {
    const val = z.boolean().safeParse(sharedConfig.disableIndexing);
    if (val.success) {
      salvagedConfig.disableIndexing = val.data;
    }
  }
  if ("disableSessionTitles" in sharedConfig) {
    const val = z.boolean().safeParse(sharedConfig.disableSessionTitles);
    if (val.success) {
      salvagedConfig.disableSessionTitles = val.data;
    }
  }
  if ("webSearchPreset" in sharedConfig) {
    const val = sharedConfigSchema.shape.webSearchPreset.safeParse(
      sharedConfig.webSearchPreset,
    );
    if (val.success) {
      salvagedConfig.webSearchPreset = val.data;
    }
  }
  if ("disableAutocompleteInFiles" in sharedConfig) {
    const val = sharedConfigSchema.shape.disableAutocompleteInFiles.safeParse(
      sharedConfig.disableAutocompleteInFiles,
    );
    if (val.success) {
      salvagedConfig.disableAutocompleteInFiles = val.data;
    }
  }
  return salvagedConfig;
}

// Apply shared config to all forms of config
// - SerializedContinueConfig (config.json)
// - Config ("intermediate")
// - ContinueConfig
// - BrowserSerializedContinueConfig (final converted to be passed to GUI)

// This modify function is split into two steps
// - rectifySharedModelsFromSharedConfig - includes boolean flags like allowAnonymousTelemetry which
//   must be added BEFORE the final config is built for JSON
//   for security reasons
// - setSharedModelsFromSharedConfig - exists because of selectedModelsByRole
//   Which don't exist on SerializedContinueConfig/Config types, so must be added after the fact
export function modifyAnyConfigWithSharedConfig<
  T extends
    | ContinueConfig
    | BrowserSerializedContinueConfig
    | Config
    | SerializedContinueConfig,
>(continueConfig: T, sharedConfig: SharedConfigSchema): T {
  const configCopy = { ...continueConfig };
  configCopy.tabAutocompleteOptions = {
    ...configCopy.tabAutocompleteOptions,
  };
  if (sharedConfig.useAutocompleteCache !== undefined) {
    configCopy.tabAutocompleteOptions.useCache =
      sharedConfig.useAutocompleteCache;
  }
  if (sharedConfig.useAutocompleteMultilineCompletions !== undefined) {
    configCopy.tabAutocompleteOptions.multilineCompletions =
      sharedConfig.useAutocompleteMultilineCompletions;
  }
  if (sharedConfig.disableAutocompleteInFiles !== undefined) {
    configCopy.tabAutocompleteOptions.disableInFiles =
      sharedConfig.disableAutocompleteInFiles;
  }
  if (sharedConfig.modelTimeout !== undefined) {
    configCopy.tabAutocompleteOptions.modelTimeout = sharedConfig.modelTimeout;
  }
  if (sharedConfig.debounceDelay !== undefined) {
    configCopy.tabAutocompleteOptions.debounceDelay =
      sharedConfig.debounceDelay;
  }

  configCopy.ui = {
    ...configCopy.ui,
  };

  if (sharedConfig.codeBlockToolbarPosition !== undefined) {
    configCopy.ui.codeBlockToolbarPosition =
      sharedConfig.codeBlockToolbarPosition;
  }
  if (sharedConfig.fontSize !== undefined) {
    configCopy.ui.fontSize = sharedConfig.fontSize;
  }
  if (sharedConfig.codeWrap !== undefined) {
    configCopy.ui.codeWrap = sharedConfig.codeWrap;
  }
  if (sharedConfig.displayRawMarkdown !== undefined) {
    configCopy.ui.displayRawMarkdown = sharedConfig.displayRawMarkdown;
  }
  if (sharedConfig.showChatScrollbar !== undefined) {
    configCopy.ui.showChatScrollbar = sharedConfig.showChatScrollbar;
  }

  if (sharedConfig.allowAnonymousTelemetry !== undefined) {
    configCopy.allowAnonymousTelemetry = sharedConfig.allowAnonymousTelemetry;
  }
  if (sharedConfig.disableIndexing !== undefined) {
    configCopy.disableIndexing = sharedConfig.disableIndexing;
  }
  if (sharedConfig.disableSessionTitles !== undefined) {
    configCopy.disableSessionTitles = sharedConfig.disableSessionTitles;
  }

  if (sharedConfig.showSessionTabs !== undefined) {
    configCopy.ui.showSessionTabs = sharedConfig.showSessionTabs;
  }

  if (sharedConfig.continueAfterToolRejection !== undefined) {
    configCopy.ui.continueAfterToolRejection =
      sharedConfig.continueAfterToolRejection;
  }
  if (sharedConfig.planCheckAttempts !== undefined) {
    configCopy.ui.planCheckAttempts = sharedConfig.planCheckAttempts;
  }
  if (sharedConfig.suggestPlan !== undefined) {
    configCopy.ui.suggestPlan = sharedConfig.suggestPlan;
  }
  if (sharedConfig.planSwitchPreference !== undefined) {
    configCopy.ui.planSwitchPreference = sharedConfig.planSwitchPreference;
  }
  if (sharedConfig.implementationModel !== undefined) {
    configCopy.ui.implementationModel =
      sharedConfig.implementationModel || undefined;
  }
  if (sharedConfig.localRequestLimit !== undefined) {
    configCopy.ui.localRequestLimit = sharedConfig.localRequestLimit;
  }
  if (sharedConfig.cloudRequestLimit !== undefined) {
    configCopy.ui.cloudRequestLimit = sharedConfig.cloudRequestLimit;
  }

  configCopy.experimental = {
    ...configCopy.experimental,
  };

  if (sharedConfig.webSearchPreset !== undefined) {
    configCopy.experimental.webSearchPreset = sharedConfig.webSearchPreset;
  }
  if (sharedConfig.webSearchOrder !== undefined) {
    configCopy.experimental.webSearchOrder = sharedConfig.webSearchOrder;
  }
  if (sharedConfig.webSearchConnectedEngines !== undefined) {
    configCopy.experimental.webSearchConnectedEngines =
      sharedConfig.webSearchConnectedEngines;
  }
  if (sharedConfig.webReaderMode !== undefined) {
    configCopy.experimental.webReaderMode = sharedConfig.webReaderMode;
  }

  if (sharedConfig.enableExperimentalTools !== undefined) {
    configCopy.experimental.enableExperimentalTools =
      sharedConfig.enableExperimentalTools;
  }

  if (sharedConfig.enableSkillCatalog !== undefined) {
    configCopy.experimental.enableSkillCatalog =
      sharedConfig.enableSkillCatalog;
  }

  if (sharedConfig.enableModelRouting !== undefined) {
    configCopy.experimental.enableModelRouting =
      sharedConfig.enableModelRouting;
  }

  if (sharedConfig.enableModelRoutingTrace !== undefined) {
    configCopy.experimental.enableModelRoutingTrace =
      sharedConfig.enableModelRoutingTrace;
  }

  if (sharedConfig.enableDecompositionPlanning !== undefined) {
    configCopy.experimental.enableDecompositionPlanning =
      sharedConfig.enableDecompositionPlanning;
  }

  if (sharedConfig.enableParallelReadOnlyWorkers !== undefined) {
    configCopy.experimental.enableParallelReadOnlyWorkers =
      sharedConfig.enableParallelReadOnlyWorkers;
  }

  if (sharedConfig.enableSubagentsPhaseA !== undefined) {
    configCopy.experimental.enableSubagentsPhaseA =
      sharedConfig.enableSubagentsPhaseA;
  }
  if (sharedConfig.enableSubagentsPhaseB !== undefined) {
    configCopy.experimental.enableSubagentsPhaseB =
      sharedConfig.enableSubagentsPhaseB;
  }
  if (sharedConfig.enableSubagentsPhaseBTestExecution !== undefined) {
    configCopy.experimental.enableSubagentsPhaseBTestExecution =
      sharedConfig.enableSubagentsPhaseBTestExecution;
  }
  if (sharedConfig.enableSubagentsPhaseC !== undefined) {
    configCopy.experimental.enableSubagentsPhaseC =
      sharedConfig.enableSubagentsPhaseC;
  }

  if (sharedConfig.enableToolOutputCompression !== undefined) {
    configCopy.experimental.toolOutputCompression = {
      ...configCopy.experimental.toolOutputCompression,
      enabled: sharedConfig.enableToolOutputCompression,
    };
  }

  if (sharedConfig.imageDescriptionModel !== undefined) {
    configCopy.experimental.modelRoles = {
      ...configCopy.experimental.modelRoles,
      imageDescription: sharedConfig.imageDescriptionModel || undefined,
    };
  }

  if (sharedConfig.promptPath !== undefined) {
    configCopy.experimental.promptPath = sharedConfig.promptPath;
  }
  if (sharedConfig.useChromiumForDocsCrawling !== undefined) {
    configCopy.experimental.useChromiumForDocsCrawling =
      sharedConfig.useChromiumForDocsCrawling;
  }
  if (sharedConfig.readResponseTTS !== undefined) {
    configCopy.experimental.readResponseTTS = sharedConfig.readResponseTTS;
  }

  if (sharedConfig.onlyUseSystemMessageTools !== undefined) {
    configCopy.experimental.onlyUseSystemMessageTools =
      sharedConfig.onlyUseSystemMessageTools;
  }

  if (sharedConfig.codebaseToolCallingOnly !== undefined) {
    configCopy.experimental.codebaseToolCallingOnly =
      sharedConfig.codebaseToolCallingOnly;
  }
  if (sharedConfig.enableStaticContextualization !== undefined) {
    configCopy.experimental.enableStaticContextualization =
      sharedConfig.enableStaticContextualization;
  }
  if (sharedConfig.autoCompactEnabled !== undefined) {
    configCopy.experimental.autoCompactEnabled =
      sharedConfig.autoCompactEnabled;
  }
  if (sharedConfig.autoCompactThresholdPercent !== undefined) {
    configCopy.experimental.autoCompactThresholdPercent =
      sharedConfig.autoCompactThresholdPercent;
  }

  return configCopy;
}
