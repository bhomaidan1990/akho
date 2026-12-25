import type { MemorySuggestion } from "@continuedev/shared/contracts/memory";
import { act, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../../context/MockIdeMessenger";
import { EmptyChatBody } from "../../pages/gui/EmptyChatBody";
import { setContextBreakdown } from "../../redux/slices/sessionSlice";
import {
  setMemoryEnabled,
  setMemorySuggestions,
} from "../../redux/slices/uiSlice";
import { createMockStore, getEmptyRootState } from "../../util/test/mockStore";
import { renderWithProviders } from "../../util/test/render";
import { MemoryToggle } from "../mainInput/ContextStatus";
import { UsedMemories } from "./UsedMemories";

const suggestion = (id: string): MemorySuggestion => ({
  id,
  text: `Fact ${id}`,
  sessionId: "chat-1",
  sessionTitle: "Fix install",
});

function setup(suggestions: MemorySuggestion[], enabled = true) {
  const messenger = new MockIdeMessenger();
  messenger.responses["memory/enabled"] = enabled;
  messenger.responseHandlers["memory/suggestions"] = async () => suggestions;
  const store = createMockStore(getEmptyRootState(), messenger);
  store.dispatch(setMemoryEnabled(enabled));
  return { messenger, store };
}

describe("new chat review card", () => {
  it("edits, keeps and dismisses suggestions, and disappears when done", async () => {
    let waiting = ["1", "2"].map(suggestion);
    const { messenger, store } = setup([]);
    const kept = vi.fn();
    const drop = (id: string) => {
      waiting = waiting.filter((item) => item.id !== id);
    };
    messenger.responseHandlers["memory/suggestions"] = async () => waiting;
    messenger.responseHandlers["memory/keepSuggestion"] = async (data) => {
      kept(data);
      drop(data.id);
      return { id: "f", text: data.text ?? "", createdAt: 1, updatedAt: 1 };
    };
    messenger.responseHandlers["memory/dismissSuggestion"] = async ({ id }) =>
      drop(id);
    const { user } = await renderWithProviders(<EmptyChatBody />, {
      mockIdeMessenger: messenger,
      store: store as any,
    });
    await user.click((await screen.findAllByText("Edit"))[0]);
    const input = screen.getByLabelText("Edit suggestion");
    await user.clear(input);
    expect(screen.getAllByText("Keep")[0]).toBeDisabled();
    await user.type(input, "Better fact{Enter}");
    await waitFor(() => expect(screen.queryByText("Fact 1")).toBeNull());
    expect(kept).toHaveBeenCalledWith({ id: "1", text: "Better fact" });
    await user.click(screen.getByText("Dismiss"));
    await waitFor(() =>
      expect(screen.queryByText("Worth remembering")).toBeNull(),
    );
  });

  it("shows three at most, and nothing when memory is off", async () => {
    const all = ["1", "2", "3", "4", "5"].map(suggestion);
    const { messenger, store } = setup(all);
    await renderWithProviders(<EmptyChatBody />, {
      mockIdeMessenger: messenger,
      store: store as any,
    });
    expect(await screen.findByText("2 more in Settings")).toBeInTheDocument();
    expect(screen.queryByText("Fact 4")).toBeNull();
    act(() => void store.dispatch(setMemoryEnabled(false)));
    expect(screen.queryByText("Worth remembering")).toBeNull();
  });
});

it("marks the memory toggle only while suggestions wait", async () => {
  const { messenger, store } = setup([suggestion("1")]);
  await renderWithProviders(<MemoryToggle />, {
    mockIdeMessenger: messenger,
    store: store as any,
  });
  expect(
    await screen.findByTestId("memory-suggestions-dot"),
  ).toBeInTheDocument();
  expect(screen.getByLabelText("Workspace memory").title).toContain(
    "1 suggested to review",
  );
  act(() => void store.dispatch(setMemorySuggestions([])));
  expect(screen.queryByTestId("memory-suggestions-dot")).toBeNull();
});

it("keeps the recalled facts with their question", () => {
  const state = getEmptyRootState();
  state.session.history = ["first", "second"].map((content) => ({
    message: { id: content, role: "user", content },
    contextItems: [],
  }));
  const store = createMockStore(state);
  store.dispatch(
    setContextBreakdown({ recalledMemory: ["We use pnpm"] } as any),
  );
  const facts = () =>
    (store.getState() as any).session.history.map(
      (item: any) => item.recalledMemory,
    );
  expect(facts()).toEqual([undefined, ["We use pnpm"]]);
  store.dispatch(setContextBreakdown({} as any));
  expect(facts()).toEqual([undefined, undefined]);
});

describe("used memories", () => {
  const render = async (recalledMemory?: string[]) => {
    const messenger = new MockIdeMessenger();
    let facts = [
      {
        id: "f1",
        text: "We use\npnpm",
        createdAt: 1,
        updatedAt: 1,
        sessionId: "chat-1",
      },
    ];
    const list = vi.fn(async (data?: { scope?: string }) =>
      data?.scope === "workspace" ? facts : [],
    );
    messenger.responseHandlers["memory/list"] = list;
    messenger.responseHandlers["memory/delete"] = async ({ id }) => {
      facts = facts.filter((fact) => fact.id !== id);
      return true;
    };
    messenger.responses["history/load"] = {
      sessionId: "chat-1",
      title: "Fix install",
      workspaceDirectory: "",
      history: [],
    };
    const state = getEmptyRootState();
    state.session.history = [
      {
        message: { id: "u", role: "user", content: "How do I install?" },
        contextItems: [],
        recalledMemory,
      },
      {
        message: { id: "a", role: "assistant", content: "pnpm install" },
        contextItems: [],
      },
    ];
    state.session.streamAborter = { abort: vi.fn() } as any;
    const store = createMockStore(state, messenger);
    const view = await renderWithProviders(<UsedMemories index={1} />, {
      mockIdeMessenger: messenger,
      store: store as any,
    });
    return { ...view, list, store };
  };

  it("loads details when opened, and forgets a fact", async () => {
    const { user, list } = await render(["We use pnpm", "Old fact"]);
    expect(list).not.toHaveBeenCalled();
    await user.click(screen.getByText("Used 2 memories"));
    expect(await screen.findByText("Open source chat")).toBeInTheDocument();
    expect(screen.getAllByText("Changed or forgotten since")).toHaveLength(1);
    await user.click(screen.getByLabelText("Forget: We use pnpm"));
    await waitFor(() =>
      expect(screen.getAllByText("Changed or forgotten since")).toHaveLength(2),
    );
  });

  it("opens the source chat", async () => {
    const { user, store } = await render(["We use pnpm"]);
    await user.click(screen.getByText("Used 1 memory"));
    await user.click(await screen.findByText("Open source chat"));
    await waitFor(() =>
      expect((store.getState() as any).session.id).toBe("chat-1"),
    );
  });

  it("shows nothing when no memory was used", async () => {
    const { container } = await render([]);
    expect(container.querySelector("details")).toBeNull();
  });
});
