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
      targetSensitivity: "ordinary",
    });
  });

  it("translates unclosed BEGIN_ARG visit_url block from live session", () => {
    const parsed = parseXmlToolCalls(
      "Let me start.\n<tool_call>\n<computer_use>\nBEGIN_ARG: action\nvisit_url\nEND_ARG\nURL: https://www.google.com/travel/flights/\n</computer_use>",
    );
    expect(parsed.toolCalls.map((c) => c.function?.name)).toEqual([
      "computer_control",
      "computer_control",
      "computer_control",
    ]);
    expect(args(parsed.toolCalls[0])).toMatchObject({
      action: "key",
      keys: ["ctrl", "l"],
    });
    expect(args(parsed.toolCalls[1])).toMatchObject({
      action: "type",
      text: "https://www.google.com/travel/flights/",
    });
    expect(args(parsed.toolCalls[2])).toMatchObject({
      action: "key",
      keys: ["enter"],
    });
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
    expect(bad.toolCalls).toHaveLength(0);
  });

  it("turns terminate into plain answer text, no tool call", () => {
    const parsed = parseXmlToolCalls(
      '<tool_call>{"name":"computer_use","arguments":{"action":"terminate","answer":"Cheapest is 164 EUR"}}</tool_call>',
    );
    expect(parsed.toolCalls).toHaveLength(0);
    expect(parsed.text).toContain("164 EUR");
  });
});
