import { describe, expect, it } from "vitest";

import { compressContextItems } from "../compression";
import { resolveToolOutputCompressionSettings } from "../compression/settings";
import { expandToolOutputImpl } from "./implementations/expandToolOutput";
import { ToolAbortRegistry } from "./toolAbortRegistry";

/**
 * Phase 4 tooling live-validation harness, deterministic layer.
 * Scenarios d and f from docs/quality/PHASE4_TOOLING_LIVE_CHECKLIST.md.
 * Scenario e (proven-not-executed retry, Stop during wait) is covered
 * by tools/callTool.mcp.vitest.ts, named in the checklist command.
 */
describe("phase4 harness", () => {
  it("d: verbose result is budgeted default-on and expand recovers omitted middle of one huge line", async () => {
    const middle = "MIDDLE-SECRET";
    const hugeLine = `${"x".repeat(30_000)}${middle}${"y".repeat(30_000)}`;
    const items = [
      {
        name: "Terminal",
        description: "verbose",
        content: hugeLine,
      },
    ];
    await compressContextItems(
      "run_terminal_command",
      {},
      false,
      items as any,
      resolveToolOutputCompressionSettings(undefined),
    );
    const item = items[0] as any;
    const modelView = item.modelContent ?? item.content;
    expect(modelView.length).toBeLessThanOrEqual(12_000);
    expect(modelView).not.toContain(middle);
    expect(item.content).toBe(hugeLine);
    const ref = modelView.match(/ref[=:\s"]+([A-Za-z0-9_-]+)/)?.[1];
    expect(ref).toBeTruthy();

    const expanded = await expandToolOutputImpl(
      { ref, startLine: 1, startChar: 29_990 },
      { config: {} } as any,
    );
    expect(expanded[0].content).toContain(middle);
  });

  it("f: abort registry cancels by exact toolCallId only", () => {
    const registry = new ToolAbortRegistry();
    const first = registry.register("core-1");
    const second = registry.register("core-2");
    expect(registry.abort("core-1")).toBe(true);
    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(false);
    first.dispose();
    second.dispose();
  });
});
