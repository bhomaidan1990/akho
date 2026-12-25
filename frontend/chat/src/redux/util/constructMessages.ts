import {
  ChatHistoryItem,
  ChatMessage,
  ContextItemWithId,
  MessagePart,
  RuleMetadata,
  RuleWithSource,
  TextMessagePart,
  ToolResultChatMessage,
  UserChatMessage,
} from "@continuedev/shared";
import { chatMessageIsEmpty } from "@continuedev/shared/llm/messages";
import { getSystemMessageWithRules } from "@continuedev/shared/llm/rules/getSystemMessageWithRules";
import { RulePolicies } from "@continuedev/shared/llm/rules/types";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import {
  CANCELLED_TOOL_CALL_MESSAGE,
  ERRORED_TOOL_CALL_OUTPUT_MESSAGE,
  NO_TOOL_CALL_OUTPUT_MESSAGE,
} from "@continuedev/shared/tools/constants";
import { convertToolCallStatesToSystemCallsAndOutput } from "@continuedev/shared/tools/systemMessageTools/convertSystemTools";
import { SystemMessageToolsFramework } from "@continuedev/shared/tools/systemMessageTools/types";
import { findLast } from "@continuedev/shared/util/findLast";
import {
  normalizeToMessageParts,
  renderContextItemsForModel,
  renderContextItemsWithStatus,
} from "@continuedev/shared/util/messageContent";
import { toolCallStateToContextItems } from "../../pages/gui/ToolCallDiv/utils";

// Helper function to render context items and append status information
// Helper function to render context items and append status information

interface MessageWithContextItems {
  ctxItems: ContextItemWithId[];
  message: ChatMessage;
}
export interface ConstructMessagesOptions {
  supportsImages?: boolean;
}

const IMAGE_OMITTED_NOTE =
  "[Image omitted: the selected model cannot see images. Switch to a vision model to include it.]";

export function constructMessages(
  history: ChatHistoryItem[],
  baseSystemMessage: string | undefined,
  availableRules: RuleWithSource[],
  rulePolicies: RulePolicies,
  useSystemToolsFramework?: SystemMessageToolsFramework,
  options: ConstructMessagesOptions = {},
): {
  messages: ChatMessage[];
  appliedRules: RuleMetadata[];
  appliedRuleIndex: number;
} {
  // Find the most recent conversation summary and filter history accordingly
  let summaryContent = "";
  let filteredHistory = history;

  for (let i = history.length - 1; i >= 0; i--) {
    const summary = history[i].displayOnly
      ? undefined
      : history[i].conversationSummary;
    if (summary) {
      summaryContent = summary;
      // Only include messages that come AFTER the message with the summary
      filteredHistory = history.slice(i + 1);
      break;
    }
  }

  const historyCopy = [...filteredHistory];

  const msgs: MessageWithContextItems[] = [];
  let lastUserMsgIndex = 0;
  let appliedRuleIndex = -1;
  let index = -1;
  for (const item of historyCopy) {
    index++;
    if (
      item.displayOnly ||
      item.message.role === "system" ||
      item.message.role === "tool" ||
      chatMessageIsEmpty(item.message)
    ) {
      // Tool messages will be re-inserted
      continue;
    }

    if (item.message.role === "user") {
      appliedRuleIndex = index;
      lastUserMsgIndex = msgs.length;
      // Gather context items for user messages
      let content = normalizeToMessageParts(item.message);

      const ctxItemParts = item.contextItems
        .map((ctxItem) => {
          return {
            type: "text",
            text: `${ctxItem.content}\n`,
          } as TextMessagePart;
        })
        .filter((part) => !!part.text.trim());

      if (options.supportsImages === false) {
        content = content.map((part) =>
          part.type === "imageUrl"
            ? { type: "text", text: IMAGE_OMITTED_NOTE }
            : part,
        );
      }
      content = [...ctxItemParts, ...content];
      msgs.push({
        ctxItems: item.contextItems,
        message: {
          ...item.message,
          content,
        },
      });
    } else if (item.message.role === "thinking") {
      msgs.push({
        ctxItems: item.contextItems,
        message: item.message,
      });
    } else if (item.message.role === "assistant") {
      const toolImages: MessagePart[] = [];
      for (const state of item.toolCallStates ?? []) {
        if (state.status !== "done") continue;
        for (const { name, imageUrl } of state.output ?? []) {
          if (imageUrl) {
            if (options.supportsImages === false) {
              toolImages.push({
                type: "text",
                text: `${name}, returned by ${state.toolCall.function?.name}. ${IMAGE_OMITTED_NOTE}`,
              });
            } else {
              toolImages.push(
                {
                  type: "text",
                  text: `${name}, returned by ${state.toolCall.function?.name}. Not a new user request: continue the task.`,
                },
                { type: "imageUrl", imageUrl: { url: imageUrl } },
              );
            }
          }
        }
      }
      // When using system message tools, convert tool calls/states to text content
      if (item.toolCallStates?.length && useSystemToolsFramework) {
        const { userMessage, assistantMessage } =
          convertToolCallStatesToSystemCallsAndOutput(
            item.message,
            item.toolCallStates ?? [],
            useSystemToolsFramework,
          );
        msgs.push({
          message: assistantMessage,
          ctxItems: [],
        });
        if (toolImages.length) {
          userMessage.content =
            normalizeToMessageParts(userMessage).concat(toolImages);
        }
        msgs.push({
          message: userMessage,
          ctxItems: item.toolCallStates.flatMap(toolCallStateToContextItems),
        });
        continue;
      }

      msgs.push({
        ctxItems: item.contextItems,
        message: item.message,
      });

      // Add a tool message for each tool call
      if (item.toolCallStates?.length) {
        // If the assistant message has tool calls, we need to insert tool messages
        for (const toolCallState of item.toolCallStates) {
          const { output, status, toolCall } = toolCallState;
          let content: string = NO_TOOL_CALL_OUTPUT_MESSAGE;

          if (status === "canceled") {
            content = CANCELLED_TOOL_CALL_MESSAGE;
          } else if (output) {
            if (
              toolCall.function?.name == BuiltInToolNames.RunTerminalCommand
            ) {
              // Add status for tools containing detailed status outcomes per context item
              content = renderContextItemsWithStatus(output);
            } else {
              content = renderContextItemsForModel(output);
            }
          } else if (toolCallState.status === "errored") {
            content = ERRORED_TOOL_CALL_OUTPUT_MESSAGE;
          }

          msgs.push({
            ctxItems: toolCallStateToContextItems(toolCallState),
            message: {
              role: "tool",
              content,
              toolCallId: toolCall.id!,
            },
          });
        }

        if (toolImages.length) {
          msgs.push({
            ctxItems: [],
            message: { role: "user", content: toolImages },
          });
        }
      } else if (item.toolCallStates && item.toolCallStates.length > 0) {
        // This case indicates a potential mismatch - we have tool call states but no message.toolCalls
        console.error(
          "ERROR constructMessages: Assistant message has toolCallStates but no message.toolCalls:",
          {
            toolCallStates: item.toolCallStates.length,
            toolCallIds: item.toolCallStates.map((s) => s.toolCallId),
            messageContent:
              typeof item.message.content === "string"
                ? item.message.content?.substring(0, 50) + "..."
                : "Non-string content",
          },
        );
      }
    }
  }

  // Some rules only apply to the last user or tool message
  const lastUserOrToolMsg = findLast(
    msgs,
    (item) => item.message.role === "user" || item.message.role === "tool",
  )?.message as UserChatMessage | ToolResultChatMessage;

  // Some rules apply to all context items since the last user message, inclusiv
  const itemsBackToLastUserMessage = msgs
    .slice(lastUserMsgIndex, msgs.length)
    .filter(
      (item) => item.message.role === "tool" || item.message.role === "user",
    );
  const rulesContextItems = itemsBackToLastUserMessage
    .map((item) => item.ctxItems)
    .flat();

  const { systemMessage, appliedRules } = getSystemMessageWithRules({
    baseSystemMessage,
    availableRules,
    userMessage: lastUserOrToolMsg,
    contextItems: rulesContextItems,
    rulePolicies,
  });

  // Append conversation summary to system message if it exists
  let finalSystemMessage = systemMessage;
  if (summaryContent) {
    finalSystemMessage = systemMessage
      ? `${systemMessage}\n\nPrevious conversation summary:\n\n ${summaryContent}`
      : `Previous conversation summary:\n\n ${summaryContent}`;
  }

  if (finalSystemMessage.trim()) {
    msgs.unshift({
      ctxItems: [],
      message: {
        role: "system",
        content: finalSystemMessage,
      },
    });
  }

  const messages = msgs.map((m) => m.message);
  return {
    messages,
    appliedRules,
    appliedRuleIndex,
  };
}
