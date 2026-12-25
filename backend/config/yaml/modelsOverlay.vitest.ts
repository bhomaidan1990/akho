import { describe, expect, it } from "vitest";

import { mergeModelsOverlay, parseModelsOverlay } from "./modelsOverlay";

describe("desktop SSH models overlay", () => {
  it("accepts loopback Ollama models only", () => {
    const models = parseModelsOverlay(
      [
        "models:",
        '  - name: "SSH: GPU"',
        "    provider: ollama",
        "    model: AUTODETECT",
        "    apiBase: http://127.0.0.1:11435",
        "    origin: ssh",
        "    originName: GPU",
        "  - name: Remote",
        "    provider: ollama",
        "    model: x",
        "    apiBase: http://example.com:11434",
        "  - name: Cloud",
        "    provider: openai",
        "    model: gpt",
        "    apiBase: http://127.0.0.1:9999",
        "  - name: Keyed",
        "    provider: ollama",
        "    model: x",
        "    apiBase: http://127.0.0.1:11435",
        "    apiKey: should-not-survive",
      ].join("\n"),
    );
    expect(models).toEqual([
      {
        name: "SSH: GPU",
        provider: "ollama",
        model: "AUTODETECT",
        apiBase: "http://127.0.0.1:11435",
        origin: "ssh",
        originName: "GPU",
      },
      {
        name: "Keyed",
        provider: "ollama",
        model: "x",
        apiBase: "http://127.0.0.1:11435",
        origin: "ssh",
      },
    ]);
  });

  it("preserves bounded context and per-model output overrides", () => {
    const models = parseModelsOverlay(
      [
        "models:",
        "  - name: Jetson",
        "    provider: ollama",
        "    model: mistral-5-nano:latest",
        "    apiBase: http://127.0.0.1:11435",
        "    origin: ssh",
        "    originName: Jetson",
        "    contextLength: 131072",
        "    defaultCompletionOptions: { maxTokens: 32768 }",
        "  - name: Bad",
        "    provider: ollama",
        "    model: x",
        "    apiBase: http://127.0.0.1:11435",
        "    contextLength: 99999999",
        "    defaultCompletionOptions: { maxTokens: -5, temperature: 2 }",
      ].join("\n"),
    );
    expect(models[0]).toMatchObject({
      contextLength: 131072,
      defaultCompletionOptions: { maxTokens: 32768 },
    });
    expect(models[1]).not.toHaveProperty("contextLength");
    expect(models[1]).not.toHaveProperty("defaultCompletionOptions");
  });

  it("preserves bounded discovered-model overrides on AUTODETECT only", () => {
    const models = parseModelsOverlay(
      [
        "models:",
        "  - name: Jetson",
        "    provider: ollama",
        "    model: AUTODETECT",
        "    apiBase: http://127.0.0.1:11435",
        "    modelOverrides:",
        "      mistral-5-nano:latest: { contextLength: 131072, maxTokens: 32768 }",
        "      bad: { contextLength: 99999999, maxTokens: -5 }",
        "  - name: Explicit",
        "    provider: ollama",
        "    model: x",
        "    apiBase: http://127.0.0.1:11435",
        "    modelOverrides: { y: { maxTokens: 32768 } }",
      ].join("\n"),
    );
    expect(models[0].modelOverrides).toEqual({
      "mistral-5-nano:latest": { contextLength: 131072, maxTokens: 32768 },
    });
    expect(models[1]).not.toHaveProperty("modelOverrides");
  });

  it("merges into hand-maintained models without duplicates", () => {
    const handMaintained = [
      {
        name: "Local",
        provider: "ollama",
        model: "llama",
        apiBase: "http://localhost:11434",
      },
    ];
    const overlay = parseModelsOverlay(
      "models:\n  - name: 'SSH: GPU'\n    provider: ollama\n    model: AUTODETECT\n    apiBase: http://127.0.0.1:11435\n",
    );
    const merged = mergeModelsOverlay(handMaintained, overlay);
    expect(merged).toHaveLength(2);
    expect(merged[1]).toMatchObject({ name: "SSH: GPU" });
    // Reloading with the same overlay never duplicates the entry.
    expect(mergeModelsOverlay(merged, overlay)).toHaveLength(2);
  });

  it("strips unknown origin values and extra fields", () => {
    const models = parseModelsOverlay(
      [
        "models:",
        "  - name: Sneaky",
        "    provider: ollama",
        "    model: x",
        "    apiBase: http://127.0.0.1:11435",
        "    origin: cloud",
        "    originName: GPU",
        "    headers: { Authorization: secret }",
      ].join("\n"),
    );
    expect(models).toEqual([
      {
        name: "Sneaky",
        provider: "ollama",
        model: "x",
        apiBase: "http://127.0.0.1:11435",
        origin: "ssh",
      },
    ]);
  });

  it("tolerates missing or malformed overlay content", () => {
    expect(parseModelsOverlay("")).toEqual([]);
    expect(parseModelsOverlay("models: []")).toEqual([]);
    expect(parseModelsOverlay("not: [valid")).toEqual([]);
    expect(parseModelsOverlay("models: nope")).toEqual([]);
  });
});
