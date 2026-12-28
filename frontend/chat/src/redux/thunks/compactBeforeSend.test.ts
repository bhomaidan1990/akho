import { describe, expect, it } from "vitest";
import {
  assertCompactRequestSucceeded,
  currentContextPercentage,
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

describe("auto-compact denominator follows the current effective window", () => {
  const state = (args: {
    required: number;
    compiledWindow: number;
    currentWindow: number;
    storedPercentage: number;
  }) =>
    ({
      session: {
        contextPercentage: args.storedPercentage,
        contextBreakdown: {
          demandTokens: args.required,
          totalTokens: args.required,
          outputReserve: 0,
          contextLength: args.compiledWindow,
          availableTokens: args.compiledWindow,
          contextPercentage: args.storedPercentage,
          categories: {},
          prunedTokens: 0,
          summarizedToolOutputs: 0,
        },
        history: Array.from({ length: 10 }, () => ({})),
      },
      config: {
        config: {
          experimental: undefined,
          selectedModelByRole: {
            chat: { effectiveContextLength: args.currentWindow },
          },
        },
      },
    }) as any;

  it("recalculates from a previous small window to the current loaded allocation", () => {
    const s = state({
      required: 25100,
      compiledWindow: 16384,
      currentWindow: 32768,
      storedPercentage: 25100 / 16384,
    });
    const percent = currentContextPercentage(s)!;
    expect(percent).toBeCloseTo(25100 / 32768, 10);
    expect(shouldAutoCompactBeforeSend(s)).toBe(false);
  });

  it("triggers when usage approaches the loaded allocation threshold", () => {
    const s = state({
      required: 27000,
      compiledWindow: 16384,
      currentWindow: 32768,
      storedPercentage: 27000 / 16384,
    });
    expect(currentContextPercentage(s)).toBeCloseTo(27000 / 32768, 10);
    expect(shouldAutoCompactBeforeSend(s)).toBe(true);
  });

  it("uses a smaller explicit override as the denominator", () => {
    const s = state({
      required: 14000,
      compiledWindow: 32768,
      currentWindow: 16384,
      storedPercentage: 14000 / 32768,
    });
    expect(currentContextPercentage(s)).toBeCloseTo(14000 / 16384, 10);
    expect(shouldAutoCompactBeforeSend(s)).toBe(true);
  });

  it("recalculates in both directions when the selected model changes", () => {
    const larger = state({
      required: 25100,
      compiledWindow: 16384,
      currentWindow: 32768,
      storedPercentage: 0.97,
    });
    expect(shouldAutoCompactBeforeSend(larger)).toBe(false);

    const smaller = state({
      required: 14000,
      compiledWindow: 32768,
      currentWindow: 16384,
      storedPercentage: 0.43,
    });
    expect(shouldAutoCompactBeforeSend(smaller)).toBe(true);
  });
});
