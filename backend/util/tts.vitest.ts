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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TTS } from "./tts";

const HOSTILE = "-f /etc/passwd %PATH% \u2019+calc+\u2019 it's done";

let dir: string;
let request: ReturnType<typeof vi.fn>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tts-"));
  request = vi.fn(async () => undefined);
  TTS.messenger = { request } as any;
  for (const name of ["say", "espeak", "powershell"]) {
    writeFileSync(
      join(dir, name),
      `#!/bin/sh\nprintf '%s ' "$@" > "${dir}/args"\ncat > "${dir}/stdin"\n`,
    );
    chmodSync(join(dir, name), 0o755);
  }
  vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
});

afterEach(async () => {
  await TTS.kill();
  TTS.os = undefined;
  TTS.unavailable = false;
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const finished = () =>
  vi.waitFor(() => expect(request).toHaveBeenCalledWith("setTTSActive", false));

describe("TTS.read", () => {
  it.each(["darwin", "linux", "win32"])(
    "never puts the message on the command line on %s",
    async (os) => {
      TTS.os = os;
      await TTS.read(HOSTILE);
      await finished();
      expect(readFileSync(join(dir, "args"), "utf8")).not.toContain("passwd");
      const stdin = readFileSync(join(dir, "stdin"), "utf8");
      expect(
        os === "win32" ? Buffer.from(stdin, "base64").toString("utf8") : stdin,
      ).toBe(HOSTILE);
    },
  );

  it.each(["espeak-ng", "spd-say"])(
    "falls back to %s when espeak is missing on Linux",
    async (fallback) => {
      TTS.os = "linux";
      rmSync(join(dir, "espeak"));
      writeFileSync(
        join(dir, fallback),
        `#!/bin/sh\nprintf '%s ' "$@" > "${dir}/args"\nIFS= read -r line\nprintf '%s' "$line" > "${dir}/stdin"\n`,
      );
      chmodSync(join(dir, fallback), 0o755);
      vi.stubEnv("PATH", dir);
      await TTS.read("hello");
      await finished();
      expect(readFileSync(join(dir, "stdin"), "utf8")).toBe("hello");
      expect(readFileSync(join(dir, "args"), "utf8")).toContain(
        fallback === "spd-say" ? "-e" : "--stdin",
      );
    },
  );

  it("becomes inactive with a clear install hint and no stack when no speech program exists", async () => {
    TTS.os = "linux";
    vi.stubEnv("PATH", join(dir, "empty"));
    vi.stubEnv("HOME", join(dir, "empty-home"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await TTS.read("hello");
      await finished();
      expect(existsSync(join(dir, "stdin"))).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0][0]);
      expect(message).toContain("Install espeak-ng");
      expect(message).not.toContain("ENOENT");
      expect(message).not.toContain("at ChildProcess");
      await expect(TTS.kill()).resolves.toBeUndefined();
      // Repeated agent turns must not respawn or re-warn this session.
      request.mockClear();
      await TTS.read("hello again");
      await TTS.read("and again");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(request).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
