import { act, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MockIdeMessenger } from "../context/MockIdeMessenger";
import { renderWithProviders } from "../util/test/render";
import { RecurringFailureBanner } from "./RecurringFailureBanner";

const empty = {
  mode: "monitor" as const,
  issues: [],
  attentionCount: 0,
  totalEvents: 0,
  corruptLines: 0,
};
const withIssue = {
  mode: "monitor" as const,
  attentionCount: 1,
  totalEvents: 3,
  corruptLines: 0,
  issues: [
    {
      fingerprint: "abc123",
      title: "mcp/tool-failure: VALIDATION_FAILED",
      category: "tool",
      source: "mcp/tool-failure",
      severity: "warning" as const,
      count: 3,
      firstSeen: Date.now() - 1000,
      lastSeen: Date.now(),
      sessionsAffected: 1,
      modelKinds: { unknown: 1 },
      recoveryRate: 0,
      attention: true,
      evidence: [],
    },
  ],
};

describe("RecurringFailureBanner", () => {
  it("refreshes on window focus in addition to mount", async () => {
    const mockIdeMessenger = new MockIdeMessenger();
    mockIdeMessenger.responses["diagnostics/list"] = empty;
    await renderWithProviders(<RecurringFailureBanner />, {
      mockIdeMessenger,
    });
    expect(screen.queryByRole("status")).toBeNull();
    mockIdeMessenger.responses["diagnostics/list"] = withIssue;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(await screen.findByRole("status")).toHaveTextContent(
      /keeps recurring/,
    );
  });
});
