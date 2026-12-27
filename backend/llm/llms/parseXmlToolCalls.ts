import { v4 as uuidv4 } from "uuid";

import {
  MAX_SCROLL_STEPS,
  MAX_WAIT_MS,
} from "@continuedev/shared/contracts/computerControl";
import { parseMistralToolCalls } from "@continuedev/shared/tools/systemMessageTools/mistralToolCalls";

import { AssistantChatMessage } from "../../index.js";

type ToolCalls = NonNullable<AssistantChatMessage["toolCalls"]>;

function makeCall(name: string, args: Record<string, unknown>) {
  return {
    type: "function" as const,
    id: `tc_${uuidv4()}`,
    function: { name, arguments: JSON.stringify(args) },
  };
}

/** Recoverable validation error: goes through computer_control, never executes input. */
function invalidCall(message: string) {
  return makeCall("computer_control", {
    action: "invalid",
    validationError: message.slice(0, 300),
  });
}

// Scroll conversion: computer_use pixels positive means scroll up
// (vertical) or right (horizontal, hscroll). computer_control
// scrollY positive means down, scrollX positive means right.
// Roughly 100 pixels per wheel step, minimum 1 step for any nonzero
// pixels, clamped to the contract cap.
const SCROLL_PIXELS_PER_STEP = 100;
const DEFAULT_WAIT_MS = 1000;
const MAX_VISIT_URL_LENGTH = 500;

const KEY_ALIASES: Record<string, string> = {
  control: "ctrl",
  ctrl: "ctrl",
  alt: "alt",
  shift: "shift",
  meta: "super",
  cmd: "super",
  command: "super",
  super: "super",
  enter: "enter",
  return: "enter",
  tab: "tab",
  escape: "escape",
  esc: "escape",
  space: "space",
  backspace: "backspace",
  delete: "delete",
  del: "delete",
  insert: "insert",
  ins: "insert",
  home: "home",
  end: "end",
  pageup: "pageup",
  pgup: "pageup",
  pagedown: "pagedown",
  pgdn: "pagedown",
  arrowup: "up",
  arrowdown: "down",
  arrowleft: "left",
  arrowright: "right",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  capslock: "capslock",
  caps_lock: "capslock",
  numlock: "numlock",
  scrolllock: "scrolllock",
  printscreen: "printscreen",
  print_screen: "printscreen",
  prtsc: "printscreen",
  pause: "pause",
  menu: "menu",
  minus: "minus",
  equal: "equal",
  bracketleft: "bracketleft",
  bracketright: "bracketright",
  semicolon: "semicolon",
  apostrophe: "apostrophe",
  comma: "comma",
  period: "period",
  slash: "slash",
  backslash: "backslash",
  grave: "grave",
};

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value.trim());
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function normalizedPoint(
  value: unknown,
): { x: number; y: number; coordinateSpace: "normalized-1000" } | undefined {
  let x: number | undefined;
  let y: number | undefined;
  if (Array.isArray(value) && value.length === 2) {
    x = asNumber(value[0]);
    y = asNumber(value[1]);
  } else if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    x = asNumber(o.x);
    y = asNumber(o.y);
  } else if (typeof value === "string") {
    const labeledX = value.match(/"?x"?\s*[:=]\s*(-?\d+(?:\.\d+)?)/i);
    const labeledY = value.match(/"?y"?\s*[:=]\s*(-?\d+(?:\.\d+)?)/i);
    if (labeledX && labeledY) {
      x = Number(labeledX[1]);
      y = Number(labeledY[1]);
    } else {
      const nums = value.match(/-?\d+(?:\.\d+)?/g);
      if (nums?.length === 2) {
        x = Number(nums[0]);
        y = Number(nums[1]);
      }
    }
  }
  if (
    x === undefined ||
    y === undefined ||
    x < 0 ||
    x > 1000 ||
    y < 0 ||
    y > 1000
  ) {
    return undefined;
  }
  return { x, y, coordinateSpace: "normalized-1000" };
}

function normalizeKeys(raw: unknown): { keys: string[] } | { error: string } {
  const tokens: string[] = [];
  const push = (value: unknown): boolean => {
    if (typeof value !== "string") return false;
    for (const part of value.split(/[+,\s]+/)) {
      if (part.trim()) tokens.push(part.trim());
    }
    return true;
  };
  if (Array.isArray(raw)) {
    for (const item of raw)
      if (!push(item)) return { error: "Keys must be named strings." };
  } else if (!push(raw)) {
    return { error: "Key action needs named keys." };
  }
  if (!tokens.length) return { error: "Key action needs named keys." };
  const keys: string[] = [];
  for (const token of tokens) {
    const lower = token.toLowerCase();
    const mapped =
      KEY_ALIASES[lower] ??
      (/^[a-z0-9]$/.test(lower) || /^f([1-9]|1[0-2])$/.test(lower)
        ? lower
        : undefined);
    if (!mapped)
      return {
        error: `Unknown key: ${token}. Use a named key such as ctrl, enter, tab, f5, or a single letter.`,
      };
    if (!keys.includes(mapped)) keys.push(mapped);
  }
  return { keys };
}

type Translated = { calls: ToolCalls; text?: string };

function err(message: string): Translated {
  return { calls: [invalidCall(message)] };
}

/**
 * Translate a text `computer_use` call into existing `computer_control`,
 * so lease, action-class policy, per-action confirmation, and audit
 * still apply. Invalid or unsupported actions become a recoverable
 * computer_control validation error, never a silent drop and never
 * executed input.
 */
function translateComputerUse(args: Record<string, unknown>): Translated {
  const action =
    typeof args.action === "string" ? args.action.trim().toLowerCase() : "";
  const point = normalizedPoint(args.coordinate ?? args.coordinates);
  const control = (a: Record<string, unknown>) =>
    makeCall("computer_control", a);
  const needPoint = () =>
    err(
      `Invalid coordinate for ${action || "computer_use"}: use [x, y] with each value 0 to 1000. Take a screenshot, recompute coordinates, and retry.`,
    );
  switch (action) {
    case "screenshot":
      return { calls: [control({ action: "screenshot" })] };
    case "mouse_move":
    case "move":
      return point
        ? { calls: [control({ action: "move", ...point })] }
        : needPoint();
    case "left_click":
    case "right_click":
    case "middle_click":
    case "double_click":
    case "triple_click":
      return point
        ? {
            calls: [
              control({
                action: "click",
                ...point,
                button:
                  action === "right_click"
                    ? "right"
                    : action === "middle_click"
                      ? "middle"
                      : "left",
                clickCount:
                  action === "triple_click"
                    ? 3
                    : action === "double_click"
                      ? 2
                      : 1,
                targetSensitivity: "unknown",
              }),
            ],
          }
        : needPoint();
    case "scroll":
    case "hscroll": {
      if (!point) return needPoint();
      const pixels = asNumber(args.pixels ?? args.amount ?? args.delta);
      if (pixels === undefined) {
        return err(
          "Invalid scroll: pixels must be a finite number. Retry with a nonzero pixel amount.",
        );
      }
      if (pixels === 0) {
        return err(
          "Invalid scroll: pixels is 0, so nothing would scroll. Retry with a nonzero pixel amount.",
        );
      }
      const magnitude = Math.min(
        MAX_SCROLL_STEPS,
        Math.max(1, Math.round(Math.abs(pixels) / SCROLL_PIXELS_PER_STEP)),
      );
      // Vertical: positive pixels = up = negative scrollY.
      // Horizontal: positive pixels = right = positive scrollX.
      const steps = pixels > 0 ? magnitude : -magnitude;
      return {
        calls: [
          control({
            action: "scroll",
            ...point,
            ...(action === "hscroll"
              ? { scrollX: steps }
              : { scrollY: -steps }),
          }),
        ],
      };
    }
    case "type": {
      const text = typeof args.text === "string" ? args.text : "";
      return text.length > 0
        ? { calls: [control({ action: "type", text })] }
        : err(
            "Invalid type action: text is empty. Retry with the text to type.",
          );
    }
    case "key": {
      const normalized = normalizeKeys(args.keys ?? args.key);
      return "error" in normalized
        ? err(normalized.error)
        : { calls: [control({ action: "key", keys: normalized.keys })] };
    }
    case "visit_url": {
      const url = typeof args.url === "string" ? args.url.trim() : "";
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return err(
          "Invalid visit_url: URL could not be parsed. Retry with a full http or https URL.",
        );
      }
      if (
        (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
        parsed.href.length > MAX_VISIT_URL_LENGTH ||
        parsed.username ||
        parsed.password ||
        /[\s\u0000-\u001f\u007f]/.test(url)
      ) {
        return err(
          "Invalid visit_url: only http/https URLs up to 500 characters, without credentials, whitespace, or control characters.",
        );
      }
      // One prevalidated sequence, one confirmation and audit path.
      // Assumes the focused window is a browser where Ctrl+L focuses
      // the address bar (true on most browsers, not universal). The
      // desktop executor preserves the resolved target window through
      // every step and reports partial failure explicitly.
      return {
        calls: [
          control({
            action: "sequence",
            purpose: "visit-url",
            sequence: [
              { step: "key", keys: ["ctrl", "l"] },
              { step: "type", text: parsed.href },
              { step: "key", keys: ["enter"] },
            ],
            reason: "visit_url via browser address bar (Ctrl+L)",
          }),
        ],
      };
    }
    case "history_back":
      return { calls: [control({ action: "key", keys: ["alt", "left"] })] };
    case "wait": {
      // Units are by field name only: seconds/time/durationSeconds are
      // seconds, ms/waitMs/milliseconds/duration are milliseconds.
      // Invalid or over-cap values are a recoverable error, never a
      // silent default or clamp.
      const fields: Array<[string, unknown, number]> = [
        ["seconds", args.seconds, 1000],
        ["time", args.time, 1000],
        ["durationSeconds", args.durationSeconds, 1000],
        ["ms", args.ms, 1],
        ["waitMs", args.waitMs, 1],
        ["milliseconds", args.milliseconds, 1],
        ["duration", args.duration, 1],
      ];
      let waitMs = DEFAULT_WAIT_MS;
      for (const [name, raw, factor] of fields) {
        if (raw === undefined) continue;
        const value = asNumber(raw);
        if (value === undefined || value < 0 || value * factor > MAX_WAIT_MS) {
          return err(
            `Invalid wait: ${name} must be a finite number from 0 to ${MAX_WAIT_MS / factor} (${name === "duration" || factor === 1 ? "milliseconds" : "seconds"}). Retry with a valid wait.`,
          );
        }
        waitMs = Math.round(value * factor);
        break;
      }
      // Real bounded wait in the desktop executor, then the usual
      // post-action screenshot verifies the visible state.
      return { calls: [control({ action: "wait", waitMs })] };
    }
    case "terminate": {
      const answer =
        typeof args.answer === "string"
          ? args.answer
          : typeof args.text === "string"
            ? args.text
            : "";
      return {
        calls: [],
        text: answer.trim()
          ? answer
          : "Task ended without an answer. No further action was taken.",
      };
    }
    case "ask_user_question":
    case "read_page_answer_question":
    case "question": {
      const question =
        typeof args.question === "string"
          ? args.question
          : typeof args.text === "string"
            ? args.text
            : "";
      return {
        calls: [],
        text: question.trim()
          ? question
          : "I need more information from you before continuing. What should I do next?",
      };
    }
    default:
      return err(
        `Unsupported computer_use action: ${action || "(missing)"}. Use screenshot, move, left_click, right_click, middle_click, double_click, triple_click, type, key, scroll, hscroll, visit_url, history_back, wait, question, or terminate.`,
      );
  }
}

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
        (joined.startsWith('"') && !(joined.length > 1 && joined.endsWith('"'))) ||
        (joined.startsWith("'") && !(joined.length > 1 && joined.endsWith("'")));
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
          try { raw = JSON.parse(raw); } catch { return { __parseError: "computer_use arguments were a string that is not valid JSON. Send arguments as a JSON object and retry." }; }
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
  ) return true;
  const markers = ["<tool_call>", "<computer_use>", "[TOOL_CALLS]", '{"name":"computer_use"'];
  for (let len = 1; len <= text.length; len++) {
    const suffix = text.slice(-len);
    if (markers.some((m) => m.length > len && m.startsWith(suffix))) return true;
    if (len > 32) break;
  }
  return false;
}

/**
 * Split buffered streaming text into a complete prefix that can be
 * parsed now and a remainder that must stay buffered. A complete
 * block followed by a partial block flushes only the complete part.
 */
export function splitCompleteToolBuffer(text: string): { complete: string; remainder: string } {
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
    let depth = 0, inString = false, escaped = false;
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

export function translateNativeComputerUse(args: Record<string, unknown>): { text: string; toolCalls: ToolCalls } {
  let raw: unknown = args.arguments ?? args.parameters ?? args.args ?? args;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { return { text: "", toolCalls: [invalidCall("computer_use arguments were a string that is not valid JSON. Send arguments as a JSON object and retry.")] }; }
  }
  const translated = translateComputerUse(raw && typeof raw === "object" ? raw as Record<string, unknown> : {});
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
        textParts.push("The model sent an incomplete tool call, so it was ignored. Retry with one complete tool call.");
        return;
      }
      toolCalls.push(makeCall(fn[1], args));
      return;
    }
    const cu = inner.match(/<\s*computer_use\b[^>]*>([\s\S]*?)(?:<\/\s*computer_use\s*>|$)/i);
    if (cu) {
      const outside = inner.replace(cu[0], "").trim();
      if (outside) {
        transformed = true;
        toolCalls.push(invalidCall("computer_use block contained extra content beside the action. Send one computer_use action alone and retry."));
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
      return m && m.index !== undefined ? { index: m.index, length: m[0].length } : undefined;
    };
    if (marker[1].toLowerCase() === "computer_use") {
      const close = closeMatch("computer_use");
      if (!close) { handleComputerUse(after); rest = ""; }
      else { handleComputerUse(after.slice(0, close.index)); rest = after.slice(close.index + close.length); }
    } else {
      const close = closeMatch("tool_call");
      const cuClose = closeMatch("computer_use");
      if (close) { handleToolCallInner(after.slice(0, close.index)); rest = after.slice(close.index + close.length); }
      else if (cuClose) {
        handleToolCallInner(after.slice(0, cuClose.index + cuClose.length));
        rest = after.slice(cuClose.index + cuClose.length);
      } else { handleToolCallInner(after); rest = ""; }
    }
    if (!rest) break;
  }

  const joined = textParts.join("\n");
  const mistral = parseMistralToolCalls(joined);
  for (const call of mistral.toolCalls) {
    transformed = true;
    if (call.name === "computer_use") {
      let parsedArgs: Record<string, unknown> = {};
      try { parsedArgs = JSON.parse(call.arguments); } catch { /* invalid below */ }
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
      toolCalls: [invalidCall("terminate or question must be the only action in the reply. No action was executed. Send either the final answer alone or one action and retry.")],
      transformed: true,
    };
  }
  return {
    text: [mistral.text.trim(), ...terminalParts].filter(Boolean).join("\n").trim(),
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
