import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { LLMLogger } from "../llm/logger";
import FileSystemIde from "../util/filesystem";
import { localPathToUri } from "../util/pathToUri";

let root: string;
let workspace: string;
let globalDir: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "config-handler-"));
  workspace = path.join(root, "workspace");
  globalDir = path.join(root, "global");
  fs.mkdirSync(workspace);
  fs.mkdirSync(globalDir);
  vi.stubEnv("CONTINUE_GLOBAL_DIR", globalDir);
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

async function createHandler() {
  const { ConfigHandler } = await import("./ConfigHandler");
  return new ConfigHandler(
    new FileSystemIde(localPathToUri(workspace)),
    new LLMLogger(),
  );
}

test("a new user gets one local profile with the default config", async () => {
  const handler = await createHandler();
  const { config, errors } = await handler.loadConfig();

  expect(errors).toEqual([]);
  expect(handler.profileDescriptions.map(({ id }) => id)).toEqual(["local"]);
  expect(handler.currentProfile?.profileDescription.id).toBe("local");
  expect(config?.modelsByRole.chat).toEqual([]);
  expect(fs.existsSync(path.join(globalDir, "config.yaml"))).toBe(true);
});

test("a workspace .continuerc.json overrides config.json on reload", async () => {
  fs.writeFileSync(
    path.join(globalDir, "config.json"),
    JSON.stringify({ models: [], systemMessage: "GLOBAL" }),
  );
  const handler = await createHandler();
  const systemRules = (config?: { rules: { rule: string }[] }) =>
    config?.rules.map(({ rule }) => rule);
  expect(systemRules((await handler.loadConfig()).config)).toEqual(["GLOBAL"]);

  fs.writeFileSync(
    path.join(workspace, ".continuerc.json"),
    JSON.stringify({ systemMessage: "WORKSPACE" }),
  );
  const { config } = await handler.reloadConfig("test");
  expect(systemRules(config)).toEqual(["WORKSPACE"]);
});
