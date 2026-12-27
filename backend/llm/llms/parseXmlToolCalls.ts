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
    const nums = value.match(/-?\d+(?:\.\d+)?/g);
    if (nums?.length === 2) {
      x = Number(nums[0]);
      y = Number(nums[1]);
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
                targetSensitivity: "ordinary",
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
        url.length > MAX_VISIT_URL_LENGTH ||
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
      const seconds = asNumber(
        args.seconds ?? args.durationSeconds ?? args.time,
      );
      const rawMs =
        asNumber(args.ms ?? args.waitMs ?? args.milliseconds) ??
        (seconds !== undefined ? seconds * 1000 : asNumber(args.duration));
      const waitMs = Math.min(
        MAX_WAIT_MS,
        Math.max(0, Math.round(rawMs ?? DEFAULT_WAIT_MS)),
      );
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
        `Unsupported computer_use action: ${action || "(missing)"}. Use screenshot, click, type, key, scroll, visit_url, wait, or terminate.`,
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
  const flush = () => {
    if (currentKey) {
      args[currentKey] = unquote(currentLines.join("\n").trim());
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
      flush();
      continue;
    }
    if (currentKey) {
      currentLines.push(rawLine);
      continue;
    }
    const plain = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*[:=]\s*(.+)$/);
    if (plain && !(plain[1].toLowerCase() in args)) {
      args[plain[1].toLowerCase()] = unquote(plain[2]);
    }
  }
  flush();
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
        const raw =
          parsed.arguments ?? parsed.parameters ?? parsed.args ?? parsed;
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
  if (text.includes("<tool_call") || text.includes("<computer_use")) {
    return true;
  }
  const markers = ["<tool_call>", "<computer_use>"];
  for (
    let len = 1;
    len < Math.max(...markers.map((m) => m.length)) && len <= text.length;
    len++
  ) {
    const suffix = text.slice(-len);
    if (markers.some((m) => m.startsWith(suffix))) return true;
  }
  return false;
}

/** True when buffered streaming text holds a complete block to flush. */
export function isCompleteToolBuffer(text: string): boolean {
  // Only explicit closers flush early; unclosed blocks flush at
  // stream end through the final parser.
  return text.includes("</tool_call>") || text.includes("</computer_use>");
}

// Some local models emit tool calls as XML text instead of native
// tool_calls. Parse those into real tool calls so the agent loop can
// execute them. Closed and unclosed tool_call, bare computer_use,
// JSON and BEGIN_ARG forms are all recognized; recognized but invalid
// blocks fail closed as a recoverable validation error, markers never
// leak as assistant text, ordinary prose is preserved.
export function parseXmlToolCalls(content: string): {
  text: string;
  toolCalls: ToolCalls;
  transformed: boolean;
} {
  const toolCalls: ToolCalls = [];
  const textParts: string[] = [];
  let transformed = false;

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
    const translated = translateComputerUse(args);
    toolCalls.push(...translated.calls);
    if (translated.text) textParts.push(translated.text);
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
      toolCalls.push(makeCall(fn[1], args));
      return;
    }
    const cu = inner.match(/<computer_use>([\s\S]*?)(?:<\/computer_use>|$)/);
    if (cu) {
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
        const rawArgs = parsed.arguments ?? parsed.parameters ?? {};
        const translated = translateComputerUse(
          rawArgs && typeof rawArgs === "object" ? rawArgs : {},
        );
        toolCalls.push(...translated.calls);
        if (translated.text) textParts.push(translated.text);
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
    toolCalls.push(
      invalidCall(
        "Could not parse that tool_call block. Retry with a valid computer_use action or plain text.",
      ),
    );
  };

  let rest = content;
  for (;;) {
    const marker = rest.match(/<tool_call>|<computer_use>/);
    if (!marker || marker.index === undefined) {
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
          rest = rest.slice(end).replace(/^\s*<\/tool_call>/, "");
        }
        if (!rest) break;
        continue;
      }
      textParts.push(rest.replace(/<\/tool_call>|<\/computer_use>/g, ""));
      break;
    }
    textParts.push(rest.slice(0, marker.index));
    const after = rest.slice(marker.index + marker[0].length);
    if (marker[0] === "<computer_use>") {
      const close = after.indexOf("</computer_use>");
      if (close === -1) {
        handleComputerUse(after);
        rest = "";
      } else {
        handleComputerUse(after.slice(0, close));
        rest = after.slice(close + "</computer_use>".length);
      }
    } else {
      const close = after.indexOf("</tool_call>");
      const cuClose = after.indexOf("</computer_use>");
      if (close !== -1) {
        handleToolCallInner(after.slice(0, close));
        rest = after.slice(close + "</tool_call>".length);
      } else if (cuClose !== -1) {
        // Unclosed tool_call wrapping a closed computer_use: prose
        // after the computer_use close is preserved.
        handleToolCallInner(after.slice(0, cuClose + "</computer_use>".length));
        rest = after.slice(cuClose + "</computer_use>".length);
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
    toolCalls.push({
      type: "function",
      id: `tc_${uuidv4()}`,
      function: { name: call.name, arguments: call.arguments },
    });
  }
  return {
    text: mistral.text.trim(),
    toolCalls,
    transformed,
  };
}
