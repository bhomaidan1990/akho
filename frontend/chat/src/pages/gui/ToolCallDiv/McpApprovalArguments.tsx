import { Tool, ToolCallState } from "@continuedev/shared";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import {
  coerceMcpArgsToSchema,
  validateMcpToolArgumentsDetailed,
} from "@continuedev/shared/tools/mcpArgumentValidation";
import {
  isMcpSessionBoundTool,
  MASKED_MCP_SESSION_RECOVERY_VALUE,
} from "@continuedev/shared/context/mcp/mcpSessionRecovery";
import { redactSecrets } from "@continuedev/shared/util/errorReport";

const MAX_DISPLAY_CHARS = 12000;
const MAX_STRING_CHARS = 2000;
const MAX_ENTRIES = 50;
const MAX_DEPTH = 6;
const SECRET_KEY =
  /(?:api[_-]?key|access[_-]?key|private[_-]?key|token|secret|password|passwd|authorization|cookie)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseMaybeObject(value: unknown): Record<string, unknown> | undefined {
  if (isRecord(value)) return value;
  if (typeof value === "string" && value.length <= 65536) {
    try {
      const parsed = JSON.parse(value);
      if (isRecord(parsed)) return parsed;
    } catch {
      return undefined;
    }
  }
  return undefined;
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
/**
 * Bounded, redacted copy for display. Secret-keyed values and known
 * secret formats in strings never render, long strings and large
 * collections are truncated with a visible marker, and traversal
 * stops at a fixed node budget so a huge argument object cannot
 * freeze the approval card.
 */
function sanitizeForDisplay(
  value: unknown,
  depth: number,
  budget: { nodes: number },
  seen: Set<object>,
): unknown {
  if (budget.nodes-- <= 0) return "[truncated]";
  if (typeof value === "string") {
    const redacted = redactSecrets(value);
    return redacted.length > MAX_STRING_CHARS
      ? `${redacted.slice(0, MAX_STRING_CHARS)}... [truncated, ${redacted.length} chars]`
      : redacted;
  }
  if (value === null || typeof value !== "object") return value;
  if (depth > MAX_DEPTH) return "[nested value truncated]";
  if (seen.has(value)) return "[circular value truncated]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = value
        .slice(0, MAX_ENTRIES)
        .map((item) => sanitizeForDisplay(item, depth + 1, budget, seen));
      if (value.length > MAX_ENTRIES) {
        items.push(`[${value.length - MAX_ENTRIES} more items truncated]`);
      }
      return items;
    }
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const key in value) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      if (++count > MAX_ENTRIES || budget.nodes <= 0) {
        out["[truncated]"] = "more fields not shown";
        break;
      }
      out[key] = SECRET_KEY.test(key)
        ? "[redacted]"
        : sanitizeForDisplay(
            (value as Record<string, unknown>)[key],
            depth + 1,
            budget,
            seen,
          );
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * Arguments that will execute for an MCP call awaiting approval
 * (issue 438 scope item 3), with secrets redacted and size capped.
 * For call_mcp_tool only the wrapper fields that execute are shown,
 * with inner arguments (including stringified inner arguments)
 * coerced exactly as backend execution coerces them. Shown only
 * while policy evaluation has marked the call as awaiting approval,
 * so auto-approved and already-running calls never render arguments.
 */
export function mcpApprovalArguments(
  toolCallState: ToolCallState,
  availableTools: Tool[],
): Record<string, unknown> | undefined {
  if (
    toolCallState.status !== "generated" ||
    toolCallState.awaitingApproval !== true
  ) {
    return undefined;
  }
  const parsed = parseMaybeObject(toolCallState.parsedArgs);
  if (!parsed) return undefined;
  let exact: Record<string, unknown> | undefined;
  if (toolCallState.toolCall.function.name === BuiltInToolNames.CallMcpTool) {
    const serverId =
      typeof parsed.server_id === "string" ? parsed.server_id : "";
    const toolName =
      typeof parsed.tool_name === "string" ? parsed.tool_name : "";
    const candidates = availableTools.filter((tool) => {
      const parts = mcpUriParts(tool);
      return parts?.serverId === serverId && parts?.toolName === toolName;
    });
    const distinct = new Map<string, Tool>();
    for (const candidate of candidates) {
      distinct.set(
        `${candidate.uri}|${JSON.stringify(candidate.function.parameters)?.slice(0, 4096)}`,
        candidate,
      );
    }
    if (distinct.size !== 1) return undefined;
    const target = [...distinct.values()][0];
    const inner = parseMaybeObject(parsed.arguments);
    exact = {
      server_id: serverId,
      tool_name: toolName,
      arguments: inner
        ? coerceMcpArgsToSchema(inner, target.function.parameters)
        : parsed.arguments,
    };
  } else {
    const requestedName = toolCallState.toolCall.function.name;
    const stateTool = toolCallState.tool;
    let tool: Tool | undefined;
    if (stateTool?.uri?.startsWith("mcp://")) {
      if (stateTool.function.name !== requestedName) return undefined;
      tool = stateTool;
    } else {
      const candidates = availableTools.filter(
        (candidate) =>
          candidate.function.name === requestedName &&
          candidate.uri?.startsWith("mcp://"),
      );
      if (candidates.length !== 1) return undefined;
      tool = candidates[0];
    }
    exact = coerceMcpArgsToSchema(parsed, tool.function.parameters);
  }
  return sanitizeForDisplay(exact, 0, { nodes: 500 }, new Set()) as Record<
    string,
    unknown
  >;
}

/**
 * Recovery disclosure for the approval card (issue 440): shown
 * only for the actual evaluated state, when policy evaluation
 * approved recovery with a binding, the declared init tool exists,
 * and its arguments validate. Approving this call then also
 * approves one declared re-init and one retry with the exact
 * arguments above if the server session was lost. Init argument
 * key names are shown, never values.
 */
export function mcpSessionRecoveryDisclosure(
  toolCallState: ToolCallState,
  availableTools: Tool[],
): string | undefined {
  if (toolCallState.status !== "generated") return undefined;
  if (
    toolCallState.mcpSessionRecoveryApproved !== true ||
    !toolCallState.mcpSessionRecoveryApprovalBinding
  ) {
    return undefined;
  }
  const parsed = toolCallState.parsedArgs;
  let target: Tool | undefined;
  let toolName: string | undefined;
  let serverId: string | undefined;
  if (toolCallState.toolCall.function.name === BuiltInToolNames.CallMcpTool) {
    serverId = typeof parsed?.server_id === "string" ? parsed.server_id : "";
    const wrapperToolName =
      typeof parsed?.tool_name === "string" ? parsed.tool_name : "";
    toolName = wrapperToolName;
    target = availableTools.find(
      (tool) =>
        tool.uri ===
        `mcp://${encodeURIComponent(serverId ?? "")}/${encodeURIComponent(wrapperToolName)}`,
    );
  } else {
    target =
      availableTools.find(
        (candidate) =>
          candidate.function.name === toolCallState.toolCall.function.name,
      ) ?? toolCallState.tool;
    toolName = target?.originalFunctionName;
    const uri = target?.uri ?? "";
    serverId = uri.startsWith("mcp://")
      ? decodeURIComponent(uri.slice("mcp://".length).split("/")[0])
      : undefined;
  }
  const metadata =
    typeof target?.mcpSessionRecovery === "object"
      ? target.mcpSessionRecovery
      : undefined;
  if (
    !metadata ||
    !toolName ||
    !serverId ||
    !isMcpSessionBoundTool(metadata, toolName)
  ) {
    return undefined;
  }
  const initTool = availableTools.find(
    (tool) =>
      tool.uri ===
      `mcp://${encodeURIComponent(serverId!)}/${encodeURIComponent(metadata.initTool)}`,
  );
  if (!initTool) return undefined;
  const initArgs = metadata.initArguments ?? {};
  const maskedKeys = new Set(
    Object.entries(initArgs)
      .filter(([, value]) => value === MASKED_MCP_SESSION_RECOVERY_VALUE)
      .map(([key]) => key),
  );
  const validation = validateMcpToolArgumentsDetailed(
    initTool.function.parameters,
    coerceMcpArgsToSchema(initArgs, initTool.function.parameters),
  );
  if (
    validation &&
    !validation.failures.every((failure) =>
      maskedKeys.has(failure.name.split(".")[0]),
    )
  ) {
    return undefined;
  }
  const initKeys = Object.keys(initArgs).sort();
  const initDescription = initKeys.length
    ? `one ${metadata.initTool} re-init with declared arguments (${initKeys.join(", ")})`
    : `one ${metadata.initTool} re-init with no arguments`;
  return `If the MCP session was lost, approving also allows ${initDescription} and one retry of ${toolName} with the exact arguments above. Prior server-side session state may be lost.`;
}

export function McpApprovalArguments({
  toolCallState,
  availableTools,
}: {
  toolCallState: ToolCallState;
  availableTools: Tool[];
}) {
  const args = mcpApprovalArguments(toolCallState, availableTools);
  if (!args) return null;
  const disclosure = mcpSessionRecoveryDisclosure(
    toolCallState,
    availableTools,
  );
  const serialized = JSON.stringify(args, null, 2) ?? "";
  const display =
    serialized.length > MAX_DISPLAY_CHARS
      ? `${serialized.slice(0, MAX_DISPLAY_CHARS)}\n... [arguments truncated for display, ${serialized.length} chars]`
      : serialized;
  const inner =
    args.arguments &&
    typeof args.arguments === "object" &&
    !Array.isArray(args.arguments)
      ? (args.arguments as Record<string, unknown>)
      : undefined;
  const summarySource = inner
    ? {
        server_id: args.server_id,
        tool_name: args.tool_name,
        ...inner,
      }
    : args;
  const summaryEntries = Object.entries(summarySource).slice(0, 4);
  const summaryValue = (value: unknown): string => {
    const text =
      typeof value === "string"
        ? value
        : value === null || typeof value !== "object"
          ? String(value)
          : Array.isArray(value)
            ? `${value.length} items`
            : `${Object.keys(value as object).length} fields`;
    return text.length > 80 ? `${text.slice(0, 80)}...` : text;
  };
  return (
    <div
      className="mt-1 rounded-lg border border-border bg-background px-2.5 py-2"
      data-testid="mcp-approval-arguments"
    >
      <div className="flex items-start gap-2">
        <span
          aria-hidden="true"
          className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-amber-500/15 text-[10px] font-bold text-amber-700 dark:text-amber-300"
        >
          !
        </span>
        <div className="min-w-0 flex-1 text-[11px] leading-snug">
          <div className="font-medium text-foreground">Approval needed</div>
          <ul className="m-0 mt-0.5 list-none p-0 text-description">
            {summaryEntries.map(([key, value]) => (
              <li key={key} className="truncate">
                <span className="font-medium">{key}:</span>{" "}
                {summaryValue(value)}
              </li>
            ))}
            {Object.keys(summarySource).length > summaryEntries.length && (
              <li>
                +{Object.keys(summarySource).length - summaryEntries.length}{" "}
                more fields in details
              </li>
            )}
          </ul>
        </div>
      </div>
      <details className="mt-1.5">
        <summary className="cursor-pointer text-[11px] text-description hover:underline">
          Details: exact arguments (secrets redacted)
        </summary>
        <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words text-[11px] leading-snug text-foreground">
          {display}
        </pre>
      </details>
      {disclosure ? (
        <div
          className="mt-1 text-[11px] leading-snug text-description"
          data-testid="mcp-session-recovery-disclosure"
        >
          {disclosure}
        </div>
      ) : null}
    </div>
  );
}
