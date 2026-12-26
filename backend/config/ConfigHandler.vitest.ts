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
  expect(fs.existsSync(path.join(globalDir, "app-config.yaml"))).toBe(true);
  expect(fs.existsSync(path.join(globalDir, "config.yaml"))).toBe(false);
});

test("legacy global config files are ignored, app config is loaded", async () => {
  fs.writeFileSync(
    path.join(globalDir, "config.yaml"),
    "name: Legacy\nversion: 1.0.0\nmodels:\n  - name: Legacy Model\n    provider: ollama\n    model: legacy-model\n",
  );
  fs.writeFileSync(
    path.join(globalDir, "app-config.yaml"),
    [
      "name: App Settings",
      "version: 1.0.0",
      "schema: v1",
      "models:",
      "  - name: App Model",
      "    provider: ollama",
      "    model: app-model",
      "    apiBase: http://127.0.0.1:9",
      "    unavailable: true",
      "",
    ].join("\n"),
  );
  const handler = await createHandler();
  const { config } = await handler.loadConfig();
  expect(config?.modelsByRole.chat.map((m) => m.title)).toEqual(["App Model"]);
  expect(config?.modelsByRole.chat[0].unavailable).toBe(true);
  fs.writeFileSync(path.join(globalDir, "config.yaml"), "models: [unclosed");
  const again = await handler.reloadConfig("test legacy changed");
  expect(again.config?.modelsByRole.chat.map((m) => m.title)).toEqual([
    "App Model",
  ]);
  expect(fs.readFileSync(path.join(globalDir, "config.yaml"), "utf8")).toBe(
    "models: [unclosed",
  );
});

test("legacy codebase entry is an info notice, not an error log", async () => {
  fs.writeFileSync(
    path.join(globalDir, "app-config.yaml"),
    [
      "name: Legacy Test",
      "version: 1.0.0",
      "models:",
      "  - name: Local Model",
      "    provider: ollama",
      "    model: local-model:latest",
      "context:",
      "  - provider: codebase",
      "",
    ].join("\n"),
  );
  const { Logger } = await import("../util/Logger");
  const errorSpy = vi.spyOn(Logger, "error").mockImplementation(() => {});
  const infoSpy = vi.spyOn(Logger, "info").mockImplementation(() => {});
  try {
    const handler = await createHandler();
    const { config, errors } = await handler.loadConfig();
    expect(config?.modelsByRole.chat.map((m) => m.title)).toContain(
      "Local Model",
    );
    const notices = (errors ?? []).filter((e) =>
      e.message.includes("codebase"),
    );
    expect(notices).toHaveLength(1);
    expect(notices[0].fatal).toBe(false);
    expect(notices[0].severity).toBe("info");
    expect(notices[0].message).toContain("app-config.yaml");
    expect(errorSpy).not.toHaveBeenCalled();
    expect(
      infoSpy.mock.calls.filter(([msg]) => String(msg).includes("codebase")),
    ).toHaveLength(1);

    // Repeat reload: no repeat notice, still no error log.
    infoSpy.mockClear();
    const again = await handler.reloadConfig("test again");
    expect(
      (again.errors ?? []).filter((e) => e.message.includes("codebase")),
    ).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(
      infoSpy.mock.calls.filter(([msg]) => String(msg).includes("codebase")),
    ).toHaveLength(0);

    // Fatal errors still log as errors, plain text.
    await handler.reloadConfig("test fatal", [
      { fatal: true, message: "boom fatal" },
    ]);
    expect(errorSpy).toHaveBeenCalledWith("Error loading config: boom fatal");
  } finally {
    errorSpy.mockRestore();
    infoSpy.mockRestore();
  }
});

test("generated app config without context loads with zero migration notices", async () => {
  fs.writeFileSync(
    path.join(globalDir, "app-config.yaml"),
    [
      "name: Continue Desktop",
      "version: 1.0.0",
      "schema: v1",
      "models:",
      "  - name: Ollama",
      "    provider: ollama",
      "    model: AUTODETECT",
      "",
    ].join("\n"),
  );
  const { Logger } = await import("../util/Logger");
  const infoSpy = vi.spyOn(Logger, "info").mockImplementation(() => {});
  const errorSpy = vi.spyOn(Logger, "error").mockImplementation(() => {});
  try {
    const handler = await createHandler();
    const { errors } = await handler.loadConfig();
    expect((errors ?? []).filter((e) => e.severity === "info")).toEqual([]);
    expect(
      infoSpy.mock.calls.filter(([msg]) =>
        String(msg).includes("Context provider"),
      ),
    ).toHaveLength(0);
    expect(errorSpy).not.toHaveBeenCalled();
  } finally {
    infoSpy.mockRestore();
    errorSpy.mockRestore();
  }
});
