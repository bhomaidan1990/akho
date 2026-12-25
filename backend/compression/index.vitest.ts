import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { ContextItem } from "..";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import {
  budgetToolErrorMessage,
  compressContextItems,
  compressToolOutput,
  toolResultCharCap,
} from "./index";
import { OriginalStore, originalStore } from "./originalStore";
import { resolveToolOutputCompressionSettings } from "./settings";

const settings = resolveToolOutputCompressionSettings({
  toolOutputCompression: { enabled: true, minChars: 500 },
});

function fixture(name: string): string {
  return fs.readFileSync(
    path.join(__dirname, "commands", "fixtures", name),
    "utf8",
  );
}

function terminal(command: string, content: string) {
  return {
    toolName: BuiltInToolNames.RunTerminalCommand,
    args: { command },
    content,
    isMcp: false,
  };
}

function noisyLog(lines: number): string {
  return Array.from(
    { length: lines },
    (_, i) => `step ${i} processed item ${i * 7} ok`,
  ).join("\n");
}

describe("resolveToolOutputCompressionSettings", () => {
  it("is on by default, explicit false opts out, invalid values keep defaults", () => {
    const defaults = resolveToolOutputCompressionSettings(undefined);
    expect(defaults.enabled).toBe(true);
    expect(
      resolveToolOutputCompressionSettings({
        toolOutputCompression: { enabled: false },
      }).enabled,
    ).toBe(false);
    expect(
      resolveToolOutputCompressionSettings({
        toolOutputCompression: { minChars: 500 },
      }).enabled,
    ).toBe(true);
    expect(defaults.code.enabled).toBe(true);
    expect(defaults.kompress.enabled).toBe(false);

    const resolved = resolveToolOutputCompressionSettings({
      toolOutputCompression: {
        enabled: true,
        minChars: -5,
        targetChars: 1.5,
        minSavingsPercent: 150,
        contextLines: 4,
        code: { enabled: false },
        kompress: { enabled: true, modelDir: "", threshold: 2 },
      },
    });
    expect(resolved).toMatchObject({
      enabled: true,
      minChars: defaults.minChars,
      targetChars: defaults.targetChars,
      minSavingsPercent: defaults.minSavingsPercent,
      contextLines: 4,
      code: { enabled: false },
      kompress: {
        enabled: true,
        modelDir: undefined,
        threshold: defaults.kompress.threshold,
      },
    });
  });
});

describe("compressToolOutput", () => {
  it("does nothing when disabled or below minChars", async () => {
    const output = terminal("npx tsc --noEmit", fixture("tsc-pretty.txt"));
    expect(
      await compressToolOutput(output, { ...settings, enabled: false }),
    ).toBeUndefined();
    expect(
      await compressToolOutput(output, {
        ...settings,
        minChars: output.content.length + 1,
      }),
    ).toBeUndefined();
  });

  it("routes terminal output to the command filter first", async () => {
    const result = await compressToolOutput(
      terminal("cd backend && npx tsc --noEmit", fixture("tsc-pretty.txt")),
      settings,
    );
    expect(result?.method).toBe("command:tsc");
  });

  it("falls back to the log compressor for unknown commands", async () => {
    const content = noisyLog(400);
    const result = await compressToolOutput(
      terminal("./unknown-tool", content),
      settings,
    );
    expect(result?.method).toBe("log");
    expect(result!.content.length).toBeLessThan(content.length);
  });

  it("never compresses commands whose output is the payload", async () => {
    const content = noisyLog(400);
    for (const command of [
      "cat build.log",
      "git diff HEAD~1",
      "cd a && tail -n 500 x.log",
      "jq . data.json",
    ]) {
      expect(
        await compressToolOutput(terminal(command, content), settings),
      ).toBeUndefined();
    }
  });

  it("rejects results that miss the savings threshold", async () => {
    const words = [
      "alpha",
      "bravo",
      "delta",
      "gamma",
      "kappa",
      "omega",
      "sigma",
      "theta",
    ];
    const content = Array.from(
      { length: 300 },
      (_, i) =>
        `${words[i % 8]} ${words[(i * 3) % 8]} ${words[(i * 5) % 7]} ${i.toString(36)}`,
    ).join("\n");
    const output = terminal("./unknown-tool", content);
    const loose = await compressToolOutput(output, settings);
    expect(loose?.method).toBe("log");
    expect(loose!.content.length).toBeGreaterThan(content.length * 0.05);
    expect(
      await compressToolOutput(output, { ...settings, minSavingsPercent: 95 }),
    ).toBeUndefined();
  });

  it("crushes MCP JSON and leaves unrouted tools alone", async () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({
      id: i,
      name: `item-${i}`,
      ok: true,
    }));
    const content = JSON.stringify(rows, null, 2);
    const mcp = await compressToolOutput(
      { toolName: "inventory_list", args: {}, content, isMcp: true },
      settings,
    );
    expect(mcp?.method).toBe("json");
    expect(
      await compressToolOutput(
        {
          toolName: BuiltInToolNames.FileGlobSearch,
          args: {},
          content,
          isMcp: false,
        },
        settings,
      ),
    ).toBeUndefined();
  });

  it("outlines large source files read with read_file", async () => {
    const source = fs.readFileSync(
      path.join(__dirname, "jsonCrusher.ts"),
      "utf8",
    );
    const result = await compressToolOutput(
      {
        toolName: BuiltInToolNames.ReadFile,
        args: {},
        content: source,
        filepath: "src/jsonCrusher.ts",
        isMcp: false,
      },
      { ...settings, targetChars: 1000 },
    );
    expect(result?.method).toBe("code");
    expect(result!.content).toContain("elided]");
  });

  it("skips Kompress when it is disabled and fails open when its model is missing", async () => {
    const prose = Array.from(
      { length: 80 },
      (_, i) => `The service restarted cleanly on attempt number ${i} today.`,
    ).join(" ");
    const output = {
      toolName: BuiltInToolNames.FetchUrlContent,
      args: {},
      content: prose,
      isMcp: false,
    };
    expect(await compressToolOutput(output, settings)).toBeUndefined();

    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const result = await compressToolOutput(output, {
      ...settings,
      kompress: {
        ...settings.kompress,
        enabled: true,
        modelDir: path.join(__dirname, "missing-model"),
      },
    });
    expect(result).toBeUndefined();
    expect(debug).toHaveBeenCalled();
    debug.mockRestore();
  });
});

describe("compressContextItems", () => {
  it("sets modelContent with a retrievable ref and keeps the original content", async () => {
    const original = fixture("tsc-pretty.txt");
    const items: ContextItem[] = [
      { name: "Terminal", description: "", content: original },
      {
        name: "Image",
        description: "",
        content: original,
        imageUrl: "data:image/png;base64,AA",
      },
      { name: "Short", description: "", content: "ok" },
    ];
    await compressContextItems(
      BuiltInToolNames.RunTerminalCommand,
      { command: "npx tsc" },
      false,
      items,
      settings,
    );
    expect(items[0].content).toBe(original);
    const ref = items[0].modelContent!.match(/ref "([0-9a-f]{12})"/)![1];
    expect(items[0].modelContent).toContain("Compressed (command:tsc)");
    expect(originalStore.get(ref)).toBe(original);
    expect(items[1].modelContent).toBeUndefined();
    expect(items[2].modelContent).toBeUndefined();
  });

  it("caps an unrouted verbose result with a marker and retrievable original", async () => {
    const original = `HEAD\n${"middle line\n".repeat(3000)}TAIL`;
    const items: ContextItem[] = [
      { name: "Glob", description: "", content: original },
    ];
    await compressContextItems(
      BuiltInToolNames.FileGlobSearch,
      {},
      false,
      items,
      settings,
    );
    expect(items[0].content).toBe(original);
    const view = items[0].modelContent!;
    expect(view.length).toBeLessThanOrEqual(8000);
    expect(view).toContain("HEAD");
    expect(view).toContain("TAIL");
    expect(view).toContain("Result budgeted");
    expect(view).toContain("middle omitted");
    expect(view).toContain("8000-char per-tool cap");
    expect(view).toContain("32768-token context");
    const ref = view.match(/ref "([0-9a-f]{12})"/)![1];
    expect(originalStore.get(ref)).toBe(original);
  });

  it("caps the total model view across items of one tool result", async () => {
    const items: ContextItem[] = [
      { name: "A", description: "", content: "a".repeat(20_000) },
      { name: "B", description: "", content: "b".repeat(20_000) },
      { name: "Short", description: "", content: "ok" },
    ];
    await compressContextItems(
      BuiltInToolNames.FileGlobSearch,
      {},
      false,
      items,
      settings,
    );
    const total = items.reduce(
      (sum, item) => sum + (item.modelContent ?? item.content).length,
      0,
    );
    expect(total).toBeLessThanOrEqual(8000);
    expect(items[0].modelContent).toContain("Result budgeted");
    expect(items[1].modelContent).toContain("Result budgeted");
    expect(items[2].modelContent).toBeUndefined();
    expect(items[0].content).toHaveLength(20_000);
    expect(items[1].content).toHaveLength(20_000);
  });

  it("leaves results untouched when explicitly disabled", async () => {
    const items: ContextItem[] = [
      { name: "Glob", description: "", content: "x".repeat(50_000) },
    ];
    await compressContextItems(
      BuiltInToolNames.FileGlobSearch,
      {},
      false,
      items,
      { ...settings, enabled: false },
    );
    expect(items[0].modelContent).toBeUndefined();
  });

  it("does not budget expand_tool_output itself", async () => {
    const items: ContextItem[] = [
      { name: "Expanded", description: "", content: "x".repeat(50_000) },
    ];
    await compressContextItems(
      BuiltInToolNames.ExpandToolOutput,
      { ref: "abc" },
      false,
      items,
      settings,
    );
    expect(items[0].modelContent).toBeUndefined();
  });

  it("uses per-tool caps sized for a 32768-token context", () => {
    expect(toolResultCharCap(BuiltInToolNames.LSTool, false)).toBe(8000);
    expect(toolResultCharCap(BuiltInToolNames.SearchMcpTools, false)).toBe(
      8000,
    );
    expect(toolResultCharCap(BuiltInToolNames.RunTerminalCommand, false)).toBe(
      12_000,
    );
    expect(toolResultCharCap(BuiltInToolNames.CallMcpTool, true)).toBe(12_000);
    expect(toolResultCharCap("some_mcp_tool", true)).toBe(12_000);
    expect(toolResultCharCap(BuiltInToolNames.CodebaseTool, false)).toBe(
      16_000,
    );
    expect(toolResultCharCap(BuiltInToolNames.FetchUrlContent, false)).toBe(
      20_000,
    );
    expect(toolResultCharCap(BuiltInToolNames.ReadFile, false)).toBe(24_000);
    expect(toolResultCharCap(BuiltInToolNames.ViewDiff, false)).toBe(24_000);
    expect(toolResultCharCap(BuiltInToolNames.ExpandToolOutput, false)).toBe(
      Number.POSITIVE_INFINITY,
    );
  });
});

describe("OriginalStore", () => {
  it("returns stable refs and evicts least recently used entries over capacity", () => {
    const store = new OriginalStore();
    const a = store.put("a".repeat(40), 100);
    const b = store.put("b".repeat(40), 100);
    expect(store.put("a".repeat(40), 100)).toBe(a);
    store.get(a);
    const c = store.put("c".repeat(40), 100);
    expect(store.get(b)).toBeUndefined();
    expect(store.get(a)).toBe("a".repeat(40));
    expect(store.get(c)).toBe("c".repeat(40));
  });

  it("keeps the newest entry even when it alone exceeds capacity", () => {
    const store = new OriginalStore();
    const small = store.put("x", 10);
    const big = store.put("y".repeat(50), 10);
    expect(store.get(small)).toBeUndefined();
    expect(store.get(big)).toBe("y".repeat(50));
  });
});

describe("budgetToolErrorMessage", () => {
  it("caps a verbose error with marker, guidance tail, and retrievable original", () => {
    const original = `HEAD failure\n${"detail line\n".repeat(3000)}Recovery: retry with corrected arguments.`;
    const view = budgetToolErrorMessage(
      BuiltInToolNames.CallMcpTool,
      true,
      original,
      settings,
    );
    expect(view.length).toBeLessThanOrEqual(8000);
    expect(view).toContain("HEAD failure");
    expect(view).toContain("Recovery: retry with corrected arguments.");
    expect(view).toContain("Result budgeted");
    expect(view).toContain("middle omitted");
    const ref = view.match(/ref "([0-9a-f]{12})"/)![1];
    expect(originalStore.get(ref)).toBe(original);
  });

  it("leaves short errors and explicit opt-out untouched", () => {
    expect(budgetToolErrorMessage("ls", false, "short failure", settings)).toBe(
      "short failure",
    );
    const verbose = "x".repeat(50_000);
    expect(
      budgetToolErrorMessage("ls", false, verbose, {
        ...settings,
        enabled: false,
      }),
    ).toBe(verbose);
  });
});
