import type { DurableAuditEntry } from "@continuedev/shared/contracts/audit";
import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MockIdeMessenger } from "../../../context/MockIdeMessenger";
import { renderWithProviders } from "../../../util/test/render";
import { PermissionsSection } from "./PermissionsSection";

describe("PermissionsSection", () => {
  it("moves between modes with the keyboard and requires a separate session opt-in", async () => {
    const { user, store } = await renderWithProviders(<PermissionsSection />);
    await user.tab();
    expect(screen.getByRole("radio", { name: "Smart" })).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("radio", { name: "Autonomous" })).toBeChecked();
    expect(store.getState().ui.autonomousOptInSessionId).toBeNull();
    await user.tab();
    await user.keyboard("{Enter}");
    expect(store.getState().ui.autonomousOptInSessionId).toBe(
      store.getState().session.id,
    );
    await user.click(
      screen.getByRole("button", { name: "Revoke session access" }),
    );
    expect(store.getState().ui.autonomousOptInSessionId).toBeNull();
    expect(screen.getByText(/Smart rules apply/)).toBeVisible();
  });

  it("validates, adds and removes a shell deny rule", async () => {
    const { user, store } = await renderWithProviders(<PermissionsSection />);
    const tool = screen.getByLabelText("Tool name");
    await user.type(tool, "read_file");
    await user.selectOptions(screen.getByLabelText("Decision"), "deny");
    await user.type(screen.getByLabelText(/Shell pattern/), "npm run *{Enter}");
    expect(screen.getByRole("alert")).toHaveTextContent(
      /only supported for run_terminal_command/,
    );
    expect(store.getState().ui.permissionRules).toHaveLength(0);
    await user.clear(tool);
    await user.type(tool, "run_terminal_command{Enter}");
    expect(store.getState().ui.permissionRules).toMatchObject([
      {
        toolName: "run_terminal_command",
        decision: "deny",
        argPattern: "npm run *",
      },
    ]);
    await user.click(
      screen.getByRole("button", {
        name: "Remove run_terminal_command npm run *",
      }),
    );
    expect(store.getState().ui.permissionRules).toHaveLength(0);
  });

  it("only describes a zero-row audit as empty after verification succeeds", async () => {
    const mockIdeMessenger = new MockIdeMessenger();
    mockIdeMessenger.responses["audit/list"] = {
      entries: [],
      total: 0,
      verification: { ok: false, checked: 0, error: "Unreadable log" },
    };
    const { user } = await renderWithProviders(<PermissionsSection />, {
      mockIdeMessenger,
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Unreadable log");
    expect(screen.queryByText(/No permission decisions recorded/)).toBeNull();
    expect(screen.queryByText(/Showing 0 of 0/)).toBeNull();
    mockIdeMessenger.responses["audit/list"] = {
      entries: [],
      total: 0,
      verification: { ok: true, checked: 0 },
    };
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(screen.getByText(/No permission decisions recorded/)).toBeVisible();
  });

  it("keeps the audit read-only, newest first, with expandable redacted details and verification failures", async () => {
    const mockIdeMessenger = new MockIdeMessenger();
    const entries = Array.from({ length: 50 }, (_, i): DurableAuditEntry => ({
      seq: i + 1,
      timestamp: i,
      hash: "hash",
      prevHash: "prev",
      toolName: `tool_${i}`,
      mode: "manual",
      risk: "shell",
      reason: "remembered-deny",
      outcome: "denied",
      argSummary: `redacted ${i}`,
    }));
    mockIdeMessenger.responses["audit/list"] = {
      entries,
      total: 150,
      verification: { ok: true, checked: 150 },
    };
    const { user } = await renderWithProviders(<PermissionsSection />, {
      mockIdeMessenger,
    });
    expect(screen.getByText("Chain verified")).toBeVisible();
    const rows = screen.getAllByTestId("permission-audit-entry");
    expect(rows).toHaveLength(50);
    expect(within(rows[0]).getByText("redacted 49")).not.toBeVisible();
    await user.click(within(rows[0]).getByText("tool_49"));
    expect(within(rows[0]).getByText("redacted 49")).toBeVisible();
    expect(entries[0].seq).toBe(1);
    expect(screen.queryByRole("button", { name: /clear/i })).toBeNull();
    mockIdeMessenger.responses["audit/list"] = {
      entries,
      total: 150,
      verification: { ok: false, checked: 12, error: "Hash mismatch" },
    };
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Hash mismatch");
    expect(screen.queryByText("Chain verified")).toBeNull();
    mockIdeMessenger.responseHandlers["audit/list"] = async () => {
      throw new Error("Read failed");
    };
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(screen.getByText(/Read failed/)).toBeVisible();
  });
});
