import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_EDITOR_PREFERENCES,
  readEditorPreferences,
  writeEditorPreferences,
} from "./editorPreferences.ts";

function storage(initial?: string) {
  let value = initial ?? null;
  return {
    getItem: () => value,
    setItem: (_key: string, next: string) => {
      value = next;
    },
    value: () => value,
  };
}

test("loads defaults and persists supported editor preferences", () => {
  const local = storage();
  assert.deepEqual(readEditorPreferences(local), DEFAULT_EDITOR_PREFERENCES);
  const next = {
    fontSize: 16,
    wordWrap: "on" as const,
    minimap: true,
    tabSize: 4 as const,
  };
  writeEditorPreferences(local, next);
  assert.deepEqual(readEditorPreferences(local), next);
});

test("clamps invalid persisted values to safe defaults", () => {
  const local = storage(
    JSON.stringify({
      fontSize: 99,
      wordWrap: "invalid",
      minimap: "yes",
      tabSize: 8,
    }),
  );
  assert.deepEqual(readEditorPreferences(local), DEFAULT_EDITOR_PREFERENCES);
});

test("handles malformed or unavailable browser storage", () => {
  assert.deepEqual(
    readEditorPreferences(storage("{")),
    DEFAULT_EDITOR_PREFERENCES,
  );
  const unavailable = {
    getItem: () => {
      throw new Error("storage disabled");
    },
    setItem: () => {
      throw new Error("storage full");
    },
  };
  assert.deepEqual(
    readEditorPreferences(unavailable),
    DEFAULT_EDITOR_PREFERENCES,
  );
  assert.doesNotThrow(() =>
    writeEditorPreferences(unavailable, DEFAULT_EDITOR_PREFERENCES),
  );
});
