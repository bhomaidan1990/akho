import * as fs from "node:fs";
import { v4 as uuidv4 } from "uuid";

import { Session } from "..";
import { NEW_SESSION_TITLE } from "@continuedev/shared/util/constants";
import historyManager from "./history";
import { getSessionFilePath } from "./paths";

const sessionId = uuidv4();
const testSession: Session = {
  history: [],
  title: `${sessionId} title`,
  workspaceDirectory: "workspaceDir",
  sessionId: sessionId,
};

describe("No sessions have been created", () => {
  const testSessionId = "invalid";
  const testSessionPath = getSessionFilePath(testSessionId);

  test("Listing all sessions returns empty list", () => {
    const sessions = historyManager.list({});
    expect(sessions).toEqual([]);
  });

  test("Deleting session throws error", () => {
    expect(() => {
      historyManager.delete(testSessionId);
    }).toThrow(`Session file ${testSessionPath} does not exist`);
  });

  test("Loading session returns default session", () => {
    const session = historyManager.load(testSessionId);
    expect(session).toEqual({
      history: [],
      title: NEW_SESSION_TITLE,
      workspaceDirectory: "",
      sessionId: testSessionId,
    });
    expect(historyManager.list({})).toEqual([]);
    expect(fs.existsSync(testSessionPath)).toBe(false);
  });
});

test("a damaged session file is reported, not opened as an empty chat", () => {
  const file = getSessionFilePath("damaged");
  fs.writeFileSync(file, '{"history": [');
  try {
    expect(() => historyManager.load("damaged")).toThrow(
      "could not be read and was left unchanged",
    );
    expect(fs.readFileSync(file, "utf8")).toBe('{"history": [');
  } finally {
    fs.unlinkSync(file);
  }
});

describe("Full session lifecycle", () => {
  test("Creating and listing a session", () => {
    // save and list
    historyManager.save(testSession);
    const sessions = historyManager.list({});
    const sessionExists = sessions.some(
      (session) => session?.sessionId === testSession.sessionId,
    );
    expect(sessionExists).toBe(true);
  });

  test("Loading session by ID returns correct object", () => {
    const retrievedSession = historyManager.load(testSession.sessionId);
    expect(retrievedSession).toEqual(testSession);
  });

  test("Persists unsent composer content and attached context", () => {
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
    const sessionWithDraft: Session = {
      ...testSession,
      composerState,
    };

    historyManager.save(sessionWithDraft);

    expect(historyManager.load(testSession.sessionId).composerState).toEqual(
      composerState,
    );
  });

  test("Saving session with new title updates session", () => {
    const modifiedSession = { ...testSession };
    modifiedSession.title = `Edited: ${testSession.title}`;
    historyManager.save(modifiedSession);
    const session = historyManager.load(testSession.sessionId);

    expect(session.title).toBe(modifiedSession.title);
  });

  test("Persists structured plan data", () => {
    const plan = {
      id: "plan-history-test",
      title: "Test plan",
      objective: "Verify plan persistence",
      summary: "Plan metadata survives a session save/load round trip.",
      tasks: [
        {
          id: "task-history-test",
          title: "Test persistence",
          description: "Save and reload the structured plan.",
          files: ["backend/util/history.ts"],
          status: "pending" as const,
        },
      ],
      risks: [],
      testStrategy: ["Run the core history tests"],
      status: "draft" as const,
      createdAt: 123,
      updatedAt: 123,
    };
    historyManager.save({ ...testSession, plan });
    expect(historyManager.load(testSession.sessionId).plan).toEqual(plan);
  });

  test("marker never persists and legacy marker is cleaned on load", () => {
    const dirty: Session = {
      ...testSession,
      history: [
        {
          message: {
            role: "assistant",
            content: "Done.[TOOL_CALLS]tool] banana",
            toolCalls: [
              {
                id: "call-1",
                type: "function",
                function: { name: "ls", arguments: "{}" },
              },
            ],
          } as Session["history"][number]["message"],
          contextItems: [],
          reasoning: {
            text: "Thinking.[TOOL_CALLS]tool]",
            active: false,
            startAt: 1,
          },
        },
        {
          message: { role: "user", content: "Why [TOOL_CALLS]tool]?" },
          contextItems: [],
        },
      ],
    };
    historyManager.save(dirty);
    const raw = fs.readFileSync(
      getSessionFilePath(testSession.sessionId),
      "utf8",
    );
    expect(raw).not.toContain("Done.[TOOL_CALLS]");
    expect(raw).toContain("call-1");
    const loaded = historyManager.load(testSession.sessionId);
    expect(JSON.stringify(loaded.history[0])).not.toContain("[TOOL_CALLS]");
    expect(JSON.stringify(loaded.history[1])).toContain("[TOOL_CALLS]");

    const legacy = JSON.parse(raw);
    legacy.history[0].message.content = "Old.[TOOL_CALLS]tool] text";
    fs.writeFileSync(
      getSessionFilePath(testSession.sessionId),
      JSON.stringify(legacy),
    );
    expect(
      JSON.stringify(historyManager.load(testSession.sessionId).history[0]),
    ).not.toContain("[TOOL_CALLS]");
  });

  test("Deleting session", () => {
    historyManager.delete(testSession.sessionId);
    const sessions = historyManager.list({});
    const sessionWasDeleted = sessions.every(
      (session) => session?.sessionId !== testSession.sessionId,
    );
    expect(sessionWasDeleted).toEqual(true);
  });
});

describe("Workspace directory filtering", () => {
  beforeAll(() => {
    historyManager.clearAll();
    historyManager.save({
      history: [],
      title: "Project A session 1",
      workspaceDirectory: "/home/user/project-a",
      sessionId: "ws-a-1",
    });
    historyManager.save({
      history: [],
      title: "Project B session 1",
      workspaceDirectory: "/home/user/project-b",
      sessionId: "ws-b-1",
    });
    historyManager.save({
      history: [],
      title: "Project A session 2",
      workspaceDirectory: "/home/user/project-a",
      sessionId: "ws-a-2",
    });
    historyManager.save({
      history: [],
      title: "No workspace",
      workspaceDirectory: "",
      sessionId: "ws-none",
    });
  });

  afterAll(() => {
    historyManager.clearAll();
  });

  test("Filter sessions by workspace directory", () => {
    const sessions = historyManager.list({
      workspaceDirectory: "/home/user/project-a",
    });
    expect(sessions.length).toBe(2);
    expect(
      sessions.every((s) => s.workspaceDirectory === "/home/user/project-a"),
    ).toBe(true);
  });

  test("Omitting workspace returns all sessions", () => {
    const sessions = historyManager.list({});
    expect(sessions.length).toBe(4);
  });

  test("Workspace filter is case-insensitive", () => {
    const sessions = historyManager.list({
      workspaceDirectory: "/HOME/USER/PROJECT-A",
    });
    expect(sessions.length).toBe(2);
  });

  test("Non-matching workspace returns empty list", () => {
    const sessions = historyManager.list({
      workspaceDirectory: "/home/user/nonexistent",
    });
    expect(sessions.length).toBe(0);
  });

  test("Workspace filter works with limit", () => {
    const sessions = historyManager.list({
      workspaceDirectory: "/home/user/project-a",
      limit: 1,
    });
    expect(sessions.length).toBe(1);
  });

  test("Workspace filter works with limit and offset", () => {
    const sessions = historyManager.list({
      workspaceDirectory: "/home/user/project-a",
      limit: 1,
      offset: 1,
    });
    expect(sessions.length).toBe(1);
    expect(sessions[0].sessionId).toBe("ws-a-1");
  });
});

describe("Many sessions created", () => {
  test("Create 100 sessions and list all", () => {
    for (let i = 0; i < 100; i++) {
      historyManager.save({
        history: [],
        title: `${i}`,
        workspaceDirectory: "workspaceDir",
        sessionId: `${i}`,
      });
    }
    const sessions = historyManager.list({});
    expect(sessions.length).toBe(100);
  });

  test("List 10 sessions, offest by 10", () => {
    const limit = 10;
    const offset = 10;

    const sessions = historyManager.list({ offset: offset, limit: limit });
    // Sessions are now reversed, so newest (99) comes first
    const sessionIds = Array.from({ length: limit }, (_, i) =>
      (99 - offset - i).toString(),
    );
    const isSessionIdInList = (sessionId: string) =>
      sessions.some((session) => session.sessionId === sessionId);
    expect(sessionIds.every(isSessionIdInList)).toBe(true);
  });

  test("List 25 sessions, with no offset", () => {
    const limit = 25;

    const sessions = historyManager.list({ limit: limit });
    // Sessions are now reversed, so newest (99) comes first
    const sessionIds = Array.from({ length: limit }, (_, i) =>
      (99 - i).toString(),
    );

    const isSessionIdInList = (sessionId: string) =>
      sessions.some((session) => session.sessionId === sessionId);
    expect(sessionIds.every(isSessionIdInList)).toBe(true);
  });

  test("List sessions offset by 75", () => {
    const offset = 75;

    const sessions = historyManager.list({ offset: offset });
    const sessionIds = Array.from(
      { length: sessions.length - offset },
      (_, i) => (i + offset).toString(),
    );

    const isSessionIdInList = (sessionId: string) =>
      sessions.some((session) => session.sessionId === sessionId);
    expect(sessionIds.every(isSessionIdInList)).toBe(true);
  });

  test("Delete all sessions", () => {
    let sessions = historyManager.list({});

    for (let session of sessions) {
      historyManager.delete(session.sessionId);
    }
    sessions = historyManager.list({});
    expect(sessions.length).toBe(0);
  });
});

describe("Session workspace ownership", () => {
  beforeAll(() => {
    historyManager.clearAll();
  });

  afterAll(() => {
    historyManager.clearAll();
  });

  test("A save from another workspace does not reattribute the session", () => {
    historyManager.save({
      history: [],
      title: "Continue repo session",
      workspaceDirectory: "file:///home/user/continue",
      sessionId: "ws-owner-1",
    });
    // Simulates an old GUI restoring this session into a photo folder and
    // autosaving with that folder stamped on it.
    historyManager.save({
      history: [],
      title: "Continue repo session",
      workspaceDirectory: "file:///home/user/photos",
      sessionId: "ws-owner-1",
    });
    expect(historyManager.load("ws-owner-1").workspaceDirectory).toBe(
      "file:///home/user/continue",
    );
    const metadata = historyManager
      .list({})
      .find((s) => s.sessionId === "ws-owner-1");
    expect(metadata?.workspaceDirectory).toBe("file:///home/user/continue");
  });

  test("A legacy session with no recorded workspace can be adopted", () => {
    historyManager.save({
      history: [],
      title: "Legacy session",
      workspaceDirectory: "",
      sessionId: "ws-owner-2",
    });
    historyManager.save({
      history: [],
      title: "Legacy session",
      workspaceDirectory: "file:///home/user/continue",
      sessionId: "ws-owner-2",
    });
    expect(historyManager.load("ws-owner-2").workspaceDirectory).toBe(
      "file:///home/user/continue",
    );
  });
});
