import { describe, expect, it } from "vitest";
import { followPersistedUi, setupStore } from "./store";

function savedRoot(ui: Record<string, unknown>) {
  return JSON.stringify({ ui: JSON.stringify(ui) });
}

function storageEvent(key: string, newValue: string | null) {
  window.dispatchEvent(new StorageEvent("storage", { key, newValue }));
}

describe("followPersistedUi", () => {
  it("takes tool choices saved by another project window, so they are not overwritten later", () => {
    const store = setupStore({});
    const stop = followPersistedUi(store.dispatch);

    storageEvent(
      "persist:root",
      savedRoot({
        toolSettings: { builtin_run_terminal_command: "disabled" },
        toolGroupSettings: { "Built-In": "include" },
      }),
    );

    expect(store.getState().ui.toolSettings).toEqual({
      builtin_run_terminal_command: "disabled",
    });
    expect(store.getState().ui.toolGroupSettings).toEqual({
      "Built-In": "include",
    });
    stop();
  });

  it("ignores other keys, missing ui and fields that are not saved", () => {
    const store = setupStore({});
    const stop = followPersistedUi(store.dispatch);
    const before = store.getState().ui;

    storageEvent("other", savedRoot({ toolSettings: { x: "disabled" } }));
    storageEvent("persist:root", null);
    storageEvent("persist:root", JSON.stringify({ session: "{}" }));
    storageEvent(
      "persist:root",
      savedRoot({ isExploreDialogOpen: !before.isExploreDialogOpen }),
    );

    expect(store.getState().ui).toBe(before);
    stop();
  });

  it("keeps the state object when the saved choices are already applied", () => {
    const store = setupStore({});
    const stop = followPersistedUi(store.dispatch);
    const before = store.getState().ui;

    storageEvent(
      "persist:root",
      savedRoot({ toolSettings: before.toolSettings }),
    );

    expect(store.getState().ui).toBe(before);
    stop();
  });
});
