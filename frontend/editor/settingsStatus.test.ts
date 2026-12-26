import assert from "node:assert/strict";
import { test } from "node:test";
import { savedLine } from "./settingsStatus.ts";

test("says saving, saved or failed for the last change", () => {
  const path = "/home/me/.config/continue-desktop/settings.json";

  assert.equal(savedLine("saving", path), "Saving...");
  assert.equal(
    savedLine(undefined, path),
    "Saved automatically to ~/.config/continue-desktop/settings.json",
  );
  assert.match(savedLine("failed", path), /Could not save/);
});
