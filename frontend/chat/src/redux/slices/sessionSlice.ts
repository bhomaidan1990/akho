import {
  PayloadAction,
  createAction,
  createSelector,
  createSlice,
} from "@reduxjs/toolkit";

/** Remove a parked session from the open task tabs, keeping its history. */
export const closeBackgroundSession = createAction<string>(
  "backgroundSessions/close",
);
import { JSONContent } from "@tiptap/react";
import {
  ApplyState,
  AssistantChatMessage,
  BaseSessionMetadata,
  ChatHistoryItem,
  ChatMessage,
  ContextItem,
  ContextItemWithId,
  ContextTokenBreakdown,
  InternalToolCallOptions,
  FileSymbolMap,
  McpUiState,
  MessageModes,
  PlanDocument,
  PromptLog,
  RuleMetadata,
  Session,
  ThinkingChatMessage,
  Tool,
  ToolCallDelta,
  ToolCallState,
} from "@continuedev/shared";
import { mergeReasoningDetails } from "../util/mergeReasoningDetails";
import type { DesktopNotice } from "@continuedev/shared/protocol/ideWebview";
import { NEW_SESSION_TITLE } from "@continuedev/shared/util/constants";
import {
  renderChatMessage,
  renderContextItemsForModel,
} from "@continuedev/shared/util/messageContent";
import {
  findUriInDirs,
  getUriPathBasename,
} from "@continuedev/shared/util/uri";
import { findLastIndex } from "lodash";
import { v4 as uuidv4 } from "uuid";
import { type InlineErrorMessageType } from "../../components/mainInput/InlineErrorMessage";
import { toolCallCtxItemToCtxItemWithId } from "../../pages/gui/ToolCallDiv/utils";
import { addToolCallDeltaToState, isEditTool } from "../../util/toolCallState";
import { RootState } from "../store";
import { streamResponseThunk } from "../thunks/streamResponse";
import { findChatHistoryItemByToolCallId, findToolCallById } from "../util";

/**
 * Helper function to filter out duplicate edit/search-replace tool calls.
 * Only keeps the first occurrence of edit tools.
 *
 * We don't support multiple parallel apply calls - see tool definitions for
 * instructions we provide to models to prevent this behavior.
 */
function filterMultipleEditToolCalls(
  toolCalls: ToolCallDelta[],
): ToolCallDelta[] {
  let hasSeenEditTool = false;

  return toolCalls.filter((toolCall) => {
    if (toolCall.function?.name && isEditTool(toolCall.function?.name)) {
      if (hasSeenEditTool) {
        return false; // Skip this duplicate edit tool
      }
      hasSeenEditTool = true;
    }

    return true;
  });
}

/**
 * Initializes tool call states for a new message containing tool calls.
 * This function is called when we receive a complete message with tool calls,
 * typically in non-streaming scenarios or when processing the first chunk
 * of a streaming message that contains tool calls.
 *
 * @param message - The chat message containing tool calls to process
 * @param lastItem - The chat history item to attach tool call states to
 */
export function handleToolCallsInMessage(
  message: ChatMessage,
  lastItem: ChatHistoryItemWithMessageId,
): void {
  if (
    (message.role === "assistant" || message.role === "thinking") &&
    message.toolCalls?.length
  ) {
    // Filter out duplicate edit/search-replace tool calls - only keep the first one
    const filteredToolCalls = filterMultipleEditToolCalls(message.toolCalls);

    // Initialize tool call states for each filtered tool call in the message
    // Each tool call gets its own state to track generation/execution progress
    lastItem.toolCallStates = filteredToolCalls.map((toolCallDelta) =>
      addToolCallDeltaToState(toolCallDelta, undefined),
    );

    // Update the message's toolCalls array to reflect the processed tool calls
    // We can safely cast because we verified the role above
    const curMessage = lastItem.message as
      AssistantChatMessage | ThinkingChatMessage;
    curMessage.toolCalls = lastItem.toolCallStates.map(
      (state) => state.toolCall,
    );
  }
}

/**
 * Applies a single tool call delta to the tool call states array.
 *
 * This function handles the core logic for OpenAI-style tool call streaming where:
 * - Initial tool calls come with full details (ID, name, arguments)
 * - Subsequent argument fragments come without IDs and need to update the most recent tool call
 * - Multiple parallel tool calls can be streamed simultaneously
 *
 * @param toolCallDelta - The incoming tool call delta from the LLM stream
 * @param toolCallStates - Array of existing tool call states (modified in place)
 */
function applyToolCallDelta(
  toolCallDelta: ToolCallDelta,
  toolCallStates: ToolCallState[],
): void {
  // Find existing state by matching toolCallId - this ensures we update
  // the correct tool call even when multiple tool calls are being streamed
  let existingStateIndex = -1;

  if (toolCallDelta.id) {
    // Tool call has an ID - find by exact match
    // This handles: new tool calls or explicit updates to existing ones
    existingStateIndex = toolCallStates.findIndex(
      (state) => state.toolCallId === toolCallDelta.id,
    );
  } else {
    // No ID in delta (common in OpenAI streaming fragments)
    // Strategy: Update the most recently added tool call that's still being generated
    // This handles the pattern: initial tool call with ID, then fragments without ID
    existingStateIndex = toolCallStates.length - 1;

    // Ensure we have at least one tool call to update
    if (existingStateIndex < 0) {
      existingStateIndex = -1; // Will create new tool call
    }
  }

  const existingState =
    existingStateIndex >= 0 ? toolCallStates[existingStateIndex] : undefined;

  // Apply the delta to create an updated state (either updating existing or creating new)
  const updatedState = addToolCallDeltaToState(toolCallDelta, existingState);

  if (existingStateIndex >= 0) {
    // Update existing tool call state in place
    toolCallStates[existingStateIndex] = updatedState;
  } else {
    // Add new tool call state for a newly discovered tool call
    toolCallStates.push(updatedState);
  }
}

/**
 * Handles incremental updates to tool calls during streaming responses.
 * This function processes streaming deltas for tool calls, updating existing
 * tool call states or creating new ones as needed. It uses ID-based matching
 * to ensure tool call updates are applied to the correct tool call state.
 *
 * @param message - The streaming message chunk containing tool call deltas
 * @param lastItem - The chat history item containing existing tool call states
 */
export function handleStreamingToolCallUpdates(
  message: ChatMessage,
  lastItem: ChatHistoryItemWithMessageId,
): void {
  if (
    message.role === "assistant" &&
    message.toolCalls?.length &&
    lastItem.message.role === "assistant"
  ) {
    // Start with existing tool call states or empty array if none exist
    const existingToolCallStates = lastItem.toolCallStates || [];
    const updatedToolCallStates: ToolCallState[] = [...existingToolCallStates];

    // Filter out duplicate edit/search-replace tool calls - only keep the first one
    const filteredToolCalls = filterMultipleEditToolCalls(message.toolCalls);

    // Process each filtered tool call delta, matching by ID to update the correct state
    filteredToolCalls.forEach((toolCallDelta) => {
      applyToolCallDelta(toolCallDelta, updatedToolCallStates);
    });

    // Replace the entire tool call states array with the updated version
    lastItem.toolCallStates = updatedToolCallStates;

    // Update the message's toolCalls array to reflect current tool call states
    (lastItem.message as any).toolCalls = updatedToolCallStates.map(
      (state) => state.toolCall,
    );
  }
}

// We need this to handle reorderings (e.g. a mid-array deletion) of the messages array.
// The proper fix is adding a UUID to all chat messages, but this is the temp workaround.
export type ChatHistoryItemWithMessageId = ChatHistoryItem & {
  message: ChatMessage & { id: string };
};

type SessionState = {
  lastSessionId?: string;
  isSessionMetadataLoading: boolean;
  allSessionMetadata: BaseSessionMetadata[];
  history: ChatHistoryItemWithMessageId[];
  isStreaming: boolean;
  title: string;
  id: string;
  streamAborter: AbortController;
  mainEditorContentTrigger?: JSONContent | undefined;
  composerDraft: JSONContent;
  symbols: FileSymbolMap;
  mode: MessageModes;
  plan?: PlanDocument;
  planAssessment?: {
    turnId: string;
    status: "assessing" | "offered" | "routed";
    rationale?: string;
    estimatedSteps?: number;
    subtaskOutline?: string[];
    decision?: "plan" | "agent";
  };
  isInEdit: boolean;
  codeBlockApplyStates: {
    states: ApplyState[];
    curIndex: number;
  };
  /**
   * Pending editor diffs are runtime-only and scoped to their conversation.
   * They must not be persisted because editor decorations cannot be restored
   * safely after the extension host restarts.
   */
  applyStatesBySession: Record<string, ApplyState[]>;
  runModelKey?: string;
  queuedFor?: "local model" | "cloud model" | "other run's edits";
  runFailed?: boolean;
  interrupted?: boolean;
  unknownOutcomes?: string[];
  workspaceState?: string;
  newestToolbarPreviewForInput: Record<string, string>;
  hasReasoningEnabled?: boolean;
  isPruned?: boolean;
  contextPercentage?: number;
  contextBreakdown?: ContextTokenBreakdown;
  inlineErrorMessage?: InlineErrorMessageType;
  /**
   * Workspace this session belongs to, as recorded when it was created or
   * loaded. Saves must stamp this value, never the currently open
   * workspace, so a session is never reattributed to another folder.
   */
  workspaceDirectory: string;
  /**
   * Runtime-only notice set when a foreign-workspace session was kept out
   * of this workspace and a fresh session started instead. Not persisted:
   * every desktop project view shares localStorage, so a persisted notice
   * would leak into other workspaces too.
   */
  workspaceSwitchNotice?: {
    fromWorkspace: string;
    toWorkspace: string;
    preservedSessionId: string;
  };
  /** Runtime-only calm notice for recoverable failures, never silent. */
  userNotice?: {
    id?: string;
    message: string;
    details?: string;
    level?: "info" | "warning" | "error";
    kind?: "plan-success" | "plan-failure";
    title?: string;
    progressDone?: number;
    progressTotal?: number;
  };
  /** Gentle in-app notification stack, bottom right, max 3 visible. */
  userNotices?: (DesktopNotice & { id: string; repeatCount?: number })[];
  compactionLoading: Record<number, boolean>; // Track compaction loading by message index
  /** Runtime-only parse feedback budget for the current request. */
  parseFeedback?: { count: number; fingerprints: string[] };
};

export const INITIAL_SESSION_STATE: SessionState = {
  isSessionMetadataLoading: false,
  allSessionMetadata: [],
  history: [],
  isStreaming: false,
  title: NEW_SESSION_TITLE,
  id: uuidv4(),
  streamAborter: new AbortController(),
  composerDraft: {
    type: "doc",
    content: [{ type: "paragraph" }],
  },
  symbols: {},
  mode: "agent",
  plan: undefined,
  isInEdit: false,
  codeBlockApplyStates: {
    states: [],
    curIndex: 0,
  },
  applyStatesBySession: {},
  lastSessionId: undefined,
  newestToolbarPreviewForInput: {},
  compactionLoading: {},
  workspaceDirectory: "",
  workspaceSwitchNotice: undefined,
  userNotice: undefined,
  userNotices: [],
  parseFeedback: undefined,
};

function pushNotice(
  state: SessionState,
  notice: DesktopNotice & { id: string },
) {
  state.userNotices ??= [];
  // Main sends an empty notice to drop a settled action card.
  if (!notice.message && !notice.title) {
    state.userNotices = state.userNotices.filter(
      (item) => item.id !== notice.id,
    );
    return;
  }
  const existing = notice.dedupeKey
    ? state.userNotices.find((item) => item.dedupeKey === notice.dedupeKey)
    : state.userNotices.find((item) => item.id === notice.id);
  if (existing) {
    // One card evolves (connecting, then connected or error): replace
    // every field so stale progress, actions or autoDismissMs from
    // the previous state cannot survive. Keep the original id so a
    // pending action reply still matches. Repeat count only grows
    // for a true repeat of the same card.
    const sameCard =
      existing.level === notice.level &&
      existing.title === notice.title &&
      existing.message === notice.message;
    const repeatCount = sameCard ? (existing.repeatCount ?? 1) + 1 : 1;
    const id = existing.id;
    for (const key of Object.keys(existing)) {
      delete (existing as unknown as Record<string, unknown>)[key];
    }
    Object.assign(existing, notice, { id, repeatCount });
    return;
  }
  state.userNotices.push(notice);
  // Bound the queue; action cards are never dropped for info spam.
  while (state.userNotices.length > 12) {
    const index = state.userNotices.findIndex(
      (item) => item.level === "info" || item.level === "success",
    );
    if (index < 0) break;
    state.userNotices.splice(index, 1);
  }
}

export const sessionSlice = createSlice({
  name: "session",
  initialState: () => ({
    ...INITIAL_SESSION_STATE,
    streamAborter: new AbortController(),
  }),
  reducers: {
    addPromptCompletionPair: (
      state,
      { payload }: PayloadAction<PromptLog[]>,
    ) => {
      if (!state.history.length) {
        return;
      }

      const lastMessage = state.history[state.history.length - 1];

      lastMessage.promptLogs = lastMessage.promptLogs
        ? lastMessage.promptLogs.concat(payload)
        : payload;

      // Inactive thinking for reasoning models when '</think>' tag is not received on request completion
      if (lastMessage.reasoning?.active) {
        lastMessage.reasoning.active = false;
        lastMessage.reasoning.endAt = Date.now();
      }
    },
    setActive: (state) => {
      state.isStreaming = true;
      state.interrupted = undefined;
      state.unknownOutcomes = undefined;
    },
    setQueuedFor: (
      state,
      { payload }: PayloadAction<SessionState["queuedFor"]>,
    ) => {
      state.queuedFor = payload;
    },
    setIsGatheringContext: (state, { payload }: PayloadAction<boolean>) => {
      const curMessage = state.history.at(-1);
      if (curMessage) {
        curMessage.isGatheringContext = payload;
      }
    },
    clearDanglingMessages: (state) => {
      // This is used during cancellation
      // After the last user or tool message, we can have thinking and or valid assitant message (content or generated tool calls) OR nothing.
      // The only thing allowed after the last assistant message that has either content or generated tool calls
      // is a user or tool message
      if (state.history.length < 2) {
        return;
      }

      const lastUserOrToolIdx = findLastIndex(
        state.history,
        (item) => item.message.role === "tool" || item.message.role === "user",
      );

      let validAssistantMessageIdx = -1;
      for (let i = state.history.length - 1; i > lastUserOrToolIdx; i--) {
        const message = state.history[i];
        const hasGeneratedMsg = message.toolCallStates?.some(
          (toolCallState) => toolCallState.status !== "generating",
        );
        if (message.message.content || hasGeneratedMsg) {
          validAssistantMessageIdx = i;
          // Cancel any tool calls that are dangling and generated
          if (message.toolCallStates) {
            message.toolCallStates.forEach((toolCallState) => {
              if (
                toolCallState.status === "generated" ||
                toolCallState.status === "generating"
              ) {
                toolCallState.status = "canceled";
              }
            });
          }
          break;
        }
      }

      if (validAssistantMessageIdx === -1) {
        const lastMsg = state.history[lastUserOrToolIdx];
        const lastRole = lastMsg.message.role as "user" | "tool";
        if (lastRole === "user") {
          state.mainEditorContentTrigger = lastMsg.editorState;
          state.history = state.history.slice(0, lastUserOrToolIdx);
        } else {
          state.history = state.history.slice(0, lastUserOrToolIdx + 1);
        }
      } else {
        state.history = state.history.slice(0, validAssistantMessageIdx + 1);
      }
    },
    // Trigger value picked up by editor with isMainInput to set its content
    setMainEditorContentTrigger: (
      state,
      action: PayloadAction<JSONContent | undefined>,
    ) => {
      state.mainEditorContentTrigger = action.payload;
    },
    setComposerDraft: (state, action: PayloadAction<JSONContent>) => {
      if (
        JSON.stringify(state.composerDraft) !== JSON.stringify(action.payload)
      ) {
        state.composerDraft = action.payload;
      }
    },
    updateFileSymbols: (state, action: PayloadAction<FileSymbolMap>) => {
      state.symbols = {
        ...state.symbols,
        ...action.payload,
      };
    },
    setContextItemsAtIndex: (
      state,
      {
        payload: { index, contextItems },
      }: PayloadAction<{
        index: number;
        contextItems: ChatHistoryItem["contextItems"];
      }>,
    ) => {
      if (state.history[index]) {
        state.history[index].contextItems = contextItems;
      }
    },
    submitEditorAndInitAtIndex: (
      state,
      {
        payload,
      }: PayloadAction<{
        index: number;
        editorState: JSONContent;
      }>,
    ) => {
      const { index, editorState } = payload;
      state.parseFeedback = undefined;

      if (state.interrupted) {
        state.interrupted = undefined;
        state.unknownOutcomes = undefined;
        for (const call of state.history.flatMap(
          (item) => item.toolCallStates ?? [],
        )) {
          if (call.status === "calling") call.status = "canceled";
        }
      }

      if (state.history.length && index < state.history.length) {
        // Resubmission - update input message, truncate history after resubmit with new empty response message
        if (index % 2 === 1) {
          console.warn(
            "Corrupted history: resubmitting at odd index, shouldn't happen",
          );
        }
        const historyItem = state.history[index];

        historyItem.message.content = ""; // IMPORTANT - this is quickly updated by resolveEditorContent based on editor state prior to streaming
        historyItem.editorState = payload.editorState;
        historyItem.contextItems = [];
        historyItem.mode = state.mode === "plan" ? "plan" : undefined;

        state.history = state.history.slice(0, index + 1).concat({
          message: {
            id: uuidv4(),
            role: "assistant",
            content: "", // IMPORTANT - this is subsequently updated by response streaming
          },
          contextItems: [],
        });
      } else {
        // New input/response messages
        state.history = state.history.concat([
          {
            message: {
              id: uuidv4(),
              role: "user",
              content: "", // IMPORTANT - this is quickly updated by resolveEditorContent based on editor state prior to streaming
            },
            contextItems: [],
            editorState,
            ...(state.mode === "plan" && { mode: state.mode }),
          },
          {
            message: {
              id: uuidv4(),
              role: "assistant",
              content: "", // IMPORTANT - this is subsequently updated by response streaming
            },
            contextItems: [],
          },
        ]);
      }

      state.isStreaming = true;
    },
    truncateHistoryToMessage: (
      state,
      {
        payload,
      }: PayloadAction<{
        index: number;
      }>,
    ) => {
      const { index } = payload;

      if (state.history.length && index < state.history.length) {
        state.codeBlockApplyStates.curIndex = 0;
        state.history = state.history.slice(0, index + 1).concat({
          message: {
            id: uuidv4(),
            role: "assistant",
            content: "", // IMPORTANT - this is subsequently updated by response streaming
          },
          contextItems: [],
        });
        state.inlineErrorMessage = undefined;
        state.isPruned = false;
        state.contextPercentage = undefined;
        state.contextBreakdown = undefined;
      }
    },
    deleteMessage: (state, { payload }: PayloadAction<number>) => {
      if (!state.history[payload]) {
        return;
      }
      let start = payload;
      while (start > 0 && state.history[start].message.role !== "user") {
        start--;
      }
      let end = payload + 1;
      while (
        end < state.history.length &&
        state.history[end].message.role !== "user"
      ) {
        end++;
      }
      state.history.splice(start, end - start);
      state.inlineErrorMessage = undefined;
      state.isPruned = false;
      state.contextPercentage = undefined;
      state.contextBreakdown = undefined;
    },
    deleteCompaction: (state, action: PayloadAction<number>) => {
      // Removes the conversation summary from the specified message
      const historyItem = state.history[action.payload];
      if (historyItem?.conversationSummary) {
        state.history[action.payload] = {
          ...historyItem,
          conversationSummary: undefined,
          compaction: undefined,
        };
        // Reverted history invalidates the last compiled breakdown;
        // otherwise X-Ray/auto-compact use pre-revert numbers.
        state.isPruned = false;
        state.contextPercentage = undefined;
        state.contextBreakdown = undefined;
      }
    },
    updateHistoryItemAtIndex: (
      state,
      {
        payload,
      }: PayloadAction<{
        index: number;
        updates: Partial<ChatHistoryItemWithMessageId>;
      }>,
    ) => {
      const { index, updates } = payload;
      if (index !== 0 && !state.history[index]) {
        console.error(
          `attempting to update history item at nonexistent index ${index}`,
          updates,
        );
        return;
      }
      state.history[index] = {
        ...state.history[index],
        ...updates,
      };
    },
    setAppliedRulesAtIndex: (
      state,
      {
        payload,
      }: PayloadAction<{
        index: number;
        appliedRules: RuleMetadata[];
      }>,
    ) => {
      if (state.history[payload.index]) {
        state.history[payload.index].appliedRules = payload.appliedRules;
      }
    },
    setInactive: (state) => {
      const curMessage = state.history.at(-1);

      if (curMessage) {
        curMessage.isGatheringContext = false;
      }

      state.isStreaming = false;
      state.queuedFor = undefined;
      state.interrupted = undefined;
      state.unknownOutcomes = undefined;
    },
    abortStream: (state) => {
      state.streamAborter.abort();
      state.streamAborter = new AbortController();
    },
    streamUpdate: (state, action: PayloadAction<ChatMessage[]>) => {
      if (state.history.length) {
        for (const message of action.payload) {
          let lastItem = state.history[state.history.length - 1];
          let lastMessage = lastItem.message;

          if (message.role === "thinking" && message.redactedThinking) {
            state.history.push({
              message: {
                role: "thinking",
                content: "internal reasoning is hidden due to safety reasons",
                redactedThinking: message.redactedThinking,
                id: uuidv4(),
              },
              contextItems: [],
            });
            continue;
          }

          const messageContent = message.content
            ? renderChatMessage(message)
            : "";

          // OpenAI-compatible models in agent mode sometimes send
          // all of their data in one message, so we handle that case early.
          if (messageContent && message.role !== "tool") {
            const thinkMatches = messageContent.match(
              /<think>([\s\S]*)<\/think>([\s\S]*)/,
            );
            if (thinkMatches) {
              // The order that they seem to consistently use is:
              //
              // <think>Thinking text</think>
              // Text to show to the user

              lastItem.reasoning = {
                text: thinkMatches[1].trim(),
                startAt: Date.now(),
                endAt: Date.now(),
                active: false,
              };

              // This is the chat message that we should show to the user.
              // We always need to push this even if it is empty,
              // because we cannot attach tool calls to a Thinking message.
              // That would break `messageHasToolCallId`.
              state.history.push({
                message: {
                  role: "assistant",
                  content: thinkMatches[2].trim(),
                  id: uuidv4(),
                },
                contextItems: [],
              });
              lastItem = state.history[state.history.length - 1];
              lastMessage = lastItem.message;

              handleToolCallsInMessage(message, lastItem);

              return;
            }
          }

          // The remainder of this function handles streaming messages
          if (
            lastMessage.role !== message.role ||
            message.role === "tool" // Tool messages should always create new messages
          ) {
            // Create a new message
            const historyItem: ChatHistoryItemWithMessageId = {
              message: {
                ...message,
                content: "", // Start with empty content, let accumulation logic handle it
                id: uuidv4(),
              },
              contextItems: [],
            };
            state.history.push(historyItem);
            lastItem = state.history[state.history.length - 1];
            lastMessage = lastItem.message;
          }

          // Add to the existing message
          if (messageContent) {
            if (messageContent.includes("<think>") && message.role !== "tool") {
              lastItem.reasoning = {
                startAt: Date.now(),
                active: true,
                text: messageContent.replace("<think>", "").trim(),
              };
            } else if (
              lastItem.reasoning?.active &&
              messageContent.includes("</think>")
            ) {
              const [reasoningEnd, answerStart] =
                messageContent.split("</think>");
              lastItem.reasoning.text += reasoningEnd.trimEnd();
              lastItem.reasoning.active = false;
              lastItem.reasoning.endAt = Date.now();
              lastMessage.content += answerStart.trimStart();
            } else if (lastItem.reasoning?.active) {
              if (
                lastItem.reasoning.text.length > 0 ||
                messageContent.trim().length > 0
              ) {
                lastItem.reasoning.text += messageContent;
              }
            } else {
              // Note this only works because new message above
              // was already rendered from parts to string
              if (
                lastMessage.content.length > 0 ||
                messageContent.trim().length > 0
              ) {
                lastMessage.content += messageContent;
              }
            }
          } else if (message.role === "thinking" && message.signature) {
            if (lastMessage.role === "thinking") {
              lastMessage.signature = message.signature;
            }
          } else if (
            message.role === "assistant" &&
            message.toolCalls?.length &&
            lastMessage.role === "assistant"
          ) {
            handleStreamingToolCallUpdates(message, lastItem);
          }

          // Attach Responses API output item id to the current assistant message if present
          // fromResponsesChunk sets message.metadata.responsesOutputItemId when it sees output_item.added for messages
          if (
            message.role === "assistant" &&
            lastMessage.role === "assistant" &&
            message.metadata?.responsesOutputItemId
          ) {
            lastMessage.metadata = lastMessage.metadata || {};
            // Accumulate fc_ IDs for parallel tool calls (OpenAI Responses API)
            if (!lastMessage.metadata.responsesOutputItemIds) {
              lastMessage.metadata.responsesOutputItemIds = [];
            }
            (lastMessage.metadata.responsesOutputItemIds as string[]).push(
              message.metadata.responsesOutputItemId as string,
            );
            // Also keep singular for backwards compatibility
            lastMessage.metadata.responsesOutputItemId = message.metadata
              .responsesOutputItemId as string;
          }

          if (
            message.role === "thinking" &&
            message.reasoning_details &&
            lastMessage.role === "thinking"
          ) {
            lastMessage.reasoning_details = mergeReasoningDetails(
              lastMessage.reasoning_details,
              message.reasoning_details,
            );
          }
        }
      }
    },
    newSession: (state, { payload }: PayloadAction<Session | undefined>) => {
      const previousSessionId = state.id;
      if (
        payload?.sessionId !== previousSessionId ||
        state.history.length === 0
      ) {
        state.interrupted = payload?.running;
        state.unknownOutcomes = undefined;
      }
      const nextSessionId = payload?.sessionId ?? uuidv4();

      // Keep unfinished/reviewable editor diffs with their owning chat tab.
      // This cache is intentionally runtime-only; stale editor decorations
      // must never be restored after VS Code or the extension host restarts.
      state.applyStatesBySession[previousSessionId] =
        state.codeBlockApplyStates.states;
      state.codeBlockApplyStates = {
        states: state.applyStatesBySession[nextSessionId] ?? [],
        curIndex: 0,
      };
      delete state.applyStatesBySession[nextSessionId];

      state.lastSessionId = state.id;

      state.streamAborter.abort();
      state.streamAborter = new AbortController();

      state.isStreaming = false;
      state.symbols = {};
      state.composerDraft = payload?.composerState ?? {
        type: "doc",
        content: [{ type: "paragraph" }],
      };
      // Restore or clear the single TipTap editor whenever the active session changes.
      state.mainEditorContentTrigger = state.composerDraft;
      state.isInEdit = false;
      state.newestToolbarPreviewForInput = {};
      state.compactionLoading = {};

      state.inlineErrorMessage = undefined;
      state.workspaceSwitchNotice = undefined;
      // The session keeps the workspace it was recorded under. A brand-new
      // session belongs to the currently open workspace.
      state.workspaceDirectory =
        payload?.workspaceDirectory || window.workspacePaths?.[0] || "";
      state.isPruned = false;
      state.contextPercentage = undefined;
      state.contextBreakdown = undefined;
      state.mode = payload?.mode ?? "agent";
      state.plan = payload?.plan;
      state.workspaceState = payload?.workspaceState;
      state.runModelKey = undefined;
      state.queuedFor = undefined;
      state.runFailed = undefined;

      if (payload) {
        state.history = payload.history as any;
        state.title = payload.title;
        state.id = payload.sessionId;
      } else {
        state.history = [];
        state.title = NEW_SESSION_TITLE;
        state.id = nextSessionId;
      }
    },
    setRunModelKey: (state, { payload }: PayloadAction<string>) => {
      state.runModelKey = payload;
    },
    updateSessionTitle: (state, { payload }: PayloadAction<string>) => {
      state.title = payload;
    },
    setIsSessionMetadataLoading: (
      state,
      { payload }: PayloadAction<boolean>,
    ) => {
      state.isSessionMetadataLoading = payload;
    },
    setAllSessionMetadata: (
      state,
      { payload }: PayloadAction<BaseSessionMetadata[]>,
    ) => {
      state.allSessionMetadata = payload;
    },
    //////////////////////////////////////////////////////////////////////////////////
    // These are for optimistic session metadata updates, especially for History page
    addSessionMetadata: (
      state,
      { payload }: PayloadAction<BaseSessionMetadata>,
    ) => {
      state.allSessionMetadata = [...state.allSessionMetadata, payload];
    },
    updateSessionMetadata: (
      state,
      {
        payload,
      }: PayloadAction<
        {
          sessionId: string;
        } & Partial<BaseSessionMetadata>
      >,
    ) => {
      state.allSessionMetadata = state.allSessionMetadata.map((session) =>
        session.sessionId === payload.sessionId
          ? {
              ...session,
              ...payload,
            }
          : session,
      );
      if (payload.title && payload.sessionId === state.id) {
        state.title = payload.title;
      }
    },
    deleteSessionMetadata: (state, { payload }: PayloadAction<string>) => {
      // Note, should not be allowed to delete current session from chat session
      state.allSessionMetadata = state.allSessionMetadata.filter(
        (session) => session.sessionId !== payload,
      );
    },
    //////////////////////////////////////////////////////////////////////////////////
    addHighlightedCode: (
      state,
      {
        payload,
      }: PayloadAction<{ rangeInFileWithContents: any; edit: boolean }>,
    ) => {
      let contextItems =
        state.history[state.history.length - 1].contextItems ?? [];

      contextItems = contextItems.map((item) => {
        return { ...item, editing: false };
      });

      const { relativePathOrBasename } = findUriInDirs(
        payload.rangeInFileWithContents.filepath,
        window.workspacePaths ?? [],
      );
      const fileName = getUriPathBasename(
        payload.rangeInFileWithContents.filepath,
      );

      const lineNums = `(${
        payload.rangeInFileWithContents.range.start.line + 1
      }-${payload.rangeInFileWithContents.range.end.line + 1})`;

      contextItems.push({
        name: `${fileName} ${lineNums}`,
        description: relativePathOrBasename,
        id: {
          providerTitle: "code",
          itemId: uuidv4(),
        },
        content: payload.rangeInFileWithContents.contents,
        editing: true,
        editable: true,
        uri: {
          type: "file",
          value: payload.rangeInFileWithContents.filepath,
        },
      });

      state.history[state.history.length - 1].contextItems = contextItems;
    },
    updateApplyState: (state, { payload }: PayloadAction<ApplyState>) => {
      const matches = (item: ApplyState) =>
        item.txId && payload.txId
          ? item.txId === payload.txId
          : item.streamId === payload.streamId;
      const current = state.codeBlockApplyStates.states;
      let states = current;
      if (payload.sessionId && payload.sessionId !== state.id) {
        states = state.applyStatesBySession[payload.sessionId] ??= [];
      } else if (!payload.sessionId && !current.some(matches)) {
        states =
          Object.values(state.applyStatesBySession).find((items) =>
            items.some(matches),
          ) ?? current;
      }
      const applyState = states.find(matches);

      if (!applyState) {
        states.push(payload);
      } else {
        applyState.sessionId = payload.sessionId ?? applyState.sessionId;
        applyState.status = payload.status ?? applyState.status;
        applyState.numDiffs = payload.numDiffs ?? applyState.numDiffs;
        applyState.filepath = payload.filepath ?? applyState.filepath;
        applyState.fileContent = payload.fileContent ?? applyState.fileContent;
        applyState.originalFileContent =
          payload.originalFileContent ?? applyState.originalFileContent;
        applyState.toolCallId = payload.toolCallId ?? applyState.toolCallId;
        applyState.txId = payload.txId ?? applyState.txId;
        applyState.workspaceId = payload.workspaceId ?? applyState.workspaceId;
        applyState.engineGeneration =
          payload.engineGeneration ?? applyState.engineGeneration;
        applyState.txStatus = payload.txStatus ?? applyState.txStatus;
        applyState.txOutcome = payload.txOutcome ?? applyState.txOutcome;
        applyState.kind = payload.kind ?? applyState.kind;
        applyState.restored = payload.restored ?? applyState.restored;
      }

      if (payload.status === "done" && states === current) {
        state.codeBlockApplyStates.curIndex++;
      }
    },
    resetNextCodeBlockToApplyIndex: (state) => {
      state.codeBlockApplyStates.curIndex = 0;
    },

    // TOOL CALL STATE
    setToolGenerated: (
      state,
      action: PayloadAction<{
        toolCallId: string;
        tools: Tool[];
      }>,
    ) => {
      const toolCallState = findToolCallById(
        state.history,
        action.payload.toolCallId,
      );

      if (toolCallState) {
        toolCallState.status = "generated";

        const tool = action.payload.tools.find(
          (t) => t.function.name === toolCallState.toolCall.function.name,
        );
        if (tool) {
          toolCallState.tool = tool;
        }
      }
    },
    repairToolCall: (
      state,
      action: PayloadAction<{ toolCallState: ToolCallState }>,
    ) => {
      const repaired = action.payload.toolCallState;
      const toolCallState = findToolCallById(
        state.history,
        repaired.toolCallId,
      );
      if (toolCallState) {
        toolCallState.toolCall = repaired.toolCall;
        toolCallState.parsedArgs = repaired.parsedArgs;
        toolCallState.processedArgs = repaired.processedArgs;
        toolCallState.tool = repaired.tool;
        toolCallState.repairNote = repaired.repairNote;
      }
      for (const item of state.history) {
        const messageCall = (item.message as any).toolCalls?.find(
          (call: any) => call.id === repaired.toolCallId,
        );
        if (messageCall) {
          messageCall.function = repaired.toolCall.function;
        }
      }
    },
    updateToolCallOutput: (
      state,
      action: PayloadAction<{
        toolCallId: string;
        contextItems: ContextItem[];
        mcpUiState?: McpUiState;
      }>,
    ) => {
      // Update tool call state and corresponding tool output message
      const toolCallState = findToolCallById(
        state.history,
        action.payload.toolCallId,
      );
      if (toolCallState) {
        toolCallState.output = action.payload.contextItems;
        toolCallState.mcpUiState = action.payload.mcpUiState;
      }
      const toolItem = findChatHistoryItemByToolCallId(
        state.history,
        action.payload.toolCallId,
      );
      if (toolItem) {
        toolItem.message.content = renderContextItemsForModel(
          action.payload.contextItems,
        );
        toolItem.contextItems = action.payload.contextItems.map((item) =>
          toolCallCtxItemToCtxItemWithId(item, action.payload.toolCallId),
        );
      }
    },
    setInternalToolCallOptions: (
      state,
      action: PayloadAction<{
        toolCallId: string;
        options: InternalToolCallOptions;
      }>,
    ) => {
      const toolCallState = findToolCallById(
        state.history,
        action.payload.toolCallId,
      );
      if (toolCallState) {
        toolCallState.internalOptions = action.payload.options;
      }
    },
    setProcessedToolCallArgs: (
      state,
      action: PayloadAction<{
        toolCallId: string;
        newArgs: Record<string, any>;
      }>,
    ) => {
      const toolCallState = findToolCallById(
        state.history,
        action.payload.toolCallId,
      );
      if (toolCallState) {
        toolCallState.processedArgs = action.payload.newArgs;
      }
    },
    cancelToolCall: (
      state,
      action: PayloadAction<{
        toolCallId: string;
      }>,
    ) => {
      const toolCallState = findToolCallById(
        state.history,
        action.payload.toolCallId,
      );
      if (toolCallState) {
        toolCallState.status = "canceled";
        delete toolCallState.awaitingApproval;
        toolCallState.endedAt = Date.now();
      }
    },
    errorToolCall: (
      state,
      action: PayloadAction<{
        toolCallId: string;
        output?: ContextItem[]; // optional for convenience
      }>,
    ) => {
      const toolCallState = findToolCallById(
        state.history,
        action.payload.toolCallId,
      );
      if (toolCallState && toolCallState.status !== "canceled") {
        toolCallState.status = "errored";
        delete toolCallState.awaitingApproval;
        toolCallState.endedAt = Date.now();
        if (action.payload.output) {
          toolCallState.output = action.payload.output;
        }
      }
    },
    acceptToolCall: (
      state,
      action: PayloadAction<{
        toolCallId: string;
      }>,
    ) => {
      const toolCallState = findToolCallById(
        state.history,
        action.payload.toolCallId,
      );
      if (toolCallState && toolCallState.status !== "canceled") {
        toolCallState.status = "done";
        delete toolCallState.awaitingApproval;
        toolCallState.endedAt = Date.now();
      }
    },
    setToolCallCalling: (
      state,
      action: PayloadAction<{
        toolCallId: string;
      }>,
    ) => {
      const toolCallState = findToolCallById(
        state.history,
        action.payload.toolCallId,
      );
      if (toolCallState && toolCallState.status !== "canceled") {
        toolCallState.status = "calling";
        delete toolCallState.awaitingApproval;
        toolCallState.startedAt = Date.now();
      }
    },
    setToolCallSessionRecoveryApproved: (
      state,
      action: PayloadAction<{
        toolCallId: string;
        approved: boolean;
        binding?: string;
      }>,
    ) => {
      const toolCallState = findToolCallById(
        state.history,
        action.payload.toolCallId,
      );
      if (toolCallState) {
        toolCallState.mcpSessionRecoveryApproved = action.payload.approved;
        toolCallState.mcpSessionRecoveryApprovalBinding =
          action.payload.binding;
      }
    },
    setToolCallAwaitingApproval: (
      state,
      action: PayloadAction<{
        toolCallId: string;
        awaitingApproval: boolean;
      }>,
    ) => {
      const toolCallState = findToolCallById(
        state.history,
        action.payload.toolCallId,
      );
      if (toolCallState) {
        toolCallState.awaitingApproval = action.payload.awaitingApproval;
      }
    },
    setMode: (state, action: PayloadAction<MessageModes>) => {
      state.mode = action.payload;
    },
    beginPlanAssessment: (state, action: PayloadAction<{ turnId: string }>) => {
      state.planAssessment = {
        turnId: action.payload.turnId,
        status: "assessing",
      };
    },
    offerPlanAssessment: (
      state,
      action: PayloadAction<{
        turnId: string;
        rationale: string;
        estimatedSteps: number;
        subtaskOutline: string[];
      }>,
    ) => {
      if (state.planAssessment?.turnId !== action.payload.turnId) return;
      if (state.planAssessment.status !== "assessing") return;
      state.planAssessment = { ...action.payload, status: "offered" };
    },
    routePlanAssessment: (
      state,
      action: PayloadAction<{ turnId: string; decision: "plan" | "agent" }>,
    ) => {
      if (state.planAssessment?.turnId !== action.payload.turnId) return;
      if (state.planAssessment.status === "routed") return;
      state.planAssessment = {
        ...state.planAssessment,
        status: "routed",
        decision: action.payload.decision,
      };
    },
    clearPlanAssessment: (state, action: PayloadAction<{ turnId: string }>) => {
      if (state.planAssessment?.turnId === action.payload.turnId) {
        state.planAssessment = undefined;
      }
    },
    setPlan: (state, action: PayloadAction<PlanDocument | undefined>) => {
      state.plan = action.payload;
    },
    clearPlan: (state) => {
      state.plan = undefined;
    },
    setIsInEdit: (state, action: PayloadAction<boolean>) => {
      state.isInEdit = action.payload;
    },
    setHasReasoningEnabled: (state, action: PayloadAction<boolean>) => {
      state.hasReasoningEnabled = action.payload;
    },
    setNewestToolbarPreviewForInput: (
      state,
      {
        payload,
      }: PayloadAction<{
        inputId: string;
        contextItemId: string;
      }>,
    ) => {
      state.newestToolbarPreviewForInput[payload.inputId] =
        payload.contextItemId;
    },
    setCompactionLoading: (
      state,
      action: PayloadAction<{ index: number; loading: boolean }>,
    ) => {
      const { index, loading } = action.payload;
      if (loading) {
        state.compactionLoading[index] = true;
      } else {
        delete state.compactionLoading[index];
      }
    },
    setInlineErrorMessage: (
      state,
      action: PayloadAction<SessionState["inlineErrorMessage"]>,
    ) => {
      state.inlineErrorMessage = action.payload;
    },
    setWorkspaceSwitchNotice: (
      state,
      action: PayloadAction<SessionState["workspaceSwitchNotice"]>,
    ) => {
      state.workspaceSwitchNotice = action.payload;
    },
    setWorkspaceState: (state, { payload }: PayloadAction<string>) => {
      state.workspaceState = payload;
    },
    setUnknownOutcomes: (state, { payload }: PayloadAction<string[]>) => {
      state.unknownOutcomes = payload;
    },
    resumeInterruptedRun: (state, { payload }: PayloadAction<string>) => {
      state.interrupted = undefined;
      state.unknownOutcomes = undefined;
      state.runModelKey = payload;
      const lastKept = findLastIndex(
        state.history,
        (item) =>
          item.message.role === "user" ||
          item.message.role === "tool" ||
          !!item.toolCallStates?.some((call) => call.status !== "generating"),
      );
      state.history = state.history.slice(0, lastKept + 1);
    },
    failRun: (state, { payload }: PayloadAction<string>) => {
      state.runFailed = true;
      // One gentle error card only, no duplicate singular notice.
      pushNotice(state, {
        id: uuidv4(),
        level: "error",
        message: payload,
        dedupeKey: `fail-run:${payload}`,
      });
    },
    setUserNotice: (
      state,
      action: PayloadAction<SessionState["userNotice"]>,
    ) => {
      state.userNotice = action.payload;
      // Plan cards render in flow from the singular notice. Every
      // other notice goes to the gentle stack, which is the only
      // surface that renders it, so nothing shows twice.
      if (action.payload && !action.payload.kind) {
        pushNotice(state, {
          id: action.payload.id ?? uuidv4(),
          level: action.payload.level ?? "info",
          title: action.payload.title,
          message: action.payload.message,
          details: action.payload.details,
          dedupeKey: `user-notice:${action.payload.message}`,
        });
      }
    },
    pushUserNotice: (state, action: PayloadAction<DesktopNotice>) => {
      pushNotice(state, {
        ...action.payload,
        id: action.payload.id ?? uuidv4(),
      });
    },
    dismissUserNotice: (state, action: PayloadAction<string>) => {
      state.userNotices = (state.userNotices ?? []).filter(
        (notice) => notice.id !== action.payload,
      );
    },
    dismissUserNoticeByDedupeKey: (state, action: PayloadAction<string>) => {
      state.userNotices = (state.userNotices ?? []).filter(
        (notice) => notice.dedupeKey !== action.payload,
      );
    },
    recordParseFeedback: (state, action: PayloadAction<string>) => {
      const current = state.parseFeedback ?? { count: 0, fingerprints: [] };
      state.parseFeedback = {
        count: current.count + 1,
        fingerprints: [...current.fingerprints, action.payload],
      };
    },
    setIsPruned: (state, action: PayloadAction<boolean>) => {
      state.isPruned = action.payload;
    },
    setContextPercentage: (state, action: PayloadAction<number>) => {
      state.contextPercentage = action.payload;
    },
    setContextBreakdown: (
      state,
      action: PayloadAction<ContextTokenBreakdown | undefined>,
    ) => {
      state.contextBreakdown = action.payload;
      const question = state.history.findLast(
        (item) => item.message.role === "user",
      );
      if (question) question.recalledMemory = action.payload?.recalledMemory;
    },
  },
  selectors: {
    selectIsGatheringContext: (state) => {
      const curHistoryItem = state.history.at(-1);
      return curHistoryItem?.isGatheringContext || false;
    },
  },
  extraReducers: (builder) => {
    builder.addCase(streamResponseThunk.pending, (state) => {
      state.runModelKey = undefined;
      state.runFailed = undefined;
    });
  },
});

export const selectApplyStateByStreamId = createSelector(
  [
    (state: RootState) => state.session.codeBlockApplyStates.states,
    (_state: RootState, streamId?: string) => streamId,
  ],
  (states, streamId) => {
    return states.find((state) => state.streamId === streamId);
  },
);

export const selectApplyStateByToolCallId = createSelector(
  [
    (state: RootState) => state.session.codeBlockApplyStates.states,
    (_state: RootState, toolCallId?: string) => toolCallId,
  ],
  (states, toolCallId) => {
    if (toolCallId) {
      return states.find((state) => state.toolCallId === toolCallId);
    }
  },
);

export const {
  updateFileSymbols,
  setContextItemsAtIndex,
  setAppliedRulesAtIndex,
  setInactive,
  streamUpdate,
  newSession,
  setRunModelKey,
  updateSessionTitle,
  addHighlightedCode,
  addPromptCompletionPair,
  setActive,
  setQueuedFor,
  submitEditorAndInitAtIndex,
  truncateHistoryToMessage,
  updateHistoryItemAtIndex,
  clearDanglingMessages,
  setMainEditorContentTrigger,
  setComposerDraft,
  deleteMessage,
  deleteCompaction,
  setIsGatheringContext,
  resetNextCodeBlockToApplyIndex,
  updateApplyState,
  abortStream,
  setToolCallCalling,
  setToolCallSessionRecoveryApproved,
  setToolCallAwaitingApproval,
  cancelToolCall,
  errorToolCall,
  acceptToolCall,
  setToolGenerated,
  repairToolCall,
  updateToolCallOutput,
  setProcessedToolCallArgs,
  setInternalToolCallOptions,
  setMode,
  beginPlanAssessment,
  offerPlanAssessment,
  routePlanAssessment,
  clearPlanAssessment,
  setPlan,
  clearPlan,
  setIsSessionMetadataLoading,
  setAllSessionMetadata,
  addSessionMetadata,
  updateSessionMetadata,
  deleteSessionMetadata,
  setNewestToolbarPreviewForInput,
  setIsInEdit,
  setHasReasoningEnabled,
  setInlineErrorMessage,
  setWorkspaceSwitchNotice,
  failRun,
  setUnknownOutcomes,
  setWorkspaceState,
  resumeInterruptedRun,
  setUserNotice,
  pushUserNotice,
  dismissUserNotice,
  recordParseFeedback,
  dismissUserNoticeByDedupeKey,
  setIsPruned,
  setContextPercentage,
  setContextBreakdown,
  setCompactionLoading,
} = sessionSlice.actions;

export const { selectIsGatheringContext } = sessionSlice.selectors;

export default sessionSlice.reducer;
