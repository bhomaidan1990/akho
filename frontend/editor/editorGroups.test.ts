import assert from "node:assert/strict";
import { test } from "node:test";

import {
  activateEditorGroup,
  activateEditorTab,
  addEditorTab,
  closeEditorGroup,
  closeEditorTab,
  createEditorGroupsState,
  focusNextEditorGroup,
  getEditorGroup,
  groupsContainingTab,
  listEditorGroups,
  moveEditorTab,
  resizeEditorSplit,
  restoreEditorGroupsState,
  splitActiveEditorGroup,
} from "./editorGroups.ts";

test("starts with one empty active group", () => {
  const state = createEditorGroupsState();
  assert.equal(state.activeGroupId, "group-1");
  assert.deepEqual(listEditorGroups(state), [{ id: "group-1", tabs: [] }]);
});

test("splits the active group and keeps the existing group first", () => {
  const initial = addEditorTab(createEditorGroupsState(), "group-1", "a.ts");
  const state = splitActiveEditorGroup(initial, "vertical");
  assert.deepEqual(
    listEditorGroups(state).map((group) => group.id),
    ["group-1", "group-2"],
  );
  assert.equal(state.activeGroupId, "group-2");
  assert.equal(getEditorGroup(state, "group-1")?.activePath, "a.ts");
});

test("supports nested horizontal and vertical splits", () => {
  let state = splitActiveEditorGroup(createEditorGroupsState(), "horizontal");
  state = splitActiveEditorGroup(state, "vertical");
  assert.deepEqual(
    listEditorGroups(state).map((group) => group.id),
    ["group-1", "group-2", "group-3"],
  );
  assert.equal(state.nextId, 4);
});

test("adds and activates tabs independently in each group", () => {
  let state = addEditorTab(createEditorGroupsState(), "group-1", "a.ts");
  state = splitActiveEditorGroup(state, "vertical");
  state = addEditorTab(state, "group-2", "b.ts");
  state = activateEditorTab(state, "group-1", "a.ts");
  assert.equal(state.activeGroupId, "group-1");
  assert.equal(getEditorGroup(state, "group-1")?.activePath, "a.ts");
  assert.equal(getEditorGroup(state, "group-2")?.activePath, "b.ts");
});

test("does not duplicate a tab within the same group", () => {
  let state = addEditorTab(createEditorGroupsState(), "group-1", "a.ts");
  state = addEditorTab(state, "group-1", "a.ts");
  assert.deepEqual(getEditorGroup(state, "group-1")?.tabs, ["a.ts"]);
});

test("moves a tab while preserving its single group assignment", () => {
  let state = addEditorTab(createEditorGroupsState(), "group-1", "a.ts");
  state = splitActiveEditorGroup(state, "vertical");
  state = addEditorTab(state, "group-2", "b.ts");
  state = moveEditorTab(state, "group-1", "group-2", "a.ts");
  assert.deepEqual(getEditorGroup(state, "group-1")?.tabs, []);
  assert.deepEqual(getEditorGroup(state, "group-2")?.tabs, ["a.ts", "b.ts"]);
  assert.deepEqual(groupsContainingTab(state, "a.ts"), ["group-2"]);
  assert.equal(state.activeGroupId, "group-2");
});

test("allows the same file to be open in more than one group", () => {
  let state = addEditorTab(createEditorGroupsState(), "group-1", "shared.ts");
  state = splitActiveEditorGroup(state, "vertical");
  state = addEditorTab(state, "group-2", "shared.ts");
  assert.deepEqual(groupsContainingTab(state, "shared.ts"), [
    "group-1",
    "group-2",
  ]);
});

test("closing one shared membership keeps the model reachable from other groups", () => {
  let state = addEditorTab(createEditorGroupsState(), "group-1", "shared.ts");
  state = splitActiveEditorGroup(state, "vertical");
  state = addEditorTab(state, "group-2", "shared.ts");

  state = closeEditorTab(state, "group-1", "shared.ts");

  assert.deepEqual(groupsContainingTab(state, "shared.ts"), ["group-2"]);
  assert.equal(getEditorGroup(state, "group-1")?.activePath, undefined);
  assert.equal(getEditorGroup(state, "group-2")?.activePath, "shared.ts");
});

test("closing the active tab selects a neighboring tab", () => {
  let state = addEditorTab(createEditorGroupsState(), "group-1", "a.ts");
  state = addEditorTab(state, "group-1", "b.ts");
  state = addEditorTab(state, "group-1", "c.ts");
  state = closeEditorTab(state, "group-1", "c.ts");
  assert.deepEqual(getEditorGroup(state, "group-1")?.tabs, ["a.ts", "b.ts"]);
  assert.equal(getEditorGroup(state, "group-1")?.activePath, "b.ts");
});

test("closing a group collapses its parent split and restores a valid active group", () => {
  let state = addEditorTab(createEditorGroupsState(), "group-1", "a.ts");
  state = splitActiveEditorGroup(state, "vertical");
  state = addEditorTab(state, "group-2", "b.ts");
  state = closeEditorGroup(state, "group-2");
  assert.deepEqual(
    listEditorGroups(state).map((group) => group.id),
    ["group-1"],
  );
  assert.equal(state.activeGroupId, "group-1");
  assert.equal(getEditorGroup(state, "group-1")?.activePath, "a.ts");
});

test("closing an earlier inactive group preserves the active group ID", () => {
  let state = splitActiveEditorGroup(createEditorGroupsState(), "vertical");
  state = splitActiveEditorGroup(state, "horizontal");
  state = activateEditorGroup(state, "group-2");
  state = closeEditorGroup(state, "group-1");
  assert.deepEqual(
    listEditorGroups(state).map((group) => group.id),
    ["group-2", "group-3"],
  );
  assert.equal(state.activeGroupId, "group-2");
});

test("closing the only group is rejected", () => {
  const state = createEditorGroupsState();
  assert.equal(closeEditorGroup(state, "group-1"), state);
});

test("focus-next and focus-previous wrap through visible groups", () => {
  let state = splitActiveEditorGroup(createEditorGroupsState(), "vertical");
  state = splitActiveEditorGroup(state, "horizontal");
  assert.equal(state.activeGroupId, "group-3");
  assert.equal(focusNextEditorGroup(state).activeGroupId, "group-1");
  assert.equal(focusNextEditorGroup(state, -1).activeGroupId, "group-2");
});

test("activation ignores unknown groups and tabs", () => {
  const state = createEditorGroupsState();
  assert.equal(activateEditorGroup(state, "missing"), state);
  assert.equal(activateEditorTab(state, "group-1", "missing.ts"), state);
  assert.equal(addEditorTab(state, "missing", "a.ts"), state);
  assert.equal(moveEditorTab(state, "group-1", "missing", "a.ts"), state);
});

test("split seeds the new group with the active file", () => {
  let state = addEditorTab(createEditorGroupsState(), "group-1", "a.ts");
  state = splitActiveEditorGroup(state, "vertical");
  assert.deepEqual(getEditorGroup(state, "group-2")?.tabs, ["a.ts"]);
  assert.equal(getEditorGroup(state, "group-2")?.activePath, "a.ts");
});

test("resize clamps and normalizes split sizes", () => {
  let state = splitActiveEditorGroup(createEditorGroupsState(), "vertical");
  const splitId = (state.root as { id: string }).id;
  state = resizeEditorSplit(state, splitId, [9, 1]);
  assert.deepEqual((state.root as { sizes: number[] }).sizes, [0.9, 0.1]);
  assert.equal(resizeEditorSplit(state, splitId, [Number.NaN, 1]), state);
  assert.equal(resizeEditorSplit(state, "missing", [1, 1]), state);
});

test("restore validates ids, active group, and nextId", () => {
  let state = addEditorTab(createEditorGroupsState(), "group-1", "a.ts");
  state = splitActiveEditorGroup(state, "vertical");
  const restored = restoreEditorGroupsState(
    JSON.parse(JSON.stringify({ ...state, nextId: 2 })),
  );
  assert.equal(restored?.nextId, 3);
  assert.equal(restored?.activeGroupId, "group-2");
  assert.equal(
    restoreEditorGroupsState({ ...state, activeGroupId: "missing" }),
    undefined,
  );
  const dup = JSON.parse(JSON.stringify(state));
  dup.root.children[1].id = "group-1";
  assert.equal(restoreEditorGroupsState(dup), undefined);
  const badActive = JSON.parse(JSON.stringify(state));
  badActive.root.children[0].activePath = "missing.ts";
  assert.equal(restoreEditorGroupsState(badActive), undefined);
});

test("closing the active group focuses its sibling subtree", () => {
  let state = splitActiveEditorGroup(createEditorGroupsState(), "vertical");
  state = splitActiveEditorGroup(state, "horizontal");
  state = activateEditorGroup(state, "group-3");
  state = closeEditorGroup(state, "group-3");
  assert.equal(state.activeGroupId, "group-2");
});

test("stale active group recovers on focus and close", () => {
  let state = splitActiveEditorGroup(createEditorGroupsState(), "vertical");
  state = { ...state, activeGroupId: "missing" };
  assert.equal(focusNextEditorGroup(state).activeGroupId, "group-1");
  assert.equal(focusNextEditorGroup(state, -1).activeGroupId, "group-2");
  assert.equal(closeEditorGroup(state, "group-1").activeGroupId, "group-2");
});

test("closing the last tab removes the activePath key", () => {
  let state = addEditorTab(createEditorGroupsState(), "group-1", "a.ts");
  state = closeEditorTab(state, "group-1", "a.ts");
  assert.equal("activePath" in getEditorGroup(state, "group-1")!, false);
});
