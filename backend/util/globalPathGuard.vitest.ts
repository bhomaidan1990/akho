import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { assertSafeSessionId, resolveWithinRoot } from "./globalPathGuard";

describe("assertSafeSessionId", () => {
  test("accepts ordinary ids", () => {
    expect(() =>
      assertSafeSessionId("550e8400-e29b-41d4-a716-446655440000"),
    ).not.toThrow();
  });

  test.each(["../secret", "..\\secret", "a/b", "a\\b", "..", ".", "", "x\0y"])(
    "rejects traversal id %j",
    (id) => {
      expect(() => assertSafeSessionId(id)).toThrow(/Unsafe session id/);
    },
  );
});

describe("resolveWithinRoot", () => {
  let base: string;
  let root: string;
  let outside: string;

  beforeAll(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "global-path-guard-"));
    root = path.join(base, "sessions");
    outside = path.join(base, "outside");
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    if (process.platform !== "win32") {
      fs.symlinkSync(outside, path.join(root, "link-out"));
    }
  });

  afterAll(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  test("inside path resolves", () => {
    expect(resolveWithinRoot(root, "abc.json")).toBe(
      path.join(root, "abc.json"),
    );
  });

  test("dot-dot escape throws", () => {
    expect(() => resolveWithinRoot(root, "..", "outside", "x.json")).toThrow(
      /escapes its allowlist root/,
    );
  });

  test("symlinked component pointing outside throws", () => {
    if (process.platform === "win32") return;
    expect(() => resolveWithinRoot(root, "link-out", "x.json")).toThrow(
      /escapes its allowlist root/,
    );
  });
});
