import { describe, expect, it } from "vitest";
import { handleSessionChange, reorderTabs, tabsSlice } from "./tabsSlice";

describe("tabsSlice", () => {
  it("preserves draft tabs when activating a previously opened session", () => {
    const initial = {
      tabs: [
        {
          id: "current",
          title: "Current",
          isActive: true,
          sessionId: "session-a",
        },
        { id: "draft", title: "Draft chat", isActive: false },
        {
          id: "target",
          title: "Target",
          isActive: false,
          sessionId: "session-b",
        },
      ],
    };

    const next = tabsSlice.reducer(
      initial,
      handleSessionChange({
        currentSessionId: "session-b",
        currentSessionTitle: "Loaded session",
      }),
    );

    expect(next.tabs.map((tab) => tab.id)).toEqual([
      "current",
      "draft",
      "target",
    ]);
    expect(next.tabs.find((tab) => tab.id === "target")).toMatchObject({
      isActive: true,
      title: "Loaded session",
    });
    expect(next.tabs.find((tab) => tab.id === "draft")).toBeDefined();
  });

  it("keeps a custom tab title when the session title changes", () => {
    const next = tabsSlice.reducer(
      {
        tabs: [
          {
            id: "custom",
            title: "My renamed chat",
            isActive: true,
            sessionId: "session-a",
            isCustomTitle: true,
          },
        ],
      },
      handleSessionChange({
        currentSessionId: "session-a",
        currentSessionTitle: "Generated title",
      }),
    );

    expect(next.tabs[0].title).toBe("My renamed chat");
  });

  it("reorders tabs without changing the active tab", () => {
    const next = tabsSlice.reducer(
      {
        tabs: [
          { id: "a", title: "A", isActive: false },
          { id: "b", title: "B", isActive: true },
          { id: "c", title: "C", isActive: false },
        ],
      },
      reorderTabs({ sourceId: "c", targetId: "a" }),
    );

    expect(next.tabs.map((tab) => tab.id)).toEqual(["c", "a", "b"]);
    expect(next.tabs.find((tab) => tab.isActive)?.id).toBe("b");
  });
});
