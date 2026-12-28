import {
  ArrowRightIcon,
  MagnifyingGlassIcon,
  PencilIcon,
} from "@heroicons/react/24/outline";
import { ToolCallState } from "@continuedev/shared";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { takeScreenshotTool } from "@continuedev/shared/tools/definitions/takeScreenshot";
import { useState } from "react";
import { useAppSelector } from "../../../redux/hooks";
import { isDesktopShell } from "../../../util";
import {
  buildRunActivity,
  classifyTool,
  PHASE_LABELS,
  RunActivity,
} from "../../../util/runActivity";
import { getTerminalCommand } from "../../../util/toolCallState";
import { RootState } from "../../../redux/store";
import FunctionSpecificToolCallDiv from "./FunctionSpecificToolCallDiv";
import { GroupedToolCallHeader } from "./GroupedToolCallHeader";
import { McpAppRenderer } from "./MCPAppRenderer";
import { McpApprovalArguments } from "./McpApprovalArguments";
import { RunTerminalCommand } from "./RunTerminalCommand";
import { SimpleToolCallUI } from "./SimpleToolCallUI";
import { ToggleWithIcon } from "./ToggleWithIcon";
import { ToolCallDisplay } from "./ToolCallDisplay";
import { WorkerRows } from "./WorkerRows";
import { ToolCallApprovalButtons } from "../../../components/mainInput/Lump/LumpToolbar/PendingToolCallToolbar";
import { getIconByName, getStatusIcon } from "./utils";

interface ToolCallDivProps {
  toolCallStates: ToolCallState[];
  historyIndex: number;
}

// Harness state for the current run: phase label while live, collapsed
// exploration counts when done. Synthesized from history, not model text.
function RunTimelineHeader({ activity }: { activity: RunActivity }) {
  const [expanded, setExpanded] = useState(false);
  const finishedExplore = activity.calls.filter(
    (entry) => entry.category === "explore" && entry.call.status === "done",
  );
  const { fileCount, searchCount, phase } = activity;
  const label =
    phase !== "done"
      ? PHASE_LABELS[phase]
      : `Explored ${fileCount} ${
          fileCount === 1 ? "file" : "files"
        }, ${searchCount} ${searchCount === 1 ? "search" : "searches"}`;

  return (
    <div className="flex flex-col gap-1" data-testid="run-timeline-header">
      {finishedExplore.length > 0 ? (
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          className="flex items-center gap-1.5 text-left text-description transition-colors duration-200 ease-in-out hover:brightness-125"
          data-testid="run-timeline-toggle"
        >
          <ToggleWithIcon
            isToggleable
            icon={MagnifyingGlassIcon}
            open={expanded}
            onClick={() => setExpanded(!expanded)}
          />
          {label}
        </button>
      ) : (
        <div className="text-description" data-testid="run-timeline-phase">
          {label}
        </div>
      )}
      {expanded && (
        <div
          className="flex flex-col gap-0.5 pl-4"
          data-testid="run-timeline-expanded"
        >
          {finishedExplore.map((entry) => (
            <span
              key={entry.call.toolCallId}
              className="text-[12px] text-description-muted"
            >
              {entry.label}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

export function ToolCallDiv({
  toolCallStates,
  historyIndex,
}: ToolCallDivProps) {
  const [open, setOpen] = useState(true);
  const availableTools = useAppSelector(
    (state: RootState) => state.config.config.tools,
  );
  const applyStates = useAppSelector(
    (state: RootState) => state.session.codeBlockApplyStates.states,
  );
  const history = useAppSelector((state: RootState) => state.session.history);
  const isStreaming = useAppSelector(
    (state: RootState) => state.session.isStreaming,
  );

  if (!toolCallStates?.length) return null;

  const isStreamingComplete = toolCallStates.every(
    (toolCall) => toolCall.status !== "generating",
  );

  const shouldShowGroupedUI = toolCallStates.length > 1 && isStreamingComplete;
  const activeCalls = toolCallStates.filter(
    (call) => call.status !== "canceled",
  );
  const pendingCalls = toolCallStates.filter((call) => call.status !== "done");

  const renderToolCall = (toolCallState: ToolCallState) => {
    const functionName = toolCallState.toolCall.function?.name;
    const tool =
      availableTools.find((tool) => functionName === tool.function.name) ??
      (functionName === BuiltInToolNames.TakeScreenshot
        ? takeScreenshotTool
        : undefined);
    const icon =
      functionName && tool?.toolCallIcon
        ? getIconByName(tool.toolCallIcon)
        : undefined;

    if (toolCallState.mcpUiState) {
      return (
        <ToolCallDisplay
          icon={getStatusIcon(toolCallState.status)}
          tool={tool}
          toolCallState={toolCallState}
          historyIndex={historyIndex}
        >
          <McpAppRenderer toolCallState={toolCallState} />
        </ToolCallDisplay>
      );
    }

    const checkCommand =
      functionName === BuiltInToolNames.UpdatePlan
        ? getTerminalCommand(toolCallState)
        : undefined;
    if (checkCommand !== undefined) {
      return (
        <div className={isDesktopShell() ? "" : "flex flex-col px-1"}>
          <RunTerminalCommand
            command={checkCommand}
            toolCallState={toolCallState}
            toolCallId={toolCallState.toolCallId}
          />
        </div>
      );
    }

    // Phase A subagents (issue #418): inline worker rows with
    // per-worker cancel, rendered in the transcript tool call.
    if (
      functionName === BuiltInToolNames.DelegateResearch ||
      functionName === BuiltInToolNames.DelegateWrite
    ) {
      return (
        <ToolCallDisplay
          icon={getStatusIcon(toolCallState.status)}
          tool={tool}
          toolCallState={toolCallState}
          historyIndex={historyIndex}
        >
          <WorkerRows toolCallState={toolCallState} />
        </ToolCallDisplay>
      );
    }

    if (icon) {
      return (
        <SimpleToolCallUI
          tool={tool}
          toolCallState={toolCallState}
          icon={toolCallState.status === "generated" ? ArrowRightIcon : icon}
          historyIndex={historyIndex}
        />
      );
    }

    // Trying this out while it's an experimental feature
    // Obviously missing the truncate and args buttons
    // All the info from args is displayed here
    // But we'd need a nicer place to put the truncate button and the X icon when tool call fails
    if (
      functionName === BuiltInToolNames.SingleFindAndReplace ||
      functionName === BuiltInToolNames.MultiEdit ||
      functionName === BuiltInToolNames.RunTerminalCommand
    ) {
      return (
        <div className={isDesktopShell() ? "" : "flex flex-col px-1"}>
          <FunctionSpecificToolCallDiv
            toolCallState={toolCallState}
            historyIndex={historyIndex}
          />
        </div>
      );
    }

    return (
      <ToolCallDisplay
        icon={getStatusIcon(toolCallState.status)}
        tool={tool}
        toolCallState={toolCallState}
        historyIndex={historyIndex}
      >
        <FunctionSpecificToolCallDiv
          toolCallState={toolCallState}
          historyIndex={historyIndex}
        />
      </ToolCallDisplay>
    );
  };

  if (isDesktopShell()) {
    // Design page 1: file edits are represented by the Edited card +
    // Changes panel, not per-edit tool rows. Keep the row only while it
    // needs the user (permission) or failed/was canceled.
    const editTools = new Set<string>([
      BuiltInToolNames.SingleFindAndReplace,
      BuiltInToolNames.MultiEdit,
      BuiltInToolNames.EditExistingFile,
      BuiltInToolNames.CreateNewFile,
    ]);
    const turnStart = history.findLastIndex(
      (item) => item.message.role === "user",
    );
    const inCurrentTurn = historyIndex > turnStart;
    const activity = buildRunActivity(history, isStreaming);
    // The first tool-bearing item of the turn carries the run timeline
    // header; later rounds only contribute to its counts.
    const isTimelineAnchor =
      inCurrentTurn &&
      history.findIndex(
        (item, index) =>
          index > turnStart && (item.toolCallStates?.length ?? 0) > 0,
      ) === historyIndex;
    const visible = toolCallStates.filter((call) => {
      const name = call.toolCall.function?.name ?? "";
      if (
        inCurrentTurn &&
        call.status === "done" &&
        classifyTool(name) === "explore"
      ) {
        // Finished exploration collapses into the timeline header.
        return false;
      }
      if (!editTools.has(name)) {
        return true;
      }
      // A rejected diff is carried by the Edited card ("rejected");
      // other failures keep their row so the error stays visible.
      const rejected = applyStates.some(
        (state) =>
          state.toolCallId === call.toolCallId &&
          state.status === "closed" &&
          state.txOutcome &&
          state.txOutcome !== "applied",
      );
      if (rejected) {
        return false;
      }
      return (
        call.status === "generated" ||
        call.status === "generating" ||
        call.status === "errored" ||
        call.status === "canceled"
      );
    });
    const showTimeline =
      isTimelineAnchor &&
      (activity.phase !== "done" ||
        activity.fileCount > 0 ||
        activity.searchCount > 0);
    if (visible.length === 0 && !showTimeline) {
      return null;
    }
    return (
      <div
        className="mx-4 my-2 flex flex-col gap-2"
        data-testid="tool-call-group"
      >
        {showTimeline && <RunTimelineHeader activity={activity} />}
        {visible.map((toolCallState) =>
          toolCallState.status === "generated" &&
          toolCallState.toolCall.function?.name ===
            BuiltInToolNames.DelegateWrite ? (
            <div
              key={toolCallState.toolCallId}
              data-testid="delegate-write-approval-card"
              className="approval-card-compact box-border w-full max-w-[400px] rounded-[9px] border border-border bg-background px-[10px] py-2 shadow-sm"
            >
              <div className="flex items-start gap-2">
                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-green-500/15 text-green-500">
                  <PencilIcon className="h-3 w-3" aria-hidden="true" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12.5px] font-semibold leading-tight text-foreground">
                    Delegate write task to isolated worker?
                  </div>
                  <div className="mt-0.5 text-[11px] leading-tight text-description">
                    Worktree only, you apply the diff.{" "}
                    <span className="text-amber-500">Waiting for approval</span>
                  </div>
                </div>
              </div>
              <div className="mt-2 flex items-center justify-end gap-1.5 border-t border-border pt-2">
                <ToolCallApprovalButtons toolCall={toolCallState} compact />
              </div>
            </div>
          ) : (
            <div
              className="flex items-center gap-2"
              key={toolCallState.toolCallId}
            >
              <div className="min-w-0 flex-1">
                {renderToolCall(toolCallState)}
                <McpApprovalArguments
                  toolCallState={toolCallState}
                  availableTools={availableTools}
                />
              </div>
              {toolCallState.status === "generated" &&
                getTerminalCommand(toolCallState) === undefined && (
                  <ToolCallApprovalButtons toolCall={toolCallState} />
                )}
            </div>
          ),
        )}
      </div>
    );
  }

  if (shouldShowGroupedUI) {
    return (
      <div className="rounded-lg border border-border px-4 py-3 pb-0">
        <GroupedToolCallHeader
          toolCallStates={toolCallStates}
          activeCalls={pendingCalls.length > 0 ? pendingCalls : activeCalls}
          open={open}
          onToggle={() => setOpen(!open)}
        />
        <div
          className={`overflow-y-auto transition-all duration-300 ease-in-out ${
            open ? "max-h-[50vh] opacity-100" : "max-h-0 opacity-0"
          }`}
        >
          {toolCallStates.map((toolCallState) => (
            <div className="py-1 pl-6" key={toolCallState.toolCallId}>
              {renderToolCall(toolCallState)}
              <McpApprovalArguments
                toolCallState={toolCallState}
                availableTools={availableTools}
              />
            </div>
          ))}
        </div>
      </div>
    );
  }

  return toolCallStates.map((toolCallState) => (
    <div className="py-1" key={toolCallState.toolCallId}>
      {renderToolCall(toolCallState)}
      <McpApprovalArguments
        toolCallState={toolCallState}
        availableTools={availableTools}
      />
    </div>
  ));
}
