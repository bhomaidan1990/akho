import {
  CheckIcon,
  ChevronDownIcon,
  InformationCircleIcon,
} from "@heroicons/react/24/outline";
import { MessageModes } from "@continuedev/shared";
import { useCallback, useEffect, useMemo } from "react";
import { useAppDispatch, useAppSelector } from "../../redux/hooks";
import { setMode } from "../../redux/slices/sessionSlice";
import { startPlanImplementation } from "../../redux/thunks/startPlanImplementation";
import { getFontSize, getMetaKeyLabel, isDesktopShell } from "../../util";
import { ToolTip } from "../gui/Tooltip";
import { useMainEditor } from "../mainInput/TipTapEditor/MainEditorProvider";
import { Listbox, ListboxButton, ListboxOption, ListboxOptions } from "../ui";
import { ModeIcon } from "./ModeIcon";

export function ModeSelect() {
  const dispatch = useAppDispatch();
  const mode = useAppSelector((store) => store.session.mode);
  const plan = useAppSelector((store) => store.session.plan);
  const isStreaming = useAppSelector((store) => store.session.isStreaming);

  const { mainEditor } = useMainEditor();
  const metaKeyLabel = useMemo(() => {
    return getMetaKeyLabel();
  }, []);

  // Leaving Plan for Agent with a reviewed plan is the Act handoff, not a
  // mode flip in the same token window: each task starts a fresh session
  // from PLAN.md. Without a plan, Agent is a plain mode switch.
  const goAgent = useCallback(() => {
    if (
      mode === "plan" &&
      plan &&
      plan.tasks.some((task) => task.status !== "completed") &&
      plan.tasks.length > 0 &&
      !isStreaming
    ) {
      void dispatch(startPlanImplementation());
      return;
    }
    dispatch(setMode("agent"));
  }, [dispatch, isStreaming, mode, plan]);

  const cycleMode = useCallback(() => {
    if (mode === "chat") {
      dispatch(setMode("plan"));
    } else if (mode === "plan") {
      goAgent();
    } else {
      dispatch(setMode("chat"));
    }
    // Only focus main editor if another one doesn't already have focus
    if (!document.activeElement?.classList?.contains("ProseMirror")) {
      mainEditor?.commands.focus();
    }
  }, [dispatch, goAgent, mode, mainEditor]);

  const selectMode = useCallback(
    (newMode: MessageModes) => {
      if (newMode === mode) {
        return;
      }

      if (newMode === "agent") {
        goAgent();
      } else {
        dispatch(setMode(newMode));
      }

      mainEditor?.commands.focus();
    },
    [dispatch, goAgent, mode, mainEditor],
  );

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "." && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        void cycleMode();
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [cycleMode]);

  const modeLabel =
    mode === "chat" ? "Chat" : mode === "agent" ? "Agent" : "Plan";

  return (
    <Listbox value={mode} onChange={selectMode}>
      <div className="relative">
        <ListboxButton
          data-testid="mode-select-button"
          aria-label={`Mode: ${modeLabel}. Change mode`}
          aria-haspopup="listbox"
          className={
            isDesktopShell()
              ? "gap-1.5 rounded-full border border-solid border-vsc-input-border bg-transparent px-3 py-1 text-[13px] text-foreground transition-colors duration-200 hover:brightness-110"
              : "gap-1 rounded-full border-none bg-lightgray/20 px-1.5 py-0.5 text-description transition-colors duration-200 hover:brightness-110 xs:px-2"
          }
        >
          {!isDesktopShell() && <ModeIcon mode={mode} />}
          <span className="hidden sm:block" aria-hidden="true">
            {modeLabel}
          </span>
          <ChevronDownIcon
            className="h-2 w-2 flex-shrink-0"
            aria-hidden="true"
          />
        </ListboxButton>
        <ListboxOptions className="min-w-32 max-w-48">
          <ListboxOption
            value="chat"
            aria-label="Chat mode: read-only tools only; shell and write tools disabled"
          >
            <div className="flex flex-row items-center gap-1.5">
              <ModeIcon mode="chat" />
              <span className="">Chat</span>
              <ToolTip
                style={{
                  zIndex: 200001,
                }}
                content="Read-only tools only; shell, file-editing, and MCP tools are disabled"
              >
                <InformationCircleIcon
                  data-tooltip-id="chat-tip"
                  className="h-2.5 w-2.5 flex-shrink-0"
                />
              </ToolTip>
              <span
                className="mr-auto text-description-muted"
                style={{ fontSize: `${getFontSize() - 3}px` }}
              >
                {metaKeyLabel}L
              </span>
            </div>
            {mode === "chat" && <CheckIcon className="ml-auto h-3 w-3" />}
          </ListboxOption>
          <ListboxOption
            value="plan"
            className={"gap-1"}
            aria-label="Plan mode: read-only built-in tools plus terminal and trusted MCP tools with per-call approval; writes PLAN.md, acting starts fresh Agent sessions per task"
          >
            <div className="flex flex-row items-center gap-1.5">
              <ModeIcon mode="plan" />
              <span className="">Plan</span>
              <ToolTip
                style={{
                  zIndex: 200001,
                }}
                content="Read-only tools only. Inspect and create PLAN.md; approving it starts a fresh Agent session per task in sequence."
              >
                <InformationCircleIcon className="h-2.5 w-2.5 flex-shrink-0" />
              </ToolTip>
            </div>
            <CheckIcon
              className={`ml-auto h-3 w-3 ${mode === "plan" ? "" : "opacity-0"}`}
            />
          </ListboxOption>

          <ListboxOption
            value="agent"
            className={"gap-1"}
            aria-label="Agent mode: all enabled tools available for implementation"
          >
            <div className="flex flex-row items-center gap-1.5">
              <ModeIcon mode="agent" />
              <span className="">Agent</span>
              <ToolTip
                style={{
                  zIndex: 200001,
                }}
                content="All enabled tools are available for implementation, subject to tool policies and permission prompts."
              >
                <InformationCircleIcon className="h-2.5 w-2.5 flex-shrink-0" />
              </ToolTip>
            </div>
            <CheckIcon
              className={`ml-auto h-3 w-3 ${mode === "agent" ? "" : "opacity-0"}`}
            />
          </ListboxOption>

          <div className="px-2 py-1 text-description-muted">
            {`${metaKeyLabel} . for next mode`}
          </div>
        </ListboxOptions>
      </div>
    </Listbox>
  );
}
