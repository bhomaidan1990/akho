import { describe, expect, it } from "vitest";

import { parseXmlToolCalls } from "./parseXmlToolCalls";

function args(call: any) {
  return JSON.parse(call.function.arguments);
}

describe("parseXmlToolCalls computer_use translation", () => {
  it("translates JSON computer_use click with normalized coordinates", () => {
    const parsed = parseXmlToolCalls(
      'Clicking.\n<tool_call>\n{"name":"computer_use","arguments":{"action":"left_click","coordinate":[499.2,934.7]}}\n</tool_call>',
    );
    expect(parsed.toolCalls).toHaveLength(1);
    expect(parsed.toolCalls[0].function?.name).toBe("computer_control");
    expect(args(parsed.toolCalls[0])).toMatchObject({
      action: "click",
      button: "left",
      x: 499.2,
      y: 934.7,
      coordinateSpace: "normalized-1000",
      targetSensitivity: "unknown",
    });
  });

  it("translates unclosed BEGIN_ARG visit_url block from live session", () => {
    const parsed = parseXmlToolCalls(
      "Let me start.\n<tool_call>\n<computer_use>\nBEGIN_ARG: action\nvisit_url\nEND_ARG\nURL: https://www.google.com/travel/flights/\n</computer_use>",
    );
    expect(parsed.toolCalls).toHaveLength(1);
    expect(args(parsed.toolCalls[0]).action).toBe("sequence");
    expect(args(parsed.toolCalls[0]).sequence).toEqual([
      { step: "key", keys: ["ctrl", "l"] },
      { step: "type", text: "https://www.google.com/travel/flights/" },
      { step: "key", keys: ["enter"] },
    ]);
  });

  it("translates type, key, and scroll, rejects invalid coordinates", () => {
    const typed = parseXmlToolCalls(
      '<tool_call>{"name":"computer_use","arguments":{"action":"type","text":"Stuttgart"}}</tool_call>',
    );
    expect(args(typed.toolCalls[0])).toMatchObject({
      action: "type",
      text: "Stuttgart",
    });
    const key = parseXmlToolCalls(
      '<tool_call>{"name":"computer_use","arguments":{"action":"key","keys":["Control","Enter"]}}</tool_call>',
    );
    expect(args(key.toolCalls[0])).toMatchObject({
      action: "key",
      keys: ["ctrl", "enter"],
    });
    const scroll = parseXmlToolCalls(
      '<tool_call>{"name":"computer_use","arguments":{"action":"scroll","coordinate":[500,500],"pixels":-600}}</tool_call>',
    );
    expect(args(scroll.toolCalls[0])).toMatchObject({
      action: "scroll",
      coordinateSpace: "normalized-1000",
    });
    expect(args(scroll.toolCalls[0]).scrollY).toBeGreaterThan(0);
    const bad = parseXmlToolCalls(
      '<tool_call>{"name":"computer_use","arguments":{"action":"left_click","coordinate":[1500,10]}}</tool_call>',
    );
    expect(args(bad.toolCalls[0]).action).toBe("invalid");
  });

  it("turns terminate into plain answer text, no tool call", () => {
    const parsed = parseXmlToolCalls(
      '<tool_call>{"name":"computer_use","arguments":{"action":"terminate","answer":"Cheapest is 164 EUR"}}</tool_call>',
    );
    expect(parsed.toolCalls).toHaveLength(0);
    expect(parsed.text).toContain("164 EUR");
  });
});

describe("computer_use review fixes", () => {
  const wrap = (a: object) =>
    `<tool_call>${JSON.stringify({ name: "computer_use", arguments: a })}</tool_call>`;
  it("triple_click is clickCount 3", () => {
    const p = parseXmlToolCalls(
      wrap({ action: "triple_click", coordinate: [10, 20] }),
    );
    expect(args(p.toolCalls[0]).clickCount).toBe(3);
  });
  it.each([
    [0, null],
    [1, -1],
    [-1, 1],
    [49, -1],
    [50, -1],
    [149, -1],
    [150, -2],
    [100000, -50],
    [-100000, 50],
  ])("scroll pixels %s -> scrollY %s", (pixels, expected) => {
    const p = parseXmlToolCalls(
      wrap({ action: "scroll", coordinate: [1, 1], pixels }),
    );
    if (expected === null) {
      expect(args(p.toolCalls[0]).action).toBe("invalid");
      expect(args(p.toolCalls[0]).validationError).toMatch(/scroll/i);
    } else expect(args(p.toolCalls[0]).scrollY).toBe(expected);
  });
  it("hscroll sign and invalid pixels are recoverable errors", () => {
    const h = parseXmlToolCalls(
      wrap({ action: "hscroll", coordinate: [1, 1], pixels: 600 }),
    );
    expect(args(h.toolCalls[0]).scrollX).toBe(6);
    for (const pixels of ["abc", Number.NaN, null]) {
      const p = parseXmlToolCalls(
        wrap({ action: "scroll", coordinate: [1, 1], pixels }),
      );
      expect(args(p.toolCalls[0]).action).toBe("invalid");
    }
    const s = parseXmlToolCalls(
      wrap({ action: "scroll", coordinate: [1, 1], pixels: "600" }),
    );
    expect(args(s.toolCalls[0]).scrollY).toBe(-6);
  });
  it("visit_url is one sequence, rejects credentials and bad schemes", () => {
    const p = parseXmlToolCalls(
      wrap({ action: "visit_url", url: "https://example.com/a?b=1" }),
    );
    expect(p.toolCalls).toHaveLength(1);
    expect(args(p.toolCalls[0])).toMatchObject({ action: "sequence" });
    expect(args(p.toolCalls[0]).sequence).toEqual([
      { step: "key", keys: ["ctrl", "l"] },
      { step: "type", text: "https://example.com/a?b=1" },
      { step: "key", keys: ["enter"] },
    ]);
    for (const url of [
      "javascript:alert(1)",
      "https://user:pass@example.com",
      "https://exa mple.com",
      "https://example.com/" + "a".repeat(500),
    ]) {
      const bad = parseXmlToolCalls(wrap({ action: "visit_url", url }));
      expect(args(bad.toolCalls[0]).action).toBe("invalid");
    }
  });
  it("key splitting, aliases, dedupe, unknown named in error", () => {
    for (const keys of [
      "ctrl+shift+t",
      "Control, Shift, T",
      ["ctrl shift", "t"],
      ["Control", "ctrl", "t"],
    ]) {
      const p = parseXmlToolCalls(wrap({ action: "key", keys }));
      expect(args(p.toolCalls[0]).keys).toEqual(
        Array.isArray(keys) && keys.length === 3
          ? ["ctrl", "t"]
          : ["ctrl", "shift", "t"],
      );
    }
    const p = parseXmlToolCalls(
      wrap({ action: "key", keys: ["ctrl", "hyperdrive"] }),
    );
    expect(args(p.toolCalls[0]).action).toBe("invalid");
    expect(args(p.toolCalls[0]).validationError).toContain("hyperdrive");
    const f = parseXmlToolCalls(wrap({ action: "key", keys: "F5" }));
    expect(args(f.toolCalls[0]).keys).toEqual(["f5"]);
    const punct = parseXmlToolCalls(wrap({ action: "key", keys: ["minus"] }));
    expect(args(punct.toolCalls[0]).keys).toEqual(["minus"]);
  });
  it("wait is a bounded wait action, not a screenshot", () => {
    expect(
      args(parseXmlToolCalls(wrap({ action: "wait", ms: 250 })).toolCalls[0]),
    ).toMatchObject({ action: "wait", waitMs: 250 });
    expect(
      args(parseXmlToolCalls(wrap({ action: "wait", seconds: 2 })).toolCalls[0])
        .waitMs,
    ).toBe(2000);
    expect(
      args(
        parseXmlToolCalls(wrap({ action: "wait", duration: 99999 }))
          .toolCalls[0],
      ).action,
    ).toBe("invalid");
    expect(
      args(parseXmlToolCalls(wrap({ action: "wait" })).toolCalls[0]).waitMs,
    ).toBe(1000);
  });
  it("terminate and question are final text, empty does not leak or vanish", () => {
    const q = parseXmlToolCalls(
      wrap({ action: "ask_user_question", question: "Which dates?" }),
    );
    expect(q.toolCalls).toHaveLength(0);
    expect(q.text).toBe("Which dates?");
    for (const a of [
      { action: "terminate" },
      { action: "ask_user_question", question: " " },
    ]) {
      const p = parseXmlToolCalls(wrap(a));
      expect(p.text).not.toContain("computer_use");
      expect(p.text.length).toBeGreaterThan(0);
      expect(p.toolCalls).toHaveLength(0);
    }
  });
  it("unclosed and bare blocks parse, malformed recognized blocks error", () => {
    const cases = [
      '<tool_call>{"name":"computer_use","arguments":{"action":"screenshot"}}',
      '<computer_use>{"action":"screenshot"}</computer_use>',
      "<computer_use>BEGIN_ARG: action\nscreenshot\nEND_ARG",
      "Before <tool_call><computer_use>BEGIN_ARG: action\ntype\nEND_ARG\nBEGIN_ARG: text\nhello\nEND_ARG",
    ];
    for (const c of cases) {
      const p = parseXmlToolCalls(c);
      expect(p.toolCalls).toHaveLength(1);
      expect(p.text).not.toContain("computer_use");
      expect(p.text).not.toContain("tool_call");
    }
    const bad = parseXmlToolCalls(
      '<tool_call>{"name":"computer_use","arguments":{"action":"fly"}}</tool_call>',
    );
    expect(args(bad.toolCalls[0]).action).toBe("invalid");
    expect(args(bad.toolCalls[0]).validationError).toContain("fly");
    const prose = parseXmlToolCalls("The price is 100 EUR. No action needed.");
    expect(prose.text).toContain("100 EUR");
    expect(prose.toolCalls).toHaveLength(0);
  });
  it("BEGIN_ARG variants: CRLF, same line, quoted, case, coordinate forms", () => {
    const p = parseXmlToolCalls(
      '<computer_use>\r\nBEGIN_ARG: ACTION = "left_click"\r\nBEGIN_ARG: Coordinate\r\n[500, 250]\r\nEND_ARG\r\n</computer_use>',
    );
    expect(args(p.toolCalls[0])).toMatchObject({
      action: "click",
      x: 500,
      y: 250,
    });
    const q = parseXmlToolCalls(
      '<computer_use>BEGIN_ARG: action\nscroll\nEND_ARG\nBEGIN_ARG: coordinate\n{"x": 10, "y": 20}\nEND_ARG\nBEGIN_ARG: pixels\n-600\nEND_ARG</computer_use>',
    );
    expect(args(q.toolCalls[0])).toMatchObject({
      action: "scroll",
      scrollY: 6,
      x: 10,
    });
    const k = parseXmlToolCalls(
      "<computer_use>BEGIN_ARG: action\nkey\nEND_ARG\nkeys: ctrl+l\n</computer_use>",
    );
    expect(args(k.toolCalls[0]).keys).toEqual(["ctrl", "l"]);
  });
});

describe("live bare JSON form", () => {
  it("bare computer_use JSON with stray closing tag executes, wait time is seconds", () => {
    const p = parseXmlToolCalls(
      'Trying. {"name": "computer_use", "arguments": {"action": "wait", "time": 3}} </tool_call>',
    );
    expect(p.toolCalls).toHaveLength(1);
    expect(args(p.toolCalls[0])).toMatchObject({
      action: "wait",
      waitMs: 3000,
    });
    expect(p.text).not.toContain("computer_use");
    expect(p.text).not.toContain("tool_call");
  });
});

describe("followup issues 110 111 114", () => {
  const wrap = (a: object) =>
    `<tool_call>${JSON.stringify({ name: "computer_use", arguments: a })}</tool_call>`;
  it("function and Mistral computer_use translate, never native computer_use", () => {
    const fn = parseXmlToolCalls(
      "<tool_call><function=computer_use><parameter=action>left_click</parameter><parameter=coordinate>[500,250]</parameter></function></tool_call>",
    );
    expect(fn.toolCalls[0].function?.name).toBe("computer_control");
    expect(args(fn.toolCalls[0])).toMatchObject({
      action: "click",
      x: 500,
      targetSensitivity: "unknown",
    });
    const mi = parseXmlToolCalls(
      '[TOOL_CALLS]computer_use[ARGS]{"action":"visit_url","url":"https://example.com/"}',
    );
    expect(mi.toolCalls[0].function?.name).toBe("computer_control");
    expect(args(mi.toolCalls[0])).toMatchObject({
      action: "sequence",
      purpose: "visit-url",
    });
  });
  it("stringified arguments parse, terminate mixed fails closed, quoted markers do not execute", () => {
    const s = parseXmlToolCalls(
      '<tool_call>{"name":"computer_use","arguments":"{\\"action\\":\\"screenshot\\"}"}</tool_call>',
    );
    expect(args(s.toolCalls[0]).action).toBe("screenshot");
    const mixed = parseXmlToolCalls(
      wrap({ action: "terminate", answer: "done" }) +
        wrap({ action: "left_click", coordinate: [1, 2] }),
    );
    expect(mixed.toolCalls).toHaveLength(1);
    expect(args(mixed.toolCalls[0]).action).toBe("invalid");
    const quoted = parseXmlToolCalls(
      'Example only:\n```\n<computer_use>{"action":"screenshot"}</computer_use>\n```',
    );
    expect(quoted.toolCalls).toHaveLength(0);
    expect(quoted.text).toContain("Example only");
  });
  it("duplicate BEGIN_ARG and invalid wait are recoverable errors, duration is ms", () => {
    const dup = parseXmlToolCalls(
      "<computer_use>BEGIN_ARG: action\nscreenshot\nEND_ARG\nBEGIN_ARG: action\nleft_click\nEND_ARG</computer_use>",
    );
    expect(args(dup.toolCalls[0]).action).toBe("invalid");
    expect(args(dup.toolCalls[0]).validationError).toContain("Duplicate");
    for (const a of [
      { action: "wait", seconds: -1 },
      { action: "wait", seconds: 30 },
      { action: "wait", time: "soon" },
    ]) {
      expect(args(parseXmlToolCalls(wrap(a)).toolCalls[0]).action).toBe(
        "invalid",
      );
    }
    expect(
      args(
        parseXmlToolCalls(wrap({ action: "wait", duration: 250 })).toolCalls[0],
      ).waitMs,
    ).toBe(250);
  });
  it("visit_url typed href length is checked after normalization", () => {
    const url = "https://example.com/" + "é".repeat(200);
    expect(
      args(parseXmlToolCalls(wrap({ action: "visit_url", url })).toolCalls[0])
        .action,
    ).toBe("invalid");
  });
});
