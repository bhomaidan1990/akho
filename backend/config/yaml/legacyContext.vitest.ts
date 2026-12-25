import { beforeEach, describe, expect, it } from "vitest";
import { LLMLogger } from "../../llm/logger";
import { testIde } from "../../test/fixtures";
import { resetLegacyContextEntryWarnings } from "../legacyContextEntries";
import type { AssistantUnrolled } from "../yaml-schema";
import { configYamlToContinueConfig } from "./loadYaml";

describe("legacy YAML context and docs entries", () => {
  beforeEach(() => resetLegacyContextEntryWarnings());

  it("loads models, warns once, and ignores the entries", async () => {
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
    const load = () =>
      configYamlToContinueConfig({
        unrolledAssistant,
        ide: testIde,
        uniqueId: "test",
        llmLogger: new LLMLogger(),
      });
    const first = await load();
    expect(first.config.modelsByRole.chat.map((m) => m.title)).toEqual([
      "Local",
    ]);
    expect(first.config).not.toHaveProperty("contextProviders");
    const warnings = first.errors.filter((e) =>
      e.message.includes("was removed and is ignored"),
    );
    expect(warnings).toHaveLength(3);
    expect(warnings.every((e) => !e.fatal)).toBe(true);
    const second = await load();
    expect(
      second.errors.filter((e) =>
        e.message.includes("was removed and is ignored"),
      ),
    ).toEqual([]);
    expect(second.config.modelsByRole.chat).toHaveLength(1);
  });
});
