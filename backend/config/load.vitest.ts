import fs from "node:fs";

import { afterEach, expect, test } from "vitest";

import { SerializedContinueConfig } from "..";
import { LLMLogger } from "../llm/logger";
import { testIde } from "../test/fixtures";
import { DEFAULT_CONFIG_TS_CONTENTS, getConfigTsPath } from "../util/paths";
import { loadContinueConfigFromJson } from "./load";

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
