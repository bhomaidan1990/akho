import { describe, expect, it, vi } from "vitest";

import type { ToolExtras } from "../..";
import { computerControlTool } from "@continuedev/shared/tools/definitions/computerControl";
import { computerControlImpl } from "./computerControl";

const visionModel = {
  providerName: "anthropic",
  model: "claude-sonnet-4-5",
  title: "Claude",
  capabilities: { uploadImage: true },
};

const nonVisionModel = {
  providerName: "ollama",
  model: "qwen2.5-coder",
  title: "Q",
  capabilities: { uploadImage: false },
};

function extras(model: object | null, computerControl?: unknown) {
  return {
    config: { selectedModelByRole: { chat: model } },
    ide: { computerControl },
    sessionId: "session-1",
  } as unknown as ToolExtras;
}

const screenshot = {
  label: "Screen 1 (primary)",
  dataUrl: "data:image/jpeg;base64,AAA",
  width: 1568,
  height: 882,
  displayId: "42",
  scaleFactor: 1.25,
  logicalWidth: 1920,
  logicalHeight: 1080,
  logicalX: 0,
  logicalY: 0,
  layoutFingerprint: "0123456789abcdef",
};

describe("computerControlImpl", () => {
  it("tool definition asks for permission, never auto-approved", () => {
    expect(computerControlTool.function.name).toBe("computer_control");
    expect(computerControlTool.defaultToolPolicy).toBe("allowedWithPermission");
    expect(computerControlTool.readonly).toBe(false);
    const properties = computerControlTool.function.parameters?.properties;
    for (const field of [
      "action",
      "displayId",
      "x",
      "y",
      "button",
      "clickCount",
      "toX",
      "toY",
      "scrollX",
      "scrollY",
      "text",
      "keys",
      "keycodes",
      "sequence",
      "reason",
    ]) {
      expect(properties).toHaveProperty(field);
    }
  });

  it("forwards a parsed action with session and run kind, attaches screenshot", async () => {
    const computerControl = vi.fn().mockResolvedValue({
      ok: true,
      message: "Clicked.",
      actionClass: "click",
      displayId: "42",
      point: { x: 100, y: 50 },
      adapter: "x11",
      screenshots: [screenshot],
    });
    const items = await computerControlImpl(
      {
        action: "click",
        displayId: "42",
        x: 80,
        y: 40,
        geometryFingerprint: "fp",
        targetSensitivity: "ordinary",
        reason: "open menu",
      },
      extras(visionModel, computerControl),
    );
    expect(computerControl).toHaveBeenCalledOnce();
    expect(computerControl).toHaveBeenCalledWith({
      action: {
        action: "click",
        displayId: "42",
        x: 80,
        y: 40,
        geometryFingerprint: "fp",
        targetSensitivity: "ordinary",
        button: "left",
        clickCount: 1,
        reason: "open menu",
      },
      sessionId: "session-1",
      runKind: "interactive",
    });
    expect(items[0].content).toContain("action executed: click (click)");
    expect(items[0].content).toContain("Resolved logical point: 100,50");
    expect(items[1]).toEqual(
      expect.objectContaining({
        name: "Screenshot: Screen 1 (primary)",
        imageUrl: "data:image/jpeg;base64,AAA",
      }),
    );
    expect(items[1].content).toContain("displayId 42");
    expect(items[1].content).toContain("Post-action verification");
  });

  it("returns structured content for an invalid action without calling the IDE", async () => {
    const computerControl = vi.fn();
    const items = await computerControlImpl(
      { action: "click", x: 1 },
      extras(visionModel, computerControl),
    );
    expect(computerControl).not.toHaveBeenCalled();
    expect(items).toHaveLength(1);
    expect(items[0].content).toContain("was not executed");
    expect(items[0].content).toContain("Error: invalid-action");
  });

  it("returns lease and policy refusals as content, not a throw, with screenshot", async () => {
    const computerControl = vi.fn().mockResolvedValue({
      ok: false,
      error: "control-off",
      message: "Computer control is off.",
      actionClass: "type-text",
      screenshots: [screenshot],
    });
    const items = await computerControlImpl(
      { action: "type", text: "hello" },
      extras(visionModel, computerControl),
    );
    expect(items[0].content).toContain("was not executed: type (type-text)");
    expect(items[0].content).toContain("Error: control-off");
    expect(items[0].content).toContain("Do not retry");
    expect(items[1].imageUrl).toBe("data:image/jpeg;base64,AAA");
  });

  it("refuses blind control for a non-vision model without calling the IDE", async () => {
    const computerControl = vi.fn();
    const items = await computerControlImpl(
      { action: "screenshot", displayId: "42" },
      extras(nonVisionModel, computerControl),
    );
    expect(computerControl).not.toHaveBeenCalled();
    expect(items[0].content).toContain("cannot see images");
    expect(items[0].content).toContain(
      "No computer control action was executed",
    );
    expect(items[0].imageUrl).toBeUndefined();
  });

  it("reports unavailable when the IDE has no computer control", async () => {
    const items = await computerControlImpl(
      { action: "screenshot", displayId: "42" },
      extras(visionModel, undefined),
    );
    expect(items[0].content).toContain("Error: unsupported-platform");
    expect(items[0].content).toContain("not available in this app");
  });

  it("turns a thrown transport error into structured content", async () => {
    const computerControl = vi
      .fn()
      .mockRejectedValue(new Error("engine disconnected"));
    const items = await computerControlImpl(
      {
        action: "move",
        displayId: "42",
        x: 1,
        y: 2,
        geometryFingerprint: "fp",
      },
      extras(visionModel, computerControl),
    );
    expect(items[0].content).toContain("Error: adapter-crashed");
    expect(items[0].content).toContain("may or may not have run");
  });

  it("warns when an executed action returns no verification screenshot", async () => {
    const computerControl = vi.fn().mockResolvedValue({
      ok: true,
      message: "Moved.",
      screenshots: [],
    });
    const items = await computerControlImpl(
      {
        action: "move",
        displayId: "42",
        x: 1,
        y: 2,
        geometryFingerprint: "fp",
      },
      extras(visionModel, computerControl),
    );
    expect(items).toHaveLength(1);
    expect(items[0].content).toContain("No verification screenshot");
  });
});

describe("review fixes backend result", () => {
  it("invalid computer_use never reaches desktop and names the fix", async () => {
    const cc = vi.fn();
    const items = await computerControlImpl(
      { action: "invalid", validationError: "Unknown key: hyperdrive" },
      extras(visionModel, cc),
    );
    expect(cc).not.toHaveBeenCalled();
    expect(items[0].content).toContain("hyperdrive");
    expect(items[0].content).toMatch(/corrected|valid/i);
  });
  it("stale-geometry tells model to screenshot, recompute, retry", async () => {
    const cc = vi.fn().mockResolvedValue({
      ok: false,
      error: "stale-geometry",
      message: "Layout changed.",
      actionClass: "click",
      screenshots: [],
    });
    const items = await computerControlImpl(
      {
        action: "click",
        x: 1,
        y: 1,
        coordinateSpace: "normalized-1000",
        targetSensitivity: "ordinary",
      },
      extras(visionModel, cc),
    );
    expect(items[0].content).toMatch(/screenshot/i);
    expect(items[0].content).toMatch(/recompute/i);
    expect(items[0].content).toMatch(/retry/i);
    expect(items[0].content).not.toMatch(
      /Tell the user what is needed.*then wait/i,
    );
  });
});
