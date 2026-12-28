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
  assert.deepEqual(listEditorGroups(state).map((group) => group.id), [
    "group-1",
    "group-2",
  ]);
  assert.equal(state.activeGroupId, "group-2");
  assert.equal(getEditorGroup(state, "group-1")?.activePath, "a.ts");
});

test("supports nested horizontal and vertical splits", () => {
  let state = splitActiveEditorGroup(createEditorGroupsState(), "horizontal");
  state = splitActiveEditorGroup(state, "vertical");
  assert.deepEqual(listEditorGroups(state).map((group) => group.id), [
    "group-1",
    "group-2",
    "group-3",
  ]);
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
  assert.deepEqual(getEditorGroup(state, "group-2")?.tabs, ["b.ts", "a.ts"]);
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
  assert.deepEqual(listEditorGroups(state).map((group) => group.id), [
    "group-1",
  ]);
  assert.equal(state.activeGroupId, "group-1");
  assert.equal(getEditorGroup(state, "group-1")?.activePath, "a.ts");
});

test("closing an inactive group preserves the active group ID", () => {
  let state = splitActiveEditorGroup(createEditorGroupsState(), "vertical");
  state = activateEditorGroup(state, "group-1");
  state = splitActiveEditorGroup(state, "horizontal");
  // Layout order is group-1, group-2, group-3; group-3 is active.
  state = activateEditorGroup(state, "group-3");
  state = closeEditorGroup(state, "group-1");
  assert.deepEqual(listEditorGroups(state).map((group) => group.id), [
    "group-2",
    "group-3",
  ]);
  assert.equal(state.activeGroupId, "group-3");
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
