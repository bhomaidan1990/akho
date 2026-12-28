export interface EditorPreferences {
  fontSize: number;
  wordWrap: "off" | "on";
  minimap: boolean;
  tabSize: 2 | 4;
}

export const DEFAULT_EDITOR_PREFERENCES: EditorPreferences = {
  fontSize: 13,
  wordWrap: "off",
  minimap: false,
  tabSize: 2,
};

type PreferenceStorage = Pick<Storage, "getItem" | "setItem">;
const STORAGE_KEY = "continue.editor.preferences.v1";

export function readEditorPreferences(storage: PreferenceStorage) {
  try {
    const value = JSON.parse(storage.getItem(STORAGE_KEY) ?? "null");
    if (!value || typeof value !== "object") {
      return { ...DEFAULT_EDITOR_PREFERENCES };
    }
    return {
      fontSize:
        Number.isInteger(value.fontSize) &&
        value.fontSize >= 11 &&
        value.fontSize <= 22
          ? value.fontSize
          : DEFAULT_EDITOR_PREFERENCES.fontSize,
      wordWrap: value.wordWrap === "on" ? "on" : "off",
      minimap:
        typeof value.minimap === "boolean"
          ? value.minimap
          : DEFAULT_EDITOR_PREFERENCES.minimap,
      tabSize: value.tabSize === 4 ? 4 : 2,
    } satisfies EditorPreferences;
  } catch {
    return { ...DEFAULT_EDITOR_PREFERENCES };
  }
}

export function writeEditorPreferences(
  storage: PreferenceStorage,
  preferences: EditorPreferences,
) {
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(preferences));
  } catch {
    // The editor remains usable when browser storage is unavailable or full.
  }
}
