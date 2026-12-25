import { describe, expect, it } from "vitest";
import { mcpModelCapabilityForModels } from "./mcpModelCapability";

const text = {
  title: "Text",
  provider: "ollama",
  model: "text-model",
  capabilities: { uploadImage: false },
} as any;
const vision = {
  title: "Vision",
  provider: "ollama",
  model: "vision-model",
  capabilities: { uploadImage: true },
} as any;

describe("mcpModelCapabilityForModels", () => {
  it("missing models are both false, no crash", () => {
    expect(
      mcpModelCapabilityForModels(undefined, undefined, undefined),
    ).toEqual({
      chatSeesImages: false,
      hasImageDescriber: false,
    });
    expect(mcpModelCapabilityForModels(text, undefined, "Vision")).toEqual({
      chatSeesImages: false,
      hasImageDescriber: false,
    });
  });

  it("separates chat vision from describer, non-vision describer is false", () => {
    expect(mcpModelCapabilityForModels(vision, [vision], "Vision")).toEqual({
      chatSeesImages: true,
      hasImageDescriber: false,
    });
    expect(mcpModelCapabilityForModels(text, [text, vision], "Vision")).toEqual(
      { chatSeesImages: false, hasImageDescriber: true },
    );
    expect(mcpModelCapabilityForModels(text, [text], "Text")).toEqual({
      chatSeesImages: false,
      hasImageDescriber: false,
    });
  });
});
