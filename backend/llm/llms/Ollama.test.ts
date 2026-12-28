import { ChatMessage } from "../../index.js";
import Ollama, {
  isForcedToolChoice,
  ollamaDefaultMaxTokens,
  ollamaThinkOption,
} from "./Ollama.js";

function createOllama(): Ollama {
  // Create instance without triggering constructor's fetch call
  const instance = Object.create(Ollama.prototype);
  instance.model = "test-model";
  (instance as any).modelMap = {};
  instance.completionOptions = {};
  instance.fetch = jest.fn();
  return instance;
}

describe("Ollama", () => {
  it("preserves high thinking generally, lowers only on explicit tool-call phase", () => {
    expect(ollamaThinkOption("mistral-5-nano:latest", true, false)).toBe(
      "high",
    );
    expect(ollamaThinkOption("mistral-5-nano:latest", true, true)).toBe("low");
    expect(ollamaThinkOption("gpt-oss:120b", true, false)).toBe("high");
    expect(ollamaThinkOption("gpt-oss:120b", true, true)).toBe("low");
    // Boolean-only thinking models keep boolean form.
    expect(ollamaThinkOption("qwen3:32b", true, false)).toBe(true);
    expect(ollamaThinkOption("qwen3:32b", true, true)).toBe(false);
    expect(ollamaThinkOption("mistral-5-nano:latest", false, false)).toBe(
      false,
    );
    expect(ollamaThinkOption("mistral-5-nano:latest", undefined, true)).toBe(
      false,
    );
    // Tools merely being available is not a tool-call phase signal.
    expect(isForcedToolChoice(undefined)).toBe(false);
    expect(isForcedToolChoice("auto")).toBe(false);
    expect(isForcedToolChoice("none")).toBe(false);
    expect(isForcedToolChoice("required")).toBe(true);
    expect(
      isForcedToolChoice({ type: "function", function: { name: "ls" } }),
    ).toBe(true);
  });

  it("gives reasoning models a 16384 default output budget", () => {
    expect(ollamaDefaultMaxTokens(true, 1048576)).toBe(16384);
    expect(ollamaDefaultMaxTokens(true, 131072)).toBe(16384);
    expect(ollamaDefaultMaxTokens(true, 32768)).toBe(8192);
    expect(ollamaDefaultMaxTokens(false, 1048576)).toBe(4096);
    expect(ollamaDefaultMaxTokens(undefined, 8192)).toBe(2048);
  });

  it("discovers pinned capabilities once and respects explicit overrides", async () => {
    const model = new Ollama({
      model: "local-test-model",
      contextLength: 4096,
      capabilities: { tools: false },
    });
    const show = jest.spyOn(model as any, "fetch").mockResolvedValue(
      Response.json({
        capabilities: ["completion", "vision", "tools", "thinking"],
        parameters: "num_ctx 8192",
      }),
    );
    await Promise.all([model.ensureModelInfo(), model.ensureModelInfo()]);
    expect(show).toHaveBeenCalledTimes(1);
    expect(model.capabilities).toMatchObject({
      tools: false,
      uploadImage: true,
      reasoning: true,
    });
    expect(model.contextLength).toBe(4096);
  });

  it("chat returns only the reply, not the model's thinking", async () => {
    const ollama = createOllama();
    (ollama as any).streamChat = async function* () {
      yield { role: "thinking", content: "The user wants a description." };
      yield { role: "assistant", content: "A cube " };
      yield { role: "assistant", content: "in three views." };
    };
    const reply = await ollama.chat(
      [{ role: "user", content: "describe" }],
      new AbortController().signal,
    );
    expect(reply).toEqual({
      role: "assistant",
      content: "A cube in three views.",
    });
  });

  describe("_convertToOllamaMessage", () => {
    let ollama: Ollama;

    beforeEach(() => {
      ollama = createOllama();
    });

    it("should convert a basic user message", () => {
      const msg: ChatMessage = { role: "user", content: "hello" };
      const result = (ollama as any)._convertToOllamaMessage(msg);
      expect(result).toEqual({ role: "user", content: "hello" });
    });

    it("should convert assistant message with toolCalls, stripping index and other unsupported fields", () => {
      const msg: ChatMessage = {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "tc_123",
            type: "function",
            index: 0, // This field causes errors on Gemma3
            function: {
              name: "get_weather",
              arguments: '{"city":"London"}',
            },
          } as any,
        ],
      };
      const result = (ollama as any)._convertToOllamaMessage(msg);

      expect(result.tool_calls).toBeDefined();
      expect(result.tool_calls).toHaveLength(1);
      expect(result.tool_calls[0]).toEqual({
        id: "tc_123",
        function: {
          name: "get_weather",
          arguments: { city: "London" },
        },
      });
      // Call id is preserved so the tool result can reference it.
      expect(result.tool_calls[0]).not.toHaveProperty("index");
      expect(result.tool_calls[0]).not.toHaveProperty("type");
    });

    it("should handle toolCalls with object arguments (not string)", () => {
      const msg: ChatMessage = {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "tc_456",
            type: "function",
            function: {
              name: "search",
              arguments: { query: "test" } as any,
            },
          } as any,
        ],
      };
      const result = (ollama as any)._convertToOllamaMessage(msg);
      expect(result.tool_calls[0].function.arguments).toEqual({
        query: "test",
      });
    });

    it("should not add tool_calls for assistant messages without them", () => {
      const msg: ChatMessage = { role: "assistant", content: "Sure!" };
      const result = (ollama as any)._convertToOllamaMessage(msg);
      expect(result.tool_calls).toBeUndefined();
    });

    it("should convert tool result messages with name and call id", () => {
      const msg: ChatMessage = {
        role: "tool",
        content: '{"temp": 20}',
        toolCallId: "tc_123",
      };
      const names = new Map([["tc_123", "get_weather"]]);
      const result = (ollama as any)._convertToOllamaMessage(msg, names);
      expect(result).toEqual({
        role: "tool",
        content: '{"temp": 20}',
        tool_name: "get_weather",
        tool_call_id: "tc_123",
      });
    });

    it("maps parallel tool results to their own call names", () => {
      const names = new Map([
        ["a", "read_file"],
        ["b", "grep_search"],
      ]);
      for (const [toolCallId, toolName] of [
        ["a", "read_file"],
        ["b", "grep_search"],
      ]) {
        const result = (ollama as any)._convertToOllamaMessage(
          { role: "tool", content: "ok", toolCallId },
          names,
        );
        expect(result.tool_name).toBe(toolName);
        expect(result.tool_call_id).toBe(toolCallId);
      }
    });

    it("uses metadata name for restored results and repairs orphans", () => {
      const restored = (ollama as any)._convertToOllamaMessage({
        role: "tool",
        content: "mcp result",
        toolCallId: "gone",
        metadata: { toolName: "mcp_tool" },
      });
      expect(restored.tool_name).toBe("mcp_tool");
      expect(restored.tool_call_id).toBe("gone");
      const orphan = (ollama as any)._convertToOllamaMessage({
        role: "tool",
        content: "kept content",
        toolCallId: "",
      });
      expect(orphan.role).toBe("user");
      expect(orphan.content).toBe("Tool result: kept content");
      expect(orphan).not.toHaveProperty("tool_name");
    });

    it("should filter out toolCalls without a function name", () => {
      const msg: ChatMessage = {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "tc_1",
            type: "function",
            function: {
              name: "valid_tool",
              arguments: "{}",
            },
          },
          {
            id: "tc_2",
            type: "function",
            function: {
              name: undefined as any,
              arguments: "{}",
            },
          },
        ],
      };
      const result = (ollama as any)._convertToOllamaMessage(msg);
      expect(result.tool_calls).toHaveLength(1);
      expect(result.tool_calls[0].function.name).toBe("valid_tool");
    });
  });

  describe("_reorderMessagesForToolCompat", () => {
    let ollama: Ollama;

    beforeEach(() => {
      ollama = createOllama();
    });

    it("should move system message from after tool to before assistant+tool block", () => {
      const messages = [
        { role: "system" as const, content: "You are helpful" },
        { role: "user" as const, content: "What's the weather?" },
        {
          role: "assistant" as const,
          content: "",
          tool_calls: [{ function: { name: "get_weather", arguments: {} } }],
        },
        { role: "tool" as const, content: '{"temp": 20}' },
        { role: "system" as const, content: "Use metric units" },
        { role: "user" as const, content: "Thanks" },
      ];

      const result = (ollama as any)._reorderMessagesForToolCompat(messages);

      // No system message should follow a tool message
      for (let i = 1; i < result.length; i++) {
        if (result[i].role === "system") {
          expect(result[i - 1].role).not.toBe("tool");
        }
      }

      // The moved system message should appear before the assistant
      const sysIdx = result.findIndex(
        (m: any) => m.role === "system" && m.content === "Use metric units",
      );
      const assistantIdx = result.findIndex((m: any) => m.role === "assistant");
      expect(sysIdx).toBeLessThan(assistantIdx);
    });

    it("should not modify messages when no system follows tool", () => {
      const messages = [
        { role: "system" as const, content: "You are helpful" },
        { role: "user" as const, content: "Hello" },
        { role: "assistant" as const, content: "Hi there" },
      ];

      const result = (ollama as any)._reorderMessagesForToolCompat(messages);
      expect(result).toEqual(messages);
    });

    it("should handle multiple tool results before a system message", () => {
      const messages = [
        { role: "user" as const, content: "Do two things" },
        {
          role: "assistant" as const,
          content: "",
          tool_calls: [
            { function: { name: "tool1", arguments: {} } },
            { function: { name: "tool2", arguments: {} } },
          ],
        },
        { role: "tool" as const, content: "result1" },
        { role: "tool" as const, content: "result2" },
        { role: "system" as const, content: "extra instructions" },
      ];

      const result = (ollama as any)._reorderMessagesForToolCompat(messages);

      // System should come before the assistant message
      const sysIdx = result.findIndex(
        (m: any) => m.content === "extra instructions",
      );
      const assistantIdx = result.findIndex((m: any) => m.role === "assistant");
      expect(sysIdx).toBeLessThan(assistantIdx);

      // No system message should follow a tool message
      for (let i = 1; i < result.length; i++) {
        if (result[i].role === "system") {
          expect(result[i - 1].role).not.toBe("tool");
        }
      }
    });

    it("should handle system message after tool when no preceding assistant", () => {
      // Edge case: tool messages without a preceding assistant
      const messages = [
        { role: "tool" as const, content: "result" },
        { role: "system" as const, content: "instructions" },
      ];

      const result = (ollama as any)._reorderMessagesForToolCompat(messages);

      // System should be moved before tool
      expect(result[0].role).toBe("system");
      expect(result[1].role).toBe("tool");
    });
  });

  describe("_streamChat abort handling", () => {
    it("ends gracefully when the stream aborts with a nested-cause DOMException", async () => {
      const ollama: any = createOllama();
      ollama.apiBase = "http://localhost:11434/";
      ollama.modelInfoPromise = Promise.resolve();
      const line =
        JSON.stringify({
          model: "test-model",
          created_at: "",
          done: false,
          message: { role: "assistant", content: "partial" },
        }) + "\n";
      ollama.fetch = jest.fn(async () => ({
        status: 200,
        body: new ReadableStream({
          pull(controller) {
            if ((this as any).sent) {
              controller.error(
                new TypeError("fetch failed", {
                  cause: new DOMException("aborted", "AbortError"),
                }),
              );
            } else {
              (this as any).sent = true;
              controller.enqueue(new TextEncoder().encode(line));
            }
          },
        }),
        text: async () => "",
      }));

      const messages: ChatMessage[] = [];
      for await (const msg of ollama._streamChat(
        [{ role: "user", content: "hi" }],
        new AbortController().signal,
        {},
      )) {
        messages.push(msg);
      }
      expect(messages).toEqual([{ role: "assistant", content: "partial" }]);
    });
  });

  it("sends earlier reasoning as the assistant's thinking, never as a thinking role", async () => {
    const ollama: any = createOllama();
    ollama.apiBase = "http://localhost:11434/";
    ollama.modelInfoPromise = Promise.resolve();
    const line =
      JSON.stringify({
        model: "test-model",
        created_at: "",
        done: true,
        message: { role: "assistant", content: "done" },
      }) + "\n";
    ollama.fetch = jest.fn(async () => ({
      status: 200,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(line));
          controller.close();
        },
      }),
      text: async () => "",
    }));

    for await (const _ of ollama._streamChat(
      [
        { role: "user", content: "list files" },
        { role: "thinking", content: "call ls first" },
        {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "1",
              type: "function",
              function: { name: "ls", arguments: "{}" },
            },
          ],
        },
        { role: "tool", content: "a.txt", toolCallId: "1" },
      ],
      new AbortController().signal,
      {},
    )) {
    }

    const { messages } = JSON.parse(ollama.fetch.mock.calls[0][1].body);
    expect(messages.map((m: any) => m.role)).toEqual([
      "user",
      "assistant",
      "tool",
    ]);
    expect(messages[1].thinking).toBe("call ls first");
  });
});
