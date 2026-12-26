import { describe, expect, it } from "vitest";
import { LLMConfigurationStatuses } from "@continuedev/shared/llm/constants";
import { RoutingRequirements } from "@continuedev/shared/llm/modelRouter";

import { ContinueConfig, ILLM } from "..";
import {
  routingRequirementsForChat,
  selectRoutedChatConfig,
  toRoutableModel,
} from "./chatModelRouting";

function fakeModel(overrides: Record<string, unknown> = {}): ILLM {
  return {
    title: "Local A",
    model: "model-a",
    apiBase: "http://127.0.0.1:11434/",
    contextLength: 32768,
    capabilities: { tools: true, uploadImage: true },
    getConfigurationStatus: () => LLMConfigurationStatuses.VALID,
    ...overrides,
  } as unknown as ILLM;
}

function fakeConfig(
  models: ILLM[],
  options: { routing?: boolean; selected?: ILLM | null } = {},
): ContinueConfig {
  return {
    modelsByRole: { chat: models },
    selectedModelByRole: {
      chat: options.selected === undefined ? models[0] : options.selected,
    },
    experimental: options.routing ? { enableModelRouting: true } : {},
  } as unknown as ContinueConfig;
}

const plainRequirements: RoutingRequirements = {
  estimatedInputTokens: 100,
  outputReserveTokens: 100,
};
const toolRequirements: RoutingRequirements = {
  ...plainRequirements,
  requiresTools: true,
};

describe("toRoutableModel", () => {
  it("maps identity, origin, context, capabilities and health from metadata", () => {
    expect(toRoutableModel(fakeModel())).toEqual({
      id: "Local A",
      origin: "local",
      contextLength: 32768,
      capabilities: { toolUse: true, imageInput: true },
      healthy: true,
    });
    expect(
      toRoutableModel(
        fakeModel({ origin: "ssh", originName: "gpu-box", model: "m" }),
      ).id,
    ).toBe("ssh:gpu-box:m");
    expect(
      toRoutableModel(fakeModel({ origin: "ssh", originName: "gpu-box" }))
        .origin,
    ).toBe("ssh");
    expect(
      toRoutableModel(fakeModel({ apiBase: "https://api.example.com/" }))
        .origin,
    ).toBe("cloud");
    expect(toRoutableModel(fakeModel({ apiBase: undefined })).origin).toBe(
      "unknown",
    );
    expect(toRoutableModel(fakeModel({ apiBase: "not a url" })).origin).toBe(
      "unknown",
    );
  });

  it("keeps unknown capability and context metadata unknown", () => {
    const routable = toRoutableModel(
      fakeModel({
        title: "Vision Tool Model",
        capabilities: {},
        _contextLength: undefined,
        contextLength: 32768,
        getConfigurationStatus: () => LLMConfigurationStatuses.MISSING_API_KEY,
      }),
    );
    expect(routable.capabilities).toEqual({
      toolUse: undefined,
      imageInput: undefined,
    });
    expect(routable.contextLength).toBeUndefined();
    expect(routable.healthy).toBe(false);
  });
});

describe("selectRoutedChatConfig flag off", () => {
  it("preserves existing selection exactly, even for ineligible models", () => {
    const textOnly = fakeModel({
      title: "Text Only",
      capabilities: { tools: false },
    });
    const config = fakeConfig([textOnly]);
    const result = selectRoutedChatConfig(config, undefined, toolRequirements);
    expect(result.config).toBe(config);
    expect(result.decision).toBeUndefined();
  });

  it("keeps pinned precedence and the legacy missing model error", () => {
    const a = fakeModel();
    const b = fakeModel({ title: "Local B", model: "model-b" });
    const config = fakeConfig([a, b]);
    expect(
      selectRoutedChatConfig(config, "Local B", plainRequirements).config
        .selectedModelByRole.chat,
    ).toBe(b);
    expect(() =>
      selectRoutedChatConfig(config, "Removed", plainRequirements),
    ).toThrow('The model "Removed" is no longer configured.');
  });
});

describe("selectRoutedChatConfig flag on", () => {
  it("automatic routing changes the model that actually executes", () => {
    const textOnly = fakeModel({
      title: "Text Only",
      capabilities: { tools: false, uploadImage: false },
    });
    const toolModel = fakeModel({ title: "Tool Model", model: "model-b" });
    const config = fakeConfig([textOnly, toolModel], { routing: true });
    const result = selectRoutedChatConfig(config, undefined, toolRequirements);
    expect(result.config.selectedModelByRole.chat).toBe(toolModel);
    expect(result.decision?.source).toBe("automatic");
    expect(result.decision?.excluded).toEqual([
      { id: "Text Only", reasons: ["tool-use capability missing or unknown"] },
    ]);
    expect(config.selectedModelByRole.chat).toBe(textOnly);
  });

  it("pinned selection retains precedence over automatic routing", () => {
    const a = fakeModel();
    const b = fakeModel({ title: "Local B", model: "model-b" });
    const config = fakeConfig([a, b], { routing: true });
    const result = selectRoutedChatConfig(config, "Local B", toolRequirements);
    expect(result.config.selectedModelByRole.chat).toBe(b);
    expect(result.decision?.source).toBe("pinned");
  });

  it("pinned ineligible model fails closed instead of substituting", () => {
    const textOnly = fakeModel({
      title: "Text Only",
      capabilities: { tools: false },
    });
    const toolModel = fakeModel({ title: "Tool Model", model: "model-b" });
    const config = fakeConfig([textOnly, toolModel], { routing: true });
    expect(() =>
      selectRoutedChatConfig(config, "Text Only", toolRequirements),
    ).toThrow(/pinned model Text Only cannot meet requirements/);
  });

  it("missing pinned model fails instead of substituting", () => {
    const config = fakeConfig([fakeModel()], { routing: true });
    expect(() =>
      selectRoutedChatConfig(config, "Removed", plainRequirements),
    ).toThrow(/pinned model Removed is unavailable/);
  });

  it("one-model configuration is selected when eligible", () => {
    const only = fakeModel();
    const config = fakeConfig([only], { routing: true });
    const result = selectRoutedChatConfig(config, undefined, toolRequirements);
    expect(result.config.selectedModelByRole.chat).toBe(only);
  });

  it("missing context metadata fails closed in a one-model configuration", () => {
    const only = fakeModel({ _contextLength: undefined });
    const config = fakeConfig([only], { routing: true });
    expect(() =>
      selectRoutedChatConfig(config, undefined, plainRequirements),
    ).toThrow(/context length missing or malformed/);
  });

  it("unknown vision metadata fails closed when images are required", () => {
    const unknownVision = fakeModel({ capabilities: { tools: true } });
    const config = fakeConfig([unknownVision], { routing: true });
    expect(() =>
      selectRoutedChatConfig(config, undefined, {
        ...plainRequirements,
        requiresVision: true,
      }),
    ).toThrow(/image-input capability missing or unknown/);
  });

  it("cloud automatic selection requires approval before use", () => {
    const cloud = fakeModel({ apiBase: "https://api.example.com/" });
    const config = fakeConfig([cloud], { routing: true });
    expect(() =>
      selectRoutedChatConfig(config, undefined, plainRequirements),
    ).toThrow(/approval required before use/);
  });

  it("no configured models is an actionable error", () => {
    const config = fakeConfig([], { routing: true, selected: null });
    expect(() =>
      selectRoutedChatConfig(config, undefined, plainRequirements),
    ).toThrow(/no eligible model/);
  });
});

describe("routingRequirementsForChat", () => {
  it("derives tool, vision and token requirements from the request", () => {
    const requirements = routingRequirementsForChat({
      messages: [
        { role: "user", content: "hello" },
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "imageUrl", imageUrl: { url: "data:image/png;base64,x" } },
          ],
        },
      ] as never,
      tools: [{ type: "function", function: { name: "read_file" } }],
      maxTokens: 512,
    });
    expect(requirements.requiresTools).toBe(true);
    expect(requirements.requiresVision).toBe(true);
    expect(requirements.outputReserveTokens).toBe(512);
    expect(requirements.estimatedInputTokens).toBeGreaterThan(1024);
  });
});
