import {
  ChatMessage,
  ContextItem,
  MessageContent,
  MessagePart,
  TextMessagePart,
} from "../index";

export function stripImages(messageContent: MessageContent): string {
  if (typeof messageContent === "string") {
    return messageContent;
  }

  return messageContent
    .filter((part) => part.type === "text")
    .map((part) => (part as TextMessagePart).text)
    .join("\n");
}

const TOOL_MARKER = "[TOOL_CALLS]";
const TOOL_MARKER_CLOSE = "[/TOOL_CALLS]";

/**
 * Remove model tool-call marker syntax from assistant or thinking text.
 *
 * This is the defense for text that reaches render, copy, export, or
 * persistence without passing the streaming parser, including legacy
 * sessions and markers split across content parts. Call syntax is
 * removed, following prose is kept, and a marker mentioned in prose
 * (whitespace, then a word that is not call syntax) is left alone.
 * Whitespace between the marker and its name, bracket, or JSON
 * payload is still call syntax. A JSON array or object right after
 * the marker is only removed when it actually represents a tool
 * call; ordinary JSON examples are preserved verbatim. Streaming
 * chunks keep every other character exactly, including trailing
 * spaces and newlines.
 */
export function sanitizeAssistantText(text: string): string {
  let out = text
    // Fragment left when a marker was split across chunks or parts:
    // the first piece ended in a partial marker, this piece starts
    // with the rest of it.
    .replace(/^CALLS\][A-Za-z0-9_.-]*\]/, "")
    .replace(/^TOOL_CALLS\][A-Za-z0-9_.-]*\]/, "")
    .replace(/^tool\]/, "")
    // Partial marker at the end of a chunk or stored message.
    .replace(
      /\[(?:T(?:O(?:O(?:L(?:_(?:C(?:A(?:L(?:L(?:S)?)?)?)?)?)?)?)?)?)?$/,
      "",
    )
    .replace(/\[TOOL_CALLS\]\s*[A-Za-z0-9_.-]*$/, "");

  const isPayloadStart = (at: number): boolean =>
    /^\[\s*\{/.test(out.slice(at)) || /^\{\s*"/.test(out.slice(at));
  // Skip a balanced JSON value at cursor, else the rest of the line,
  // which is raw call syntax, not prose. Returns the next index.
  const skipPayload = (cursor: number): number => {
    while (out[cursor] === " " || out[cursor] === "\t") cursor++;
    if (out[cursor] === "{" || out[cursor] === "[") {
      let depth = 0;
      let inString = false;
      let escaped = false;
      let end = cursor;
      for (; end < out.length; end++) {
        const ch = out[end];
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') inString = true;
        else if (ch === "{" || ch === "[") depth++;
        else if (ch === "}" || ch === "]") {
          depth--;
          if (depth === 0) {
            end++;
            break;
          }
        }
      }
      return depth === 0 ? end : out.length;
    }
    const newline = out.indexOf("\n", cursor);
    return newline === -1 ? out.length : newline;
  };

  // A JSON value right after the marker is a tool-call payload only
  // when it carries a call identity, the same keys the streaming
  // parser accepts. Ordinary JSON examples stay verbatim. A
  // truncated payload counts only with a call identity hint.
  const callKeys = ["name", "tool_name", "TOOL_NAME", "server_id"];
  const hasCallKeys = (value: unknown): boolean =>
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    callKeys.some((key) => Object.prototype.hasOwnProperty.call(value, key));
  const isToolCallPayload = (at: number, end: number): boolean => {
    try {
      const parsed: unknown = JSON.parse(out.slice(at, end));
      return Array.isArray(parsed)
        ? parsed.length > 0 && parsed.every(hasCallKeys)
        : hasCallKeys(parsed);
    } catch {
      return /"(?:name|tool_name|TOOL_NAME|server_id)"\s*:/.test(
        out.slice(at, end),
      );
    }
  };

  let result = "";
  let index = 0;
  while (index < out.length) {
    const candidates = [TOOL_MARKER, TOOL_MARKER_CLOSE, "[ARGS]"]
      .map((token) => ({ token, at: out.indexOf(token, index) }))
      .filter((entry) => entry.at !== -1)
      .sort((a, b) => a.at - b.at);
    if (!candidates.length) {
      result += out.slice(index);
      break;
    }
    const { token, at } = candidates[0];
    result += out.slice(index, at);
    const afterToken = at + token.length;
    if (token === "[ARGS]") {
      index = skipPayload(afterToken);
      continue;
    }
    // Whitespace may sit between the marker and its call syntax.
    let cursor = afterToken;
    while (cursor < out.length && /\s/.test(out[cursor])) cursor++;
    const hadWhitespace = cursor > afterToken;
    if (cursor >= out.length) {
      index = out.length;
      continue;
    }
    if (isPayloadStart(cursor)) {
      const payloadEnd = skipPayload(cursor);
      if (isToolCallPayload(cursor, payloadEnd)) {
        index = payloadEnd;
      } else if (token === TOOL_MARKER) {
        // Ordinary JSON example after a prose mention: keep the
        // marker and the JSON exactly as written.
        result += out.slice(at, payloadEnd);
        index = payloadEnd;
      } else {
        result += out.slice(afterToken, payloadEnd);
        index = payloadEnd;
      }
      continue;
    }
    const name = /^[A-Za-z0-9_.-]+/.exec(out.slice(cursor));
    if (!name) {
      if (out[cursor] === "]") {
        index = cursor + 1;
      } else if (hadWhitespace && token === TOOL_MARKER) {
        // Prose mention: whitespace, then no call syntax.
        result += token;
        index = afterToken;
      } else {
        index = afterToken;
      }
      continue;
    }
    const nameEnd = cursor + name[0].length;
    if (out[nameEnd] === "]") {
      const afterBracket = nameEnd + 1;
      index = out.startsWith("[ARGS]", afterBracket)
        ? skipPayload(afterBracket + "[ARGS]".length)
        : afterBracket;
      continue;
    }
    if (out.startsWith("[ARGS]", nameEnd)) {
      index = skipPayload(nameEnd + "[ARGS]".length);
      continue;
    }
    let afterName = nameEnd;
    while (afterName < out.length && /\s/.test(out[afterName])) afterName++;
    if (afterName > nameEnd && isPayloadStart(afterName)) {
      index = skipPayload(afterName);
      continue;
    }
    if (token === TOOL_MARKER_CLOSE) {
      index = afterToken;
      continue;
    }
    if (hadWhitespace && token === TOOL_MARKER) {
      const following = out.slice(afterName);
      if (
        afterName >= out.length ||
        following.startsWith("```") ||
        following.startsWith("TOOL_NAME:") ||
        following.startsWith("BEGIN_ARG:")
      ) {
        // Marker-only prefix in front of another call format, or
        // trailing at the end: strip marker and name, keep the rest.
        index = nameEnd;
      } else {
        // Prose mention: whitespace, then a word that is not a call.
        result += token;
        index = afterToken;
      }
      continue;
    }
    index = nameEnd;
  }
  return result.replace(/^\s*tool\]\s*$/gm, "");
}

export function renderChatMessage(message: ChatMessage): string {
  switch (message?.role) {
    case "assistant":
    case "thinking":
      return sanitizeAssistantText(stripImages(message.content));
    case "user":
    case "system":
      return stripImages(message.content);
    case "tool":
      return message.content;
    default:
      return "";
  }
}

export function renderContextItems(contextItems: ContextItem[]): string {
  return contextItems.map((item) => item.content).join("\n\n");
}

export function renderContextItemsForModel(
  contextItems: ContextItem[],
): string {
  return contextItems
    .map((item) => item.modelContent ?? item.content)
    .join("\n\n");
}

export function renderContextItemsWithStatus(contextItems: any[]): string {
  return contextItems
    .map((item) => {
      let result = item.modelContent ?? item.content;

      // If this item has a status, append it directly after the content
      if (item.status) {
        result += `\n[Status: ${item.status}]`;
      }

      return result;
    })
    .join("\n\n");
}

export function normalizeToMessageParts(message: ChatMessage): MessagePart[] {
  switch (message.role) {
    case "user":
    case "assistant":
    case "thinking":
    case "system":
      return Array.isArray(message.content)
        ? message.content
        : [{ type: "text", text: message.content }];
    case "tool":
      return [{ type: "text", text: message.content }];
  }
}
