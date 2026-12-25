import {
  ChatHistoryItem,
  ContextTokenBreakdown,
  ModelDescription,
} from "@continuedev/shared";
import { describe, expect, it } from "vitest";
import {
  approxTokens,
  buildModelCalls,
  buildTurnTrace,
  toolsUsed,
  truncateText,
  turnTraceToMarkdown,
} from "./turnTrace";

const breakdown: ContextTokenBreakdown = {
  categories: {
    system: 1000,
    summary: 0,
    user: 2000,
    assistant: 500,
    thinking: 0,
    toolOutputs: 4000,
    toolDefinitions: 1500,
    other: 0,
  },
  totalTokens: 9000,
  contextLength: 32768,
  availableTokens: 30000,
  contextPercentage: 0.3,
  prunedTokens: 0,
  summarizedToolOutputs: 0,
};

function model(overrides: Partial<ModelDescription> = {}): ModelDescription {
  return {
    title: "lfm3-vl (SSH: ai-pc)",
    provider: "ollama",
    underlyingProviderName: "ollama",
    model: "lfm3-vl",
    apiBase: "http://localhost:11435",
    origin: "ssh",
    originName: "ai-pc",
    contextLength: 32768,
    capabilities: { uploadImage: false, tools: true, reasoning: false },
    ...overrides,
  };
}

function history(): ChatHistoryItem[] {
  return [
    {
      message: { role: "user", content: "older question" },
      contextItems: [],
    },
    {
      message: { role: "assistant", content: "older answer" },
      contextItems: [],
    },
    {
      message: {
        role: "user",
        content: [
          { type: "text", text: "what is in this image?" },
          { type: "imageUrl", imageUrl: { url: "data:image/png;base64,AAAA" } },
        ],
      },
      contextItems: [
        {
          content: "x".repeat(400),
          name: "photo.png",
          description: "an image file",
          imageUrl: "data:image/png;base64,BBBB",
          uri: { type: "file", value: "file:///tmp/photo.png" },
          id: { providerTitle: "file", itemId: "photo.png" },
        },
        {
          content: "y".repeat(40),
          name: "notes.md",
          description: "",
          id: { providerTitle: "codebase", itemId: "notes.md" },
        },
      ],
    },
    {
      message: {
        role: "assistant",
        content: "calling a tool",
        usage: { promptTokens: 9000, completionTokens: 120 },
      },
      contextItems: [],
      toolCallStates: [
        {
          toolCallId: "call-1",
          toolCall: {
            id: "call-1",
            type: "function",
            function: { name: "read_file", arguments: '{"path":"a.txt"}' },
          },
          status: "done",
          parsedArgs: { path: "a.txt" },
          output: [
            {
              content: "file body",
              name: "a.txt",
              description: "",
            },
          ],
          startedAt: 1000,
          endedAt: 3500,
        },
      ],
      reasoning: {
        active: false,
        text: "thinking text",
        startAt: 0,
        endAt: 2000,
      },
    },
    {
      message: { role: "tool", content: "file body", toolCallId: "call-1" },
      contextItems: [],
    },
    {
      message: { role: "assistant", content: "final answer" },
      contextItems: [],
    },
  ];
}

describe("buildTurnTrace", () => {
  it("shows a tool-call repair note in the trace and its markdown export", () => {
    const items = history();
    const state = items[3].toolCallStates![0] as any;
    state.repairNote =
      'Repaired direct MCP call "read_file" to call_mcp_tool (workspace-tools/read_file).';
    const trace = buildTurnTrace({ history: items, mode: "agent" })!;
    expect(trace.tools[0].repairNote).toContain("Repaired direct MCP call");
    expect(turnTraceToMarkdown(trace)).toContain("Repaired direct MCP call");
  });

  it("returns undefined without a user message", () => {
    expect(
      buildTurnTrace({ history: [], mode: "agent", model: model() }),
    ).toBeUndefined();
    expect(
      buildTurnTrace({
        history: [
          { message: { role: "assistant", content: "hi" }, contextItems: [] },
        ],
        mode: "chat",
      }),
    ).toBeUndefined();
  });

  it("traces only the last turn: prompt, context, tools, response", () => {
    const trace = buildTurnTrace({
      history: history(),
      mode: "agent",
      contextBreakdown: breakdown,
      model: model(),
    })!;
    expect(trace.turnStartIndex).toBe(2);
    expect(trace.mode).toBe("agent");
    expect(trace.prompt).toBe("what is in this image?");
    expect(trace.contextItems).toHaveLength(2);
    expect(trace.contextItems[0]).toMatchObject({
      name: "photo.png",
      providerTitle: "file",
      hasImage: true,
      approxTokens: 100,
    });
    expect(trace.contextItems[1].approxTokens).toBe(10);
    expect(trace.contextApproxTokens).toBe(110);
    expect(trace.tools).toHaveLength(1);
    expect(trace.tools[0]).toMatchObject({
      name: "read_file",
      status: "done",
      result: "file body",
      durationMs: 2500,
    });
    expect(trace.tools[0].args).toContain('"path": "a.txt"');
    expect(trace.response).toContain("final answer");
    expect(trace.thinking).toContain("thinking text");
    expect(trace.usage).toEqual({ promptTokens: 9000, completionTokens: 120 });
    expect(trace.durationMs).toBe(2000);
    expect(trace.breakdown?.totalTokens).toBe(9000);
  });

  it("counts images but never copies image data into the trace", () => {
    const trace = buildTurnTrace({
      history: history(),
      mode: "agent",
      model: model(),
    })!;
    // 1 prompt image part + 1 context item image.
    expect(trace.imageCount).toBe(2);
    const json = JSON.stringify(trace);
    expect(json).not.toContain("base64");
    expect(turnTraceToMarkdown(trace)).not.toContain("base64");
  });

  it("warns when an image meets uploadImage: false (ssh model)", () => {
    const trace = buildTurnTrace({
      history: history(),
      mode: "agent",
      contextBreakdown: breakdown,
      model: model(),
    })!;
    expect(trace.model?.originKind).toBe("ssh");
    expect(trace.model?.capabilities).toEqual({
      vision: false,
      tools: true,
      thinking: false,
    });
    expect(trace.warnings.map((w) => w.code)).toEqual(["image-no-vision"]);
  });

  it("does not warn on unknown (undeclared) capabilities", () => {
    const trace = buildTurnTrace({
      history: history(),
      mode: "agent",
      model: model({
        capabilities: undefined,
        origin: undefined,
        originName: undefined,
        title: "lfm3-vl local",
        apiBase: "http://localhost:11434",
      }),
    })!;
    expect(trace.model?.originKind).toBe("local");
    expect(trace.model?.capabilities.vision).toBeUndefined();
    expect(trace.warnings).toEqual([]);
  });

  it("warns on tools called with tools: false and context over limit", () => {
    const trace = buildTurnTrace({
      history: history(),
      mode: "plan",
      contextBreakdown: {
        ...breakdown,
        totalTokens: 31000,
        contextPercentage: 31000 / 30000,
      },
      model: model({
        capabilities: { uploadImage: true, tools: false, reasoning: true },
        provider: "gemini",
        apiBase: undefined,
        origin: undefined,
        originName: undefined,
        title: "Gemini",
      }),
      inlineErrorMessage: "out-of-context",
    })!;
    expect(trace.model?.originKind).toBe("cloud");
    expect(trace.warnings.map((w) => w.code)).toEqual([
      "tools-not-supported",
      "context-over-limit",
    ]);
    expect(trace.errors.join(" ")).toContain("out-of-context");
  });

  it("surfaces errored tools and falls back to raw toolCalls", () => {
    const trace = buildTurnTrace({
      history: [
        { message: { role: "user", content: "go" }, contextItems: [] },
        {
          message: {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "c2",
                type: "function",
                function: {
                  name: "run_terminal_command",
                  arguments: "not json",
                },
              },
            ],
          },
          contextItems: [],
          toolCallStates: [
            {
              toolCallId: "c1",
              toolCall: {
                id: "c1",
                type: "function",
                function: { name: "read_file", arguments: "{}" },
              },
              status: "errored",
              parsedArgs: {},
              output: [
                { content: "no such file", name: "err", description: "" },
              ],
            },
          ],
        },
      ],
      mode: "agent",
    })!;
    expect(trace.tools.map((t) => t.name)).toEqual([
      "read_file",
      "run_terminal_command",
    ]);
    expect(trace.tools[1].args).toBe("not json");
    expect(trace.errors[0]).toContain("read_file");
    expect(trace.errors[0]).toContain("no such file");
    expect(trace.model).toBeUndefined();
  });

  it("does not duplicate the tool failure prefix in errors", () => {
    const trace = buildTurnTrace({
      history: [
        { message: { role: "user", content: "go" }, contextItems: [] },
        {
          message: { role: "assistant", content: "" },
          contextItems: [],
          toolCallStates: [
            {
              toolCallId: "c1",
              toolCall: {
                id: "c1",
                type: "function",
                function: { name: "ls", arguments: "{}" },
              },
              status: "errored",
              parsedArgs: {},
              output: [
                {
                  content:
                    'ls failed with the message: Directory "tv-gui" does not exist.\n\nPlease try something else or request further instructions.',
                  name: "Tool Call Error",
                  description: "Tool Call Failed",
                },
              ],
            },
          ],
        },
      ],
      mode: "agent",
    })!;
    expect(trace.errors[0]).toContain('Directory "tv-gui" does not exist');
    expect(trace.errors[0]).not.toContain("failed with the message");
    expect(trace.errors[0]).not.toContain("Please try something else");
  });

  it("markdown export carries warnings, model and sections", () => {
    const trace = buildTurnTrace({
      history: history(),
      mode: "agent",
      contextBreakdown: breakdown,
      model: model(),
    })!;
    const md = turnTraceToMarkdown(trace);
    expect(md).toContain("# Turn trace");
    expect(md).toContain("image-no-vision");
    expect(md).toContain("vision no");
    expect(md).toContain("read_file");
    expect(md).toContain("final answer");
    expect(md).toContain("9,000 / 30,000");
  });
});

describe("skills, tools and secrets", () => {
  function secretTurn(): ChatHistoryItem[] {
    const call = (id: string, name: string, args: object, status: string) => ({
      toolCallId: id,
      toolCall: {
        id,
        type: "function" as const,
        function: { name, arguments: JSON.stringify(args) },
      },
      status: status as "done",
      parsedArgs: args,
      output: [{ content: `API_KEY=${key}`, name: "", description: "" }],
    });
    return [
      {
        message: { role: "user", content: "older" },
        contextItems: [],
      },
      {
        message: { role: "assistant", content: "older" },
        contextItems: [],
        promptLogs: [
          {
            modelTitle: "m",
            modelProvider: "p",
            prompt: "older prompt",
            completion: "",
            preloadedSkills: ["older-skill"],
          },
        ],
      },
      {
        message: { role: "user", content: `use ${key}` },
        contextItems: [
          {
            name: "env",
            description: "",
            content: `${"x".repeat(590)} ${key}`,
            id: { providerTitle: "file", itemId: "env" },
          },
        ],
      },
      {
        message: { role: "assistant", content: `done with ${key}` },
        contextItems: [],
        promptLogs: [
          {
            modelTitle: "m",
            modelProvider: "p",
            prompt: `<user>\nuse ${key}`,
            completion: [...key]
              .map((part) => `<assistant>\n${part}\n\n`)
              .join(""),
            preloadedSkills: ["lfm3"],
          },
        ],
        toolCallStates: [
          call("1", "read_skill", { skillName: "blender" }, "done"),
          call("2", "read_skill", { skillName: "lfm3" }, "done"),
          call("3", "read_skill", { skillName: "missing" }, "errored"),
          call("4", "http", { password: "hunter2hunter2" }, "done"),
          call("5", "never_ran", {}, "canceled"),
        ],
      },
    ];
  }
  const key = "sk-ant-abcdefghijklmnop1234";

  it("names the skills and tools this turn really used", () => {
    const trace = buildTurnTrace({ history: secretTurn(), mode: "agent" })!;
    expect(trace.skills).toEqual([
      { name: "lfm3", source: "preloaded" },
      { name: "blender", source: "read" },
    ]);
    expect(toolsUsed(trace)).toEqual([
      "read_skill x2",
      "read_skill (failed)",
      "http",
    ]);
    const md = turnTraceToMarkdown(trace);
    expect(md).toContain("- Skills used: lfm3 (preloaded), blender (read)");
    expect(md).toContain(
      "- Tools used: read_skill x2, read_skill (failed), http",
    );
  });

  it("removes secrets from the trace, the exports and the raw payload", () => {
    const history = secretTurn();
    const trace = buildTurnTrace({
      history,
      mode: "agent",
      inlineErrorMessage: `bad key ${key}`,
      redact: true,
    })!;
    const calls = buildModelCalls(history);
    const all = JSON.stringify({ trace, calls }) + turnTraceToMarkdown(trace);
    expect(all).not.toContain("sk-ant");
    expect(all).not.toContain("hunter2");
    expect(trace.prompt).toBe("use [redacted]");
    expect(calls).toEqual([
      {
        model: "m",
        provider: "p",
        prompt: "<user>\nuse [redacted]",
        completion: "<assistant>\ndone with [redacted]",
      },
    ]);
  });
});

describe("approxTokens / truncateText", () => {
  it("estimates ceil(chars/4)", () => {
    expect(approxTokens("")).toBe(0);
    expect(approxTokens("abcd")).toBe(1);
    expect(approxTokens("abcde")).toBe(2);
  });

  it("truncates with a flag", () => {
    expect(truncateText("short", 10)).toEqual({
      text: "short",
      truncated: false,
    });
    expect(truncateText("x".repeat(20), 5)).toEqual({
      text: "xxxxx",
      truncated: true,
    });
  });
});
