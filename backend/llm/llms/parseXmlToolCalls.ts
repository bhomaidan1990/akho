import { v4 as uuidv4 } from "uuid";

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

const KEY_ALIASES: Record<string, string> = {
  control: "ctrl",
  ctrl: "ctrl",
  alt: "alt",
  shift: "shift",
  meta: "meta",
  cmd: "meta",
  command: "meta",
  super: "meta",
  enter: "enter",
  return: "enter",
  tab: "tab",
  escape: "escape",
  esc: "escape",
  space: "space",
  backspace: "backspace",
  delete: "delete",
  insert: "insert",
  home: "home",
  end: "end",
  pageup: "pageup",
  pagedown: "pagedown",
  arrowup: "up",
  arrowdown: "down",
  arrowleft: "left",
  arrowright: "right",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
};

function normalizedPoint(
  value: unknown,
): { x: number; y: number; coordinateSpace: "normalized-1000" } | undefined {
  if (!Array.isArray(value) || value.length !== 2) return undefined;
  const [x, y] = value;
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    x < 0 ||
    x > 1000 ||
    y < 0 ||
    y > 1000
  ) {
    return undefined;
  }
  return { x, y, coordinateSpace: "normalized-1000" };
}

/**
 * Translate a text `computer_use` call (the format computer-use models
 * without native tool calling emit, coordinates in 0-1000 space) into
 * the existing `computer_control` tool, so lease, action-class policy,
 * per-action confirmation, and audit all still apply. Returns null for
 * anything invalid or unsupported: fail closed, never guess.
 */
function translateComputerUse(
  args: Record<string, unknown>,
): { calls: ToolCalls; text?: string } | null {
  const action = typeof args.action === "string" ? args.action : "";
  const point = normalizedPoint(args.coordinate);
  const control = (a: Record<string, unknown>) =>
    makeCall("computer_control", a);
  switch (action) {
    case "screenshot":
      return { calls: [control({ action: "screenshot" })] };
    case "mouse_move":
    case "move":
      return point ? { calls: [control({ action: "move", ...point })] } : null;
    case "left_click":
    case "right_click":
    case "double_click":
    case "triple_click":
      return point
        ? {
            calls: [
              control({
                action: "click",
                ...point,
                button: action === "right_click" ? "right" : "left",
                clickCount: action === "double_click" ? 2 : 1,
                targetSensitivity: "ordinary",
              }),
            ],
          }
        : null;
    case "scroll":
    case "hscroll": {
      if (!point || typeof args.pixels !== "number") return null;
      // computer_use pixels: positive scrolls up. computer_control
      // steps: positive scrollY scrolls down. Roughly 100 units a step.
      const steps = Math.max(
        -50,
        Math.min(
          50,
          Math.round(-args.pixels / 100) ||
            (args.pixels ? -Math.sign(args.pixels) : 0),
        ),
      );
      if (!steps) return null;
      return {
        calls: [
          control({
            action: "scroll",
            ...point,
            ...(action === "hscroll"
              ? { scrollX: -steps }
              : { scrollY: steps }),
          }),
        ],
      };
    }
    case "type":
      return typeof args.text === "string" && args.text.length > 0
        ? { calls: [control({ action: "type", text: args.text })] }
        : null;
    case "key": {
      const raw = Array.isArray(args.keys)
        ? args.keys
        : typeof args.keys === "string"
          ? [args.keys]
          : [];
      const keys = raw.map((k) =>
        typeof k === "string"
          ? (KEY_ALIASES[k.trim().toLowerCase()] ??
            (/^[a-z0-9]$/i.test(k.trim()) ? k.trim().toLowerCase() : ""))
          : "",
      );
      return keys.length && keys.every(Boolean)
        ? { calls: [control({ action: "key", keys })] }
        : null;
    }
    case "visit_url": {
      const url = typeof args.url === "string" ? args.url.trim() : "";
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return null;
      }
      if (
        (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
        url.length > 500
      ) {
        return null;
      }
      // Browser address bar navigation with plain keyboard actions,
      // each still confirmed and audited like any other action.
      return {
        calls: [
          control({ action: "key", keys: ["ctrl", "l"] }),
          control({ action: "type", text: url }),
          control({ action: "key", keys: ["enter"] }),
        ],
      };
    }
    case "history_back":
      return { calls: [control({ action: "key", keys: ["alt", "left"] })] };
    case "wait":
      return { calls: [control({ action: "screenshot" })] };
    case "terminate":
      return {
        calls: [],
        text: typeof args.answer === "string" ? args.answer : "",
      };
    case "ask_user_question":
    case "read_page_answer_question":
      return {
        calls: [],
        text: typeof args.question === "string" ? args.question : "",
      };
    default:
      return null;
  }
}

/**
 * Parse the BEGIN_ARG text form some models emit instead of JSON:
 * <computer_use>
 * BEGIN_ARG: action
 * visit_url
 * END_ARG
 * URL: https://example.com
 * </computer_use>
 */
function parseBeginArgComputerUse(
  inner: string,
): Record<string, unknown> | undefined {
  const block = inner.match(/<computer_use>([\s\S]*?)<\/computer_use>/);
  if (!block) return undefined;
  const body = block[1];
  const args: Record<string, unknown> = {};
  for (const m of body.matchAll(
    /BEGIN_ARG:\s*([A-Za-z_]+)\s*\n([\s\S]*?)\nEND_ARG/g,
  )) {
    args[m[1]] = m[2].trim();
  }
  for (const m of body.matchAll(/^([A-Za-z_]+):\s*(.+)$/gm)) {
    const key = m[1].toLowerCase();
    if (!(key in args)) args[key] = m[2].trim();
  }
  if (typeof args.coordinate === "string") {
    const nums = (args.coordinate as string).match(/-?\d+(?:\.\d+)?/g);
    if (nums?.length === 2) args.coordinate = nums.map(Number);
  }
  if (typeof args.pixels === "string") args.pixels = Number(args.pixels);
  if (typeof args.keys === "string") {
    args.keys = (args.keys as string).split(/[+,]/).map((k) => k.trim());
  }
  return typeof args.action === "string" ? args : undefined;
}

// Some local models emit tool calls as XML text instead of native
// tool_calls, e.g.
// <tool_call><function=read><parameter=path>package.json</parameter>
// </function></tool_call>
// Parse those into real tool calls so the agent loop can execute them.
export function parseXmlToolCalls(content: string): {
  text: string;
  toolCalls: ToolCalls;
} {
  const toolCalls: ToolCalls = [];
  const extraText: string[] = [];
  const handleInner = (match: string, inner: string): string => {
    const fn = inner.match(
      /<function=([A-Za-z0-9_.-]+)>([\s\S]*?)<\/function>/,
    );
    if (fn) {
      const args: Record<string, string> = {};
      for (const m of fn[2].matchAll(
        /<parameter=([A-Za-z0-9_.-]+)>([\s\S]*?)<\/parameter>/g,
      )) {
        args[m[1]] = m[2].trim();
      }
      toolCalls.push(makeCall(fn[1], args));
      return "";
    }
    const beginArg = parseBeginArgComputerUse(inner);
    if (beginArg) {
      const translated = translateComputerUse(beginArg);
      if (translated) {
        toolCalls.push(...translated.calls);
        if (translated.text) extraText.push(translated.text);
        return "";
      }
      return "";
    }
    try {
      const parsed = JSON.parse(inner.trim());
      if (parsed?.name) {
        const rawArgs = parsed.arguments ?? parsed.parameters ?? {};
        if (parsed.name === "computer_use") {
          const translated = translateComputerUse(
            rawArgs && typeof rawArgs === "object" ? rawArgs : {},
          );
          if (translated) {
            toolCalls.push(...translated.calls);
            if (translated.text) extraText.push(translated.text);
          }
          return "";
        }
        toolCalls.push(makeCall(parsed.name, rawArgs));
        return "";
      }
    } catch {
      // Not JSON either; leave the text untouched.
    }
    return match;
  };
  let xmlText = content.replace(
    /<tool_call>([\s\S]*?)<\/tool_call>/g,
    handleInner,
  );
  // Unclosed trailing tool_call, as emitted in the live Molmo session:
  // the block runs to the end of the message.
  xmlText = xmlText.replace(
    /<tool_call>([\s\S]*<computer_use>[\s\S]*)$/,
    (match, inner: string) => handleInner(match, inner),
  );
  // Mistral text calls ([TOOL_CALLS]name[ARGS]{...}) get the same
  // treatment: parse into real calls, never leak the marker as content.
  const mistral = parseMistralToolCalls(xmlText);
  for (const call of mistral.toolCalls) {
    toolCalls.push({
      type: "function",
      id: `tc_${uuidv4()}`,
      function: { name: call.name, arguments: call.arguments },
    });
  }
  return {
    text: [mistral.text.trim(), ...extraText].filter(Boolean).join("\n"),
    toolCalls,
  };
}
