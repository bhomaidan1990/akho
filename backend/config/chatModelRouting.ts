import {
  routeModel,
  RoutableModel,
  RoutingDecision,
  RoutingRequirements,
} from "@continuedev/shared/llm/modelRouter";
import { modelSelectionKey } from "@continuedev/shared/llm/modelSelection";
import { LLMConfigurationStatuses } from "@continuedev/shared/llm/constants";

import { ChatMessage, ContinueConfig, ILLM } from "..";
import { withChatModel } from "./selectedModels";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * Origin from existing metadata only: an SSH origin marker, or the
 * configured API base host. No provider name table, so a provider
 * pointed at a loopback endpoint is local and a remote endpoint is
 * cloud regardless of which provider class serves it. Missing or
 * malformed API base stays unknown.
 */
function modelOrigin(model: ILLM): RoutableModel["origin"] {
  if (model.origin === "ssh") {
    return "ssh";
  }
  if (!model.apiBase) {
    return "unknown";
  }
  try {
    const host = new URL(model.apiBase).hostname.toLowerCase();
    return LOOPBACK_HOSTS.has(host) ? "local" : "cloud";
  } catch {
    return "unknown";
  }
}

function knownContextLength(model: ILLM): number | undefined {
  // BaseLLM.contextLength falls back to a default when unknown, which
  // would invent capacity. The raw field keeps unknown unknown so
  // routing fails closed. Plain description objects carry the field
  // directly.
  const raw = (model as { _contextLength?: number })._contextLength;
  if (raw !== undefined || "_contextLength" in model) {
    return raw;
  }
  return model.contextLength;
}

function modelHealthy(model: ILLM): boolean | undefined {
  try {
    return model.getConfigurationStatus() === LLMConfigurationStatuses.VALID;
  } catch {
    return undefined;
  }
}

/**
 * Map one configured chat model into the router contract using only
 * existing metadata: selection identity, explicit or provider-probed
 * capabilities, known context length, configuration health, and
 * origin. Capability support is never inferred from the model name,
 * so missing tool or vision metadata stays undefined and fails
 * closed when a request requires it. Tier and pricing have no
 * existing metadata source yet, so they stay undefined rather than
 * being invented.
 */
export function toRoutableModel(model: ILLM): RoutableModel {
  return {
    id: modelSelectionKey(model),
    origin: modelOrigin(model),
    contextLength: knownContextLength(model),
    capabilities: {
      toolUse: model.capabilities?.tools,
      imageInput: model.capabilities?.uploadImage,
    },
    healthy: modelHealthy(model),
  };
}

function messageText(message: ChatMessage): string {
  if (typeof message.content === "string") {
    return message.content;
  }
  return message.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
}

export function routingRequirementsForChat(input: {
  messages: ChatMessage[];
  tools?: unknown[];
  maxTokens?: number;
}): RoutingRequirements {
  const textChars = input.messages.reduce(
    (sum, message) => sum + messageText(message).length,
    0,
  );
  const imageCount = input.messages.reduce(
    (sum, message) =>
      sum +
      (Array.isArray(message.content)
        ? message.content.filter((part) => part.type === "imageUrl").length
        : 0),
    0,
  );
  const toolChars = input.tools?.length
    ? JSON.stringify(input.tools).length
    : 0;
  return {
    requiresTools: !!input.tools?.length,
    requiresVision: imageCount > 0,
    // Deterministic size estimate only. Exact tokenization is
    // model-specific and happens later in context assembly.
    estimatedInputTokens:
      Math.ceil((textChars + toolChars) / 4) + imageCount * 1024,
    outputReserveTokens: input.maxTokens ?? 4096,
  };
}

export interface RoutedChatSelection {
  config: ContinueConfig;
  decision?: RoutingDecision;
}

/**
 * The chat model selection seam used by llm/streamChat and
 * llm/compileChat.
 *
 * Flag off: existing behavior exactly, the pinned run modelKey wins
 * through withChatModel, otherwise the configured selected model.
 *
 * Flag on: the pinned run modelKey is an explicit per-run selection
 * and retains precedence, validated fail-closed by the router
 * instead of being silently substituted. Without a pinned key,
 * automatic routing chooses among the configured chat models and
 * the decision changes the model that actually executes. No
 * eligible model, or a cloud model that still needs approval, is an
 * actionable error rather than an ineligible fallback.
 */
export function selectRoutedChatConfig(
  config: ContinueConfig,
  pinnedModelKey: string | undefined,
  requirements: RoutingRequirements,
): RoutedChatSelection {
  if (!config.experimental?.enableModelRouting) {
    return { config: withChatModel(config, pinnedModelKey) };
  }

  const models = config.modelsByRole.chat;
  const decision = routeModel({
    enabled: true,
    models: models.map(toRoutableModel),
    pinnedModelId: pinnedModelKey,
    defaultModelId: config.selectedModelByRole.chat
      ? modelSelectionKey(config.selectedModelByRole.chat)
      : undefined,
    requirements,
  });

  if (decision.status !== "selected" || !decision.modelId) {
    throw new Error(`Model routing: ${decision.reason}`);
  }

  const chat = models.find(
    (model) => modelSelectionKey(model) === decision.modelId,
  );
  if (!chat) {
    throw new Error(
      `Model routing: selected model "${decision.modelId}" is no longer configured.`,
    );
  }
  return {
    config: {
      ...config,
      selectedModelByRole: { ...config.selectedModelByRole, chat },
    },
    decision,
  };
}
