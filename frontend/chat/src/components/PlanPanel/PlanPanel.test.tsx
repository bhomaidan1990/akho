import { PlanDocument, Session } from "@continuedev/shared";
import { act, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../../context/MockIdeMessenger";
import { updateConfig } from "../../redux/slices/configSlice";
import { newSession, setPlan } from "../../redux/slices/sessionSlice";
import { renderWithProviders } from "../../util/test/render";
import { buildPlanPanelState, PlanPanel } from "./PlanPanel";

const plan = (overrides: Partial<PlanDocument> = {}): PlanDocument => ({
  id: "plan-1",
  title: "Rename port",
  objective: "Rename it",
  summary: "Edit the file",
  tasks: [
    {
      id: "task-1",
      title: "Rename",
      description: "Rename it in the config",
      files: [],
      status: "completed",
    },
    {
      id: "task-2",
      title: "Verify",
      description: "Verify the rename",
      files: [],
      status: "in_progress",
    },
    {
      id: "task-3",
      title: "Document",
      description: "Document the rename",
      files: [],
      status: "pending",
    },
  ],
  risks: [],
  testStrategy: [],
  status: "in_progress",
  createdAt: 1,
  updatedAt: 1,
  markdownPath: ".continue/plans/plan-1/PLAN.md",
  ...overrides,
});

it("renders only the compact strip and opens PLAN.md in the center", async () => {
  const { store, user, ideMessenger } = await renderWithProviders(
    <PlanPanel />,
  );
  const post = vi.spyOn(ideMessenger, "post");
  await act(async () => {
    store.dispatch(setPlan(plan()));
  });

  expect(screen.getByText("Plan 1 of 3 done")).toBeInTheDocument();
  expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "1");
  expect(screen.getByText("Rename")).toBeInTheDocument();
  expect(screen.getByText("Done")).toBeInTheDocument();
  expect(screen.getByText("Running")).toBeInTheDocument();
  expect(screen.getByText("Pending")).toBeInTheDocument();

  // Clutter removed from chat: big panel heading, file path, edit and
  // clear controls, approval and report buttons, chat separation links,
  // objective, summary, and task descriptions.
  for (const clutter of [
    /Implementation Plan/i,
    "Edit plan",
    "Clear",
    "Approve changes",
    "Save run report",
    /planning chat|implementation chat/i,
    "Rename it",
    "Edit the file",
    "Rename it in the config",
    ".continue/plans/plan-1/PLAN.md",
  ]) {
    expect(screen.queryByText(clutter)).toBeNull();
  }

  await user.click(screen.getByRole("button", { name: "Open PLAN.md" }));
  expect(post).toHaveBeenCalledWith("showFile", {
    filepath: ".continue/plans/plan-1/PLAN.md",
  });
});

it("starts implementation from the strip with no chat separation links", async () => {
  const saved = new Map<string, Session>();
  const mockIdeMessenger = new MockIdeMessenger();
  mockIdeMessenger.responseHandlers["history/save"] = async (session) => {
    saved.set(session.sessionId, structuredClone(session));
  };
  mockIdeMessenger.responseHandlers["history/load"] = async ({ id }) =>
    saved.get(id)!;
  const { store, user } = await renderWithProviders(<PlanPanel />, {
    mockIdeMessenger,
  });
  await act(async () => {
    store.dispatch(
      newSession({
        sessionId: "planning",
        title: "Planning",
        workspaceDirectory: "",
        mode: "plan",
        history: [
          {
            message: { role: "user", content: "Rename the port setting" },
            contextItems: [],
          },
        ],
        plan: plan({
          markdownPath: undefined,
          status: "draft",
          tasks: [
            {
              id: "task-1",
              title: "Rename",
              description: "Rename it",
              files: [],
              status: "pending",
            },
          ],
        }),
      }),
    );
  });

  await user.click(screen.getByTestId("start-plan-implementation"));
  await waitFor(() => expect(store.getState().session.id).not.toBe("planning"));
  expect(screen.queryByText(/planning chat|implementation chat/i)).toBeNull();
  expect(screen.queryByTestId("start-plan-implementation")).toBeNull();
});

it("shows a changed check and completes the task only when the user accepts it", async () => {
  const { store, user } = await renderWithProviders(<PlanPanel />);
  await act(async () => {
    store.dispatch(
      setPlan(
        plan({
          checkBaseline: "a".repeat(40),
          tasks: [
            {
              id: "task-1",
              title: "Fix total",
              description: "Fix it",
              files: [],
              status: "in_progress",
              check: { command: "npm test", exitCode: 0 },
              checkResult: {
                passed: true,
                failedAttempts: 0,
                review: {
                  diff: "-expect(total).toBe(3)",
                  snapshot: "b".repeat(40),
                },
              },
            },
          ],
        }),
      ),
    );
  });

  expect(
    screen.getByText("passed, but its check was changed"),
  ).toBeInTheDocument();
  expect(screen.getByText("-expect(total).toBe(3)")).toBeInTheDocument();
  await user.click(screen.getByText("Accept and complete task 1"));
  expect(screen.getByText("Done")).toBeInTheDocument();
  expect(store.getState().session.plan).toMatchObject({
    status: "completed",
    checkBaseline: "b".repeat(40),
    tasks: [{ status: "completed" }],
  });
});

it("continues a changed approved plan only after the strip action", async () => {
  const messenger = new MockIdeMessenger();
  const prompts: string[] = [];
  messenger.responseHandlers["llm/compileChat"] = async ({ messages }) => {
    prompts.push(JSON.stringify(messages));
    return {
      compiledChatMessages: messages,
      didPrune: false,
      contextPercentage: 0,
    };
  };
  messenger.llmStreamChat = async function* () {
    yield [{ role: "assistant", content: "On it" }];
    return undefined;
  };
  const { store, user } = await renderWithProviders(<PlanPanel />, {
    mockIdeMessenger: messenger,
  });
  await act(async () => {
    const { config } = store.getState().config;
    const chat = {
      title: "Model",
      model: "claude-3-5-sonnet",
      provider: "anthropic",
      underlyingProviderName: "anthropic",
    };
    store.dispatch(
      updateConfig({
        ...config,
        selectedModelByRole: { ...config.selectedModelByRole, chat },
      }),
    );
    store.dispatch(
      setPlan(
        plan({
          markdownPath: undefined,
          status: "draft",
          approvedAt: undefined,
          planningSessionId: "planning",
          tasks: [
            {
              id: "one",
              title: "Task one",
              description: "Do it",
              files: [],
              status: "completed",
            },
            {
              id: "two",
              title: "Task two",
              description: "Do it twice",
              files: [],
              status: "pending",
            },
          ],
        }),
      ),
    );
  });

  expect(screen.queryByText("Approve changes")).toBeNull();
  expect(prompts).toEqual([]);
  await user.click(screen.getByRole("button", { name: "Continue" }));
  // Task turn plus one bounded continuation: the mock model never
  // marks the task completed, so the runner retries once in-session.
  await waitFor(() => expect(prompts).toHaveLength(2));
  expect(prompts[0]).toContain("Fresh context for plan task 2 of 2");
  expect(prompts[1]).toContain("Continue this same task now");
  expect(prompts[0]).not.toContain("- [x] Task one");
  expect(store.getState().session.plan?.status).toBe("in_progress");
  expect(store.getState().session.plan?.approvedAt).toBeGreaterThan(1);
});

it("builds bottom panel state scoped to the session", () => {
  const state = buildPlanPanelState("session-a", plan(), true);
  expect(state).toMatchObject({
    sessionId: "session-a",
    completed: 1,
    total: 3,
    markdownPath: ".continue/plans/plan-1/PLAN.md",
    showAction: false,
  });
  expect(state.tasks.map((task) => task.status)).toEqual([
    "completed",
    "in_progress",
    "pending",
  ]);
  expect(
    buildPlanPanelState(
      "planning",
      plan({ status: "draft", planningSessionId: "planning" }),
      false,
    ),
  ).toMatchObject({ showAction: true, actionLabel: "Start" });
  expect(
    buildPlanPanelState(
      "task",
      plan({ status: "draft", planningSessionId: "planning" }),
      false,
    ),
  ).toMatchObject({ showAction: true, actionLabel: "Continue" });
  expect(buildPlanPanelState("session-b", undefined, false)).toMatchObject({
    sessionId: "session-b",
    completed: 0,
    total: 0,
    tasks: [],
  });
});
