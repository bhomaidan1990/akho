import {
  CloudApprovalRequest,
  explainRoutingDecision,
  routeModel,
  RoutableModel,
  RoutingDecision,
  RoutingRequirements,
  RoutingTrace,
} from "@continuedev/shared/llm/modelRouter";
import { modelSelectionKey } from "@continuedev/shared/llm/modelSelection";
import { LLMConfigurationStatuses } from "@continuedev/shared/llm/constants";

import { ChatMessage, ContinueConfig, IDE, ILLM } from "..";
import { withChatModel } from "./selectedModels";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * Origin from existing metadata only: an SSH origin marker, or the
 * configured API base host. No provider name table, so a provider
 * pointed at a loopback endpoint is local and a remote endpoint is
 * cloud regardless of which provider class serves it. Missing or
 * malformed API base stays unknown.
 */
export function modelOrigin(model: ILLM): RoutableModel["origin"] {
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
  // would invent capacity. knownContextLength keeps unknown unknown
  // so routing fails closed.
  if ("knownContextLength" in model) {
    return model.knownContextLength;
  }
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
 * closed when a request requires it. Tier and pricing come only
 * from explicit routing metadata in model config, never from model
 * or provider names, and stay undefined when not supplied.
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
    tier: model.routing?.tier,
    pricing: model.routing?.pricing,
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
  taskType?: RoutingRequirements["taskType"];
  risk?: RoutingRequirements["risk"];
  advisoryTier?: RoutingRequirements["advisoryTier"];
  advisoryScore?: number;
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
    taskType: input.taskType,
    risk: input.risk,
    advisoryTier: input.advisoryTier,
    advisoryScore: input.advisoryScore,
  };
}

export interface RoutedChatSelection {
  config: ContinueConfig;
  decision?: RoutingDecision;
  /** Bounded decision trace, present only when routing and trace are on. */
  trace?: RoutingTrace;
  /** Concise why-selected or why-excluded explanation for the run surface. */
  explanation?: string;
  /**
   * True when automatic routing changed the model away from the
   * configured default, or a denied cloud approval fell back. The
   * explanation is shown to the user only then, so normal explicit
   * or pinned selection stays quiet.
   */
  showExplanation?: boolean;
}

function mergedRequirementsFor(
  config: ContinueConfig,
  requirements: RoutingRequirements,
): RoutingRequirements {
  const policy = config.experimental?.modelRouting ?? {};
  return {
    ...requirements,
    preferredTier: requirements.preferredTier ?? policy.preferredTier,
    taskType: requirements.taskType ?? policy.taskType,
    risk: requirements.risk ?? policy.risk,
    allowedOrigins: requirements.allowedOrigins ?? policy.allowedOrigins,
    maxCost: requirements.maxCost ?? policy.maxCost,
    maxPricingAgeDays:
      requirements.maxPricingAgeDays ?? policy.maxPricingAgeDays,
    pricingReferenceTime:
      requirements.pricingReferenceTime ??
      (policy.maxPricingAgeDays !== undefined
        ? new Date().toISOString()
        : undefined),
  };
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
  const mergedRequirements = mergedRequirementsFor(config, requirements);
  const decision = routeModel({
    enabled: true,
    models: models.map(toRoutableModel),
    pinnedModelId: pinnedModelKey,
    defaultModelId: config.selectedModelByRole.chat
      ? modelSelectionKey(config.selectedModelByRole.chat)
      : undefined,
    requirements: mergedRequirements,
  });

  if (decision.status !== "selected" || !decision.modelId) {
    throw new Error(
      config.experimental?.enableModelRoutingTrace === false
        ? `Model routing: ${decision.reason}`
        : explainRoutingDecision(decision),
    );
  }

  const chat = models.find(
    (model) => modelSelectionKey(model) === decision.modelId,
  );
  if (!chat) {
    throw new Error(
      `Model routing: selected model "${decision.modelId}" is no longer configured.`,
    );
  }
  const traceEnabled = config.experimental?.enableModelRoutingTrace !== false;
  const defaultKey = config.selectedModelByRole.chat
    ? modelSelectionKey(config.selectedModelByRole.chat)
    : undefined;
  return {
    config: {
      ...config,
      selectedModelByRole: { ...config.selectedModelByRole, chat },
    },
    decision,
    trace: traceEnabled ? decision.trace : undefined,
    explanation: traceEnabled ? explainRoutingDecision(decision) : undefined,
    showExplanation:
      traceEnabled &&
      decision.source === "automatic" &&
      (decision.modelId !== defaultKey ||
        decision.trace.approvalState === "denied"),
  };
}

/**
 * Emit the bounded routing trace to the backend log (Logs surface)
 * and, only when automatic routing changed the model or fell back
 * after a denied approval, show the concise explanation as an info
 * toast at the run surface. No new dashboard, no prompt content, no
 * credentials in the trace. Flag off or trace off: silent no-op, so
 * neighboring chat behavior is unchanged.
 */
export function reportRoutingSelection(
  selection: RoutedChatSelection,
  ide: IDE,
): void {
  if (!selection.trace) {
    return;
  }
  console.info(`[model-routing] ${JSON.stringify(selection.trace)}`);
  if (selection.showExplanation && selection.explanation) {
    void ide.showToast("info", selection.explanation);
  }
}

export type CloudApprovalHandler = (
  request: CloudApprovalRequest,
) => Promise<boolean>;

/**
 * Approval-aware selection. When routing picks a paid or
 * unknown-origin model, the handler is asked with the model, origin,
 * reason, and cost class. Approval reroutes with approval recorded
 * and must select the same model, never a different paid model.
 * Denial, timeout, or handler failure reroutes as denied, which
 * falls back to an eligible local or SSH model or blocks with the
 * denial reason. No silent cloud or paid escalation.
 */
export async function selectRoutedChatConfigWithApproval(
  config: ContinueConfig,
  pinnedModelKey: string | undefined,
  requirements: RoutingRequirements,
  requestApproval: CloudApprovalHandler,
): Promise<RoutedChatSelection> {
  if (!config.experimental?.enableModelRouting) {
    return selectRoutedChatConfig(config, pinnedModelKey, requirements);
  }
  let first: RoutedChatSelection;
  try {
    first = selectRoutedChatConfig(config, pinnedModelKey, requirements);
    return first;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      !message.includes("approval required before use") &&
      !message.includes("requires approval before use")
    ) {
      throw error;
    }
  }
  // Recompute the decision to recover the typed approval request.
  const models = config.modelsByRole.chat;
  const decision = routeModel({
    enabled: true,
    models: models.map(toRoutableModel),
    pinnedModelId: pinnedModelKey,
    defaultModelId: config.selectedModelByRole.chat
      ? modelSelectionKey(config.selectedModelByRole.chat)
      : undefined,
    requirements: mergedRequirementsFor(config, requirements),
  });
  if (decision.status !== "approval-required" || !decision.approvalRequest) {
    throw new Error(`Model routing: ${decision.reason}`);
  }
  let approved = false;
  try {
    approved = await requestApproval(decision.approvalRequest);
  } catch {
    approved = false;
  }
  const settled = selectRoutedChatConfig(config, pinnedModelKey, {
    ...requirements,
    cloudApproval: approved ? "approved" : "denied",
  });
  if (approved && settled.decision?.modelId !== decision.modelId) {
    throw new Error(
      "Model routing: approved model changed after approval, no substitute was selected.",
    );
  }
  return settled;
}

/** Human-readable approval prompt naming model, origin, reason, cost. */
export function cloudApprovalPrompt(request: CloudApprovalRequest): string {
  const cost =
    request.estimatedCost !== undefined
      ? ` Estimated cost ${request.estimatedCost.toFixed(4)}` +
        (request.pricingSource
          ? ` from ${request.pricingSource}` +
            (request.pricingAsOf ? ` as of ${request.pricingAsOf}` : "")
          : "") +
        "."
      : " Cost is unknown, no pricing metadata was supplied.";
  return (
    `Model routing wants to use ${request.modelId} ` +
    `(origin ${request.origin}, cost class ${request.costClass}). ` +
    `${request.reason}.${cost} Allow this cloud or paid model for this request?`
  );
}
