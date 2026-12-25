import assert from "node:assert/strict";
import { test } from "node:test";

import { contextMenuTemplate } from "../src/main/contextMenu.ts";

const flags = {
  canCopy: true,
  canCut: true,
  canPaste: true,
  canSelectAll: true,
};

test("editable prompt with selection offers cut, copy, paste, select all", () => {
  const items = contextMenuTemplate({
    isEditable: true,
    selectionText: "hello",
    editFlags: flags,
  });
  assert.deepEqual(
    items.map((item) => [item.role ?? item.type, item.enabled]),
    [
      ["cut", true],
      ["copy", true],
      ["paste", true],
      ["separator", undefined],
      ["selectAll", true],
    ],
  );
});

test("editable prompt without selection disables cut and copy, paste stays", () => {
  const items = contextMenuTemplate({
    isEditable: true,
    selectionText: "",
    editFlags: flags,
  });
  assert.equal(items[0].enabled, false);
  assert.equal(items[1].enabled, false);
  assert.equal(items[2].enabled, true);
});

test("paste disabled when clipboard has nothing pasteable", () => {
  const items = contextMenuTemplate({
    isEditable: true,
    selectionText: "",
    editFlags: { ...flags, canPaste: false },
  });
  assert.equal(items[2].enabled, false);
});

test("selected chat text offers copy only", () => {
  assert.deepEqual(
    contextMenuTemplate({
      isEditable: false,
      selectionText: "answer text",
      editFlags: flags,
    }),
    [{ role: "copy", enabled: true }],
  );
});

test("non-text surface without selection gets no menu", () => {
  assert.deepEqual(
    contextMenuTemplate({
      isEditable: false,
      selectionText: "",
      editFlags: flags,
    }),
    [],
  );
});
