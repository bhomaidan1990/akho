import {
  ArrowLeftIcon,
  ChatBubbleOvalLeftIcon,
  ChevronDoubleDownIcon,
  ChevronDoubleUpIcon,
  ClockIcon,
  PlusIcon,
  Squares2X2Icon,
} from "@heroicons/react/24/outline";
import { DocumentCheckIcon } from "@heroicons/react/24/solid";
import { Editor, JSONContent } from "@tiptap/react";
import { ChatHistoryItem, InputModifiers } from "@continuedev/shared";
import { renderChatMessage } from "@continuedev/shared/util/messageContent";
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { ErrorBoundary } from "react-error-boundary";
import { useLocation, useNavigate } from "react-router-dom";
import styled from "styled-components";
import { Button, lightGray, vscBackground } from "../../components";
import { useFindWidget } from "../../components/find/FindWidget";
import TimelineItem from "../../components/gui/TimelineItem";
import { CopyIconButton } from "../../components/gui/CopyIconButton";
import { NewSessionButton } from "../../components/mainInput/belowMainInput/NewSessionButton";
import ThinkingBlockPeek from "../../components/mainInput/belowMainInput/ThinkingBlockPeek";
import ContinueInputBox from "../../components/mainInput/ContinueInputBox";
import { useOnboardingCard } from "../../components/OnboardingCard";
import RunDetails from "../../components/ContextXray/RunDetails";
import StepContainer from "../../components/StepContainer";
import {
  ChangesPanel,
  EditedFilesCard,
} from "../../components/ChangesPanel/ChangesPanel";
import { PlanPanel } from "../../components/PlanPanel/PlanPanel";
import { ToolRail } from "../../components/ToolRail";
import { TabBar } from "../../components/TabBar/TabBar";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { useWebviewListener } from "../../hooks/useWebviewListener";
import { BackgroundRuns } from "../../components/BackgroundRuns";
import { InterruptedRun } from "../../components/InterruptedRun";
import { RecurringFailureBanner } from "../../components/RecurringFailureBanner";
import { PlanSuggestion } from "../../components/PlanSuggestion";
import { AgentActivityBar } from "../../components/AgentActivityBar";
import { useAppDispatch, useAppSelector } from "../../redux/hooks";
import { selectSelectedChatModel } from "../../redux/slices/configSlice";
import {
  selectDoneApplyStates,
  selectPendingToolCalls,
} from "../../redux/selectors/selectToolCalls";
import {
  cancelToolCall,
  ChatHistoryItemWithMessageId,
  newSession,
  setComposerDraft,
  setMainEditorContentTrigger,
  setMode,
  updateToolCallOutput,
} from "../../redux/slices/sessionSlice";
import { streamEditThunk } from "../../redux/thunks/edit";
import {
  autosaveCurrentSession,
  hasComposerDraft,
  loadLastSession,
  saveCurrentSession,
} from "../../redux/thunks/session";
import { streamResponseThunk } from "../../redux/thunks/streamResponse";
import { isDesktopShell, isMetaEquivalentKeyPressed } from "../../util";
import { ToolCallDiv } from "./ToolCallDiv";

import { useStore } from "react-redux";
import FeedbackDialog from "../../components/dialogs/FeedbackDialog";

import { DeprecationBanner } from "../../components/DeprecationBanner";
import { FatalErrorIndicator } from "../../components/config/FatalErrorNotice";
import InlineErrorMessage from "../../components/mainInput/InlineErrorMessage";
import CompactionNotice from "../../components/CompactionNotice";
import ComputerControlBanner from "../../components/ComputerControlBanner";
import UserNotice from "../../components/UserNotice";
import WorkspaceSwitchNotice from "../../components/WorkspaceSwitchNotice";
import { resolveEditorContent } from "../../components/mainInput/TipTapEditor/utils/resolveEditorContent";
import { setDialogMessage, setShowDialog } from "../../redux/slices/uiSlice";
import { RootState } from "../../redux/store";
import { cancelStream } from "../../redux/thunks/cancelStream";
import { isUnfinished } from "../../redux/sessionScope";
import { getLocalStorage, setLocalStorage } from "../../util/localStorage";
import {
  editorText,
  isRenameExecutionRequest,
} from "../../util/renameExecutionRequest";
import {
  moveQueued,
  parseStoredQueue,
  removeQueued,
  shouldAutoSendQueue,
  steerQueued,
  STOP_REQUEST_EVENT,
} from "../../util/followUpQueue";
import { ROUTES } from "../../util/navigation";
import { EmptyChatBody } from "./EmptyChatBody";
import { ExploreDialogWatcher } from "./ExploreDialogWatcher";
import { useAutoScroll } from "./useAutoScroll";

// Autosave rejections during shutdown are not save failures: quit,
// restart, or a closed messenger kills the in-flight history/save
// request. Suppression is by message pattern only, so a real write
// failure while the engine is alive still surfaces with its cause.
const SHUTDOWN_SAVE_ERROR_RE =
  /engine (is )?(stopped|stopping|restarting|terminated)|request (terminated|cancelled|canceled)|messenger (closed|disconnected)|port (disconnected|closed)|ipc (closed|disconnected)/i;

export function isShutdownSaveError(message: string): boolean {
  return SHUTDOWN_SAVE_ERROR_RE.test(message);
}

export function autosaveFailureNotice(message: string): string {
  const cause = message
    .replace(/\s+/g, " ")
    .replace(/(?:[A-Za-z]:)?(?:[\\/][\w.@-]+)+[\\/]([\w.@-]+)/g, "$1")
    .replace(/\b[A-Za-z0-9+/=_-]{40,}\b/g, "[redacted]")
    .trim()
    .replace(/\.+$/, "")
    .slice(0, 160)
    .trim();
  return cause
    ? `This chat was not saved: ${cause}. Saving is tried again on the next change.`
    : "This chat was not saved. Saving is tried again on the next change.";
}

// Helper function to find the index of the latest conversation summary
function findLatestSummaryIndex(history: ChatHistoryItem[]): number {
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].conversationSummary) {
      return i;
    }
  }
  return -1; // No summary found
}

const StepsDiv = styled.div`
  position: relative;
  background-color: transparent;

  & > * {
    position: relative;
    max-width: 760px;
    margin-left: auto;
    margin-right: auto;
  }

  .thread-message {
    margin: 0 0 0 1px;
  }
`;

export const MAIN_EDITOR_INPUT_ID = "main-editor-input";

type TaskPanel = "Task" | "Review";

function DesktopChatHeader({
  panel,
  onSelect,
  pendingFiles,
  turnsCollapsed,
  onToggleTurns,
}: {
  panel: TaskPanel;
  onSelect: (panel: TaskPanel) => void;
  pendingFiles: number;
  turnsCollapsed: boolean;
  onToggleTurns?: () => void;
}) {
  const dispatch = useAppDispatch();
  const navigate = useNavigate();
  const title = useAppSelector((state) => state.session.title);
  const ideMessenger = useContext(IdeMessengerContext);
  const startNewChat = async () => {
    try {
      await dispatch(
        saveCurrentSession({ openNewSession: false, generateTitle: true }),
      ).unwrap();
    } catch (error) {
      console.error("Failed to save session before new chat", error);
      ideMessenger.post("showToast", [
        "error",
        "This chat was not saved, so it stays open. Try New again.",
      ]);
      return;
    }
    dispatch(newSession());
  };
  return (
    <header data-testid="chat-header" className="task-header">
      <div className="flex items-center gap-2 px-3 pt-2">
        <h1
          className="m-0 min-w-0 flex-1 truncate text-[15px] font-semibold"
          title={title}
        >
          {title || "New chat"}
        </h1>
        {onToggleTurns && (
          <button
            type="button"
            aria-label={
              turnsCollapsed ? "Expand all turns" : "Collapse all turns"
            }
            title={turnsCollapsed ? "Expand all turns" : "Collapse all turns"}
            onClick={onToggleTurns}
          >
            {turnsCollapsed ? (
              <ChevronDoubleDownIcon aria-hidden="true" />
            ) : (
              <ChevronDoubleUpIcon aria-hidden="true" />
            )}
          </button>
        )}
        <button
          type="button"
          aria-label={pendingFiles > 0 ? `Review ${pendingFiles}` : "Review"}
          aria-pressed={panel === "Review"}
          title="Review changed files"
          onClick={() => onSelect(panel === "Review" ? "Task" : "Review")}
        >
          <DocumentCheckIcon aria-hidden="true" /> Review
          {pendingFiles > 0 && (
            <span className="task-badge">{pendingFiles}</span>
          )}
        </button>
        <button
          type="button"
          aria-label="History"
          title="Session history"
          data-testid="chat-header-history"
          onClick={() => navigate("/history")}
        >
          <ClockIcon aria-hidden="true" />
        </button>
        <button
          type="button"
          aria-label="Dashboard"
          title="Workbench dashboard"
          data-testid="chat-header-dashboard"
          onClick={() => navigate(ROUTES.DASHBOARD)}
        >
          <Squares2X2Icon aria-hidden="true" />
        </button>
        <button
          type="button"
          aria-label="New chat"
          data-testid="chat-header-new"
          onClick={() => void startNewChat()}
        >
          <PlusIcon aria-hidden="true" /> New
        </button>
      </div>
      <BackgroundRuns onShowCurrent={() => onSelect("Task")} />
    </header>
  );
}

interface ChatHistoryEntryProps {
  item: ChatHistoryItemWithMessageId;
  index: number;
  isLast: boolean;
  isLastUserInput: boolean;
  inProgress: boolean;
  latestSummaryIndex: number;
  prevItem: ChatHistoryItemWithMessageId | null;
  desktop: boolean;
  sendInput: (
    editorState: JSONContent,
    modifiers: InputModifiers,
    index?: number,
  ) => void;
}

const ChatHistoryEntry = memo(function ChatHistoryEntry({
  item,
  index,
  isLast,
  isLastUserInput,
  inProgress,
  latestSummaryIndex,
  prevItem,
  desktop,
  sendInput,
}: ChatHistoryEntryProps) {
  const { message, editorState, contextItems, appliedRules, toolCallStates } =
    item;

  const isBeforeLatestSummary =
    latestSummaryIndex !== -1 && index < latestSummaryIndex;
  const [unfolded, setUnfolded] = useState(false);
  const [promptExpanded, setPromptExpanded] = useState(false);

  if (message.role === "user") {
    const content = editorState?.content ?? [];
    const attachments = content.filter(
      (node: JSONContent) =>
        node.type === "image" || node.type === "code-block",
    ).length;
    const promptText = renderChatMessage(message);
    const isLongPrompt =
      promptText.length > 180 || promptText.split("\n").length > 2;
    const input = (
      <ContinueInputBox
        onEnter={(editorState, modifiers) =>
          sendInput(editorState, modifiers, index)
        }
        isLastUserInput={isLastUserInput}
        isMainInput={false}
        editorState={editorState ?? item.message.content}
        contextItems={contextItems}
        appliedRules={appliedRules}
        inputId={message.id}
        bubble={desktop}
      />
    );
    return desktop ? (
      <div
        data-testid="user-bubble"
        className="user-prompt"
        data-folded={attachments > 0 && !unfolded && !promptExpanded}
        data-long={isLongPrompt}
        data-expanded={isLongPrompt ? promptExpanded : undefined}
      >
        <span className="user-prompt-mark" aria-hidden="true">
          ❯
        </span>
        <div className="min-w-0 flex-1">
          <div
            className="user-prompt-clamp"
            data-expanded={isLongPrompt ? promptExpanded : undefined}
          >
            {input}
          </div>
          {isLongPrompt && (
            <div className="user-prompt-footer">
              <button
                type="button"
                className="user-prompt-toggle"
                aria-expanded={promptExpanded}
                aria-label={
                  promptExpanded ? "Collapse prompt" : "Expand prompt"
                }
                onClick={() => setPromptExpanded(!promptExpanded)}
              >
                <span className="user-prompt-triangle" aria-hidden="true" />
              </button>
              <span className="user-prompt-chip">
                {promptText.length} chars
              </span>
              {attachments > 0 && (
                <button
                  type="button"
                  aria-expanded={unfolded}
                  className="user-prompt-chip user-prompt-chip-button"
                  onClick={() => setUnfolded(!unfolded)}
                >
                  {attachments} attachment{attachments === 1 ? "" : "s"}
                </button>
              )}
            </div>
          )}
          {!isLongPrompt && attachments > 0 && (
            <button
              type="button"
              aria-expanded={unfolded}
              className="m-0 mx-2 mb-1 cursor-pointer border-none bg-transparent p-0 text-xs text-description hover:text-link"
              onClick={() => setUnfolded(!unfolded)}
            >
              {unfolded ? "▾" : "▸"} {attachments} attachment
              {attachments === 1 ? "" : "s"}
            </button>
          )}
        </div>
        <div className="user-prompt-copy">
          <CopyIconButton
            label="Copy prompt"
            text={renderChatMessage(message)}
            clipboardIconClassName="h-3.5 w-3.5 text-description-muted"
            checkIconClassName="h-3.5 w-3.5 text-success"
          />
        </div>
      </div>
    ) : (
      <>
        {input}
        <div className="flex justify-end">
          <CopyIconButton
            label="Copy prompt"
            text={renderChatMessage(message)}
            clipboardIconClassName="h-3.5 w-3.5 text-description-muted"
            checkIconClassName="h-3.5 w-3.5 text-success"
          />
        </div>
      </>
    );
  }

  if (message.role === "tool") {
    return null;
  }

  if (message.role === "assistant") {
    return (
      <>
        {/* Always render assistant content through normal path */}
        <div className="thread-message">
          <TimelineItem
            item={item}
            iconElement={<ChatBubbleOvalLeftIcon width="16px" height="16px" />}
            open={true}
            onToggle={() => {}}
          >
            <StepContainer
              index={index}
              isLast={isLast}
              item={item}
              latestSummaryIndex={latestSummaryIndex}
            />
          </TimelineItem>
        </div>

        {toolCallStates && (
          <ToolCallDiv toolCallStates={toolCallStates} historyIndex={index} />
        )}
      </>
    );
  }

  if (message.role === "thinking") {
    const thinkingContent = renderChatMessage(message);
    if (!thinkingContent?.trim()) {
      return null;
    }
    return (
      <div className={isBeforeLatestSummary ? "opacity-50" : ""}>
        <ThinkingBlockPeek
          content={thinkingContent}
          redactedThinking={message.redactedThinking}
          index={index}
          prevItem={prevItem}
          inProgress={inProgress}
          signature={message.signature}
        />
      </div>
    );
  }

  // Default case - regular assistant message
  return (
    <div className="thread-message">
      <TimelineItem
        item={item}
        iconElement={<ChatBubbleOvalLeftIcon width="16px" height="16px" />}
        open={true}
        onToggle={() => {}}
      >
        <StepContainer
          index={index}
          isLast={isLast}
          item={item}
          latestSummaryIndex={latestSummaryIndex}
        />
      </TimelineItem>
    </div>
  );
});

function fallbackRender({ error, resetErrorBoundary }: any) {
  // Call resetErrorBoundary() to reset the error boundary and retry the render.

  return (
    <div
      role="alert"
      className="px-2"
      style={{ backgroundColor: vscBackground }}
    >
      <p>Something went wrong:</p>
      <pre style={{ color: "red" }}>{error.message}</pre>
      <pre style={{ color: lightGray }}>{error.stack}</pre>

      <div className="text-center">
        <Button onClick={resetErrorBoundary}>Restart</Button>
      </div>
    </div>
  );
}

export function Chat() {
  const dispatch = useAppDispatch();
  const navigate = useNavigate();
  const ideMessenger = useContext(IdeMessengerContext);
  const reduxStore = useStore<RootState>();
  const onboardingCard = useOnboardingCard();
  const showSessionTabs = useAppSelector(
    (store) => store.config.config.ui?.showSessionTabs,
  );
  const isStreaming = useAppSelector((state) => state.session.isStreaming);
  const hasPendingToolCalls = useAppSelector(
    (state) => selectPendingToolCalls(state).length > 0,
  );
  const hasInlineError = useAppSelector(
    (state) => !!state.session.inlineErrorMessage,
  );
  const desktop = isDesktopShell();
  const inSettings = useLocation().pathname === ROUTES.CONFIG;
  const mainTextInputRef = useRef<HTMLInputElement>(null);
  const stepsDivRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const history = useAppSelector((state) => state.session.history);
  const showChatScrollbar = useAppSelector(
    (state) => state.config.config.ui?.showChatScrollbar,
  );
  const codeToEdit = useAppSelector((state) => state.editModeState.codeToEdit);
  const isInEdit = useAppSelector((store) => store.session.isInEdit);
  const [panel, setPanel] = useState<TaskPanel>("Task");

  const lastSessionId = useAppSelector((state) => state.session.lastSessionId);
  const hasDismissedExploreDialog = useAppSelector(
    (state) => state.ui.hasDismissedExploreDialog,
  );

  const { showJumpToBottom, jumpToBottom } = useAutoScroll(
    stepsDivRef,
    history,
  );

  const currentSessionId = useAppSelector((state) => state.session.id);
  useEffect(() => {
    setPanel("Task");
  }, [currentSessionId, isInEdit]);
  const currentSessionTitle = useAppSelector((state) => state.session.title);
  const currentSessionMode = useAppSelector((state) => state.session.mode);
  const currentPlan = useAppSelector((state) => state.session.plan);
  const composerDraft = useAppSelector((state) => state.session.composerDraft);
  const pending = useAppSelector(selectDoneApplyStates);
  const pendingFiles = new Set(pending.map((state) => state.filepath)).size;
  const previousPending = useRef(0);
  useEffect(() => {
    const needsReview = previousPending.current === 0 && pendingFiles > 0;
    previousPending.current = pendingFiles;
    if (
      needsReview &&
      desktop &&
      panel === "Task" &&
      !isInEdit &&
      !inSettings &&
      !hasComposerDraft(composerDraft) &&
      !document.activeElement?.matches("input, textarea") &&
      !stepsDivRef.current?.contains(document.activeElement)
    ) {
      setPanel("Review");
    }
  }, [desktop, panel, pendingFiles, isInEdit, inSettings, composerDraft]);

  // Save incrementally while a response is streaming. The short debounce keeps
  // disk writes bounded while preserving recent messages/context on reload.
  const unfinished = useAppSelector((state) => isUnfinished(state.session));
  const unsavedSince = useRef<number | undefined>(undefined);
  const saveFailed = useRef(false);
  useEffect(() => {
    if (history.length === 0 && !hasComposerDraft(composerDraft)) {
      unsavedSince.current = undefined;
      return;
    }
    unsavedSince.current ??= Date.now();
    const untilForcedSave = unsavedSince.current + 5000 - Date.now();
    const save = () => {
      if (unsavedSince.current === undefined) return;
      unsavedSince.current = undefined;
      void dispatch(autosaveCurrentSession())
        .unwrap()
        .then(() => {
          saveFailed.current = false;
        })
        .catch((error) => {
          // Ctrl+C / quit stops the engine under an in-flight autosave.
          // That rejection is shutdown, not a save failure to retry from.
          const message =
            error instanceof Error
              ? error.message
              : String((error as { message?: unknown })?.message ?? error);
          if (isShutdownSaveError(message)) {
            return;
          }
          console.error("Failed to autosave chat session", error);
          if (saveFailed.current) return;
          saveFailed.current = true;
          ideMessenger.post("showToast", [
            "error",
            autosaveFailureNotice(message),
          ]);
        });
    };
    const timeout = setTimeout(
      save,
      Math.max(0, Math.min(1500, untilForcedSave)),
    );
    // Flush the pending debounce instead of losing it on unload/quit.
    window.addEventListener("pagehide", save);
    window.addEventListener("beforeunload", save);
    return () => {
      clearTimeout(timeout);
      window.removeEventListener("pagehide", save);
      window.removeEventListener("beforeunload", save);
    };
  }, [
    dispatch,
    history,
    currentSessionId,
    currentSessionTitle,
    currentSessionMode,
    currentPlan,
    composerDraft,
    unfinished,
  ]);

  useEffect(() => {
    if (inSettings) return;
    // Cmd + Backspace to delete current step
    const listener = (e: KeyboardEvent) => {
      if (
        e.key === "Backspace" &&
        isMetaEquivalentKeyPressed(e) &&
        !e.shiftKey
      ) {
        void dispatch(cancelStream());
      }
    };
    window.addEventListener("keydown", listener);

    return () => {
      window.removeEventListener("keydown", listener);
    };
  }, [dispatch, inSettings]);

  const [pendingSend, setPendingSend] = useState<{
    editorState: JSONContent;
    modifiers: InputModifiers;
    index?: number;
    editorToClearOnSend?: Editor;
  } | null>(null);
  const selectedChatModel = useAppSelector(selectSelectedChatModel);
  const { widget, highlights } = useFindWidget(
    stepsDivRef,
    tabsRef,
    isStreaming,
  );

  const [initialQueue] = useState(() =>
    parseStoredQueue<JSONContent, InputModifiers>(
      localStorage.getItem(`followUpQueue:${currentSessionId}`),
    ),
  );
  const [followUpQueue, setFollowUpQueue] = useState(initialQueue.items);
  const [queuePaused, setQueuePaused] = useState(initialQueue.paused);
  const queueSessionRef = useRef(currentSessionId);
  useEffect(() => {
    if (queueSessionRef.current === currentSessionId) return;
    queueSessionRef.current = currentSessionId;
    const stored = parseStoredQueue<JSONContent, InputModifiers>(
      localStorage.getItem(`followUpQueue:${currentSessionId}`),
    );
    setFollowUpQueue(stored.items);
    setQueuePaused(stored.paused);
    setStopChoice(false);
  }, [currentSessionId]);
  useEffect(() => {
    if (queueSessionRef.current !== currentSessionId) return;
    try {
      localStorage.setItem(
        `followUpQueue:${currentSessionId}`,
        JSON.stringify({ items: followUpQueue, paused: queuePaused }),
      );
    } catch {}
  }, [followUpQueue, queuePaused, currentSessionId]);
  const [stopChoice, setStopChoice] = useState(false);
  const stopWithQueueChoice = useCallback(
    (keepQueue: boolean) => {
      setStopChoice(false);
      if (keepQueue) {
        setQueuePaused(true);
      } else {
        setFollowUpQueue([]);
        setQueuePaused(false);
      }
      void dispatch(cancelStream());
    },
    [dispatch],
  );
  useEffect(() => {
    const onStopRequest = () => {
      if (followUpQueue.length > 0) {
        setStopChoice(true);
      } else {
        void dispatch(cancelStream());
      }
    };
    window.addEventListener(STOP_REQUEST_EVENT, onStopRequest);
    return () => window.removeEventListener(STOP_REQUEST_EVENT, onStopRequest);
  }, [dispatch, followUpQueue.length]);
  const sendInput = useCallback(
    async (
      editorState: JSONContent,
      modifiers: InputModifiers,
      index?: number,
      editorToClearOnSend?: Editor,
    ) => {
      const stateSnapshot = reduxStore.getState();
      if (stateSnapshot.session.isStreaming && index === undefined) {
        setFollowUpQueue((q) => [
          ...q,
          {
            id: `${Date.now()}-${q.length}`,
            editorState,
            modifiers,
          },
        ]);
        editorToClearOnSend?.commands.clearContent();
        return;
      }
      if (
        index === undefined &&
        !stateSnapshot.session.isInEdit &&
        stateSnapshot.session.mode !== "agent" &&
        isRenameExecutionRequest(editorState)
      ) {
        // An explicit rename is execution. Plan mode has no rename_file
        // tool, so it can only refuse and call create_plan. The prompt
        // stays in chat and is sent exactly as written.
        dispatch(setMode("agent"));
      }
      const text = JSON.stringify(editorState).toLowerCase();
      if (
        index === undefined &&
        stateSnapshot.session.mode === "agent" &&
        /plan first|make a plan|review then plan/.test(text)
      ) {
        dispatch(setMode("plan"));
        ideMessenger.post("showToast", [
          "info",
          "Switched to Plan mode for this request. Switch back in the mode selector to undo.",
        ]);
      }
      const latestPendingApplyStates = selectDoneApplyStates(stateSnapshot);
      if (
        desktop &&
        !stateSnapshot.session.isInEdit &&
        latestPendingApplyStates.length
      ) {
        setPanel("Review");
        ideMessenger.post("showToast", [
          "warning",
          "Accept or reject the pending file changes before sending. Your draft is kept.",
        ]);
        return;
      }
      if (
        stateSnapshot.ui.showDialog &&
        index === undefined &&
        !stateSnapshot.session.isInEdit
      ) {
        ideMessenger.post("showToast", [
          "warning",
          "Close the open window to send. Your draft is kept.",
        ]);
        return;
      }
      const latestPendingToolCalls = selectPendingToolCalls(stateSnapshot);
      const isCurrentlyInEdit = stateSnapshot.session.isInEdit;
      const codeToEditSnapshot = stateSnapshot.editModeState.codeToEdit;
      const selectedModelByRole =
        stateSnapshot.config.config.selectedModelByRole;
      const currentMode = stateSnapshot.session.mode;

      // Cancel all pending tool calls
      latestPendingToolCalls.forEach((toolCallState) => {
        dispatch(
          cancelToolCall({
            toolCallId: toolCallState.toolCallId,
          }),
        );
      });

      // Reject all pending apply states
      latestPendingApplyStates.forEach((applyState) => {
        if (applyState.status !== "closed") {
          ideMessenger.post("rejectDiff", applyState);
        }
      });
      const model = isCurrentlyInEdit
        ? (selectedModelByRole.edit ?? selectedModelByRole.chat)
        : selectedModelByRole.chat;

      if (!model) {
        setPendingSend({ editorState, modifiers, index, editorToClearOnSend });
        return;
      }

      if (isCurrentlyInEdit && codeToEditSnapshot.length === 0) {
        return;
      }

      if (isCurrentlyInEdit) {
        await dispatch(
          streamEditThunk({
            editorState,
            codeToEdit: codeToEditSnapshot,
          }),
        );
      } else {
        if (editorToClearOnSend) {
          editorToClearOnSend.commands.clearContent();
        }
        await dispatch(streamResponseThunk({ editorState, modifiers, index }));
      }

      // Increment localstorage counter for popup
      const currentCount = getLocalStorage("mainTextEntryCounter");
      if (currentCount) {
        setLocalStorage("mainTextEntryCounter", currentCount + 1);
        if (currentCount === 300) {
          dispatch(setDialogMessage(<FeedbackDialog />));
          dispatch(setShowDialog(true));
        }
      } else {
        setLocalStorage("mainTextEntryCounter", 1);
      }
    },
    [desktop, dispatch, ideMessenger, reduxStore],
  );

  useEffect(() => {
    setPendingSend(null);
  }, [currentSessionId]);
  useEffect(() => {
    if (shouldAutoSendQueue(isStreaming, queuePaused, followUpQueue.length)) {
      const [next, ...rest] = followUpQueue;
      setFollowUpQueue(rest);
      void sendInput(next.editorState, next.modifiers);
    }
  }, [isStreaming, queuePaused, followUpQueue, sendInput]);

  useEffect(() => {
    if (pendingSend && selectedChatModel) {
      setPendingSend(null);
      sendInput(
        pendingSend.editorState,
        pendingSend.modifiers,
        pendingSend.index,
        pendingSend.editorToClearOnSend,
      );
    }
  }, [pendingSend, selectedChatModel, sendInput]);

  useWebviewListener(
    "newSession",
    async () => {
      // unwrapResult(response) // errors if session creation failed
      mainTextInputRef.current?.focus?.();
    },
    [mainTextInputRef],
  );

  // Handle partial tool call output for streaming updates
  useWebviewListener(
    "toolCallPartialOutput",
    async (data) => {
      // Update tool call output in Redux store
      dispatch(
        updateToolCallOutput({
          toolCallId: data.toolCallId,
          contextItems: data.contextItems,
        }),
      );
    },
    [dispatch],
  );

  const latestSummaryIndex = findLatestSummaryIndex(history);
  const lastUserInputIndex = history.reduce(
    (last, entry, i) => (entry.message.role === "user" ? i : last),
    -1,
  );

  const [collapsedIds, setCollapsedIds] = useState(new Set<string>());
  const turnsCollapsed = history.some((entry) =>
    collapsedIds.has(entry.message.id),
  );
  const latestTurnNeedsAttention =
    isStreaming || hasPendingToolCalls || hasInlineError;

  const showScrollbar = showChatScrollbar ?? window.innerHeight > 5000;

  return (
    <>
      {desktop && !isInEdit && (
        <DesktopChatHeader
          panel={panel}
          onSelect={setPanel}
          pendingFiles={pendingFiles}
          turnsCollapsed={turnsCollapsed}
          onToggleTurns={
            history.length === 0
              ? undefined
              : () =>
                  setCollapsedIds(
                    new Set(
                      turnsCollapsed
                        ? []
                        : history.map((entry) => entry.message.id),
                    ),
                  )
          }
        />
      )}
      {!desktop && showSessionTabs !== false && !isInEdit && (
        <TabBar ref={tabsRef} />
      )}
      {!desktop && !isInEdit && <BackgroundRuns />}
      {!desktop && !isInEdit && panel === "Task" && <PlanPanel />}
      {!desktop && !isInEdit && <ChangesPanel />}
      {panel === "Task" && widget}
      {panel === "Review" && (
        <>
          <button
            type="button"
            className="cursor-pointer self-start border-none bg-transparent px-3 py-1 text-xs text-description hover:text-foreground"
            onClick={() => setPanel("Task")}
          >
            ← Back to chat
          </button>
          <ChangesPanel variant="aside" />
        </>
      )}

      <StepsDiv
        ref={stepsDivRef}
        hidden={panel !== "Task"}
        className={`pt-[8px] ${showScrollbar ? "thin-scrollbar" : "no-scrollbar"} ${desktop || history.length > 0 ? "min-h-0 flex-1 overflow-y-scroll" : "shrink-0"}`}
      >
        <DeprecationBanner dismissable={true} />
        <WorkspaceSwitchNotice />
        {desktop && history.length === 0 && (
          <EmptyChatBody showOnboardingCard={onboardingCard.show} />
        )}
        {highlights}
        {(() => {
          const visible = history
            .map((item, historyIndex) => ({ item, historyIndex }))
            .filter(
              ({ item }) =>
                item.message.role !== "system" && !item.hiddenFromDisplay,
            )
            .map((entry, index) => ({ ...entry, index }));
          const turns: (typeof visible)[] = [];
          for (const entry of visible) {
            if (turns.length === 0 || entry.item.message.role === "user") {
              turns.push([]);
            }
            turns[turns.length - 1].push(entry);
          }
          const last = visible[visible.length - 1]?.item;
          // Design page 1: Edited card sits between tool rows and the
          // final assistant reply, not below it.
          const editedBeforeLast =
            desktop &&
            last?.message.role === "assistant" &&
            !last.toolCallStates?.length;
          return (
            <>
              {turns.map((turn, turnIndex) => (
                <div key={turn[0].item.message.id}>
                  {turn.map(({ item, historyIndex, index }) => (
                    <div
                      key={item.message.id}
                      className={
                        desktop && item.message.role === "user"
                          ? "user-prompt-pin"
                          : undefined
                      }
                    >
                      {editedBeforeLast && index === visible.length - 1 && (
                        <EditedFilesCard onReview={() => setPanel("Review")} />
                      )}
                      <div
                        hidden={
                          item.message.role !== "user" &&
                          collapsedIds.has(turn[0].item.message.id) &&
                          !(
                            turnIndex === turns.length - 1 &&
                            latestTurnNeedsAttention
                          )
                        }
                        style={{
                          minHeight:
                            historyIndex === history.length - 1 ? "200px" : 0,
                        }}
                      >
                        <ErrorBoundary
                          FallbackComponent={fallbackRender}
                          onReset={() => {
                            dispatch(newSession());
                          }}
                        >
                          <ChatHistoryEntry
                            item={item}
                            index={historyIndex}
                            isLast={historyIndex === history.length - 1}
                            isLastUserInput={historyIndex >= lastUserInputIndex}
                            inProgress={
                              historyIndex === history.length - 1 && isStreaming
                            }
                            latestSummaryIndex={latestSummaryIndex}
                            prevItem={history[historyIndex - 1] ?? null}
                            desktop={desktop}
                            sendInput={sendInput}
                          />
                        </ErrorBoundary>
                        {historyIndex === history.length - 1 && (
                          <InlineErrorMessage />
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              ))}
              {desktop && !editedBeforeLast && (
                <EditedFilesCard onReview={() => setPanel("Review")} />
              )}
            </>
          );
        })()}
      </StepsDiv>

      <div className="relative mx-auto w-full max-w-[808px] shrink-0">
        {showJumpToBottom && panel === "Task" && (
          <button
            type="button"
            className="absolute -top-8 left-1/2 z-10 -translate-x-1/2 cursor-pointer whitespace-nowrap rounded-full border border-solid border-vsc-input-border bg-vsc-input-background px-3 py-1 text-xs text-foreground shadow"
            onClick={jumpToBottom}
          >
            Jump to bottom
          </button>
        )}
        {desktop && !isInEdit && panel !== "Review" && pendingFiles > 0 && (
          <div role="status" className="px-3 py-1">
            <button
              type="button"
              className="w-full cursor-pointer rounded border border-solid border-vsc-input-border bg-vsc-input-background px-3 py-2 text-sm font-medium text-foreground hover:underline"
              onClick={() => setPanel("Review")}
            >
              Review {pendingFiles} pending{" "}
              {pendingFiles === 1 ? "file" : "files"}
            </button>
          </div>
        )}
        {desktop && !isInEdit && (
          <ComputerControlBanner
            sessionId={currentSessionId}
            sessionTitle={currentSessionTitle}
          />
        )}
        <UserNotice />
        {!isInEdit && <InterruptedRun />}
        {!isInEdit && <RecurringFailureBanner />}
        {!isInEdit && <CompactionNotice />}
        {desktop && !isInEdit && <ToolRail />}
        {!isInEdit && <PlanSuggestion />}
        <AgentActivityBar
          waitingForModel={!!pendingSend}
          onCancelWaiting={() => setPendingSend(null)}
        />
        {followUpQueue.length > 0 && (
          <div className="mx-3 flex items-center justify-between px-1 py-1 text-xs">
            <span>
              {followUpQueue.length} queued follow-up
              {followUpQueue.length === 1 ? "" : "s"}{" "}
              {queuePaused ? "paused" : "send after this turn"}
            </span>
            {queuePaused ? (
              <button type="button" onClick={() => setQueuePaused(false)}>
                Resume queue
              </button>
            ) : (
              isStreaming && (
                <button type="button" onClick={() => setStopChoice(true)}>
                  Stop
                </button>
              )
            )}
          </div>
        )}
        {stopChoice && (
          <div
            role="alertdialog"
            aria-label="Stop and queued follow-ups"
            className="mx-3 flex items-center justify-between rounded border border-solid border-vsc-input-border px-3 py-2 text-xs"
          >
            <span>Stop this turn. Keep queued follow-ups?</span>
            <span className="flex gap-2">
              <button type="button" onClick={() => stopWithQueueChoice(true)}>
                Stop, keep queue
              </button>
              <button type="button" onClick={() => stopWithQueueChoice(false)}>
                Stop, clear queue
              </button>
              <button type="button" onClick={() => setStopChoice(false)}>
                Keep running
              </button>
            </span>
          </div>
        )}
        {followUpQueue.map((item, i) => (
          <div
            key={item.id}
            className="mx-3 flex items-center justify-between gap-2 rounded border border-solid border-vsc-input-border px-3 py-1 text-xs"
          >
            <span className="min-w-0 truncate">
              {item.steer ? "Steering next: " : `Queued ${i + 1}: `}
              {editorText(item.editorState) || "follow-up"}
            </span>
            <span className="flex shrink-0 gap-2">
              <button
                type="button"
                title="Send this first after the current tool finishes; prose streaming is interrupted"
                onClick={() => {
                  setQueuePaused(false);
                  setFollowUpQueue((q) => steerQueued(q, item.id));
                  if (
                    selectPendingToolCalls(reduxStore.getState()).length === 0
                  ) {
                    void dispatch(cancelStream());
                  } else {
                    ideMessenger.post("showToast", [
                      "info",
                      "Steering queued first. The current tool finishes before it sends, so no side effect is cut in half.",
                    ]);
                  }
                }}
              >
                Steer
              </button>
              <button
                type="button"
                disabled={i === 0}
                onClick={() =>
                  setFollowUpQueue((q) => moveQueued(q, item.id, -1))
                }
              >
                Up
              </button>
              <button
                type="button"
                disabled={i === followUpQueue.length - 1}
                onClick={() =>
                  setFollowUpQueue((q) => moveQueued(q, item.id, 1))
                }
              >
                Down
              </button>
              <button
                type="button"
                onClick={() => {
                  setFollowUpQueue((q) => removeQueued(q, item.id));
                  dispatch(setComposerDraft(item.editorState));
                  dispatch(setMainEditorContentTrigger(item.editorState));
                }}
              >
                Edit
              </button>
              <button
                type="button"
                onClick={() =>
                  setFollowUpQueue((q) => removeQueued(q, item.id))
                }
              >
                Cancel
              </button>
            </span>
          </div>
        ))}
        <ContinueInputBox
          isMainInput
          editorState={composerDraft}
          isLastUserInput={false}
          onEnter={(editorState, modifiers, editor) => {
            setPanel("Task");
            return sendInput(editorState, modifiers, undefined, editor);
          }}
          inputId={MAIN_EDITOR_INPUT_ID}
        />
        <ErrorBoundary FallbackComponent={fallbackRender}>
          <RunDetails />
        </ErrorBoundary>

        <div
          style={{
            pointerEvents: isStreaming ? "none" : "auto",
          }}
        >
          <div className="flex flex-row items-center justify-between pb-1 pl-0.5 pr-2">
            <div className="hidden xs:inline">
              {history.length === 0 && lastSessionId && !isInEdit && (
                <NewSessionButton
                  onClick={async () => {
                    await dispatch(loadLastSession());
                  }}
                  className="flex items-center gap-2"
                >
                  <ArrowLeftIcon className="h-3 w-3" />
                  <span className="text-xs">Last Session</span>
                </NewSessionButton>
              )}
            </div>
          </div>
          <FatalErrorIndicator />
          {!hasDismissedExploreDialog && <ExploreDialogWatcher />}
          {!desktop && history.length === 0 && (
            <EmptyChatBody showOnboardingCard={onboardingCard.show} />
          )}
        </div>
      </div>
    </>
  );
}
