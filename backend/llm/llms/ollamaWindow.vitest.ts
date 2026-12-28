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
  const bodies: {
    messages: unknown[];
    options: { num_ctx?: number; num_predict: number };
  }[] = [];
  let loaded: number | undefined;
  let trained: number | undefined;
  let cold: boolean;
  let rejectAboveLoaded: boolean;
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
            models: cold
              ? []
              : [
                  {
                    name: "fixture:latest",
                    context_length: loaded,
                    digest: "sha-fixture",
                  },
                ],
          }),
        );
      } else if (request.url === "/api/chat") {
        const body = JSON.parse(data);
        bodies.push(body);
        if (rejectAboveLoaded && body.options?.num_ctx > loaded!) {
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
    rejectAboveLoaded = false;
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Missing port");
    apiBase = `http://127.0.0.1:${address.port}/`;
    model = new Ollama({ apiBase, model: "fixture" });
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("cold model sends the trained maximum on the chat request, no preload", async () => {
    cold = true;
    await finish(model.streamChat(prompt(10), signal, options));
    expect(bodies).toHaveLength(1);
    expect(bodies[0].messages.length).toBeGreaterThan(0);
    expect(bodies[0].options.num_ctx).toBe(16384);
  });

  it("muse-glimmer-1.5 numbers: trained 1048576 loaded 32768 runs at model max", async () => {
    trained = 1048576;
    loaded = 32768;
    const glimmer = new Ollama({ apiBase, model: "fixture" });
    const messages = prompt(10);
    const window = await glimmer.resolveChatWindow(messages, options, signal);
    expect(window).toMatchObject({
      contextLength: 1048576,
      numCtx: 1048576,
      source: "model-max",
      trainedContextLength: 1048576,
      increased: true,
    });
    expect(glimmer.knownContextLength).toBe(1048576);
    expect(glimmer.effectiveContextLength).toBe(1048576);
    expect(glimmer.loadedContextLength).toBe(32768);
    const compiled = glimmer.compileChatMessages(messages, options, window);
    expect(compiled.breakdown?.contextLength).toBe(1048576);
    expect(compiled.breakdown?.contextLengthSource).toBe("model-max");
    await finish(glimmer.streamChat(messages, signal, options));
    expect(bodies.at(-1)?.options.num_ctx).toBe(1048576);
  });

  it("generic trained X loaded Y always resolves to X", async () => {
    for (const [trainedCtx, loadedCtx] of [
      [262144, 32768],
      [131072, 4096],
      [8192, 8192],
    ]) {
      trained = trainedCtx;
      loaded = loadedCtx;
      const candidate = new Ollama({ apiBase, model: "fixture" });
      const window = await candidate.resolveChatWindow(
        prompt(10),
        options,
        signal,
      );
      expect(window.contextLength).toBe(trainedCtx);
      expect(window.numCtx).toBe(trainedCtx);
      expect(window.source).toBe("model-max");
    }
  });

  it("explicit override wins below and above loaded, capped by trained", async () => {
    trained = 65536;
    loaded = 8192;
    for (const [configured, expected] of [
      [4096, 4096],
      [32768, 32768],
      [131072, 65536],
    ]) {
      const explicit = new Ollama({
        apiBase,
        model: "fixture",
        contextLength: configured,
      });
      const window = await explicit.resolveChatWindow(
        prompt(10),
        options,
        signal,
      );
      expect(window.contextLength).toBe(expected);
      expect(window.numCtx).toBe(expected);
      expect(window.source).toBe("configured");
      expect(explicit.knownContextLength).toBe(expected);
    }
    const explicit = new Ollama({
      apiBase,
      model: "fixture",
      contextLength: 32768,
    });
    await finish(explicit.streamChat(prompt(10), signal, options));
    expect(bodies.at(-1)?.options.num_ctx).toBe(32768);
  });

  it("sizes the default output budget from the model max window", async () => {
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
      { num_ctx: 131072, num_predict: 4096 },
      { num_ctx: 131072, num_predict: 16384 },
    ]);
  });

  it("concurrent direct requests both use the model max", async () => {
    await Promise.all(
      [prompt(2500), [...prompt(5000), ...prompt(20)]].map((messages) =>
        finish(model.streamChat(messages, signal, options)),
      ),
    );
    expect(bodies.map((b) => b.options.num_ctx).sort()).toEqual([16384, 16384]);
    expect(model.trainedContextLength).toBe(16384);
    expect(model.loadedContextLength).toBe(2048);
  });

  it("precompiled plan window is consumed once, then recomputed", async () => {
    const messages = prompt(10);
    const window = await model.resolveChatWindow(messages, options, signal);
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
    expect(compiled.breakdown?.contextLength).toBe(16384);
    expect(bodies[0].options).toMatchObject({
      num_ctx: 16384,
      num_predict: 256,
    });
    await run();
    expect(bodies).toHaveLength(2);
    expect(bodies[1].options.num_ctx).toBe(16384);
  });

  it("unknown trained keeps loaded, and truly unknown guesses no num_ctx", async () => {
    const fixed = new MockLLM({ model: "mock", contextLength: 1024 });
    expect(
      fixed.compileChatMessages(prompt(20), options).breakdown?.contextLength,
    ).toBe(1024);
    trained = undefined;
    loaded = 2048;
    const loadedOnly = new Ollama({ apiBase, model: "fixture" });
    const window = await loadedOnly.resolveChatWindow(
      prompt(10),
      options,
      signal,
    );
    expect(window).toMatchObject({
      contextLength: 2048,
      numCtx: 2048,
      source: "loaded",
    });
    loaded = undefined;
    cold = true;
    const unknown = new Ollama({ apiBase, model: "fixture" });
    await finish(unknown.streamChat(prompt(20), signal, options));
    expect(bodies.at(-1)?.options).not.toHaveProperty("num_ctx");
    expect(unknown.knownContextLength).toBeUndefined();
    const notLoaded = await unknown.resolveChatWindow(
      prompt(20),
      options,
      signal,
    );
    expect(notLoaded.source).toBe("unknown-default");
    expect(notLoaded.numCtx).toBeUndefined();
    await expect(
      unknown.resolveChatWindow(
        [
          {
            role: "user",
            content: "hi",
            metadata: { contextRequired: true },
          },
        ],
        options,
        signal,
      ),
    ).rejects.toThrow(/did not report its context length/);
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
    const window = await model.resolveChatWindow(messages, options, signal);
    expect(window.contextLength).toBe(4096);
    expect(window.source).toBe("model-max");
    const compiled = model.compileChatMessages(messages, options, window);
    expect(compiled.didPrune).toBe(true);
    expect(compiled.compiledChatMessages[0].content).toBe(messages[0].content);
  });

  it("reports server rejection at model max without replaying smaller", async () => {
    rejectAboveLoaded = true;
    await expect(
      finish(model.streamChat(prompt(10), signal, options)),
    ).rejects.toThrow(/16384.*Insufficient memory/s);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].options.num_ctx).toBe(16384);
  });
});
