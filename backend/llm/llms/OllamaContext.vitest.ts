import { describe, expect, it } from "vitest";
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
