import { createServer } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../../index";
import MockLLM from "./Mock";
import Ollama from "./Ollama";

vi.mock("../../data/devdataSqlite.js", () => ({
  DevDataSqliteDb: { logTokensGenerated: vi.fn() },
}));
vi.mock("../../data/log.js", () => ({
  DataLogger: { getInstance: () => ({ logDevData: vi.fn() }) },
}));

const prompt = (size: number): ChatMessage[] => [
  { role: "user", content: "evidence ".repeat(size) },
];
const options = { maxTokens: 256, stream: true };
const signal = new AbortController().signal;

async function finish(stream: ReturnType<Ollama["streamChat"]>) {
  let next = await stream.next();
  while (!next.done) next = await stream.next();
  return next.value;
}

describe("Ollama context on the wire", () => {
  const bodies: { options: { num_ctx?: number; num_predict: number } }[] = [];
  let loaded: number | undefined;
  let trained: number | undefined;
  let cold: boolean;
  let rejectGrowth: boolean;
  let vram: number | undefined;
  let digest: string;
  let oomAbove: number | undefined;
  let missingFromPs: number;
  let hiddenAfterLoad: number | undefined;
  let apiBase: string;
  let model: Ollama;
  const server = createServer((request, response) => {
    let data = "";
    request.on("data", (chunk) => {
      data += chunk;
    });
    request.on("end", () => {
      if (request.url === "/api/show") {
        response.end(
          JSON.stringify({ model_info: { "llama.context_length": trained } }),
        );
      } else if (request.url === "/api/ps") {
        response.end(
          JSON.stringify({
            models:
              cold || missingFromPs-- > 0
                ? []
                : [
                    {
                      name: "fixture:latest",
                      context_length: loaded,
                      digest,
                      ...(vram === undefined
                        ? {}
                        : {
                            size: 1000 + loaded!,
                            size_vram: Math.min(1000 + loaded!, vram),
                          }),
                    },
                  ],
          }),
        );
      } else if (request.url === "/api/chat") {
        const body = JSON.parse(data);
        bodies.push(body);
        if (!body.messages.length) {
          if (oomAbove !== undefined && body.options?.num_ctx > oomAbove) {
            response.writeHead(500);
            response.end("model requires more system memory");
            return;
          }
          cold = false;
          if (body.options?.num_ctx) loaded = body.options.num_ctx;
          if (
            hiddenAfterLoad !== undefined &&
            body.options?.num_ctx === hiddenAfterLoad
          ) {
            hiddenAfterLoad = undefined;
            missingFromPs = 1;
          }
          response.end("{}");
          return;
        }
        if (rejectGrowth && body.options.num_ctx > loaded!) {
          response.writeHead(500);
          response.end("Insufficient memory");
          return;
        }
        response.end(
          JSON.stringify({
            done: true,
            prompt_eval_count: 101,
            eval_count: 2,
            message: { role: "assistant", content: "ok" },
          }) + "\n",
        );
      } else {
        response.writeHead(404);
        response.end();
      }
    });
  });

  beforeEach(async () => {
    bodies.length = 0;
    loaded = 2048;
    cold = false;
    trained = 16384;
    rejectGrowth = false;
    vram = undefined;
    digest = `sha-${Math.random()}`;
    oomAbove = undefined;
    missingFromPs = 0;
    hiddenAfterLoad = undefined;
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Missing port");
    apiBase = `http://127.0.0.1:${address.port}/`;
    model = new Ollama({
      apiBase,
      model: "fixture",
      detectedContextLength: 1024,
    });
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("loads a cold model at the server default before measuring its first request", async () => {
    cold = true;
    await finish(model.streamChat(prompt(10), signal, options));
    expect(bodies[0]).toEqual({
      model: "fixture",
      messages: [],
      stream: false,
    });
    expect(bodies[1].options.num_ctx).toBe(2048);
  });

  it("uses the first loaded allocation, not the trained or detected size, and consumes approval once", async () => {
    const requestContextGrowth = vi.fn(async () => true);
    const messages = prompt(2500);
    const window = await model.resolveChatWindow(messages, options, signal, {
      requestContextGrowth,
    });
    expect(requestContextGrowth).toHaveBeenCalledWith(
      expect.objectContaining({ current: 2048, proposed: 4096 }),
      signal,
    );
    const compiled = model.compileChatMessages(messages, options, window);
    const ticket = {
      precompiled: true,
      contextPlanId: model.saveChatWindow(window),
    };
    const run = () =>
      finish(
        model.streamChat(
          compiled.compiledChatMessages,
          signal,
          options,
          ticket,
        ),
      );
    const result = await run();
    expect(result.usage).toEqual({ promptTokens: 101, completionTokens: 2 });
    expect(compiled.breakdown?.contextLength).toBe(4096);
    expect(bodies[0].options).toMatchObject({
      num_ctx: 4096,
      num_predict: 256,
    });
    await run();
    expect(bodies).toHaveLength(2);
  });

  it("explicit config contextLength wins over loaded 8192-style default without growth approval", async () => {
    trained = 65536;
    loaded = 8192;
    const explicit = new Ollama({
      apiBase,
      model: "fixture",
      contextLength: 32768,
    });
    const requestContextGrowth = vi.fn(async () => true);
    const window = await explicit.resolveChatWindow(
      prompt(10),
      options,
      signal,
      { requestContextGrowth },
    );
    expect(window.contextLength).toBe(32768);
    expect(window.numCtx).toBe(32768);
    expect(requestContextGrowth).not.toHaveBeenCalled();
    await finish(
      explicit.streamChat(prompt(10), signal, options, undefined, {
        requestContextGrowth,
      }),
    );
    expect(bodies.at(-1)?.options.num_ctx).toBe(32768);
  });

  it("sizes the default output budget from the loaded window and reserves thinking on top", async () => {
    trained = 131072;
    loaded = 32768;
    const autodetected = new Ollama({ apiBase, model: "fixture" });
    await finish(autodetected.streamChat(prompt(10), signal, { stream: true }));
    await finish(
      autodetected.streamChat(prompt(10), signal, {
        stream: true,
        reasoning: true,
      }),
    );
    expect(bodies.map((body) => body.options)).toEqual([
      { num_ctx: 32768, num_predict: 4096 },
      { num_ctx: 32768, num_predict: 8192 },
    ]);
  });

  it("isolates concurrent direct requests and does not ask to retain old history", async () => {
    const requestContextGrowth = vi.fn(async () => true);
    await Promise.all(
      [prompt(2500), [...prompt(5000), ...prompt(20)]].map((messages) =>
        finish(
          model.streamChat(messages, signal, options, undefined, {
            requestContextGrowth,
          }),
        ),
      ),
    );
    expect(requestContextGrowth).toHaveBeenCalledTimes(1);
    expect(bodies.map((b) => b.options.num_ctx).sort()).toEqual([2048, 4096]);
    expect(model.contextLength).toBe(1024);
  });

  it("keeps explicit and fixed limits and never resizes when capacity is unknown", async () => {
    const requestContextGrowth = vi.fn(async () => true);
    const capped = new Ollama({
      apiBase,
      model: "fixture",
      contextLength: 1024,
    });
    const fixed = new MockLLM({ model: "mock", contextLength: 1024 });
    expect(
      fixed.compileChatMessages(prompt(20), {}).breakdown?.outputReserve,
    ).toBe(256);
    await finish(
      fixed.streamChat(prompt(20), signal, options, {
        precompiled: true,
        contextPlanId: "stale",
      }),
    );
    expect(
      fixed.compileChatMessages(prompt(20), options).breakdown?.contextLength,
    ).toBe(1024);
    await finish(
      capped.streamChat(prompt(20), signal, options, undefined, {
        requestContextGrowth,
      }),
    );
    expect(bodies[0].options.num_ctx).toBe(1024);
    loaded = undefined;
    await finish(
      model.streamChat(prompt(20), signal, options, undefined, {
        requestContextGrowth,
      }),
    );
    expect(bodies[1].options).not.toHaveProperty("num_ctx");
    // Trained context from /api/show model_info is capacity evidence
    // even when the model is not loaded yet (SSH autodetect).
    expect(
      (
        await model.resolveChatWindow(prompt(2500), options, signal, {
          requestContextGrowth,
        })
      ).contextLength,
    ).toBe(16384);
    loaded = 2048;
    trained = undefined;
    const unknown = new Ollama({ apiBase, model: "fixture" });
    expect(
      (
        await unknown.resolveChatWindow(prompt(2500), options, signal, {
          requestContextGrowth,
        })
      ).contextLength,
    ).toBe(2048);
    expect(requestContextGrowth).not.toHaveBeenCalled();
  });

  it("fits mandatory evidence within the trained limit by dropping optional pairs", async () => {
    trained = 4096;
    const messages: ChatMessage[] = [
      ...prompt(2500).map((m) => ({ ...m, metadata: { contextStart: true } })),
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "files",
            type: "function",
            function: { name: "ls", arguments: "{}" },
          },
        ],
      },
      { role: "tool", toolCallId: "files", content: "optional ".repeat(5000) },
      ...prompt(10),
    ];
    const requestContextGrowth = vi.fn(async () => true);
    const window = await model.resolveChatWindow(messages, options, signal, {
      requestContextGrowth,
    });
    expect(window.contextLength).toBe(4096);
    const compiled = model.compileChatMessages(messages, options, window);
    expect(compiled.didPrune).toBe(true);
    expect(compiled.compiledChatMessages[0].content).toBe(messages[0].content);
  });

  it("does not send a truncated mandatory prompt on denial, cancellation or unattended overflow", async () => {
    const requestContextGrowth = vi.fn(async () => false);
    for (const ide of [{ requestContextGrowth }, undefined]) {
      await expect(
        finish(model.streamChat(prompt(2500), signal, options, undefined, ide)),
      ).rejects.toThrow(/context/i);
    }
    const controller = new AbortController();
    await expect(
      finish(
        model.streamChat(prompt(2500), controller.signal, options, undefined, {
          requestContextGrowth: async () => {
            controller.abort();
            return true;
          },
        }),
      ),
    ).rejects.toThrow(/abort/i);
    expect(bodies).toHaveLength(0);
  });

  it("reports server rejection without silently replaying a smaller request", async () => {
    rejectGrowth = true;
    await expect(
      finish(
        model.streamChat(prompt(2500), signal, options, undefined, {
          requestContextGrowth: async () => true,
        }),
      ),
    ).rejects.toThrow(/4096.*Insufficient memory/s);
    expect(bodies).toHaveLength(1);
  });

  describe("fits the window to GPU memory without a configured context", () => {
    const run = async (target = model) => {
      await finish(target.streamChat(prompt(10), signal, options));
      return bodies.map((body) => body.options?.num_ctx);
    };

    it("loads the trained window when it stays on the GPU", async () => {
      vram = 1_000_000;
      expect(await run()).toEqual([16384, 16384]);
      expect(await run()).toEqual([16384, 16384, 16384]);
    });

    it("steps down by powers of two to the largest window that fits", async () => {
      vram = 1000 + 8192;
      expect(await run()).toEqual([16384, 8192, 8192]);
    });

    it("reloads the server default when no larger window fits", async () => {
      vram = 1000 + 3000;
      expect(await run()).toEqual([16384, 8192, 4096, 2048, 2048]);
    });

    it("steps down when Ollama refuses a window for lack of memory", async () => {
      vram = 1_000_000;
      oomAbove = 4096;
      expect(await run()).toEqual([16384, 8192, 4096, 4096]);
    });

    it("keeps the loaded window and probes again when the model vanishes from ps mid-probe", async () => {
      vram = 1_000_000;
      hiddenAfterLoad = 16384;
      expect(await run()).toEqual([16384, 2048]);
      expect(await run()).toEqual([16384, 2048, 16384]);
    });

    it("never probes a model that already spills to the CPU, an unreported size, or a configured window", async () => {
      vram = 500;
      expect(await run()).toEqual([2048]);
      vram = undefined;
      digest = "unreported";
      expect(await run()).toEqual([2048, 2048]);
      vram = 1_000_000;
      digest = "configured";
      const configured = new Ollama({
        apiBase,
        model: "fixture",
        contextLength: 4096,
      });
      expect(await run(configured)).toEqual([2048, 2048, 4096]);
    });
  });
});
