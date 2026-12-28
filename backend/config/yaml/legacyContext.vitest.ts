import { describe, expect, it } from "vitest";
import { LLMLogger } from "../../llm/logger";
import { testIde } from "../../test/fixtures";
import type { AssistantUnrolled } from "../yaml-schema";
import { configYamlToContinueConfig } from "./loadYaml";

describe("legacy YAML context and docs entries", () => {
  it("loads models and ignores legacy entries silently", async () => {
    const unrolledAssistant = {
      name: "test",
      version: "1.0.0",
      models: [
        {
          name: "Local",
          provider: "openai",
          model: "test-model",
          roles: ["chat"],
        },
      ],
      context: [{ provider: "codebase" }, { provider: "diff" }],
      docs: [{ name: "Docs", startUrl: "https://example.com" }],
    } as unknown as AssistantUnrolled;
    const { config, errors } = await configYamlToContinueConfig({
      unrolledAssistant,
      ide: testIde,
      uniqueId: "test",
      llmLogger: new LLMLogger(),
    });
    expect(config.modelsByRole.chat.map((m) => m.title)).toEqual(["Local"]);
    expect(config).not.toHaveProperty("contextProviders");
    expect(
      errors.filter((e) => e.message.includes("was removed and is ignored")),
    ).toEqual([]);
  });
});
