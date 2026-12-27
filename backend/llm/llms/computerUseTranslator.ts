import { v4 as uuidv4 } from "uuid";

import {
  MAX_SCROLL_STEPS,
  MAX_WAIT_MS,
} from "@continuedev/shared/contracts/computerControl";
import { KEY_ALIASES } from "@continuedev/shared/contracts/computerControlKeys";

import { AssistantChatMessage } from "../../index.js";

type ToolCalls = NonNullable<AssistantChatMessage["toolCalls"]>;

export function makeCall(name: string, args: Record<string, unknown>) {
  return {
    type: "function" as const,
    id: `tc_${uuidv4()}`,
    function: { name, arguments: JSON.stringify(args) },
  };
}

/** Recoverable validation error: goes through computer_control, never executes input. */
export function invalidCall(message: string) {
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

export type Translated = { calls: ToolCalls; text?: string };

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
export function translateComputerUse(
  args: Record<string, unknown>,
): Translated {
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
