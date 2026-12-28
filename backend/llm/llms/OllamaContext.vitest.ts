import { describe, expect, it, vi } from "vitest";
import Ollama from "./Ollama";

describe("Ollama autodetect context", () => {
  it("detects trained context from model_info without num_ctx", async () => {
    const llm = new Ollama({ model: "AUTODETECT" } as any);
    (llm as any).fetch = async (url: string) => ({
      ok: true,
      json: async () =>
        String(url).includes("api/tags")
          ? { models: [{ name: "mistral-5-nano:latest" }] }
          : {
              capabilities: ["completion", "tools", "thinking"],
              parameters: "temperature 0.7",
              model_info: {
                "general.architecture": "mistral3",
                "mistral3.context_length": 1048576,
              },
            },
    });
    await llm.listModels();
    expect(llm.detectedContextLengths["mistral-5-nano:latest"]).toBe(1048576);
    expect(llm.detectedCapabilities["mistral-5-nano:latest"]).toContain(
      "thinking",
    );
  });
});

describe("Ollama context resolution before failing", () => {
  const required = [
    {
      role: "user" as const,
      content: "hi",
      metadata: { contextRequired: true },
    },
  ];
  const options = { maxTokens: 256, stream: true };
  const signal = new AbortController().signal;

  it("retries /api/show when the endpoint was down at first use, SSH tunnel case", async () => {
    const llm = new Ollama({
      apiBase: "http://127.0.0.1:11435/",
      model: "remote-model",
    });
    let showCalls = 0;
    (llm as any).fetch = vi.fn(async (url: string) => {
      const target = String(url);
      if (target.includes("api/ps")) {
        return { ok: true, status: 200, json: async () => ({ models: [] }) };
      }
      if (target.includes("api/show")) {
        showCalls += 1;
        if (showCalls === 1) throw new Error("ECONNREFUSED");
        return {
          ok: true,
          status: 200,
          json: async () => ({
            capabilities: ["completion"],
            parameters: "temperature 1",
            model_info: {
              "general.architecture": "fixture",
              "fixture.context_length": 131072,
            },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => "{}",
        json: async () => ({}),
      };
    });
    const window = await llm.resolveChatWindow(required, options, signal);
    expect(window.contextLength).toBe(131072);
    expect(window.numCtx).toBe(131072);
    expect(window.source).toBe("model-max");
    expect(window.trainedContextLength).toBe(131072);
    expect(llm.knownContextLength).toBe(131072);
    expect(showCalls).toBeGreaterThan(1);
  });

  it("falls back to /api/tags details context_length when /api/show has none", async () => {
    const llm = new Ollama({
      apiBase: "http://127.0.0.1:11435/",
      model: "remote-model",
    });
    (llm as any).fetch = vi.fn(async (url: string) => {
      const target = String(url);
      if (target.includes("api/ps")) {
        return { ok: true, status: 200, json: async () => ({ models: [] }) };
      }
      if (target.includes("api/tags")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            models: [
              {
                name: "remote-model:latest",
                details: { context_length: 65536 },
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ capabilities: ["completion"], parameters: "" }),
        text: async () => "{}",
      };
    });
    const window = await llm.resolveChatWindow(required, options, signal);
    expect(window.contextLength).toBe(65536);
    expect(window.numCtx).toBe(65536);
    expect(window.source).toBe("model-max");
    expect(window.trainedContextLength).toBe(65536);
  });

  it("names the model when context is truly unknown", async () => {
    const llm = new Ollama({
      apiBase: "http://127.0.0.1:11435/",
      model: "unknown-model",
    });
    (llm as any).fetch = vi.fn(async (url: string) => {
      const target = String(url);
      if (target.includes("api/ps") || target.includes("api/tags")) {
        return { ok: true, status: 200, json: async () => ({ models: [] }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ capabilities: ["completion"], parameters: "" }),
        text: async () => "{}",
      };
    });
    await expect(
      llm.resolveChatWindow(required, options, signal),
    ).rejects.toThrow(/unknown-model/);
  });

  it("reports disconnected SSH instead of unknown context", async () => {
    const llm = new Ollama({
      apiBase: "http://127.0.0.1:9/",
      model: "remote-model",
      origin: "ssh",
      originName: "GPU box",
      unavailable: true,
    } as any);
    await expect(
      llm.resolveChatWindow(required, options, signal),
    ).rejects.toThrow(/GPU box.*not activated/);
  });
});

describe("Ollama known context length", () => {
  it("trained max is effective, override wins, unknown stays unknown", async () => {
    const detected = new Ollama({
      apiBase: "http://127.0.0.1:11435/",
      model: "remote-model",
      detectedContextLength: 131072,
    } as any);
    expect(detected.trainedContextLength).toBe(131072);
    expect(detected.knownContextLength).toBe(131072);
    expect(detected.effectiveContextLength).toBe(131072);
    expect(detected.contextLength).toBe(131072);

    const unknown = new Ollama({
      apiBase: "http://127.0.0.1:11435/",
      model: "unknown-model",
    });
    expect((unknown as any).knownContextLength).toBeUndefined();

    const loaded = new Ollama({
      apiBase: "http://127.0.0.1:11435/",
      model: "remote-model",
      detectedContextLength: 131072,
    } as any);
    (loaded as any).fetch = vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () =>
        String(url).includes("api/ps")
          ? {
              models: [
                {
                  name: "remote-model:latest",
                  context_length: 65536,
                  digest: "d1",
                  size: 100,
                  size_vram: 50,
                },
              ],
            }
          : {
              capabilities: ["completion"],
              model_info: {
                "general.architecture": "fixture",
                "fixture.context_length": 131072,
              },
            },
      text: async () => "{}",
    }));
    const window = await loaded.resolveChatWindow(
      [{ role: "user", content: "hi" }],
      { maxTokens: 256, stream: true },
      new AbortController().signal,
    );
    expect(window.contextLength).toBe(131072);
    expect(window.numCtx).toBe(131072);
    expect(window.source).toBe("model-max");
    expect(loaded.loadedContextLength).toBe(65536);
    expect(loaded.trainedContextLength).toBe(131072);

    const override = new Ollama({
      apiBase: "http://127.0.0.1:11435/",
      model: "remote-model",
      contextLength: 98304,
      detectedContextLength: 131072,
    } as any);
    expect(override.configuredContextLength).toBe(98304);
    expect(override.knownContextLength).toBe(98304);
    expect(override.contextLength).toBe(98304);
  });

  it("local trained 262144 loaded 32768 resolves to the model max", async () => {
    const calls: string[] = [];
    const llm = new Ollama({
      apiBase: "http://127.0.0.1:11434/",
      model: "local-model",
      detectedContextLength: 262144,
    } as any);
    (llm as any).fetch = vi.fn(async (url: string) => {
      calls.push(String(url));
      return {
        ok: true,
        status: 200,
        json: async () =>
          String(url).includes("api/ps")
            ? {
                models: [
                  {
                    name: "local-model:latest",
                    context_length: 32768,
                    digest: "d1",
                    size: 100,
                    size_vram: 100,
                  },
                ],
              }
            : {
                capabilities: ["completion"],
                model_info: {
                  "general.architecture": "fixture",
                  "fixture.context_length": 262144,
                },
              },
        text: async () => "{}",
      };
    });
    const window = await llm.resolveChatWindow(
      [{ role: "user", content: "hi" }],
      { maxTokens: 256, stream: true },
      new AbortController().signal,
    );
    expect(window).toMatchObject({
      contextLength: 262144,
      numCtx: 262144,
      source: "model-max",
      trainedContextLength: 262144,
    });
    expect(calls.some((url) => url.includes("api/chat"))).toBe(false);
  });

  it("same model name on local and SSH endpoints stays isolated", async () => {
    const make = (apiBase: string, loadedCtx: number, trained: number) => {
      const llm = new Ollama({
        apiBase,
        model: "same-model",
        detectedContextLength: trained,
      } as any);
      (llm as any).fetch = vi.fn(async (url: string) => ({
        ok: true,
        status: 200,
        json: async () =>
          String(url).includes("api/ps")
            ? {
                models: [
                  {
                    name: "same-model:latest",
                    context_length: loadedCtx,
                    digest: apiBase,
                  },
                ],
              }
            : {
                capabilities: ["completion"],
                model_info: {
                  "general.architecture": "fixture",
                  "fixture.context_length": trained,
                },
              },
        text: async () => "{}",
      }));
      return llm;
    };
    const local = make("http://127.0.0.1:11434/", 32768, 262144);
    const ssh = make("http://127.0.0.1:11435/", 4096, 131072);
    const opts = { maxTokens: 256, stream: true };
    const sig = new AbortController().signal;
    const msg = [{ role: "user" as const, content: "hi" }];
    expect((await local.resolveChatWindow(msg, opts, sig)).contextLength).toBe(
      262144,
    );
    expect((await ssh.resolveChatWindow(msg, opts, sig)).contextLength).toBe(
      131072,
    );
    expect(local.loadedContextLength).toBe(32768);
    expect(ssh.loadedContextLength).toBe(4096);
    expect(local.trainedContextLength).toBe(262144);
    expect(ssh.trainedContextLength).toBe(131072);
  });

  it("rediscovery replaces stale names and changed context metadata", async () => {
    const llm = new Ollama({ model: "AUTODETECT" } as any);
    let generation = 0;
    (llm as any).fetch = async (url: string, init?: any) => ({
      ok: true,
      json: async () => {
        if (String(url).includes("api/tags")) {
          generation += 1;
          return {
            models: [
              {
                name: generation === 1 ? "old:latest" : "new:latest",
                details: { context_length: generation === 1 ? 32768 : 131072 },
              },
            ],
          };
        }
        const model = JSON.parse(init.body).model;
        return {
          capabilities: ["completion"],
          model_info: {
            "general.architecture": "fixture",
            "fixture.context_length": model === "old:latest" ? 32768 : 131072,
          },
        };
      },
    });
    expect(await llm.listModels()).toEqual(["old:latest"]);
    expect(llm.detectedContextLengths["old:latest"]).toBe(32768);
    expect(await llm.listModels()).toEqual(["new:latest"]);
    expect(llm.detectedContextLengths).toEqual({ "new:latest": 131072 });
    expect(llm.detectedCapabilities).toEqual({
      "new:latest": ["completion"],
    });
  });
});

describe("Ollama trained context architecture keys", () => {
  const options = { maxTokens: 256, stream: true };
  const signal = new AbortController().signal;
  const msg = [{ role: "user" as const, content: "hi" }];

  it.each([
    [
      { "general.architecture": "llama", "llama.context_length": 131072 },
      131072,
    ],
    [{ "general.architecture": "qwen2", "qwen2.context_length": 32768 }, 32768],
    [
      {
        "general.architecture": "muse-glimmer",
        "muse-glimmer.context_length": 1048576,
      },
      1048576,
    ],
    [{ "somearch.context_length": 65536 }, 65536],
  ])("reads %o as trained max %i", async (modelInfo, expected) => {
    const llm = new Ollama({
      apiBase: "http://127.0.0.1:11435/",
      model: "arch-model",
    });
    (llm as any).fetch = vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () =>
        String(url).includes("api/ps")
          ? { models: [] }
          : { capabilities: ["completion"], model_info: modelInfo },
      text: async () => "{}",
    }));
    const window = await llm.resolveChatWindow(msg, options, signal);
    expect(window.contextLength).toBe(expected);
    expect(window.numCtx).toBe(expected);
    expect(window.source).toBe("model-max");
  });
});
