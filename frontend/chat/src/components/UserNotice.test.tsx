import { configureStore } from "@reduxjs/toolkit";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { Provider } from "react-redux";
import { describe, expect, it, vi } from "vitest";
import sessionReducer, {
  pushUserNotice,
  setUserNotice,
} from "../redux/slices/sessionSlice";
import { IdeMessengerContext } from "../context/IdeMessenger";
import UserNotice from "./UserNotice";

describe("UserNotice", () => {
  it("shows a calm visible notice with collapsed details and View logs action", () => {
    const store = configureStore({ reducer: { session: sessionReducer } });
    store.dispatch(
      setUserNotice({
        level: "error",
        message:
          "Could not generate a title. The title fell back to your first message.",
        details:
          "The model hit its output limit before producing any reply (done_reason: length).",
      }),
    );
    render(
      <Provider store={store}>
        <UserNotice />
      </Provider>,
    );
    expect(screen.getByTestId("user-notice")).toBeTruthy();
    expect(screen.getByText(/Could not generate a title/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "View logs" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy details" })).toBeTruthy();
    expect(screen.queryByText(/done_reason: length/)).toBeNull();
    fireEvent.click(screen.getByText("Details"));
    expect(screen.getByText(/done_reason: length/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByTestId("user-notice")).toBeNull();
  });

  it("lets the user copy an error that has no separate details", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const store = configureStore({ reducer: { session: sessionReducer } });
    store.dispatch(setUserNotice({ level: "error", message: "It broke" }));
    render(
      <Provider store={store}>
        <UserNotice />
      </Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy details" }));
    expect(writeText).toHaveBeenCalledWith("It broke");
  });

  it("offers no copy button for an info notice", () => {
    const store = configureStore({ reducer: { session: sessionReducer } });
    store.dispatch(setUserNotice({ level: "info", message: "Done" }));
    render(
      <Provider store={store}>
        <UserNotice />
      </Provider>,
    );
    expect(screen.queryByRole("button", { name: "Copy details" })).toBeNull();
  });

  it("reports clipboard copy failure instead of rejecting", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
    });
    const store = configureStore({ reducer: { session: sessionReducer } });
    store.dispatch(
      setUserNotice({ level: "error", message: "Notice", details: "Details" }),
    );
    render(
      <Provider store={store}>
        <UserNotice />
      </Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy details" }));
    expect(
      await screen.findByRole("button", { name: "Copy failed" }),
    ).toBeTruthy();
  });

  it("renders gentle plan success card and auto-dismisses, hover pauses", () => {
    vi.useFakeTimers();
    const store = configureStore({ reducer: { session: sessionReducer } });
    store.dispatch(
      setUserNotice({
        kind: "plan-success",
        level: "info",
        title: "Plan completed \u00b7 2 of 2 tasks validated",
        progressDone: 2,
        progressTotal: 2,
        message:
          "Each task ran in a fresh session, final validation passed. Final checkboxes are in PLAN.md.",
      }),
    );
    render(
      <Provider store={store}>
        <UserNotice />
      </Provider>,
    );
    expect(screen.getByTestId("plan-notice-card")).toBeTruthy();
    expect(screen.getByText(/2 of 2 tasks validated/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "View logs" })).toBeTruthy();
    fireEvent.mouseEnter(screen.getByTestId("plan-notice-card"));
    act(() => vi.advanceTimersByTime(10000));
    expect(screen.getByTestId("plan-notice-card")).toBeTruthy();
    fireEvent.mouseLeave(screen.getByTestId("plan-notice-card"));
    act(() => vi.advanceTimersByTime(7000));
    expect(screen.queryByTestId("plan-notice-card")).toBeNull();
    vi.useRealTimers();
  });

  it("renders plan failure card with cause and Resume, no auto-dismiss", () => {
    vi.useFakeTimers();
    const store = configureStore({ reducer: { session: sessionReducer } });
    store.dispatch(
      setUserNotice({
        kind: "plan-failure",
        title: "Plan stopped at task 1 of 2",
        progressDone: 0,
        progressTotal: 2,
        message: "Cause: approval timed out.",
      }),
    );
    render(
      <Provider store={store}>
        <UserNotice />
      </Provider>,
    );
    expect(screen.getByText(/approval timed out/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Resume" })).toBeTruthy();
    act(() => vi.advanceTimersByTime(20000));
    expect(screen.getByTestId("plan-notice-card")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Dismiss plan notice"));
    expect(screen.queryByTestId("plan-notice-card")).toBeNull();
    vi.useRealTimers();
  });
});

describe("UserNotice acknowledgement lifecycle", () => {
  it("auto-dismisses an info notice and persists acknowledgement", () => {
    vi.useFakeTimers();
    localStorage.clear();
    const store = configureStore({ reducer: { session: sessionReducer } });
    store.dispatch(
      setUserNotice({ id: "event-1", level: "info", message: "Recovered" }),
    );
    render(
      <Provider store={store}>
        <UserNotice />
      </Provider>,
    );
    expect(screen.getByTestId("user-notice")).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(screen.queryByTestId("user-notice")).toBeNull();
    expect(localStorage.getItem("continue.acknowledgedNoticeIds")).toContain(
      "event-1",
    );
    vi.useRealTimers();
  });

  it("never re-shows an acknowledged notice after relaunch", () => {
    localStorage.setItem(
      "continue.acknowledgedNoticeIds",
      JSON.stringify(["event-1"]),
    );
    const store = configureStore({ reducer: { session: sessionReducer } });
    store.dispatch(
      setUserNotice({ id: "event-1", level: "info", message: "Recovered" }),
    );
    render(
      <Provider store={store}>
        <UserNotice />
      </Provider>,
    );
    expect(screen.queryByTestId("user-notice")).toBeNull();
  });
  it("stacks max 3 cards, dedupes repeats, action replies in-app", () => {
    const post = vi.fn();
    const store = configureStore({ reducer: { session: sessionReducer } });
    store.dispatch(
      pushUserNotice({
        id: "trust-1",
        level: "action",
        title: "Start GitHub MCP?",
        message: "This workspace defines github. It has not started yet.",
        meta: "api.githubcopilot.com - Remote server",
        dedupeKey: "mcp-trust:github",
        actions: [
          { id: "not-now", label: "Not now" },
          { id: "trust", label: "Trust and start", style: "primary" },
        ],
      }),
    );
    store.dispatch(
      pushUserNotice({
        id: "ok-1",
        level: "success",
        title: "GitHub MCP connected",
        message: "156 tools available.",
        progress: 1,
        dedupeKey: "mcp:github",
      }),
    );
    store.dispatch(
      pushUserNotice({
        id: "ok-2",
        level: "success",
        title: "GitHub MCP connected",
        message: "156 tools available.",
        progress: 1,
        dedupeKey: "mcp:github",
      }),
    );
    for (let i = 0; i < 4; i++) {
      store.dispatch(pushUserNotice({ level: "info", message: `Info ${i}` }));
    }
    render(
      <Provider store={store}>
        <IdeMessengerContext.Provider value={{ post } as never}>
          <UserNotice />
        </IdeMessengerContext.Provider>
      </Provider>,
    );
    expect(screen.getAllByTestId("user-notice")).toHaveLength(3);
    expect(screen.getByText("Start GitHub MCP?")).toBeTruthy();
    expect(screen.getByText(/156 tools/)).toBeTruthy();
    expect(screen.getByRole("progressbar")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Trust and start" }));
    expect(post).toHaveBeenCalledWith("desktop/noticeAction", {
      noticeId: "trust-1",
      actionId: "trust",
    });
  });

  it("does not auto-dismiss informational action cards by the passive notice timeout", () => {
    const post = vi.fn();
    const store = configureStore({ reducer: { session: sessionReducer } });
    store.dispatch(
      pushUserNotice({
        id: "pairing-info",
        level: "info",
        message: "Compare the pairing code.",
        actions: [{ id: "cancel", label: "Cancel pairing" }],
      }),
    );

    vi.useFakeTimers();
    try {
      render(
        <Provider store={store}>
          <IdeMessengerContext.Provider value={{ post } as never}>
            <UserNotice />
          </IdeMessengerContext.Provider>
        </Provider>,
      );

      act(() => vi.advanceTimersByTime(6000));

      expect(screen.getByTestId("user-notice")).toBeTruthy();
      expect(post).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves an informational action card when its auto-dismiss timer expires", () => {
    const post = vi.fn();
    const store = configureStore({ reducer: { session: sessionReducer } });
    store.dispatch(
      pushUserNotice({
        id: "info-action",
        level: "info",
        message: "The operation completed.",
        autoDismissMs: 20,
        actions: [{ id: "ok", label: "OK" }],
      }),
    );

    vi.useFakeTimers();
    try {
      render(
        <Provider store={store}>
          <IdeMessengerContext.Provider value={{ post } as never}>
            <UserNotice />
          </IdeMessengerContext.Provider>
        </Provider>,
      );

      act(() => vi.advanceTimersByTime(20));

      expect(post).toHaveBeenCalledWith("desktop/noticeAction", {
        noticeId: "info-action",
        actionId: "dismiss",
      });
      expect(screen.queryByTestId("user-notice")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
