import type { ChatMessage, PromptLog, TextMessagePart } from "../..";
import { normalizeToMessageParts } from "../../util/messageContent";
import { detectToolCallStart } from "./detectToolCallStart";
import {
  makeDroppedToolCallEvent,
  type DroppedToolCallReason,
  type TextToolCallParserOptions,
} from "./droppedToolCall";
import { stripMistralToolCallMarkers } from "./mistralToolCalls";
import { createDelta, splitAtCodeblocksAndNewLines } from "./systemToolUtils";
import {
  getInitialToolCallParseState,
  type SystemMessageToolsFramework,
  type ToolCallParseState,
} from "./types";

/*
    Function to intercept tool calls in markdown code blocks format from a chat message stream
    1. Skips non-assistant messages
    2. Intercepts text that looks like a tool call in a markdown code block format:
    ```tool
    TOOL_NAME: example_tool
    BEGIN_ARG: arg1
    value
    END_ARG
    ```
    3. Parses tool calls line by line and generates proper tool call deltas
    4. Once the tool call is complete, resets state for potential future tool calls
*/
export async function* interceptSystemToolCalls(
  messageGenerator: AsyncGenerator<ChatMessage[], PromptLog | undefined>,
  abortController: AbortController,
  systemToolFramework: SystemMessageToolsFramework,
  options: TextToolCallParserOptions = {},
): AsyncGenerator<ChatMessage[], PromptLog | undefined> {
  let buffer = "";
  let parseState: ToolCallParseState | undefined;
  // Mistral models may prefix a codeblock call with their native
  // [TOOL_CALLS] marker as plain content, or send the whole call in
  // [TOOL_CALLS]name[ARGS]{...} text form. Clean that first so the
  // marker never reaches visible content and text calls still execute.
  const cleanedGenerator = stripMistralToolCallMarkers(
    messageGenerator,
    abortController,
    options,
  );
  const emitDropped = (
    reason: DroppedToolCallReason,
    state: ToolCallParseState | undefined,
  ) => {
    options.onDroppedToolCall?.(
      makeDroppedToolCallEvent({
        reason,
        format: "codeblock",
        rawToolName: state?.toolName,
        advertisedToolNames: options.advertisedToolNames,
        fieldNames: [
          ...(state?.processedArgNames ?? []),
          ...(state?.currentArgName ? [state.currentArgName] : []),
        ],
      }),
    );
  };

  while (true) {
    const result = await cleanedGenerator.next();
    if (result.done) {
      if (buffer && !parseState) {
        yield [{ role: "assistant", content: buffer }];
      }
      if (parseState && !parseState.done && parseState.currentArgName) {
        // Missing END_ARG: truncated arguments are dropped, never
        // repaired by closing the JSON around a partial argument.
        emitDropped("missing-end-arg", parseState);
        parseState = undefined;
      } else if (
        parseState &&
        !parseState.done &&
        parseState.toolName &&
        !parseState.processedArgNames.size &&
        options.onDroppedToolCall
      ) {
        emitDropped("truncated-call", parseState);
        parseState = undefined;
      }
      // Case: non-standard tool termination causes hanging args
      if (parseState && !parseState.done && parseState.processedArgNames.size) {
        yield [
          {
            role: "assistant",
            content: "",
            toolCalls: [createDelta("", "}", parseState.toolCallId)],
          },
        ];
      }

      return result.value;
    } else {
      for await (const message of result.value) {
        if (abortController.signal.aborted) {
          break;
        }
        // Skip non-assistant messages or messages with native tool calls
        if (message.role !== "assistant" || message.toolCalls) {
          yield [message];
          continue;
        }

        const parts = normalizeToMessageParts(message);

        // Image output cannot be combined with tools
        if (parts.find((part) => part.type === "imageUrl")) {
          yield [message];
          continue;
        }

        const chunks = (parts as TextMessagePart[])
          .map((part) => splitAtCodeblocksAndNewLines(part.text))
          .flat();

        for (const chunk of chunks) {
          buffer += chunk;
          if (!parseState) {
            const { isInPartialStart, isInToolCall, modifiedBuffer } =
              detectToolCallStart(buffer, systemToolFramework);

            if (isInPartialStart) {
              continue;
            }
            if (isInToolCall) {
              parseState = getInitialToolCallParseState();
              buffer = modifiedBuffer;
            }
          }

          if (parseState && !parseState.done) {
            let delta;
            try {
              delta = systemToolFramework.handleToolCallBuffer(
                buffer,
                parseState,
              );
            } catch (error) {
              // A parse throw becomes a typed dropped call, never an
              // uncaught stream failure.
              const messageText =
                error instanceof Error ? error.message : String(error);
              emitDropped(
                /begin arg/i.test(messageText)
                  ? "invalid-arg-name"
                  : /tool name/i.test(messageText)
                    ? "invalid-tool-name"
                    : "parse-error",
                parseState,
              );
              parseState = undefined;
              buffer = "";
              continue;
            }
            if (delta) {
              yield [
                {
                  ...message,
                  content: "",
                  toolCalls: [delta],
                },
              ];
            }
            // Completed tool calls should not terminate parsing for subsequent
            // chunks/messages; reset state so normal content (or another tool
            // call) can be handled.
            if (parseState.done) {
              parseState = undefined;
            }
          } else {
            // Yield normal assistant message
            yield [
              {
                ...message,
                content: [{ type: "text", text: buffer }],
              },
            ];
          }
          buffer = "";
        }
      }
    }
  }
}
