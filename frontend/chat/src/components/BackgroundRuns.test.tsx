import { Session } from "@continuedev/shared";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../context/MockIdeMessenger";
import { getRunStatus, pinToSession } from "../redux/sessionScope";
import {
  newSession,
  setActive,
  setPlan,
  setQueuedFor,
} from "../redux/slices/sessionSlice";
import { RootState } from "../redux/store";
import { streamThunkWrapper } from "../redux/thunks/streamThunkWrapper";
import { renderWithProviders } from "../util/test/render";
import { BackgroundRuns } from "./BackgroundRuns";

const chat = (id: string, history: Session["history"] = []): Session => ({
  sessionId: id,
  title: `Chat ${id}`,
  workspaceDirectory: "",
  history,
  mode: "agent",
});
const asked = {
  message: { role: "user" as const, content: "Deploy" },
  contextItems: [],
};
const answered = {
  message: { role: "assistant" as const, content: "Deployed" },
  contextItems: [],
};
const approval = {
  message: { role: "assistant" as const, content: "" },
  contextItems: [],
  toolCallStates: [
    {
      toolCallId: "call",
      toolCall: {
        id: "call",
        type: "function" as const,
        function: { name: "run_terminal_command", arguments: "{}" },
      },
      status: "generated" as const,
      parsedArgs: {},
    },
  ],
};

async function setup(first: Session, run?: "running" | "waiting") {
  const messenger = new MockIdeMessenger();
  const request = vi.spyOn(messenger, "request");
  const { store } = await renderWithProviders(<BackgroundRuns />, {
    mockIdeMessenger: messenger,
  });
  const dispatch = store.dispatch as any;
  act(() => {
    dispatch(newSession(first));
    if (run) dispatch(setActive());
    if (run === "waiting") dispatch(setQueuedFor("local model"));
    dispatch(newSession(chat("b")));
  });
  const get = () => store.getState() as RootState;
  return { dispatch, get, request };
}

describe("list of other active chats", () => {
  it("is hidden while no other chat is active", async () => {
    await setup(chat("a"));
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("stops only the chosen run and keeps its chat", async () => {
    const { get } = await setup(chat("a", [asked, approval]), "running");
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Stop Chat a" }));
    });
    await waitFor(() => expect(screen.getByText("Done")).toBeVisible());
    expect(get().backgroundSessions.a.isStreaming).toBe(false);
    expect(get().session.id).toBe("b");
    expect(screen.queryByRole("button", { name: "Stop Chat a" })).toBeNull();
  });

  it("cancels and saves an approval that is stopped while hidden", async () => {
    const { get, request } = await setup(chat("a", [asked, approval]));
    expect(screen.getByText("Needs approval")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Stop Chat a" }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        "history/save",
        expect.objectContaining({ sessionId: "a" }),
      ),
    );
    expect(
      get().backgroundSessions.a.history[1].toolCallStates?.[0].status,
    ).toBe("canceled");
  });

  it("names a chat without a title after its first message", async () => {
    await setup({ ...chat("a", [asked]), title: "New Session" }, "running");
    expect(screen.getByText("Deploy")).toBeVisible();
  });

  it("opens a waiting chat without stopping it", async () => {
    const { get } = await setup(chat("a", [asked]), "waiting");
    fireEvent.click(
      screen.getByRole("button", {
        name: "Open Chat a, Waiting for the local model",
      }),
    );
    await waitFor(() => expect(get().session.id).toBe("a"));
    expect(get().session.isStreaming).toBe(true);
    expect(get().session.streamAborter.signal.aborted).toBe(false);
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("returns the unanswered message of a stopped run to its composer", async () => {
    const editorState = {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Deploy" }] },
      ],
    };
    const { dispatch, get } = await setup(
      chat("a", [asked, answered, { ...asked, editorState }]),
      "waiting",
    );
    fireEvent.click(screen.getByRole("button", { name: "Stop Chat a" }));
    await waitFor(() => expect(screen.getByText("Done")).toBeVisible());
    act(() => {
      dispatch(newSession(chat("a")));
    });
    expect(get().session.mainEditorContentTrigger).toEqual(editorState);
  });

  it("marks a failed hidden run as blocked without a dialog", async () => {
    const { dispatch, get } = await setup(chat("a", [asked]), "running");
    await act(async () => {
      await dispatch(
        pinToSession(
          streamThunkWrapper(async () => {
            throw new Error("model failed to load");
          }) as any,
          "a",
        ),
      );
    });
    expect(screen.getByText("Blocked")).toHaveAttribute(
      "title",
      expect.stringContaining("model failed to load"),
    );
    expect(get().ui.showDialog).toBe(false);
    expect(get().session.userNotice).toBeUndefined();
  });

  it("reports plan tasks that wait for the user", async () => {
    const { dispatch, get } = await setup(chat("a", [asked]));
    const plan = (task: object) => {
      dispatch(setPlan({ tasks: [task] } as any));
      return getRunStatus(get().session);
    };
    act(() => {
      expect(plan({ status: "blocked" })).toBe("blocked");
      expect(
        plan({ status: "in_progress", checkResult: { review: { diff: "" } } }),
      ).toBe("review");
      expect(plan({ status: "completed" })).toBe("done");
    });
  });
});

describe("task tabs", () => {
  async function setupTabs() {
    const onShowCurrent = vi.fn();
    const { store } = await renderWithProviders(
      <BackgroundRuns onShowCurrent={onShowCurrent} />,
    );
    const dispatch = store.dispatch as any;
    act(() => {
      dispatch(newSession(chat("a", [asked])));
      dispatch(setActive());
    });
    act(() => {
      dispatch(newSession(chat("b", [asked, approval])));
    });
    const titles = () =>
      screen
        .getAllByRole("button", { name: /^(Show|Open) / })
        .map((tab) => tab.textContent);
    return {
      get: () => store.getState() as RootState,
      onShowCurrent,
      titles,
      store,
    };
  }

  it("keeps one tab per task in place while switching", async () => {
    const { get, onShowCurrent, titles } = await setupTabs();
    const before = titles();
    expect(before).toEqual(["Chat a", "Chat b"]); // status dot only, no badge text
    fireEvent.click(
      screen.getByRole("button", { name: "Show Chat b, Needs approval" }),
    );
    expect(onShowCurrent).toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "Open Chat a, Running" }),
    );
    await waitFor(() => expect(get().session.id).toBe("a"));
    expect(titles()).toEqual(before);
  });

  it("closes a background task tab, stopping it first", async () => {
    const { get, store } = await setupTabs();
    expect(screen.getByRole("button", { name: "Close Chat a" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Close Chat a" }));
    expect(get().ui.showDialog).toBe(true);
    await renderWithProviders(<>{get().ui.dialogMessage}</>, { store });
    fireEvent.click(screen.getByRole("button", { name: "Stop and close" }));
    await waitFor(() => expect(get().backgroundSessions.a).toBeUndefined());
    expect(get().session.id).toBe("b");
    expect(
      screen.queryByRole("button", { name: "Open Chat a, Running" }),
    ).toBeNull();
  });

  it("closes the shown task tab and shows the other open task", async () => {
    const { get } = await setupTabs();
    fireEvent.click(screen.getByRole("button", { name: "Close Chat b" }));
    await waitFor(() => expect(get().session.id).toBe("a"));
    expect(get().backgroundSessions.b).toBeUndefined();
  });
});

import { shortTabTitle } from "./BackgroundRuns";
describe("shortTabTitle", () => {
  it("extracts task title from JSON prompt", () => {
    expect(
      shortTabTitle(
        '{"tasks":[{"title":"Add hello file","prompt":"Create hello.txt"}]}',
      ),
    ).toBe("Add hello file");
  });
  it("caps long prompt to 4 words and 24 chars, no JSON", () => {
    const t = shortTabTitle(
      "Delegate a write task to create hello.txt containing hello phase b please now",
    );
    expect(t.length).toBeLessThanOrEqual(24);
    expect(t).not.toContain("{");
  });
  it("empty falls back", () => {
    expect(shortTabTitle("")).toBe("New chat");
    expect(shortTabTitle(undefined)).toBe("New chat");
  });
});

import { setAllSessionMetadata } from "../redux/slices/sessionSlice";
describe("interrupted grouping", () => {
  it("groups interrupted at right, Resume only in menu, short titles", async () => {
    const onShowCurrent = vi.fn();
    const { store } = await renderWithProviders(
      <BackgroundRuns onShowCurrent={onShowCurrent} />,
    );
    const dispatch = store.dispatch as any;
    act(() => {
      dispatch(newSession(chat("a", [asked])));
      dispatch(
        setAllSessionMetadata([
          {
            sessionId: "x",
            title: '{"tasks":[{"title":"Add hello file"}]}',
            running: true,
            dateCreated: "1",
            workspaceDirectory: "",
          },
          {
            sessionId: "y",
            title: "Delegate a write task to create notes",
            running: true,
            dateCreated: "2",
            workspaceDirectory: "",
          },
        ]),
      );
    });
    expect(screen.getByTestId("interrupted-group").textContent).toContain(
      "2 interrupted",
    );
    expect(screen.queryByText("Resume")).toBeNull();
    expect(screen.queryByText(/tasks/)).toBeNull();
    fireEvent.click(screen.getByTestId("interrupted-group"));
    expect(screen.getByText("Add hello file")).toBeTruthy();
    expect(screen.getAllByText("Resume")).toHaveLength(2);
  });
});
