import {
  ContextItem,
  McpUiState,
  ModelDescription,
  Tool,
  ToolCall,
  ToolExtras,
} from "..";
import { MCPManagerSingleton } from "../context/mcp/MCPManagerSingleton";
import { isMcpServerDisabled } from "../context/mcp/mcpDisabledStore";
import {
  activationDecisionForState,
  classifyMcpDiscoveryState,
} from "../context/mcp/mcpDiscovery";
import { getUntrustedWorkspaceServers } from "../context/mcp/workspaceTrust";
import { findMcpPreset } from "@continuedev/shared/context/mcp/mcpPresets";
import {
  classifyMcpToolFailure,
  presetFromServerUrl,
  type McpErrorClassification,
  type McpFailingFieldContext,
  type McpFailureSchemaContext,
  type McpPresetId,
  type McpSessionRecoveryCapability,
} from "../context/mcp/mcpErrorClassification";
import {
  duplicateBlockedMessage,
  hashToolArguments,
  mcpDuplicateGuard,
} from "../context/mcp/mcpDuplicateGuard";
import {
  failureSignature,
  mcpValidationLoopGuard,
  validationSignature,
} from "../context/mcp/mcpValidationLoopGuard";
import {
  buildMcpLoopStop,
  currentMcpLoopStop,
  mcpLoopBudgetExhausted,
  normalizeMcpLoopIdentity,
  recordMcpLoopFailure,
} from "../context/mcp/mcpLoopRecovery";
import { mcpSessionRecoveryGuard } from "../context/mcp/mcpSessionRecoveryGuard";
import {
  isMcpToolReadOnly,
  mcpPresetToolModalities,
  mcpSessionRecoveryForServer,
} from "@continuedev/shared/context/mcp/mcpPresets";
import {
  computeMcpSessionRecoveryApprovalBinding,
  isMcpSessionBoundTool,
} from "@continuedev/shared/context/mcp/mcpSessionRecovery";
import {
  evaluateMcpToolCapability,
  resolveMcpToolModalities,
} from "@continuedev/shared/context/mcp/mcpToolModalities";
import {
  mcpSecretLookup,
  resolveMcpSecretRefs,
} from "../context/mcp/resolveMcpSecrets";
import type { McpLoopStop } from "@continuedev/shared/tools/operations";
import {
  classifyOperation,
  type McpErrorRecord,
} from "@continuedev/shared/tools/operations";
import { redactSecrets } from "@continuedev/shared/util/errorReport";
import {
  ContinueError,
  ContinueErrorReason,
} from "@continuedev/shared/util/errors";
import {
  describeError,
  errorLogLine,
} from "@continuedev/shared/util/errorReport";
import { canParseUrl } from "../util/url";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import {
  failingFieldsFromMessage,
  mcpFailureSchemaContext,
  searchMcpToolsImpl,
  summarizeMcpInputSchema,
  validateMcpToolArgumentsDetailed,
} from "./implementations/searchMcpTools";
import {
  deriveModelKindClass,
  type ModelKindClass,
} from "@continuedev/shared/llm/modelKind";
import { modelSupportsNativeTools } from "@continuedev/shared/llm/toolSupport";
import {
  fieldNamesFromValidationMessage,
  recordMcpToolFailure,
  type McpIdentityTrust,
  type McpToolFailureLedgerInput,
} from "../diagnostics/mcpFailureLedger";

import { codebaseToolImpl } from "./implementations/codebaseTool";
import { browserToolImpl } from "./implementations/browser";
import { createNewFileImpl } from "./implementations/createNewFile";
import { renameFileImpl } from "./implementations/renameFile";
import { createRuleBlockImpl } from "./implementations/createRuleBlock";
import { fetchUrlContentImpl } from "./implementations/fetchUrlContent";
import { fileGlobSearchImpl } from "./implementations/globSearch";
import { grepSearchImpl } from "./implementations/grepSearch";
import { lsToolImpl } from "./implementations/lsTool";
import {
  forgetFactImpl,
  recallMemoryImpl,
  rememberFactImpl,
  searchSessionsImpl,
} from "./implementations/memory";
import { readCurrentlyOpenFileImpl } from "./implementations/readCurrentlyOpenFile";
import { readFileImpl } from "./implementations/readFile";

import { readFileRangeImpl } from "./implementations/readFileRange";
import { readSkillImpl } from "./implementations/readSkill";
import { searchSkillsImpl } from "./implementations/searchSkills";
import { installSkillImpl } from "./implementations/installSkill";
import { requestRuleImpl } from "./implementations/requestRule";
import { runTerminalCommandImpl } from "./implementations/runTerminalCommand";
import { terminalSessionImpl } from "./implementations/terminalSession";
import {
  builtInLoopBlockedMessage,
  recordBuiltInLoopFailure,
  recordBuiltInLoopSuccess,
} from "./builtInLoopGuard";
import { interactiveTerminalImpl } from "./implementations/interactiveTerminal";
import { searchWebImpl } from "./implementations/searchWeb";
import { takeScreenshotImpl } from "./implementations/takeScreenshot";
import { computerControlImpl } from "./implementations/computerControl";
import {
  describeImagesForTextModel,
  mcpModelCapability,
  readImageImpl,
} from "./implementations/readImage";
import { viewDiffImpl } from "./implementations/viewDiff";
import { viewRepoMapImpl } from "./implementations/viewRepoMap";
import { viewSubdirectoryImpl } from "./implementations/viewSubdirectory";
import { expandToolOutputImpl } from "./implementations/expandToolOutput";
import { loadToolsImpl } from "./implementations/loadTools";
import { delegateResearchImpl } from "./implementations/delegateResearch";
import { delegateWriteImpl } from "./implementations/delegateWrite";
import { budgetToolErrorMessage, compressContextItems } from "../compression";
import { delegateStatusImpl } from "./implementations/delegateStatus";
import { readJson } from "../util/safeFetch";
import { resolveToolOutputCompressionSettings } from "../compression/settings";
import { coerceArgsToSchema, parseToolCallArgs } from "./parseArgs";

async function callHttpTool(
  url: string,
  args: any,
  extras: ToolExtras,
): Promise<ContextItem[]> {
  const response = await extras.fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      arguments: args,
    }),
    signal: extras.abortSignal,
  });

  const data = await readJson(response, `Tool at ${url}`);
  if (
    !Array.isArray(data?.output) ||
    !data.output.every((item: any) => typeof item?.content === "string")
  ) {
    throw new Error(
      `Tool at ${url} must return { output: [{ name, description, content }] }`,
    );
  }

  return data.output;
}

export function encodeMCPToolUri(mcpId: string, toolName: string): string {
  return `mcp://${encodeURIComponent(mcpId)}/${encodeURIComponent(toolName)}`;
}

export function decodeMCPToolUri(uri: string): [string, string] | null {
  const url = new URL(uri);
  if (url.protocol !== "mcp:") {
    return null;
  }
  return [
    decodeURIComponent(url.hostname),
    decodeURIComponent(url.pathname).slice(1), // to remove leading '/'
  ];
}

const MCP_ERROR_TEXT_CAP = 4000;

function capMcpErrorText(text: string): string {
  const redacted = redactSecrets(text);
  return redacted.length <= MCP_ERROR_TEXT_CAP
    ? redacted
    : `${redacted.slice(0, MCP_ERROR_TEXT_CAP)}... [MCP error text truncated, original ${redacted.length} chars]`;
}

type LedgerMarkedError = Error & {
  mcpLedgerRecorded?: boolean;
  /** User cancellation: never recorded, never loop-counted. */
  mcpCancellation?: boolean;
};

/**
 * Record one MCP tool failure in the failure ledger (issue #436) and
 * mark the error so the outer callTool catch does not record it a
 * second time. Field names only, never argument values. A ledger
 * failure never changes the tool error being thrown.
 */
function recordAndMark(
  error: Error,
  input: McpToolFailureLedgerInput,
): LedgerMarkedError {
  try {
    recordMcpToolFailure(input);
  } catch {
    // Diagnostics must never break the run it observes.
  }
  const marked = error as LedgerMarkedError;
  marked.mcpLedgerRecorded = true;
  return marked;
}

/**
 * Cancellation is not a tool failure: no ledger event, no loop
 * count, no MCP error classification. The mark tells the outer
 * callTool catch to leave the error unrecorded. The duplicate
 * guard is armed separately by the caller when a dispatched
 * side-effecting call may already have executed.
 */
function cancellationError(toolName: string): LedgerMarkedError {
  const error = new Error(
    `MCP tool call cancelled: "${toolName}" was aborted before it completed.`,
  ) as LedgerMarkedError;
  error.name = "AbortError";
  error.mcpCancellation = true;
  return error;
}

function isAbortFailure(signal?: AbortSignal): boolean {
  // Only the caller signal counts as user cancellation. An
  // AbortError raised by the server or by a disconnect, with the
  // caller signal intact, is a real failure and stays recorded.
  return signal?.aborted === true;
}

/**
 * Identity trust from the configured tool registry: a server is
 * known when a configured MCP tool belongs to it, a tool is known
 * when the exact server and tool pair is configured. Model-supplied
 * names that match nothing configured stay untrusted and are stored
 * as one-way placeholders by the ledger.
 */
function knownMcpIdentity(
  configTools: Tool[],
  serverId: string | undefined,
  toolName: string | undefined,
): McpIdentityTrust {
  let serverIdKnown = false;
  let toolNameKnown = false;
  for (const candidate of configTools) {
    if (!candidate.uri?.startsWith("mcp://")) continue;
    try {
      const decoded = decodeMCPToolUri(candidate.uri);
      if (!decoded) continue;
      if (serverId && decoded[0] === serverId) {
        serverIdKnown = true;
        if (toolName && decoded[1] === toolName) toolNameKnown = true;
      }
    } catch {
      // Malformed configured uri proves nothing.
    }
  }
  return { serverIdKnown, toolNameKnown };
}

/**
 * Coarse model kind class for ledger attribution (issue #477),
 * derived from the selected chat model with the same shared
 * derivation and native-tool contract as frontend policy
 * reporting. Missing config derives "unknown" and never changes
 * execution. The model name feeds only the existing tool-support
 * contract; it is never stored.
 */
function modelKindForExtras(extras: ToolExtras): ModelKindClass {
  try {
    const selected: any =
      extras.config?.selectedModelByRole?.chat ?? extras.llm;
    if (!selected) return "unknown";
    const provider = selected.providerName ?? selected.provider;
    const nativeTools = extras.config?.experimental?.onlyUseSystemMessageTools
      ? false
      : typeof selected.model === "string" && selected.model
        ? modelSupportsNativeTools({
            provider,
            model: selected.model,
            capabilities: selected.capabilities,
          } as ModelDescription)
        : selected.capabilities?.tools;
    return deriveModelKindClass({
      provider,
      apiBase: selected.apiBase,
      origin: selected.origin,
      nativeTools,
    });
  } catch {
    return "unknown";
  }
}

/**
 * Best-effort wrapper identity from unparseable argument text, so a
 * JSON parse failure still attributes to its server and tool when
 * the identity fields are plainly present. Values stay untrusted
 * until checked against the configured registry.
 */
function extractWrapperIdentity(raw: unknown): {
  serverId?: string;
  toolName?: string;
} {
  if (typeof raw !== "string") return {};
  const extract = (field: string): string | undefined => {
    const match = new RegExp(
      `"${field}"\\s*:\\s*"((?:[^"\\\\]|\\\\.){1,512})"`,
    ).exec(raw);
    if (!match) return undefined;
    try {
      const value = JSON.parse(`"${match[1]}"`);
      return typeof value === "string" && value ? value : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    serverId: extract("server_id"),
    toolName: extract("tool_name"),
  };
}

/**
 * Error carrying the structured MCP record, including the enforced
 * loop stop summary when the session failure budget is exhausted
 * (issue #437). The frontend halts the run on loopStop instead of
 * streaming another model turn.
 */
function loopError(
  message: string,
  input: McpToolFailureLedgerInput & {
    code: string;
    stop?: McpLoopStop;
  },
): LedgerMarkedError {
  const error = new Error(message) as Error & { mcpError?: McpErrorRecord };
  error.mcpError = {
    code: input.code,
    serverId: normalizeMcpLoopIdentity(input.serverId, "unknown-server"),
    toolName: normalizeMcpLoopIdentity(input.toolName, "unknown-tool"),
    retrySafe: false,
    sideEffectUnknown: input.sideEffectUnknown ?? false,
    loopStop: input.stop,
  };
  return recordAndMark(error, input);
}

/**
 * Count a wrapper-level MCP failure (unknown tool, stale tool,
 * disconnected server, malformed wrapper) in the same session loop
 * budget as executed failures, with escalation or stop summary.
 */
function wrapperFailureError(
  message: string,
  input: {
    sessionId?: string;
    serverId: string;
    toolName: string;
    code: McpToolFailureLedgerInput["classification"];
    signature: string;
    fieldNames?: string[];
    recoverySteps?: string[];
    unchangedRetryLimit?: number;
    identityTrust?: McpIdentityTrust;
    eventId?: string;
    modelKind?: ModelKindClass;
  },
): LedgerMarkedError {
  const loop = recordMcpLoopFailure({
    sessionId: input.sessionId,
    serverId: input.serverId,
    toolName: input.toolName,
    code: input.code,
    signature: input.signature,
    unchangedRetryLimit: input.unchangedRetryLimit,
    recoverySteps: input.recoverySteps,
    eventId: input.eventId,
  });
  return loopError(
    `${message}${loop.stop ? `\n\n${loop.stop.summary}` : loop.escalation ? `\n${loop.escalation}` : ""}`,
    {
      classification: input.code,
      code: input.code,
      serverId: input.serverId || undefined,
      toolName: input.toolName || undefined,
      fieldNames: input.fieldNames,
      sessionId: input.sessionId,
      eventId: input.eventId,
      identityTrust: input.identityTrust,
      modelKind: input.modelKind,
      stop: loop.stop,
    },
  );
}

function numericField(value: unknown, field: string): number | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const candidate = (value as Record<string, unknown>)[field];
  return typeof candidate === "number" && Number.isFinite(candidate)
    ? candidate
    : undefined;
}

/**
 * Build the model-facing error for a failed MCP tool call: original text
 * first, then the compact classification guidance. Structured signals
 * (MCP code, real HTTP status, Retry-After) are read from error fields
 * only, never scraped from the message.
 */
function mcpFailureError(
  originalMessage: string,
  context: {
    serverId: string;
    toolName: string;
    uri: string;
    preset?: McpPresetId;
    sessionRecovery?: McpSessionRecoveryCapability;
    readonly?: boolean;
    availableReadTools: string[];
    thrown?: unknown;
    structuredContent?: unknown;
    sessionId?: string;
    fieldNames?: string[];
    identityTrust?: McpIdentityTrust;
    eventId?: string;
    modelKind?: ModelKindClass;
    schemaContext?: McpFailureSchemaContext;
    sessionRecoveryOutcome?: "recovered" | "failed" | "not-attempted";
    sessionRecoveryInit?: McpToolFailureLedgerInput["sessionRecoveryInit"];
    connectionGeneration?: number;
    /** False classifies without recording, for recovery decisions. */
    record?: boolean;
  },
): {
  error: Error;
  classification: McpErrorClassification;
  ledgerInput: McpToolFailureLedgerInput;
} {
  const thrown = context.thrown;
  const data =
    thrown !== null && typeof thrown === "object"
      ? (thrown as Record<string, unknown>).data
      : undefined;
  const httpStatus =
    numericField(thrown, "status") ??
    numericField(thrown, "statusCode") ??
    numericField(data, "status") ??
    numericField(data, "statusCode");
  const retryAfterMs =
    numericField(thrown, "retryAfterMs") ?? numericField(data, "retryAfterMs");
  const classification = classifyMcpToolFailure({
    serverId: context.serverId,
    toolName: context.toolName,
    preset: context.preset,
    sessionRecovery: context.sessionRecovery,
    effect: classifyOperation({
      name: context.toolName,
      uri: context.uri,
      readonly: context.readonly,
    }),
    message: originalMessage,
    mcpErrorCode: numericField(thrown, "code"),
    httpStatus:
      httpStatus !== undefined && httpStatus >= 100 && httpStatus <= 599
        ? httpStatus
        : undefined,
    retryAfterMs,
    structuredContent: context.structuredContent,
    availableReadTools: context.availableReadTools,
    schemaContext: context.schemaContext,
  });
  const error = new Error(
    `${capMcpErrorText(originalMessage)}\n\n${classification.guidance}`,
  ) as Error & { mcpError?: McpErrorRecord };
  error.mcpError = {
    code: classification.code,
    serverId: context.serverId,
    toolName: context.toolName,
    retrySafe: classification.retrySafe,
    sideEffectUnknown: classification.sideEffectUnknown,
  };
  return {
    error,
    classification,
    ledgerInput: {
      classification: classification.code,
      serverId: context.serverId,
      toolName: context.toolName,
      fieldNames:
        classification.code === "VALIDATION_FAILED"
          ? context.fieldNames
          : undefined,
      sessionId: context.sessionId,
      eventId: context.eventId,
      sideEffectUnknown: classification.sideEffectUnknown,
      identityTrust: context.identityTrust,
      modelKind: context.modelKind,
      sessionRecovery: classification.sessionState
        ? (context.sessionRecoveryOutcome ?? "not-attempted")
        : undefined,
      sessionRecoveryInit: context.sessionRecoveryInit,
      connectionGeneration: context.connectionGeneration,
    },
  };
}

/**
 * Retry discipline (#432, Phase 4 item 3): one automatic retry of an MCP
 * call, only when the existing error classification says retrying with
 * unchanged arguments is safe, the side effect is not unknown, no user
 * action is required, and the stated wait is short enough to hold the
 * turn for. Read-only tools retry as before. A side-effecting tool
 * retries only when an abort signal is plumbed through the core tool
 * path (so Stop can cancel the wait and the in-flight call) and the
 * classification proves the call did not execute: retrySafe, not
 * side-effect-unknown, and stateImpact "none" (rate-limit rejection,
 * DNS failure, connection refused). Timeout, internal error, upstream
 * 5xx, and connection closed for a side-effecting tool classify as
 * side-effect-unknown and never retry. Permission, validation, auth,
 * quota, and session-state failures are never retried unchanged. A
 * long Retry-After is returned to the model with its guidance instead
 * of blocking the turn.
 *
 * Built-in tool auto-retry is deliberately not implemented: there is
 * no measured transient-failure need for built-in tools in the Phase
 * 4 evidence, and built-in side effects (terminal, file writes) have
 * no proven-not-executed classification. Revisit only with measured
 * failure data, per the queue plan.
 */
const MCP_AUTO_RETRY_MAX_DELAY_MS = 2000;
const MCP_AUTO_RETRY_DEFAULT_DELAY_MS = 1000;

function mcpAutoRetryDelayMs(
  classification: McpErrorClassification,
  abortSignal: AbortSignal | undefined,
  readonly: boolean,
): number | undefined {
  const provenNotExecuted =
    readonly ||
    (abortSignal !== undefined && classification.stateImpact === "none");
  if (
    !provenNotExecuted ||
    !classification.retrySafe ||
    classification.sideEffectUnknown ||
    classification.userActionRequired ||
    classification.maxAttempts < 1 ||
    abortSignal?.aborted
  ) {
    return undefined;
  }
  const delay = classification.retryAfterMs ?? MCP_AUTO_RETRY_DEFAULT_DELAY_MS;
  return delay >= 0 && delay <= MCP_AUTO_RETRY_MAX_DELAY_MS ? delay : undefined;
}

function waitForMcpRetry(
  delayMs: number,
  abortSignal: AbortSignal | undefined,
): Promise<boolean> {
  if (abortSignal?.aborted) return Promise.resolve(false);
  if (delayMs <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      abortSignal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, delayMs);
    abortSignal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Validation loop breaker: count this failure in the session and return
 * the error to throw. First failure keeps the precise guidance, second
 * identical failure escalates with the corrected argument shape, and
 * the enforced budget (identical 3, consecutive 5, issue #437) stops
 * the run with a structured summary before the server is called.
 */
function validationLoopError(
  sessionId: string | undefined,
  serverId: string,
  toolName: string,
  schema: unknown,
  validationError: string,
  fieldNames?: string[],
  identityTrust?: McpIdentityTrust,
  eventId?: string,
  failures?: McpFailingFieldContext[],
  argsHash?: string,
  modelKind?: ModelKindClass,
): Error {
  const classification = classifyMcpToolFailure({
    serverId,
    toolName,
    effect: "side-effecting",
    message: validationError,
    mcpErrorCode: -32602,
    schemaContext: mcpFailureSchemaContext(schema, failures),
  });
  validationError = `${validationError}

${classification.guidance}`;
  const shape = JSON.stringify(summarizeMcpInputSchema(schema));
  const recoverySteps = [
    ...classification.nextSteps,
    `Corrected argument shape: ${shape}. Omit optional fields that were invalid and generate full values for required fields.`,
  ];
  const ledger = {
    classification: "VALIDATION_FAILED" as const,
    code: "VALIDATION_FAILED",
    serverId,
    toolName,
    fieldNames,
    sessionId,
    eventId,
    identityTrust,
    modelKind,
  };
  const loop = recordMcpLoopFailure({
    sessionId,
    serverId,
    toolName,
    code: "VALIDATION_FAILED",
    signature: validationSignature(validationError),
    argsHash,
    unchangedRetryLimit: classification.maxAttempts,
    recoverySteps,
    eventId,
  });
  if (loop.stop) {
    return loopError(
      `${validationError}

${loop.stop.summary}`,
      {
        ...ledger,
        stop: loop.stop,
      },
    );
  }
  if (loop.identicalFailures === 2) {
    return loopError(
      `${validationError} This is the second identical validation failure for "${toolName}" in this session. Corrected argument shape: ${shape}. Omit optional fields that were invalid, generate full values for required fields, and materially change the arguments, or stop and report the failure to the user.`,
      ledger,
    );
  }
  if (loop.escalation) {
    return loopError(`${validationError} ${loop.escalation}`, ledger);
  }
  return loopError(validationError, ledger);
}

async function callToolFromUri(
  uri: string,
  args: any,
  extras: ToolExtras,
  onMcpSuccess?: () => void,
): Promise<{
  contextItems: ContextItem[];
  mcpUiState?: McpUiState;
}> {
  const parseable = canParseUrl(uri);
  if (!parseable) {
    throw new Error(`Invalid URI: ${uri}`);
  }
  const parsedUri = new URL(uri);

  switch (parsedUri?.protocol) {
    case "http:":
    case "https:":
      return {
        contextItems: await callHttpTool(uri, args, extras),
      };
    case "mcp:":
      const decoded = decodeMCPToolUri(uri);
      if (!decoded) {
        throw new Error(`Invalid MCP tool URI: ${uri}`);
      }
      const [mcpId, toolName] = decoded;
      const modelKind = modelKindForExtras(extras);
      if (extras.abortSignal?.aborted) {
        throw cancellationError(toolName);
      }
      if (!args || typeof args !== "object" || Array.isArray(args)) {
        throw wrapperFailureError(
          "Invalid MCP tool arguments (arguments must be a JSON object). Retry with corrected arguments as a JSON object matching the tool schema. Do not retry unchanged.",
          {
            code: "VALIDATION_FAILED",
            serverId: mcpId,
            toolName,
            signature: "field:arguments",
            fieldNames: ["arguments"],
            sessionId: extras.sessionId,
            eventId: extras.toolCallId,
            identityTrust: { serverIdKnown: true, toolNameKnown: true },
            modelKind,
          },
        );
      }
      const client = MCPManagerSingleton.getInstance().getConnection(mcpId);

      if (!client) {
        const loop = recordMcpLoopFailure({
          sessionId: extras.sessionId,
          serverId: mcpId,
          toolName,
          code: "MCP_SERVER_UNREACHABLE",
          signature: "code:MCP_SERVER_UNREACHABLE",
          unchangedRetryLimit: 1,
          eventId: extras.toolCallId,
        });
        throw loopError(
          `MCP connection not found${loop.stop ? `\n\n${loop.stop.summary}` : loop.escalation ? ` ${loop.escalation}` : ""}`,
          {
            classification: "MCP_SERVER_UNREACHABLE",
            code: "MCP_SERVER_UNREACHABLE",
            serverId: mcpId,
            toolName,
            sessionId: extras.sessionId,
            eventId: extras.toolCallId,
            identityTrust: { serverIdKnown: true, toolNameKnown: true },
            modelKind,
            stop: loop.stop,
          },
        );
      }
      const coercedArgs = coerceArgsToSchema(
        args,
        extras.tool?.function?.parameters,
      );
      // Deep snapshot: a server adapter or mock mutating the object
      // it was handed must not change the approved original
      // arguments used for binding, hashing, or the recovery retry.
      const originalArgs: Record<string, unknown> =
        coercedArgs &&
        typeof coercedArgs === "object" &&
        !Array.isArray(coercedArgs)
          ? structuredClone(coercedArgs)
          : {};
      // Through the MCP adapter (mcpAdapter.ts): same request,
      // result-schema validation, and configured timeout as the raw
      // SDK call this replaced. Authorization above is unchanged.
      const connectionTool = client.tools.find(
        (tool) => tool.name === toolName,
      );
      const toolSchema =
        (connectionTool as any)?.inputSchema ??
        extras.tool?.function?.parameters;
      const identityTrust: McpIdentityTrust = {
        serverIdKnown: true,
        toolNameKnown: connectionTool !== undefined,
      };
      // Duplicate guard (issue #398): an identical retry after an
      // ambiguous failure is blocked before execution until a read-only
      // call on this server succeeds in this session.
      const sessionId = extras.sessionId;
      const eventId = extras.toolCallId;
      if (
        sessionId &&
        mcpDuplicateGuard.isBlocked(sessionId, mcpId, toolName, originalArgs)
      ) {
        const loop = recordMcpLoopFailure({
          sessionId,
          serverId: mcpId,
          toolName,
          code: "STATE_CONFLICT",
          signature: "duplicate:side-effect-unknown",
          recoverySteps: [
            "Verify the current state with a read-only tool on this server before any retry. Do not retry the identical side-effecting call blindly.",
          ],
          eventId,
        });
        throw loopError(
          `${duplicateBlockedMessage(mcpId, toolName)}${loop.stop ? `\n\n${loop.stop.summary}` : loop.escalation ? ` ${loop.escalation}` : ""}`,
          {
            classification: "STATE_CONFLICT",
            code: "STATE_CONFLICT",
            serverId: mcpId,
            toolName,
            sessionId,
            eventId,
            identityTrust,
            modelKind,
            stop: loop.stop,
          },
        );
      }
      const armGuardIfAmbiguous = (classification: McpErrorClassification) => {
        if (sessionId && classification.sideEffectUnknown) {
          mcpDuplicateGuard.arm(sessionId, mcpId, toolName, originalArgs);
        }
      };
      // Capability gate (issue 446), backend enforcement for both
      // direct MCP tools and call_mcp_tool (which routes here): an
      // image-output tool never reaches the server when the chat
      // model cannot see images and no Image description model will
      // transform the result. This is a capability denial, not a
      // server failure, so it records no ledger entry and counts
      // toward no failure loop. Text-output tools are never gated.
      // Live connection tool first: a stale snapshot that says text
      // must not let a now-image tool through, and a stale image
      // snapshot must not block a now-text tool. The configured
      // snapshot is only the fallback when the live tool is absent.
      // Capability booleans stay separate, never collapsed into one
      // can-see flag, and missing config reads as both false.
      const modalities = connectionTool
        ? resolveMcpToolModalities(
            connectionTool,
            mcpPresetToolModalities(client.options ?? {}, toolName),
          )
        : (extras.tool?.mcpModalities ??
          resolveMcpToolModalities(
            {},
            mcpPresetToolModalities(client.options ?? {}, toolName),
          ));
      const capabilityGate = evaluateMcpToolCapability(
        modalities,
        mcpModelCapability(extras.config),
      );
      if (!capabilityGate.allowed) {
        const blocked = new Error(
          `MCP tool unavailable: "${toolName}" on server "${mcpId}" is blocked for the selected model. ${capabilityGate.unavailableReason}`,
        ) as LedgerMarkedError;
        blocked.mcpLedgerRecorded = true;
        throw blocked;
      }
      const sessionRecoverySetting = mcpSessionRecoveryForServer(
        client.options ?? {},
      );
      const sessionRecoveryMetadata =
        typeof sessionRecoverySetting === "object"
          ? sessionRecoverySetting
          : undefined;
      // Approval binding (issue 440): recompute from live metadata
      // and the exact original arguments. A boolean alone, a stale
      // binding after metadata or arguments changed, or a replayed
      // binding never authorizes a re-init.
      const recoveryBindingValid =
        extras.mcpSessionRecoveryApproved === true &&
        !!sessionRecoveryMetadata &&
        isMcpSessionBoundTool(sessionRecoveryMetadata, toolName) &&
        !!eventId &&
        typeof extras.mcpSessionRecoveryApprovalBinding === "string" &&
        extras.mcpSessionRecoveryApprovalBinding ===
          computeMcpSessionRecoveryApprovalBinding({
            serverId: mcpId,
            toolName,
            toolCallId: eventId,
            metadata: sessionRecoveryMetadata,
            originalArguments: originalArgs,
          }) &&
        mcpSessionRecoveryGuard.consumeApprovalBinding(
          extras.mcpSessionRecoveryApprovalBinding,
        );
      const sessionBound = isMcpSessionBoundTool(
        sessionRecoveryMetadata,
        toolName,
      );
      const failureContext = {
        serverId: mcpId,
        toolName,
        uri,
        preset: presetFromServerUrl(
          client.options && "url" in client.options
            ? client.options.url
            : undefined,
        ),
        // Declared session recovery only (issue 440): metadata from
        // the server definition or a recognized preset invocation.
        // Never guessed from a tool name, never keyed by server name.
        sessionRecovery: sessionRecoveryMetadata
          ? {
              toolName: sessionRecoveryMetadata.initTool,
              arguments: sessionRecoveryMetadata.initArguments ?? {},
            }
          : undefined,
        readonly: extras.tool?.readonly,
        // Advisory readonly hints only; the suggested verification call
        // still goes through the normal permission path.
        availableReadTools: client.tools
          .filter((tool) => tool.annotations?.readOnlyHint === true)
          .map((tool) => tool.name),
        schemaContext: mcpFailureSchemaContext(
          toolSchema,
          undefined,
          client.tools.map((tool) => tool.name),
        ),
      };
      // Enforced budget (issue #437): once consecutive failures on
      // this server reach the budget, further attempts are blocked
      // before validation and before the server, with the exact
      // recorded failure sequence and recovery steps.
      if (mcpLoopBudgetExhausted(sessionId, mcpId)) {
        const stop = currentMcpLoopStop({
          sessionId,
          serverId: mcpId,
          toolName,
          code: "STATE_CONFLICT",
          recoverySteps: [
            `Corrected argument shape: ${JSON.stringify(summarizeMcpInputSchema(toolSchema))}.`,
          ],
        });
        throw loopError(
          `Blocked MCP failure loop: ${stop?.summary ?? `server "${mcpId}" reached the consecutive MCP failure budget in this session.`}`,
          {
            classification: "STATE_CONFLICT",
            code: "STATE_CONFLICT",
            serverId: mcpId,
            toolName,
            sessionId,
            eventId,
            identityTrust,
            modelKind,
            stop,
          },
        );
      }
      // Second session loss in this chat session already stopped
      // recovery (issue 440): session-bound calls stop before the
      // server until an explicit init or another success resets it.
      if (
        sessionBound &&
        mcpSessionRecoveryGuard.isExhausted(sessionId, mcpId)
      ) {
        const stop = buildMcpLoopStop({
          serverId: mcpId,
          toolName,
          code: "RESOURCE_NOT_FOUND",
          consecutiveFailures: Math.max(
            1,
            mcpSessionRecoveryGuard.attempts(sessionId, mcpId),
          ),
          failureSequence: [`RESOURCE_NOT_FOUND (${toolName})`],
          recoverySteps: [
            `Session recovery on server "${mcpId}" already failed in this session. Start a fresh session explicitly with ${sessionRecoveryMetadata?.initTool} or start a new chat session, then retry.`,
          ],
        });
        throw loopError(
          `Blocked MCP session recovery loop: "${toolName}" on server "${mcpId}" already lost its session again after one approved re-init and retry in this session, so this attempt did not reach the MCP server.\n\n${stop.summary}`,
          {
            classification: "RESOURCE_NOT_FOUND",
            code: "RESOURCE_NOT_FOUND",
            serverId: mcpId,
            toolName,
            sessionId,
            identityTrust,
            modelKind,
            stop,
            sessionRecovery: "failed",
            connectionGeneration: client.connectionGeneration,
          },
        );
      }
      const localValidation = validateMcpToolArgumentsDetailed(
        toolSchema,
        originalArgs,
      );
      if (localValidation) {
        throw validationLoopError(
          sessionId,
          mcpId,
          toolName,
          toolSchema,
          localValidation.error,
          localValidation.fieldNames,
          identityTrust,
          eventId,
          localValidation.failures,
          hashToolArguments(originalArgs),
          modelKind,
        );
      }
      if (
        sessionId &&
        mcpValidationLoopGuard.blockedIdentical(
          sessionId,
          normalizeMcpLoopIdentity(mcpId, "unknown-server"),
          normalizeMcpLoopIdentity(toolName, "unknown-tool"),
          hashToolArguments(originalArgs),
        )
      ) {
        const stop = currentMcpLoopStop({
          sessionId,
          serverId: mcpId,
          toolName,
          code: "STATE_CONFLICT",
          recoverySteps: [
            `Corrected argument shape: ${JSON.stringify(summarizeMcpInputSchema(toolSchema))}. Materially change the arguments or follow the documented recovery sequence.`,
          ],
        });
        throw loopError(
          `Blocked repeated MCP failure loop: "${toolName}" on server "${mcpId}" already used its unchanged-retry allowance with identical arguments, so this attempt did not reach the MCP server. ${stop?.summary ?? "Do not retry this tool again in this session."}`,
          {
            classification: "STATE_CONFLICT",
            code: "STATE_CONFLICT",
            serverId: mcpId,
            toolName,
            sessionId,
            eventId,
            identityTrust,
            modelKind,
            stop,
          },
        );
      }
      const noteServerFailure = (
        classification: McpErrorClassification,
        message: string,
        error: Error & { mcpError?: McpErrorRecord },
      ): string | undefined => {
        const loop = recordMcpLoopFailure({
          sessionId,
          serverId: mcpId,
          toolName,
          code: classification.code,
          signature: failureSignature(classification.code, message),
          argsHash: hashToolArguments(originalArgs),
          unchangedRetryLimit: classification.maxAttempts,
          recoverySteps: classification.nextSteps,
          eventId,
        });
        if (loop.stop) {
          if (error.mcpError) error.mcpError.loopStop = loop.stop;
          return loop.stop.summary;
        }
        if (loop.identicalFailures === 2) {
          return `This is the second identical failure for "${toolName}" in this session. Corrected argument shape: ${JSON.stringify(summarizeMcpInputSchema(toolSchema))}. Materially change the approach or stop and report the failure to the user.`;
        }
        return loop.escalation;
      };
      const armGuardIfCancelledAfterDispatch = (
        name: string = toolName,
        args: unknown = originalArgs,
      ) => {
        const target =
          name === toolName
            ? connectionTool
            : client.tools.find((tool) => tool.name === name);
        const readOnly =
          (name === toolName && extras.tool?.readonly === true) ||
          target?.annotations?.readOnlyHint === true;
        if (sessionId && !readOnly) {
          mcpDuplicateGuard.arm(sessionId, mcpId, name, args);
        }
      };
      if (extras.abortSignal?.aborted) {
        throw cancellationError(toolName);
      }
      type McpAttempt =
        | { ok: true; response: any }
        | {
            ok: false;
            message: string;
            thrown?: unknown;
            structuredContent?: unknown;
            cancelled?: boolean;
          };
      const runOnce = async (
        name: string,
        args: Record<string, unknown>,
      ): Promise<McpAttempt> => {
        try {
          const attemptResponse = await client.callTool(name, args, {
            signal: extras.abortSignal,
          });
          if (extras.abortSignal?.aborted) {
            armGuardIfCancelledAfterDispatch(name, args);
            return { ok: false, message: "cancelled", cancelled: true };
          }
          if (attemptResponse.isError === true) {
            const contentItems = Array.isArray(attemptResponse.content)
              ? (attemptResponse.content as any[])
              : [];
            const textItems = contentItems
              .filter(
                (item) =>
                  item?.type === "text" && typeof item.text === "string",
              )
              .map((item) => item.text);
            return {
              ok: false,
              message: textItems.length
                ? textItems.join("\n")
                : Array.isArray(attemptResponse.content)
                  ? JSON.stringify(attemptResponse.content)
                  : "MCP tool returned an error with malformed content",
              structuredContent: attemptResponse.structuredContent,
            };
          }
          return { ok: true, response: attemptResponse };
        } catch (e) {
          if (isAbortFailure(extras.abortSignal)) {
            armGuardIfCancelledAfterDispatch(name, args);
            return { ok: false, message: "cancelled", cancelled: true };
          }
          return {
            ok: false,
            message: e instanceof Error ? e.message : String(e),
            thrown: e,
          };
        }
      };
      const failureFor = (
        attempt: Extract<McpAttempt, { ok: false }>,
        sessionRecoveryOutcome?: "recovered" | "failed" | "not-attempted",
        record = true,
        sessionRecoveryInit?: McpToolFailureLedgerInput["sessionRecoveryInit"],
      ) => {
        const fieldNames = fieldNamesFromValidationMessage(
          attempt.message,
          toolSchema,
        );
        return mcpFailureError(attempt.message, {
          record,
          ...failureContext,
          thrown: attempt.thrown,
          structuredContent: attempt.structuredContent,
          sessionId,
          eventId,
          identityTrust,
          modelKind,
          sessionRecoveryOutcome,
          sessionRecoveryInit,
          connectionGeneration: client.connectionGeneration,
          fieldNames,
          schemaContext: mcpFailureSchemaContext(
            toolSchema,
            failingFieldsFromMessage(attempt.message, fieldNames),
            client.tools.map((tool) => tool.name),
          ),
        });
      };
      const throwFailure = (
        attempt: Extract<McpAttempt, { ok: false }>,
        sessionRecoveryOutcome?: "recovered" | "failed" | "not-attempted",
        extraNote?: string,
        forceStop?: McpLoopStop,
        sessionRecoveryInit?: McpToolFailureLedgerInput["sessionRecoveryInit"],
        precomputed?: ReturnType<typeof failureFor>,
      ): never => {
        if (attempt.cancelled) throw cancellationError(toolName);
        // Reuse the preliminary classification when available so a
        // validation message is scanned for fields exactly once.
        const failure =
          precomputed ??
          failureFor(
            attempt,
            sessionRecoveryOutcome,
            true,
            sessionRecoveryInit,
          );
        armGuardIfAmbiguous(failure.classification);
        const note = noteServerFailure(
          failure.classification,
          attempt.message,
          failure.error,
        );
        recordAndMark(failure.error, failure.ledgerInput);
        if (extraNote) {
          failure.error.message = `${failure.error.message}\n${extraNote}`;
        }
        if (forceStop) {
          const mcpError = (failure.error as any).mcpError;
          if (mcpError) mcpError.loopStop = forceStop;
          failure.error.message = `${failure.error.message}\n\n${forceStop.summary}`;
        } else if (note) {
          failure.error.message = `${failure.error.message}\n${note}`;
        }
        throw failure.error;
      };

      // One automatic retry for a transient, retry-safe failure (#432,
      // see mcpAutoRetryDelayMs), integrated with the merged execution
      // path: the retry reuses identical original arguments under the
      // approval already given, through runOnce so cancellation and
      // isError handling match. Only the final failure reaches the
      // loop guard, ledger, and duplicate guard below, so a recovered
      // transient leaves no failure state behind. Session-state
      // failures are not retry-safe, so approved session recovery
      // below remains the only path for them. The preliminary
      // classification is returned when no retry happens so a
      // validation message is still scanned exactly once.
      const runFirstWithAutoRetry = async (): Promise<{
        attempt: McpAttempt;
        preliminary?: ReturnType<typeof failureFor>;
      }> => {
        const firstAttempt = await runOnce(
          toolName,
          structuredClone(originalArgs),
        );
        if (firstAttempt.ok || firstAttempt.cancelled) {
          return { attempt: firstAttempt };
        }
        const preliminary = failureFor(firstAttempt, undefined, false);
        const retryDelayMs = mcpAutoRetryDelayMs(
          preliminary.classification,
          extras.abortSignal,
          extras.tool?.readonly === true ||
            connectionTool?.annotations?.readOnlyHint === true,
        );
        if (retryDelayMs === undefined) {
          return { attempt: firstAttempt, preliminary };
        }
        if (
          !(await waitForMcpRetry(retryDelayMs, extras.abortSignal)) ||
          extras.abortSignal?.aborted
        ) {
          return {
            attempt: { ok: false, message: "cancelled", cancelled: true },
          };
        }
        console.info(
          `[mcp] Retrying tool "${toolName}" on server "${mcpId}" once after ${preliminary.classification.code} (waited ${retryDelayMs}ms)`,
        );
        return {
          attempt: await runOnce(toolName, structuredClone(originalArgs)),
        };
      };

      let recoveryNote: string | undefined;
      let response: any;
      const { attempt: first, preliminary: firstPreliminary } =
        await runFirstWithAutoRetry();
      if (first.ok) {
        response = first.response;
      } else if (first.cancelled) {
        throw cancellationError(toolName);
      } else {
        const preliminary =
          firstPreliminary ?? failureFor(first, undefined, false);
        const classification = preliminary.classification;
        const initTool = sessionRecoveryMetadata?.initTool;
        const initConnectionTool = initTool
          ? client.tools.find((tool) => tool.name === initTool)
          : undefined;
        // Resolve secret references in init arguments at execution
        // time, like env and headers at connect time. An unresolved
        // reference fails closed: no init call is made with the
        // template text and no value is logged.
        const resolveInitValue = (
          value: unknown,
          lookup: (name: string) => string | undefined,
          unresolved: string[],
        ): unknown => {
          if (typeof value === "string") {
            const resolved = resolveMcpSecretRefs(value, lookup);
            unresolved.push(...resolved.unresolved);
            return resolved.value;
          }
          if (Array.isArray(value)) {
            return value.map((item) =>
              resolveInitValue(item, lookup, unresolved),
            );
          }
          if (value && typeof value === "object") {
            return Object.fromEntries(
              Object.entries(value as Record<string, unknown>).map(
                ([key, item]) => [
                  key,
                  resolveInitValue(item, lookup, unresolved),
                ],
              ),
            );
          }
          return value;
        };
        const unresolvedInitSecrets: string[] = [];
        const initArgs = resolveInitValue(
          structuredClone(sessionRecoveryMetadata?.initArguments ?? {}),
          mcpSecretLookup(),
          unresolvedInitSecrets,
        ) as Record<string, unknown>;
        const initArgsValid =
          !!initConnectionTool &&
          unresolvedInitSecrets.length === 0 &&
          !validateMcpToolArgumentsDetailed(
            (initConnectionTool as any).inputSchema,
            initArgs,
          );
        const canRecover =
          classification.sessionState &&
          classification.stateImpact === "none" &&
          !classification.sideEffectUnknown &&
          sessionBound &&
          !!sessionRecoveryMetadata &&
          !!initTool &&
          initArgsValid &&
          recoveryBindingValid;
        if (!canRecover) {
          throwFailure(
            first,
            undefined,
            undefined,
            undefined,
            undefined,
            preliminary,
          );
        }
        const releaseRecovery = await mcpSessionRecoveryGuard.acquireRecovery(
          sessionId,
          mcpId,
        );
        if (!releaseRecovery) {
          throwFailure(
            first,
            "not-attempted",
            `Session recovery on server "${mcpId}" was already in progress for this session, so this call was not re-initialized or retried. Retry it explicitly if it is still needed.`,
          );
        }
        try {
          const attempts = mcpSessionRecoveryGuard.recordAttempt(
            sessionId,
            mcpId,
            toolName,
          );
          const initOutcome = (initClassification: string) => ({
            toolName: initTool!,
            classification: initClassification,
            attempts,
            toolNameKnown: !!initConnectionTool,
          });
          const loop = recordMcpLoopFailure({
            sessionId,
            serverId: mcpId,
            toolName,
            code: classification.code,
            signature: failureSignature(classification.code, first.message),
            argsHash: hashToolArguments(originalArgs),
            unchangedRetryLimit: classification.maxAttempts,
            recoverySteps: classification.nextSteps,
            eventId,
          });
          if (loop.stop) {
            throwFailure(first, "not-attempted", undefined, loop.stop);
          }
          const init = await runOnce(initTool!, structuredClone(initArgs));
          if (!init.ok) {
            if (init.cancelled) throw cancellationError(toolName);
            mcpSessionRecoveryGuard.markExhausted(sessionId, mcpId, toolName);
            const initClassification = failureFor(
              init,
              undefined,
              false,
            ).classification;
            const stop = buildMcpLoopStop({
              serverId: mcpId,
              toolName,
              code: classification.code,
              consecutiveFailures: Math.max(1, loop.consecutiveFailures),
              failureSequence: loop.failureSequence.length
                ? loop.failureSequence
                : [`${classification.code} (${toolName})`],
              recoverySteps: [
                `Session recovery failed: ${initTool} did not re-initialize the session on server "${mcpId}". Fix the cause or start a new chat session, then retry.`,
              ],
            });
            throwFailure(
              first,
              "failed",
              `Session recovery attempted once: ${initTool} failed to re-initialize the session, so ${toolName} was not retried. Prior server-side session state may have been lost.`,
              stop,
              initOutcome(initClassification.code),
            );
          }
          const retryArgs: Record<string, unknown> =
            structuredClone(originalArgs);
          const resultField = sessionRecoveryMetadata?.sessionIdResultField;
          if (
            resultField &&
            toolSchema?.properties &&
            resultField in toolSchema.properties
          ) {
            const current = retryArgs[resultField];
            const fieldSchema = toolSchema.properties[resultField];
            const schemaAllowsUnset =
              fieldSchema?.type === "string" ||
              (Array.isArray(fieldSchema?.type) &&
                (fieldSchema.type.includes("string") ||
                  fieldSchema.type.includes("null")));
            const treatedUnset =
              !(resultField in retryArgs) ||
              ((current === null || current === "") && schemaAllowsUnset);
            if (treatedUnset) {
              const structured = ((init as any).response as any)
                ?.structuredContent;
              const value =
                structured && typeof structured === "object"
                  ? structured[resultField]
                  : undefined;
              if (typeof value === "string" && value) {
                retryArgs[resultField] = value;
              }
            }
          }
          // Revalidate after any session-id insertion: an inserted
          // value the schema rejects must never reach the server.
          const retryValidation = validateMcpToolArgumentsDetailed(
            toolSchema,
            retryArgs,
          );
          if (retryValidation) {
            mcpSessionRecoveryGuard.markExhausted(sessionId, mcpId, toolName);
            throwFailure(
              first,
              "failed",
              `Session recovery attempted once: ${initTool} re-initialized the session, but the retry arguments did not validate after session-id insertion, so ${toolName} was not retried. Prior server-side session state may have been lost.`,
              undefined,
              initOutcome("SUCCESS"),
            );
          }
          const retry = await runOnce(toolName, structuredClone(retryArgs));
          if (!retry.ok) {
            if (retry.cancelled) throw cancellationError(toolName);
            const retryClassification = failureFor(
              retry,
              undefined,
              false,
            ).classification;
            mcpSessionRecoveryGuard.markExhausted(sessionId, mcpId, toolName);
            if (retryClassification.sessionState) {
              const stop = buildMcpLoopStop({
                serverId: mcpId,
                toolName,
                code: retryClassification.code,
                consecutiveFailures: Math.max(1, loop.consecutiveFailures),
                failureSequence: loop.failureSequence.length
                  ? loop.failureSequence
                  : [`${retryClassification.code} (${toolName})`],
                recoverySteps: [
                  `The session on server "${mcpId}" was lost again after one approved re-init with ${initTool} and one retry. Start a fresh session explicitly or start a new chat session, then retry.`,
                ],
              });
              throwFailure(
                retry,
                "failed",
                `Session recovery attempted once: ${initTool} re-initialized the session and ${toolName} was retried once with its original arguments, but the session was lost again. Prior server-side session state may have been lost.`,
                stop,
                initOutcome("SUCCESS"),
              );
            }
            throwFailure(
              retry,
              "failed",
              `Session recovery attempted once: ${initTool} re-initialized the session and ${toolName} was retried once with its original arguments. Prior server-side session state may have been lost.`,
              undefined,
              initOutcome("SUCCESS"),
            );
          }
          response = (retry as { response: any }).response;
          recoveryNote = `The MCP session on server "${mcpId}" was lost and re-initialized with ${initTool} once, then ${toolName} was retried once with its original arguments. Prior server-side session state may have been lost.`;
          recordMcpToolFailure({
            classification: classification.code,
            serverId: mcpId,
            toolName,
            sessionId,
            eventId,
            identityTrust,
            modelKind,
            sessionRecovery: "recovered",
            sessionRecoveryInit: initOutcome("SUCCESS"),
            connectionGeneration: client.connectionGeneration,
          });
        } finally {
          releaseRecovery!();
        }
      }

      // MCP execution succeeded at this boundary. Downstream result
      // processing failures are not MCP tool failures (issue 436).
      onMcpSuccess?.();
      // Success on this server resets the loop counters: a corrected
      // or recovery retry within budget clears the failure count.
      if (sessionId) {
        mcpValidationLoopGuard.clearForServer(
          sessionId,
          normalizeMcpLoopIdentity(mcpId, "unknown-server"),
        );
        mcpSessionRecoveryGuard.clearForServer(sessionId, mcpId);
      }
      // A successful read-only call counts as state verification.
      if (
        sessionId &&
        client.tools.find((tool) => tool.name === toolName)?.annotations
          ?.readOnlyHint === true
      ) {
        mcpDuplicateGuard.clearForServer(sessionId, mcpId);
      }

      let mcpUiState: McpUiState | undefined = undefined;
      const uiResourceUri =
        extras.tool?.mcpMeta?.ui?.resourceUri ||
        extras.tool?.mcpMeta?.["ui/resourceUri"];
      if (uiResourceUri) {
        try {
          const resource = await client.getResource(uiResourceUri);
          // only single content supported for UI for now
          if (resource.contents?.length) {
            for (const c of resource.contents) {
              if ("text" in c && typeof c.text === "string") {
                mcpUiState = {
                  content: { ...c, text: c.text },
                };
              }
            }
          }

          if (!mcpUiState) {
            console.error(
              "Invalid MCP UI resource content",
              JSON.stringify(resource),
            );
          }
        } catch (e) {
          console.error("Error fetching MCP UI resource", e);
        }
      }

      const contextItems: ContextItem[] = [];
      (response.content as any).forEach((item: any) => {
        if (item.type === "text") {
          contextItems.push({
            name: extras.tool.displayTitle,
            description: "Tool output",
            content: item.text,
            icon: extras.tool.faviconUrl,
          });
        } else if (item.type === "image") {
          contextItems.push({
            name: extras.tool.displayTitle,
            description: "Tool output image",
            content: "",
            imageUrl: `data:${item.mimeType};base64,${item.data}`,
            icon: extras.tool.faviconUrl,
          });
        } else if (item.type === "resource") {
          // TODO resource change subscribers https://modelcontextprotocol.io/docs/concepts/resources
          if (item.resource?.blob) {
            contextItems.push({
              name: extras.tool.displayTitle,
              description: "MCP Item Error",
              content:
                "Error: tool call received unsupported blob resource item",
              icon: extras.tool.faviconUrl,
            });
          }
          // TODO account for mimetype? // const mimeType = item.resource.mimeType
          // const uri = item.resource.uri;
          contextItems.push({
            name: extras.tool.displayTitle,
            description: "Tool output",
            content: item.resource.text,
            icon: extras.tool.faviconUrl,
          });
        } else {
          contextItems.push({
            name: extras.tool.displayTitle,
            description: "MCP Item Error",
            content: `Error: tool call received unsupported item of type "${item.type}"`,
            icon: extras.tool.faviconUrl,
          });
        }
      });
      if (recoveryNote) {
        contextItems.unshift({
          name: extras.tool.displayTitle,
          description: "Session recovery",
          content: recoveryNote,
          icon: extras.tool.faviconUrl,
        });
      }
      return { contextItems, mcpUiState };
    default:
      throw new Error(`Unsupported protocol: ${parsedUri?.protocol}`);
  }
}

export async function callBuiltInTool(
  functionName: string,
  args: any,
  extras: ToolExtras,
): Promise<ContextItem[]> {
  switch (functionName) {
    case BuiltInToolNames.ReadFile:
      return await readFileImpl(args, extras);
    case BuiltInToolNames.ReadFileRange:
      return await readFileRangeImpl(args, extras);
    case BuiltInToolNames.CreateNewFile:
      return await createNewFileImpl(args, extras);
    case BuiltInToolNames.RenameFile:
      return await renameFileImpl(args, extras);
    case BuiltInToolNames.GrepSearch:
      return await grepSearchImpl(args, extras);
    case BuiltInToolNames.FileGlobSearch:
      return await fileGlobSearchImpl(args, extras);
    case BuiltInToolNames.RunTerminalCommand:
      return await runTerminalCommandImpl(args, extras);
    case BuiltInToolNames.TerminalSession:
      return await terminalSessionImpl(args, extras);
    case BuiltInToolNames.InteractiveTerminal:
      return await interactiveTerminalImpl(args, extras);
    case BuiltInToolNames.SearchWeb:
      return await searchWebImpl(args, extras);
    case BuiltInToolNames.TakeScreenshot:
      return await takeScreenshotImpl(args, extras);
    case BuiltInToolNames.ComputerControl:
      return await computerControlImpl(args, extras);
    case BuiltInToolNames.ReadImage:
      return await readImageImpl(args, extras);
    case BuiltInToolNames.FetchUrlContent:
      return await fetchUrlContentImpl(args, extras);
    case BuiltInToolNames.ViewDiff:
      return await viewDiffImpl(args, extras);
    case BuiltInToolNames.LSTool:
      return await lsToolImpl(args, extras);
    case BuiltInToolNames.ReadCurrentlyOpenFile:
      return await readCurrentlyOpenFileImpl(args, extras);
    case BuiltInToolNames.CreateRuleBlock:
      return await createRuleBlockImpl(args, extras);
    case BuiltInToolNames.RequestRule:
      return await requestRuleImpl(args, extras);
    case BuiltInToolNames.CodebaseTool:
      return await codebaseToolImpl(args, extras);
    case BuiltInToolNames.SearchMcpTools:
      return await searchMcpToolsImpl(args, extras);
    case BuiltInToolNames.ReadSkill:
      return await readSkillImpl(args, extras);
    case BuiltInToolNames.SearchSkills:
      return await searchSkillsImpl(args, extras);
    case BuiltInToolNames.InstallSkill:
      return await installSkillImpl(args, extras);
    case BuiltInToolNames.RememberFact:
      return await rememberFactImpl(args, extras);
    case BuiltInToolNames.RecallMemory:
      return await recallMemoryImpl(args, extras);
    case BuiltInToolNames.ForgetFact:
      return await forgetFactImpl(args, extras);
    case BuiltInToolNames.ExpandToolOutput:
      return await expandToolOutputImpl(args, extras);
    case BuiltInToolNames.LoadTools:
      return await loadToolsImpl(args, extras);
    case BuiltInToolNames.DelegateResearch:
      return await delegateResearchImpl(args, extras);
    case BuiltInToolNames.DelegateWrite:
      return await delegateWriteImpl(args, extras);
    case BuiltInToolNames.DelegateStatus:
      return await delegateStatusImpl(args, extras);
    case BuiltInToolNames.SearchSessions:
      return await searchSessionsImpl(args, extras);
    case BuiltInToolNames.ViewRepoMap:
      return await viewRepoMapImpl(args, extras);
    case BuiltInToolNames.ViewSubdirectory:
      return await viewSubdirectoryImpl(args, extras);
    case BuiltInToolNames.BrowserListTabs:
    case BuiltInToolNames.BrowserReadPage:
    case BuiltInToolNames.BrowserReadCursor:
    case BuiltInToolNames.BrowserWait:
    case BuiltInToolNames.BrowserScroll:
    case BuiltInToolNames.BrowserClick:
    case BuiltInToolNames.BrowserFill:
    case BuiltInToolNames.BrowserSelect:
    case BuiltInToolNames.BrowserSetChecked:
    case BuiltInToolNames.BrowserPressKey:
    case BuiltInToolNames.BrowserActionPlan:
    case BuiltInToolNames.BrowserSubmitForm:
    case BuiltInToolNames.BrowserReadConsole:
    case BuiltInToolNames.BrowserRunJavaScript:
      return await browserToolImpl(functionName, args, extras);
    default:
      throw new Error(`Tool "${functionName}" not found`);
  }
}

// Handles calls for core/non-client tools
// Returns an error context item if the tool call fails
// Note: Edit tool is handled on client
export async function callTool(
  tool: Tool,
  toolCall: ToolCall,
  extras: ToolExtras,
): Promise<{
  contextItems: ContextItem[];
  errorMessage: string | undefined;
  errorReason?: ContinueErrorReason;
  mcpUiState?: McpUiState;
  mcpError?: McpErrorRecord;
}> {
  const isMcpCall =
    tool.function.name === BuiltInToolNames.CallMcpTool ||
    !!tool.uri?.startsWith("mcp://");
  const modelKind = modelKindForExtras(extras);
  let mcpIdentity: { serverId?: string; toolName?: string } = {};
  let mcpIdentityTrust: McpIdentityTrust = {};
  if (tool.uri?.startsWith("mcp://")) {
    try {
      const decoded = decodeMCPToolUri(tool.uri);
      if (decoded) {
        mcpIdentity = { serverId: decoded[0], toolName: decoded[1] };
        // Identity comes from the configured tool uri, not the model.
        mcpIdentityTrust = { serverIdKnown: true, toolNameKnown: true };
      }
    } catch {
      // Identity stays unknown; the fallback record hashes names.
    }
  }
  if (isMcpCall && extras.abortSignal?.aborted) {
    return {
      contextItems: [],
      errorMessage: cancellationError(tool.function.name).message,
    };
  }
  let mcpCallSucceeded = false;
  let argsParseFailed = false;
  let builtInArgs: Record<string, any> | undefined;
  try {
    let args: Record<string, any>;
    try {
      args = parseToolCallArgs(toolCall);
    } catch (e) {
      // Unparseable arguments are a validation failure, not an
      // anonymous unknown failure. Extract wrapper identity
      // best-effort so failures attribute to their server and tool.
      argsParseFailed = true;
      if (tool.function.name === BuiltInToolNames.CallMcpTool) {
        mcpIdentity = extractWrapperIdentity(toolCall.function?.arguments);
        mcpIdentityTrust = knownMcpIdentity(
          extras.config.tools,
          mcpIdentity.serverId,
          mcpIdentity.toolName,
        );
      }
      throw e;
    }
    builtInArgs = args;
    let contextItems: ContextItem[];
    let mcpUiState: McpUiState | undefined;

    if (tool.function.name === BuiltInToolNames.CallMcpTool) {
      const serverId = typeof args.server_id === "string" ? args.server_id : "";
      const toolName = typeof args.tool_name === "string" ? args.tool_name : "";
      mcpIdentity = {
        serverId: serverId || undefined,
        toolName: toolName || undefined,
      };
      mcpIdentityTrust = knownMcpIdentity(
        extras.config.tools,
        mcpIdentity.serverId,
        mcpIdentity.toolName,
      );
      if (serverId && mcpLoopBudgetExhausted(extras.sessionId, serverId)) {
        const stop = currentMcpLoopStop({
          sessionId: extras.sessionId,
          serverId,
          toolName: toolName || "unknown-tool",
          code: "STATE_CONFLICT",
        });
        throw loopError(
          `Blocked MCP failure loop: ${stop?.summary ?? `server "${serverId}" reached the consecutive MCP failure budget in this session.`}`,
          {
            classification: "STATE_CONFLICT",
            code: "STATE_CONFLICT",
            serverId,
            toolName: toolName || "unknown-tool",
            sessionId: extras.sessionId,
            eventId: toolCall.id,
            identityTrust: mcpIdentityTrust,
            modelKind,
            stop,
          },
        );
      }
      if (!serverId || !toolName) {
        throw wrapperFailureError(
          `Invalid MCP tool call: ${[
            ...(!serverId ? ["server_id"] : []),
            ...(!toolName ? ["tool_name"] : []),
          ].join(
            " and ",
          )} ${!serverId && !toolName ? "are" : "is"} required. Use the exact server_id and tool_name returned by search_mcp_tools. Do not retry unchanged.`,
          {
            code: "VALIDATION_FAILED",
            serverId,
            toolName,
            signature: `field:${!serverId ? "server_id" : "tool_name"}`,
            fieldNames: [
              ...(!serverId ? ["server_id"] : []),
              ...(!toolName ? ["tool_name"] : []),
            ],
            sessionId: extras.sessionId,
            eventId: toolCall.id,
            identityTrust: mcpIdentityTrust,
            modelKind,
            recoverySteps: [
              "Run search_mcp_tools and copy the exact server_id and tool_name from its results.",
            ],
          },
        );
      }
      const toolArgs = args.arguments;
      if (
        toolArgs === null ||
        typeof toolArgs !== "object" ||
        Array.isArray(toolArgs)
      ) {
        throw wrapperFailureError(
          "call_mcp_tool requires arguments to be a JSON object returned for the discovered tool",
          {
            code: "VALIDATION_FAILED",
            serverId,
            toolName,
            signature: "field:arguments",
            fieldNames: ["arguments"],
            sessionId: extras.sessionId,
            eventId: toolCall.id,
            identityTrust: mcpIdentityTrust,
            modelKind,
          },
        );
      }

      const targetUri = `mcp://${encodeURIComponent(serverId)}/${encodeURIComponent(toolName)}`;
      let targetTool = extras.config.tools.find(
        (candidate) => candidate.uri === targetUri,
      );

      // Activation (#428): a validated call_mcp_tool selection may
      // connect a trusted, enabled, disconnected server. Disabled,
      // untrusted, and fingerprint-changed servers are never enabled
      // silently; they return the plain-words reason for the user.
      const manager = MCPManagerSingleton.getInstance();
      let connection = manager.getConnection(serverId);
      if (!connection) {
        const untrusted = getUntrustedWorkspaceServers().find(
          (server) => server.id === serverId,
        );
        if (untrusted) {
          const decision = activationDecisionForState(
            "untrusted",
            untrusted.name,
          );
          throw new Error(decision.reason);
        }
        const preset = findMcpPreset(serverId);
        if (preset && !targetTool && !mcpIdentityTrust.serverIdKnown) {
          throw wrapperFailureError(
            `Unknown MCP tool. MCP server "${serverId}" is not configured. ` +
              `A preset named "${preset.title}" exists. Ask the user to add and enable it in MCP settings. Do not install it automatically.`,
            {
              code: "TOOL_NOT_FOUND",
              serverId,
              toolName,
              signature: "code:TOOL_NOT_FOUND",
              fieldNames: ["server_id"],
              sessionId: extras.sessionId,
              eventId: toolCall.id,
              identityTrust: mcpIdentityTrust,
              modelKind,
              recoverySteps: [
                "Ask the user to add and enable the preset in MCP settings. Do not install it automatically.",
              ],
            },
          );
        }
      }
      if (connection && connection.status !== "connected") {
        const state = classifyMcpDiscoveryState({
          status: connection.status,
          errors: connection.errors,
          disabled:
            connection.status === "disabled" || isMcpServerDisabled(serverId),
        });
        const decision = activationDecisionForState(
          state,
          connection.options.name,
        );
        if (
          decision.action === "connect-then-execute" ||
          decision.action === "reconnect-once-then-execute"
        ) {
          console.info(
            `[mcp] Activating server "${serverId}" for tool "${toolName}": ${decision.reason}`,
          );
          await manager.refreshConnection(serverId);
          connection = manager.getConnection(serverId);
        } else if (decision.action === "wait-then-execute") {
          for (let attempt = 0; attempt < 50; attempt++) {
            if (connection.status === "connected") break;
            await new Promise((resolve) => setTimeout(resolve, 100));
            connection = manager.getConnection(serverId) ?? connection;
          }
        } else {
          throw new Error(decision.reason);
        }
        if (!connection || connection.status !== "connected") {
          const afterState = classifyMcpDiscoveryState({
            status: connection?.status ?? "not-connected",
            errors: connection?.errors,
            disabled: connection?.status === "disabled",
          });
          const after = activationDecisionForState(
            afterState,
            connection?.options.name ?? serverId,
          );
          const detail = connection?.errors?.[0]
            ? ` ${connection.errors[0].slice(0, 300)}`
            : "";
          throw new Error(
            `MCP server "${serverId}" could not be activated (${afterState}). ${after.reason}${detail}`,
          );
        }
      }

      if (!targetTool && connection?.status === "connected") {
        const liveTool = connection.tools.find(
          (candidate) => candidate.name === toolName,
        );
        if (liveTool) {
          targetTool = {
            displayTitle: `${connection.options.name} ${liveTool.name}`,
            function: {
              description: liveTool.description,
              name: toolName,
              parameters: liveTool.inputSchema,
            },
            readonly: isMcpToolReadOnly(connection.options, liveTool),
            type: "function" as const,
            uri: targetUri,
            group: connection.options.name,
            originalFunctionName: liveTool.name,
          } as Tool;
        }
      }
      if (!targetTool) {
        const configured = [
          ...extras.config.tools
            .filter((candidate) => candidate.uri?.startsWith("mcp://"))
            .flatMap((candidate) => {
              const rest = candidate.uri!.slice("mcp://".length);
              const slash = rest.indexOf("/");
              if (slash < 0) return [];
              try {
                return decodeURIComponent(rest.slice(0, slash)) === serverId
                  ? [decodeURIComponent(rest.slice(slash + 1))]
                  : [];
              } catch {
                return [];
              }
            }),
          ...(connection?.tools.map((candidate) => candidate.name) ?? []),
        ]
          .filter((name, index, all) => all.indexOf(name) === index)
          .sort((a, b) => a.localeCompare(b));
        const unknownClassification = classifyMcpToolFailure({
          serverId,
          toolName,
          effect: "side-effecting",
          message: "unknown tool",
          mcpErrorCode: -32601,
          schemaContext: { availableTools: configured },
        });
        throw wrapperFailureError(
          configured.length
            ? `Unknown MCP tool. The requested tool_name is not configured for the selected server.\n\n${unknownClassification.guidance}`
            : `Unknown MCP server. No tools are configured for that server_id; check the server_id from search_mcp_tools.\n\n${unknownClassification.guidance}`,
          {
            code: "TOOL_NOT_FOUND",
            serverId,
            toolName,
            signature: "code:TOOL_NOT_FOUND",
            fieldNames: configured.length ? ["tool_name"] : ["server_id"],
            sessionId: extras.sessionId,
            eventId: toolCall.id,
            identityTrust: mcpIdentityTrust,
            modelKind,
            recoverySteps: unknownClassification.nextSteps,
            unchangedRetryLimit: unknownClassification.maxAttempts,
          },
        );
      }

      if (!connection || connection.status !== "connected") {
        throw wrapperFailureError(`MCP server "${serverId}" is not connected`, {
          code: "MCP_SERVER_UNREACHABLE",
          serverId,
          toolName,
          signature: "code:MCP_SERVER_UNREACHABLE",
          sessionId: extras.sessionId,
          eventId: toolCall.id,
          unchangedRetryLimit: 1,
          identityTrust: mcpIdentityTrust,
          modelKind,
        });
      }
      const connectionTool = connection.tools.find(
        (candidate) => candidate.name === toolName,
      );
      if (!connectionTool) {
        const staleClassification = classifyMcpToolFailure({
          serverId,
          toolName,
          effect: "side-effecting",
          message: "unknown tool",
          mcpErrorCode: -32601,
          schemaContext: {
            availableTools: connection.tools.map((tool) => tool.name),
          },
        });
        throw wrapperFailureError(
          `Unknown MCP tool. MCP tool "${toolName}" is no longer available on server "${serverId}". Search MCP tools again.\n\n${staleClassification.guidance}`,
          {
            code: "TOOL_NOT_FOUND",
            serverId,
            toolName,
            signature: "code:TOOL_NOT_FOUND",
            fieldNames: ["tool_name"],
            sessionId: extras.sessionId,
            eventId: toolCall.id,
            identityTrust: mcpIdentityTrust,
            modelKind,
            recoverySteps: staleClassification.nextSteps,
            unchangedRetryLimit: staleClassification.maxAttempts,
          },
        );
      }
      const targetSchema =
        (connectionTool as any).inputSchema ?? targetTool.function.parameters;
      const coercedToolArgs = coerceArgsToSchema(
        toolArgs as Record<string, unknown>,
        targetSchema,
      );
      const validation = validateMcpToolArgumentsDetailed(
        targetSchema,
        coercedToolArgs,
      );
      if (validation) {
        throw validationLoopError(
          extras.sessionId,
          serverId,
          toolName,
          targetSchema,
          validation.error,
          validation.fieldNames,
          mcpIdentityTrust,
          toolCall.id,
          validation.failures,
          hashToolArguments(coercedToolArgs),
          modelKind,
        );
      }

      const result = await callToolFromUri(
        targetTool.uri!,
        coercedToolArgs,
        {
          ...extras,
          tool: targetTool,
          toolCallId: extras.toolCallId ?? toolCall.id,
        },
        () => {
          mcpCallSucceeded = true;
        },
      );
      contextItems = result.contextItems;
      mcpUiState = result.mcpUiState;
    } else if (tool.uri) {
      const result = await callToolFromUri(
        tool.uri,
        args,
        { ...extras, toolCallId: extras.toolCallId ?? toolCall.id },
        () => {
          mcpCallSucceeded = true;
        },
      );
      contextItems = result.contextItems;
      mcpUiState = result.mcpUiState;
    } else {
      // Built-in loop breaker: identical failures escalate, then block
      // before execution, mirroring the MCP breaker. Corrected calls
      // (different argument fingerprint) stay allowed.
      const blocked = builtInLoopBlockedMessage(
        extras.sessionId,
        tool.function.name,
        args,
      );
      if (blocked) {
        const error = new Error(blocked) as Error & {
          builtInLoopBlocked?: boolean;
        };
        error.builtInLoopBlocked = true;
        throw error;
      }
      contextItems = await callBuiltInTool(tool.function.name, args, extras);
      recordBuiltInLoopSuccess(extras.sessionId, tool.function.name);
    }
    if (isMcpCall) mcpCallSucceeded = true;
    contextItems = await describeImagesForTextModel(contextItems, extras);
    const compression = resolveToolOutputCompressionSettings(
      extras.config.experimental,
    );
    if (compression.enabled) {
      const isMcp =
        tool.function.name === BuiltInToolNames.CallMcpTool ||
        !!tool.uri?.startsWith("mcp://");
      await compressContextItems(
        tool.function.name,
        args,
        isMcp,
        contextItems,
        compression,
      );
    }
    if (tool.faviconUrl) {
      contextItems.forEach((item) => {
        item.icon = tool.faviconUrl;
      });
    }

    return {
      contextItems,
      errorMessage: undefined,
      mcpUiState,
    };
  } catch (e) {
    // Fallback for MCP failure paths without a specific record site
    // above (for example unparseable wrapper arguments). Marked
    // errors already recorded exactly once; a failure after the MCP
    // call succeeded is not an MCP tool failure.
    let fallbackLoopNote: string | undefined;
    if (
      isMcpCall &&
      !mcpCallSucceeded &&
      !(e as LedgerMarkedError | null)?.mcpLedgerRecorded &&
      !(e as LedgerMarkedError | null)?.mcpCancellation
    ) {
      // Loop counting first, ledger second: a blocked ledger write
      // must never prevent this failure from counting. Cancellation
      // is marked above and never reaches here.
      const code = argsParseFailed ? "VALIDATION_FAILED" : "UNKNOWN_FAILURE";
      const loop = recordMcpLoopFailure({
        sessionId: extras.sessionId,
        serverId: mcpIdentity.serverId,
        toolName: mcpIdentity.toolName,
        code,
        signature: argsParseFailed ? "field:arguments" : "code:UNKNOWN_FAILURE",
        eventId: toolCall.id,
        recoverySteps: argsParseFailed
          ? [
              "Retry with arguments as a JSON object matching the discovered tool schema. Do not retry unchanged.",
            ]
          : undefined,
      });
      const existing = (e as { mcpError?: McpErrorRecord } | null)?.mcpError;
      if (e && typeof e === "object") {
        (e as { mcpError?: McpErrorRecord }).mcpError = {
          code: existing?.code ?? code,
          serverId:
            existing?.serverId ??
            normalizeMcpLoopIdentity(mcpIdentity.serverId, "unknown-server"),
          toolName:
            existing?.toolName ??
            normalizeMcpLoopIdentity(mcpIdentity.toolName, "unknown-tool"),
          retrySafe: existing?.retrySafe ?? false,
          sideEffectUnknown: existing?.sideEffectUnknown ?? false,
          loopStop: loop.stop ?? existing?.loopStop,
        };
      }
      fallbackLoopNote = loop.stop?.summary ?? loop.escalation;
      try {
        recordMcpToolFailure({
          classification: code,
          serverId: mcpIdentity.serverId,
          toolName: mcpIdentity.toolName,
          fieldNames: argsParseFailed ? ["arguments"] : undefined,
          sessionId: extras.sessionId,
          eventId: toolCall.id,
          identityTrust: mcpIdentityTrust,
          modelKind,
        });
      } catch {
        // Diagnostics must never change the tool error.
      }
    }
    console.warn(errorLogLine(describeError(`tools/${tool.function.name}`, e)));
    let errorMessage = `${e}`;
    let errorReason: ContinueErrorReason | undefined;

    if (e instanceof ContinueError) {
      errorMessage = e.message;
      errorReason = e.reason;
    } else if (e instanceof Error) {
      errorMessage = e.message;
    }

    if (fallbackLoopNote && !errorMessage.includes(fallbackLoopNote)) {
      errorMessage = `${errorMessage}\n\n${fallbackLoopNote}`;
    }

    // Built-in tool failures get the same structured guidance as MCP
    // failures (issue #401), failure path only. MCP failures already
    // carry guidance and an mcpError record; ContinueError already has
    // a structured reason. Unknown read-only failures stay plain to
    // avoid guidance noise.
    const mcpError = (e as { mcpError?: McpErrorRecord } | null)?.mcpError;
    const loopBlocked =
      (e as { builtInLoopBlocked?: boolean } | null)?.builtInLoopBlocked ===
      true;
    if (
      !mcpError &&
      !loopBlocked &&
      !tool.uri &&
      tool.function.name !== BuiltInToolNames.CallMcpTool
    ) {
      const classification = classifyMcpToolFailure({
        serverId: "builtin",
        toolName: tool.function.name,
        label: "Tool",
        effect: classifyOperation({
          name: tool.function.name,
          readonly: tool.readonly,
        }),
        message: errorMessage,
      });
      const escalation = recordBuiltInLoopFailure(
        extras.sessionId,
        tool.function.name,
        builtInArgs ?? {},
        classification.code,
        toolCall.id,
      );
      if (
        !(e instanceof ContinueError) &&
        (classification.code !== "UNKNOWN_FAILURE" ||
          classification.sideEffectUnknown)
      ) {
        errorMessage = `${capMcpErrorText(errorMessage)}\n\n${classification.guidance}`;
      }
      if (escalation && !errorMessage.includes(escalation)) {
        errorMessage = `${errorMessage}\n\n${escalation}`;
      }
    }

    const compression = resolveToolOutputCompressionSettings(
      extras.config.experimental,
    );
    errorMessage = budgetToolErrorMessage(
      tool.function.name,
      tool.function.name === BuiltInToolNames.CallMcpTool ||
        !!tool.uri?.startsWith("mcp://"),
      errorMessage,
      compression,
    );

    return {
      contextItems: [],
      errorMessage,
      errorReason,
      mcpError,
    };
  }
}
