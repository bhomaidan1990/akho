import { createAsyncThunk, unwrapResult } from "@reduxjs/toolkit";
import {
  ChatHistoryItem,
  ContextItem,
  McpUiState,
  Tool,
  ToolCallState,
} from "@continuedev/shared";
import {
  BuiltInToolNames,
  CLIENT_TOOLS_IMPLS,
} from "@continuedev/shared/tools/builtIn";
import {
  ContinueError,
  ContinueErrorReason,
} from "@continuedev/shared/util/errors";

import { callClientTool } from "../../util/clientTools/callClientTool";
import {
  budgetClientToolOutput,
  budgetModelViewText,
  CLIENT_TOOL_ERROR_CHAR_CAP,
  CLIENT_TOOL_RESULT_CHAR_CAP,
} from "../../util/toolOutputBudget";

export {
  budgetClientToolOutput,
  budgetModelViewText,
  CLIENT_TOOL_ERROR_CHAR_CAP,
  CLIENT_TOOL_RESULT_CHAR_CAP,
};
import { getTerminalCommand, isEditTool } from "../../util/toolCallState";
import {
  selectApplyStateByToolCallId,
  selectCurrentToolCalls,
  selectToolCallById,
} from "../selectors/selectToolCalls";
import { selectSelectedChatModel } from "../slices/configSlice";
import {
  acceptToolCall,
  errorToolCall,
  setInactive,
  setToolCallCalling,
  failRun,
  setUserNotice,
  updateToolCallOutput,
} from "../slices/sessionSlice";
import { pinnedThunk } from "../sessionScope";
import { RootState, ThunkApiType } from "../store";
import { changesWorkspace, waitForWorkspace } from "../workspaceEdits";
import { logToolUsage } from "../util";
import { autosaveCurrentSession } from "./session";
import { streamResponseAfterToolCall } from "./streamResponseAfterToolCall";

export const REPEATED_CALL_LIMIT = 3;

/** Cap on previous-result content returned for a duplicate call, so a
 * verbose earlier result cannot evict the task context twice. */
export const DUPLICATE_RESULT_CHAR_CAP = 12_000;

function canonicalJson(value: unknown, seen = new Set<object>()): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (seen.has(value)) {
    return JSON.stringify("[circular]");
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value
        .map((item) => canonicalJson(item === undefined ? null : item, seen))
        .join(",")}]`;
    }
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries
      .map(
        ([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item, seen)}`,
      )
      .join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

/** The call_mcp_tool wrapper accepts stringified or double-wrapped
 * arguments and repairs them before execution, so identity must apply
 * the same normalization or the same executed call looks different.
 * Deliberate strictness: only a single-key double wrap unwraps. When
 * sibling keys sit beside the nested "arguments" object, execution
 * repair drops them, but identity keeps them, so calls the model wrote
 * differently never compare identical. That is stricter than execution
 * and can only cost a re-execution, never a wrong previous result. */
function normalizeMcpArguments(value: unknown): unknown {
  let current = value;
  for (let depth = 0; depth < 3; depth++) {
    if (typeof current === "string") {
      try {
        current = JSON.parse(current);
        continue;
      } catch {
        return current;
      }
    }
    if (
      current !== null &&
      typeof current === "object" &&
      !Array.isArray(current) &&
      "arguments" in current &&
      (current as Record<string, unknown>).arguments !== undefined &&
      Object.keys(current as Record<string, unknown>).length === 1
    ) {
      current = (current as Record<string, unknown>).arguments;
      continue;
    }
    return current;
  }
  return current;
}

/**
 * Canonical identity of a tool call: tool name, MCP server identity
 * where present, and arguments with object keys sorted recursively.
 * Array order stays significant. Key order in the model output must
 * not defeat duplicate detection.
 */
export function canonicalToolCallKey(state: ToolCallState): string {
  const name = state.toolCall.function.name;
  const args = state.parsedArgs ?? state.processedArgs ?? {};
  if (
    name === BuiltInToolNames.CallMcpTool &&
    args &&
    typeof args === "object"
  ) {
    const wrapper = args as Record<string, unknown>;
    return [
      name,
      String(wrapper.server_id ?? ""),
      String(wrapper.tool_name ?? ""),
      canonicalJson(normalizeMcpArguments(wrapper.arguments ?? {})),
    ].join("\n");
  }
  return [name, state.tool?.uri ?? "", canonicalJson(args)].join("\n");
}

/**
 * A call is proven read-only only when the resolved tool definition
 * says so. The call_mcp_tool wrapper is marked readonly for plan-mode
 * routing, but its target may have arbitrary side effects, so the
 * wrapper alone proves nothing: the target tool on the named server
 * must itself be readonly. Unknown or ambiguous tools are not proven
 * and always execute through the normal approval path.
 */
export function isProvenReadonlyCall(
  state: ToolCallState,
  tools: readonly Pick<Tool, "function" | "readonly" | "uri">[],
): boolean {
  const name = state.toolCall.function.name;
  if (name === BuiltInToolNames.ReadImage) {
    return false;
  }
  if (name === BuiltInToolNames.CallMcpTool) {
    const args = (state.parsedArgs ?? {}) as Record<string, unknown>;
    if (
      typeof args.server_id !== "string" ||
      typeof args.tool_name !== "string"
    ) {
      return false;
    }
    const targetUri = `mcp://${encodeURIComponent(args.server_id)}/${encodeURIComponent(args.tool_name)}`;
    return tools.some(
      (tool) => tool.uri === targetUri && tool.readonly === true,
    );
  }
  if (state.tool?.uri?.startsWith("mcp://")) {
    return tools.some(
      (tool) => tool.uri === state.tool?.uri && tool.readonly === true,
    );
  }
  const matches = tools.filter((tool) => tool.function.name === name);
  return matches.length === 1 && matches[0].readonly === true;
}

/**
 * Read-only tools that still mutate shared session state, spawn work,
 * or activate other tools. Their readonly flag is for approval and
 * plan-mode routing, not proof that concurrent execution is safe, so
 * they run as sequential barriers. Browser tools share one tab state
 * (scrolling is even flagged readonly), so they are barriers too.
 * Everything not proven read-only is a barrier by default.
 */
const STATEFUL_READONLY_TOOLS: ReadonlySet<string> = new Set([
  BuiltInToolNames.CreatePlan,
  BuiltInToolNames.UpdatePlan,
  BuiltInToolNames.LoadTools,
  BuiltInToolNames.SearchMcpTools,
  BuiltInToolNames.DelegateResearch,
]);

export function isParallelSafeReadonlyCall(
  state: ToolCallState,
  tools: readonly Pick<Tool, "function" | "readonly" | "uri">[],
): boolean {
  const name = state.toolCall.function.name;
  if (STATEFUL_READONLY_TOOLS.has(name) || name.startsWith("browser_")) {
    return false;
  }
  return isProvenReadonlyCall(state, tools);
}

export interface UnchangedRepeat {
  repeats: number;
  previous: ToolCallState | undefined;
}

/**
 * Identical proven read-only calls already completed in the current
 * turn, with nothing that may change state since. Any intervening
 * call that is not proven read-only and has run, failed, or is still
 * running resets the window: a failed side effect may have been
 * partially applied, so an earlier read result may be stale.
 */
export function findUnchangedRepeat(
  history: ChatHistoryItem[],
  call: ToolCallState,
  isReadonly: (state: ToolCallState) => boolean,
): UnchangedRepeat {
  const key = canonicalToolCallKey(call);
  const turn = history.slice(
    history.findLastIndex((item) => item.message.role === "user") + 1,
  );
  let repeats = 0;
  let previous: ToolCallState | undefined = undefined;
  for (const earlier of turn.flatMap((item) => item.toolCallStates ?? [])) {
    if (earlier.toolCallId === call.toolCallId) {
      continue;
    }
    if (!isReadonly(earlier)) {
      if (
        earlier.status === "done" ||
        earlier.status === "errored" ||
        earlier.status === "calling"
      ) {
        repeats = 0;
        previous = undefined;
      }
    } else if (
      earlier.status === "done" &&
      canonicalToolCallKey(earlier) === key
    ) {
      repeats++;
      if (earlier.output?.length) {
        previous = earlier;
      }
    }
  }
  return { repeats, previous };
}

export function countUnchangedRepeats(
  history: ChatHistoryItem[],
  call: ToolCallState,
  isReadonly: (state: ToolCallState) => boolean,
): number {
  return findUnchangedRepeat(history, call, isReadonly).repeats;
}

/**
 * Output for a duplicate proven read-only call: a note plus the
 * previous result itself, capped, instead of re-executing. At the
 * repeat limit the task halts with the note only, so a looping model
 * does not keep re-injecting the same result.
 */
export function duplicateRepeatOutput(
  name: string,
  repeats: number,
  previous: ToolCallState | undefined,
): ContextItem[] {
  if (repeats >= REPEATED_CALL_LIMIT) {
    return [
      {
        icon: "problems",
        name: "Repeated call",
        description: "Not run again",
        content: `Stopped: ${name} was called with the same arguments ${repeats + 1} times in this task without anything changing, so the task was halted to avoid a loop.`,
        hidden: false,
      },
    ];
  }
  const note: ContextItem = {
    icon: "problems",
    name: "Repeated call",
    description: "Not run again",
    content: `${name} was already called with these exact arguments in this task, and nothing has changed since, so it was not run again. Its previous result is returned below and still holds. Do not repeat this call. Use that result to take the next step of the task, or answer the user.`,
    hidden: false,
  };
  if (!previous?.output?.length) {
    return [note];
  }
  let remaining = DUPLICATE_RESULT_CHAR_CAP;
  const returned: ContextItem[] = [];
  for (const item of previous.output) {
    if (remaining <= 0) {
      break;
    }
    const source = item.modelContent ?? item.content;
    const truncated = source.length > remaining;
    const content = truncated
      ? `${source.slice(0, remaining)}\n[previous result truncated at ${DUPLICATE_RESULT_CHAR_CAP} characters]`
      : source;
    remaining -= source.length;
    const { imageUrl, modelContent, ...rest } = item;
    returned.push({
      ...rest,
      content: imageUrl
        ? `${content}\n[image omitted from the repeated result]`
        : content,
      ...(modelContent !== undefined ? { modelContent: content } : {}),
    });
  }
  return [note, ...returned];
}

/**
 * Edit tools return before the diff is applied: the client impl starts
 * apply/review fire-and-forget and reports respondImmediately false, so
 * the thunk resolving does not mean the file changed. In a batch, the
 * edit is a sequential barrier, and no follower (read, edit, terminal,
 * MCP) may start until apply settles, or it observes pre-edit content.
 * Poll apply state, following the waitForWorkspace precedent, since
 * thunks have no store subscription. No timeout: manual diff review can
 * legitimately take minutes, and a timeout would reintroduce the stale
 * read. Rejected, conflict, failed, and expired transactions all reach
 * closed, after which followers read the true unedited file. Stop,
 * session switch, and a missing call also release the wait.
 */
export async function waitForApplyToSettle(
  toolCallId: string,
  getState: () => RootState,
  wasStopped: () => boolean,
): Promise<void> {
  for (;;) {
    if (wasStopped()) return;
    const state = getState();
    const call = selectToolCallById(state, toolCallId);
    if (!call) return;
    if (
      call.status === "done" ||
      call.status === "errored" ||
      call.status === "canceled"
    ) {
      return;
    }
    const applyState = selectApplyStateByToolCallId(state, toolCallId);
    if (applyState?.status === "closed") return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export interface CallToolByIdResult {
  /** True when the caller still owes a streamResponseAfterToolCall for
   * this call. Only set when deferStreamResponse was requested, so a
   * batch scheduler can settle results in call order instead of
   * completion order. Approval and execution are unaffected. */
  streamResponse: boolean;
}

export const callToolById = pinnedThunk(
  createAsyncThunk<
    CallToolByIdResult,
    {
      toolCallId: string;
      isAutoApproved?: boolean;
      depth?: number;
      deferStreamResponse?: boolean;
      /** True when later calls in the same batch follow this one, so an
       * edit barrier must hold them until apply settles. A lone or last
       * edit keeps the existing fire-and-forget review flow. */
      waitForApplySettle?: boolean;
    },
    ThunkApiType
  >("chat/callTool", async (inputs, { dispatch, extra, getState }) => {
    const {
      toolCallId,
      isAutoApproved,
      depth = 0,
      deferStreamResponse: requestedDeferStreamResponse,
      waitForApplySettle: holdFollowersUntilApplySettles = false,
    } = inputs;

    const state = getState();
    const calls = selectCurrentToolCalls(state);
    const toolCallState = calls.find((call) => call.toolCallId === toolCallId);
    const currentPlanTask = state.session.plan?.tasks.find(
      (task) => task.id === state.session.plan?.currentTaskId,
    );
    const deferStreamResponse =
      requestedDeferStreamResponse ??
      (toolCallState?.toolCall.function.name ===
        BuiltInToolNames.DelegateResearch &&
        currentPlanTask?.execution === "research");
    if (
      toolCallState?.status !== "generated" ||
      (!isAutoApproved && state.session.isStreaming)
    ) {
      return { streamResponse: false };
    }

    const selectedChatModel = selectSelectedChatModel(state);

    if (!selectedChatModel) {
      dispatch(
        failRun(
          "This run cannot continue because its model is no longer configured. Send a message to continue with the selected model.",
        ),
      );
      throw new Error("No model selected");
    }

    dispatch(
      setToolCallCalling({
        toolCallId,
      }),
    );

    let output: ContextItem[] | undefined = undefined;
    let mcpUiState: McpUiState | undefined = undefined;
    let error: ContinueError | undefined = undefined;
    let streamResponse: boolean;
    let mcpLoopStopSummary: string | undefined = undefined;
    let isClientToolError = false;
    const compressionEnabled =
      state.config.config.experimental?.toolOutputCompression?.enabled !==
      false;

    const name = toolCallState.toolCall.function.name;
    const isReadonly = (call: ToolCallState) =>
      isProvenReadonlyCall(call, state.config.config.tools);
    const runsCheck =
      name === BuiltInToolNames.UpdatePlan &&
      getTerminalCommand(toolCallState) !== undefined;
    const { repeats, previous } =
      !runsCheck && isReadonly(toolCallState)
        ? findUnchangedRepeat(state.session.history, toolCallState, isReadonly)
        : { repeats: 0, previous: undefined };

    const wasStopped = () => {
      const current = getState().session;
      return (
        state.session.streamAborter.signal.aborted ||
        current.streamAborter !== state.session.streamAborter ||
        current.id !== state.session.id
      );
    };

    if (repeats === 0 && changesWorkspace(toolCallState)) {
      await waitForWorkspace(dispatch, getState);
      if (wasStopped()) return { streamResponse: false };
    }

    // IMPORTANT:
    // Errors that occur while calling tool call implementations
    // Are caught and passed in output as context items
    // Errors that occur outside specifically calling the tool
    // Should not be caught here - should be handled as normal stream errors
    // Without a previous result to return, a proven read-only call
    // simply runs again below the limit instead of claiming an
    // earlier result holds. At the limit the loop halt still applies.
    if (repeats > 0 && (previous || repeats >= REPEATED_CALL_LIMIT)) {
      output = duplicateRepeatOutput(name, repeats, previous);
      streamResponse = repeats < REPEATED_CALL_LIMIT;
    } else if (
      CLIENT_TOOLS_IMPLS.find(
        (toolName) => toolName === toolCallState.toolCall.function.name,
      )
    ) {
      // Tool is called on client side
      const {
        output: clientToolOutput,
        respondImmediately,
        error: clientToolError,
        aborted: clientToolAborted,
      } = await callClientTool(toolCallState, {
        dispatch,
        ideMessenger: extra.ideMessenger,
        getState,
        isAutoApproved,
      });
      if (clientToolAborted) return { streamResponse: false };
      if (runsCheck && wasStopped()) return { streamResponse: false };
      output = budgetClientToolOutput(clientToolOutput, compressionEnabled);
      error = clientToolError;
      isClientToolError = !!clientToolError;
      streamResponse = respondImmediately;
    } else {
      // Tool is called on core side
      if (!isReadonly(toolCallState)) {
        await dispatch(autosaveCurrentSession());
        if (wasStopped()) return { streamResponse: false };
      }
      const result = await extra.ideMessenger.request("tools/call", {
        toolCall: toolCallState.toolCall,
        ...(toolCallState.internalOptions
          ? { internalOptions: toolCallState.internalOptions }
          : {}),
        sessionId: state.session.id,
        autonomousOptedIn:
          state.ui.permissionMode === "autonomous" &&
          state.ui.autonomousOptInSessionId === state.session.id,
        mcpSessionRecoveryApproved:
          toolCallState.mcpSessionRecoveryApproved === true,
        mcpSessionRecoveryApprovalBinding:
          toolCallState.mcpSessionRecoveryApprovalBinding,
        taskId: state.session.plan?.tasks.find(
          (task) => task.status === "in_progress",
        )?.id,
        modelKey: state.session.runModelKey,
      });
      if (wasStopped()) return { streamResponse: false };
      if (result.status === "error") {
        error = new ContinueError(
          ContinueErrorReason.Unspecified,
          result.error,
        );
      } else {
        output = result.content.contextItems;
        mcpUiState = result.content.mcpUiState;
        mcpLoopStopSummary = result.content.mcpError?.loopStop?.summary;
        error = result.content.errorMessage
          ? new ContinueError(
              result.content.errorReason || ContinueErrorReason.Unspecified,
              result.content.errorMessage,
            )
          : undefined;
      }
      // Enforced MCP failure loop budget (issue #437): halt the run
      // with the visible stop summary instead of streaming another
      // model turn that can only repeat the failing call.
      streamResponse = !mcpLoopStopSummary;
    }

    if (error && mcpLoopStopSummary) {
      dispatch(
        updateToolCallOutput({
          toolCallId,
          contextItems: [
            {
              icon: "problems",
              name: "MCP failure loop stopped",
              description: "Failure budget exhausted",
              content: mcpLoopStopSummary,
              hidden: false,
            },
          ],
        }),
      );
      dispatch(
        setUserNotice({
          message:
            "MCP failure loop stopped. See the failure sequence and recovery steps in the chat.",
          level: "error",
        }),
      );
    } else if (error) {
      const errorContent = `${toolCallState.toolCall.function.name} failed with the message: ${error.message}\n\nPlease try something else or request further instructions.`;
      dispatch(
        updateToolCallOutput({
          toolCallId,
          contextItems: [
            {
              icon: "problems",
              name: "Tool Call Error",
              description: "Tool Call Failed",
              content: errorContent,
              // Core errors are budgeted in the backend with an expand
              // ref; client errors never reach that path, so cap their
              // model view here. Original stays in content.
              ...(isClientToolError &&
              compressionEnabled &&
              errorContent.length > CLIENT_TOOL_ERROR_CHAR_CAP
                ? {
                    modelContent: budgetModelViewText(
                      errorContent,
                      CLIENT_TOOL_ERROR_CHAR_CAP,
                      CLIENT_TOOL_ERROR_CHAR_CAP,
                    ),
                  }
                : {}),
              hidden: false,
            },
          ],
        }),
      );
    } else if (output?.length) {
      dispatch(
        updateToolCallOutput({
          toolCallId,
          contextItems: output,
          mcpUiState,
        }),
      );
    }

    if (streamResponse) {
      if (error) {
        logToolUsage(toolCallState, false, false, extra.ideMessenger, output);
        dispatch(
          errorToolCall({
            toolCallId,
          }),
        );
      } else {
        logToolUsage(toolCallState, true, true, extra.ideMessenger, output);
        dispatch(
          acceptToolCall({
            toolCallId,
          }),
        );
      }

      if (deferStreamResponse) {
        return { streamResponse: true };
      }
      // Send to the LLM to continue the conversation
      const wrapped = await dispatch(
        streamResponseAfterToolCall({
          toolCallId,
          depth: depth + 1,
        }),
      );
      unwrapResult(wrapped);
    } else {
      if (
        name === BuiltInToolNames.UpdatePlan ||
        repeats >= REPEATED_CALL_LIMIT ||
        mcpLoopStopSummary
      ) {
        if (error) {
          logToolUsage(toolCallState, false, false, extra.ideMessenger, output);
        }
        dispatch(errorToolCall({ toolCallId }));
      }
      dispatch(setInactive());
      if (
        deferStreamResponse &&
        holdFollowersUntilApplySettles &&
        isEditTool(name) &&
        !error
      ) {
        // Batch barrier: hold followers until apply/review settles.
        // The closed handler still appends the edit tool message and
        // drives the next model turn once every call is done, so this
        // call keeps returning streamResponse false.
        await waitForApplyToSettle(toolCallId, getState, wasStopped);
      }
    }
    return { streamResponse: false };
  }),
);
