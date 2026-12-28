import { describe, expect, it, vi } from "vitest";
import { ToolExtras } from "../..";
import { takeScreenshotImpl } from "./takeScreenshot";

function extras(model: object | null, captureScreenshot?: () => unknown) {
  return {
    config: { selectedModelByRole: { chat: model } },
    ide: { captureScreenshot },
  } as unknown as ToolExtras;
}

const visionModel = {
  providerName: "anthropic",
  model: "claude-sonnet-4-5",
  title: "Claude",
  capabilities: { uploadImage: true },
};

describe("takeScreenshotImpl", () => {
  it("returns one image context item per screen", async () => {
    const capture = vi.fn().mockResolvedValue([
      {
        label: "Screen 1 (primary)",
        dataUrl: "data:image/jpeg;base64,AAA",
        width: 1568,
        height: 882,
      },
      {
        label: "Screen 2",
        dataUrl: "data:image/jpeg;base64,BBB",
        width: 882,
        height: 1568,
      },
    ]);
    const items = await takeScreenshotImpl({}, extras(visionModel, capture));
    expect(capture).toHaveBeenCalledOnce();
    expect(items).toEqual([
      expect.objectContaining({
        name: "Screenshot: Screen 1 (primary)",
        description: "1568x882",
        imageUrl: "data:image/jpeg;base64,AAA",
      }),
      expect.objectContaining({
        name: "Screenshot: Screen 2",
        description: "882x1568",
        imageUrl: "data:image/jpeg;base64,BBB",
      }),
    ]);
  });

  it("reports display geometry so coordinates can be bound", async () => {
    const capture = vi.fn().mockResolvedValue([
      {
        label: "Screen 1 (primary)",
        dataUrl: "data:image/jpeg;base64,AAA",
        width: 1568,
        height: 882,
        displayId: "42",
        scaleFactor: 1.25,
        logicalWidth: 1920,
        logicalHeight: 1080,
        layoutFingerprint: "0123456789abcdef",
      },
    ]);
    const items = await takeScreenshotImpl({}, extras(visionModel, capture));
    expect(items[0].content).toContain("displayId 42");
    expect(items[0].content).toContain("scaleFactor 1.25");
    expect(items[0].content).toContain("layoutFingerprint 0123456789abcdef");
  });

  it("returns a clear limitation without capturing for non-vision", async () => {
    const capture = vi.fn();
    const items = await takeScreenshotImpl(
      {},
      extras(
        {
          providerName: "ollama",
          model: "qwen2.5-coder",
          title: "Q",
          capabilities: { uploadImage: false },
        },
        capture,
      ),
    );
    expect(items[0].content).toContain("This model cannot see images");
    expect(items[0].content).toContain("No screenshot was captured");
    expect(items[0].imageUrl).toBeUndefined();
    expect(capture).not.toHaveBeenCalled();
  });

  it("fails when the app cannot capture", async () => {
    await expect(takeScreenshotImpl({}, extras(visionModel))).rejects.toThrow(
      "not available",
    );
  });

  it("fails when the capture returns nothing", async () => {
    await expect(
      takeScreenshotImpl(
        {},
        extras(visionModel, async () => []),
      ),
    ).rejects.toThrow("approve it and try again");
  });
});
