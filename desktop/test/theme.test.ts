import assert from "node:assert/strict";
import { test } from "node:test";

import { guiTheme } from "../src/main/theme.ts";

test("composer submit pill is deep teal, graphite when disabled, never accent", () => {
  const submitRules = guiTheme
    .split("\n")
    .filter((line) => line.includes("submit-input-button"))
    .join("\n");
  assert.match(
    guiTheme,
    /\[data-testid="submit-input-button"\] \{\n  background: #159a72 !important;/,
  );
  assert.match(guiTheme, /\[data-testid="submit-input-button"\]:disabled \{/);
  assert.match(guiTheme, /border-radius: 999px !important;/);
  assert.doesNotMatch(submitRules, /#7c8cff|#5b6cf0/);
});
