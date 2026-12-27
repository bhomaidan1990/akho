import { v4 as uuidv4 } from "uuid";

import { parseMistralToolCalls } from "@continuedev/shared/tools/systemMessageTools/mistralToolCalls";

import {
  invalidCall,
  makeCall,
  translateComputerUse,
  type Translated,
} from "./computerUseTranslator.js";

import { AssistantChatMessage } from "../../index.js";

type ToolCalls = NonNullable<AssistantChatMessage["toolCalls"]>;

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    try {
      return trimmed.startsWith('"')
        ? (JSON.parse(trimmed) as string)
        : trimmed.slice(1, -1);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

/**
 * BEGIN_ARG text form, parsed as a small line state machine:
 * BEGIN_ARG: action / visit_url / END_ARG, plus plain KEY: value
 * lines. Tolerates CRLF, extra whitespace, same-line values
 * (BEGIN_ARG: action = "left_click"), quoted values, case-insensitive
 * keys, and END_ARG variants (END_ARGS, /END_ARG, END_ARG:).
 */
function parseBeginArgComputerUse(
  body: string,
): Record<string, unknown> | undefined {
  const args: Record<string, unknown> = {};
  let currentKey: string | undefined;
  let currentLines: string[] = [];
  let parseError: string | undefined;
  const flush = () => {
    if (currentKey) {
      if (currentKey in args) {
        parseError = `Duplicate BEGIN_ARG key: ${currentKey}. Send each argument once and retry.`;
      } else {
        args[currentKey] = unquote(currentLines.join("\n").trim());
      }
    }
    currentKey = undefined;
    currentLines = [];
  };
  for (const rawLine of body.split(/\r\n|\r|\n/)) {
    const line = rawLine.trim();
    const begin = line.match(
      /^BEGIN_?ARGS?\s*[:=]?\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:[:=]\s*(.*))?$/i,
    );
    if (begin) {
      flush();
      currentKey = begin[1].toLowerCase();
      if (begin[2]) currentLines.push(begin[2]);
      continue;
    }
    if (/^\/?END_?ARGS?\s*[:=]?\s*$/i.test(line)) {
      const joined = currentLines.join("\n").trim();
      const quotedOpen =
        (joined.startsWith('"') &&
          !(joined.length > 1 && joined.endsWith('"'))) ||
        (joined.startsWith("'") &&
          !(joined.length > 1 && joined.endsWith("'")));
      if (currentKey && quotedOpen) {
        currentLines.push(rawLine);
        continue;
      }
      flush();
      continue;
    }
    if (currentKey) {
      currentLines.push(rawLine);
      continue;
    }
    const plain = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*[:=]\s*(.+)$/);
    if (plain) {
      const key = plain[1].toLowerCase();
      if (key in args) {
        parseError = `Duplicate BEGIN_ARG key: ${key}. Send each argument once and retry.`;
      } else {
        args[key] = unquote(plain[2]);
      }
    }
  }
  flush();
  if (parseError) return { __parseError: parseError };
  if (typeof args.action !== "string" || !args.action) return undefined;
  // Normalize aliases the translator also accepts.
  if (args.url === undefined && typeof args.href === "string")
    args.url = args.href;
  return args;
}

function computerUseArgsFromBody(
  body: string,
): Record<string, unknown> | undefined {
  const trimmed = body.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        let raw =
          parsed.arguments ?? parsed.parameters ?? parsed.args ?? parsed;
        if (typeof raw === "string") {
          try {
            raw = JSON.parse(raw);
          } catch {
            return {
              __parseError:
                "computer_use arguments were a string that is not valid JSON. Send arguments as a JSON object and retry.",
            };
          }
        }
        return raw && typeof raw === "object" ? raw : undefined;
      }
    } catch {
      return undefined;
    }
  }
  return parseBeginArgComputerUse(body);
}

/** True when a streaming chunk may be the start of a tool marker. */
export function couldBeToolMarker(text: string): boolean {
  if (
    /<\s*(tool_call|computer_use)\b/i.test(text) ||
    text.includes("[TOOL_CALLS]") ||
    /\{\s*"name"\s*:\s*"computer_use"/.test(text) ||
    /BEGIN_?ARGS?\s*[:=]?\s*action\b/i.test(text)
  )
    return true;
  const markers = [
    "<tool_call>",
    "<computer_use>",
    "[TOOL_CALLS]",
    '{"name":"computer_use"',
  ];
  for (let len = 1; len <= text.length; len++) {
    const suffix = text.slice(-len);
    if (markers.some((m) => m.length > len && m.startsWith(suffix)))
      return true;
    if (len > 32) break;
  }
  return false;
}

/**
 * Split buffered streaming text into a complete prefix that can be
 * parsed now and a remainder that must stay buffered. A complete
 * block followed by a partial block flushes only the complete part.
 */
export function splitCompleteToolBuffer(text: string): {
  complete: string;
  remainder: string;
} {
  const closer = /<\/\s*(tool_call|computer_use)\s*>/gi;
  let lastEnd = -1;
  for (const m of text.matchAll(closer)) lastEnd = (m.index ?? 0) + m[0].length;
  if (lastEnd > 0) {
    const rest = text.slice(lastEnd);
    if (!couldBeToolMarker(rest)) return { complete: text, remainder: "" };
    return { complete: text.slice(0, lastEnd), remainder: rest };
  }
  // Bare JSON object complete when braces balance outside strings.
  const bare = text.search(/\{\s*"name"\s*:\s*"computer_use"/);
  if (bare >= 0) {
    let depth = 0,
      inString = false,
      escaped = false;
    for (let i = bare; i < text.length; i++) {
      const ch = text[i];
      if (escaped) escaped = false;
      else if (ch === "\\" && inString) escaped = true;
      else if (ch === '"') inString = !inString;
      else if (!inString && ch === "{") depth++;
      else if (!inString && ch === "}" && --depth === 0) {
        const rest = text.slice(i + 1);
        return couldBeToolMarker(rest)
          ? { complete: text.slice(0, i + 1), remainder: rest }
          : { complete: text, remainder: "" };
      }
    }
  }
  return { complete: "", remainder: text };
}

/** True when buffered streaming text holds a complete block to flush. */
export function isCompleteToolBuffer(text: string): boolean {
  return splitCompleteToolBuffer(text).complete.length > 0;
}

export function translateNativeComputerUse(args: Record<string, unknown>): {
  text: string;
  toolCalls: ToolCalls;
} {
  let raw: unknown = args.arguments ?? args.parameters ?? args.args ?? args;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return {
        text: "",
        toolCalls: [
          invalidCall(
            "computer_use arguments were a string that is not valid JSON. Send arguments as a JSON object and retry.",
          ),
        ],
      };
    }
  }
  const translated = translateComputerUse(
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {},
  );
  return { text: translated.text ?? "", toolCalls: translated.calls };
}

// Some local models emit tool calls as XML text instead of native
// tool_calls. Parse those into real tool calls so the agent loop can
// execute them. Closed and unclosed tool_call, bare computer_use,
// JSON and BEGIN_ARG forms are all recognized; recognized but invalid
// blocks fail closed as a recoverable validation error, markers never
// leak as assistant text, ordinary prose is preserved.
function parseXmlToolCallsInner(content: string): {
  text: string;
  toolCalls: ToolCalls;
  transformed: boolean;
} {
  const toolCalls: ToolCalls = [];
  const textParts: string[] = [];
  const terminalParts: string[] = [];
  let transformed = false;
  const pushTranslated = (translated: Translated) => {
    toolCalls.push(...translated.calls);
    if (translated.text) terminalParts.push(translated.text);
  };

  const handleComputerUse = (body: string) => {
    transformed = true;
    const args = computerUseArgsFromBody(body);
    if (!args) {
      toolCalls.push(
        invalidCall(
          "Could not parse that computer_use block. Retry with a valid action, for example screenshot, or a JSON computer_use call.",
        ),
      );
      return;
    }
    if (typeof args.__parseError === "string") {
      toolCalls.push(invalidCall(args.__parseError));
      return;
    }
    pushTranslated(translateComputerUse(args));
  };

  const handleToolCallInner = (inner: string) => {
    const fn = inner.match(
      /<function=([A-Za-z0-9_.-]+)>([\s\S]*?)(?:<\/function>|$)/,
    );
    if (fn) {
      transformed = true;
      const args: Record<string, string> = {};
      for (const m of fn[2].matchAll(
        /<parameter=([A-Za-z0-9_.-]+)>([\s\S]*?)(?:<\/parameter>|$)/g,
      )) {
        args[m[1]] = m[2].trim();
      }
      if (fn[1] === "computer_use") {
        pushTranslated(translateComputerUse(args));
        return;
      }
      if (!inner.includes("</function>")) {
        textParts.push(
          "The model sent an incomplete tool call, so it was ignored. Retry with one complete tool call.",
        );
        return;
      }
      toolCalls.push(makeCall(fn[1], args));
      return;
    }
    const cu = inner.match(
      /<\s*computer_use\b[^>]*>([\s\S]*?)(?:<\/\s*computer_use\s*>|$)/i,
    );
    if (cu) {
      const outside = inner.replace(cu[0], "").trim();
      if (outside) {
        transformed = true;
        toolCalls.push(
          invalidCall(
            "computer_use block contained extra content beside the action. Send one computer_use action alone and retry.",
          ),
        );
        return;
      }
      handleComputerUse(cu[1]);
      return;
    }
    if (/BEGIN_?ARGS?\b/i.test(inner)) {
      handleComputerUse(inner);
      return;
    }
    try {
      const parsed = JSON.parse(inner.trim());
      if (parsed?.name === "computer_use") {
        transformed = true;
        const native = translateNativeComputerUse(parsed);
        toolCalls.push(...native.toolCalls);
        if (native.text) terminalParts.push(native.text);
        return;
      }
      if (parsed?.name) {
        transformed = true;
        toolCalls.push(
          makeCall(parsed.name, parsed.arguments ?? parsed.parameters ?? {}),
        );
        return;
      }
      if (parsed?.action) {
        handleComputerUse(inner);
        return;
      }
    } catch {
      // Recognized tool_call block with unparseable body: fail closed.
    }
    transformed = true;
    textParts.push(
      "The model sent a malformed tool call, so it was ignored. Retry with one complete, well-formed tool call or plain text.",
    );
  };

  let rest = content;
  for (;;) {
    const marker = rest.match(/<\s*(tool_call|computer_use)\b[^>]*>/i);
    if (!marker || marker.index === undefined) {
      if (/^\s*BEGIN_?ARGS?\s*[:=]?\s*action\b/i.test(rest)) {
        handleComputerUse(rest);
        break;
      }
      // Bare JSON computer_use object, optionally followed by a stray
      // closing tag, as emitted live by a non-tool model.
      const bare = rest.match(/\{\s*"name"\s*:\s*"computer_use"/);
      if (bare && bare.index !== undefined) {
        textParts.push(rest.slice(0, bare.index));
        let depth = 0;
        let end = -1;
        let inString = false;
        let escaped = false;
        for (let i = bare.index; i < rest.length; i++) {
          const ch = rest[i];
          if (escaped) escaped = false;
          else if (ch === "\\" && inString) escaped = true;
          else if (ch === '"') inString = !inString;
          else if (!inString && ch === "{") depth++;
          else if (!inString && ch === "}" && --depth === 0) {
            end = i + 1;
            break;
          }
        }
        if (end === -1) {
          handleToolCallInner(rest.slice(bare.index));
          rest = "";
        } else {
          handleToolCallInner(rest.slice(bare.index, end));
          rest = rest.slice(end).replace(/^\s*<\/\s*tool_call\s*>/i, "");
        }
        if (!rest) break;
        continue;
      }
      textParts.push(rest.replace(/<\/\s*(tool_call|computer_use)\s*>/gi, ""));
      break;
    }
    textParts.push(rest.slice(0, marker.index));
    const after = rest.slice(marker.index + marker[0].length);
    const closeMatch = (tag: string) => {
      const m = after.match(new RegExp(`</\\s*${tag}\\s*>`, "i"));
      return m && m.index !== undefined
        ? { index: m.index, length: m[0].length }
        : undefined;
    };
    if (marker[1].toLowerCase() === "computer_use") {
      const close = closeMatch("computer_use");
      if (!close) {
        handleComputerUse(after);
        rest = "";
      } else {
        handleComputerUse(after.slice(0, close.index));
        rest = after.slice(close.index + close.length);
      }
    } else {
      const close = closeMatch("tool_call");
      const cuClose = closeMatch("computer_use");
      if (close) {
        handleToolCallInner(after.slice(0, close.index));
        rest = after.slice(close.index + close.length);
      } else if (cuClose) {
        handleToolCallInner(after.slice(0, cuClose.index + cuClose.length));
        rest = after.slice(cuClose.index + cuClose.length);
      } else {
        handleToolCallInner(after);
        rest = "";
      }
    }
    if (!rest) break;
  }

  const joined = textParts.join("\n");
  const mistral = parseMistralToolCalls(joined);
  for (const call of mistral.toolCalls) {
    transformed = true;
    if (call.name === "computer_use") {
      let parsedArgs: Record<string, unknown> = {};
      try {
        parsedArgs = JSON.parse(call.arguments);
      } catch {
        /* invalid below */
      }
      const native = translateNativeComputerUse(parsedArgs);
      toolCalls.push(...native.toolCalls);
      if (native.text) terminalParts.push(native.text);
    } else {
      toolCalls.push({
        type: "function",
        id: `tc_${uuidv4()}`,
        function: { name: call.name, arguments: call.arguments },
      });
    }
  }
  if (terminalParts.length && (toolCalls.length || terminalParts.length > 1)) {
    return {
      text: mistral.text.trim(),
      toolCalls: [
        invalidCall(
          "terminate or question must be the only action in the reply. No action was executed. Send either the final answer alone or one action and retry.",
        ),
      ],
      transformed: true,
    };
  }
  return {
    text: [mistral.text.trim(), ...terminalParts]
      .filter(Boolean)
      .join("\n")
      .trim(),
    toolCalls,
    transformed,
  };
}

/**
 * Fence-aware entry: a computer_use example inside a code fence is
 * documentation, not an invocation, and never executes. Invocation
 * outside fences is parsed by the inner state machine.
 */
export function parseXmlToolCalls(content: string): {
  text: string;
  toolCalls: ToolCalls;
  transformed: boolean;
} {
  const fence = /```[\s\S]*?(?:```|$)/g;
  if (!content.includes("```")) return parseXmlToolCallsInner(content);
  const textParts: string[] = [];
  const toolCalls: ToolCalls = [];
  let transformed = false;
  let last = 0;
  for (const m of content.matchAll(fence)) {
    const before = parseXmlToolCallsInner(content.slice(last, m.index));
    if (before.text) textParts.push(before.text);
    toolCalls.push(...before.toolCalls);
    transformed ||= before.transformed;
    textParts.push(m[0]);
    last = (m.index ?? 0) + m[0].length;
  }
  const after = parseXmlToolCallsInner(content.slice(last));
  if (after.text) textParts.push(after.text);
  toolCalls.push(...after.toolCalls);
  transformed ||= after.transformed;
  return { text: textParts.join("\n").trim(), toolCalls, transformed };
}
