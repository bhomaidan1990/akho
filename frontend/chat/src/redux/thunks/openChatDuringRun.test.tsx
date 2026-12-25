import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { NEW_SESSION_TITLE } from "@continuedev/shared/util/constants";
import { describe, expect, it, vi } from "vitest";
import { HistoryTableRow } from "../../components/History/HistoryTableRow";
import { MockIdeMessenger } from "../../context/MockIdeMessenger";
import HistoryPage from "../../pages/history";
import { renderWithProviders } from "../../util/test/render";
import { pinToSession } from "../sessionScope";
import { updateConfig } from "../slices/configSlice";
import { setProfiles, setSelectedProfile } from "../slices/profilesSlice";
import {
  newSession,
  setActive,
  setCompactionLoading,
  setIsInEdit,
  streamUpdate,
  updateSessionMetadata,
  updateSessionTitle,
} from "../slices/sessionSlice";
import { exitEdit } from "./edit";
import {
  deleteSession,
  discardAllRuns,
  loadSession,
  saveCurrentSession,
} from "./session";

async function setup(run: "streaming" | "calling" | "generated" | "idle") {
  const mockIdeMessenger = new MockIdeMessenger();
  mockIdeMessenger.responseHandlers["history/load"] = async ({ id }) => ({
    sessionId: id,
    title: "Other",
    workspaceDirectory: "",
    history: [],
  });
  const { store } = await renderWithProviders(
    <>
      <table>
        <tbody>
          <HistoryTableRow
            index={0}
            sessionMetadata={{
              sessionId: "other",
              title: "Other",
              dateCreated: "1766361600000",
              workspaceDirectory: "",
            }}
          />
        </tbody>
      </table>
      <HistoryPage />
    </>,
    { mockIdeMessenger },
  );
  await act(async () => {
    store.dispatch(
      newSession({
        sessionId: "running",
        title: "Running",
        workspaceDirectory: "",
        history: [
          { message: { role: "user", content: "go" }, contextItems: [] },
          {
            message: { role: "assistant", content: "" },
            contextItems: [],
            toolCallStates:
              run === "calling" || run === "generated"
                ? [
                    {
                      toolCallId: "call",
                      status: run,
                      parsedArgs: {},
                      toolCall: {
                        id: "call",
                        type: "function",
                        function: { name: "ls", arguments: "{}" },
                      },
                    },
                  ]
                : [],
          },
        ],
      }),
    );
    if (run === "streaming") store.dispatch(setActive());
  });
  return { store, mockIdeMessenger };
}

const actions = {
  open: () => fireEvent.click(screen.getByTestId("history-row-0")),
  fork: async () => {
    fireEvent.mouseEnter(screen.getByTestId("history-row-0"));
    fireEvent.click(await screen.findByLabelText("Fork chat"));
  },
  "new chat": () => fireEvent.click(screen.getByTestId("history-new-chat")),
};

describe("opening another chat during a run", () => {
  it.each(
    (["streaming", "calling", "generated"] as const).flatMap((run) =>
      (Object.keys(actions) as (keyof typeof actions)[]).map(
        (name) => [run, name] as const,
      ),
    ),
  )("keeps a %s chat open on %s", async (run, name) => {
    const { store } = await setup(run);
    const { streamAborter } = store.getState().session;
    await actions[name]();
    await waitFor(() =>
      expect(store.getState().session.id).not.toBe("running"),
    );
    expect(streamAborter.signal.aborted).toBe(false);
    expect(store.getState().session.isStreaming).toBe(false);
    expect(store.getState().backgroundSessions.running).toMatchObject({
      isStreaming: run === "streaming",
    });
  });

  it("does not keep an idle chat", async () => {
    const { store } = await setup("idle");
    await act(async () => actions.open());
    await waitFor(() => expect(store.getState().session.id).toBe("other"));
    expect(store.getState().backgroundSessions).toEqual({});
  });

  it("returns to the running chat instead of its saved copy", async () => {
    const { store } = await setup("streaming");
    const { streamAborter } = store.getState().session;
    await act(async () => actions.open());
    await waitFor(() => expect(store.getState().session.id).toBe("other"));
    await act(async () => {
      await store.dispatch(
        loadSession({ sessionId: "running", saveCurrentSession: true }) as any,
      );
    });
    expect(store.getState().session).toMatchObject({
      id: "running",
      isStreaming: true,
      streamAborter,
    });
    expect(store.getState().backgroundSessions).toEqual({});
  });

  it.each(["running", "other"])(
    "stops a run when its chat is deleted while %s is on screen",
    async (shown) => {
      const { store } = await setup("streaming");
      const { streamAborter } = store.getState().session;
      if (shown === "other") {
        await act(async () => actions.open());
        await waitFor(() => expect(store.getState().session.id).toBe("other"));
      }
      await act(async () => {
        await store.dispatch(deleteSession("running") as any);
      });
      expect(streamAborter.signal.aborted).toBe(true);
      expect(store.getState().backgroundSessions).toEqual({});
      expect(store.getState().session.id).not.toBe("running");
    },
  );

  it("keeps a new name given to a running chat", async () => {
    const { store } = await setup("streaming");
    await act(async () => actions.open());
    await waitFor(() => expect(store.getState().session.id).toBe("other"));
    act(() => {
      store.dispatch(
        updateSessionMetadata({ sessionId: "running", title: "Renamed" }),
      );
    });
    expect(store.getState().backgroundSessions.running.title).toBe("Renamed");
    expect(store.getState().session.title).toBe("Other");
  });

  it("stops every run when the history is cleared", async () => {
    const { store } = await setup("streaming");
    const { streamAborter } = store.getState().session;
    await act(async () => actions.open());
    await waitFor(() => expect(store.getState().session.id).toBe("other"));
    await act(async () => {
      await store.dispatch(discardAllRuns() as any);
    });
    expect(streamAborter.signal.aborted).toBe(true);
    expect(store.getState().backgroundSessions).toEqual({});
  });

  it("stops an edit when the user leaves edit mode", async () => {
    const { store } = await setup("streaming");
    const { streamAborter } = store.getState().session;
    await act(async () => {
      store.dispatch(setIsInEdit(true));
      await store.dispatch(exitEdit({ openNewSession: true }) as any);
    });
    expect(streamAborter.signal.aborted).toBe(true);
    expect(store.getState().backgroundSessions).toEqual({});
  });

  it("stops an edit when another chat is opened from edit mode", async () => {
    const { store } = await setup("streaming");
    const { streamAborter } = store.getState().session;
    act(() => {
      store.dispatch(setIsInEdit(true));
      store.dispatch(newSession());
    });
    expect(streamAborter.signal.aborted).toBe(true);
    expect(store.getState().backgroundSessions).toEqual({});
  });

  it("reloads a compacted chat in the background", async () => {
    const { store, mockIdeMessenger } = await setup("idle");
    await act(async () => {
      store.dispatch(setCompactionLoading({ index: 1, loading: true }));
      await actions.open();
    });
    await waitFor(() => expect(store.getState().session.id).toBe("other"));
    mockIdeMessenger.responseHandlers["history/load"] = async ({ id }) => ({
      sessionId: id,
      title: "Compacted",
      workspaceDirectory: "",
      history: [],
      chatModelTitle: "Old model",
    });
    const { config } = store.getState().config;
    const old = {
      title: "Old model",
      model: "m",
      provider: "openai",
      underlyingProviderName: "openai",
    };
    act(() => {
      store.dispatch(
        updateConfig({
          ...config,
          modelsByRole: { ...config.modelsByRole, chat: [old] },
        }),
      );
      store.dispatch(setProfiles([{ id: "local", title: "Local" } as any]));
      store.dispatch(setSelectedProfile("local"));
    });
    await act(async () => {
      await store.dispatch(
        pinToSession(
          (dispatch) =>
            dispatch(
              loadSession({ sessionId: "running", saveCurrentSession: false }),
            ),
          "running",
        ) as any,
      );
    });
    expect(store.getState().session.id).toBe("other");
    expect(store.getState().backgroundSessions.running.title).toBe("Compacted");
    expect(
      store.getState().config.config.selectedModelByRole.chat?.title,
    ).not.toBe("Old model");
  });

  it("saves the newest messages when a title takes long", async () => {
    const { store, mockIdeMessenger } = await setup("idle");
    const { config } = store.getState().config;
    const model = {
      title: "Model",
      model: "m",
      provider: "openai",
      underlyingProviderName: "openai",
    };
    act(() => {
      store.dispatch(
        updateConfig({
          ...config,
          selectedModelByRole: { ...config.selectedModelByRole, chat: model },
        }),
      );
    });
    let finish!: () => void;
    mockIdeMessenger.responseHandlers["chatDescriber/describe"] = () =>
      new Promise((resolve) => {
        finish = () => resolve({ title: "Named" } as any);
      });
    const saved = vi.spyOn(mockIdeMessenger, "request");
    await act(async () => {
      store.dispatch(updateSessionTitle(NEW_SESSION_TITLE));
      store.dispatch(streamUpdate([{ role: "assistant", content: "first" }]));
    });
    const saving = store.dispatch(
      saveCurrentSession({ openNewSession: false, generateTitle: true }) as any,
    );
    await waitFor(() => expect(finish).toBeDefined());
    act(() => {
      store.dispatch(streamUpdate([{ role: "assistant", content: " second" }]));
    });
    finish();
    await act(async () => void (await saving));
    const [, session] = saved.mock.calls.find(
      ([type]) => type === "history/save",
    )!;
    expect(JSON.stringify(session)).toContain("second");
  });
});
