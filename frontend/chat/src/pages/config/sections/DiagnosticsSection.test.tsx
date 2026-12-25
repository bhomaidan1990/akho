import type { DiagnosticsListResult } from "@continuedev/shared/contracts/diagnostics";
import { screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../../../context/MockIdeMessenger";
import { renderWithProviders } from "../../../util/test/render";
import { DiagnosticsSection } from "./DiagnosticsSection";

const issueResult: DiagnosticsListResult = {
  mode: "monitor",
  attentionCount: 1,
  totalEvents: 3,
  corruptLines: 0,
  issues: [
    {
      fingerprint: "abc123",
      title: "mcp/connect: failed to connect",
      category: "tool",
      source: "mcp/connect",
      severity: "warning",
      count: 3,
      firstSeen: Date.now() - 2 * 24 * 60 * 60 * 1000,
      lastSeen: Date.now(),
      sessionsAffected: 3,
      modelKinds: { "local/system-message": 2, "cloud/native-tool": 1 },
      recoveryRate: 0,
      attention: true,
      evidence: [
        {
          id: "event-1",
          timestamp: Date.now(),
          fingerprint: "abc123",
          category: "tool",
          source: "mcp/connect",
          severity: "warning",
          recovery: "user_action_needed",
          message: "failed to connect",
          reason: "MCP_SERVER_UNREACHABLE",
          mcpServerId: "next-ai-draw-io",
          toolName: "create_new_diagram",
          fieldNames: ["xml", "session_id"],
          modelKind: "local/system-message",
        },
      ],
    },
  ],
};

describe("DiagnosticsSection", () => {
  it("shows empty state with local-only privacy text", async () => {
    const mockIdeMessenger = new MockIdeMessenger();
    mockIdeMessenger.responses["diagnostics/list"] = {
      mode: "monitor",
      issues: [],
      attentionCount: 0,
      totalEvents: 0,
      corruptLines: 0,
    };
    await renderWithProviders(<DiagnosticsSection />, { mockIdeMessenger });
    expect(
      await screen.findByText(/No recurring failures recorded/),
    ).toBeVisible();
    expect(screen.getAllByText(/never stored/).length).toBeGreaterThan(0);
    expect(
      screen.getByRole("radio", { name: /Monitor locally/ }),
    ).toBeChecked();
  });

  it("shows clustered issue, evidence, and dismiss works", async () => {
    const mockIdeMessenger = new MockIdeMessenger();
    mockIdeMessenger.responses["diagnostics/list"] = issueResult;
    mockIdeMessenger.responseHandlers["diagnostics/dismiss"] = async () => ({
      ...issueResult,
      attentionCount: 0,
      issues: [
        {
          ...issueResult.issues[0],
          attention: false,
          snoozedUntil: Date.now() + 30 * 24 * 60 * 60 * 1000,
        },
      ],
    });
    const { user } = await renderWithProviders(<DiagnosticsSection />, {
      mockIdeMessenger,
    });
    const row = await screen.findByTestId("diagnostics-issue");
    expect(within(row).getByText(/3 times/)).toBeVisible();
    expect(within(row).getByText(/3 sessions/)).toBeVisible();
    await user.click(within(row).getByRole("button", { name: "Evidence" }));
    expect(within(row).getByText(/user_action_needed/)).toBeVisible();
    expect(within(row).getByText(/next-ai-draw-io/)).toBeVisible();
    expect(within(row).getByText(/create_new_diagram/)).toBeVisible();
    expect(within(row).getByText(/xml/)).toBeVisible();
    expect(within(row).getByText(/session_id/)).toBeVisible();
    await user.click(
      within(row).getByRole("button", { name: "Dismiss for 30 days" }),
    );
    expect(await screen.findByText(/snoozed until/)).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Dismiss for 30 days" }),
    ).toBeNull();
  });

  it("turning monitoring off sends setMode", async () => {
    const mockIdeMessenger = new MockIdeMessenger();
    mockIdeMessenger.responses["diagnostics/list"] = {
      mode: "monitor",
      issues: [],
      attentionCount: 0,
      totalEvents: 0,
      corruptLines: 0,
    };
    let requestedMode: string | undefined;
    mockIdeMessenger.responseHandlers["diagnostics/setMode"] = async (
      input,
    ) => {
      requestedMode = input.mode;
      return {
        mode: input.mode,
        issues: [],
        attentionCount: 0,
        totalEvents: 0,
        corruptLines: 0,
      };
    };
    const { user } = await renderWithProviders(<DiagnosticsSection />, {
      mockIdeMessenger,
    });
    await screen.findByText(/No recurring failures recorded/);
    await user.click(screen.getByRole("radio", { name: /Off/ }));
    expect(requestedMode).toBe("off");
    expect(screen.getByRole("radio", { name: /Off/ })).toBeChecked();
  });

  it("diagnose shows low-confidence report and copy export works", async () => {
    const mockIdeMessenger = new MockIdeMessenger();
    mockIdeMessenger.responses["diagnostics/list"] = issueResult;
    mockIdeMessenger.responses["diagnostics/diagnose"] = {
      fingerprint: "abc123",
      likelyRoot: null,
      rootKind: "insufficient-evidence",
      confidence: "low",
      confidenceReasons: ["Evidence is weak."],
      unknowns: ["Which dependency failed first is unknown."],
      evidence: [
        {
          eventId: "event-1",
          timestamp: Date.now(),
          source: "mcp/connect",
          category: "tool",
          role: "direct",
          summary: "mcp/connect: failed to connect",
        },
      ],
      directFailures: ["mcp/connect: failed to connect"],
      downstreamSymptoms: [],
      firstSeen: Date.now(),
      lastSeen: Date.now(),
      sessionsAffected: 1,
      recoveryRate: 0,
      recoveryWorks: false,
      verificationCheck: "Reproduce once and check the ledger.",
      markdown: "# report",
      githubIssueDraft: "Title: draft",
    };
    mockIdeMessenger.responses["diagnostics/exportReport"] = {
      filename: "diagnostics-report.md",
      content: "# report",
    };
    const { user } = await renderWithProviders(<DiagnosticsSection />, {
      mockIdeMessenger,
    });
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const row = await screen.findByTestId("diagnostics-issue");
    await user.click(within(row).getByRole("button", { name: "Diagnose" }));
    const report = await screen.findByTestId("diagnosis-report");
    expect(within(report).getByText(/low confidence/)).toBeVisible();
    expect(within(report).getByText(/Which dependency/)).toBeVisible();
    expect(within(report).getByText(/Verification check/)).toBeVisible();
    expect(within(report).getByText(/event-1/)).toBeVisible();
    await user.click(
      within(report).getByRole("button", { name: "Copy Markdown report" }),
    );
    expect(writeText).toHaveBeenCalledWith("# report");
    expect(await within(report).findByText("Report copied.")).toBeVisible();
  });

  it("health states, repair preview, approval gating, rollback display", async () => {
    const mockIdeMessenger = new MockIdeMessenger();
    mockIdeMessenger.responses["diagnostics/list"] = {
      mode: "monitor",
      issues: [],
      attentionCount: 0,
      totalEvents: 0,
      corruptLines: 0,
    };
    mockIdeMessenger.responses["diagnostics/health"] = {
      mode: "monitor",
      implementedRepairIds: ["mcp-reconnect"],
      checks: [
        {
          id: "engine",
          title: "Engine reachable",
          status: "PASS",
          timestamp: 1,
          detail: "ok",
        },
        {
          id: "speech-backend",
          title: "Speech backend present",
          status: "FAIL",
          timestamp: 1,
          detail: "none",
        },
        {
          id: "mcp-status",
          title: "MCP server status",
          status: "SKIPPED",
          timestamp: 1,
          detail: "none configured",
        },
        {
          id: "ibus",
          title: "IBus socket connectable",
          status: "NOT RUN",
          timestamp: 1,
          detail: "no probe",
        },
      ],
    };
    mockIdeMessenger.responses["diagnostics/repairPreview"] = {
      repairId: "mcp-reconnect",
      title: "Reconnect MCP server",
      preview: 'Restart the MCP server "echo".',
      previewToken: "token-1",
      healthCheckId: "mcp-status",
    };
    mockIdeMessenger.responses["diagnostics/repairApply"] = {
      repairId: "mcp-reconnect",
      outcome: "rolled-back",
      detail: "Health check failed, previous state restored byte for byte.",
    };
    mockIdeMessenger.responses["diagnostics/setMode"] = {
      mode: "safe-repairs",
      issues: [],
      attentionCount: 0,
      totalEvents: 0,
      corruptLines: 0,
    };
    const { user } = await renderWithProviders(<DiagnosticsSection />, {
      mockIdeMessenger,
    });
    await user.click(
      await screen.findByRole("button", { name: "Run health checks" }),
    );
    const statuses = await screen.findAllByTestId("health-status");
    expect(statuses.map((node) => node.textContent)).toEqual([
      "PASS",
      "FAIL",
      "SKIPPED",
      "NOT RUN",
    ]);
    await user.type(screen.getByLabelText("Repair target"), "echo");
    await user.click(screen.getByRole("button", { name: "Preview repair" }));
    const preview = await screen.findByTestId("repair-preview");
    expect(within(preview).getByText(/Restart the MCP server/)).toBeVisible();
    expect(
      within(preview).getByRole("button", { name: "Approve and apply" }),
    ).toBeDisabled();
    await user.click(screen.getByRole("radio", { name: /Allow safe repairs/ }));
    const apply = within(preview).getByRole("button", {
      name: "Approve and apply",
    });
    expect(apply).toBeEnabled();
    await user.click(apply);
    const result = await screen.findByTestId("repair-result");
    expect(result.textContent).toContain("rolled-back");
    expect(result.textContent).toContain("Previous state was restored");
  });

  it("does not preview a repair with an empty or invalid target", async () => {
    const mockIdeMessenger = new MockIdeMessenger();
    mockIdeMessenger.responses["diagnostics/list"] = {
      mode: "monitor",
      issues: [],
      attentionCount: 0,
      totalEvents: 0,
      corruptLines: 0,
    };
    const previewCalls: unknown[] = [];
    mockIdeMessenger.responseHandlers["diagnostics/repairPreview"] = async (
      input,
    ) => {
      previewCalls.push(input);
      return {
        repairId: "mcp-reconnect",
        title: "Reconnect MCP server",
        preview: 'Restart the MCP server "echo".',
        previewToken: "token-1",
        healthCheckId: "mcp-status",
      };
    };
    const { user } = await renderWithProviders(<DiagnosticsSection />, {
      mockIdeMessenger,
    });
    const previewButton = await screen.findByRole("button", {
      name: "Preview repair",
    });
    expect(previewButton).toBeDisabled();
    expect(
      screen.getByText("Enter an MCP server id to preview this repair."),
    ).toBeVisible();
    await user.type(screen.getByLabelText("Repair target"), "bad id!");
    expect(previewButton).toBeDisabled();
    expect(previewCalls).toHaveLength(0);
    await user.clear(screen.getByLabelText("Repair target"));
    await user.type(screen.getByLabelText("Repair target"), " echo ");
    expect(previewButton).toBeEnabled();
    await user.click(previewButton);
    expect(await screen.findByTestId("repair-preview")).toBeVisible();
    expect(previewCalls).toEqual([
      { repairId: "mcp-reconnect", params: { serverId: "echo" } },
    ]);
  });

  it("filters recurring failures by model kind class (issue 477)", async () => {
    const mockIdeMessenger = new MockIdeMessenger();
    const cloudIssue = {
      ...issueResult.issues[0],
      fingerprint: "cloud456",
      title: "mcp/tool-failure: VALIDATION_FAILED",
      modelKinds: { "cloud/native-tool": 3 },
      evidence: [
        {
          ...issueResult.issues[0].evidence[0],
          id: "event-cloud",
          fingerprint: "cloud456",
          modelKind: "cloud/native-tool" as const,
        },
      ],
    };
    mockIdeMessenger.responses["diagnostics/list"] = {
      ...issueResult,
      issues: [issueResult.issues[0], cloudIssue],
    };
    const { user } = await renderWithProviders(<DiagnosticsSection />, {
      mockIdeMessenger,
    });
    expect(await screen.findAllByTestId("diagnostics-issue")).toHaveLength(2);
    expect(screen.getByText(/local\/system-message \(2\)/)).toBeVisible();
    await user.selectOptions(
      screen.getByLabelText("Model kind"),
      "cloud/native-tool",
    );
    const rows = await screen.findAllByTestId("diagnostics-issue");
    expect(rows).toHaveLength(2);
    await user.selectOptions(
      screen.getByLabelText("Model kind"),
      "local/system-message",
    );
    const localRows = await screen.findAllByTestId("diagnostics-issue");
    expect(localRows).toHaveLength(1);
    expect(localRows[0].textContent).toContain("mcp/connect");
    await user.click(
      within(localRows[0]).getByRole("button", { name: "Evidence" }),
    );
    expect(
      within(localRows[0]).getByText(/model kind local\/system-message/),
    ).toBeVisible();
  });
});
