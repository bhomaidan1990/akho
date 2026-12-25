import type {
  Schedule,
  SchedulerState,
} from "@continuedev/shared/scheduler/types";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { MockIdeMessenger } from "../../context/MockIdeMessenger";
import { SchedulePanel } from "./SchedulePanel";

const start = new Date(2026, 6, 1, 9, 0, 59);
const first = new Date(2026, 6, 1, 9, 1);
const second = new Date(2026, 6, 1, 9, 2);

async function setup(initialSchedules: Schedule[] = []) {
  const user = userEvent.setup();
  const messenger = new MockIdeMessenger();
  const request = vi.spyOn(messenger, "request");
  const state: SchedulerState = {
    version: 1,
    enabled: false,
    schedules: initialSchedules,
    runs: [],
    audit: [],
  };
  messenger.responseHandlers["scheduler/list"] = async () =>
    structuredClone(state);
  messenger.responseHandlers["scheduler/create"] = async (input) => {
    const schedule: Schedule = {
      id: "one",
      enabled: false,
      missedRunPolicy: "skip",
      timeoutMs: 1000,
      createdAt: start.toISOString(),
      updatedAt: start.toISOString(),
      ...input,
    };
    state.schedules.push(schedule);
    return schedule;
  };
  messenger.responseHandlers["scheduler/update"] = async ({ patch }) =>
    Object.assign(state.schedules[0], patch, {
      nextRunAt: first.toISOString(),
    });
  messenger.responseHandlers["scheduler/setEnabled"] = async ({ enabled }) => {
    state.enabled = enabled;
    return state;
  };
  messenger.responseHandlers["scheduler/delete"] = async () => {
    state.schedules = [];
  };
  await act(async () => {
    render(
      <IdeMessengerContext.Provider value={messenger}>
        <SchedulePanel />
      </IdeMessengerContext.Provider>,
    );
  });
  return {
    user,
    messenger,
    request,
    state,
    create: screen.getByRole("button", { name: "Create schedule" }),
  };
}

describe("SchedulePanel", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps automatic runs paused until both switches are on and refreshes at the minute boundary", async () => {
    vi.useFakeTimers({ now: start });
    const { request, state, create } = await setup();
    const global = screen.getByRole("checkbox", { name: "Enable scheduler" });
    expect(global).not.toBeChecked();
    expect(create).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Schedule name"), {
      target: { value: "Notes" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Prompt" }), {
      target: { value: "Summarize" },
    });
    fireEvent.change(screen.getByLabelText("Frequency"), {
      target: { value: "" },
    });
    expect(screen.getByLabelText("Cron expression")).toBeInvalid();
    expect(screen.getByRole("alert")).toHaveTextContent("Invalid cron");
    expect(create).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Frequency"), {
      target: { value: "* * * * *" },
    });
    await act(async () => {
      fireEvent.click(create);
    });
    expect(request).toHaveBeenCalledWith("scheduler/create", {
      name: "Notes",
      enabled: false,
      missedRunPolicy: "skip",
      prompt: "Summarize",
      cron: "* * * * *",
    });
    const toggle = screen.getByRole("checkbox", { name: "Enable Notes" });
    expect(toggle).not.toBeChecked();
    expect(screen.getByText("Disabled")).toBeVisible();
    expect(screen.getByRole("button", { name: /Run now/ })).toBeEnabled();
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(toggle).toBeChecked();
    expect(screen.getByText("Paused: scheduler off")).toBeVisible();
    expect(screen.queryByText(/^Next run:/)).toBeNull();
    await act(async () => {
      fireEvent.click(global);
    });
    expect(
      screen.getByText(`Next run: ${first.toLocaleString()}`),
    ).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(screen.getByText("Due now")).toBeVisible();
    expect(
      screen.getByText("Next run if enabled:").parentElement,
    ).toHaveTextContent(second.toLocaleString());
    state.schedules[0].nextRunAt = second.toISOString();
    await act(() => vi.advanceTimersByTimeAsync(14_000));
    expect(
      screen.getByText(`Next run: ${second.toLocaleString()}`),
    ).toBeVisible();
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(request).toHaveBeenCalledWith("scheduler/update", {
      id: "one",
      patch: { enabled: false },
    });
    expect(screen.getByText("Disabled")).toBeVisible();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Delete Notes" }));
    });
    expect(request).toHaveBeenCalledWith("scheduler/delete", { id: "one" });
    expect(screen.getByText("No schedules yet.")).toBeVisible();
  });

  it("labels unsupported schedules and disables run controls", async () => {
    await setup([
      {
        id: "legacy",
        name: "Nightly",
        cron: "0 9 * * *",
        unsupportedReason:
          "Recipes were removed. This schedule is unsupported; delete it or recreate it with a prompt.",
        enabled: false,
        missedRunPolicy: "skip",
        timeoutMs: 1000,
        createdAt: start.toISOString(),
        updatedAt: start.toISOString(),
      },
    ]);
    expect(screen.getByText(/Unsupported schedule/)).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent(/Recipes were removed/);
    expect(
      screen.getByRole("checkbox", { name: "Enable Nightly" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Run now: Nightly" }),
    ).toBeDisabled();
  });

  it("runs manually while paused and shows the most recent history with expandable output", async () => {
    const { user, messenger, state, create } = await setup();
    await user.type(screen.getByRole("textbox", { name: "Prompt" }), "Notes");
    await user.click(create);
    messenger.responseHandlers["scheduler/runNow"] = async ({ id }) => {
      state.runs = Array.from({ length: 21 }, (_, i) => ({
        id: String(i),
        scheduleId: id,
        scheduleName: `Run ${i}`,
        trigger: "manual",
        status: "succeeded",
        startedAt: start.toISOString(),
        output: `Result ${i}`,
      }));
      return state.runs[20];
    };
    await user.click(screen.getByRole("button", { name: /Run now/ }));
    expect(screen.getByText("Scheduler paused")).toBeVisible();
    expect(screen.queryByText("Run 0")).toBeNull();
    expect(screen.getByText("Result 20")).not.toBeVisible();
    await user.click(screen.getByText("Run 20"));
    expect(screen.getByText("Result 20")).toBeVisible();
  });

  it("keeps failed drafts and disables duplicate submissions while saving", async () => {
    const { user, messenger, create } = await setup();
    const pending = Promise.withResolvers<Schedule>();
    messenger.responseHandlers["scheduler/create"] = () => pending.promise;
    const prompt = screen.getByRole("textbox", { name: "Prompt" });
    await user.type(prompt, "Keep this");
    await user.click(create);
    expect(create).toBeDisabled();
    await act(async () => pending.reject(new Error("Not saved")));
    expect(screen.getByRole("alert")).toHaveTextContent("Not saved");
    expect(prompt).toHaveValue("Keep this");
    expect(create).toBeEnabled();
  });
});
