import { describe, expect, it } from "vitest";
import {
  modelSupportsImages,
  modelVisionSupport,
  visionLimitationMessage,
} from "../llm/modelCapabilities";

describe("modelVisionSupport", () => {
  it("explicit config wins", () => {
    expect(
      modelVisionSupport("ollama", "lfm3-vl", "Vision", {
        uploadImage: false,
      }),
    ).toBe("no-vision");
    expect(
      modelVisionSupport("custom", "anything", "Any", {
        uploadImage: true,
      }),
    ).toBe("vision");
  });

  it("unknown Ollama capability is disabled but honestly unknown", () => {
    expect(modelVisionSupport("ollama", "lfm3-vl", "Vision", undefined)).toBe(
      "unknown",
    );
    expect(modelSupportsImages("ollama", "lfm3-vl", "Vision", undefined)).toBe(
      false,
    );
    expect(visionLimitationMessage("unknown")).toContain(
      "Vision support is unknown",
    );
    expect(visionLimitationMessage("unknown")).toContain("image_input");
  });

  it("familiar names gain nothing without metadata, renamed with metadata works", () => {
    expect(modelVisionSupport("openai", "gpt-4o", "GPT-4o", undefined)).toBe(
      "unknown",
    );
    expect(
      modelVisionSupport("openai", "renamed-xyz", "Renamed", {
        uploadImage: true,
      }),
    ).toBe("vision");
    expect(
      modelVisionSupport("openai", "custom-model", "Custom", undefined),
    ).toBe("unknown");
  });
});
