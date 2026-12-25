import { act, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  newSession,
  setCompactionLoading,
  setContextPercentage,
} from "../redux/slices/sessionSlice";
import { updateConfig } from "../redux/slices/configSlice";
import { renderWithProviders } from "../util/test/render";
import CompactionNotice from "./CompactionNotice";

const session = (sessionId: string, compacted?: "auto" | "manual") => ({
  sessionId,
  title: "Chat",
  workspaceDirectory: "/w",
  history: ["a", "b", "c", "d"].map((content, index) => ({
    message: {
      role: index % 2 ? ("assistant" as const) : ("user" as const),
      content,
    },
    contextItems: [],
    ...(compacted && index === 3
      ? {
          conversationSummary: "Summary",
          compaction: {
            createdAt: 1,
            trigger: compacted,
            coveredMessageCount: 4,
          },
        }
      : {}),
  })),
});

async function setup(percentage?: number) {
  const view = await renderWithProviders(<CompactionNotice />);
  act(() => {
    view.store.dispatch(newSession(session("s1")));
    if (percentage !== undefined) {
      view.store.dispatch(setContextPercentage(percentage));
    }
  });
  return view;
}

describe("CompactionNotice", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    [0.59, null, null],
    [0.6, "20% of context left until auto-compact.", "info"],
    [0.69, "11% of context left until auto-compact.", "info"],
    [0.7, "10% of context left until auto-compact.", "warning"],
    [0.8, "Auto-compact runs before your next message.", "warning"],
  ])("at %s of the context shows %s", async (percentage, message, tone) => {
    await setup(percentage);
    const notice = screen.queryByRole("status");
    if (!message) {
      expect(notice).toBeNull();
      return;
    }
    expect(notice).toHaveTextContent(message);
    expect(notice).toHaveAttribute("data-tone", tone);
  });

  it("stays quiet when auto-compact is off", async () => {
    const { store } = await setup(0.9);
    act(() => {
      const { config } = store.getState().config;
      store.dispatch(
        updateConfig({
          ...config,
          experimental: { ...config.experimental, autoCompactEnabled: false },
        }),
      );
    });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("returns at the next level after it was dismissed", async () => {
    const { store, user } = await setup(0.6);
    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    act(() => {
      store.dispatch(setContextPercentage(0.65));
    });
    expect(screen.queryByRole("status")).toBeNull();
    act(() => {
      store.dispatch(setContextPercentage(0.72));
    });
    expect(screen.getByRole("status")).toHaveTextContent("8% of context left");
  });

  it("reports progress, then success, then clears itself", async () => {
    const { store } = await setup(0.8);
    vi.useFakeTimers();
    act(() => {
      store.dispatch(setCompactionLoading({ index: 3, loading: true }));
    });
    expect(screen.getByRole("status")).toHaveTextContent("Compacting older");
    act(() => {
      store.dispatch(newSession(session("s1", "auto")));
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Auto-compacted: 4 messages are now a summary.",
    );
    act(() => {
      vi.advanceTimersByTime(8000);
    });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("says so when compaction fails", async () => {
    const { store } = await setup(0.8);
    act(() => {
      store.dispatch(setCompactionLoading({ index: 3, loading: true }));
    });
    act(() => {
      store.dispatch(setCompactionLoading({ index: 3, loading: false }));
    });
    expect(screen.getByRole("status")).toHaveTextContent("Could not compact");
  });

  it("does not report a result for a chat the user left", async () => {
    const { store } = await setup(0.8);
    act(() => {
      store.dispatch(setCompactionLoading({ index: 3, loading: true }));
    });
    act(() => {
      store.dispatch(newSession(session("s2")));
    });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("compacts on request", async () => {
    const { user, ideMessenger } = await setup(0.7);
    const request = vi.spyOn(ideMessenger, "request");
    await user.click(screen.getByRole("button", { name: "Compact now" }));
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith("conversation/compact", {
        index: 3,
        sessionId: "s1",
        trigger: "manual",
      }),
    );
  });
});
