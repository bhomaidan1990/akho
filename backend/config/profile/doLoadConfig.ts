import fs from "fs";

import {
  AssistantUnrolled,
  ConfigResult,
  ConfigValidationError,
  PackageIdentifier,
} from "../yaml-schema";

import {
  ContinueConfig,
  IDE,
  ILLMLogger,
  RuleWithSource,
  SerializedContinueConfig,
  SlashCommandDescWithSource,
  Tool,
} from "../../";
import { stringifyMcpPrompt } from "../../commands/slash/mcpSlashCommand";
import { convertRuleBlockToSlashCommand } from "../../commands/slash/ruleBlockSlashCommand";
import { MCPManagerSingleton } from "../../context/mcp/MCPManagerSingleton";
import MCPContextProvider from "../../context/providers/MCPContextProvider";
import { initSlashCommand } from "../../promptFiles/initPrompt";
import { getConfigDependentToolDefinitions } from "../../tools";
import { encodeMCPToolUri } from "../../tools/callTool";
import { getMCPToolName } from "@continuedev/shared/tools/mcpToolName";
import {
  isMcpToolReadOnly,
  mcpPresetToolModalities,
  mcpSessionRecoveryForServer,
} from "@continuedev/shared/context/mcp/mcpPresets";
import {
  maskMcpSessionRecoveryForDisplay,
  mcpSessionRecoveryMetadataHash,
} from "@continuedev/shared/context/mcp/mcpSessionRecovery";
import { resolveMcpToolModalities } from "@continuedev/shared/context/mcp/mcpToolModalities";
import { GlobalContext } from "../../util/GlobalContext";
import { getConfigJsonPath, getConfigYamlPath } from "../../util/paths";
import { localPathOrUriToPath } from "../../util/pathToUri";
import { IdeInfoService } from "../../util/IdeInfoService";
import { TTS } from "../../util/tts";
import { getWorkspaceContinueRuleDotFiles } from "../getWorkspaceContinueRuleDotFiles";
import { loadContinueConfigFromJson } from "../load";
import { CodebaseRulesCache } from "../markdown/loadCodebaseRules";
import { loadMarkdownRules } from "../markdown/loadMarkdownRules";
import { migrateJsonSharedConfig } from "../migrateSharedConfig";
import { rectifySelectedModelsFromGlobalContext } from "../selectedModels";
import { loadContinueConfigFromYaml } from "../yaml/loadYaml";
import { resolveToolOutputCompressionSettings } from "../../compression/settings";

async function loadRules(ide: IDE) {
  const rules: RuleWithSource[] = [];
  const errors = [];

  // Add rules from .continuerules files
  const { rules: yamlRules, errors: continueRulesErrors } =
    await getWorkspaceContinueRuleDotFiles(ide);
  rules.unshift(...yamlRules);
  errors.push(...continueRulesErrors);

  // Add rules from markdown files in .continue/rules
  const { rules: markdownRules, errors: markdownRulesErrors } =
    await loadMarkdownRules(ide);
  rules.unshift(...markdownRules);
  errors.push(...markdownRulesErrors);

  // Add colocated rules from CodebaseRulesCache
  const codebaseRulesCache = CodebaseRulesCache.getInstance();
  rules.unshift(...codebaseRulesCache.rules);
  errors.push(...codebaseRulesCache.errors);

  return { rules, errors };
}

export default async function doLoadConfig(options: {
  ide: IDE;
  llmLogger: ILLMLogger;
  overrideConfigJson?: SerializedContinueConfig;
  overrideConfigYaml?: AssistantUnrolled;
  profileId: string;
  overrideConfigYamlByPath?: string;
  packageIdentifier: PackageIdentifier;
}): Promise<ConfigResult<ContinueConfig>> {
  const {
    ide,
    llmLogger,
    overrideConfigJson,
    overrideConfigYaml,
    profileId,
    overrideConfigYamlByPath,
    packageIdentifier,
  } = options;

  const ideInfo = await ide.getIdeInfo();
  const uniqueId = await ide.getUniqueId();
  const ideSettings = await ide.getIdeSettings();

  // Migrations for old config files
  // Removes
  const configJsonPath = getConfigJsonPath();
  if (fs.existsSync(configJsonPath)) {
    migrateJsonSharedConfig(configJsonPath, ide);
  }

  const configYamlPath = localPathOrUriToPath(
    overrideConfigYamlByPath || getConfigYamlPath(),
  );

  let newConfig: ContinueConfig | undefined;
  let errors: ConfigValidationError[] | undefined;
  let configLoadInterrupted = false;
  let configName: string | undefined;

  const hasPreReadContent =
    packageIdentifier.uriType === "file" &&
    packageIdentifier.content !== undefined;

  if (
    overrideConfigYaml ||
    hasPreReadContent ||
    fs.existsSync(configYamlPath)
  ) {
    const result = await loadContinueConfigFromYaml({
      ide,
      ideSettings,
      uniqueId,
      llmLogger,
      overrideConfigYaml,
      packageIdentifier,
    });
    newConfig = result.config;
    errors = result.errors;
    configLoadInterrupted = result.configLoadInterrupted;
    configName = result.configName;
  } else {
    const result = await loadContinueConfigFromJson(
      ide,
      ideSettings,
      uniqueId,
      llmLogger,
      overrideConfigJson,
    );
    newConfig = result.config;
    errors = result.errors;
    configLoadInterrupted = result.configLoadInterrupted;
  }

  if (configLoadInterrupted || !newConfig) {
    return {
      errors,
      config: newConfig,
      configLoadInterrupted: true,
      configName,
    };
  }

  // TODO using config result but result with non-fatal errors is an antipattern?
  // Remove ability have undefined errors, just have an array
  errors = [...(errors ?? [])];

  // Load rules and always include the RulesContextProvider
  const { rules, errors: rulesErrors } = await loadRules(ide);
  errors.push(...rulesErrors);
  newConfig.rules.unshift(...rules);

  // Convert invokable rules to slash commands
  for (const rule of newConfig.rules) {
    if (rule.invokable) {
      try {
        const slashCommand = convertRuleBlockToSlashCommand(rule);
        (newConfig.slashCommands ??= []).push(slashCommand);
      } catch (e) {
        errors.push({
          message: `Error converting invokable rule ${rule.name} to slash command: ${e instanceof Error ? e.message : e}`,
          fatal: false,
        });
      }
    }
  }

  newConfig.slashCommands.push(initSlashCommand);

  // Show deprecation warnings for providers
  const globalContext = new GlobalContext();
  newConfig.contextProviders.forEach((provider) => {
    if (provider.deprecationMessage) {
      const providerTitle = provider.description.title;
      const shownWarnings =
        globalContext.get("shownDeprecatedProviderWarnings") ?? {};
      if (!shownWarnings[providerTitle]) {
        void ide.showToast("warning", provider.deprecationMessage);
        globalContext.update("shownDeprecatedProviderWarnings", {
          ...shownWarnings,
          [providerTitle]: true,
        });
      }
    }
  });

  // Rectify model selections for each role
  newConfig = rectifySelectedModelsFromGlobalContext(newConfig, profileId);

  // Add things from MCP servers
  const mcpManager = MCPManagerSingleton.getInstance();
  const mcpServerStatuses = mcpManager.getStatuses();

  // Statuses are plain serializable snapshots; the adapter boundary
  // keeps the SDK client out of them (see mcpAdapter.ts).
  newConfig.mcpServerStatuses = mcpServerStatuses;

  for (const server of mcpServerStatuses) {
    if (server.status === "connected") {
      // Live options carry unmasked init arguments; status is masked
      // for the GUI. Tool metadata gets the masked copy plus a hash
      // of the real metadata for approval binding and pinning.
      const liveOptions =
        mcpManager.getConnection(server.id)?.options ?? server;
      const effectiveRecovery = mcpSessionRecoveryForServer(liveOptions);
      const serverTools: Tool[] = server.tools.map((tool) => ({
        displayTitle: server.name + " " + tool.name,
        function: {
          description: tool.description,
          name: getMCPToolName(server, tool),
          parameters: tool.inputSchema,
        },
        faviconUrl: server.faviconUrl,
        // MCP annotations are advisory; readOnlyHint opts this tool into Plan mode.
        readonly: isMcpToolReadOnly(liveOptions, tool),
        type: "function" as const,
        uri: encodeMCPToolUri(server.id, tool.name),
        group: server.name,
        originalFunctionName: tool.name,
        mcpMeta: tool._meta,
        mcpSessionRecovery: maskMcpSessionRecoveryForDisplay(effectiveRecovery),
        mcpSessionRecoveryHash:
          typeof effectiveRecovery === "object"
            ? mcpSessionRecoveryMetadataHash(effectiveRecovery)
            : undefined,
        // Resolved from the live tool and live server options so GUI
        // gating, discovery and backend enforcement start from the
        // same modalities (issue 446). Backend re-resolves live.
        mcpModalities: resolveMcpToolModalities(
          tool,
          mcpPresetToolModalities(liveOptions, tool.name),
        ),
      }));
      newConfig.tools.push(...serverTools);

      // Fetch MCP prompt content during config load
      const serverSlashCommands: SlashCommandDescWithSource[] =
        await Promise.all(
          server.prompts.map(async (prompt) => {
            let promptContent: string | undefined;

            // Prompts with required arguments cannot be fetched eagerly
            // (e.g. REA's investigation prompts); their content is
            // retrieved on invocation via mcp/getPrompt instead.
            if (prompt.arguments?.some((arg) => arg.required)) {
              return {
                name: prompt.name,
                description: prompt.description ?? "MCP Prompt",
                source: "mcp-prompt" as const,
                prompt: undefined,
                mcpServerName: server.id,
                mcpArgs: prompt.arguments,
              };
            }

            try {
              // Fetch the actual prompt content from the MCP server
              const mcpPromptResponse = await mcpManager.getPrompt(
                server.id,
                prompt.name,
                {}, // Empty args for now - TODO: handle prompt arguments
              );
              promptContent = stringifyMcpPrompt(mcpPromptResponse);
            } catch (error) {
              console.warn(
                `Failed to fetch MCP prompt content for ${prompt.name} from server ${server.name}:`,
                error,
              );
              // Keep promptContent as undefined so the UI can show a fallback
            }

            return {
              name: prompt.name,
              description: prompt.description ?? "MCP Prompt",
              source: "mcp-prompt",
              prompt: promptContent, // Store the actual prompt content
              mcpServerName: server.id, // Stable MCP connection id used to retrieve prompt
              mcpArgs: prompt.arguments,
            };
          }),
        );
      newConfig.slashCommands.push(...serverSlashCommands);

      const submenuItems = server.resources
        .map((resource) => ({
          title: resource.name,
          description: resource.description ?? resource.name,
          id: resource.uri,
          icon: server.faviconUrl,
        }))
        .concat(
          server.resourceTemplates.map((template) => ({
            title: template.name,
            description: template.description ?? template.name,
            id: template.uriTemplate,
            icon: server.faviconUrl,
          })),
        );
      if (submenuItems.length > 0) {
        const serverContextProvider = new MCPContextProvider({
          submenuItems,
          mcpId: server.id,
          serverName: server.name,
        });
        newConfig.contextProviders.push(serverContextProvider);
      }
    }
  }

  newConfig.tools.push(
    ...(await getConfigDependentToolDefinitions({
      configErrors: errors,
      rules: newConfig.rules,
      enableExperimentalTools:
        newConfig.experimental?.enableExperimentalTools ?? false,
      enableToolOutputCompression: resolveToolOutputCompressionSettings(
        newConfig.experimental,
      ).enabled,
      enableSkillCatalog: newConfig.experimental?.enableSkillCatalog,
      enableSubagentsPhaseA:
        newConfig.experimental?.enableSubagentsPhaseA ?? false,
      enableSubagentsPhaseB:
        newConfig.experimental?.enableSubagentsPhaseB ?? false,
      enableSubagentsPhaseC:
        newConfig.experimental?.enableSubagentsPhaseC ?? false,
      isRemote: await ide.isWorkspaceRemote(),
      modelName: newConfig.selectedModelByRole.chat?.model,
      ide,
    })),
  );

  // Detect duplicate tool names
  const counts: Record<string, number> = {};
  newConfig.tools.forEach((tool) => {
    if (counts[tool.function.name]) {
      counts[tool.function.name] = counts[tool.function.name] + 1;
    } else {
      counts[tool.function.name] = 1;
    }
  });

  Object.entries(counts).forEach(([toolName, count]) => {
    if (count > 1) {
      errors!.push({
        fatal: false,
        message: `Duplicate (${count}) tools named "${toolName}" detected. Permissions will conflict and usage may be unpredictable`,
      });
    }
  });

  const ruleCounts: Record<string, number> = {};
  newConfig.rules.forEach((rule) => {
    if (rule.name && !rule.scopeDirectory) {
      if (ruleCounts[rule.name]) {
        ruleCounts[rule.name] = ruleCounts[rule.name] + 1;
      } else {
        ruleCounts[rule.name] = 1;
      }
    }
  });

  Object.entries(ruleCounts).forEach(([ruleName, count]) => {
    if (count > 1) {
      errors!.push({
        fatal: false,
        message: `Duplicate (${count}) rules named "${ruleName}" detected. This may cause unexpected behavior`,
      });
    }
  });

  // Since it's a security concern we use OR behavior on false
  if (newConfig.allowAnonymousTelemetry !== false) {
    if ((await ide.isTelemetryEnabled()) === false) {
      newConfig.allowAnonymousTelemetry = false;
    }
  }

  // Setup IdeInfoService
  IdeInfoService.setup(uniqueId, ideInfo);

  // TODO: pass config to pre-load non-system TTS models
  await TTS.setup();

  return {
    config: newConfig,
    errors,
    configLoadInterrupted: false,
    configName,
  };
}
