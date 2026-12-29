import { Session } from "@continuedev/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../../context/MockIdeMessenger";
import { createMockStore, getEmptyRootState } from "../../util/test/mockStore";
import {
  INITIAL_SESSION_STATE,
  newSession,
  sessionSlice,
} from "../slices/sessionSlice";
import {
  forkSession,
  getSession,
  loadSession,
  persistSession,
  resolveSessionForWorkspace,
  saveCurrentSession,
} from "./session";

function makeSession(workspaceDirectory: string): Session {
  return {
    sessionId: "session-a",
    title: "Skill review",
    workspaceDirectory,
    history: [
      {
        message: { role: "user", content: "review the skill file" },
        contextItems: [],
      },
      {
        message: { role: "assistant", content: "done" },
        contextItems: [],
      },
    ] as Session["history"],
  };
}

describe("resolveSessionForWorkspace", () => {
  afterEach(() => {
    (window as any).workspacePaths = undefined;
  });

  it("keeps a foreign-workspace session out: silently on restore, with a notice on explicit open", () => {
    (window as any).workspacePaths = ["file:///home/belal/Deutsch/vokable"];
    const restored: any[] = [];
    expect(
      resolveSessionForWorkspace(
        (action) => restored.push(action),
        makeSession("file:///home/belal/workspace/continue"),
        false,
      ),
    ).toBeNull();
    expect(restored.map((a) => a.type)).toEqual(["session/newSession"]);
    const actions: any[] = [];
    const resolved = resolveSessionForWorkspace(
      (action) => actions.push(action),
      makeSession("file:///home/belal/workspace/continue"),
      true,
    );
    expect(resolved).toBeNull();
    expect(actions.map((a) => a.type)).toEqual([
      "session/newSession",
      "session/setWorkspaceSwitchNotice",
    ]);
    expect(actions[1].payload).toEqual({
      fromWorkspace: "/home/belal/workspace/continue",
      toWorkspace: "/home/belal/Deutsch/vokable",
      preservedSessionId: "session-a",
    });
  });

  it("loads a session from the current workspace untouched", () => {
    (window as any).workspacePaths = ["file:///home/belal/workspace/continue"];
    const actions: any[] = [];
    const session = makeSession("/home/belal/workspace/continue");
    const resolved = resolveSessionForWorkspace(
      (action) => actions.push(action),
      session,
      false,
    );
    expect(resolved).toBe(session);
    expect(actions).toEqual([]);
  });

  it("adopts a legacy session only on explicit open", () => {
    (window as any).workspacePaths = ["file:///home/belal/workspace/continue"];
    const legacy = makeSession("");
    const adopted = resolveSessionForWorkspace(() => {}, legacy, true);
    expect(adopted?.workspaceDirectory).toBe("/home/belal/workspace/continue");
    const actions: any[] = [];
    const automatic = resolveSessionForWorkspace(
      (action) => actions.push(action),
      legacy,
      false,
    );
    expect(automatic).toBeNull();
    expect(actions.map((a) => a.type)).toEqual(["session/newSession"]);
  });
});

describe("session workspace ownership in the slice", () => {
  afterEach(() => {
    (window as any).workspacePaths = undefined;
  });

  it("stamps a brand-new session with the open workspace", () => {
    (window as any).workspacePaths = ["file:///home/belal/Deutsch/vokable"];
    const next = sessionSlice.reducer(INITIAL_SESSION_STATE, newSession());
    expect(next.workspaceDirectory).toBe("file:///home/belal/Deutsch/vokable");
    expect(next.history).toEqual([]);
  });

  it("keeps the recorded workspace when loading a session", () => {
    (window as any).workspacePaths = ["file:///home/belal/Deutsch/vokable"];
    const next = sessionSlice.reducer(
      INITIAL_SESSION_STATE,
      newSession(makeSession("file:///home/belal/workspace/continue")),
    );
    expect(next.workspaceDirectory).toBe(
      "file:///home/belal/workspace/continue",
    );
  });
});

describe("startup restore after a workspace change", () => {
  afterEach(() => {
    (window as any).workspacePaths = undefined;
  });

  async function restore(ownSessionId?: string) {
    (window as any).workspacePaths = [
      "file:///home/belal/Deutsch/test_benchmark",
    ];
    const root = getEmptyRootState();
    const dispatch = vi.fn();
    const ideMessenger = new MockIdeMessenger();
    const foreign = makeSession("file:///home/belal/workspace/continue");
    const own = {
      ...makeSession("/home/belal/Deutsch/test_benchmark/"),
      sessionId: "session-own",
      title: "Rename images",
    };
    ideMessenger.responseHandlers["history/load"] = async ({ id }) =>
      id === own.sessionId ? own : foreign;
    ideMessenger.responses["history/list"] = [
      {
        sessionId: "session-other",
        title: "Other",
        dateCreated: "2",
        workspaceDirectory: "file:///home/belal/elsewhere",
      },
      ...(ownSessionId
        ? [
            {
              sessionId: ownSessionId,
              title: own.title,
              dateCreated: "1",
              workspaceDirectory: "file:///home/belal/Deutsch/test_benchmark",
            },
          ]
        : []),
    ];
    await loadSession({
      sessionId: foreign.sessionId,
      saveCurrentSession: false,
      restoreIfIdle: root.session.id,
    })(dispatch, () => root, { ideMessenger }).unwrap();
    return dispatch.mock.calls.map(([action]) => action);
  }

  it("opens the workspace's own latest session without a notice", async () => {
    const actions = await restore("session-own");
    const loaded = actions.filter((action) => newSession.match(action));
    expect(loaded).toHaveLength(1);
    expect(loaded[0].payload?.sessionId).toBe("session-own");
    expect(
      actions.some((a) => a.type === "session/setWorkspaceSwitchNotice"),
    ).toBe(false);
  });

  it("starts a blank chat without a notice when the workspace has no session", async () => {
    const actions = await restore();
    const loaded = actions.filter((action) => newSession.match(action));
    expect(loaded).toHaveLength(1);
    expect(loaded[0].payload).toBeUndefined();
    expect(
      actions.some((a) => a.type === "session/setWorkspaceSwitchNotice"),
    ).toBe(false);
  });
});

it.each(["idle", "sent", "switched", "draft"])(
  "handles a late startup restore when the session is %s",
  async (state) => {
    const root = getEmptyRootState();
    const sessionId = root.session.id;
    const dispatch = vi.fn();
    const ideMessenger = new MockIdeMessenger();
    ideMessenger.responses["history/load"] = {
      sessionId,
      history: [],
      title: "Restored",
      workspaceDirectory: "",
    };
    const pending = loadSession({
      sessionId,
      saveCurrentSession: false,
      restoreIfIdle: sessionId,
    })(dispatch, () => root, { ideMessenger });
    if (state === "sent") root.session.isStreaming = true;
    if (state === "switched") root.session.id = "other";
    if (state === "draft") {
      root.session.composerDraft = {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "hi" }] },
        ],
      };
    }
    await pending.unwrap();
    expect(
      dispatch.mock.calls.some(([action]) => newSession.match(action)),
    ).toBe(state === "idle");
  },
);

describe("learning from finished chats", () => {
  it.each([
    [true, true, true],
    [true, false, false],
    [false, true, false],
  ])(
    "new chat %s with memory %s requests learning: %s",
    async (openNewSession, memoryEnabled, expected) => {
      const state = getEmptyRootState();
      state.session.history = makeSession("")
        .history as typeof state.session.history;
      state.session.title = "Skill review";
      state.session.streamAborter = { abort: vi.fn() } as any;
      state.ui.memoryEnabled = memoryEnabled;
      const store = createMockStore(state);
      const request = vi.spyOn(store.mockIdeMessenger, "request");
      await store
        .dispatch(
          saveCurrentSession({ openNewSession, generateTitle: false }) as any,
        )
        .unwrap();
      const names = request.mock.calls.map(([name]) => name);
      expect(names).toContain("history/save");
      expect(names.includes("memory/learn")).toBe(expected);
      if (expected)
        expect(names.indexOf("memory/learn")).toBeGreaterThan(
          names.indexOf("history/save"),
        );
    },
  );
});

describe("forking a chat", () => {
  it.each([false, true])(
    "saves a copy and opens it, source is the open chat: %s",
    async (isOpen) => {
      const source = {
        ...makeSession(""),
        mode: "agent" as const,
        usage: { totalCost: 1 } as unknown as Session["usage"],
      };
      const state = getEmptyRootState();
      state.session.streamAborter = { abort: vi.fn() } as any;
      if (isOpen) {
        state.session.id = source.sessionId;
        state.session.title = source.title;
        state.session.history = [
          ...source.history,
          { message: { role: "user", content: "unsaved" }, contextItems: [] },
        ] as typeof state.session.history;
      }
      const store = createMockStore(state);
      const saved = new Map<string, Session>([[source.sessionId, source]]);
      store.mockIdeMessenger.responseHandlers["history/save"] = async (
        session,
      ) => void saved.set(session.sessionId, session);
      store.mockIdeMessenger.responseHandlers["history/load"] = async ({
        id,
      }) => saved.get(id)!;

      await store.dispatch(forkSession(source.sessionId) as any).unwrap();

      const fork = [...saved.values()].find((s) => s.title.endsWith("(fork)"))!;
      expect(fork.sessionId).not.toBe(source.sessionId);
      expect(fork.title).toBe("Skill review (fork)");
      expect(fork.mode).toBe(isOpen ? state.session.mode : "agent");
      expect(fork.usage).toBeUndefined();
      expect(fork.history).toHaveLength(isOpen ? 3 : 2);
      expect(saved.get(source.sessionId)?.title).toBe("Skill review");
      const opened = store
        .getActions()
        .filter((action: any) => newSession.match(action))
        .at(-1) as any;
      expect(opened.payload.sessionId).toBe(fork.sessionId);
    },
  );
});

describe("large session IPC chunking", () => {
  it("saves a >8MB session in chunks and reloads it whole", async () => {
    const big = makeSession("/home/belal/workspace/continue");
    big.history = [
      {
        message: { role: "user", content: "x".repeat(9_000_000) },
        contextItems: [],
      },
    ] as Session["history"];
    const chunks: any[] = [];
    const loadRequests: any[] = [];
    const inlineLoads: any[] = [];
    const serialized = JSON.stringify(big);
    const messenger: any = {
      request: async (type: string, data: any) => {
        if (type === "history/saveChunk") {
          chunks.push(data);
          return { status: "success", content: undefined };
        }
        if (type === "history/load") {
          inlineLoads.push(data);
          return {
            status: "error",
            error:
              "Result exceeds the 8388608-byte IPC limit. Use smaller batches",
          };
        }
        if (type === "history/loadChunk") {
          loadRequests.push(data);
          const size = 1_000_000;
          const count = Math.ceil(serialized.length / size);
          return {
            status: "success",
            content: {
              index: data.index,
              count,
              total: serialized.length,
              data: serialized.slice(
                data.index * size,
                (data.index + 1) * size,
              ),
            },
          };
        }
        throw new Error(`unexpected ${type}`);
      },
    };
    await persistSession(messenger, big);
    expect(chunks.length).toBeGreaterThan(8);
    for (const chunk of chunks) {
      expect(JSON.stringify(chunk).length).toBeLessThan(2_000_000);
      expect(chunk.sessionId).toBe(big.sessionId);
    }
    expect(chunks.map((c) => c.data).join("")).toBe(serialized);
    expect(new Set(chunks.map((c) => c.transferId)).size).toBe(1);
    expect(chunks[0].transferId).toBeTruthy();
    const loaded = await getSession(messenger, big.sessionId);
    expect(inlineLoads).toEqual([]);
    expect(loadRequests.length).toBe(chunks.length);
    expect(new Set(loadRequests.map((r) => r.transferId)).size).toBe(1);
    expect(loadRequests[0].transferId).not.toBe(chunks[0].transferId);
    expect(loaded.history[0].message.content).toHaveLength(9_000_000);
  });
});
