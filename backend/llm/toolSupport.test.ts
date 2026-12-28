import {
  modelSupportsMultiEdit,
  modelSupportsNativeTools,
} from "@continuedev/shared/llm/toolSupport";
import type { ModelDescription } from "@continuedev/shared";

const desc = (
  model: string,
  capabilities?: ModelDescription["capabilities"],
): ModelDescription => ({
  title: model,
  provider: "ollama",
  underlyingProviderName: "ollama",
  model,
  capabilities,
});

describe("capability metadata only", () => {
  it("renamed model with same metadata behaves identically", () => {
    const caps = { tools: true, multiEdit: true };
    expect(modelSupportsNativeTools(desc("renamed-xyz", caps))).toBe(true);
    expect(modelSupportsNativeTools(desc("familiar-name", caps))).toBe(true);
    expect(modelSupportsMultiEdit(desc("renamed-xyz", caps))).toBe(true);
  });
  it("familiar name without metadata gains nothing, unknown fails closed", () => {
    expect(modelSupportsNativeTools(desc("gpt-4o"))).toBe(false);
    expect(modelSupportsNativeTools(desc("claude-sonnet-4", {}))).toBe(false);
    expect(modelSupportsMultiEdit(desc("gpt-4o"))).toBe(false);
    expect(modelSupportsMultiEdit(undefined)).toBe(false);
  });
  it("explicit false wins", () => {
    expect(modelSupportsNativeTools(desc("renamed", { tools: false }))).toBe(
      false,
    );
  });
});
