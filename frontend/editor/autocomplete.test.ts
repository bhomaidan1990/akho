import assert from "node:assert/strict";
import test from "node:test";

import { completionEndColumn } from "./autocomplete.ts";

test("a completion at the end of the line inserts at the cursor", () => {
  assert.equal(completionEndColumn("a + b", "return ", 8), 8);
});

test("a completion that repeats the rest of the line replaces it", () => {
  assert.equal(completionEndColumn("a, b)", "add()", 5), 6);
});

test("a completion that omits the rest of the line keeps it", () => {
  assert.equal(completionEndColumn("a, b", "add()", 5), 5);
});

test("a completion with several lines replaces the rest of the line", () => {
  assert.equal(completionEndColumn("a):\n    pass", "add()", 5), 6);
});
