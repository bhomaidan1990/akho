import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import Docker from "./Docker";

let dir: string;
let log: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "docker-llm-"));
  log = join(dir, "calls.log");
  writeFileSync(
    join(dir, "docker"),
    `#!/bin/sh\nfor arg in "$@"; do printf '[%s]' "$arg" >> "${log}"; done\n`,
  );
  chmodSync(join(dir, "docker"), 0o755);
  vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("runs no docker command when a model is configured", async () => {
  const fetchSpy = vi
    .spyOn(Docker.prototype, "fetch")
    .mockRejectedValue(new Error("not running"));
  new Docker({ model: "gemma3-4B-F4" });
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(existsSync(log)).toBe(false);
  fetchSpy.mockRestore();
});

it("passes the model name as one argument, never through a shell", async () => {
  const marker = join(dir, "injected");
  const model = `ai/x; touch ${marker}`;
  await new Docker({ model: "m" }).installModel(
    model,
    new AbortController().signal,
  );
  expect(existsSync(marker)).toBe(false);
  expect(readFileSync(log, "utf8")).toBe(`[model][pull][${model}]`);
});

it("reports a missing docker binary as an install error", async () => {
  vi.stubEnv("PATH", join(dir, "empty"));
  await expect(
    new Docker({ model: "m" }).installModel("m", new AbortController().signal),
  ).rejects.toThrow(/Failed to install Docker model m: .*ENOENT/);
});
