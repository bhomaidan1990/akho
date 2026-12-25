import { expect, test } from "vitest";
import {
  BuiltInToolNames,
  CLIENT_TOOLS_IMPLS,
} from "@continuedev/shared/tools/builtIn";
import { callBuiltInTool } from "./callTool";
import {
  getBaseToolDefinitions,
  getConfigDependentToolDefinitions,
} from "./index";

test("every advertised built-in tool can be dispatched", async () => {
  const ide = {
    browserRequest: () => {},
    captureScreenshot: () => {},
    computerControl: () => {},
    readFileBinary: () => {},
    getWorkspaceDirs: async () => [],
  };
  const advertised = await Promise.all(
    ["", "claude-sonnet-4-5"].map((modelName) =>
      getConfigDependentToolDefinitions({
        rules: [],
        enableExperimentalTools: true,
        enableSkillCatalog: true,
        enableToolOutputCompression: true,
        isRemote: false,
        modelName,
        ide: ide as any,
      }),
    ),
  );
  const names = new Set(
    [...getBaseToolDefinitions(), ...advertised.flat()]
      .map((tool) => tool.function.name)
      .filter(
        (name) =>
          name !== BuiltInToolNames.CallMcpTool &&
          !CLIENT_TOOLS_IMPLS.includes(name as BuiltInToolNames),
      ),
  );

  const missing: string[] = [];
  for (const name of names) {
    await callBuiltInTool(name, {}, {} as any).catch((error: Error) => {
      if (error.message === `Tool "${name}" not found`) missing.push(name);
    });
  }

  expect(names).toContain(BuiltInToolNames.ViewRepoMap);
  expect(missing).toEqual([]);
});
