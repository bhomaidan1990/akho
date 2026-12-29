import { describe, expect, it, vi } from "vitest";
import { compileChatMessages } from "../countTokens";
import Ollama, { emptyOllamaResponseError } from "./Ollama";

function makeOllama(chunks: string[]) {
  const instance: any = Object.create(Ollama.prototype);
  instance.model = "muse-glimmer:latest";
  instance.completionOptions = {};
  instance.ensureModelInfo = async () => {};
  instance._getModel = () => instance.model;
  instance._getModelFileParams = () => ({});
  instance.getEndpoint = (p: string) => `http://localhost:11435/${p}`;
  instance.fetch = vi.fn(async () => ({
    status: 200,
    body: (async function* () {
      for (const c of chunks) {
        yield new TextEncoder().encode(c);
      }
    })(),
  }));
  return instance;
}

async function collect(gen: AsyncGenerator<any>) {
  const out = [];
  for await (const m of gen) {
    out.push(m);
  }
  return out;
}

it.each([true, false])(
  "sends screenshot bytes after pruning only with vision enabled (%s)",
  async (supportsImages) => {
    const ollama = makeOllama([
      '{"message":{"role":"assistant","content":"ok"},"done":true}\n',
    ]);
    ollama.model = "lfm3-vl:latest";
    const captures = [["QUFB", "QkJC"], ["Q0ND"]];
    const { compiledChatMessages, didPrune } = compileChatMessages({
      modelName: ollama.model,
      knownContextLength: 8192,
      maxTokens: 256,
      supportsImages,
      msgs: [
        ...Array.from({ length: 100 }, () => ({
          role: "user" as const,
          content: "old ".repeat(150),
        })),
        ...captures.map((screens) => ({
          role: "user" as const,
          content: [
            { type: "text" as const, text: "Screenshot:" },
            ...screens.map((data) => ({
              type: "imageUrl" as const,
              imageUrl: { url: `data:image/jpeg;base64,${data}` },
            })),
          ],
        })),
      ],
    });
    expect(didPrune).toBe(true);
    await collect(
      ollama._streamChat(compiledChatMessages, new AbortController().signal, {
        stream: true,
      }),
    );
    const request = JSON.parse(ollama.fetch.mock.calls[0][1].body);
    expect(request.model).toBe(ollama.model);
    expect(
      request.messages
        .slice(-2)
        .map((message: { images?: string[] }) => message.images),
    ).toEqual(supportsImages ? captures : [undefined, undefined]);
    expect(JSON.stringify(request)).not.toContain("base64,");
  },
);

describe("Ollama thinking with tools", () => {
  it("keeps thinking when tools are merely available, lowers only on explicit tool-call phase", async () => {
    const chunk =
      '{"message":{"role":"assistant","content":"ok"},"done":true}\n';
    const withTools = makeOllama([chunk]);
    await collect(
      withTools._streamChat(
        [{ role: "user", content: "use the available tool" }],
        new AbortController().signal,
        {
          reasoning: true,
          tools: [
            {
              type: "function",
              function: { name: "call_mcp_tool", parameters: {} },
            },
          ],
        },
      ),
    );
    // Tools available is not a tool-call turn: high thinking stays.
    expect(JSON.parse(withTools.fetch.mock.calls[0][1].body).think).toBe(true);

    const forced = makeOllama([chunk]);
    await collect(
      forced._streamChat(
        [{ role: "user", content: "call the tool" }],
        new AbortController().signal,
        {
          reasoning: true,
          toolChoice: { type: "function", function: { name: "call_mcp_tool" } },
          tools: [
            {
              type: "function",
              function: { name: "call_mcp_tool", parameters: {} },
            },
          ],
        },
      ),
    );
    expect(JSON.parse(forced.fetch.mock.calls[0][1].body).think).toBe(false);

    const plainChat = makeOllama([chunk]);
    await collect(
      plainChat._streamChat(
        [{ role: "user", content: "hello" }],
        new AbortController().signal,
        { reasoning: true },
      ),
    );
    expect(JSON.parse(plainChat.fetch.mock.calls[0][1].body).think).toBe(true);
  });
});

describe("Ollama empty response", () => {
  it("error message mentions maxTokens for length + thinking", () => {
    expect(emptyOllamaResponseError("length", true).message).toContain(
      "maxTokens",
    );
    expect(emptyOllamaResponseError("stop", false).message).toContain(
      "empty reply",
    );
    expect(
      emptyOllamaResponseError("length", true, {
        title: "LFM Vision & Tools",
        model: "lfm3-vl:latest",
      }).message,
    ).toContain('Model "LFM Vision & Tools" (lfm3-vl:latest) used');
    expect(
      emptyOllamaResponseError("length", true, {
        title: "mistral-5-nano:latest",
        model: "mistral-5-nano:latest",
      }).message,
    ).toContain('Model "mistral-5-nano:latest" used');
  });

  it("throws instead of yielding empty reply when thinking eats budget", async () => {
    const chunk =
      JSON.stringify({
        model: "muse-glimmer:latest",
        created_at: "2026-12-16T20:00:00Z",
        message: { role: "assistant", content: "", thinking: "hmm..." },
        done: true,
        done_reason: "length",
      }) + "\n";
    const ollama = makeOllama([chunk]);
    await expect(
      collect(
        ollama._streamChat(
          [{ role: "user", content: "hi" }],
          new AbortController().signal,
          { stream: true },
        ),
      ),
    ).rejects.toThrow("entire output budget on thinking");
  });

  it("does not throw when content is present", async () => {
    const chunk =
      JSON.stringify({
        model: "muse-glimmer:latest",
        created_at: "2026-12-16T20:00:00Z",
        message: { role: "assistant", content: "hello" },
        done: true,
        done_reason: "stop",
      }) + "\n";
    const ollama = makeOllama([chunk]);
    const msgs = await collect(
      ollama._streamChat(
        [{ role: "user", content: "hi" }],
        new AbortController().signal,
        { stream: true },
      ),
    );
    expect(msgs).toEqual([{ role: "assistant", content: "hello" }]);
  });

  it("does not mask an abort as an empty reply", async () => {
    const chunk =
      JSON.stringify({
        model: "muse-glimmer:latest",
        message: { role: "assistant", content: "" },
        done: true,
        done_reason: "stop",
      }) + "\n";
    const ollama = makeOllama([chunk]);
    const controller = new AbortController();
    controller.abort();
    await expect(
      collect(
        ollama._streamChat(
          [{ role: "user", content: "hi" }],
          controller.signal,
          { stream: true },
        ),
      ),
    ).rejects.toThrow(/abort/i);
  });

  it("does not throw for a tool-call-only reply", async () => {
    const chunk =
      JSON.stringify({
        model: "muse-glimmer:latest",
        message: {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              function: {
                name: "read_image",
                arguments: { filepath: "x.jpg" },
              },
            },
          ],
        },
        done: true,
        done_reason: "stop",
      }) + "\n";
    const ollama = makeOllama([chunk]);
    const msgs = await collect(
      ollama._streamChat(
        [{ role: "user", content: "hi" }],
        new AbortController().signal,
        { stream: true },
      ),
    );
    expect(msgs[0].toolCalls).toHaveLength(1);
  });

  it("surfaces a server error verbatim, not as a parse error", async () => {
    const ollama = makeOllama([
      JSON.stringify({ error: "model not found" }) + "\n",
    ]);
    await expect(
      collect(
        ollama._streamChat(
          [{ role: "user", content: "hi" }],
          new AbortController().signal,
          { stream: true },
        ),
      ),
    ).rejects.toThrow(/^model not found$/);
  });
});

describe("Ollama empty length retry", () => {
  it("retries once with doubled budget and think off, then replies", async () => {
    const ollama = makeOllama([]);
    ollama.originName = "Manha";
    const bodies: any[] = [];
    let call = 0;
    ollama.fetch = vi.fn(async (_url: string, init: any) => {
      bodies.push(JSON.parse(init.body));
      call += 1;
      const chunk =
        call === 1
          ? JSON.stringify({
              message: { role: "assistant", content: "" },
              done: true,
              done_reason: "length",
            }) + "\n"
          : JSON.stringify({
              message: { role: "assistant", content: "Alba Berlin won." },
              done: true,
              done_reason: "stop",
            }) + "\n";
      return {
        status: 200,
        body: (async function* () {
          yield new TextEncoder().encode(chunk);
        })(),
      };
    });
    // _getModelFileParams stub drops options; use real param shaping
    ollama._getModelFileParams = (options: any, window: any) => ({
      num_predict: options.maxTokens,
      num_ctx: window?.numCtx,
    });
    const msgs = await collect(
      ollama._streamChat(
        [{ role: "user", content: "who won" }],
        new AbortController().signal,
        { stream: true, maxTokens: 4096, reasoning: true },
        { contextLength: 16384, maxTokens: 4096, numCtx: 16384 },
      ),
    );
    expect(msgs.filter((m: any) => m.content)).toEqual([
      { role: "assistant", content: "Alba Berlin won." },
    ]);
    expect(bodies).toHaveLength(2);
    expect(bodies[1].options.num_predict).toBe(8192);
    expect(bodies[1].options.num_ctx).toBe(16384);
    expect(bodies[1].think).toBe(false);
    expect(JSON.stringify(bodies[1].messages)).toContain("concisely");
  });

  it("retry budget never exceeds half the context window", async () => {
    const ollama = makeOllama([]);
    const bodies: any[] = [];
    let call = 0;
    ollama.fetch = vi.fn(async (_url: string, init: any) => {
      bodies.push(JSON.parse(init.body));
      call += 1;
      const chunk =
        JSON.stringify({
          message: {
            role: "assistant",
            content: call === 1 ? "" : "short reply",
          },
          done: true,
          done_reason: call === 1 ? "length" : "stop",
        }) + "\n";
      return {
        status: 200,
        body: (async function* () {
          yield new TextEncoder().encode(chunk);
        })(),
      };
    });
    ollama._getModelFileParams = (options: any, window: any) => ({
      num_predict: options.maxTokens,
      num_ctx: window?.numCtx,
    });
    const msgs = await collect(
      ollama._streamChat(
        [{ role: "user", content: "hi" }],
        new AbortController().signal,
        { stream: true, maxTokens: 4096, reasoning: true },
        { contextLength: 8192, maxTokens: 4096, numCtx: 8192 },
      ),
    );
    expect(msgs.at(-1)?.content).toBe("short reply");
    expect(bodies).toHaveLength(2);
    expect(bodies[1].think).toBe(false);
    expect(bodies[1].options.num_predict).toBeLessThanOrEqual(4096);
  });

  it.each([
    [1024, 512],
    [2048, 1024],
    [16384, 8192],
  ])(
    "retry budget is half the %i token context window",
    async (contextLength, expected) => {
      const ollama = makeOllama([]);
      const bodies: any[] = [];
      let call = 0;
      ollama.fetch = vi.fn(async (_url: string, init: any) => {
        bodies.push(JSON.parse(init.body));
        call += 1;
        const chunk =
          JSON.stringify({
            message: {
              role: "assistant",
              content: call === 1 ? "" : "short reply",
            },
            done: true,
            done_reason: call === 1 ? "length" : "stop",
          }) + "\n";
        return {
          status: 200,
          body: (async function* () {
            yield new TextEncoder().encode(chunk);
          })(),
        };
      });
      ollama._getModelFileParams = (options: any, window: any) => ({
        num_predict: options.maxTokens,
        num_ctx: window?.numCtx,
      });
      const msgs = await collect(
        ollama._streamChat(
          [{ role: "user", content: "hi" }],
          new AbortController().signal,
          { stream: true, maxTokens: 4096, reasoning: true },
          { contextLength, maxTokens: 4096, numCtx: contextLength },
        ),
      );
      expect(msgs.at(-1)?.content).toBe("short reply");
      expect(bodies).toHaveLength(2);
      expect(bodies[1].options.num_predict).toBe(expected);
    },
  );

  it("does not retry when the context window is too small for a useful budget", async () => {
    const ollama = makeOllama([]);
    let call = 0;
    ollama.fetch = vi.fn(async () => {
      call += 1;
      return {
        status: 200,
        body: (async function* () {
          yield new TextEncoder().encode(
            JSON.stringify({
              message: { role: "assistant", content: "" },
              done: true,
              done_reason: "length",
            }) + "\n",
          );
        })(),
      };
    });
    ollama._getModelFileParams = (options: any, window: any) => ({
      num_predict: options.maxTokens,
      num_ctx: window?.numCtx,
    });
    await expect(
      collect(
        ollama._streamChat(
          [{ role: "user", content: "hi" }],
          new AbortController().signal,
          { stream: true, maxTokens: 4096, reasoning: true },
          { contextLength: 128, maxTokens: 4096, numCtx: 128 },
        ),
      ),
    ).rejects.toThrow(/too small/);
    expect(call).toBe(1);
  });

  it("error names machine, context, budget and think state", () => {
    const message = emptyOllamaResponseError("length", false, {
      model: "muse-glimmer:latest",
      originName: "Manha",
      contextLength: 16384,
      maxTokens: 4096,
      reasoning: false,
    }).message;
    expect(message).toContain("on Manha");
    expect(message).toContain("4096 tokens");
    expect(message).toContain("16384 token context");
    expect(message).toContain("thinking off");
  });

  it("falls back to client-parsed tools when empty-length retry hits tool not found", async () => {
    const ollama = makeOllama([]);
    ollama._getModelFileParams = (options: any, window: any) => ({
      num_predict: options.maxTokens,
      num_ctx: window?.numCtx,
    });
    let call = 0;
    ollama.fetch = vi.fn(async () => {
      call += 1;
      const chunk =
        call === 1
          ? JSON.stringify({
              message: { role: "assistant", content: "" },
              done: true,
              done_reason: "length",
            }) + "\n"
          : call === 2
            ? JSON.stringify({
                error: "tool 'run_terminal_command' not found",
              }) + "\n"
            : JSON.stringify({
                message: {
                  role: "assistant",
                  content:
                    "<tool_call><function=run_terminal_command><parameter=command>pwd</parameter></function></tool_call>",
                },
                done: true,
                done_reason: "stop",
              }) + "\n";
      return {
        status: 200,
        body: (async function* () {
          yield new TextEncoder().encode(chunk);
        })(),
      };
    });
    const msgs = await collect(
      ollama._streamChat(
        [{ role: "user", content: "where am I" }],
        new AbortController().signal,
        {
          stream: true,
          tools: [
            {
              type: "function",
              function: { name: "run_terminal_command", parameters: {} },
            },
          ],
        },
      ),
    );
    expect(ollama.fetch).toHaveBeenCalledTimes(3);
    const withCalls = msgs.find((m: any) => m.toolCalls?.length);
    expect(withCalls?.toolCalls?.[0].function.name).toBe(
      "run_terminal_command",
    );
  });
});

describe("Ollama thinking cap", () => {
  it("aborts a thinking-only stream at the budget and retries think off", async () => {
    const ollama = makeOllama([]);
    ollama.model = "thinking-cap-model:latest";
    const bodies: any[] = [];
    const signals: AbortSignal[] = [];
    let produced = 0;
    let call = 0;
    ollama.fetch = vi.fn(async (_url: string, init: any) => {
      bodies.push(JSON.parse(init.body));
      signals.push(init.signal);
      call += 1;
      if (call > 1) {
        return {
          status: 200,
          body: (async function* () {
            yield new TextEncoder().encode(
              JSON.stringify({
                message: { role: "assistant", content: "direct reply" },
                done: true,
                done_reason: "stop",
              }) + "\n",
            );
          })(),
        };
      }
      return {
        status: 200,
        body: (async function* () {
          for (let i = 0; i < 200; i++) {
            produced += 1;
            yield new TextEncoder().encode(
              JSON.stringify({
                message: {
                  role: "assistant",
                  content: "",
                  thinking: "thinking ".repeat(20),
                },
                done: false,
              }) + "\n",
            );
          }
        })(),
      };
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const msgs = await collect(
        ollama._streamChat(
          [{ role: "user", content: "hi" }],
          new AbortController().signal,
          {
            stream: true,
            reasoning: true,
            reasoningBudgetTokens: 32,
            maxTokens: 16384,
          },
        ),
      );
      expect(msgs.at(-1)).toEqual({
        role: "assistant",
        content: "direct reply",
      });
    } finally {
      warn.mockRestore();
    }
    expect(call).toBe(2);
    expect(bodies[1].think).toBe(false);
    expect(signals[0].aborted).toBe(true);
    expect(produced).toBeLessThan(50);
  });

  it("keeps a tool call that follows thinking under the cap", async () => {
    const ollama = makeOllama([
      JSON.stringify({
        message: { role: "assistant", content: "", thinking: "short" },
        done: false,
      }) + "\n",
      JSON.stringify({
        message: {
          role: "assistant",
          content: "",
          tool_calls: [{ function: { name: "ls", arguments: {} } }],
        },
        done: true,
        done_reason: "stop",
      }) + "\n",
    ]);
    const msgs = await collect(
      ollama._streamChat(
        [{ role: "user", content: "list" }],
        new AbortController().signal,
        { stream: true, reasoning: true, reasoningBudgetTokens: 32 },
      ),
    );
    expect(ollama.fetch).toHaveBeenCalledTimes(1);
    expect(msgs.find((m: any) => m.toolCalls?.length)).toBeTruthy();
  });

  it("resends only the latest prior thinking, bounded to the cap", async () => {
    const ollama = makeOllama([
      JSON.stringify({
        message: { role: "assistant", content: "done" },
        done: true,
        done_reason: "stop",
      }) + "\n",
    ]);
    await collect(
      ollama._streamChat(
        [
          { role: "user", content: "first" },
          { role: "thinking", content: "OLD_MARKER " + "old ".repeat(5000) },
          { role: "assistant", content: "first reply" },
          { role: "user", content: "second" },
          {
            role: "thinking",
            content: "latest ".repeat(5000) + "TAIL_MARKER",
          },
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
        { stream: true, reasoning: true, reasoningBudgetTokens: 32 },
      ),
    );
    const body = JSON.parse(ollama.fetch.mock.calls[0][1].body);
    const sent = JSON.stringify(body.messages);
    expect(sent).not.toContain("OLD_MARKER");
    expect(sent).toContain("TAIL_MARKER");
    const thinking = body.messages.find((m: any) => m.thinking)?.thinking;
    expect(thinking.length).toBeLessThanOrEqual(32 * 4 + 16);
  });
});

describe("Ollama learned empty length", () => {
  it("second turn skips doomed think-on attempt, warns once, generic retry prompt", async () => {
    const ollama = makeOllama([]);
    ollama.model = "learned-empty-model:latest";
    ollama.originName = "TestBox";
    const bodies: any[] = [];
    ollama.fetch = vi.fn(async (_url: string, init: any) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      const empty = body.think !== false;
      const chunk =
        JSON.stringify({
          message: { role: "assistant", content: empty ? "" : "done" },
          done: true,
          done_reason: empty ? "length" : "stop",
        }) + "\n";
      return {
        status: 200,
        body: (async function* () {
          yield new TextEncoder().encode(chunk);
        })(),
      };
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const opts = { stream: true, maxTokens: 4096, reasoning: true };
      await collect(
        ollama._streamChat(
          [{ role: "user", content: "fix it" }],
          new AbortController().signal,
          opts,
        ),
      );
      await collect(
        ollama._streamChat(
          [{ role: "user", content: "again" }],
          new AbortController().signal,
          opts,
        ),
      );
    } finally {
      var warnCalls = [...warn.mock.calls];
      warn.mockRestore();
    }
    expect(bodies.map((b) => b.think)).toEqual([true, false, false]);
    expect(warnCalls).toHaveLength(1);
    expect(String(warnCalls[0][0])).toContain("learned-empty-model:latest");
    expect(String(warnCalls[0][0])).toContain("thinking is being skipped");
    const retryText = JSON.stringify(bodies[1].messages);
    expect(retryText).not.toContain("source URLs");
    expect(retryText).toContain("one complete tool call");
  });
});
