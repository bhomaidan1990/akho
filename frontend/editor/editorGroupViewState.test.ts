import assert from "node:assert/strict";
import { test } from "node:test";

import { EditorGroupViewStateStore } from "./editorGroupViewState.ts";

test("isolates view state by project, group, and file", () => {
  const store = new EditorGroupViewStateStore<{ cursor: number }>();
  const first = { cursor: 12 };
  const second = { cursor: 30 };
  store.set("project-a", "group-1", "src/a.ts", first);
  store.set("project-a", "group-2", "src/a.ts", second);
  store.set("project-b", "group-1", "src/a.ts", { cursor: 4 });

  assert.equal(store.get("project-a", "group-1", "src/a.ts"), first);
  assert.equal(store.get("project-a", "group-2", "src/a.ts"), second);
  assert.deepEqual(store.get("project-b", "group-1", "src/a.ts"), {
    cursor: 4,
  });
});

test("removing one file keeps other file and group state", () => {
  const store = new EditorGroupViewStateStore<string>();
  store.set("p", "g1", "a.ts", "a");
  store.set("p", "g1", "b.ts", "b");
  store.set("p", "g2", "a.ts", "other-view");

  store.deleteFile("p", "a.ts");

  assert.equal(store.get("p", "g1", "a.ts"), undefined);
  assert.equal(store.get("p", "g1", "b.ts"), "b");
  assert.equal(store.get("p", "g2", "a.ts"), undefined);
});

test("closing a group prunes only that group's saved view states", () => {
  const store = new EditorGroupViewStateStore<string>();
  store.set("p", "g1", "a.ts", "left");
  store.set("p", "g2", "a.ts", "right");

  store.deleteGroup("p", "g1");

  assert.equal(store.get("p", "g1", "a.ts"), undefined);
  assert.equal(store.get("p", "g2", "a.ts"), "right");
});

test("closing a project cannot affect another project's state", () => {
  const store = new EditorGroupViewStateStore<string>();
  store.set("p1", "g1", "a.ts", "one");
  store.set("p2", "g1", "a.ts", "two");

  store.deleteProject("p1");

  assert.equal(store.get("p1", "g1", "a.ts"), undefined);
  assert.equal(store.get("p2", "g1", "a.ts"), "two");
});
