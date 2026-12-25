import { describe, expect, it } from "vitest";
import {
  INITIAL_SESSION_STATE,
  newSession,
  sessionSlice,
} from "./sessionSlice";

describe("sessionSlice newSession", () => {
  it("clears transient composer and edit state and starts a new chat in Agent mode", () => {
    const initial = {
      ...INITIAL_SESSION_STATE,
      mode: "plan" as const,
      isInEdit: true,
      mainEditorContentTrigger: {
        type: "doc",
        content: [{ type: "paragraph" }],
      },
      newestToolbarPreviewForInput: { input: "preview" },
      compactionLoading: { 1: true },
    };

    const next = sessionSlice.reducer(initial, newSession());

    expect(next.mode).toBe("agent");
    expect(next.isInEdit).toBe(false);
    expect(next.mainEditorContentTrigger).toEqual({
      type: "doc",
      content: [{ type: "paragraph" }],
    });
    expect(next.newestToolbarPreviewForInput).toEqual({});
    expect(next.compactionLoading).toEqual({});
  });

  it("keeps pending editor diffs isolated by session when switching tabs", () => {
    const pendingApplyState = {
      streamId: "stream-session-a",
      filepath: "/workspace/src/a.ts",
      status: "done" as const,
    };
    const sessionA = {
      ...INITIAL_SESSION_STATE,
      id: "session-a",
      codeBlockApplyStates: {
        states: [pendingApplyState],
        curIndex: 1,
      },
      applyStatesBySession: {},
    };

    const sessionB = sessionSlice.reducer(
      sessionA,
      newSession({
        sessionId: "session-b",
        title: "Session B",
        workspaceDirectory: "/workspace",
        history: [],
      }),
    );

    expect(sessionB.codeBlockApplyStates.states).toEqual([]);
    expect(sessionB.applyStatesBySession["session-a"]).toEqual([
      pendingApplyState,
    ]);

    const restoredSessionA = sessionSlice.reducer(
      sessionB,
      newSession({
        sessionId: "session-a",
        title: "Session A",
        workspaceDirectory: "/workspace",
        history: [],
      }),
    );

    expect(restoredSessionA.codeBlockApplyStates.states).toEqual([
      pendingApplyState,
    ]);
    expect(restoredSessionA.codeBlockApplyStates.curIndex).toBe(0);
  });

  it("restores the unsent composer draft when loading a session", () => {
    const composerState = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Inspect this file " },
            {
              type: "mention",
              attrs: {
                id: "/workspace/src/main.ts",
                label: "main.ts",
                itemType: "file",
              },
            },
          ],
        },
      ],
    };

    const next = sessionSlice.reducer(
      INITIAL_SESSION_STATE,
      newSession({
        sessionId: "session-with-draft",
        title: "Draft session",
        workspaceDirectory: "/workspace",
        history: [],
        composerState,
      }),
    );

    expect(next.composerDraft).toEqual(composerState);
    expect(next.mainEditorContentTrigger).toEqual(composerState);
  });

  it("restores the saved mode when loading a session", () => {
    const next = sessionSlice.reducer(
      { ...INITIAL_SESSION_STATE, mode: "agent" as const },
      newSession({
        sessionId: "session-plan",
        title: "Plan session",
        workspaceDirectory: "/workspace",
        history: [],
        mode: "plan",
      }),
    );

    expect(next.mode).toBe("plan");
    expect(next.id).toBe("session-plan");
  });

  it("marks an unfinished chat as interrupted when it is restored at startup, not when it is reloaded while open", () => {
    const saved = {
      sessionId: "open-chat",
      title: "Open chat",
      workspaceDirectory: "/workspace",
      history: [
        {
          message: { role: "user" as const, content: "Deploy" },
          contextItems: [],
        },
      ],
      running: true,
    };
    const atStartup = { ...INITIAL_SESSION_STATE, id: "open-chat" };

    const restored = sessionSlice.reducer(atStartup, newSession(saved));
    expect(restored.interrupted).toBe(true);

    const reloaded = sessionSlice.reducer(
      { ...restored, interrupted: undefined },
      newSession(saved),
    );
    expect(reloaded.interrupted).toBeUndefined();
  });
});
