import { describe, expect, it } from "vitest";

import {
  modifyAnyConfigWithSharedConfig,
  sharedConfigSchema,
} from "../config/sharedConfig.js";
import { experimentalConfigYamlSchema } from "../config/yaml-schema/schemas/index.js";
import { modelSchema } from "../config/yaml-schema/schemas/models.js";
import { MessageIde } from "../protocol/messenger/messageIde.js";
import { ReverseMessageIde } from "../protocol/messenger/reverseMessageIde.js";
import {
  countMessagesSinceSummary,
  resolveAutoCompactSettings,
  shouldAutoCompact,
  summarizeToolOutputText,
} from "../util/compactionPolicy.js";

describe("shared compaction policy contracts", () => {
  it("uses safe defaults when no experimental settings are supplied", () => {
    expect(resolveAutoCompactSettings(undefined)).toEqual({
      enabled: true,
      thresholdPercent: 80,
      threshold: 0.8,
    });
  });

  it("clamps finite thresholds and disables compaction only when explicitly false", () => {
    expect(
      resolveAutoCompactSettings({
        autoCompactEnabled: false,
        autoCompactThresholdPercent: 120,
      } as never),
    ).toMatchObject({
      enabled: false,
      thresholdPercent: 95,
      threshold: 0.95,
    });
    expect(
      resolveAutoCompactSettings({
        autoCompactThresholdPercent: 20,
      } as never).thresholdPercent,
    ).toBe(50);
  });

  it("compacts only after the threshold and minimum new-history requirements", () => {
    const settings = resolveAutoCompactSettings(undefined);
    const base = {
      settings,
      historyLength: 8,
      messagesSinceSummary: 4,
    };
    expect(shouldAutoCompact({ ...base, contextPercentage: 0.8 })).toBe(true);
    expect(shouldAutoCompact({ ...base, contextPercentage: 0.79 })).toBe(false);
    expect(
      shouldAutoCompact({
        ...base,
        contextPercentage: 0.95,
        messagesSinceSummary: 3,
      }),
    ).toBe(false);
    expect(shouldAutoCompact({ ...base, contextPercentage: undefined })).toBe(
      false,
    );
  });

  it("counts only messages after the most recent summary", () => {
    expect(
      countMessagesSinceSummary([
        {},
        {},
        { conversationSummary: "older summary" },
        {},
        {},
        { conversationSummary: "latest summary" },
        {},
      ]),
    ).toBe(1);
    expect(countMessagesSinceSummary([{}, {}, {}])).toBe(3);
  });

  it("preserves the head and tail of long tool output with an omission marker", () => {
    const output = Array.from(
      { length: 20 },
      (_, index) => `line-${index}-${"x".repeat(40)}`,
    ).join("\n");
    const summarized = summarizeToolOutputText(output, 400);

    expect(summarized).toContain("older tool output summarized for context");
    expect(summarized.startsWith("line-0-")).toBe(true);
    expect(summarized.endsWith(`line-19-${"x".repeat(40)}`)).toBe(true);
    expect(summarized.length).toBeLessThan(output.length);
  });
});

describe("shared IDE protocol adapter contracts", () => {
  it("maps outbound IDE calls to the declared protocol message and payload", async () => {
    const calls: Array<[string, unknown]> = [];
    const request = async (messageType: string, data: unknown) => {
      calls.push([messageType, data]);
      return true;
    };
    const on = () => undefined;
    const ide = new MessageIde(request as never, on as never);

    await expect(ide.fileExists("file:///workspace/readme.md")).resolves.toBe(
      true,
    );
    expect(calls).toEqual([
      ["fileExists", { filepath: "file:///workspace/readme.md" }],
    ]);
  });

  it("forwards maxResults and terminal options in both directions", async () => {
    const calls: unknown[] = [];
    const ide = new MessageIde(
      (async (type: string, data: unknown) => {
        calls.push([type, data]);
        return [];
      }) as never,
      (() => undefined) as never,
    );
    await ide.getFileResults("**/*.ts", 5);
    expect(calls).toEqual([
      ["getFileResults", { pattern: "**/*.ts", maxResults: 5 }],
    ]);

    const handlers = new Map<string, (data: unknown) => unknown>();
    const received: unknown[] = [];
    new ReverseMessageIde(
      ((type: string, handler: (data: unknown) => unknown) =>
        handlers.set(type, handler)) as never,
      {
        runCommand: async (...args: unknown[]) => void received.push(args),
      } as never,
    );
    const options = { terminalName: "Start Ollama" };
    await handlers.get("runCommand")?.({
      data: { command: "ollama serve", options },
    });
    expect(received).toEqual([["ollama serve", options]]);
  });

  it("has a responder for every request MessageIde sends", async () => {
    const requested = new Set<string>();
    const ide = new MessageIde(
      (async (type: string) => void requested.add(type)) as never,
      (() => undefined) as never,
    );
    const methods = [
      ...Object.getOwnPropertyNames(MessageIde.prototype),
      ...Object.keys(ide),
    ].filter(
      (name) =>
        ![
          "constructor",
          "browserRequest",
          "request",
          "on",
          "onDidChangeActiveTextEditor",
        ].includes(name),
    );
    for (const name of methods) {
      await (ide as unknown as Record<string, () => Promise<unknown>>)[name]();
    }
    expect(requested.size).toBe(methods.length);

    const handled = new Set(["openUrl"]);
    new ReverseMessageIde(
      ((type: string) => handled.add(type)) as never,
      {} as never,
    );
    expect([...requested].filter((type) => !handled.has(type))).toEqual([]);
  });

  it("asks for the problems of the current file when no file is given", async () => {
    const calls: unknown[] = [];
    const ide = new MessageIde(
      (async (type: string, data: unknown) => {
        calls.push([type, data]);
        return [];
      }) as never,
      (() => undefined) as never,
    );
    await ide.getProblems();
    expect(calls).toEqual([["getProblems", { filepath: undefined }]]);
  });

  it("maps inbound IDE events without changing the filepath contract", () => {
    let dispatch: ((data: { filepath: string }) => void) | undefined;
    const on = (
      _messageType: string,
      callback: (data: { filepath: string }) => void,
    ) => {
      dispatch = callback;
    };
    const ide = new MessageIde((async () => undefined) as never, on as never);
    const changedFiles: string[] = [];

    ide.onDidChangeActiveTextEditor((filepath) => changedFiles.push(filepath));
    dispatch?.({ filepath: "file:///workspace/src/index.ts" });

    expect(changedFiles).toEqual(["file:///workspace/src/index.ts"]);
  });
});

describe("old config tolerance after feature removal", () => {
  it("ignores removed shared config keys instead of failing", () => {
    const parsed = sharedConfigSchema.parse({
      enableSubagents: true,
      subagentLimit: 3,
      subagentMaxParallel: 2,
      subagentPoolLimits: { cloud: 4 },
      fontSize: 14,
    });
    expect(parsed).toEqual({ fontSize: 14 });
  });

  it("drops the removed model role and keeps other roles", () => {
    const parsed = modelSchema.parse({
      name: "Local",
      model: "local-model",
      provider: "ollama",
      roles: ["chat", "subagent"],
    });
    expect(parsed.roles).toEqual(["chat"]);
  });
});

describe("experimental tool output compression config", () => {
  it("keeps toolOutputCompression through YAML validation", () => {
    const toolOutputCompression = {
      enabled: true,
      minChars: 3000,
      code: { enabled: false },
      json: { maxItems: 20 },
      kompress: { enabled: true, modelDir: "/models/kompress", threshold: 0.6 },
    };
    expect(
      experimentalConfigYamlSchema.parse({ toolOutputCompression }),
    ).toEqual({ toolOutputCompression });
  });

  it("rejects out-of-range compression values", () => {
    expect(
      experimentalConfigYamlSchema.safeParse({
        toolOutputCompression: { kompress: { threshold: 1.5 } },
      }).success,
    ).toBe(false);
    expect(
      experimentalConfigYamlSchema.safeParse({
        toolOutputCompression: { minSavingsPercent: 0 },
      }).success,
    ).toBe(false);
  });
});

describe("plan switch preference shared config", () => {
  it("round trips the preference into ui config and rejects bad values", () => {
    expect(
      sharedConfigSchema.parse({ planSwitchPreference: "always" }),
    ).toEqual({ planSwitchPreference: "always" });
    expect(
      sharedConfigSchema.safeParse({ planSwitchPreference: "sometimes" })
        .success,
    ).toBe(false);
    const config = modifyAnyConfigWithSharedConfig(
      { ui: { suggestPlan: false } } as never,
      { planSwitchPreference: "ask", suggestPlan: true },
    ) as { ui: Record<string, unknown> };
    expect(config.ui).toEqual({
      suggestPlan: true,
      planSwitchPreference: "ask",
    });
  });
});
