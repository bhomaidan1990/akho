import assert from "node:assert/strict";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  readSettingsFile,
  writeSettingsFile,
} from "../src/main/settingsFile.ts";

const defaults = {
  ollamaUrl: "http://localhost:11434",
  recent: [],
  providers: [],
};

function tempFile(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "continue-settings-"));
  t.after(() => rmSync(dir, { recursive: true }));
  return { dir, path: join(dir, "settings.json") };
}

test("settings round-trip, keep unknown fields and leave no temporary file", (t) => {
  const { dir, path } = tempFile(t);
  assert.deepEqual(readSettingsFile(path, defaults), defaults);
  const saved = {
    ...defaults,
    recent: ["/work"],
    providers: [{ id: "a", provider: "openai", title: "A", models: ["m"] }],
    theme: "light",
  };
  writeSettingsFile(path, saved);
  assert.deepEqual(readSettingsFile(path, defaults), saved);
  assert.deepEqual(readdirSync(dir), ["settings.json"]);
});

test("older settings without every field still load", (t) => {
  const { path } = tempFile(t);
  writeFileSync(path, JSON.stringify({ recent: ["/work"] }));
  assert.deepEqual(readSettingsFile(path, defaults), {
    ...defaults,
    recent: ["/work"],
  });
});

for (const [name, text] of [
  ["truncated", '{"recent": ["/wo'],
  ["wrongly typed", '{"recent": "/work"}'],
  ["non-object", "null"],
]) {
  test(`${name} settings are set aside, never overwritten`, (t) => {
    const { dir, path } = tempFile(t);
    writeFileSync(path, text);
    assert.deepEqual(readSettingsFile(path, defaults), defaults);
    writeSettingsFile(path, defaults);
    const aside = readdirSync(dir).find((f) => f.includes(".corrupt-"));
    assert.ok(aside);
    assert.equal(readFileSync(join(dir, aside), "utf8"), text);
  });
}
