import { describe, expect, it } from "vitest";
import type { ChatHistoryItem, Tool } from "../index";
import { BuiltInToolNames } from "../tools/builtIn";
import {
  LOAD_ON_REQUEST_TOOLS,
  loadToolsTool,
  toolsForRequest,
} from "../tools/definitions/loadTools";
import { rememberFactTool } from "../tools/definitions/memory";
import { readFileTool } from "../tools/definitions/readFile";
import { takeScreenshotTool } from "../tools/definitions/takeScreenshot";

const names = (tools: Tool[]) => tools.map((tool) => tool.function.name);

function loadCall(
  loaded: string[] | string,
  status: "done" | "errored" = "done",
): ChatHistoryItem {
  return {
    message: { role: "assistant", content: "" },
    contextItems: [],
    toolCallStates: [
      {
        toolCallId: "1",
        status,
        toolCall: {
          id: "1",
          type: "function",
          function: {
            name: BuiltInToolNames.LoadTools,
            arguments: JSON.stringify({ names: loaded }),
          },
        },
        parsedArgs: { names: loaded },
      },
    ],
  };
}

describe("toolsForRequest", () => {
  const active = [
    readFileTool,
    rememberFactTool,
    takeScreenshotTool,
    loadToolsTool,
  ];

  it("holds back rarely used tools and lists them in load_tools", () => {
    const sent = toolsForRequest(active, []);
    expect(names(sent)).toEqual([
      BuiltInToolNames.ReadFile,
      BuiltInToolNames.LoadTools,
    ]);
    const description = sent[1].function.description!;
    expect(description).toContain(
      "- remember_fact: Store a durable fact in this workspace only.",
    );
    expect(description).toContain("- take_screenshot: ");
    expect(description).not.toContain("read_file");
    expect(loadToolsTool.function.description).not.toContain("Available");
  });

  it("sends a tool once a finished load_tools call loaded it", () => {
    const sent = toolsForRequest(active, [loadCall(["remember_fact"])]);
    expect(names(sent)).toEqual([
      BuiltInToolNames.ReadFile,
      BuiltInToolNames.RememberFact,
      BuiltInToolNames.LoadTools,
    ]);
    expect(sent[2].function.description).not.toContain("remember_fact");
  });

  it("recognizes single and comma-separated string-form load_tools calls", () => {
    const single = toolsForRequest(active, [loadCall("remember_fact")]);
    expect(names(single)).toEqual([
      BuiltInToolNames.ReadFile,
      BuiltInToolNames.RememberFact,
      BuiltInToolNames.LoadTools,
    ]);

    const multiple = toolsForRequest(active, [
      loadCall("remember_fact, take_screenshot"),
    ]);
    expect(names(multiple)).toEqual([
      BuiltInToolNames.ReadFile,
      BuiltInToolNames.RememberFact,
      BuiltInToolNames.TakeScreenshot,
    ]);
  });

  it("sends the tools a plan needs, but only when they are active", () => {
    const sent = toolsForRequest(active, [], ["remember_fact", "read_skill"]);
    expect(names(sent)).toEqual([
      BuiltInToolNames.ReadFile,
      BuiltInToolNames.RememberFact,
      BuiltInToolNames.LoadTools,
    ]);
  });

  it("drops load_tools when everything is loaded", () => {
    const sent = toolsForRequest(active, [
      loadCall(["remember_fact"]),
      loadCall(["take_screenshot"]),
    ]);
    expect(names(sent)).toEqual([
      BuiltInToolNames.ReadFile,
      BuiltInToolNames.RememberFact,
      BuiltInToolNames.TakeScreenshot,
    ]);
  });

  it("ignores load_tools calls that did not finish", () => {
    const sent = toolsForRequest(active, [
      loadCall(["remember_fact"], "errored"),
    ]);
    expect(names(sent)).not.toContain(BuiltInToolNames.RememberFact);
  });

  it("sends every tool unchanged when load_tools is turned off", () => {
    const withoutLoader = active.slice(0, 3);
    expect(toolsForRequest(withoutLoader, [])).toBe(withoutLoader);
  });

  it("never holds back core tools", () => {
    for (const core of [
      BuiltInToolNames.ReadFile,
      BuiltInToolNames.LSTool,
      BuiltInToolNames.ViewDiff,
      BuiltInToolNames.ReadImage,
      BuiltInToolNames.RunTerminalCommand,
      BuiltInToolNames.CreateNewFile,
      BuiltInToolNames.EditExistingFile,
      BuiltInToolNames.ReadFileRange,
    ]) {
      expect(LOAD_ON_REQUEST_TOOLS.has(core)).toBe(false);
    }
  });
});
