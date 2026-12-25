import { describe, expect, it } from "vitest";
import {
  assertCompactRequestSucceeded,
  editorTextAndSlash,
  isCompactCommand,
  shouldAutoCompactBeforeSend,
} from "./compactBeforeSend";

const textDoc = (text: string) => ({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});

describe("isCompactCommand", () => {
  it("matches plain /compact text", () => {
    expect(isCompactCommand(textDoc("/compact"), [])).toBe(true);
    expect(isCompactCommand(textDoc(" /compact "), [])).toBe(true);
    expect(isCompactCommand(textDoc("/compact please"), [])).toBe(false);
    expect(isCompactCommand(textDoc("hello"), [])).toBe(false);
  });

  it("matches prompt-block slash selection", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "prompt-block",
          attrs: { item: { name: "compact" } },
          content: [],
        },
        { type: "paragraph", content: [] },
      ],
    };
    expect(isCompactCommand(doc as any, [])).toBe(true);
    expect(editorTextAndSlash(doc as any).slashCommandName).toBe("compact");
  });

  it("user-defined compact prompt wins", () => {
    expect(isCompactCommand(textDoc("/compact"), ["compact"])).toBe(false);
  });
});

describe("assertCompactRequestSucceeded", () => {
  it("throws on error status so /compact does not silently no-op", () => {
    expect(() =>
      assertCompactRequestSucceeded({ status: "error", error: "boom" }),
    ).toThrow("boom");
    expect(() => assertCompactRequestSucceeded({ status: "error" })).toThrow(
      "Compaction failed",
    );
  });

  it("passes on success/undefined content", () => {
    expect(() =>
      assertCompactRequestSucceeded({ status: "success", content: "s" }),
    ).not.toThrow();
    expect(() => assertCompactRequestSucceeded(undefined)).not.toThrow();
  });
});

describe("shouldAutoCompactBeforeSend (default 80%)", () => {
  const state = (contextPercentage: number, experimental?: any) =>
    ({
      session: {
        contextPercentage,
        history: Array.from({ length: 10 }, () => ({})),
      },
      config: { config: { experimental } },
    }) as any;

  it("triggers at 80% by default, not below", () => {
    expect(shouldAutoCompactBeforeSend(state(0.8))).toBe(true);
    expect(shouldAutoCompactBeforeSend(state(0.79))).toBe(false);
  });

  it("honours configured threshold and disable", () => {
    expect(
      shouldAutoCompactBeforeSend(
        state(0.55, { autoCompactThresholdPercent: 50 }),
      ),
    ).toBe(true);
    expect(
      shouldAutoCompactBeforeSend(state(0.99, { autoCompactEnabled: false })),
    ).toBe(false);
  });
});
