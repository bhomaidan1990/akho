import { Tiktoken, getEncoding } from "js-tiktoken";

import {
  ChatMessage,
  CompiledMessagesResult,
  MessageContent,
  MessagePart,
  Tool,
} from "../index.js";
import {
  addSpaceToAnyEmptyMessages,
  chatMessageIsEmpty,
  messageHasToolCallId,
} from "@continuedev/shared/llm/messages";

import { summarizeOldToolOutputs } from "@continuedev/shared/util/compactionPolicy";
import { renderChatMessage } from "@continuedev/shared/util/messageContent";
import { computeContextTokenBreakdown } from "./contextAccounting.js";
import { AsyncEncoder, LlamaAsyncEncoder } from "./asyncEncoder.js";
import { DEFAULT_PRUNING_LENGTH } from "@continuedev/shared/llm/constants";
import { getAdjustedTokenCountFromModel } from "./getAdjustedTokenCount.js";
import llamaTokenizer from "./llamaTokenizer.js";
interface Encoding {
  encode: Tiktoken["encode"];
  decode: Tiktoken["decode"];
}

class LlamaEncoding implements Encoding {
  encode(text: string): number[] {
    return llamaTokenizer.encode(text);
  }

  decode(tokens: number[]): string {
    return llamaTokenizer.decode(tokens);
  }
}

class NonWorkerAsyncEncoder implements AsyncEncoder {
  constructor(private readonly encoding: Encoding) {}

  async close(): Promise<void> {}

  async encode(text: string): Promise<number[]> {
    // User and file text may contain literal special-token markers.
    // Allow all of them for counting, matching the sync and worker
    // encoders, instead of letting tiktoken reject the whole input.
    return this.encoding.encode(text, "all", []);
  }

  async decode(tokens: number[]): Promise<string> {
    return this.encoding.decode(tokens);
  }
}

const llamaEncoding = new LlamaEncoding();
const llamaAsyncEncoder = new LlamaAsyncEncoder();

// Token counting uses one generic conservative encoding for every
// model. The model name never selects a tokenizer.
function asyncEncoderForModel(_modelName: string): AsyncEncoder {
  return new NonWorkerAsyncEncoder(encodingForModel(_modelName));
}

let genericEncoding: Encoding | null = null;
function encodingForModel(_modelName: string, textLength = 0): Encoding {
  // js-tiktoken is pathologically slow on long repeated text; the
  // fast generic encoding approximates large inputs.
  if (textLength > 4000) return llamaEncoding;
  if (!genericEncoding) {
    genericEncoding = getEncoding("cl100k_base");
  }
  return genericEncoding;
}

function countImageTokens(content: MessagePart): number {
  if (content.type === "imageUrl") {
    return 1024;
  }
  throw new Error("Non-image content type");
}

async function countTokensAsync(
  content: MessageContent,
  modelName = "",
): Promise<number> {
  const encoding = asyncEncoderForModel(modelName);
  if (Array.isArray(content)) {
    const promises = content.map(async (part) => {
      if (part.type === "imageUrl") {
        return countImageTokens(part);
      }
      return (await encoding.encode(part.text ?? "")).length;
    });
    return (await Promise.all(promises)).reduce((sum, val) => sum + val, 0);
  }
  return (await encoding.encode(content ?? "")).length;
}

function countTokens(content: MessageContent, modelName = ""): number {
  const encoding = encodingForModel(
    modelName,
    typeof content === "string" ? content.length : 0,
  );
  let baseTokens = 0;
  if (Array.isArray(content)) {
    baseTokens = content.reduce((acc, part) => {
      return (
        acc +
        (part.type === "text"
          ? encoding.encode(part.text ?? "", "all", []).length
          : countImageTokens(part))
      );
    }, 0);
  } else {
    baseTokens = encoding.encode(content ?? "", "all", []).length;
  }
  return getAdjustedTokenCountFromModel(baseTokens, modelName);
}

// https://community.openai.com/t/how-to-calculate-the-tokens-when-using-function-call/266573/10
function countToolsTokens(tools: Tool[], modelName: string): number {
  if (!tools.length) return 0;
  const definitions = tools.map(({ type, function: fn }) => ({
    type,
    function: fn,
  }));
  return countTokens(JSON.stringify(definitions), modelName);
}

function countChatMessageTokens(
  modelName: string,
  chatMessage: ChatMessage,
): number {
  // Doing simpler, safer version of what is here:
  // https://github.com/openai/openai-cookbook/blob/main/examples/How_to_count_tokens_with_tiktoken.ipynb
  // every message follows <|im_start|>{role/name}\n{content}<|end|>\n
  const BASE_TOKENS = 4;
  const TOOL_CALL_EXTRA_TOKENS = 10;
  const TOOL_OUTPUT_EXTRA_TOKENS = 10;
  let tokens = BASE_TOKENS;

  if (chatMessage.content) {
    tokens += countTokens(chatMessage.content, modelName);
  }

  if ("toolCalls" in chatMessage && chatMessage.toolCalls) {
    for (const call of chatMessage.toolCalls) {
      tokens += TOOL_CALL_EXTRA_TOKENS;
      tokens += countTokens(JSON.stringify(call), modelName); // TODO hone this
    }
  }

  if (chatMessage.role === "thinking") {
    if (chatMessage.redactedThinking) {
      tokens += countTokens(chatMessage.redactedThinking, modelName);
    }
    if (chatMessage.signature) {
      tokens += countTokens(chatMessage.signature, modelName);
    }
  }

  if (chatMessage.role === "tool") {
    tokens += TOOL_OUTPUT_EXTRA_TOKENS; // safety
    if (chatMessage.toolCallId) {
      tokens += countTokens(chatMessage.toolCallId, modelName);
    }
  }
  return tokens;
}

/**
 * Extracts and validates the tool call sequence from the end of a message array.
 * Tool sequences consist of: [assistant_with_tool_calls, tool_response_1, tool_response_2, ...]
 * or just a single user message.
 *
 * @param messages - Array of chat messages (will be modified by popping messages)
 * @returns Array of messages that form the tool sequence
 */
function extractToolSequence(messages: ChatMessage[]): ChatMessage[] {
  const lastMsg = messages.pop();
  if (!lastMsg) {
    throw new Error("Error parsing chat history: no user/tool message found");
  }

  const toolSequence: ChatMessage[] = [];

  if (lastMsg.role === "tool") {
    toolSequence.push(lastMsg);

    // Collect all consecutive tool messages from the end
    while (
      messages.length > 0 &&
      messages[messages.length - 1].role === "tool"
    ) {
      toolSequence.unshift(messages.pop()!);
    }

    // Get the assistant message with tool calls
    const assistantMsg = messages.pop();
    if (assistantMsg) {
      toolSequence.unshift(assistantMsg);

      // Validate that all tool messages have matching tool call IDs
      for (const toolMsg of toolSequence.slice(1)) {
        // Skip assistant message
        if (
          toolMsg.role === "tool" &&
          !messageHasToolCallId(assistantMsg, toolMsg.toolCallId)
        ) {
          throw new Error(
            `Error parsing chat history: no tool call found to match tool output for id "${toolMsg.toolCallId}"`,
          );
        }
      }
    }
  } else if (lastMsg.role === "assistant" || lastMsg.role === "thinking") {
    toolSequence.push(lastMsg);
    while (
      messages.length > 0 &&
      (messages[messages.length - 1].role === "thinking" ||
        messages[messages.length - 1].role === "assistant")
    ) {
      toolSequence.unshift(messages.pop()!);
    }
  } else {
    // Single user message
    toolSequence.push(lastMsg);
  }

  return toolSequence;
}

function pruneLinesFromTop(
  prompt: string,
  maxTokens: number,
  modelName: string,
): string {
  const lines = prompt.split("\n");
  // Preprocess tokens for all lines and cache them.
  const lineTokens = lines.map((line) => countTokens(line, modelName));
  let totalTokens = lineTokens.reduce((sum, tokens) => sum + tokens, 0);
  let start = 0;
  let currentLines = lines.length;

  // Calculate initial token count including newlines
  totalTokens += Math.max(0, currentLines - 1); // Add tokens for joining newlines

  // Using indexes instead of array modifications.
  // Remove lines from the top until the token count is within the limit.
  while (totalTokens > maxTokens && start < currentLines) {
    totalTokens -= lineTokens[start];
    // Decrement token count for the removed line and its preceding/joining newline (if not the last line)
    if (currentLines - start > 1) {
      totalTokens--;
    }
    start++;
  }

  return lines.slice(start).join("\n");
}

function pruneLinesFromBottom(
  prompt: string,
  maxTokens: number,
  modelName: string,
): string {
  const lines = prompt.split("\n");
  const lineTokens = lines.map((line) => countTokens(line, modelName));
  let totalTokens = lineTokens.reduce((sum, tokens) => sum + tokens, 0);
  let end = lines.length;

  // Calculate initial token count including newlines
  totalTokens += Math.max(0, end - 1); // Add tokens for joining newlines

  // Reverse traversal to avoid array modification
  // Remove lines from the bottom until the token count is within the limit.
  while (totalTokens > maxTokens && end > 0) {
    end--;
    totalTokens -= lineTokens[end];
    // Decrement token count for the removed line and its following/joining newline (if not the first line)
    if (end > 0) {
      totalTokens--;
    }
  }

  return lines.slice(0, end).join("\n");
}

function pruneStringFromBottom(
  modelName: string,
  maxTokens: number,
  prompt: string,
): string {
  const encoding = encodingForModel(modelName, prompt.length);

  const tokens = encoding.encode(prompt, "all", []);
  if (tokens.length <= maxTokens) {
    return prompt;
  }

  return encoding.decode(tokens.slice(0, maxTokens));
}

function pruneStringFromTop(
  modelName: string,
  maxTokens: number,
  prompt: string,
): string {
  const encoding = encodingForModel(modelName, prompt.length);

  const tokens = encoding.encode(prompt, "all", []);
  if (tokens.length <= maxTokens) {
    return prompt;
  }

  return encoding.decode(tokens.slice(Math.ceil(tokens.length - maxTokens)));
}

const MAX_TOKEN_SAFETY_BUFFER = 1000;
const TOKEN_SAFETY_PROPORTION = 0.02;
export function getTokenCountingBufferSafety(contextLength: number) {
  return Math.min(
    MAX_TOKEN_SAFETY_BUFFER,
    contextLength * TOKEN_SAFETY_PROPORTION,
  );
}

function pruneRawPromptFromTop(
  modelName: string,
  contextLength: number,
  prompt: string,
  tokensForCompletion: number,
): string {
  const maxTokens =
    contextLength -
    tokensForCompletion -
    getTokenCountingBufferSafety(contextLength);
  return pruneStringFromTop(modelName, maxTokens, prompt);
}

interface ChatRequest {
  modelName: string;
  msgs: ChatMessage[];
  knownContextLength: number | undefined;
  contextLengthSource?: import("../index.js").ContextLengthSource;
  trainedContextLength?: number;
  maxTokens: number;
  supportsImages: boolean;
  tools?: Tool[];
  responseSchema?: Record<string, unknown>;
}

function prepareChatRequest({
  msgs,
  modelName,
  knownContextLength,
  contextLengthSource,
  trainedContextLength,
  maxTokens,
  supportsImages,
  tools,
  responseSchema,
}: ChatRequest) {
  const contextLength = knownContextLength ?? DEFAULT_PRUNING_LENGTH;
  const safetyTokens = getTokenCountingBufferSafety(contextLength);
  const availableTokens = contextLength - safetyTokens - maxTokens;
  const messages = msgs.map((message) => {
    const copy = { ...message };
    if (!supportsImages && Array.isArray(copy.content)) {
      copy.content = renderChatMessage(copy);
    }
    return copy;
  });
  const system = messages.filter((message) => message.role === "system");
  const pending = addSpaceToAnyEmptyMessages(
    messages.filter(
      (message) => message.role !== "system" && !chatMessageIsEmpty(message),
    ),
  );
  const last = pending.at(-1);
  const reviewDiff =
    (last?.role === "tool" || last?.role === "user") &&
    last.metadata?.reviewDiff === true;
  const groups = [];
  do {
    const sequence = extractToolSequence(pending);
    if (sequence[0].role === "tool") {
      throw new Error(
        `Error parsing chat history: no tool call found to match tool output for id "${sequence[0].toolCallId}"`,
      );
    }
    groups.push({ messages: sequence, summarized: 0 });
  } while (pending.length);
  groups.reverse();
  let start = groups.findLastIndex(
    ({ messages: [m] }) =>
      m.role === "user" && m.metadata?.contextStart === true,
  );
  if (start < 0) {
    start = groups.findLastIndex(
      ({ messages: [m] }) => m.role === "user" && !(reviewDiff && m === last),
    );
  }
  if (start < 0) start = groups.length - 1;

  const counts = new Map<ChatMessage, number>();
  const countMessageTokens = (message: ChatMessage) => {
    const cached = counts.get(message);
    if (cached !== undefined) return cached;
    const tokens = countChatMessageTokens(modelName, message);
    counts.set(message, tokens);
    return tokens;
  };
  const countGroup = (group: ChatMessage[]) =>
    group.reduce((sum, message) => sum + countMessageTokens(message), 0);
  const accounting = {
    counters: {
      countMessageTokens,
      countTextTokens: (text: string) => countTokens(text, modelName),
      countToolDefinitionTokens: (definitions: Tool[]) =>
        countToolsTokens(definitions, modelName),
    },
    tools,
    responseSchema,
    // Breakdown/display keeps unknown unknown; DEFAULT_PRUNING_LENGTH
    // above is only an internal pruning bound.
    contextLength: knownContextLength,
    contextLengthSource,
    trainedContextLength,
    availableTokens,
  };
  const original = computeContextTokenBreakdown({
    ...accounting,
    messages: [...system, ...groups.flatMap((group) => group.messages)],
  });
  const demandTokens = original.totalTokens;
  const requiredTokens =
    demandTokens -
    groups
      .slice(0, start)
      .reduce((sum, group) => sum + countGroup(group.messages), 0);
  const candidates = reviewDiff
    ? []
    : groups
        .slice(start, -1)
        .filter(
          (group) =>
            !group.messages.some(
              (m) => m.role === "user" || m.metadata?.contextRequired === true,
            ),
        );
  return {
    system,
    groups,
    candidates,
    start,
    reviewDiff,
    last,
    original,
    accounting,
    countGroup,
    counts,
    safetyTokens,
    demand: {
      demandTokens,
      requiredTokens,
      outputReserve: maxTokens,
      systemTokens: original.categories.system,
      toolTokens: original.categories.toolDefinitions,
    },
  };
}

export function measureChatDemand(request: ChatRequest) {
  const { demand, candidates, countGroup } = prepareChatRequest(request);
  const minimumTokens = candidates.reduce(
    (tokens, group) => tokens - countGroup(group.messages),
    demand.requiredTokens,
  );
  return { ...demand, minimumTokens };
}

/**
 * Reconciles chat messages with available context length by intelligently pruning older messages
 * while preserving critical conversation elements.
 *
 * Core Guidelines:
 * - Always preserve the last user/tool message sequence (including any associated assistant message with tool calls)
 * - Always preserve the system message and tools
 * - Never allow orphaned tool responses without their corresponding tool calls
 * - Remove older messages first when pruning is necessary
 * - Maintain conversation coherence by flattening adjacent similar messages
 *
 * Process:
 * 1. Handle image content conversion for models that don't support images
 * 2. Extract and preserve system message
 * 3. Filter out empty messages and trailing non-user/tool messages
 * 4. Extract the complete tool sequence from the end (user message or assistant + tool responses)
 * 5. Calculate token requirements for non-negotiable elements (system, tools, last sequence)
 * 6. Prune older messages until within available token budget
 * 7. Reassemble with proper ordering and flatten adjacent similar messages
 *
 * @param params - Configuration object containing:
 *   - modelName: LLM model name for token counting
 *   - msgs: Array of chat messages to process
 *   - contextLength: Maximum context length supported by the model
 *   - maxTokens: Maximum tokens to reserve for the response
 *   - supportsImages: Whether the model supports image content
 *   - tools: Optional array of available tools
 * @returns Processed array of chat messages that fit within context constraints
 * @throws Error if non-negotiable elements exceed available context
 */
function compileChatMessages(request: ChatRequest): CompiledMessagesResult {
  const { modelName, knownContextLength, maxTokens } = request;
  const {
    system,
    groups,
    candidates,
    start,
    reviewDiff,
    last,
    original,
    accounting,
    countGroup,
    counts,
    safetyTokens,
    demand,
  } = prepareChatRequest(request);
  let inputTokensAvailable = accounting.availableTokens - demand.demandTokens;
  for (let i = 0; i < start && inputTokensAvailable < 0; i++) {
    inputTokensAvailable += countGroup(groups[i].messages);
    groups[i].messages = [];
  }

  // Summarize older tool outputs in the request copy only; chat history
  // keeps the originals (visible/reversible in the GUI).
  for (const group of candidates) {
    if (inputTokensAvailable >= 0) break;
    const summary = summarizeOldToolOutputs(group.messages, { keepRecent: 0 });
    if (!summary.summarizedCount) continue;
    const saved = countGroup(group.messages) - countGroup(summary.messages);
    if (saved <= 0) continue;
    inputTokensAvailable += saved;
    group.messages = summary.messages;
    group.summarized = summary.summarizedCount;
  }
  for (const group of candidates) {
    if (inputTokensAvailable >= 0) break;
    inputTokensAvailable += countGroup(group.messages);
    group.messages = [];
    group.summarized = 0;
  }

  // Adaptive fit: workspace rules can make the system prompt larger
  // than a small loaded window (Chat mode included). Trim the tail
  // of the largest system message, preserving its head (mode and
  // safety rules come first), only when that makes the request fit
  // and a meaningful core remains. Required evidence and the user
  // request are never trimmed here; if trimming cannot fit, the
  // clear context error below still fires.
  if (inputTokensAvailable < 0 && knownContextLength !== undefined) {
    const bySize = [...system].sort(
      (a, b) =>
        accounting.counters.countMessageTokens(b) -
        accounting.counters.countMessageTokens(a),
    );
    for (const message of bySize) {
      if (inputTokensAvailable >= 0) break;
      if (typeof message.content !== "string") continue;
      const currentTokens = accounting.counters.countMessageTokens(message);
      const note =
        "\n\n[System instructions trimmed to fit the model context " +
        "window; later workspace rules were omitted for this request.]";
      const noteTokens = countChatMessageTokens(modelName, {
        ...message,
        content: note,
      });
      const keepTokens =
        currentTokens + inputTokensAvailable - noteTokens - 128;
      if (keepTokens < 256) continue;
      const multiplier =
        getAdjustedTokenCountFromModel(keepTokens, modelName) / keepTokens;
      const limit = Math.floor(keepTokens / multiplier);
      const trimmed = {
        ...message,
        content:
          pruneStringFromBottom(modelName, limit, message.content) + note,
      };
      const saved =
        currentTokens - accounting.counters.countMessageTokens(trimmed);
      if (saved <= 0) continue;
      message.content = trimmed.content;
      counts.delete(message);
      inputTokensAvailable += saved;
    }
  }

  if (reviewDiff && last && inputTokensAvailable < 0) {
    const originalTokens = accounting.counters.countMessageTokens(last);
    const warning =
      "\n\nGit diff truncated to fit the context. Report that the review is partial.";
    const text = renderChatMessage(last);
    const remaining =
      originalTokens +
      inputTokensAvailable -
      countChatMessageTokens(modelName, {
        ...last,
        content: warning,
      });
    if (remaining > 0) {
      const multiplier =
        getAdjustedTokenCountFromModel(remaining, modelName) / remaining;
      const limit = Math.floor(remaining / multiplier);
      const partial = {
        ...last,
        content: pruneStringFromBottom(modelName, limit, text) + warning,
      };
      const sequence = groups.at(-1)!.messages;
      sequence[sequence.length - 1] = partial;
      inputTokensAvailable +=
        originalTokens - accounting.counters.countMessageTokens(partial);
    }
  }

  // Make sure there's enough context for the non-excludable items
  if (knownContextLength !== undefined && inputTokensAvailable < 0) {
    throw new Error(
      `Not enough context available to include the system message, user request, required evidence, and tools.
        Model: ${modelName}
        There must be at least ${demand.outputReserve} tokens remaining for output.
        Request had the following token counts:
        - contextLength: ${knownContextLength}
        - counting safety buffer: ${Math.ceil(safetyTokens)}
        - tools: ~${original.categories.toolDefinitions}
        - system message: ~${original.categories.system}
        - required input: ~${Math.ceil(accounting.availableTokens - inputTokensAvailable)}
        - max output tokens: ${maxTokens}`,
    );
  }

  // Now reassemble
  const reassembled: ChatMessage[] = [
    ...system,
    ...groups.flatMap((group) => group.messages),
  ];
  for (const message of reassembled) {
    if (!message.metadata) continue;
    const { contextStart, contextRequired, reviewDiff, ...metadata } =
      message.metadata;
    if (Object.keys(metadata).length) message.metadata = metadata;
    else delete message.metadata;
  }
  const breakdown =
    demand.demandTokens > accounting.availableTokens
      ? computeContextTokenBreakdown({
          ...accounting,
          messages: reassembled,
          summarizedToolOutputs: groups.reduce(
            (sum, group) => sum + group.summarized,
            0,
          ),
        })
      : original;
  breakdown.prunedTokens = demand.demandTokens - breakdown.totalTokens;
  return {
    compiledChatMessages: reassembled,
    didPrune: breakdown.prunedTokens > 0,
    contextPercentage: breakdown.contextPercentage,
    breakdown: { ...breakdown, ...demand, safetyTokens },
  };
}

async function cleanupAsyncEncoders(): Promise<void> {
  try {
    await llamaAsyncEncoder.close();
  } catch (e) {}
}

export {
  cleanupAsyncEncoders,
  compileChatMessages,
  countChatMessageTokens,
  countTokens,
  countToolsTokens,
  countTokensAsync,
  extractToolSequence,
  pruneLinesFromBottom,
  pruneLinesFromTop,
  pruneRawPromptFromTop,
  pruneStringFromBottom,
  pruneStringFromTop,
};
