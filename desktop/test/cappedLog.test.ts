import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { openCappedLog } from "../src/main/cappedLog.ts";

test("a long session rotates the log instead of growing it without limit", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "continue-log-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, "app.log");
  const write = openCappedLog(path, 100);
  for (let i = 0; i < 50; i++) write(`line ${String(i).padStart(2, "0")}\n`);
  assert.ok(statSync(path).size <= 100);
  assert.ok(statSync(`${path}.1`).size <= 100);
  assert.match(readFileSync(path, "utf8"), /line 49\n$/);
  const kept = readFileSync(`${path}.1`, "utf8") + readFileSync(path, "utf8");
  assert.match(kept, /^line \d\d\n(line \d\d\n)+$/);
});
