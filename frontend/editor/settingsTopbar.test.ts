import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const workbench = readFileSync(
  new URL("./workbench.ts", import.meta.url),
  "utf8",
);
const index = readFileSync(new URL("./index.html", import.meta.url), "utf8");

test("Settings leaves the topbar controllable", () => {
  // Settings renders below the topbar, so inerting the whole app also
  // disabled the visible theme toggle, search, menus and project tabs.
  assert.doesNotMatch(workbench, /app\.inert\s*=/);
  assert.match(workbench, /child\.id !== "topbar"/);
  assert.match(workbench, /child\.inert = overlay === settings/);
  assert.match(index, /id="settings"[^>]*>/);
  assert.match(index, /aria-modal="false"/);
});

test("sidebar has file tree and no chat models section", () => {
  assert.match(index, /id="tree"/);
  assert.doesNotMatch(index, /Chat models/);
  assert.doesNotMatch(index, /id="model-rows"/);
  assert.doesNotMatch(workbench, /renderChatModels/);
});

test("terminal and logs live in the bottom panel, not the left rail", () => {
  const rail = index.match(/<nav id="workspace-nav"[\s\S]*?<\/nav>/)![0];
  assert.doesNotMatch(rail, /Terminal|Logs/);
  const panel = index.match(
    /<section id="bottom-panel"[\s\S]*?<\/section>/,
  )![0];
  assert.match(panel, /data-panel="terminal"/);
  assert.match(panel, /data-panel="logs"/);
});
