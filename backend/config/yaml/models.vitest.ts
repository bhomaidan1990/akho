import { ModelConfig, modelSchema } from "../yaml-schema";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ContinueConfig, ILLMLogger } from "../..";
import { rectifySelectedModelsFromGlobalContext } from "../selectedModels";
import { llmsFromModelConfig } from "./models";

const selections = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn() }));
vi.mock("../../util/GlobalContext", () => ({
  GlobalContext: class {
    get = selections.get;
    update = selections.update;
  },
}));

// Mock the LLM classes
vi.mock("../../llm/llms", () => ({
  LLMClasses: [
    class MockOpenAI {
      static providerName = "openai";
      static defaultOptions = {
        completionOptions: {
          maxTokens: 2048,
        },
      };

      constructor(options: any) {
        Object.assign(this, options);
      }

      async listModels() {
        return ["gpt-4", "gpt-3.5-turbo"];
      }
    },
    class MockAnthropic {
      static providerName = "anthropic";
      static defaultOptions = {
        completionOptions: {
          maxTokens: 4096,
        },
      };

      constructor(options: any) {
        Object.assign(this, options);
      }

      async listModels() {
        return ["claude-3-5-sonnet-20241022", "claude-3-haiku-20240307"];
      }
    },
    class MockOllama {
      static providerName = "ollama";
      static defaultOptions = {};
      detectedCapabilities: Record<string, string[]> = {};
      detectedContextLengths: Record<string, number> = {};
      contextLength?: number;
      detectedContextLength?: number;

      constructor(options: any) {
        Object.assign(this, options);
      }

      get knownContextLength() {
        return this.contextLength ?? this.detectedContextLength;
      }

      async listModels() {
        if ((this as any).apiBase?.includes("46759")) {
          throw new Error(
            "Error fetching tags: request to http://127.0.0.1:46759/api/tags failed, reason: connect ECONNREFUSED 127.0.0.1:46759",
          );
        }
        this.detectedCapabilities = {
          "magistral:latest": ["completion", "tools", "thinking"],
          "llava:latest": ["completion", "vision"],
        };
        this.detectedContextLengths = { "magistral:latest": 1048576 };
        return ["magistral:latest", "llava:latest", "plain:latest"];
      }

      async detectModelCapabilities(model: string) {
        return (
          {
            "muse-glimmer:latest": [
              "completion",
              "vision",
              "tools",
              "thinking",
            ],
            "plain:latest": ["completion"],
          } as Record<string, string[]>
        )[model];
      }
    },
  ],
}));

describe("llmsFromModelConfig requestOptions merging", () => {
  let mockLLMLogger: ILLMLogger;
  let mockConfig: ContinueConfig;

  beforeEach(() => {
    mockLLMLogger = { log: vi.fn() } as any;
    mockConfig = {
      requestOptions: {
        timeout: 30000,
        headers: {
          "user-agent": "Continue/1.0.0",
        },
        proxy: "global-proxy",
      },
      mcpServerStatuses: [],
      rules: [],
      selectedModelByRole: {
        apply: null,
        autocomplete: null,
        chat: null,
        edit: null,
        embed: null,
        rerank: null,
        summarize: null,
      },
      modelsByRole: {
        apply: [],
        autocomplete: [],
        chat: [],
        edit: [],
        embed: [],
        rerank: [],
        summarize: [],
      },
      slashCommands: [],
      tools: [],
      allowAnonymousTelemetry: false,
    } as ContinueConfig;
    vi.clearAllMocks();
  });

  it("should merge model requestOptions with config requestOptions", async () => {
    const model: ModelConfig = {
      name: "test-openai",
      provider: "openai",
      model: "gpt-4",
      requestOptions: {
        timeout: 60000,
        headers: {
          Authorization: "Bearer token123",
        },
        proxy: "model-proxy",
      },
    };

    const result = await llmsFromModelConfig({
      model,
      uniqueId: "test-id",
      llmLogger: mockLLMLogger,
      config: mockConfig,
    });

    expect(result).toHaveLength(1);
    const llm = result[0];

    // The LLM should have merged requestOptions
    expect(llm.requestOptions).toEqual({
      timeout: 60000, // model-specific takes precedence
      headers: {
        "user-agent": "Continue/1.0.0", // from global request options
        Authorization: "Bearer token123", // from model
      },
      proxy: "model-proxy", // model-specific takes precedence
    });
  });

  it("should use config requestOptions when model has no requestOptions", async () => {
    const model: ModelConfig = {
      name: "test-openai",
      provider: "openai",
      model: "gpt-4",
      // no requestOptions
    };

    const result = await llmsFromModelConfig({
      model,
      uniqueId: "test-id",
      llmLogger: mockLLMLogger,
      config: mockConfig,
    });

    expect(result).toHaveLength(1);
    const llm = result[0];

    // The LLM should have config requestOptions
    expect(llm.requestOptions).toEqual(mockConfig.requestOptions);
  });

  it("should use model requestOptions when config has no requestOptions", async () => {
    const model: ModelConfig = {
      name: "test-openai",
      provider: "openai",
      model: "gpt-4",
      requestOptions: {
        timeout: 45000,
        headers: {
          "API-Key": "secret",
        },
      },
    };

    const configWithoutOptions = { ...mockConfig };
    delete configWithoutOptions.requestOptions;

    const result = await llmsFromModelConfig({
      model,
      uniqueId: "test-id",
      llmLogger: mockLLMLogger,
      config: configWithoutOptions,
    });

    expect(result).toHaveLength(1);
    const llm = result[0];

    // The LLM should have model requestOptions
    expect(llm.requestOptions).toEqual(model.requestOptions);
  });

  it("should handle empty headers correctly in merge", async () => {
    const model: ModelConfig = {
      name: "test-openai",
      provider: "openai",
      model: "gpt-4",
      requestOptions: {
        timeout: 60000,
        headers: {},
      },
    };

    const configWithEmptyHeaders = {
      ...mockConfig,
      requestOptions: {
        ...mockConfig.requestOptions!,
        headers: {},
      },
    };

    const result = await llmsFromModelConfig({
      model,
      uniqueId: "test-id",
      llmLogger: mockLLMLogger,
      config: configWithEmptyHeaders,
    });

    expect(result).toHaveLength(1);
    const llm = result[0];

    // When headers merge to empty object, they should be undefined
    expect(llm.requestOptions).toEqual({
      timeout: 60000,
      proxy: "global-proxy",
      headers: undefined,
    });
  });

  it("should handle autodetect models with merged requestOptions", async () => {
    const model: ModelConfig = {
      name: "autodetect-openai",
      provider: "openai",
      model: "AUTODETECT",
      requestOptions: {
        timeout: 120000,
        headers: {
          "X-Custom": "autodetect",
        },
      },
    };

    const result = await llmsFromModelConfig({
      model,
      uniqueId: "test-id",
      llmLogger: mockLLMLogger,
      config: mockConfig,
    });

    // Should return multiple models from listModels()
    expect(result.length).toBeGreaterThan(0);

    // Each detected model should have the merged requestOptions
    result.forEach((llm) => {
      expect(llm.requestOptions).toEqual({
        timeout: 120000, // model-specific takes precedence
        headers: {
          "user-agent": "Continue/1.0.0", // from global request options
          "X-Custom": "autodetect", // from model
        },
        proxy: "global-proxy", // from global request options
      });
    });
  });

  it("stale SSH tunnel port publishes zero models with one offline warning, no stack", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await llmsFromModelConfig({
      model: {
        name: "Manha",
        provider: "ollama",
        model: "AUTODETECT",
        apiBase: "http://127.0.0.1:46759",
        origin: "ssh",
        originName: "Manha",
      } as ModelConfig,
      uniqueId: "test-id",
      llmLogger: mockLLMLogger,
      config: mockConfig,
    });
    expect(result).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("Model provider offline: Manha");
    expect(warn.mock.calls[0][0]).not.toContain("46759");
    expect(warn.mock.calls[0]).toHaveLength(1);
    warn.mockRestore();
  });

  it("should handle unknown provider gracefully", async () => {
    const model: ModelConfig = {
      name: "unknown-provider",
      provider: "unknown",
      model: "unknown-model",
      requestOptions: {
        timeout: 60000,
      },
    };

    const result = await llmsFromModelConfig({
      model,
      uniqueId: "test-id",
      llmLogger: mockLLMLogger,
      config: mockConfig,
    });

    // Should return empty array for unknown provider
    expect(result).toHaveLength(0);
  });

  it("should preserve other model properties while merging requestOptions", async () => {
    const model: ModelConfig = {
      name: "test-anthropic",
      provider: "anthropic",
      model: "claude-3-5-sonnet-20241022",
      roles: ["chat", "summarize"],
      capabilities: ["tool_use", "image_input"],
      defaultCompletionOptions: {
        temperature: 0.7,
        maxTokens: 1000,
      },
      requestOptions: {
        timeout: 90000,
      },
    };

    const result = await llmsFromModelConfig({
      model,
      uniqueId: "test-id",
      llmLogger: mockLLMLogger,
      config: mockConfig,
    });

    expect(result).toHaveLength(1);
    const llm = result[0];

    // Should preserve model properties
    expect(llm.title).toBe("test-anthropic");
    expect(llm.completionOptions?.temperature).toBe(0.7);
    expect(llm.completionOptions?.maxTokens).toBe(1000);
    expect(llm.capabilities?.tools).toBe(true);
    expect(llm.capabilities?.uploadImage).toBe(true);

    // Should have merged requestOptions
    expect(llm.requestOptions).toEqual({
      timeout: 90000,
      headers: {
        "user-agent": "Continue/1.0.0",
      },
      proxy: "global-proxy",
    });
  });

  it("keeps Ollama runtime options from config.yaml completion options", async () => {
    const ollamaOptions = {
      numGpu: 0,
      numThreads: 8,
      mirostat: 2,
      useMmap: false,
    };
    const model = modelSchema.parse({
      name: "local",
      provider: "anthropic",
      model: "claude-3-5-sonnet-20241022",
      defaultCompletionOptions: { temperature: 0.2, ...ollamaOptions },
    });

    const [llm] = await llmsFromModelConfig({
      model,
      uniqueId: "test-id",
      llmLogger: mockLLMLogger,
      config: mockConfig,
    });

    expect(llm.completionOptions).toMatchObject({
      temperature: 0.2,
      ...ollamaOptions,
    });
  });

  it("should handle complex header merging scenarios", async () => {
    const model: ModelConfig = {
      name: "complex-headers",
      provider: "openai",
      model: "gpt-4",
      requestOptions: {
        headers: {
          Authorization: "Bearer model-token",
          Accept: "application/json", // Should override config Accept
          "X-Model-Specific": "true",
        },
      },
    };

    const configWithMoreHeaders = {
      ...mockConfig,
      requestOptions: {
        ...mockConfig.requestOptions!,
        headers: {
          ...mockConfig.requestOptions!.headers,
          Accept: "text/plain", // Should be overridden by model
          "Cache-Control": "no-cache",
        },
      },
    };

    const result = await llmsFromModelConfig({
      model,
      uniqueId: "test-id",
      llmLogger: mockLLMLogger,
      config: configWithMoreHeaders,
    });

    expect(result).toHaveLength(1);
    const llm = result[0];

    expect(llm.requestOptions?.headers).toEqual({
      "user-agent": "Continue/1.0.0", // from global request options
      "Cache-Control": "no-cache", // from global request options
      Authorization: "Bearer model-token", // from model
      Accept: "application/json", // from model (overrides config)
      "X-Model-Specific": "true", // from model
    });
  });

  it("keeps the SSH choice across port changes without selecting a cloud model while offline", async () => {
    const discover = (port: number) =>
      llmsFromModelConfig({
        model: {
          name: "GPU",
          provider: "ollama",
          model: "AUTODETECT",
          origin: "ssh",
          originName: "GPU",
          apiBase: `http://127.0.0.1:${port}`,
        },
        uniqueId: "test-id",
        llmLogger: mockLLMLogger,
        config: mockConfig,
      });
    const [remote] = await discover(11435);
    // Clean model name only: SSH is shown by icon and origin metadata.
    expect(remote.title).toBe("magistral:latest");
    // A selection stored by an older build still carries the SSH suffix;
    // it must be preserved while offline instead of falling back to cloud.
    const legacyTitle = "magistral:latest (SSH: GPU)";
    selections.get.mockReturnValue({ desktop: { chat: legacyTitle } });
    const [cloud] = await llmsFromModelConfig({
      model: { name: "Cloud", provider: "openai", model: "gpt-4" },
      uniqueId: "test-id",
      llmLogger: mockLLMLogger,
      config: mockConfig,
    });
    mockConfig.modelsByRole.chat = [cloud];
    mockConfig.modelsByRole.edit = [cloud];
    const offline = rectifySelectedModelsFromGlobalContext(
      mockConfig,
      "desktop",
    );
    expect(offline.selectedModelByRole.chat).toBeNull();
    expect(selections.update).toHaveBeenCalledWith(
      "selectedModelsByProfileId",
      {
        desktop: expect.objectContaining({ chat: legacyTitle, edit: "Cloud" }),
      },
    );
    const [reconnected] = await discover(51435);
    mockConfig.modelsByRole.chat.push(reconnected);
    expect(
      rectifySelectedModelsFromGlobalContext(mockConfig, "desktop")
        .selectedModelByRole.chat,
    ).toBe(reconnected);
  });

  it("takes tool, image and reasoning support of autodetected models from Ollama", async () => {
    const result = await llmsFromModelConfig({
      model: { name: "Ollama", provider: "ollama", model: "AUTODETECT" },
      uniqueId: "test-id",
      llmLogger: mockLLMLogger,
      config: mockConfig,
    });

    const support = Object.fromEntries(
      result.map((llm) => [
        llm.model,
        [
          !!llm.capabilities?.tools,
          !!llm.capabilities?.uploadImage,
          !!llm.capabilities?.reasoning,
        ],
      ]),
    );
    expect(support).toEqual({
      "magistral:latest": [true, false, true],
      "llava:latest": [false, true, false],
      "plain:latest": [false, false, false],
    });
  });

  it("unavailable AUTODETECT machine publishes zero placeholder models", async () => {
    const result = await llmsFromModelConfig({
      model: {
        name: "Machine A",
        provider: "ollama",
        model: "AUTODETECT",
        apiBase: "http://127.0.0.1:9",
        origin: "ssh",
        originName: "Machine A",
        unavailable: true,
      },
      uniqueId: "test-id",
      llmLogger: mockLLMLogger,
      config: mockConfig,
    });
    expect(result).toEqual([]);
  });

  it("uses live detected context without SSH or thinking caps", async () => {
    const result = await llmsFromModelConfig({
      model: {
        name: "Jetson",
        provider: "ollama",
        model: "AUTODETECT",
        origin: "ssh",
        originName: "Jetson",
        apiBase: "http://127.0.0.1:11435",
      },
      uniqueId: "test-id",
      llmLogger: mockLLMLogger,
      config: mockConfig,
    });
    const thinking = result.find(
      (llm) => llm.model === "magistral:latest",
    ) as any;
    expect(thinking.knownContextLength).toBe(1048576);
    expect(thinking.detectedContextLength).toBe(1048576);
    expect(thinking.completionOptions.maxTokens).toBeUndefined();
    const plain = result.find((llm) => llm.model === "plain:latest") as any;
    expect(plain.knownContextLength).toBeUndefined();
    expect(plain.detectedContextLength).toBeUndefined();
    expect(plain.completionOptions.maxTokens).toBeUndefined();
  });

  it("explicit per-model overrides win over autodetect caps", async () => {
    const result = await llmsFromModelConfig({
      model: {
        name: "Jetson",
        provider: "ollama",
        model: "AUTODETECT",
        apiBase: "http://127.0.0.1:11435",
        contextLength: 65536,
        defaultCompletionOptions: { maxTokens: 32768 },
      },
      uniqueId: "test-id",
      llmLogger: mockLLMLogger,
      config: mockConfig,
    });
    const thinking = result.find(
      (llm) => llm.model === "magistral:latest",
    ) as any;
    expect(thinking.contextLength).toBe(65536);
    expect(thinking.completionOptions.maxTokens).toBe(32768);
  });

  it("explicit context wins without conflating max output tokens", async () => {
    const result = await llmsFromModelConfig({
      model: {
        name: "Jetson",
        provider: "ollama",
        model: "AUTODETECT",
        apiBase: "http://127.0.0.1:11435",
        contextLength: 32768,
      },
      uniqueId: "test-id",
      llmLogger: mockLLMLogger,
      config: mockConfig,
    });
    const thinking = result.find(
      (llm) => llm.model === "magistral:latest",
    ) as any;
    expect(thinking.contextLength).toBe(32768);
    expect(thinking.completionOptions.maxTokens).toBeUndefined();
  });

  it("applies discovered-model overrides carried on AUTODETECT", async () => {
    const result = await llmsFromModelConfig({
      model: {
        name: "Jetson",
        provider: "ollama",
        model: "AUTODETECT",
        origin: "ssh",
        apiBase: "http://127.0.0.1:11435",
        modelOverrides: {
          "magistral:latest": { contextLength: 131072, maxTokens: 32768 },
        },
      },
      uniqueId: "test-id",
      llmLogger: mockLLMLogger,
      config: mockConfig,
    });
    const thinking = result.find(
      (llm) => llm.model === "magistral:latest",
    ) as any;
    expect(thinking.contextLength).toBe(131072);
    expect(thinking.completionOptions.maxTokens).toBe(32768);
    const plain = result.find((llm) => llm.model === "plain:latest") as any;
    expect(plain.knownContextLength).toBeUndefined();
    expect(plain.completionOptions.maxTokens).toBeUndefined();
  });

  it("merges Ollama-reported vision into an explicit model configured with only tool_use", async () => {
    const [llm] = await llmsFromModelConfig({
      model: {
        name: "Muse Glimmer (ai-pc)",
        provider: "ollama",
        model: "muse-glimmer:latest",
        apiBase: "http://localhost:11435",
        capabilities: ["tool_use"],
      },
      uniqueId: "test-id",
      llmLogger: mockLLMLogger,
      config: mockConfig,
    });
    expect(llm.capabilities?.tools).toBe(true);
    expect(llm.capabilities?.uploadImage).toBe(true);
  });

  it("Ollama-reported capabilities override a config image_input claim", async () => {
    const [llm] = await llmsFromModelConfig({
      model: {
        name: "Plain VL",
        provider: "ollama",
        model: "plain:latest",
        capabilities: ["tool_use", "image_input"],
      },
      uniqueId: "test-id",
      llmLogger: mockLLMLogger,
      config: mockConfig,
    });
    // /api/show says completion only: no vision encoder, whatever
    // the config or the "-vl" style name claims.
    expect(llm.capabilities?.uploadImage).toBe(false);
    expect(llm.capabilities?.tools).toBe(false);
  });

  it("reported no-vision is explicit false, not heuristic fallback", async () => {
    const [llm] = await llmsFromModelConfig({
      model: {
        name: "Plain",
        provider: "ollama",
        model: "plain:latest",
        capabilities: ["tool_use"],
      },
      uniqueId: "test-id",
      llmLogger: mockLLMLogger,
      config: mockConfig,
    });
    expect(llm.capabilities?.tools).toBe(false);
    expect(llm.capabilities?.uploadImage).toBe(false);
  });
});
