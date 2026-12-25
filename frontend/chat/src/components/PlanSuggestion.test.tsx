import { act, fireEvent, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { updateConfig } from "../redux/slices/configSlice";
import {
  newSession,
  setActive,
  setComposerDraft,
  setMode,
} from "../redux/slices/sessionSlice";
import {
  looksComplex,
  resolvePlanSwitchPreference,
} from "../util/planSuggestion";
import { renderWithProviders } from "../util/test/render";
import { PlanSuggestion } from "./PlanSuggestion";

const draft = (...lines: string[]) => ({
  type: "doc",
  content: lines.map((text) => ({
    type: "paragraph",
    content: text ? [{ type: "text", text }] : [],
  })),
});
const COMPLEX = draft(
  "Please do this:",
  "- add a page",
  "- add a route",
  "- add a test",
);

async function setup(ui?: Record<string, unknown>) {
  const view = await renderWithProviders(<PlanSuggestion />);
  await act(async () => {
    if (ui) {
      const config = view.store.getState().config.config;
      view.store.dispatch(
        updateConfig({ ...config, ui: { ...config.ui, ...ui } }),
      );
    }
    view.store.dispatch(setMode("agent"));
    view.store.dispatch(setComposerDraft(COMPLEX));
  });
  return view;
}
const hint = () => screen.queryByRole("status", { name: "Plan suggestion" });

it.each([
  [["Please do this:", "- add a page", "- add a route", "- add a test"]],
  [["1. add a page", "2) add a route", "3. add a test"]],
  [
    [
      "Update src/api/client.ts, src/api/types.ts and src/ui/page.tsx so the new field is stored, shown, validated, and covered by the existing checks in every state.",
    ],
  ],
  [
    [
      "First paragraph describes the current behaviour in enough detail for a reader.",
      "Second paragraph lists the constraints that must keep holding after the change.",
      "Third paragraph describes how the result should be checked when it is done.",
    ],
  ],
])("suggests a plan for %j", (lines) => {
  expect(looksComplex(draft(...lines))).toBe(true);
});

it.each([
  [[""]],
  [["Fix the typo in README.md"]],
  [["Migrate the API to version 2"]],
  [["Refactor the billing module"]],
  [["- one", "- two"]],
  [["Add a button, then run the tests"]],
])("does not suggest a plan for %j", (lines) => {
  expect(looksComplex(draft(...lines))).toBe(false);
});

it("ignores pasted code", () => {
  const code = "- a\n- b\n- c\nrefactor";
  expect(
    looksComplex({
      type: "doc",
      content: [
        { type: "codeBlock", content: [{ type: "text", text: code }] },
        ...draft("Explain this").content,
      ],
    }),
  ).toBe(false);
});

it("legacy suggestPlan false does not disable the new card", () => {
  expect(resolvePlanSwitchPreference(undefined)).toBe("ask");
  expect(resolvePlanSwitchPreference({})).toBe("ask");
  expect(resolvePlanSwitchPreference({ suggestPlan: true })).toBe("ask");
  expect(resolvePlanSwitchPreference({ suggestPlan: false })).toBe("ask");
  expect(
    resolvePlanSwitchPreference({
      suggestPlan: false,
      planSwitchPreference: "ask",
    }),
  ).toBe("ask");
  expect(
    resolvePlanSwitchPreference({
      suggestPlan: true,
      planSwitchPreference: "always",
    }),
  ).toBe("always");
});

it("shows the Plan Mode card with preference menu, Skip and Switch to Plan", async () => {
  await setup();
  expect(screen.getByText("Plan Mode")).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: /Always ask/ }),
  ).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Skip" })).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Switch to Plan" }),
  ).toBeInTheDocument();
  expect(screen.getByRole("progressbar")).toHaveAttribute(
    "aria-valuenow",
    "10",
  );
});

it("switches to Plan mode and keeps the draft", async () => {
  const { user, store } = await setup();
  await user.click(screen.getByRole("button", { name: "Switch to Plan" }));
  expect(store.getState().session.mode).toBe("plan");
  expect(store.getState().session.composerDraft).toEqual(COMPLEX);
  expect(hint()).toBeNull();
});

it("Skip stays declined for this draft and returns for the next one", async () => {
  const { user, store } = await setup();
  await user.click(screen.getByRole("button", { name: "Skip" }));
  await act(async () => {
    store.dispatch(
      setComposerDraft(
        draft(
          "Please do this:",
          "- add a page",
          "- add a route",
          "- add a test",
          "now",
        ),
      ),
    );
  });
  expect(hint()).toBeNull();
  expect(store.getState().session.mode).toBe("agent");
  await act(async () => {
    store.dispatch(setComposerDraft(draft("")));
  });
  await act(async () => {
    store.dispatch(setComposerDraft(COMPLEX));
  });
  expect(hint()).toBeInTheDocument();
});

it("Never persists globally and hides the card for later drafts", async () => {
  const { user, store, ideMessenger } = await setup();
  const post = vi.spyOn(ideMessenger, "post");
  await user.click(screen.getByRole("button", { name: /Always ask/ }));
  await user.click(screen.getByRole("menuitemradio", { name: /Never/ }));
  expect(hint()).toBeNull();
  expect(store.getState().config.config.ui?.planSwitchPreference).toBe("never");
  expect(store.getState().config.config.ui?.suggestPlan).toBe(false);
  expect(post).toHaveBeenCalledWith("config/updateSharedConfig", {
    planSwitchPreference: "never",
    suggestPlan: false,
  });
  await act(async () => {
    store.dispatch(setComposerDraft(draft("")));
    store.dispatch(setComposerDraft(COMPLEX));
  });
  expect(hint()).toBeNull();
  expect(store.getState().session.mode).toBe("agent");
});

it("Always run persists and switches now, draft kept", async () => {
  const { user, store, ideMessenger } = await setup();
  const post = vi.spyOn(ideMessenger, "post");
  await user.click(screen.getByRole("button", { name: /Always ask/ }));
  await user.click(screen.getByRole("menuitemradio", { name: /Always run/ }));
  expect(store.getState().session.mode).toBe("plan");
  expect(store.getState().session.composerDraft).toEqual(COMPLEX);
  expect(post).toHaveBeenCalledWith("config/updateSharedConfig", {
    planSwitchPreference: "always",
    suggestPlan: true,
  });
});

it("always preference switches without a card", async () => {
  const { store } = await setup({ planSwitchPreference: "always" });
  expect(store.getState().session.mode).toBe("plan");
  expect(hint()).toBeNull();
});

it("legacy suggestPlan false still shows the card", async () => {
  await setup({ suggestPlan: false });
  expect(hint()).toBeInTheDocument();
});

it("explicit Always ask overrides legacy suggestPlan false", async () => {
  await setup({ suggestPlan: false, planSwitchPreference: "ask" });
  expect(hint()).toBeInTheDocument();
});

it("is hidden in other modes, during a run and while a plan is open", async () => {
  const { store } = await setup();
  expect(hint()).toBeInTheDocument();
  await act(async () => {
    store.dispatch(setMode("chat"));
  });
  expect(hint()).toBeNull();
  await act(async () => {
    store.dispatch(setMode("agent"));
    store.dispatch(setActive());
  });
  expect(hint()).toBeNull();
  await act(async () => {
    store.dispatch(
      newSession({
        sessionId: "planned",
        title: "Planned",
        workspaceDirectory: "",
        history: [],
        mode: "agent",
        composerState: COMPLEX,
        plan: {
          id: "plan",
          title: "Plan",
          objective: "",
          summary: "",
          tasks: [],
          risks: [],
          testStrategy: [],
          status: "approved",
          createdAt: 1,
          updatedAt: 1,
        },
      }),
    );
  });
  expect(hint()).toBeNull();
});

it("counts down 10s with a progress bar, then switches, draft kept", async () => {
  vi.useFakeTimers();
  try {
    const { store } = await setup();
    expect(screen.getByText(/Switching to Plan in 10s/)).toBeInTheDocument();
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getByText(/Switching to Plan in 5s/)).toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "5",
    );
    expect(store.getState().session.mode).toBe("agent");
    await act(async () => {
      vi.advanceTimersByTime(5200);
    });
    expect(store.getState().session.mode).toBe("plan");
    expect(store.getState().session.composerDraft).toEqual(COMPLEX);
  } finally {
    vi.useRealTimers();
  }
});

it("Skip cancels the countdown", async () => {
  vi.useFakeTimers();
  try {
    const { store } = await setup();
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    await act(async () => {
      vi.advanceTimersByTime(15000);
    });
    expect(store.getState().session.mode).toBe("agent");
    expect(hint()).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("opening the preference menu cancels the timer, Always ask persists", async () => {
  vi.useFakeTimers();
  try {
    const { store, ideMessenger } = await setup();
    const post = vi.spyOn(ideMessenger, "post");
    fireEvent.click(screen.getByRole("button", { name: /Always ask/ }));
    expect(
      screen.getByRole("menuitemradio", { name: /Always ask/ }),
    ).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Always ask/ }));
    await act(async () => {
      vi.advanceTimersByTime(15000);
    });
    expect(store.getState().session.mode).toBe("agent");
    expect(hint()).toBeInTheDocument();
    expect(screen.queryByText(/Switching to Plan in/)).toBeNull();
    expect(post).toHaveBeenCalledWith("config/updateSharedConfig", {
      planSwitchPreference: "ask",
      suggestPlan: true,
    });
  } finally {
    vi.useRealTimers();
  }
});

it("typing after the card appears cancels the timer", async () => {
  vi.useFakeTimers();
  try {
    const { store } = await setup();
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    await act(async () => {
      store.dispatch(
        setComposerDraft(
          draft(
            "Please do this:",
            "- add a page",
            "- add a route",
            "- add a test",
            "and keep the public API unchanged",
          ),
        ),
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(15000);
    });
    expect(store.getState().session.mode).toBe("agent");
    expect(hint()).toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

it("sending cancels the timer and never switches after", async () => {
  vi.useFakeTimers();
  try {
    const { store } = await setup();
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    await act(async () => {
      store.dispatch(setActive());
      store.dispatch(setComposerDraft(draft("")));
    });
    await act(async () => {
      vi.advanceTimersByTime(15000);
    });
    expect(store.getState().session.mode).toBe("agent");
    expect(hint()).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
