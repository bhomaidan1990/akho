import { MCPServerStatus, ModelDescription, Tool } from "@continuedev/shared";
import { mcpPresetToolModalities } from "@continuedev/shared/context/mcp/mcpPresets";
import {
  deriveMcpModelCapability,
  resolveMcpToolModalities,
  type McpModelCapability,
  type ResolvedMcpToolModalities,
} from "@continuedev/shared/context/mcp/mcpToolModalities";
import { modelSupportsImages } from "@continuedev/shared/llm/modelCapabilities";
import {
  deriveModelKindClass,
  type ModelKindClass,
} from "@continuedev/shared/llm/modelKind";
import { modelSupportsNativeTools } from "@continuedev/shared/llm/toolSupport";

function modelSeesImages(model: ModelDescription | null | undefined): boolean {
  return (
    !!model &&
    modelSupportsImages(
      model.provider,
      model.model,
      model.title,
      model.capabilities,
    )
  );
}

/**
 * Frontend adapter for the shared capability derivation contract
 * (issue 446): chat vision and describer vision stay separate
 * booleans, and missing models read as both false instead of
 * crashing or skipping the gate.
 */
export function mcpModelCapabilityForModels(
  chatModel: ModelDescription | null | undefined,
  chatModels: ModelDescription[] | null | undefined,
  imageDescriptionTitle: string | undefined,
): McpModelCapability {
  const describer =
    imageDescriptionTitle && Array.isArray(chatModels)
      ? chatModels.find((model) => model.title === imageDescriptionTitle)
      : undefined;
  return deriveMcpModelCapability({
    chatSeesImages: modelSeesImages(chatModel),
    describerSeesImages: modelSeesImages(describer),
  });
}

/**
 * Frontend modality resolution for one MCP tool (issue 446): the
 * server status snapshot is the live source in the GUI, so resolve
 * from its tool declaration and preset invocation first. The
 * configured tool snapshot is the fallback, then the tool metadata
 * and input schema. A known image tool therefore fails closed even
 * when its configured snapshot carries no modalities, while a
 * known text neighbour still resolves to text.
 */
export function resolveFrontendMcpToolModalities(
  tool: Tool,
  serverId: string,
  toolName: string,
  serverStatuses: MCPServerStatus[] | null | undefined,
): ResolvedMcpToolModalities {
  const server = Array.isArray(serverStatuses)
    ? serverStatuses.find((candidate) => candidate.id === serverId)
    : undefined;
  const statusTool = server?.tools?.find(
    (candidate) => candidate.name === toolName,
  );
  if (server && statusTool) {
    return resolveMcpToolModalities(
      statusTool,
      mcpPresetToolModalities(server, toolName),
    );
  }
  if (tool.mcpModalities) {
    return tool.mcpModalities;
  }
  return resolveMcpToolModalities(
    {
      _meta: tool.mcpMeta as Record<string, unknown> | undefined,
      inputSchema: tool.function.parameters,
    },
    server ? mcpPresetToolModalities(server, toolName) : undefined,
  );
}

/**
 * Frontend adapter for the shared model kind derivation (issue
 * #477): location from provider, apiBase, and SSH origin, tool
 * mode from the same native-tool contract the stream uses, with
 * onlyUseSystemMessageTools forcing system-message mode. Missing
 * model derives "unknown" and never changes policy. The model
 * name is an input to the existing tool-support contract only and
 * is never part of the returned class.
 */
export function modelKindForModel(
  model: ModelDescription | null | undefined,
  onlyUseSystemMessageTools?: boolean,
): ModelKindClass {
  if (!model) return "unknown";
  return deriveModelKindClass({
    provider: model.provider,
    apiBase: model.apiBase,
    origin: model.origin,
    nativeTools: onlyUseSystemMessageTools
      ? false
      : modelSupportsNativeTools(model),
  });
}
