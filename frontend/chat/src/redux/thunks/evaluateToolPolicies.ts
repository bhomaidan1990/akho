import { ToolPolicy } from "@continuedev/shared/tools/terminalSecurity";
import {
  budgetToolOutputForModel,
  CLIENT_TOOL_ERROR_CHAR_CAP,
} from "../../util/toolOutputBudget";
import { MCPServerStatus, Tool, ToolCallState } from "@continuedev/shared";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { normalizeTerminalSessionAction } from "@continuedev/shared/tools/definitions/terminalSession";
import {
  closestMcpToolName,
  formatMcpToolNameList,
} from "@continuedev/shared/tools/mcpToolName";
import {
  assessMcpToolArguments,
  coerceMcpArgsToSchema,
  validateMcpToolArgumentsDetailed,
} from "@continuedev/shared/tools/mcpArgumentValidation";
import {
  applyAuditGate,
  resolveAutonomySettings,
} from "@continuedev/shared/tools/permissions/autonomyPolicy";
import {
  argsFingerprint,
  classifyToolRisk,
  decidePermission,
  makeAuditEntry,
  outcomeForPolicy,
  PermissionAuditEntry,
  PermissionInput,
  PermissionMode,
  PermissionReason,
  PermissionRule,
  redactArgSummary,
} from "@continuedev/shared/tools/permissions/permissionModes";
import {
  normalizeModelKindClass,
  type ModelKindClass,
} from "@continuedev/shared/llm/modelKind";
import {
  isMcpRecordLoopFailureResult,
  mcpLoopAccountingUnavailableStop,
  type McpLoopFailureCode,
} from "@continuedev/shared/contracts/diagnostics";
import { IIdeMessenger } from "../../context/IdeMessenger";
import { isEditTool } from "../../util/toolCallState";
import {
  errorToolCall,
  setToolCallAwaitingApproval,
  setToolCallSessionRecoveryApproved,
  updateToolCallOutput,
} from "../slices/sessionSlice";
import {
  computeMcpSessionRecoveryApprovalBinding,
  isMcpSessionBoundTool,
  MASKED_MCP_SESSION_RECOVERY_VALUE,
} from "@continuedev/shared/context/mcp/mcpSessionRecovery";
import {
  deriveMcpModelCapability,
  evaluateMcpToolCapability,
  type McpModelCapability,
} from "@continuedev/shared/context/mcp/mcpToolModalities";
import { resolveFrontendMcpToolModalities } from "../util/mcpModelCapability";
import {
  isTrustedEnabledConnectedMcpServer,
  mcpServerInactiveCause,
} from "@continuedev/shared/context/mcp/mcpPresets";
import {
  addPermissionAudit,
  DEFAULT_TOOL_SETTING,
  pinnedToolPolicy,
  toolDefinition,
  ToolGroupPolicies,
  ToolPolicies,
} from "../slices/uiSlice";
import { AppThunkDispatch } from "../store";

interface EvaluatedPolicy {
  policy: ToolPolicy;
  displayValue?: string;
  toolCallState: ToolCallState;
  auditEntry?: PermissionAuditEntry;
  /** MCP failure loop budget exhausted: halt the run (issue #437). */
  mcpLoopStop?: boolean;
  /** Approval covered one session re-init plus retry (issue 440). */
  mcpSessionRecoveryApproved?: boolean;
  mcpSessionRecoveryApprovalBinding?: string;
}

export interface PermissionSettings {
  mode: PermissionMode;
  rules: PermissionRule[];
  /** True only when the user opted into Autonomous for this session. */
  autonomousOptedIn: boolean;
  /** Session id; core persists only a fingerprint of it in the audit log. */
  sessionId?: string;
  /**
   * Selected-model image capability for the MCP modality gate
   * (issue 446), derived by the frontend adapter in
   * streamNormalInput. Omitted by older callers: derived as both
   * false here, so the gate fails closed instead of being skipped.
   */
  modelCapability?: McpModelCapability;
  /**
   * Coarse model kind class for ledger attribution (issue #477),
   * derived by the frontend adapter in streamNormalInput with the
   * shared derivation. Omitted by older callers: records as
   * "unknown" and never changes the policy decision.
   */
  modelKind?: ModelKindClass;
  /**
   * Server status snapshot for live modality resolution when the
   * configured tool snapshot carries no modalities (issue 446).
   */
  mcpServerStatuses?: MCPServerStatus[];
}

/**
 * Evaluates the tool policy for a tool call, including dynamic policy evaluation
 * Note that tool group policies are not considered here because activeTools already excludes disabled groups
 */
function getMostRestrictivePolicy(...policies: ToolPolicy[]): ToolPolicy {
  if (policies.includes("disabled")) return "disabled";
  if (policies.includes("allowedWithPermission"))
    return "allowedWithPermission";
  return "allowedWithoutPermission";
}

function mcpUriParts(
  tool: Tool,
): { serverId: string; toolName: string } | undefined {
  if (!tool.uri?.startsWith("mcp://")) return undefined;
  const rest = tool.uri.slice("mcp://".length);
  const slash = rest.indexOf("/");
  if (slash < 0) return undefined;
  try {
    return {
      serverId: decodeURIComponent(rest.slice(0, slash)),
      toolName:
        tool.originalFunctionName ?? decodeURIComponent(rest.slice(slash + 1)),
    };
  } catch {
    return undefined;
  }
}

function parseInnerArguments(
  value: unknown,
): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // Small models append junk after a valid first JSON object, for
      // example {"filepath":"..."}]{"filepath"}. Parse the first balanced
      // object and ignore the trailing junk.
      const start = value.indexOf("{");
      if (start >= 0) {
        let depth = 0;
        let inString = false;
        let escaped = false;
        for (let i = start; i < value.length; i++) {
          const ch = value[i];
          if (inString) {
            if (escaped) escaped = false;
            else if (ch === "\\") escaped = true;
            else if (ch === '"') inString = false;
          } else if (ch === '"') inString = true;
          else if (ch === "{") depth++;
          else if (ch === "}" && --depth === 0) {
            try {
              const parsed = JSON.parse(value.slice(start, i + 1));
              if (
                parsed &&
                typeof parsed === "object" &&
                !Array.isArray(parsed)
              ) {
                return parsed;
              }
            } catch {
              return undefined;
            }
            break;
          }
        }
      }
      return undefined;
    }
  }
  return undefined;
}

function directMcpCandidates(
  allTools: Tool[],
  parsedArgs: Record<string, unknown>,
  requestedName: string,
): { tool: Tool; serverId: string; toolName: string }[] {
  const wantedServer =
    typeof parsedArgs.server_id === "string" ? parsedArgs.server_id : undefined;
  const wantedTool =
    typeof parsedArgs.tool_name === "string"
      ? parsedArgs.tool_name
      : requestedName;
  return allTools.flatMap((tool) => {
    const parts = mcpUriParts(tool);
    return parts &&
      parts.toolName === wantedTool &&
      (!wantedServer || parts.serverId === wantedServer)
      ? [{ tool, ...parts }]
      : [];
  });
}

function invalidArgumentsMessage(label: string): string {
  return `Invalid tool arguments for ${label} (invalid arguments: the "arguments" value is not a valid JSON object matching the discovered tool schema). Retry with arguments as a JSON object, for example call_mcp_tool with {"server_id": "<server_id>", "tool_name": "<tool_name>", "arguments": {...}}. Do not retry the same malformed arguments.`;
}

function ambiguousMcpMessage(
  requestedName: string,
  candidates: { serverId: string; toolName: string }[],
): string {
  const labels = candidates
    .map(({ serverId, toolName }) => `${serverId}/${toolName}`)
    .sort((a, b) => a.localeCompare(b));
  const list =
    labels.length <= 8
      ? labels.join(", ")
      : `first 8 of ${labels.length}: ${labels.slice(0, 8).join(", ")}`;
  return `Ambiguous MCP tool "${requestedName.slice(0, 100)}": it matches multiple MCP servers (${list}). Call call_mcp_tool with an exact server_id and tool_name from search_mcp_tools. Do not retry the bare tool name.`;
}

/**
 * Inner arguments for a wrapper or direct MCP call. Arguments may arrive
 * as an object, as a stringified JSON object, nested under a second
 * "arguments" key, or as direct fields outside the arguments object.
 * Returns undefined when an "arguments" value is present but is not a
 * valid JSON object, so the caller can reject it with a usable error
 * instead of guessing or wrapping the malformed value as a new argument.
 */
function innerArguments(
  parsedArgs: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const extras = Object.fromEntries(
    Object.entries(parsedArgs).filter(
      ([key]) =>
        key !== "server_id" && key !== "tool_name" && key !== "arguments",
    ),
  );
  if (!("arguments" in parsedArgs)) {
    return extras;
  }
  const inner = parseInnerArguments(
    (parseInnerArguments(parsedArgs.arguments) as any)?.arguments ??
      parsedArgs.arguments,
  );
  if (!inner) return undefined;
  // Direct fields outside the arguments object are supplied arguments too;
  // the explicit arguments object wins on a duplicate key.
  return { ...extras, ...inner };
}

/**
 * Small models often call a discovered MCP tool as a direct function,
 * sometimes with wrapper arguments and stringified inner arguments.
 * Repair a unique match to the exact call_mcp_tool shape so approval,
 * pinning and Always allow scoping are identical to a correct call.
 * Ambiguous or unknown names are not repaired, and neither are calls
 * whose arguments value is not a valid JSON object. A successful repair
 * records a repairNote for the turn trace instead of showing the model
 * or the user a raw correction error.
 */
export function repairDirectMcpToolCall(
  toolCallState: ToolCallState,
  allTools: Tool[],
): ToolCallState | undefined {
  const requestedName = toolCallState.toolCall.function.name;
  const parsedArgs = parseInnerArguments(toolCallState.parsedArgs) ?? {};
  if (requestedName === BuiltInToolNames.CallMcpTool) {
    const inner = innerArguments(parsedArgs);
    if (
      !inner ||
      (!("arguments" in parsedArgs) && !Object.keys(inner).length)
    ) {
      return undefined;
    }
    const hasExtras = Object.keys(parsedArgs).some(
      (key) =>
        key !== "server_id" && key !== "tool_name" && key !== "arguments",
    );
    if (
      !hasExtras &&
      JSON.stringify(inner) === JSON.stringify(parsedArgs.arguments)
    ) {
      return undefined;
    }
    const repairedArgs: Record<string, unknown> = {};
    if ("server_id" in parsedArgs)
      repairedArgs.server_id = parsedArgs.server_id;
    if ("tool_name" in parsedArgs)
      repairedArgs.tool_name = parsedArgs.tool_name;
    repairedArgs.arguments = inner;
    if (JSON.stringify(repairedArgs) === JSON.stringify(parsedArgs)) {
      return undefined;
    }
    const candidates = directMcpCandidates(allTools, parsedArgs, requestedName);
    const label =
      candidates.length === 1
        ? ` (${candidates[0].serverId}/${candidates[0].toolName})`
        : "";
    return {
      ...toolCallState,
      repairNote:
        toolCallState.repairNote ??
        `Repaired call_mcp_tool arguments${label}: normalized them into the arguments object.`,
      parsedArgs: repairedArgs,
      processedArgs: repairedArgs,
      toolCall: {
        ...toolCallState.toolCall,
        function: {
          ...toolCallState.toolCall.function,
          arguments: JSON.stringify(repairedArgs),
        },
      },
    };
  }
  // A call using an advertised tool name exactly (built-in or direct-MCP
  // mode) is already in the shape the model was offered; judge it as-is
  // instead of rewriting it to the wrapper.
  if (allTools.some((tool) => tool.function.name === requestedName)) {
    return undefined;
  }
  const candidates = directMcpCandidates(allTools, parsedArgs, requestedName);
  if (candidates.length !== 1) return undefined;
  const inner = innerArguments(parsedArgs);
  if (!inner) return undefined;
  const { serverId, toolName } = candidates[0];
  const repairedArgs = {
    server_id: serverId,
    tool_name: toolName,
    arguments: inner,
  };
  const wrapperTool = allTools.find(
    (tool) => tool.function.name === BuiltInToolNames.CallMcpTool,
  );
  return {
    ...toolCallState,
    tool: wrapperTool ?? toolCallState.tool,
    repairNote:
      toolCallState.repairNote ??
      `Repaired direct MCP call "${requestedName.slice(0, 100)}" to call_mcp_tool (${serverId}/${toolName}).`,
    parsedArgs: repairedArgs,
    processedArgs: repairedArgs,
    toolCall: {
      ...toolCallState.toolCall,
      function: {
        ...toolCallState.toolCall.function,
        name: BuiltInToolNames.CallMcpTool,
        arguments: JSON.stringify(repairedArgs),
      },
    },
  };
}

export async function evaluateToolPolicy(
  ideMessenger: IIdeMessenger,
  activeTools: Tool[],
  toolCallState: ToolCallState,
  toolPolicies: ToolPolicies,
  allTools: Tool[],
  toolGroupSettings: ToolGroupPolicies,
  mode: string,
  approvedDefinitions: Record<string, string> = {},
  permissions?: PermissionSettings,
): Promise<EvaluatedPolicy> {
  // Repair before judging: a direct MCP call, stringified arguments and
  // direct arguments outside the arguments object all become the exact
  // call_mcp_tool shape, so approval and Always-allow scoping below are
  // identical to a correct call. Built-in names, unknown names, ambiguous
  // names and invalid JSON arguments are left untouched and rejected
  // honestly below. Repair never widens permission.
  toolCallState =
    repairDirectMcpToolCall(toolCallState, allTools) ?? toolCallState;
  const requestedName = toolCallState.toolCall.function.name;
  // Fail closed when a caller forgets parent settings (slice 3D): Manual,
  // no Autonomous opt-in, instead of silently inheriting tool defaults.
  const autonomy = resolveAutonomySettings(permissions);
  const effectivePermissions: PermissionSettings = {
    mode: autonomy.mode,
    rules: permissions?.rules ?? [],
    autonomousOptedIn: autonomy.autonomousOptedIn,
    sessionId: permissions?.sessionId,
    modelCapability: deriveMcpModelCapability({
      chatSeesImages: permissions?.modelCapability?.chatSeesImages,
      describerSeesImages: permissions?.modelCapability?.hasImageDescriber,
    }),
    mcpServerStatuses: permissions?.mcpServerStatuses,
    modelKind: normalizeModelKindClass(permissions?.modelKind),
  };

  let mcpSessionRecoveryApproved = false;
  let mcpSessionRecoveryApprovalBinding: string | undefined;
  const denyEntry = (
    toolName: string,
    reason: PermissionReason,
    args?: Record<string, unknown>,
    isMcp?: boolean,
  ): PermissionAuditEntry => ({
    timestamp: Date.now(),
    toolName,
    risk: classifyToolRisk(toolName, { isMcp }),
    mode: effectivePermissions.mode,
    reason,
    outcome: "denied",
    argSummary: redactArgSummary(toolName, args ?? {}),
  });

  /**
   * Record an MCP failure that never reaches backend tool execution.
   *
   * Two separate channels (issue #437):
   * - Loop accounting is awaited, with a bounded wait, because it
   *   decides whether another model turn may run. Only a validated
   *   "counted" result inside the budget lets the run continue.
   *   Timeout, rejection, error, a malformed reply, an explicit
   *   "unavailable", or a missing session all safe-stop: the policy
   *   stays disabled, mcpLoopStop is set, and a visible accounting
   *   unavailable summary is shown. A late reply cannot un-stop the
   *   decision already returned. There is no frontend counter; the
   *   backend singleton shared with callTool is the only counter.
   * - The diagnostics ledger report is best-effort fire-and-forget.
   *   Its delay, failure, or error never approves, denies, or stops
   *   a run, and it is never awaited here.
   *
   * Policy denials count loop-only as POLICY_DENIED with no ledger
   * event. User rejection is deliberately excluded: cancelToolCall
   * is the user skipping a call, not a model failure, and is never
   * counted here or there.
   */
  const LOOP_ACCOUNTING_TIMEOUT_MS = 1000;
  const recordMcpFailure = async (
    input: {
      classification: McpLoopFailureCode;
      serverId?: string;
      toolName?: string;
      fieldNames?: string[];
      detailCode?: string;
    },
    options: { ledger: boolean } = { ledger: true },
  ): Promise<{ escalation?: string; stopSummary?: string }> => {
    const payload = {
      ...input,
      // Coarse class only, allowlist-normalized (issue #477). The
      // loop-accounting channel ignores it; the ledger stores it.
      modelKind: effectivePermissions.modelKind,
      sessionId: effectivePermissions.sessionId,
      // Exact-delivery identity: repeated policy evaluation of one
      // call is idempotent in the backend. Only a hash is stored.
      eventId: toolCallState.toolCallId,
    };
    if (options.ledger) {
      try {
        void Promise.resolve(
          ideMessenger.request("diagnostics/recordMcpToolFailure", payload),
        ).catch(() => {
          // Ledger diagnostics are best effort; denial stands.
        });
      } catch {
        // A synchronous messenger failure is still only diagnostics.
      }
    }
    const unavailable = {
      stopSummary: mcpLoopAccountingUnavailableStop().summary,
    };
    if (!effectivePermissions.sessionId) {
      return unavailable;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        ideMessenger.request("mcp/recordLoopFailure", payload),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(
            () => resolve(undefined),
            LOOP_ACCOUNTING_TIMEOUT_MS,
          );
        }),
      ]);
      if (
        result?.status === "success" &&
        isMcpRecordLoopFailureResult(result.content)
      ) {
        if (result.content.status === "counted") {
          return {
            escalation: result.content.loop.escalation,
            stopSummary: result.content.loop.stop?.summary,
          };
        }
        return { stopSummary: result.content.stop.summary };
      }
    } catch {
      // Accounting failure safe-stops below; denial stands either way.
    } finally {
      if (timer) clearTimeout(timer);
    }
    return unavailable;
  };
  const recordPolicyDenial = (
    identity: { serverId?: string; toolName?: string } | undefined,
    detailCode: string,
  ): Promise<{ escalation?: string; stopSummary?: string }> =>
    identity
      ? recordMcpFailure(
          { classification: "POLICY_DENIED", ...identity, detailCode },
          { ledger: false },
        )
      : Promise.resolve({});
  const withLoopGuidance = (
    display: string,
    loop: { escalation?: string; stopSummary?: string },
  ) =>
    loop.stopSummary
      ? `${display}\n\n${loop.stopSummary}`
      : loop.escalation
        ? `${display}\n${loop.escalation}`
        : display;

  /**
   * Durable-audit gate (slice 3D): every outcome is appended to core's
   * hash-chained audit log. An auto-approval is effective only after the
   * append succeeds; on audit failure it degrades to ask-first. Denies
   * and asks never depend on the audit store.
   */
  const AUDIT_APPEND_TIMEOUT_MS = 1000;
  const finish = async (
    policy: ToolPolicy,
    auditEntry: PermissionAuditEntry,
    displayValue?: string,
    mcpLoopStop?: boolean,
  ): Promise<EvaluatedPolicy> => {
    let auditOk = false;
    let stored: PermissionAuditEntry = auditEntry;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Bounded wait: a hung audit append must not hang a denial or
      // an ask. On timeout the append is treated as failed, which
      // degrades an auto-approval to ask-first through the gate
      // below and never changes a denial. A late append result is
      // ignored for this decision.
      const result = await Promise.race([
        ideMessenger.request("audit/append", {
          ...auditEntry,
          outcome: auditEntry.outcome ?? outcomeForPolicy(policy),
          sessionId: effectivePermissions.sessionId,
        }),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), AUDIT_APPEND_TIMEOUT_MS);
        }),
      ]);
      if (result?.status === "success") {
        auditOk = true;
        stored = result.content;
      } else if (result) {
        console.error("Durable audit append failed", result.error);
      } else {
        console.error("Durable audit append timed out");
      }
    } catch (e) {
      console.error("Durable audit append failed", e);
    } finally {
      if (timer) clearTimeout(timer);
    }
    const rawGate = applyAuditGate(policy, auditOk);
    const gate =
      rawGate.downgraded &&
      effectivePermissions.mode === "autonomous" &&
      effectivePermissions.autonomousOptedIn
        ? {
            policy: "disabled" as ToolPolicy,
            outcome: "denied" as const,
            downgraded: true,
          }
        : rawGate;
    toolCallState = {
      ...toolCallState,
      awaitingApproval: gate.policy === "allowedWithPermission",
    };
    return {
      policy: gate.policy,
      displayValue,
      mcpLoopStop,
      // A denied call never carries recovery approval.
      mcpSessionRecoveryApproved:
        gate.policy === "disabled" ? false : mcpSessionRecoveryApproved,
      mcpSessionRecoveryApprovalBinding:
        gate.policy === "disabled"
          ? undefined
          : mcpSessionRecoveryApprovalBinding,
      toolCallState,
      auditEntry: gate.downgraded
        ? {
            ...auditEntry,
            reason: "audit-unavailable",
            outcome: gate.outcome,
          }
        : stored,
    };
  };

  // Direct-MCP mode advertises the MCP tools themselves and omits the
  // search/call wrappers from activeTools to save context. A model may
  // still emit call_mcp_tool (or a bare MCP tool name that repair above
  // rewrote to it). Resolve the wrapper definition from allTools so the
  // call is judged by the wrapper and target policies below, instead of
  // failing as an unknown tool. This grants nothing by itself: a disabled
  // wrapper setting, an excluded group, an unknown target, pinning and
  // approval all still apply exactly as for an advertised wrapper.
  const activeTool =
    activeTools.find((tool) => tool.function.name === requestedName) ??
    (requestedName === BuiltInToolNames.CallMcpTool ||
    requestedName === BuiltInToolNames.SearchMcpTools
      ? allTools.find((tool) => tool.function.name === requestedName)
      : undefined);

  /**
   * MCP identity for loop-only policy-denial counting. Wrapper calls
   * use their server_id/tool_name arguments (normalized and hashed
   * in the backend when unsafe), direct MCP tools use their
   * configured uri identity, and search_mcp_tools counts in the
   * bounded unknown-server bucket. Non-MCP calls return undefined
   * and are never loop-counted.
   */
  const mcpPolicyIdentity = (
    tool?: Tool,
  ): { serverId?: string; toolName?: string } | undefined => {
    if (requestedName === BuiltInToolNames.CallMcpTool) {
      return {
        serverId:
          typeof toolCallState.parsedArgs?.server_id === "string"
            ? toolCallState.parsedArgs.server_id
            : undefined,
        toolName:
          typeof toolCallState.parsedArgs?.tool_name === "string"
            ? toolCallState.parsedArgs.tool_name
            : undefined,
      };
    }
    if (requestedName === BuiltInToolNames.SearchMcpTools) {
      return { toolName: BuiltInToolNames.SearchMcpTools };
    }
    const parts =
      (tool ? mcpUriParts(tool) : undefined) ??
      (activeTool ? mcpUriParts(activeTool) : undefined);
    return parts
      ? { serverId: parts.serverId, toolName: parts.toolName }
      : undefined;
  };

  // Do not rely on the model's advertised tool list alone: reject
  // forged or stale write-capable calls here as well. Chat invokes no
  // MCP tools and stays non-mutating. Plan keeps built-in write tools
  // and shell out, but every tool of a trusted, enabled, connected
  // MCP server may run, read or write, with per-call approval
  // preserved (Belal decision 2026-12-26). Untrusted, disabled,
  // disconnected, or unknown MCP targets stay blocked with the exact
  // cause. Approval, trust, and pinning still apply below.
  const wrapperArgsForGate = toolCallState.parsedArgs ?? {};
  const gateServerId =
    typeof wrapperArgsForGate.server_id === "string"
      ? wrapperArgsForGate.server_id
      : "";
  const gateToolName =
    typeof wrapperArgsForGate.tool_name === "string"
      ? wrapperArgsForGate.tool_name
      : "";
  const gateTargetTool =
    requestedName === BuiltInToolNames.CallMcpTool &&
    gateServerId &&
    gateToolName
      ? allTools.find(
          (candidate) =>
            candidate.uri ===
            `mcp://${encodeURIComponent(gateServerId)}/${encodeURIComponent(gateToolName)}`,
        )
      : undefined;
  const directMcpParts = activeTool ? mcpUriParts(activeTool) : undefined;
  const planMcpServerId =
    requestedName === BuiltInToolNames.CallMcpTool
      ? gateServerId
      : directMcpParts?.serverId;
  const planMcpToolName =
    requestedName === BuiltInToolNames.CallMcpTool
      ? gateToolName
      : directMcpParts?.toolName;
  const planMcpStatus = planMcpServerId
    ? effectivePermissions.mcpServerStatuses?.find(
        (server) => server.id === planMcpServerId,
      )
    : undefined;
  const planMcpTargetKnown =
    requestedName === BuiltInToolNames.CallMcpTool
      ? gateTargetTool !== undefined
      : directMcpParts !== undefined;
  // A known target with no status snapshot was connected at config
  // load. A snapshot entry must be trusted, enabled, and connected.
  const planMcpBlockedCause =
    mode === "plan" &&
    (requestedName === BuiltInToolNames.CallMcpTool || directMcpParts)
      ? !planMcpTargetKnown
        ? "unknown MCP target"
        : planMcpStatus && !isTrustedEnabledConnectedMcpServer(planMcpStatus)
          ? mcpServerInactiveCause(planMcpStatus)
          : undefined
      : undefined;
  const planMcpWriteTarget = planMcpBlockedCause !== undefined;
  // terminal_session is action-aware like the wrapper target check:
  // list and poll only read session state, so Plan may use them;
  // run, interrupt, and close mutate and stay denied in Plan.
  const terminalSessionAction =
    requestedName === BuiltInToolNames.TerminalSession
      ? normalizeTerminalSessionAction(toolCallState.parsedArgs ?? {})
      : undefined;
  const planTerminalSessionReadOnly =
    mode === "plan" &&
    (terminalSessionAction === "list" || terminalSessionAction === "poll");
  if (
    (mode === "chat" || mode === "plan") &&
    !planTerminalSessionReadOnly &&
    (requestedName === BuiltInToolNames.RunTerminalCommand ||
      planMcpWriteTarget ||
      (mode === "chat" &&
        (requestedName === BuiltInToolNames.SearchMcpTools ||
          requestedName === BuiltInToolNames.CallMcpTool)) ||
      (activeTool &&
        activeTool.readonly !== true &&
        requestedName !== BuiltInToolNames.CallMcpTool &&
        !(mode === "plan" && directMcpParts && !planMcpBlockedCause)) ||
      (mode === "chat" && activeTool?.uri?.startsWith("mcp://")))
  ) {
    const loop = await recordPolicyDenial(mcpPolicyIdentity(), "chat-mode");
    return finish(
      "disabled",
      denyEntry(
        requestedName,
        mode === "plan" ? "plan-mode-deny" : "chat-mode-deny",
        toolCallState.parsedArgs,
        requestedName === BuiltInToolNames.CallMcpTool ||
          activeTool?.uri?.startsWith("mcp://"),
      ),
      withLoopGuidance(
        requestedName === BuiltInToolNames.TerminalSession
          ? `terminal_session action "${terminalSessionAction ?? "unknown"}" is write-capable and disabled in ${mode === "plan" ? "Plan" : "Chat"} mode. Read-only actions "list" and "poll" are allowed in Plan mode; approve the plan to act in a fresh Agent session for run, interrupt, or close.`
          : requestedName === BuiltInToolNames.RunTerminalCommand
            ? `Terminal commands are disabled in ${mode === "plan" ? "Plan" : "Chat"} mode`
            : planMcpWriteTarget
              ? `MCP tool ${planMcpServerId ?? "unknown"}/${planMcpToolName ?? "unknown"} cannot run in Plan mode: ${planMcpBlockedCause}. Trusted, enabled, connected MCP servers may run all their tools in Plan mode with per-call approval. Do not retry unchanged.`
              : mode === "plan"
                ? "Write-capable tools are disabled in Plan mode. Investigate with read-only tools, record the plan with create_plan, then approve it to act in a fresh Agent session."
                : "Write-capable and MCP tools are disabled in Chat mode.",
        loop,
      ),
      !!loop.stopSummary,
    );
  }

  if (!activeTool) {
    const parsedArgs = parseInnerArguments(toolCallState.parsedArgs) ?? {};
    const candidates = directMcpCandidates(allTools, parsedArgs, requestedName);
    const ambiguous = candidates.length > 1;
    const invalidCandidate =
      candidates.length === 1 && !innerArguments(parsedArgs)
        ? candidates[0]
        : undefined;
    // Record only when the requested tool itself is an MCP identity:
    // the call_mcp_tool wrapper, a configured direct MCP tool that is
    // not active, or a bare name matching a configured MCP tool that
    // repair could not resolve unambiguously. Wrapper-shaped
    // arguments on an ordinary unknown tool prove nothing about MCP
    // and must not pollute the ledger or the loop guard (issue #436
    // review). The unknown-tool guidance below still applies to
    // direct calls carrying wrapper arguments (issue 438).
    const mcpMatch = allTools.find(
      (tool) =>
        tool.function.name === requestedName && tool.uri?.startsWith("mcp://"),
    );
    const bareMcpMatches = allTools.filter((tool) => {
      const parts = mcpUriParts(tool);
      return parts?.toolName === requestedName;
    });
    const wrapperServer =
      typeof toolCallState.parsedArgs?.server_id === "string"
        ? toolCallState.parsedArgs.server_id
        : undefined;
    const wrapperTool =
      typeof toolCallState.parsedArgs?.tool_name === "string"
        ? toolCallState.parsedArgs.tool_name
        : undefined;
    // Ambiguous and invalid-argument direct calls are MCP failures
    // too: record them before returning so loop accounting and its
    // safe stop apply exactly as for an unknown MCP tool. Wrapper
    // shaped arguments on an ordinary unknown tool still record
    // nothing, per the identity rule above.
    const isMcpIdentityCall =
      requestedName === BuiltInToolNames.CallMcpTool ||
      candidates.some((candidate) => candidate.toolName === requestedName);
    const recordIdentity =
      invalidCandidate && isMcpIdentityCall
        ? {
            serverId: invalidCandidate.serverId,
            toolName: invalidCandidate.toolName,
          }
        : ambiguous && isMcpIdentityCall
          ? { toolName: candidates[0].toolName }
          : requestedName === BuiltInToolNames.CallMcpTool
            ? { serverId: wrapperServer, toolName: wrapperTool }
            : mcpMatch
              ? {
                  serverId: mcpUriParts(mcpMatch)?.serverId,
                  toolName: mcpUriParts(mcpMatch)?.toolName ?? requestedName,
                }
              : bareMcpMatches.length > 0
                ? {
                    serverId:
                      bareMcpMatches.length === 1
                        ? mcpUriParts(bareMcpMatches[0])?.serverId
                        : undefined,
                    toolName: requestedName,
                  }
                : undefined;
    const loop = recordIdentity
      ? await recordMcpFailure({
          classification:
            invalidCandidate && isMcpIdentityCall
              ? "VALIDATION_FAILED"
              : "TOOL_NOT_FOUND",
          ...recordIdentity,
          ...(invalidCandidate && isMcpIdentityCall
            ? { fieldNames: ["arguments"] }
            : {}),
        })
      : {};
    if (ambiguous) {
      return finish(
        "disabled",
        denyEntry(requestedName, "unknown-tool-deny", {}, true),
        withLoopGuidance(ambiguousMcpMessage(requestedName, candidates), loop),
        !!loop.stopSummary,
      );
    }
    if (invalidCandidate) {
      return finish(
        "disabled",
        denyEntry(
          invalidCandidate.tool.function.name,
          "invalid-arguments-deny",
          {},
          true,
        ),
        withLoopGuidance(
          invalidArgumentsMessage(
            `${invalidCandidate.serverId}/${invalidCandidate.toolName}`,
          ),
          loop,
        ),
        !!loop.stopSummary,
      );
    }
    if (
      !mcpMatch &&
      requestedName !== BuiltInToolNames.CallMcpTool &&
      (wrapperServer || wrapperTool)
    ) {
      // Unknown direct MCP call: denied pre-approval with the
      // complete configured list for that server (issue 438),
      // same guidance as an unknown call_mcp_tool target.
      const validTools = allTools
        .flatMap((candidate) => {
          const candidateParts = mcpUriParts(candidate);
          return candidateParts &&
            (!wrapperServer || candidateParts.serverId === wrapperServer)
            ? [candidateParts.toolName]
            : [];
        })
        .sort((a, b) => a.localeCompare(b));
      const closest = closestMcpToolName(
        wrapperTool ?? requestedName,
        validTools,
      );
      const list = formatMcpToolNameList(validTools);
      const missingIdentity = [
        ...(!wrapperServer ? ["server_id"] : []),
        ...(!wrapperTool ? ["tool_name"] : []),
      ];
      return finish(
        "disabled",
        denyEntry(requestedName, "unknown-tool-deny", {}, true),
        withLoopGuidance(
          missingIdentity.length
            ? `Invalid MCP tool call: ${missingIdentity.join(" and ")} ${missingIdentity.length === 1 ? "is" : "are"} required. Use the exact server_id and tool_name returned by search_mcp_tools${validTools.length ? `: ${list}` : ""}. Do not retry unchanged.`
            : `Unknown MCP tool. The requested tool is not configured for the selected server. Use an exact configured tool name${validTools.length ? `: ${list}` : " (no tools are configured for that server_id; check the server_id from search_mcp_tools)"}.${closest ? ` Closest exact name: ${closest}.` : ""} Run search_mcp_tools to discover available MCP tools if needed. Do not retry unknown tool names in a loop.`,
          loop,
        ),
        !!loop.stopSummary,
      );
    }
    return finish(
      "disabled",
      denyEntry(
        requestedName,
        "unknown-tool-deny",
        recordIdentity ? {} : toolCallState.parsedArgs,
        !!recordIdentity,
      ),
      withLoopGuidance(requestedName, loop),
      !!loop.stopSummary,
    );
  }

  let toolName = requestedName;
  let parsedArgs = toolCallState.parsedArgs;
  let processedArgs = toolCallState.processedArgs;
  let basePolicy = pinnedToolPolicy(
    toolPolicies[requestedName] ??
      activeTool.defaultToolPolicy ??
      DEFAULT_TOOL_SETTING,
    activeTool,
    approvedDefinitions,
  );
  let displayValue: string | undefined;
  let resolvedTool = activeTool;

  if (
    (requestedName === BuiltInToolNames.CallMcpTool ||
      requestedName === BuiltInToolNames.SearchMcpTools) &&
    toolGroupSettings[activeTool.group] === "exclude"
  ) {
    const loop = await recordPolicyDenial(
      mcpPolicyIdentity(),
      "excluded-group",
    );
    return finish(
      "disabled",
      denyEntry(requestedName, "base-disabled", {}, true),
      withLoopGuidance(requestedName, loop),
      !!loop.stopSummary,
    );
  }

  if (requestedName === BuiltInToolNames.CallMcpTool) {
    const wrapperArgs = toolCallState.parsedArgs ?? {};
    const serverId =
      typeof wrapperArgs.server_id === "string" ? wrapperArgs.server_id : "";
    const mcpToolName =
      typeof wrapperArgs.tool_name === "string" ? wrapperArgs.tool_name : "";
    // A disabled wrapper policy is final before target lookup or
    // argument validation, so a disabled call is never reported as
    // an unknown tool or invalid arguments.
    if (basePolicy === "disabled") {
      const loop = await recordPolicyDenial(
        mcpPolicyIdentity(),
        "base-disabled",
      );
      return finish(
        "disabled",
        denyEntry(requestedName, "base-disabled", {}, true),
        withLoopGuidance(displayValue ?? requestedName, loop),
        !!loop.stopSummary,
      );
    }
    const missingIdentity = [
      ...(!serverId ? ["server_id"] : []),
      ...(!mcpToolName ? ["tool_name"] : []),
    ];
    if (missingIdentity.length) {
      const loop = await recordMcpFailure({
        classification: "VALIDATION_FAILED",
        serverId: serverId || undefined,
        toolName: mcpToolName || undefined,
        fieldNames: missingIdentity,
      });
      return finish(
        "disabled",
        denyEntry(requestedName, "invalid-arguments-deny", {}, true),
        withLoopGuidance(
          `Invalid MCP tool call: ${missingIdentity.join(" and ")} ${missingIdentity.length === 1 ? "is" : "are"} required. Use the exact server_id and tool_name returned by search_mcp_tools. Do not retry unchanged.`,
          loop,
        ),
        !!loop.stopSummary,
      );
    }
    const targetUri = `mcp://${encodeURIComponent(serverId)}/${encodeURIComponent(mcpToolName)}`;
    const targetTool = allTools.find(
      (candidate) => candidate.uri === targetUri,
    );

    if (!targetTool) {
      const validTools = allTools
        .flatMap((candidate) => {
          const parts = mcpUriParts(candidate);
          return parts && parts.serverId === serverId ? [parts.toolName] : [];
        })
        .sort((a, b) => a.localeCompare(b));
      const closest = closestMcpToolName(mcpToolName, validTools);
      const list = formatMcpToolNameList(validTools);
      const loop = await recordMcpFailure({
        classification: "TOOL_NOT_FOUND",
        serverId,
        toolName: mcpToolName,
        fieldNames: validTools.length ? ["tool_name"] : ["server_id"],
      });
      return finish(
        "disabled",
        denyEntry(requestedName, "unknown-tool-deny", {}, true),
        withLoopGuidance(
          validTools.length
            ? `Unknown MCP tool. The requested tool_name is not configured for the selected server. Use an exact configured tool_name: ${list}.${closest ? ` Closest exact name: ${closest}.` : ""} Run search_mcp_tools to discover available MCP tools if needed. Do not retry unknown tool names in a loop.`
            : `Unknown MCP server. No tools are configured for that server_id; check the server_id from search_mcp_tools. Run search_mcp_tools to discover available MCP servers and tools. Do not retry unknown server_id values in a loop.`,
          loop,
        ),
        !!loop.stopSummary,
      );
    }
    if (toolGroupSettings[targetTool.group] === "exclude") {
      const loop = await recordPolicyDenial(
        { serverId, toolName: mcpToolName },
        "excluded-group",
      );
      return finish(
        "disabled",
        denyEntry(targetTool.function.name, "base-disabled", {}, true),
        withLoopGuidance(`${targetTool.group}/${mcpToolName}`, loop),
        !!loop.stopSummary,
      );
    }
    const targetPolicy = pinnedToolPolicy(
      toolPolicies[targetTool.function.name] ??
        targetTool.defaultToolPolicy ??
        DEFAULT_TOOL_SETTING,
      targetTool,
      approvedDefinitions,
    );
    // The wrapper is transport: its default ask policy must not
    // override an Always allow stored for the exact target tool.
    // An explicit wrapper policy set by the user still restricts.
    basePolicy =
      toolPolicies[BuiltInToolNames.CallMcpTool] === undefined
        ? targetPolicy
        : getMostRestrictivePolicy(basePolicy, targetPolicy);
    resolvedTool = targetTool;
    toolName = targetTool.function.name;
    displayValue = `${targetTool.group}/${mcpToolName}`;
    // Disabled target policy beats argument validation.
    if (basePolicy === "disabled") {
      return finish(
        "disabled",
        denyEntry(toolName, "base-disabled", {}, true),
        displayValue,
      );
    }
    const targetArgs = parseInnerArguments(
      (parseInnerArguments(wrapperArgs.arguments) as any)?.arguments ??
        wrapperArgs.arguments,
    );
    if (targetArgs && toolCallState.parsedArgs) {
      toolCallState = {
        ...toolCallState,
        parsedArgs: { ...wrapperArgs, arguments: targetArgs },
        processedArgs: { ...wrapperArgs, arguments: targetArgs },
        toolCall: {
          ...toolCallState.toolCall,
          function: {
            ...toolCallState.toolCall.function,
            arguments: JSON.stringify({
              ...wrapperArgs,
              arguments: targetArgs,
            }),
          },
        },
      };
    }
    if (!targetArgs) {
      const loop = await recordMcpFailure({
        classification: "VALIDATION_FAILED",
        serverId,
        toolName: mcpToolName,
        fieldNames: ["arguments"],
      });
      return finish(
        "disabled",
        denyEntry(targetTool.function.name, "invalid-arguments-deny", {}, true),
        withLoopGuidance(
          invalidArgumentsMessage(`${targetTool.group}/${mcpToolName}`),
          loop,
        ),
        !!loop.stopSummary,
      );
    }
    parsedArgs = targetArgs as Record<string, unknown>;
    processedArgs = parsedArgs;
  }

  // A disabled base policy (per-tool setting, trust/pinning downgrade
  // to disabled, Plan mode) is final and beats capability and
  // argument validation: a disabled call is reported as disabled,
  // never as invalid arguments, and no validation failure is
  // recorded for it.
  if (basePolicy === "disabled") {
    const loop = await recordPolicyDenial(
      mcpPolicyIdentity(resolvedTool),
      "base-disabled",
    );
    return finish(
      "disabled",
      denyEntry(
        toolName,
        "base-disabled",
        parsedArgs ?? {},
        requestedName === BuiltInToolNames.CallMcpTool ||
          resolvedTool.uri?.startsWith("mcp://"),
      ),
      withLoopGuidance(displayValue ?? toolName, loop),
      !!loop.stopSummary,
    );
  }

  const mcpParts = mcpUriParts(resolvedTool);
  // Capability gate before approval (issue 446): an image-output
  // MCP tool for a non-vision model without an Image description
  // model is denied here with a clear hint, never shown as an
  // approval card and never auto-executed by Always allow. Backend
  // callTool enforces the same gate as defense in depth. This is a
  // capability denial, not a server failure, so no ledger or loop
  // recording. Text-output tools are never gated.
  if (mcpParts) {
    const modalities = resolveFrontendMcpToolModalities(
      resolvedTool,
      mcpParts.serverId,
      mcpParts.toolName,
      effectivePermissions.mcpServerStatuses,
    );
    const gate = evaluateMcpToolCapability(
      modalities,
      effectivePermissions.modelCapability!,
    );
    if (!gate.allowed) {
      return finish(
        "disabled",
        denyEntry(toolName, "invalid-arguments-deny", {}, true),
        `MCP tool unavailable: "${mcpParts.toolName}" is blocked for the selected model. ${gate.unavailableReason}`,
      );
    }
  }
  // Pre-approval argument validation (issue 438): an MCP call whose
  // arguments are already known invalid must never show an approval
  // card, and Always allow must never auto-execute it. Arguments
  // that cannot be decided locally are indeterminate: they also
  // never auto-execute under Always Allow, Autonomous, or a
  // remembered allow. The user approves them explicitly and the
  // server schema remains authoritative. The shared validator is
  // the same one backend callTool runs as defense in depth.
  let indeterminateReasons: string[] = [];
  if (mcpParts) {
    const rawArgs =
      parsedArgs && typeof parsedArgs === "object" && !Array.isArray(parsedArgs)
        ? parsedArgs
        : undefined;
    const assessment = rawArgs
      ? assessMcpToolArguments(
          resolvedTool.function.parameters,
          coerceMcpArgsToSchema(rawArgs, resolvedTool.function.parameters),
        )
      : {
          status: "invalid" as const,
          error:
            "Invalid MCP tool arguments (arguments must be a JSON object). Retry with corrected arguments as a JSON object matching the tool schema. Do not retry unchanged.",
          fieldNames: ["arguments"],
          failures: [{ name: "arguments", kind: "invalid" as const }],
          indeterminateReasons: [],
        };
    if (assessment.status === "invalid") {
      const loop = await recordMcpFailure({
        classification: "VALIDATION_FAILED",
        serverId: mcpParts.serverId,
        toolName: mcpParts.toolName,
        fieldNames: assessment.fieldNames,
      });
      return finish(
        "disabled",
        denyEntry(toolName, "invalid-arguments-deny", {}, true),
        withLoopGuidance(
          assessment.error ?? "Invalid MCP tool arguments.",
          loop,
        ),
        !!loop.stopSummary,
      );
    }
    if (assessment.status === "indeterminate") {
      indeterminateReasons = assessment.indeterminateReasons;
      if (basePolicy === "allowedWithoutPermission") {
        basePolicy = "allowedWithPermission";
      }
      displayValue = `${displayValue ?? toolName} (arguments could not be fully validated locally: ${indeterminateReasons.join("; ")}. Approval required; Always Allow does not auto-execute this call)`;
    }
  }

  // Session recovery approval (issue 440): automatic re-init is
  // covered only when the declared init tool itself is not disabled
  // or excluded, and its policy is combined below so Always allow
  // on the original tool never widens to the init tool. A disabled
  // init tool leaves the original call unchanged and recovery
  // guidance-only.
  let recoveryInitTool: Tool | undefined;
  let recoveryInitBasePolicy: ToolPolicy | undefined;
  const sessionRecovery =
    typeof resolvedTool.mcpSessionRecovery === "object"
      ? resolvedTool.mcpSessionRecovery
      : undefined;
  if (
    mcpParts &&
    sessionRecovery &&
    isMcpSessionBoundTool(sessionRecovery, mcpParts.toolName)
  ) {
    const initTool = allTools.find(
      (candidate) =>
        candidate.uri ===
        `mcp://${encodeURIComponent(mcpParts.serverId)}/${encodeURIComponent(sessionRecovery.initTool)}`,
    );
    // Validate init arguments before approval. Masked values cannot
    // be type-checked in the GUI, so failures on masked fields only
    // are deferred to the backend, which validates resolved values.
    const initArgs = sessionRecovery.initArguments ?? {};
    const maskedInitKeys = new Set(
      Object.entries(initArgs)
        .filter(([, value]) => value === MASKED_MCP_SESSION_RECOVERY_VALUE)
        .map(([key]) => key),
    );
    const initValidation = initTool
      ? validateMcpToolArgumentsDetailed(
          initTool.function.parameters,
          coerceMcpArgsToSchema(initArgs, initTool.function.parameters),
        )
      : undefined;
    const initArgsValid =
      !!initTool &&
      (!initValidation ||
        initValidation.failures.every((failure) =>
          maskedInitKeys.has(failure.name.split(".")[0]),
        ));
    if (
      initTool &&
      initArgsValid &&
      toolGroupSettings[initTool.group] !== "exclude"
    ) {
      const initBasePolicy = pinnedToolPolicy(
        toolPolicies[initTool.function.name] ??
          initTool.defaultToolPolicy ??
          DEFAULT_TOOL_SETTING,
        initTool,
        approvedDefinitions,
      );
      if (initBasePolicy !== "disabled") {
        recoveryInitTool = initTool;
        recoveryInitBasePolicy = initBasePolicy;
        mcpSessionRecoveryApproved = true;
        mcpSessionRecoveryApprovalBinding =
          computeMcpSessionRecoveryApprovalBinding({
            serverId: mcpParts.serverId,
            toolName: mcpParts.toolName,
            toolCallId: toolCallState.toolCall.id ?? toolCallState.toolCallId,
            metadata: sessionRecovery,
            metadataHash: resolvedTool.mcpSessionRecoveryHash,
            originalArguments: coerceMcpArgsToSchema(
              parsedArgs ?? {},
              resolvedTool.function.parameters,
            ),
          });
      }
    }
  }

  // Permission modes (Manual/Smart/Autonomous) + remembered rules. The
  // decision becomes the effective base policy; core dynamic evaluation
  // (terminal security, file access) can still only restrict it further,
  // so a remembered allow / Autonomous can never override a dynamic deny.
  const mcpPartsForScope = mcpUriParts(resolvedTool);
  // Wrapper calls were unwrapped above: parsedArgs is the inner
  // arguments object. Direct MCP calls carry inner args directly.
  const innerArgsForScope = parsedArgs ?? {};
  const permissionInput: PermissionInput = {
    mode: effectivePermissions.mode,
    autonomousOptedIn: effectivePermissions.autonomousOptedIn,
    toolName,
    args: parsedArgs ?? {},
    argsFingerprint: argsFingerprint(
      mcpPartsForScope
        ? {
            server_id: mcpPartsForScope.serverId,
            tool_name: mcpPartsForScope.toolName,
            arguments: innerArgsForScope,
          }
        : (parsedArgs ?? {}),
    ),
    mcpScope: mcpPartsForScope
      ? {
          serverId: mcpPartsForScope.serverId,
          toolName: mcpPartsForScope.toolName,
          argsFingerprint: argsFingerprint(innerArgsForScope),
          definitionFingerprint: argsFingerprint(toolDefinition(resolvedTool)),
        }
      : undefined,
    basePolicy,
    defaultToolPolicy: resolvedTool.defaultToolPolicy,
    rules: effectivePermissions.rules,
    isMcp:
      requestedName === BuiltInToolNames.CallMcpTool ||
      resolvedTool.uri?.startsWith("mcp://"),
    readonly: resolvedTool.readonly,
  };
  let permissionDecision = decidePermission(permissionInput);
  if (
    indeterminateReasons.length > 0 &&
    permissionDecision.policy === "allowedWithoutPermission" &&
    !(
      effectivePermissions.mode === "autonomous" &&
      effectivePermissions.autonomousOptedIn
    )
  ) {
    permissionDecision = {
      ...permissionDecision,
      policy: "allowedWithPermission",
      reason: "explicit-tool-ask",
      autoApproved: false,
    };
  }
  if (permissionDecision.policy === "disabled") {
    const loop = await recordPolicyDenial(
      mcpPolicyIdentity(resolvedTool),
      "permission-denied",
    );
    return finish(
      "disabled",
      makeAuditEntry(permissionInput, permissionDecision),
      withLoopGuidance(displayValue ?? toolName, loop),
      !!loop.stopSummary,
    );
  }
  basePolicy = permissionDecision.policy;
  if (
    mcpSessionRecoveryApproved &&
    recoveryInitTool &&
    recoveryInitBasePolicy
  ) {
    const initDecision = decidePermission({
      mode: effectivePermissions.mode,
      autonomousOptedIn: effectivePermissions.autonomousOptedIn,
      toolName: recoveryInitTool.function.name,
      args: sessionRecovery?.initArguments ?? {},
      basePolicy: recoveryInitBasePolicy,
      defaultToolPolicy: recoveryInitTool.defaultToolPolicy,
      rules: effectivePermissions.rules,
      isMcp: true,
      readonly: recoveryInitTool.readonly,
    });
    if (initDecision.policy === "disabled") {
      mcpSessionRecoveryApproved = false;
      mcpSessionRecoveryApprovalBinding = undefined;
    } else {
      basePolicy = getMostRestrictivePolicy(basePolicy, initDecision.policy);
    }
  }

  // Edit tools produce a reviewable diff instead of applying silently, so
  // they bypass the ask step except in Manual mode (or a remembered deny,
  // handled above).
  if (
    isEditTool(toolCallState.toolCall.function.name) &&
    effectivePermissions.mode !== "manual"
  ) {
    return finish(
      "allowedWithoutPermission",
      makeAuditEntry(permissionInput, {
        policy: "allowedWithoutPermission",
        risk: "write",
        reason: "edit-diff-review",
        autoApproved: true,
      }),
    );
  }

  let result: Awaited<ReturnType<IIdeMessenger["request"]>> | undefined;
  let policyError: string | undefined;
  try {
    result = await ideMessenger.request("tools/evaluatePolicy", {
      toolName,
      basePolicy,
      parsedArgs: parsedArgs ?? {},
      processedArgs,
    });
    if (result.status === "error") {
      policyError = result.error;
    }
  } catch (error) {
    policyError = error instanceof Error ? error.message : String(error);
  }

  if (!result || result.status === "error") {
    console.error(`Error evaluating tool policy for ${toolName}`, policyError);
    const loop = await recordPolicyDenial(
      mcpPolicyIdentity(resolvedTool),
      "dynamic-policy-error",
    );
    return finish(
      "disabled",
      makeAuditEntry(permissionInput, {
        policy: "disabled",
        risk: permissionDecision.risk,
        reason: "dynamic-policy-deny",
        autoApproved: false,
      }),
      withLoopGuidance(
        `Policy evaluation failed for ${toolName}: ${policyError}`,
        loop,
      ),
      !!loop.stopSummary,
    );
  }

  const dynamicPolicy = result.content.policy;
  displayValue ??= result.content.displayValue;

  // Ensure dynamic policy cannot be more lenient than base policy
  // Policy hierarchy (most restrictive to least): disabled > allowedWithPermission > allowedWithoutPermission
  // (disabled base policy already returned above; it cannot be overridden)
  if (
    basePolicy === "allowedWithPermission" &&
    dynamicPolicy === "allowedWithoutPermission"
  ) {
    // Cannot make more lenient than the permission decision.
    return finish(
      "allowedWithPermission",
      makeAuditEntry(permissionInput, permissionDecision),
      displayValue,
    );
  }

  // Dynamic ask (terminal security, outside-workspace file access) does
  // not prompt under Autonomous opt-in. Dynamic deny stays hard denial.
  const effectiveDynamicPolicy =
    dynamicPolicy === "allowedWithPermission" &&
    effectivePermissions.mode === "autonomous" &&
    effectivePermissions.autonomousOptedIn &&
    toolName !== BuiltInToolNames.ComputerControl
      ? "allowedWithoutPermission"
      : dynamicPolicy;
  // Record the final outcome: dynamic evaluation may restrict an
  // auto-approval to ask/deny, and that restriction is what is audited.
  const finalDecision =
    effectiveDynamicPolicy === permissionDecision.policy
      ? permissionDecision
      : {
          policy: effectiveDynamicPolicy,
          risk: permissionDecision.risk,
          reason:
            effectiveDynamicPolicy === "disabled"
              ? ("dynamic-policy-deny" as const)
              : ("dynamic-policy-ask" as const),
          autoApproved: effectiveDynamicPolicy === "allowedWithoutPermission",
        };
  if (effectiveDynamicPolicy === "disabled") {
    const loop = await recordPolicyDenial(
      mcpPolicyIdentity(resolvedTool),
      "dynamic-policy-denied",
    );
    return finish(
      dynamicPolicy,
      makeAuditEntry(permissionInput, finalDecision),
      withLoopGuidance(displayValue ?? toolName, loop),
      !!loop.stopSummary,
    );
  }
  return finish(
    effectiveDynamicPolicy,
    makeAuditEntry(permissionInput, finalDecision),
    displayValue,
  );
}

/*
    1. Get arg-dependent tool policies from core
    2. Mark any disabled ones as errored
    3. Mark others as generated
*/
export async function evaluateToolPolicies(
  dispatch: AppThunkDispatch,
  ideMessenger: IIdeMessenger,
  activeTools: Tool[],
  generatedToolCalls: ToolCallState[],
  toolPolicies: ToolPolicies,
  allTools: Tool[],
  toolGroupSettings: ToolGroupPolicies,
  mode: string,
  approvedDefinitions: Record<string, string> = {},
  permissions?: PermissionSettings,
  compressionEnabled: boolean = true,
): Promise<EvaluatedPolicy[]> {
  // Check if ALL tool calls are auto-approved using dynamic evaluation
  const policyResults = await Promise.all(
    generatedToolCalls.map((toolCallState) =>
      evaluateToolPolicy(
        ideMessenger,
        activeTools,
        toolCallState,
        toolPolicies,
        allTools,
        toolGroupSettings,
        mode,
        approvedDefinitions,
        permissions,
      ),
    ),
  );

  for (const {
    auditEntry,
    policy,
    toolCallState,
    mcpSessionRecoveryApproved,
    mcpSessionRecoveryApprovalBinding,
  } of policyResults) {
    if (auditEntry) {
      dispatch(addPermissionAudit(auditEntry));
    }
    dispatch(
      setToolCallSessionRecoveryApproved({
        toolCallId: toolCallState.toolCallId,
        approved: mcpSessionRecoveryApproved === true,
        binding: mcpSessionRecoveryApprovalBinding,
      }),
    );
    if (policy === "allowedWithPermission") {
      dispatch(
        setToolCallAwaitingApproval({
          toolCallId: toolCallState.toolCallId,
          awaitingApproval: true,
        }),
      );
    }
  }

  const disabledResults = policyResults.filter(
    ({ policy }) => policy === "disabled",
  );

  for (const { displayValue, toolCallState, mcpLoopStop } of disabledResults) {
    dispatch(errorToolCall({ toolCallId: toolCallState.toolCallId }));

    // Use the displayValue from the policy evaluation, or fallback to function name
    const command = displayValue || toolCallState.toolCall.function.name;
    const unknown = !toolCallState.tool;
    const guidance =
      command === "computer_use"
        ? "computer_use is not a native tool. Enable computer control in this session, then emit one text computer_use action or call computer_control. Do not repeat the same call."
        : activeTools.length
          ? `Use only these tools: ${activeTools.map((tool) => tool.function.name).join(", ")}.`
          : "Respond without tools.";

    // Add error message explaining why it's disabled. Unknown, ambiguous
    // and invalid-argument MCP calls already carry a usable correction
    // message; they are tool call errors, not security policy violations.
    const isToolCallError =
      command.startsWith("Unknown MCP tool") ||
      command.startsWith("Ambiguous MCP tool") ||
      command.startsWith("Invalid tool arguments");
    const namesPolicyReason =
      /disabled in (Plan|Chat) mode|cannot run in Plan mode|Write-capable tools are disabled|Write-capable and MCP tools are disabled/.test(
        command,
      );
    dispatch(
      updateToolCallOutput({
        toolCallId: toolCallState.toolCallId,
        contextItems:
          budgetToolOutputForModel(
            [
              {
                icon: "problems",
                name: mcpLoopStop
                  ? "MCP failure loop stopped"
                  : unknown ||
                      isToolCallError ||
                      command.startsWith("Invalid MCP tool arguments")
                    ? "Tool Call Error"
                    : "Security Policy Violation",
                description: mcpLoopStop
                  ? "Failure budget exhausted"
                  : isToolCallError
                    ? "Tool Call Error"
                    : unknown
                      ? "Unknown tool"
                      : command.startsWith("Invalid MCP tool arguments")
                        ? "Invalid MCP arguments"
                        : command.startsWith("MCP tool unavailable")
                          ? "MCP tool unavailable"
                          : "Command Disabled",
                content:
                  mcpLoopStop ||
                  isToolCallError ||
                  namesPolicyReason ||
                  command.startsWith("Invalid MCP tool arguments") ||
                  command.startsWith("MCP tool unavailable")
                    ? command
                    : unknown
                      ? `Tool "${command}" is unavailable.\n\n${guidance}`
                      : `This command has been disabled by security policy:\n\n${command}\n\nThis command cannot be executed as it may pose a security risk.`,
                hidden: false,
              },
            ],
            CLIENT_TOOL_ERROR_CHAR_CAP,
            compressionEnabled,
          ) ?? [],
      }),
    );
  }

  return policyResults;
}
