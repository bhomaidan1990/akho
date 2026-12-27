import { act, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { updateConfig } from "../../../redux/slices/configSlice";
import { MockIdeMessenger } from "../../../context/MockIdeMessenger";
import { renderWithProviders } from "../../../util/test/render";
import { UserSettingsSection } from "./UserSettingsSection";

it("exposes decomposition and parallel research settings and persists them", async () => {
  const { user, store, ideMessenger } = await renderWithProviders(
    <UserSettingsSection />,
  );
  const post = vi.spyOn(ideMessenger, "post");
  await user.click(screen.getByText("Show Experimental Settings"));

  const decomposition = screen.getByRole("switch", {
    name: "Enable task decomposition",
  });
  const parallelResearch = screen.getByRole("switch", {
    name: "Run independent research-plan subtasks in parallel",
  });
  expect(decomposition).toHaveAttribute("aria-checked", "false");
  expect(parallelResearch).toHaveAttribute("aria-checked", "false");

  await user.click(decomposition);
  expect(
    store.getState().config.config.experimental?.enableDecompositionPlanning,
  ).toBe(true);
  expect(post).toHaveBeenLastCalledWith("config/updateSharedConfig", {
    enableDecompositionPlanning: true,
  });

  await user.click(parallelResearch);
  expect(
    store.getState().config.config.experimental?.enableParallelReadOnlyWorkers,
  ).toBe(true);
  expect(post).toHaveBeenLastCalledWith("config/updateSharedConfig", {
    enableParallelReadOnlyWorkers: true,
  });
  expect(decomposition).toHaveAttribute(
    "aria-describedby",
    expect.stringContaining("orchestration-status-write-plan-decomposition"),
  );
  expect(parallelResearch).toHaveAttribute(
    "aria-describedby",
    expect.stringContaining(
      "orchestration-status-parallel-plan-research orchestration-runtime-research-capacity",
    ),
  );

  await user.click(parallelResearch);
  expect(
    store.getState().config.config.experimental?.enableParallelReadOnlyWorkers,
  ).toBe(false);
  expect(post).toHaveBeenLastCalledWith("config/updateSharedConfig", {
    enableParallelReadOnlyWorkers: false,
  });
  await user.click(decomposition);
  expect(
    store.getState().config.config.experimental?.enableDecompositionPlanning,
  ).toBe(false);
  expect(post).toHaveBeenLastCalledWith("config/updateSharedConfig", {
    enableDecompositionPlanning: false,
  });
});

it("explains unavailable orchestration capabilities when prerequisites are off", async () => {
  const { user } = await renderWithProviders(<UserSettingsSection />);
  await user.click(screen.getByText("Show Experimental Settings"));
  const status = screen.getByRole("region", {
    name: "Effective orchestration state",
  });

  expect(status).toHaveTextContent("Research-plan decomposition");
  expect(status).toHaveTextContent("Task decomposition is off");
  expect(status).toHaveTextContent("Parallel research-plan subtasks");
  expect(status).toHaveTextContent("Parallel research-plan subtasks require");
  expect(status).toHaveTextContent("Parallel write scheduling");
  expect(status).toHaveTextContent("Parallel writing is off");
});

it("shows write-plan decomposition as available for a write-only configuration", async () => {
  const { user, store } = await renderWithProviders(<UserSettingsSection />);
  await act(async () => {
    const config = store.getState().config.config;
    store.dispatch(
      updateConfig({
        ...config,
        experimental: {
          ...config.experimental,
          enableSubagentsPhaseB: true,
          enableDecompositionPlanning: true,
        },
      }),
    );
  });
  await user.click(screen.getByText("Show Experimental Settings"));

  const status = screen.getByRole("region", {
    name: "Effective orchestration state",
  });
  const writePlan = screen.getByText("Write-plan decomposition").closest("li");
  const researchPlan = screen
    .getByText("Research-plan decomposition")
    .closest("li");

  if (!writePlan || !researchPlan) {
    throw new Error("Expected both write-plan and research-plan status rows");
  }
  expect(writePlan).toHaveTextContent("Available");
  expect(writePlan).toHaveTextContent(
    "Validated write plans can use isolated worktrees",
  );
  expect(researchPlan).toHaveTextContent("Needs prerequisite");
  expect(researchPlan).toHaveTextContent("requires read-only research workers");
  expect(status).toHaveTextContent("Host test execution");
  expect(status).toHaveTextContent("Parallel write scheduling");
  expect(
    screen.getByText(
      /Parallel write batches are capped at 2 concurrent writer/,
    ),
  ).toBeInTheDocument();
  expect(
    screen.getByText(
      /Regular multi-task research batches cannot start because read-only research workers are off/,
    ),
  ).toBeInTheDocument();
});

it("announces each effective capability independently and distinguishes serial execution from off", async () => {
  const { user, store } = await renderWithProviders(<UserSettingsSection />);
  await act(async () => {
    const config = store.getState().config.config;
    store.dispatch(
      updateConfig({
        ...config,
        experimental: {
          ...config.experimental,
          enableSubagentsPhaseA: true,
          enableDecompositionPlanning: true,
          enableParallelReadOnlyWorkers: false,
          enableSubagentsPhaseB: true,
          enableSubagentsPhaseC: true,
          enableSubagentsPhaseBTestExecution: true,
          subagentsMaxWriters: 1,
        },
      }),
    );
  });
  await user.click(screen.getByText("Show Experimental Settings"));

  const statusList = screen.getByRole("list", {
    name: "Orchestration capability states",
  });
  const rows = statusList.querySelectorAll('li[role="status"]');
  expect(rows).toHaveLength(10);
  for (const row of Array.from(rows)) {
    expect(row).toHaveAttribute("aria-live", "polite");
    expect(row).toHaveAttribute("aria-atomic", "true");
  }

  const parallelResearch = screen
    .getByText("Parallel research-plan subtasks")
    .closest("li");
  const parallelWriters = screen
    .getByText("Parallel write scheduling")
    .closest("li");
  expect(parallelResearch).toHaveTextContent("Serial");
  expect(parallelResearch).toHaveTextContent(
    "eligible independent subtasks still run serially",
  );
  expect(parallelWriters).toHaveTextContent("Serial");
  expect(parallelWriters).toHaveTextContent("writer cap is 1");

  expect(
    screen.getByRole("switch", { name: "Enable isolated write workers" }),
  ).toHaveAttribute(
    "aria-describedby",
    expect.stringContaining(
      "orchestration-status-write-workers orchestration-status-write-plan-decomposition",
    ),
  );
  expect(
    screen.getByRole("switch", {
      name: "Allow write workers to run tests (host execution)",
    }),
  ).toHaveAttribute("aria-describedby", "orchestration-status-host-tests");
  expect(
    screen.getByRole("switch", {
      name: "Enable async research, run tracking, and parallel writers",
    }),
  ).toHaveAttribute(
    "aria-describedby",
    expect.stringContaining(
      "orchestration-status-async-research orchestration-status-run-tracking",
    ),
  );
});

it("keeps web search out of the user settings page", async () => {
  await renderWithProviders(<UserSettingsSection />);
  expect(screen.getByText("Show Session Tabs")).toBeInTheDocument();
  expect(screen.queryByText(/Web Search/i)).not.toBeInTheDocument();
  expect(
    screen.queryByRole("option", { name: /DDGS/ }),
  ).not.toBeInTheDocument();
});

it("tool output compression is on by default and saves turning it off and on", async () => {
  const { user, store, ideMessenger } = await renderWithProviders(
    <UserSettingsSection />,
  );
  const post = vi.spyOn(ideMessenger, "post");
  const toggle = screen.getByRole("switch", { name: "Compress Tool Outputs" });
  expect(toggle).toHaveAttribute("aria-checked", "true");
  await user.click(toggle);
  expect(toggle).toHaveAttribute("aria-checked", "false");
  expect(
    store.getState().config.config.experimental?.toolOutputCompression,
  ).toEqual({ enabled: false });
  expect(post).toHaveBeenLastCalledWith("config/updateSharedConfig", {
    enableToolOutputCompression: false,
  });
  await user.click(toggle);
  expect(toggle).toHaveAttribute("aria-checked", "true");
  expect(post).toHaveBeenLastCalledWith("config/updateSharedConfig", {
    enableToolOutputCompression: true,
  });
});

it("keeps the skill catalog off until the user turns it on", async () => {
  const { user, store, ideMessenger } = await renderWithProviders(
    <UserSettingsSection />,
  );
  const post = vi.spyOn(ideMessenger, "post");
  const toggle = screen.getByRole("switch", { name: "Search Skill Catalog" });
  expect(toggle).toHaveAttribute("aria-checked", "false");
  await user.click(toggle);
  expect(toggle).toHaveAttribute("aria-checked", "true");
  expect(store.getState().config.config.experimental?.enableSkillCatalog).toBe(
    true,
  );
  expect(post).toHaveBeenLastCalledWith("config/updateSharedConfig", {
    enableSkillCatalog: true,
  });
});

it("turns auto-compact off and changes when it runs", async () => {
  const { user, ideMessenger } = await renderWithProviders(
    <UserSettingsSection />,
  );
  const post = vi.spyOn(ideMessenger, "post");
  await user.click(screen.getByRole("button", { name: "80%" }));
  await user.click(await screen.findByRole("option", { name: "90%" }));
  expect(post).toHaveBeenLastCalledWith("config/updateSharedConfig", {
    autoCompactThresholdPercent: 90,
  });
  await user.click(screen.getByRole("switch", { name: "Auto-compact" }));
  expect(post).toHaveBeenLastCalledWith("config/updateSharedConfig", {
    autoCompactEnabled: false,
  });
  expect(screen.getByRole("button", { name: "90%" })).toBeDisabled();
});

it("complex requests preference saves globally, legacy off defaults to Ask", async () => {
  const { user, store, ideMessenger } = await renderWithProviders(
    <UserSettingsSection />,
  );
  const post = vi.spyOn(ideMessenger, "post");
  await act(async () => {
    const config = store.getState().config.config;
    store.dispatch(
      updateConfig({ ...config, ui: { ...config.ui, suggestPlan: false } }),
    );
  });
  await user.click(screen.getByText("Show Experimental Settings"));
  await user.click(screen.getByRole("button", { name: "Ask" }));
  await user.click(await screen.findByRole("option", { name: "Always" }));
  expect(post).toHaveBeenLastCalledWith("config/updateSharedConfig", {
    planSwitchPreference: "always",
    suggestPlan: true,
  });
  expect(store.getState().config.config.ui?.planSwitchPreference).toBe(
    "always",
  );
});

it("displays selected-model origin and effective capacities returned by dispatch policy", async () => {
  const mockIdeMessenger = new MockIdeMessenger();
  const remoteCapacity = {
    schemaVersion: 1 as const,
    kind: "model-host" as const,
    poolKey: "model-host:ssh:remote-host",
    origin: "ssh" as const,
    providerId: "self-hosted",
    capacity: 2,
    status: "trusted" as const,
    reasons: ["Capacity from fresh provider or host limits."],
    source: "provider-api",
    explanation:
      "Capacity 2 for model-host:ssh:remote-host (trusted, source provider-api): Capacity from fresh provider or host limits.",
  };
  mockIdeMessenger.responses["subagents/getOrchestrationState"] = {
    selectedModel: {
      title: "Remote Ollama",
      origin: "ssh",
    },
    research: {
      configuredLimit: 3,
      effectiveConcurrency: 2,
      capacity: remoteCapacity,
      explanation:
        "Effective research concurrency: 2 of 3. " + remoteCapacity.explanation,
    },
    writes: {
      configuredLimit: 2,
      effectiveConcurrency: 2,
      capacity: remoteCapacity,
      explanation:
        "Effective write concurrency: 2 of 2. " + remoteCapacity.explanation,
    },
  };

  const { user } = await renderWithProviders(<UserSettingsSection />, {
    mockIdeMessenger,
  });
  await user.click(screen.getByText("Show Experimental Settings"));

  expect(
    await screen.findByText("Remote Ollama · origin ssh"),
  ).toBeInTheDocument();
  expect(
    screen.getByText(/Effective research concurrency: 2 of 3/),
  ).toBeInTheDocument();
  expect(
    screen.getByText(/Effective write concurrency: 2 of 2/),
  ).toBeInTheDocument();
  expect(screen.getAllByText(/model-host:ssh:remote-host/).length).toBe(2);
  expect(
    screen.getByRole("switch", { name: "Enable read-only research workers" }),
  ).toHaveAttribute(
    "aria-describedby",
    expect.stringContaining("orchestration-runtime-research-capacity"),
  );
});
