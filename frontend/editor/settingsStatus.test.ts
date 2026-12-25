import assert from "node:assert/strict";
import { test } from "node:test";
import { loadYaml, savedLine } from "./settingsStatus.ts";

const pane = () => ({
  path: { textContent: "" },
  text: { value: "stale" },
  status: { textContent: "", className: "", title: "" },
  save: { disabled: false },
});

test("shows the file and allows saving", async () => {
  const elements = pane();

  await loadYaml(async () => ({ path: "/c.yaml", text: "name: x" }), elements);

  assert.equal(elements.text.value, "name: x");
  assert.equal(elements.status.textContent, "Valid");
  assert.equal(elements.save.disabled, false);
});

test("explains a read failure and blocks saving an empty file", async () => {
  const elements = pane();

  await loadYaml(async () => {
    throw new Error("EACCES");
  }, elements);

  assert.equal(elements.text.value, "");
  assert.match(elements.status.textContent, /Could not read.*EACCES/);
  assert.match(elements.status.className, /bad/);
  assert.equal(elements.save.disabled, true);
});

test("says saving, saved or failed for the last change", () => {
  const path = "/home/me/.continue/config.yaml";

  assert.equal(savedLine("saving", path), "Saving...");
  assert.equal(
    savedLine(undefined, path),
    "Saved automatically to ~/.continue/config.yaml",
  );
  assert.match(savedLine("failed", path), /Could not save/);
});
