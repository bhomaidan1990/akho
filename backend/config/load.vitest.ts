import fs from "node:fs";

import { afterEach, expect, test } from "vitest";

import { SerializedContinueConfig } from "..";
import { LLMLogger } from "../llm/logger";
import { testIde } from "../test/fixtures";
import { DEFAULT_CONFIG_TS_CONTENTS, getConfigTsPath } from "../util/paths";
import { loadContinueConfigFromJson } from "./load";
import { resetLegacyContextEntryWarnings } from "./legacyContextEntries";

async function loadWithConfigTs(contents: string) {
  fs.writeFileSync(getConfigTsPath(), contents);
  return loadContinueConfigFromJson(
    testIde,
    await testIde.getIdeSettings(),
    "test",
    new LLMLogger(),
    {
      models: [{ title: "Local", provider: "ollama", model: "lfm" }],
      slashCommands: [],
    } as unknown as SerializedContinueConfig,
  );
}

afterEach(() => {
  fs.rmSync(getConfigTsPath(), { force: true });
});

test("a customised config.ts is reported and never executed", async () => {
  const { config, errors } = await loadWithConfigTs(
    `export function modifyConfig(config) {
  config.systemMessage = "FROM_CONFIG_TS";
  return config;
}`,
  );

  expect(config?.rules).toEqual([]);
  expect(config?.modelsByRole.chat.map((model) => model.title)).toEqual([
    "Local",
  ]);
  expect(errors).toEqual([
    expect.objectContaining({
      fatal: false,
      message: expect.stringContaining("config.ts is no longer used"),
    }),
  ]);
});

test("the config.ts that older versions generated is ignored quietly", async () => {
  const { config, errors } = await loadWithConfigTs(DEFAULT_CONFIG_TS_CONTENTS);

  expect(config?.modelsByRole.chat).toHaveLength(1);
  expect(errors).toEqual([]);
});

test("legacy contextProviders and docs entries warn once and are ignored", async () => {
  resetLegacyContextEntryWarnings();
  fs.rmSync(getConfigTsPath(), { force: true });
  const load = () =>
    loadContinueConfigFromJson(
      testIde,
      { remoteConfigServerUrl: undefined, userToken: undefined } as any,
      "test",
      new LLMLogger(),
      {
        models: [{ title: "Local", provider: "ollama", model: "lfm" }],
        slashCommands: [],
        contextProviders: [{ name: "codebase" }, { name: "web" }],
        docs: [{ name: "Docs", startUrl: "https://example.com" }],
      } as unknown as SerializedContinueConfig,
    );
  const first = await load();
  expect(first.config?.modelsByRole.chat.map((m) => m.title)).toEqual([
    "Local",
  ]);
  expect(first.config).not.toHaveProperty("contextProviders");
  expect(first.config).not.toHaveProperty("docs");
  const warnings = (first.errors ?? []).filter((e) =>
    e.message.includes("was removed and is ignored"),
  );
  expect(warnings).toHaveLength(3);
  expect(warnings.every((e) => !e.fatal)).toBe(true);
  const second = await load();
  expect(
    (second.errors ?? []).filter((e) =>
      e.message.includes("was removed and is ignored"),
    ),
  ).toEqual([]);
  expect(second.config?.modelsByRole.chat).toHaveLength(1);
});
