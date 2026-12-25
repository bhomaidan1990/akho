import { ToolCallState } from "@continuedev/shared";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { useAppDispatch, useAppSelector } from "../../../../redux/hooks";
import { selectPendingToolCalls } from "../../../../redux/selectors/selectToolCalls";
import { callToolById } from "../../../../redux/thunks/callToolById";
import {
  addPermissionRule,
  toolDefinition,
} from "../../../../redux/slices/uiSlice";
import { argsFingerprint } from "@continuedev/shared/tools/permissions/permissionModes";
import { cancelToolCallThunk } from "../../../../redux/thunks/cancelToolCall";
import { getMetaKeyLabel, isDesktopShell } from "../../../../util";
import { getTerminalCommand } from "../../../../util/toolCallState";
import { SplitButton } from "../../../ui/SplitButton";
import { useMainEditor } from "../../TipTapEditor";

export const generateToolCallButtonTestId = (
  action: "accept" | "reject",
  toolCallId: string,
) => {
  return `${action}-tool-call-button-${toolCallId}`;
};

function RejectLabel({ showShortcut }: { showShortcut: boolean }) {
  return (
    <>
      {showShortcut && !isDesktopShell() && (
        <span className="mr-1 text-2xs">{getMetaKeyLabel()}⌫</span>
      )}
      <span>{isDesktopShell() ? "Deny" : "Reject"}</span>
    </>
  );
}

function AcceptLabel({ showShortcut }: { showShortcut: boolean }) {
  return (
    <>
      {showShortcut && !isDesktopShell() && (
        <span className="mr-1 text-2xs">{getMetaKeyLabel()}⏎</span>
      )}
      <span>{isDesktopShell() ? "Allow once" : "Accept"}</span>
    </>
  );
}

/**
 * Deny / Allow once split buttons for one pending tool call. Rendered
 * inline in the tool row on desktop (design page 1) and in the composer
 * toolbar elsewhere. Remembered allow/deny rules live behind the split
 * arrows (persisted; editable in Settings > Permissions). Shell rules are
 * scoped to the exact command shown, never a broad prefix the user did
 * not see. MCP calls remember only the exact resolved server/tool: the
 * pinned tool policy records its definition, so a changed definition
 * asks again instead of inheriting the approval.
 */
export function ToolCallApprovalButtons({
  toolCall,
  showShortcut = false,
  compact = false,
}: {
  toolCall: ToolCallState;
  showShortcut?: boolean;
  compact?: boolean;
}) {
  const dispatch = useAppDispatch();
  const pendingToolCalls = useAppSelector(selectPendingToolCalls);
  const configTools = useAppSelector(
    (state) => state.config.config.tools ?? [],
  );
  const editor = useMainEditor();

  const wrapperArgs = toolCall.parsedArgs ?? {};
  const mcpServerId =
    typeof wrapperArgs.server_id === "string" ? wrapperArgs.server_id : "";
  const mcpToolName =
    typeof wrapperArgs.tool_name === "string" ? wrapperArgs.tool_name : "";
  const mcpTarget =
    toolCall.toolCall.function.name === BuiltInToolNames.CallMcpTool
      ? configTools.find(
          (tool) =>
            tool.uri ===
            `mcp://${encodeURIComponent(mcpServerId)}/${encodeURIComponent(mcpToolName)}`,
        )
      : toolCall.tool?.uri?.startsWith("mcp://")
        ? toolCall.tool
        : undefined;
  const mcpScope = mcpTarget
    ? toolCall.toolCall.function.name === BuiltInToolNames.CallMcpTool
      ? `${mcpServerId}/${mcpToolName}`
      : decodeURIComponent(mcpTarget.uri!.slice("mcp://".length))
    : undefined;

  const handleAccept = (toolCallId: string) => {
    void dispatch(callToolById({ toolCallId }));
  };

  const handleReject = (toolCallId: string) => {
    // put cursor in editor after last rejection
    if (pendingToolCalls.length === 1) {
      editor.mainEditor?.commands.focus();
    }
    void dispatch(cancelToolCallThunk({ toolCallId }));
  };

  const handleRemember = (decision: "allow" | "deny") => {
    if (mcpTarget) {
      // Always allow is scoped to exact server, tool, arguments and
      // pinned definition. Changed arguments or a changed definition
      // ask again. No blanket tool policy is stored.
      const innerArgs =
        toolCall.toolCall.function.name === BuiltInToolNames.CallMcpTool
          ? (wrapperArgs.arguments ?? {})
          : wrapperArgs;
      const [serverId, ...toolParts] = decodeURIComponent(
        mcpTarget.uri!.slice("mcp://".length),
      ).split("/");
      dispatch(
        addPermissionRule({
          id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
          toolName: mcpTarget.function.name,
          decision,
          argsFingerprint:
            decision === "allow"
              ? argsFingerprint({
                  server_id: serverId,
                  tool_name: toolParts.join("/"),
                  arguments: innerArgs,
                })
              : undefined,
          mcpScope:
            decision === "allow"
              ? {
                  serverId,
                  toolName: toolParts.join("/"),
                  argsFingerprint: argsFingerprint(innerArgs),
                  definitionFingerprint: argsFingerprint(
                    toolDefinition(mcpTarget),
                  ),
                }
              : undefined,
          createdAt: Date.now(),
        }),
      );
      if (decision === "allow") {
        handleAccept(toolCall.toolCallId);
      } else {
        handleReject(toolCall.toolCallId);
      }
      return;
    }
    const command = getTerminalCommand(toolCall);
    const toolName =
      command === undefined
        ? toolCall.toolCall.function.name
        : BuiltInToolNames.RunTerminalCommand;
    dispatch(
      addPermissionRule({
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
        toolName,
        decision,
        argPattern:
          toolName === BuiltInToolNames.RunTerminalCommand &&
          typeof command === "string" &&
          command.trim()
            ? command.trim()
            : undefined,
        argsFingerprint:
          decision === "allow" ? argsFingerprint(wrapperArgs) : undefined,
        createdAt: Date.now(),
      }),
    );
    if (decision === "allow") {
      handleAccept(toolCall.toolCallId);
    } else {
      handleReject(toolCall.toolCallId);
    }
  };

  const canRemember =
    toolCall.toolCall.function.name !== BuiltInToolNames.InstallSkill &&
    (toolCall.toolCall.function.name !== BuiltInToolNames.CallMcpTool ||
      !!mcpTarget);

  return (
    <div
      className="flex shrink-0 items-center gap-1.5"
      data-testid={`tool-approval-${toolCall.toolCallId}`}
    >
      {compact ? (
        <button
          type="button"
          data-testid={generateToolCallButtonTestId(
            "reject",
            toolCall.toolCallId,
          )}
          aria-label="Deny"
          onClick={() => handleReject(toolCall.toolCallId)}
          className="review-button approval-deny"
          data-outcome="reject"
        >
          <RejectLabel showShortcut={showShortcut} />
        </button>
      ) : (
        <SplitButton
          outcome="reject"
          onClick={() => handleReject(toolCall.toolCallId)}
          testId={generateToolCallButtonTestId("reject", toolCall.toolCallId)}
          menuTestId={`reject-options-${toolCall.toolCallId}`}
          optionsLabel="More reject options"
          options={
            canRemember
              ? [
                  {
                    label: mcpScope ? `Always deny ${mcpScope}` : "Always deny",
                    title: mcpScope
                      ? `Always deny only ${mcpScope} and reject`
                      : "Remember a deny rule for this tool (shell: this exact command) and reject",
                    testId: `always-deny-${toolCall.toolCallId}`,
                    onClick: () => handleRemember("deny"),
                  },
                ]
              : []
          }
        >
          <RejectLabel showShortcut={showShortcut} />
        </SplitButton>
      )}

      <SplitButton
        outcome="accept"
        onClick={() => handleAccept(toolCall.toolCallId)}
        testId={generateToolCallButtonTestId("accept", toolCall.toolCallId)}
        menuTestId={`accept-options-${toolCall.toolCallId}`}
        optionsLabel="More accept options"
        options={
          canRemember
            ? [
                {
                  label: mcpScope
                    ? `Always allow ${mcpScope} with these arguments`
                    : "Always allow with these arguments",
                  title: mcpScope
                    ? `Always allow only ${mcpScope} with these exact arguments; changed arguments or a changed tool definition ask again`
                    : "Remember an allow rule for this tool with these exact arguments (shell: this exact command) and accept",
                  testId: `always-allow-${toolCall.toolCallId}`,
                  onClick: () => handleRemember("allow"),
                },
              ]
            : []
        }
      >
        <AcceptLabel showShortcut={showShortcut} />
      </SplitButton>
    </div>
  );
}

export function PendingToolCallToolbar() {
  const pendingToolCalls = useAppSelector(selectPendingToolCalls);

  if (pendingToolCalls.length === 0) {
    return null;
  }

  return (
    <div className="flex w-full flex-col pb-0.5">
      {pendingToolCalls.map((toolCall, index) => (
        <div
          key={toolCall.toolCallId}
          className="flex items-center gap-2 rounded border border-input bg-input"
        >
          <span className="flex-1 truncate text-xs italic text-description">
            {toolCall.tool?.displayTitle ?? toolCall.toolCall.function.name}
          </span>
          <ToolCallApprovalButtons
            toolCall={toolCall}
            showShortcut={index === 0}
          />
        </div>
      ))}
    </div>
  );
}
