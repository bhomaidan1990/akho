/**
 * Result sanitizer for the Chrome DevTools preset.
 *
 * The preset asks upstream to redact sensitive network headers. This
 * second layer runs in Continue before output reaches the model, so a
 * server that ignores or lacks that flag still cannot return common
 * credential headers. Text and structured output are bounded while
 * screenshot image data retains a separate, larger budget.
 */

import {
  CHROME_DEVTOOLS_MAX_IMAGE_CHARS,
  CHROME_DEVTOOLS_MAX_TOOL_OUTPUT_CHARS,
} from "@continuedev/shared/context/mcp/mcpPresets";
import type { McpToolCallResult } from "./mcpAdapter";

const SENSITIVE_HEADERS = [
  "authorization",
  "cookie",
  "set-cookie",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "x-access-token",
  "x-csrf-token",
  "x-xsrf-token",
];

const HEADER_NAMES = SENSITIVE_HEADERS.join("|");
const HEADER_LINE = new RegExp(
  `^([ \\t]*["']?(?:${HEADER_NAMES})["']?[ \\t]*[:=][ \\t]*).*$`,
  "gim",
);
// Match a complete JSON string token, including escaped quotes and
// backslashes. A naive [^"]* pattern stops at an escaped quote and
// can leave the remainder of a credential value visible.
const HEADER_JSON = new RegExp(
  `("[ ]*(?:${HEADER_NAMES})"[ \\t]*:[ \\t]*)"(?:\\\\.|[^"\\\\])*"`,
  "gi",
);

export function redactChromeDevToolsHeaders(text: string): string {
  return text
    .replace(HEADER_JSON, '$1"[redacted]"')
    .replace(HEADER_LINE, "$1[redacted]");
}

function sanitizeValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") {
    return redactChromeDevToolsHeaders(value);
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[circular]";
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, seen));
  }
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    result[key] = SENSITIVE_HEADERS.includes(key.toLowerCase())
      ? "[redacted]"
      : sanitizeValue(item, seen);
  }
  return result;
}

function omissionNotice(message: string) {
  return { type: "text" as const, text: message };
}

export function sanitizeChromeDevToolsToolResult(
  result: McpToolCallResult,
): McpToolCallResult {
  // Reserve room for truncation/omission notices inside the text cap.
  let textBudget = CHROME_DEVTOOLS_MAX_TOOL_OUTPUT_CHARS - 512;
  const notices: string[] = [];
  const content = result.content.flatMap((item) => {
    if (item.type === "image") {
      const data = typeof item.data === "string" ? item.data : "";
      if (data.length > CHROME_DEVTOOLS_MAX_IMAGE_CHARS) {
        notices.push(
          `[Screenshot omitted: image data exceeded ${CHROME_DEVTOOLS_MAX_IMAGE_CHARS} characters]`,
        );
        return [];
      }
      return [item];
    }
    if (item.type !== "text" || typeof item.text !== "string") {
      return [item];
    }
    const redacted = redactChromeDevToolsHeaders(item.text);
    if (textBudget <= 0) {
      if (redacted.length > 0) {
        notices.push(
          `[Output truncated at ${CHROME_DEVTOOLS_MAX_TOOL_OUTPUT_CHARS} characters by Continue]`,
        );
      }
      return [];
    }
    const kept = redacted.slice(0, textBudget);
    textBudget -= kept.length;
    if (kept.length < redacted.length) {
      notices.push(
        `[Output truncated at ${CHROME_DEVTOOLS_MAX_TOOL_OUTPUT_CHARS} characters by Continue]`,
      );
    }
    return [{ ...item, text: kept }];
  });

  let structuredContent = result.structuredContent
    ? (sanitizeValue(result.structuredContent) as Record<string, unknown>)
    : result.structuredContent;
  if (
    structuredContent &&
    JSON.stringify(structuredContent).length >
      CHROME_DEVTOOLS_MAX_TOOL_OUTPUT_CHARS
  ) {
    structuredContent = undefined;
    notices.push(
      `[Structured output omitted: it exceeded ${CHROME_DEVTOOLS_MAX_TOOL_OUTPUT_CHARS} characters; use the text result or a narrower query]`,
    );
  }

  let _meta = result._meta
    ? (sanitizeValue(result._meta) as Record<string, unknown>)
    : result._meta;
  if (_meta && JSON.stringify(_meta).length > 8_000) {
    _meta = undefined;
    notices.push("[MCP metadata omitted because it exceeded 8000 characters]");
  }

  if (notices.length) {
    content.push(omissionNotice(notices.join("\n")));
  }
  return { ...result, content, structuredContent, _meta };
}
