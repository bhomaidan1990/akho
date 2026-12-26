import * as fs from "fs";
import os from "os";

import {
  ConfigResult,
  ConfigValidationError,
  mergeConfigYamlRequestOptions,
  ModelRole,
} from "./yaml-schema";
import * as JSONC from "comment-json";

import {
  BrowserSerializedContinueConfig,
  Config,
  ContinueConfig,
  ContinueRcJson,
  EmbeddingsProviderDescription,
  IDE,
  IdeSettings,
  ILLM,
  ILLMLogger,
  InternalMcpOptions,
  LLMOptions,
  ModelDescription,
  RerankerDescription,
  SerializedContinueConfig,
  SlashCommandWithSource,
} from "..";
import { dedupeSshDuplicates } from "./sshModelDedupe";
import { warnModelListingFailure } from "./yaml/models";
import { convertCustomCommandToSlashCommand } from "../commands/slash/customSlashCommand";
import { slashCommandFromPromptFile } from "../commands/slash/promptFileSlashCommand";
import { MCPManagerSingleton } from "../context/mcp/MCPManagerSingleton";
import { BaseLLM } from "../llm";
import { LLMClasses, llmFromDescription } from "../llm/llms";
import { LLMReranker } from "../llm/llms/llm";
import TransformersJsEmbeddingsProvider from "../llm/llms/TransformersJsEmbeddingsProvider";
import { getAllPromptFiles } from "../promptFiles/getPromptFiles";
import { copyOf } from "@continuedev/shared/util";
import { GlobalContext } from "../util/GlobalContext";
import mergeJson from "../util/merge";
import {
  DEFAULT_CONFIG_TS_CONTENTS,
  getConfigJsonPath,
  getConfigJsonPathForRemote,
  getConfigTsPath,
  getContinueDotEnv,
} from "../util/paths";

import { loadJsonMcpConfigs } from "../context/mcp/json/loadJsonMcpConfigs";
import { filterUntrustedWorkspaceServers } from "../context/mcp/workspaceTrust";
import { getBaseToolDefinitions, serializeTool } from "../tools";
import { resolveRelativePathInDir } from "@continuedev/shared/util/ideUtils";
import { getWorkspaceRcConfigs } from "./json/loadRcConfigs";
import {
  legacyContextEntryErrors,
  legacyDocsEntryErrors,
} from "./legacyContextEntries";
import { modifyAnyConfigWithSharedConfig } from "@continuedev/shared/config/sharedConfig";
import {
  getModelByRole,
  isSupportedLanceDbCpuTargetForLinux,
  serializePromptTemplates,
} from "./util";
import { validateConfig } from "./validation.js";

export function resolveSerializedConfig(
  filepath: string,
): SerializedContinueConfig {
  let content = fs.readFileSync(filepath, "utf8");
  const config = JSONC.parse(content) as unknown as SerializedContinueConfig;
  if (config.env && Array.isArray(config.env)) {
    const env = {
      ...process.env,
      ...getContinueDotEnv(),
    };

    config.env.forEach((envVar) => {
      if (envVar in env) {
        content = (content as any).replaceAll(
          new RegExp(`"${envVar}"`, "g"),
          `"${env[envVar]}"`,
        );
      }
    });
  }

  return JSONC.parse(content) as unknown as SerializedContinueConfig;
}

const configMergeKeys = {
  models: (a: any, b: any) => a.title === b.title,
  slashCommands: (a: any, b: any) => a.name === b.name,
  customCommands: (a: any, b: any) => a.name === b.name,
};

function loadSerializedConfig(
  workspaceConfigs: ContinueRcJson[],
  ideSettings: IdeSettings,
  overrideConfigJson: SerializedContinueConfig | undefined,
  ide: IDE,
): ConfigResult<SerializedContinueConfig> {
  let config: SerializedContinueConfig = overrideConfigJson!;
  if (!config) {
    try {
      config = resolveSerializedConfig(getConfigJsonPath());
    } catch (e) {
      throw new Error(`Failed to parse config.json: ${e}`);
    }
  }

  const errors = validateConfig(config);

  if (errors?.some((error) => error.fatal)) {
    return {
      errors,
      config: undefined,
      configLoadInterrupted: true,
    };
  }

  if (config.allowAnonymousTelemetry === undefined) {
    config.allowAnonymousTelemetry = true;
  }

  if (ideSettings.remoteConfigServerUrl) {
    try {
      const remoteConfigJson = resolveSerializedConfig(
        getConfigJsonPathForRemote(ideSettings.remoteConfigServerUrl),
      );
      config = mergeJson(config, remoteConfigJson, "merge", configMergeKeys);
    } catch (e) {
      console.warn("Error loading remote config: ", e);
    }
  }

  for (const workspaceConfig of workspaceConfigs) {
    config = mergeJson(
      config,
      workspaceConfig,
      workspaceConfig.mergeBehavior,
      configMergeKeys,
    );
  }

  if (os.platform() === "linux" && !isSupportedLanceDbCpuTargetForLinux(ide)) {
    config.disableIndexing = true;
  }

  return { config, errors, configLoadInterrupted: false };
}

async function serializedToIntermediateConfig(
  initial: SerializedContinueConfig,
  ide: IDE,
): Promise<Config> {
  // DEPRECATED - load custom slash commands
  const slashCommands: SlashCommandWithSource[] = [];
  for (const command of initial.customCommands || []) {
    slashCommands.push(convertCustomCommandToSlashCommand(command));
  }

  // DEPRECATED - load slash commands from v1 prompt files
  // NOTE: still checking the v1 default .prompts folder for slash commands
  const promptFiles = await getAllPromptFiles(
    ide,
    initial.experimental?.promptPath,
    true,
  );

  for (const file of promptFiles) {
    const slashCommand = slashCommandFromPromptFile(file.path, file.content);
    if (slashCommand) {
      slashCommands.push(slashCommand);
    }
  }

  const config: Config = {
    ...initial,
    slashCommands,
  };

  return config;
}

// Merge request options set for entire config with model specific options
function applyRequestOptionsToModels(
  models: BaseLLM[],
  config: Config,
  roles: ModelRole[] | undefined = undefined,
) {
  // Prepare models
  for (const model of models) {
    model.requestOptions = {
      ...config.requestOptions,
      ...model.requestOptions,
    };
    if (roles !== undefined) {
      model.roles = model.roles ?? roles;
    }
  }
}

/** Only difference between intermediate and final configs is the `models` array */
async function intermediateToFinalConfig({
  config,
  ide,
  ideSettings,
  uniqueId,
  llmLogger,
  loadPromptFiles = true,
}: {
  config: Config;
  ide: IDE;
  ideSettings: IdeSettings;
  uniqueId: string;
  llmLogger: ILLMLogger;
  loadPromptFiles?: boolean;
}): Promise<{ config: ContinueConfig; errors: ConfigValidationError[] }> {
  const errors: ConfigValidationError[] = [];
  const workspaceDirs = await ide.getWorkspaceDirs();
  const getUriFromPath = (path: string) => {
    return resolveRelativePathInDir(path, ide, workspaceDirs);
  };
  // Auto-detect models
  let models: BaseLLM[] = [];
  await Promise.all(
    config.models.map(async (desc) => {
      const llm = await llmFromDescription(
        desc,
        ide.readFile.bind(ide),
        getUriFromPath,
        uniqueId,
        ideSettings,
        llmLogger,
        config.completionOptions,
      );
      if (!llm || llm.unavailable) {
        return;
      }

      if (llm.model === "AUTODETECT") {
        try {
          const modelNames = await llm.listModels();
          const detectedModels = await Promise.all(
            modelNames.map(async (modelName) => {
              return await llmFromDescription(
                {
                  ...desc,
                  model: modelName,
                  title: modelName,
                  isFromAutoDetect: true,
                },
                ide.readFile.bind(ide),
                getUriFromPath,
                uniqueId,
                ideSettings,
                llmLogger,
                copyOf(config.completionOptions),
              );
            }),
          );
          models.push(
            ...(detectedModels.filter(
              (x) => typeof x !== "undefined",
            ) as BaseLLM[]),
          );
        } catch (e) {
          warnModelListingFailure(llm.originName ?? desc.title, e);
        }
      } else {
        models.push(llm);
      }
    }),
  );

  applyRequestOptionsToModels(models, config, [
    "chat",
    "apply",
    "edit",
    "summarize",
  ]); // Default to chat role if not specified
  // Same endpoint + model via app settings and a managed SSH tunnel is
  // one remote model; never list the config copy as Local.
  models = dedupeSshDuplicates(models);

  // Tab autocomplete model
  const tabAutocompleteModels: BaseLLM[] = [];
  if (config.tabAutocompleteModel) {
    const autocompleteConfigs = Array.isArray(config.tabAutocompleteModel)
      ? config.tabAutocompleteModel
      : [config.tabAutocompleteModel];

    await Promise.all(
      autocompleteConfigs.map(async (desc) => {
        const llm = await llmFromDescription(
          desc,
          ide.readFile.bind(ide),
          getUriFromPath,
          uniqueId,
          ideSettings,
          llmLogger,
          config.completionOptions,
        );
        if (llm) {
          tabAutocompleteModels.push(llm);
        }
      }),
    );
  }

  applyRequestOptionsToModels(tabAutocompleteModels, config);

  // Legacy context/docs entries are ignored, never rewritten.
  const legacyEntries = Array.isArray(config.contextProviders)
    ? config.contextProviders
    : [];
  errors.push(
    ...legacyContextEntryErrors(
      legacyEntries.map((entry: any) => entry?.name ?? entry?.provider),
    ),
    ...legacyDocsEntryErrors(
      Array.isArray(config.docs) ? config.docs : undefined,
    ),
  );

  // Embeddings Provider
  function getEmbeddingsILLM(
    embedConfig: EmbeddingsProviderDescription | undefined,
  ): ILLM | null {
    if (embedConfig) {
      const { provider, ...options } = embedConfig;
      if (provider === "transformers.js") {
        return new TransformersJsEmbeddingsProvider();
      } else {
        const cls = LLMClasses.find((c) => c.providerName === provider);
        if (cls) {
          const llmOptions: LLMOptions = {
            model: options.model ?? "UNSPECIFIED",
            ...options,
          };
          return new cls(llmOptions);
        } else {
          errors.push({
            fatal: false,
            message: `Embeddings provider ${provider} not found`,
          });
        }
      }
    }
    return new TransformersJsEmbeddingsProvider();
  }
  const newEmbedder = getEmbeddingsILLM(config.embeddingsProvider);

  // Reranker
  function getRerankingILLM(
    rerankingConfig: RerankerDescription | undefined,
  ): ILLM | null {
    if (!rerankingConfig) {
      return null;
    }
    const { name, params } = rerankingConfig;
    if (name === "llm") {
      const llm = models.find((model) => model.title === params?.modelTitle);
      if (!llm) {
        errors.push({
          fatal: false,
          message: `Unknown reranking model ${params?.modelTitle}`,
        });
        return null;
      } else {
        return new LLMReranker(llm);
      }
    } else {
      const cls = LLMClasses.find((c) => c.providerName === name);
      if (cls) {
        const llmOptions: LLMOptions = {
          model: params?.model ?? "UNSPECIFIED",
          ...params,
        };
        return new cls(llmOptions);
      } else {
        errors.push({
          fatal: false,
          message: `Unknown reranking provider ${name}`,
        });
      }
    }
    return null;
  }
  const newReranker = getRerankingILLM(config.reranker);

  const {
    contextProviders: _legacyContextProviders,
    docs: _legacyDocs,
    ...configWithoutLegacy
  } = config;
  const continueConfig: ContinueConfig = {
    ...configWithoutLegacy,
    tools: getBaseToolDefinitions(),
    mcpServerStatuses: [],
    slashCommands: config.slashCommands ?? [],
    modelsByRole: {
      chat: models,
      edit: models,
      apply: models,
      summarize: models,
      autocomplete: [...tabAutocompleteModels],
      embed: newEmbedder ? [newEmbedder] : [],
      rerank: newReranker ? [newReranker] : [],
    },
    selectedModelByRole: {
      chat: null, // Not implemented (uses GUI defaultModel)
      edit: null,
      apply: null,
      embed: newEmbedder ?? null,
      autocomplete: null,
      rerank: newReranker ?? null,
      summarize: null, // Not implemented
    },
    rules: [],
  };

  if (config.systemMessage) {
    continueConfig.rules.unshift({
      rule: config.systemMessage,
      source: "json-systemMessage",
    });
  }

  // Trigger MCP server refreshes (Config is reloaded again once connected!)
  const mcpManager = MCPManagerSingleton.getInstance();

  {
    const mcpOptions: InternalMcpOptions[] = (
      config.experimental?.modelContextProtocolServers ?? []
    ).map((server, index) => ({
      id: `continue-mcp-server-${index + 1}`,
      name: `MCP Server`,
      requestOptions: mergeConfigYamlRequestOptions(
        server.transport.type !== "stdio"
          ? server.transport.requestOptions
          : undefined,
        config.requestOptions,
      ),
      ...server.transport,
    }));
    const { errors: jsonMcpErrors, mcpServers } = await loadJsonMcpConfigs(
      ide,
      true,
      config.requestOptions,
    );
    errors.push(...jsonMcpErrors);
    mcpOptions.push(...mcpServers);
    mcpManager.setConnections(
      await filterUntrustedWorkspaceServers(ide, mcpOptions, errors),
      false,
      { ide },
    );
  }

  // Handle experimental modelRole config values for apply and edit
  const inlineEditModel = getModelByRole(continueConfig, "inlineEdit")?.title;
  if (inlineEditModel) {
    const match = continueConfig.modelsByRole.chat.find(
      (m) => m.title === inlineEditModel,
    );
    if (match) {
      continueConfig.selectedModelByRole.edit = match;
      continueConfig.modelsByRole.edit = [match]; // The only option if inlineEdit role is set
    } else {
      errors.push({
        fatal: false,
        message: `experimental.modelRoles.inlineEdit model title ${inlineEditModel} not found in models array`,
      });
    }
  }

  const applyBlockModel = getModelByRole(
    continueConfig,
    "applyCodeBlock",
  )?.title;
  if (applyBlockModel) {
    const match = continueConfig.modelsByRole.chat.find(
      (m) => m.title === applyBlockModel,
    );
    if (match) {
      continueConfig.selectedModelByRole.apply = match;
      continueConfig.modelsByRole.apply = [match]; // The only option if applyCodeBlock role is set
    } else {
      errors.push({
        fatal: false,
        message: `experimental.modelRoles.applyCodeBlock model title ${inlineEditModel} not found in models array`,
      });
    }
  }

  // Add transformers JS to the embed models list if not already added
  if (
    !continueConfig.modelsByRole.embed.find(
      (m) => m.providerName === "transformers.js",
    )
  ) {
    continueConfig.modelsByRole.embed.push(
      new TransformersJsEmbeddingsProvider(),
    );
  }

  return { config: continueConfig, errors };
}

/** Drop secret-bearing headers from UI payloads (hasKey covers presence). */
function scrubSecretHeaders(
  requestOptions: ILLM["requestOptions"],
): ILLM["requestOptions"] {
  const headers = (requestOptions as any)?.headers;
  if (!headers || typeof headers !== "object") {
    return requestOptions;
  }
  const scrubbed = { ...headers };
  for (const key of Object.keys(scrubbed)) {
    if (/^(authorization|x-api-key|api-key)$/i.test(key)) {
      delete scrubbed[key];
    }
  }
  return { ...requestOptions, headers: scrubbed };
}

function llmToSerializedModelDescription(llm: ILLM): ModelDescription {
  return {
    provider: llm.providerName,
    underlyingProviderName: llm.underlyingProviderName,
    model: llm.model,
    title: llm.title ?? llm.model,
    // PR-1.3: hasKey only in UI payloads, never the resolved key.
    hasKey: llm.apiKey === undefined ? undefined : llm.apiKey !== "",
    apiBase: llm.apiBase,
    origin: llm.origin,
    originName: llm.originName,
    unavailable: llm.unavailable,
    contextLength: llm.effectiveContextLength,
    trainedContextLength: llm.trainedContextLength,
    loadedContextLength: llm.loadedContextLength,
    configuredContextLength: llm.configuredContextLength,
    effectiveContextLength: llm.effectiveContextLength,
    template: llm.template,
    completionOptions: llm.completionOptions,
    baseAgentSystemMessage: llm.baseAgentSystemMessage,
    basePlanSystemMessage: llm.basePlanSystemMessage,
    baseChatSystemMessage: llm.baseChatSystemMessage,
    requestOptions: scrubSecretHeaders(llm.requestOptions),
    promptTemplates: serializePromptTemplates(llm.promptTemplates),
    capabilities: llm.capabilities,
    roles: llm.roles,
    configurationStatus: llm.getConfigurationStatus(),
    apiKeyLocation: llm.apiKeyLocation,
    envSecretLocations: llm.envSecretLocations,
    sourceFile: llm.sourceFile,
    isFromAutoDetect: llm.isFromAutoDetect,
    toolOverrides: llm.toolOverrides,
  };
}

async function finalToBrowserConfig(
  final: ContinueConfig,
  ide: IDE,
): Promise<BrowserSerializedContinueConfig> {
  return {
    allowAnonymousTelemetry: final.allowAnonymousTelemetry,
    completionOptions: final.completionOptions,
    slashCommands: final.slashCommands,
    disableIndexing: final.disableIndexing,
    disableSessionTitles: final.disableSessionTitles,
    // userToken intentionally omitted: UI payloads carry no secrets.
    ui: final.ui,
    experimental: final.experimental,
    rules: final.rules,
    tools: final.tools.map(serializeTool),
    mcpServerStatuses: final.mcpServerStatuses,
    tabAutocompleteOptions: final.tabAutocompleteOptions,
    modelsByRole: Object.fromEntries(
      Object.entries(final.modelsByRole).map(([k, v]) => [
        k,
        v.map(llmToSerializedModelDescription),
      ]),
    ) as Record<ModelRole, ModelDescription[]>, // TODO better types here
    selectedModelByRole: Object.fromEntries(
      Object.entries(final.selectedModelByRole).map(([k, v]) => [
        k,
        v ? llmToSerializedModelDescription(v) : null,
      ]),
    ) as Record<ModelRole, ModelDescription | null>, // TODO better types here
    // data not included here because client doesn't need
  };
}

function getUnusedConfigTsErrors(): ConfigValidationError[] {
  const configTsPath = getConfigTsPath();
  if (
    !fs.existsSync(configTsPath) ||
    fs.readFileSync(configTsPath, "utf8").trim() ===
      DEFAULT_CONFIG_TS_CONTENTS.trim()
  ) {
    return [];
  }
  return [
    {
      fatal: false,
      message: `${configTsPath} is no longer used. Move its settings to app settings, then delete the file.`,
    },
  ];
}

async function loadContinueConfigFromJson(
  ide: IDE,
  ideSettings: IdeSettings,
  uniqueId: string,
  llmLogger: ILLMLogger,
  overrideConfigJson: SerializedContinueConfig | undefined,
): Promise<ConfigResult<ContinueConfig>> {
  const workspaceConfigs = await getWorkspaceRcConfigs(ide);
  // Serialized config
  let {
    config: serialized,
    errors,
    configLoadInterrupted,
  } = loadSerializedConfig(
    workspaceConfigs,
    ideSettings,
    overrideConfigJson,
    ide,
  );

  if (!serialized || configLoadInterrupted) {
    return { errors, config: undefined, configLoadInterrupted: true };
  }

  // Apply shared config
  // TODO: override several of these values with user/org shared config
  const sharedConfig = new GlobalContext().getSharedConfig();
  const withShared = modifyAnyConfigWithSharedConfig(serialized, sharedConfig);

  // Convert serialized to intermediate config
  const intermediate = await serializedToIntermediateConfig(withShared, ide);

  // Convert to final config format
  const { config: finalConfig, errors: finalErrors } =
    await intermediateToFinalConfig({
      config: intermediate,
      ide,
      ideSettings,
      uniqueId,
      llmLogger,
    });
  return {
    config: finalConfig,
    errors: [...(errors ?? []), ...finalErrors, ...getUnusedConfigTsErrors()],
    configLoadInterrupted: false,
  };
}

export {
  finalToBrowserConfig,
  loadContinueConfigFromJson,
  type BrowserSerializedContinueConfig,
};
