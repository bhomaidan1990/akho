import { ToolImpl } from ".";
import {
  LOAD_ON_REQUEST_TOOLS,
  normalizeLoadToolNames,
} from "@continuedev/shared/tools/definitions/loadTools";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { canSeeImages, visionLimitationResult } from "./readImage";

export const loadToolsImpl: ToolImpl = async (args, extras) => {
  const names = normalizeLoadToolNames(args?.names);
  if (!names.length) {
    throw new Error(
      '`names` must name at least one tool, for example names: ["search_skills"]. Do not call load_tools with empty names; call an already available tool directly instead.',
    );
  }
  const knownBuiltIns = new Set<string>(Object.values(BuiltInToolNames));
  const loadable = names.filter((name) => LOAD_ON_REQUEST_TOOLS.has(name));
  const alreadyDirect = names.filter(
    (name) => knownBuiltIns.has(name) && !LOAD_ON_REQUEST_TOOLS.has(name),
  );
  const unknown = names.filter((name) => !knownBuiltIns.has(name));
  if (unknown.length && !loadable.length && !alreadyDirect.length) {
    const basic = [
      BuiltInToolNames.CreateNewFile,
      BuiltInToolNames.EditExistingFile,
      BuiltInToolNames.ReadFile,
      BuiltInToolNames.ReadFileRange,
    ];
    const guessedBasic = unknown.filter(
      (name) =>
        basic.includes(name as BuiltInToolNames) ||
        /edit|create|read/.test(String(name)),
    );
    const hint = guessedBasic.length
      ? ` Basic file tools are already available and must be called directly, never loaded: ${basic.join(", ")}. There is no tool named edit_file; to change an existing file call edit_existing_file.`
      : "";
    throw new Error(
      `Cannot load ${unknown.join(", ")}.${hint} Tools that load on request: ${[...LOAD_ON_REQUEST_TOOLS].join(", ")}.`,
    );
  }
  const wantsScreenshot = names.includes(BuiltInToolNames.TakeScreenshot);
  const config = (extras as { config?: unknown } | undefined)?.config;
  if (
    wantsScreenshot &&
    config &&
    !canSeeImages(config as Parameters<typeof canSeeImages>[0])
  ) {
    const others = [...loadable, ...alreadyDirect].filter(
      (name) => name !== BuiltInToolNames.TakeScreenshot,
    );
    const limitation = visionLimitationResult(
      config as Parameters<typeof visionLimitationResult>[0],
      "take_screenshot was not loaded and no screenshot was captured.",
    );
    if (!others.length) {
      return limitation;
    }
    return [
      {
        name: "Loaded tools",
        description: others.join(", "),
        content: `Loaded ${others.join(", ")}. Call them directly now.`,
      },
      ...limitation,
    ];
  }
  const parts: string[] = [];
  if (loadable.length) {
    parts.push(`Loaded ${loadable.join(", ")}. Call them directly now.`);
  }
  if (alreadyDirect.length) {
    parts.push(
      `Already available directly, no loading needed: ${alreadyDirect.join(", ")}. Call them directly now.`,
    );
  }
  if (unknown.length) {
    parts.push(
      `Not loaded, unknown tool name: ${unknown.join(", ")}. Tools that load on request: ${[...LOAD_ON_REQUEST_TOOLS].join(", ")}.`,
    );
  }
  return [
    {
      name: "Loaded tools",
      description: names.join(", "),
      content: parts.join(" "),
    },
  ];
};
