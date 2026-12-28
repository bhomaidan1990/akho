import assert from "node:assert/strict";
import { test } from "node:test";
import { NavigationHistory } from "./navigationHistory.ts";

test("moves backward and forward across files and locations", () => {
  const history = new NavigationHistory();
  history.record({ path: "a.ts", line: 2, column: 1 });
  history.record({ path: "b.ts", line: 8, column: 4 });
  assert.equal(history.canGoBack, true);
  assert.equal(history.canGoForward, false);
  assert.deepEqual(history.back(), { path: "a.ts", line: 2, column: 1 });
  assert.equal(history.canGoForward, true);
  assert.deepEqual(history.forward(), { path: "b.ts", line: 8, column: 4 });
});

test("records a new branch after navigating backward and deduplicates current", () => {
  const history = new NavigationHistory();
  const first = { path: "a.ts", line: 1, column: 1 };
  history.record(first);
  history.record(first);
  history.record({ path: "b.ts", line: 3, column: 2 });
  history.back();
  history.record({ path: "c.ts", line: 4, column: 5 });
  assert.equal(history.canGoForward, false);
  assert.deepEqual(history.current(), {
    path: "c.ts",
    line: 4,
    column: 5,
  });
});

test("keeps the most recent 100 locations", () => {
  const history = new NavigationHistory();
  for (let line = 1; line <= 120; line++) {
    history.record({ path: "a.ts", line, column: 1 });
  }
  for (let step = 0; step < 99; step++) history.back();
  assert.deepEqual(history.current(), {
    path: "a.ts",
    line: 21,
    column: 1,
  });
  assert.equal(history.canGoBack, false);
});

test("keeps same location in different groups distinct", () => {
  const history = new NavigationHistory();
  history.record({ path: "a.ts", groupId: "group-1", line: 1, column: 1 });
  history.record({ path: "a.ts", groupId: "group-2", line: 1, column: 1 });
  assert.equal(history.back()?.groupId, "group-1");
  assert.equal(history.forward()?.groupId, "group-2");
});
