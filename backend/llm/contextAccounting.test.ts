import { lsTool } from "@continuedev/shared/tools/definitions/ls";
import { readFileTool } from "@continuedev/shared/tools/definitions/readFile";
import { ChatMessage, Tool } from "../index.js";
import {
  CONTEXT_TOKEN_CATEGORIES,
  computeContextTokenBreakdown,
} from "./contextAccounting.js";

// Deterministic fake counters: 1 token per 4 chars + 4 framing tokens.
const counters = {
  countMessageTokens: (m: ChatMessage) =>
    4 + Math.ceil((typeof m.content === "string" ? m.content.length : 0) / 4),
  countTextTokens: (text: string) => Math.ceil(text.length / 4),
  countToolDefinitionTokens: (tools: Tool[]) => tools.length * 25,
};

describe("computeContextTokenBreakdown", () => {
  it("categories sum to the total and percentage uses available tokens", () => {
    const messages: ChatMessage[] = [
      {
        role: "system",
        content:
          "You are helpful. Rules here.\n\nPrevious conversation summary:\n\n" +
          "s".repeat(400),
      },
      { role: "user", content: "u".repeat(200) },
      { role: "assistant", content: "a".repeat(200) },
      { role: "tool", content: "t".repeat(400), toolCallId: "1" },
      { role: "thinking", content: "h".repeat(40) },
    ];
    const tools = [{}, {}] as Tool[];
    const breakdown = computeContextTokenBreakdown({
      counters,
      messages,
      tools,
      contextLength: 32768,
      availableTokens: 30000,
      prunedTokens: 123,
      summarizedToolOutputs: 2,
    });

    const sum = CONTEXT_TOKEN_CATEGORIES.reduce(
      (acc, c) => acc + breakdown.categories[c],
      0,
    );
    expect(sum).toBe(breakdown.totalTokens);
    expect(breakdown.categories.summary).toBeGreaterThan(90);
    expect(breakdown.categories.system).toBeGreaterThan(0);
    expect(breakdown.categories.system).toBeLessThan(
      breakdown.categories.summary,
    );
    expect(breakdown.categories.toolOutputs).toBe(104);
    expect(breakdown.categories.toolDefinitions).toBe(50);
    expect(breakdown.contextPercentage).toBeCloseTo(
      breakdown.totalTokens / 30000,
    );
    expect(breakdown.prunedTokens).toBe(123);
    expect(breakdown.summarizedToolOutputs).toBe(2);
  });

  it("handles empty messages and no tools", () => {
    const breakdown = computeContextTokenBreakdown({
      counters,
      messages: [],
      availableTokens: 1000,
    });
    expect(breakdown.totalTokens).toBe(0);
    expect(breakdown.contextPercentage).toBe(0);
  });
});

import {
  compileChatMessages,
  countTokens,
  getTokenCountingBufferSafety,
  measureChatDemand,
} from "./countTokens.js";

describe("compileChatMessages breakdown", () => {
  const stale = "npm run obsolete-start";
  const readme = Array.from({ length: 131 }, (_, i) =>
    i === 64 ? stale : `Line ${i + 1}: project setup and usage instructions.`,
  ).join("\n");
  const manifest = '{"scripts":{"dev":"vite"}}';
  const desktopManifest = '{"scripts":{"start":"node server.js"}}';
  const call = (
    name: string,
    path: string,
    content: string,
    required = false,
  ): ChatMessage[] => [
    {
      role: "assistant",
      content: "Inspecting project",
      toolCalls: [
        {
          id: path,
          type: "function",
          function: {
            name,
            arguments: JSON.stringify(
              name === "ls" ? { dirPath: path } : { filepath: path },
            ),
          },
        },
      ],
    },
    {
      role: "tool",
      content,
      toolCallId: path,
      ...(required && { metadata: { contextRequired: true } }),
    },
  ];
  const request = {
    modelName: "gpt-4",
    knownContextLength: 32768,
    maxTokens: 4096,
    supportsImages: false,
    tools: [lsTool, readFileTool],
    responseSchema: {
      type: "object",
      properties: { old_string: { type: "string" } },
    },
  };
  const messages: ChatMessage[] = [
    { role: "system", content: "You are a coding assistant." },
    {
      role: "user",
      content: "Fix stale commands in the root README.",
      metadata: { contextStart: true, id: "request" },
    },
    ...call("ls", ".", "README.md\npackage.json\ndesktop/\ndocs/"),
    ...call("read_file", "package.json", manifest, true),
    ...call("read_file", "README.md", readme, true),
    ...call("ls", "desktop", "package.json\nmedia/"),
    ...call("read_file", "desktop/package.json", desktopManifest, true),
    ...call("ls", "desktop/media", "optional image.png\n".repeat(400)),
    ...call("ls", "docs", "assets/"),
    ...call("ls", "docs/assets", "logo.svg"),
    { role: "user", content: "Now propose the edit." },
  ];
  it("keeps eight approved calls and complete evidence when the request fits", () => {
    const original = structuredClone(messages);
    const result = compileChatMessages({ ...request, msgs: messages });
    expect(result.compiledChatMessages[7].content).toContain(stale);
    expect(result.compiledChatMessages.map((m) => m.content)).toEqual(
      messages.map((m) => m.content),
    );
    expect(result.compiledChatMessages[1].metadata).toEqual({ id: "request" });
    expect(result.compiledChatMessages[7].metadata).toBeUndefined();
    expect(messages).toEqual(original);
    expect(result.didPrune).toBe(false);
    expect(result.breakdown).toBeDefined();
    const breakdown = result.breakdown!;
    const sum = CONTEXT_TOKEN_CATEGORIES.reduce(
      (acc, c) => acc + breakdown.categories[c],
      0,
    );
    expect(sum).toBe(breakdown.totalTokens);
    // Breakdown total matches the reported context percentage.
    expect(breakdown.contextPercentage).toBeCloseTo(
      result.contextPercentage,
      5,
    );
    expect(breakdown.summarizedToolOutputs).toBe(0);
    expect(breakdown.categories.toolOutputs).toBeGreaterThan(0);
    expect(breakdown.categories.toolDefinitions).toBeGreaterThan(0);
    expect(breakdown.demandTokens).toBe(breakdown.totalTokens);
    expect(breakdown.requiredTokens).toBe(breakdown.totalTokens);
    expect(breakdown.outputReserve).toBe(request.maxTokens);
    expect(breakdown.safetyTokens).toBe(
      getTokenCountingBufferSafety(request.knownContextLength),
    );
    expect(breakdown.availableTokens).toBe(
      request.knownContextLength - request.maxTokens - breakdown.safetyTokens!,
    );
  });

  it("reserves an explicit 4096 even when it fills the entire window", () => {
    const params = {
      ...request,
      knownContextLength: 4096,
      msgs: messages.slice(0, 2),
    };
    expect(measureChatDemand(params).outputReserve).toBe(4096);
    expect(() => compileChatMessages(params)).toThrow(/at least 4096 tokens/);
  });

  it("retains ordinary replies and thinking in history without counting them as active", () => {
    const msgs: ChatMessage[] = [
      messages[0],
      { role: "user", content: "First question" },
      { role: "assistant", content: "First reply" },
      { role: "user", content: "Second question" },
      { role: "thinking", content: "Inspect the directory" },
      ...call("ls", ".", "README.md"),
      { role: "thinking", content: "Found it" },
      { role: "assistant", content: "Second reply" },
      { role: "user", content: "Current question" },
      ...call("ls", "docs", "assets/"),
    ];
    const params = { ...request, msgs };
    expect(compileChatMessages(params).compiledChatMessages).toEqual(msgs);
    const active = measureChatDemand({
      ...request,
      msgs: [msgs[0], ...msgs.slice(-3)],
    });
    expect(measureChatDemand(params)).toMatchObject({
      requiredTokens: active.demandTokens,
      minimumTokens: active.demandTokens,
    });
  });

  it("counts the complete review sequence as indispensable", () => {
    const msgs: ChatMessage[] = [
      messages[0],
      { role: "user", content: "Review changes" },
      ...call("ls", ".", "src/"),
      { role: "user", content: "diff output", metadata: { reviewDiff: true } },
    ];
    const demand = measureChatDemand({ ...request, msgs });
    expect(demand.minimumTokens).toBe(demand.demandTokens);
  });

  it("drops unrelated history before touching the active turn", () => {
    const msgs: ChatMessage[] = [
      messages[0],
      { role: "user", content: "past task" },
      ...call("read_file", "old.md", "unrelated ".repeat(8000)),
      ...messages.slice(1),
    ];
    const params = { ...request, msgs, knownContextLength: 12000 };
    const { minimumTokens, ...demand } = measureChatDemand(params);
    expect(minimumTokens).toBe(
      measureChatDemand({ ...request, msgs: messages }).minimumTokens,
    );
    expect(demand.requiredTokens).toBe(
      measureChatDemand({ ...request, msgs: messages }).demandTokens,
    );
    expect(demand.demandTokens).toBeGreaterThan(params.knownContextLength);
    const result = compileChatMessages(params);
    expect(result.breakdown).toMatchObject({
      ...demand,
      summarizedToolOutputs: 0,
    });
    expect(result.compiledChatMessages.map((m) => m.content)).toEqual(
      messages.map((m) => m.content),
    );
  });

  it("summarizes only optional output under pressure and keeps the original request", () => {
    const params = {
      ...request,
      msgs: messages,
      knownContextLength: 5000,
      maxTokens: 1024,
    };
    const result = compileChatMessages(params);
    const { minimumTokens, ...demand } = measureChatDemand(params);
    expect(minimumTokens).toBeLessThan(result.breakdown!.totalTokens);
    expect(result.breakdown).toMatchObject({
      ...demand,
      summarizedToolOutputs: 1,
    });
    expect(result.compiledChatMessages[7].content).toBe(readme);
    expect(result.compiledChatMessages[13].content).toContain("summarized");
    expect(messages[13].content).not.toContain("summarized");
    expect(result.contextPercentage).toBeLessThanOrEqual(1);
  });

  it("removes optional calls with their results, never required evidence", () => {
    const required = [
      messages[0],
      messages[1],
      ...messages.slice(4, 8),
      ...messages.slice(10, 12),
      messages.at(-1)!,
    ];
    const { demandTokens } = measureChatDemand({ ...request, msgs: required });
    const knownContextLength = 10000;
    const params = {
      ...request,
      msgs: messages,
      knownContextLength,
      maxTokens:
        knownContextLength -
        getTokenCountingBufferSafety(knownContextLength) -
        demandTokens,
    };
    const result = compileChatMessages(params);
    expect(measureChatDemand(params).minimumTokens).toBe(demandTokens);
    expect(result.compiledChatMessages.map((m) => m.content)).toEqual(
      required.map((m) => m.content),
    );
    expect(result.breakdown?.totalTokens).toBe(demandTokens);
    expect(result.breakdown?.summarizedToolOutputs).toBe(0);
    expect(result.contextPercentage).toBe(1);
    const overflow = { ...params, maxTokens: params.maxTokens + 1 };
    expect(measureChatDemand(overflow).requiredTokens).toBeGreaterThan(
      demandTokens,
    );
    expect(() => compileChatMessages(overflow)).toThrow(/required evidence/);
  });

  it("counts images and schema without tools and protects the latest unmarked user and tool pair", () => {
    const msgs: ChatMessage[] = [
      messages[0],
      { role: "user", content: "past task" },
      {
        role: "user",
        content: [
          { type: "text", text: "inspect" },
          { type: "imageUrl", imageUrl: { url: "data:image/png;base64,QQ==" } },
        ],
      },
      ...call("ls", ".", "result"),
    ];
    const params = { ...request, msgs, tools: [], supportsImages: true };
    const { breakdown } = compileChatMessages(params);
    expect(breakdown?.categories.toolDefinitions).toBe(
      countTokens(JSON.stringify(request.responseSchema), request.modelName),
    );
    expect(measureChatDemand(params).requiredTokens).toBe(
      measureChatDemand({ ...params, msgs: [msgs[0], ...msgs.slice(2)] })
        .demandTokens,
    );
    expect(measureChatDemand(params).requiredTokens).toBe(
      measureChatDemand({ ...params, supportsImages: false }).requiredTokens +
        1024,
    );
    expect(() =>
      compileChatMessages({
        ...params,
        knownContextLength: 1024,
        maxTokens: 256,
      }),
    ).toThrow(/context/);
    expect(() =>
      compileChatMessages({
        ...params,
        msgs: [msgs[2], msgs[4], messages.at(-1)!],
      }),
    ).toThrow(/no tool call/);
  });
});

describe("adaptive system trim and small loaded window", () => {
  it("trims system tail to fit, preserving head and user request", () => {
    const system = "CORE MODE RULES. " + "workspace rule detail. ".repeat(3000);
    const result = compileChatMessages({
      modelName: "gpt-4",
      knownContextLength: 8192,
      maxTokens: 1024,
      supportsImages: false,
      tools: [],
      msgs: [
        { role: "system", content: system },
        {
          role: "user",
          content: "who won basketball matches in Germany last week",
        },
      ],
    });
    const compiledSystem = String(result.compiledChatMessages[0].content);
    expect(compiledSystem.startsWith("CORE MODE RULES.")).toBe(true);
    expect(compiledSystem).toContain("trimmed to fit");
    expect(result.compiledChatMessages[1].content).toContain("basketball");
    expect(result.breakdown?.prunedTokens).toBeGreaterThan(0);
  });

  it("4096 window with large tools and system throws named integer counts", () => {
    const system = "rule ".repeat(6000);
    expect(() =>
      compileChatMessages({
        modelName: "fixture:latest",
        knownContextLength: 4096,
        maxTokens: 1024,
        supportsImages: false,
        tools: Array.from({ length: 60 }, () => lsTool),
        msgs: [
          { role: "system", content: system },
          {
            role: "user",
            content: "who won basketball matches in Germany last week",
          },
        ],
      }),
    ).toThrow(
      /Model: fixture:latest[\s\S]*contextLength: 4096[\s\S]*required input: ~\d+\n/,
    );
  });
});
