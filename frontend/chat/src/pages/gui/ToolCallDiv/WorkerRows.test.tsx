import { fireEvent, render, screen } from "@testing-library/react";
import { ToolCallState } from "@continuedev/shared";
import { describe, expect, it, vi } from "vitest";

import { IdeMessengerContext } from "../../../context/IdeMessenger";
import { WorkerRows } from "./WorkerRows";

function stateWithSnapshot(
  workers: unknown[],
  extras: Record<string, unknown> = {},
): ToolCallState {
  return {
    toolCallId: "call-1",
    toolCall: {
      id: "call-1",
      type: "function",
      function: { name: "delegate_research", arguments: "{}" },
    },
    status: "calling",
    parsedArgs: { tasks: [{ title: "Trace", prompt: "trace" }] },
    output: [
      {
        name: "Delegate Research",
        description: "results",
        content: JSON.stringify({
          runId: "run-1",
          createdAt: 1,
          workers,
          ...extras,
        }),
      },
    ],
  } as ToolCallState;
}

const baseWorker = {
  workerId: "w1",
  title: "Trace callers",
  modelTitle: "LFM3 Coder",
  modelLocation: "Local",
  elapsedMs: 5000,
  tokensUsed: 120,
  contextTokens: 900,
  toolsAllowed: ["ls", "grep_search", "submit_result"],
  toolsCalled: ["grep_search"],
  validationFailures: 0,
};

describe("WorkerRows", () => {
  it("shows the exact run-level capacity reason used by the scheduler", () => {
    render(
      <IdeMessengerContext.Provider value={{ request: vi.fn() } as never}>
        <WorkerRows
          toolCallState={stateWithSnapshot([], {
            capacity: {
              schemaVersion: 1,
              kind: "model-host",
              poolKey: "model-host:ssh:remote-host",
              origin: "ssh",
              providerId: "self-hosted",
              capacity: 2,
              status: "trusted",
              reasons: ["Capacity from fresh provider or host limits."],
              source: "provider-api",
              explanation:
                "Capacity 2 for model-host:ssh:remote-host (trusted, source provider-api): Capacity from fresh provider or host limits.",
            },
          })}
        />
      </IdeMessengerContext.Provider>,
    );

    const capacity = screen.getByTestId("worker-capacity-reason");
    expect(capacity).toHaveTextContent("Run capacity: 2 effective lane(s)");
    expect(capacity).toHaveTextContent("model-host:ssh:remote-host");
    expect(capacity).toHaveTextContent(
      "Capacity from fresh provider or host limits",
    );
  });

  it("renders a running worker with cancel that requests cancellation", async () => {
    const request = vi.fn().mockResolvedValue({ cancelled: true });
    render(
      <IdeMessengerContext.Provider value={{ request } as never}>
        <WorkerRows
          toolCallState={stateWithSnapshot([
            { ...baseWorker, status: "running" },
          ])}
        />
      </IdeMessengerContext.Provider>,
    );
    expect(screen.getByText(/Trace callers/)).toBeTruthy();
    expect(screen.getByText(/Running/)).toBeTruthy();
    fireEvent.click(screen.getByText("Cancel"));
    expect(request).toHaveBeenCalledWith("subagents/cancelWorker", {
      runId: "run-1",
      workerId: "w1",
    });
  });

  it("shows a per-worker model decision trace and selected host reservation", () => {
    render(
      <IdeMessengerContext.Provider value={{ request: vi.fn() } as never}>
        <WorkerRows
          toolCallState={stateWithSnapshot([
            {
              ...baseWorker,
              status: "running",
              routing: {
                traceVersion: 1,
                policyVersion: 1,
                modelSetVersion: "v1-12345678",
                modelId: "ssh:gpu-host:model-a",
                source: "automatic",
                origin: "ssh",
                tier: "strong",
                estimatedCost: 0,
                reason:
                  "Selected the strongest eligible SSH model with sufficient context and tool support.",
                excluded: [
                  {
                    modelId: "text-only",
                    reasons: ["tool-use capability missing or unknown"],
                  },
                ],
              },
              scheduling: {
                parallelEnabled: true,
                origin: "ssh",
                resourceLimit: 2,
                poolKey: "model-host:ssh:gpu-host",
                capacityStatus: "trusted",
                usage: {
                  contextTokens: 900,
                  toolCalls: 1,
                  tokens: 120,
                },
              },
            },
          ])}
        />
      </IdeMessengerContext.Provider>,
    );

    const routing = screen.getByTestId("worker-routing-w1");
    expect(routing).toHaveTextContent(
      "Model selection: automatic · ssh · strong",
    );
    fireEvent.click(screen.getByText(/Model selection:/));
    expect(routing).toHaveTextContent("ssh:gpu-host:model-a");
    expect(routing).toHaveTextContent(
      "Selected the strongest eligible SSH model",
    );
    expect(routing).toHaveTextContent(
      "text-only: tool-use capability missing or unknown",
    );
    expect(screen.getByTestId("worker-scheduling-w1")).toHaveTextContent(
      "model-host:ssh:gpu-host",
    );
    expect(screen.getByTestId("worker-scheduling-w1")).toHaveTextContent(
      "origin ssh",
    );
  });

  it("shows cancelled workers gray, never as completed", () => {
    render(
      <IdeMessengerContext.Provider value={{ request: vi.fn() } as never}>
        <WorkerRows
          toolCallState={stateWithSnapshot([
            {
              ...baseWorker,
              status: "cancelled",
              result: {
                schemaVersion: 1,
                status: "cancelled",
                summary: "Cancelled by the user.",
                findings: [],
                filesRead: [],
                blockers: [],
              },
            },
          ])}
        />
      </IdeMessengerContext.Provider>,
    );
    const row = screen.getByTestId("worker-row-w1");
    expect(row.getAttribute("data-status")).toBe("cancelled");
    expect(screen.getByText(/Cancelled/)).toBeTruthy();
    expect(screen.queryByText("Cancel")).toBeNull();
  });

  it("expands detail with evidence and tools", () => {
    render(
      <IdeMessengerContext.Provider value={{ request: vi.fn() } as never}>
        <WorkerRows
          toolCallState={stateWithSnapshot([
            {
              ...baseWorker,
              status: "completed",
              result: {
                schemaVersion: 1,
                status: "completed",
                summary: "Found it",
                findings: [
                  {
                    claim: "dispatch is a switch",
                    evidence: [
                      {
                        path: "backend/tools/callTool.ts",
                        line: 410,
                        observation: "switch",
                      },
                    ],
                  },
                ],
                filesRead: ["backend/tools/callTool.ts"],
                blockers: [],
              },
            },
          ])}
        />
      </IdeMessengerContext.Provider>,
    );
    fireEvent.click(screen.getByText(/Trace callers/));
    expect(screen.getByText(/backend\/tools\/callTool.ts:410/)).toBeTruthy();
    expect(screen.getByText(/Tools called: grep_search/)).toBeTruthy();
  });

  it("shows write diff with apply and reject, apply calls protocol", async () => {
    const request = vi.fn().mockResolvedValue({
      status: "success",
      content: { applied: true, appliedFiles: ["hello.txt"] },
    });
    render(
      <IdeMessengerContext.Provider value={{ request } as never}>
        <WorkerRows
          toolCallState={stateWithSnapshot([
            {
              ...baseWorker,
              status: "completed",
              mode: "write",
              applyState: "pending",
              verificationOutcome: "PASS",
              isolation: {
                workspace: "git-worktree",
                process: "host",
                testExecution: "blocked",
                description:
                  "Git worktree workspace isolation only, not an OS sandbox.",
              },
              diff: {
                baseCommit: "abcdef123456",
                files: [
                  {
                    path: "hello.txt",
                    status: "A",
                    additions: 1,
                    deletions: 0,
                  },
                ],
                patchPreview: "+hello",
              },
            },
          ])}
        />
      </IdeMessengerContext.Provider>,
    );
    expect(screen.getByTestId("worker-diff")).toBeTruthy();
    expect(screen.getByText(/Main tree unchanged/)).toBeTruthy();
    expect(screen.getByTestId("worker-isolation").textContent).toContain(
      "not an OS sandbox",
    );
    expect(screen.getByTestId("worker-isolation").textContent).toContain(
      "blocked",
    );
    fireEvent.click(screen.getByTestId("worker-diff-apply"));
    expect(request).toHaveBeenCalledWith("subagents/applyWorkerDiff", {
      runId: "run-1",
    });
    expect(await screen.findByText(/Applied to main tree/)).toBeTruthy();
  });
});

describe("WorkerRows pending label", () => {
  it("delegate_write waiting approval never says Research worker Queued", () => {
    const state = {
      toolCallId: "c2",
      toolCall: {
        id: "c2",
        type: "function",
        function: { name: "delegate_write", arguments: "{}" },
      },
      status: "generated",
      parsedArgs: {},
    } as never;
    render(
      <IdeMessengerContext.Provider value={{ request: vi.fn() } as never}>
        <WorkerRows toolCallState={state} />
      </IdeMessengerContext.Provider>,
    );
    expect(screen.getByText(/Write worker/)).toBeTruthy();
    expect(screen.getByText(/Waiting for approval/)).toBeTruthy();
    expect(screen.queryByText(/Research worker/)).toBeNull();
  });
});

describe("WorkerRows apply/reject errors (review item 7)", () => {
  const writeWorker = {
    ...baseWorker,
    status: "completed",
    mode: "write",
    applyState: "pending",
    verificationOutcome: "PASS",
    diff: {
      baseCommit: "abcdef123456",
      files: [{ path: "hello.txt", status: "A", additions: 1, deletions: 0 }],
      patchPreview: "+hello",
    },
  };

  it("apply communication failure keeps pending state and allows retry", async () => {
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error("socket closed"))
      .mockResolvedValueOnce({
        status: "success",
        content: { applied: true, appliedFiles: ["hello.txt"] },
      });
    render(
      <IdeMessengerContext.Provider value={{ request } as never}>
        <WorkerRows toolCallState={stateWithSnapshot([writeWorker])} />
      </IdeMessengerContext.Provider>,
    );
    fireEvent.click(screen.getByTestId("worker-diff-apply"));
    expect(await screen.findByText(/still pending/)).toBeTruthy();
    expect(screen.getByTestId("worker-diff-apply")).toBeTruthy();
    fireEvent.click(screen.getByTestId("worker-diff-apply"));
    expect(await screen.findByText(/Applied to main tree/)).toBeTruthy();
  });

  it("apply conflict is shown distinctly and reject failure stays pending", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        status: "success",
        content: {
          applied: false,
          error: "Conflict: main moved from base abc to def.",
        },
      })
      .mockRejectedValueOnce(new Error("down"));
    render(
      <IdeMessengerContext.Provider value={{ request } as never}>
        <WorkerRows toolCallState={stateWithSnapshot([writeWorker])} />
      </IdeMessengerContext.Provider>,
    );
    fireEvent.click(screen.getByTestId("worker-diff-apply"));
    expect(await screen.findByText(/Conflict: main moved/)).toBeTruthy();
    fireEvent.click(screen.getByTestId("worker-diff-reject"));
    expect(
      await screen.findByText(/Reject could not reach the backend/),
    ).toBeTruthy();
    expect(screen.getByTestId("worker-diff-reject")).toBeTruthy();
  });
});

describe("WorkerRows interrupted recovery (second review)", () => {
  it("interrupted write row shows diff and abandon frees the slot", async () => {
    const request = vi.fn().mockResolvedValue({
      status: "success",
      content: { abandoned: true },
    });
    render(
      <IdeMessengerContext.Provider value={{ request } as never}>
        <WorkerRows
          toolCallState={stateWithSnapshot([
            {
              ...baseWorker,
              status: "interrupted",
              mode: "write",
              applyState: "pending",
              diff: {
                baseCommit: "abcdef123456",
                files: [{ path: "partial.txt", status: "A" }],
                patchPreview: "+p",
              },
            },
          ])}
        />
      </IdeMessengerContext.Provider>,
    );
    expect(screen.getByText(/Interrupted write run recovered/)).toBeTruthy();
    expect(screen.getByText(/partial\.txt/)).toBeTruthy();
    fireEvent.click(screen.getByTestId("worker-diff-abandon"));
    expect(request).toHaveBeenCalledWith("subagents/abandonWorkerRun", {
      runId: "run-1",
    });
    expect(
      await screen.findByText(/Abandoned\. Worktree discarded/),
    ).toBeTruthy();
  });

  it("terminal delegate_write without snapshot fetches recovered runs", async () => {
    const request = vi.fn().mockResolvedValue({
      status: "success",
      content: {
        runs: [
          {
            runId: "run-dead",
            title: "Partial task",
            state: "interrupted",
            baseCommit: "abcdef123456",
            createdAt: 1,
            diff: {
              baseCommit: "abcdef123456",
              files: [{ path: "partial.txt", status: "A" }],
              patchPreview: "+p",
            },
          },
        ],
      },
    });
    const state = {
      toolCallId: "c3",
      toolCall: {
        id: "c3",
        type: "function",
        function: { name: "delegate_write", arguments: "{}" },
      },
      status: "canceled",
      parsedArgs: { tasks: [{ title: "Partial task", prompt: "x" }] },
    } as never;
    render(
      <IdeMessengerContext.Provider value={{ request } as never}>
        <WorkerRows toolCallState={state} />
      </IdeMessengerContext.Provider>,
    );
    expect(
      await screen.findByText(/Interrupted write run recovered/),
    ).toBeTruthy();
    expect(request).toHaveBeenCalledWith("subagents/recoveredWriteRuns", {});
    expect(screen.getByTestId("worker-diff-abandon")).toBeTruthy();
  });
  it("shows explicit waiting reason for a blocked plan subtask", () => {
    render(
      <IdeMessengerContext.Provider value={{ request: vi.fn() } as never}>
        <WorkerRows
          toolCallState={stateWithSnapshot([
            {
              ...baseWorker,
              workerId: "b",
              subtaskId: "b",
              title: "Trace workers",
              status: "queued",
              waitingReason:
                "Blocked: dependency a ended as failed, so this subtask cannot start.",
            },
          ])}
        />
      </IdeMessengerContext.Provider>,
    );
    expect(screen.getByTestId("worker-waiting-b")).toBeTruthy();
    expect(screen.getByText(/Blocked: dependency a/)).toBeTruthy();
  });
});

describe("WorkerRows verification checks (issue #19)", () => {
  it("renders PASS FAIL SKIPPED NOT RUN distinctly", () => {
    const check = (id: string, outcome: string) => ({
      schemaVersion: 1,
      id,
      type: "command",
      runId: "run-1",
      attempt: 1,
      revision: "rev1",
      cwd: "/workspace",
      procedureKind: "command",
      procedure: "npm test",
      startedAt: 1,
      endedAt: 2,
      exitStatus: outcome === "PASS" ? 0 : outcome === "FAIL" ? 1 : null,
      outcome,
      evidenceKind:
        outcome === "PASS" || outcome === "FAIL" ? "executed" : "not-executed",
      output: "",
      outputTruncated: false,
      artifactRefs: [],
      required: true,
    });
    render(
      <IdeMessengerContext.Provider value={{ request: vi.fn() } as never}>
        <WorkerRows
          toolCallState={stateWithSnapshot(
            [{ ...baseWorker, status: "completed" }],
            {
              verificationOutcome: "FAIL",
              checks: [
                check("tests", "PASS"),
                check("typecheck", "FAIL"),
                check("diff-scope", "SKIPPED"),
                check("lint", "NOT RUN"),
              ],
            },
          )}
        />
      </IdeMessengerContext.Provider>,
    );
    expect(screen.getByTestId("worker-checks")).toBeTruthy();
    expect(screen.getByTestId("worker-check-tests").dataset.outcome).toBe(
      "PASS",
    );
    expect(screen.getByTestId("worker-check-typecheck").dataset.outcome).toBe(
      "FAIL",
    );
    expect(screen.getByTestId("worker-check-diff-scope").dataset.outcome).toBe(
      "SKIPPED",
    );
    expect(screen.getByTestId("worker-check-lint").dataset.outcome).toBe(
      "NOT RUN",
    );
    expect(screen.getByText(/Verification: FAIL/)).toBeTruthy();
  });
});

describe("WorkerRows repair replan approval", () => {
  it("shows repair count, blocked state, approval, and history", () => {
    render(
      <IdeMessengerContext.Provider value={{ request: vi.fn() } as never}>
        <WorkerRows
          toolCallState={stateWithSnapshot(
            [
              {
                ...baseWorker,
                status: "blocked",
                repairAttempts: 2,
                decisionReason: "Repair limit reached.",
              },
            ],
            {
              repairReplan: {
                schemaVersion: 1,
                repairAttempts: 2,
                replanCount: 1,
                planVersion: 2,
                decisionReason: "Evidence proved scope wrong.",
                approval: {
                  schemaVersion: 1,
                  id: "approval-1",
                  kind: "replan",
                  status: "pending",
                  reasons: ["scope-change"],
                  decisionReason: "Scope changed.",
                  originatingCheckIds: ["evidence"],
                  planVersion: 2,
                  requestedAt: 1,
                  nextAction: "Waiting for explicit approval.",
                },
                history: [
                  {
                    schemaVersion: 1,
                    id: "repair:w1:1:1",
                    subtaskId: "w1",
                    attempt: 1,
                    repairAttempt: 1,
                    failureCategory: "missing-evidence",
                    modelId: "fake",
                    outcome: "still-failing",
                    tokens: 12,
                    latencyMs: 7,
                    checkIds: ["evidence"],
                    provenanceRef: "repair:w1:attempt-1:repair-1",
                    startedAt: 1,
                    endedAt: 2,
                  },
                ],
                blocked: {
                  evidenceCheckIds: ["evidence"],
                  nextAction: "Approve or deny the replan.",
                },
              },
            },
          )}
        />
      </IdeMessengerContext.Provider>,
    );
    expect(screen.getByTestId("worker-repair-replan")).toBeTruthy();
    expect(screen.getByText(/Repair attempts: 2 of 2/)).toBeTruthy();
    expect(screen.getByText(/Replans: 1/)).toBeTruthy();
    expect(
      screen.getByTestId("worker-approval-state").getAttribute("data-status"),
    ).toBe("pending");
    expect(screen.getByText(/BLOCKED. Evidence: evidence/)).toBeTruthy();
    expect(screen.getByText(/missing-evidence, still-failing/)).toBeTruthy();
    expect(screen.getByTestId("worker-repair-w1")).toBeTruthy();
  });
});

describe("WorkerRows scheduling state (issue #23)", () => {
  const scheduling = {
    parallelEnabled: true,
    origin: "cloud",
    resourceLimit: 3,
    poolKey: "model-host:cloud:provider-a",
    capacityStatus: "trusted",
    usage: { contextTokens: 900, toolCalls: 2, tokens: 120 },
  };
  it("distinguishes queued blocked failed cancelled completed with limit and wait reason", () => {
    const statuses = ["queued", "blocked", "failed", "cancelled", "completed"];
    render(
      <IdeMessengerContext.Provider value={{ request: vi.fn() } as never}>
        <WorkerRows
          toolCallState={stateWithSnapshot(
            statuses.map((status, index) => ({
              ...baseWorker,
              workerId: `w${index}`,
              title: `Task ${status}`,
              status,
              scheduling,
              waitingReason:
                status === "queued"
                  ? "Waiting for capacity: pool model-host:cloud:provider-a is full (3/3)."
                  : undefined,
            })),
          )}
        />
      </IdeMessengerContext.Provider>,
    );
    for (const [index, status] of statuses.entries()) {
      expect(
        screen.getByTestId(`worker-row-w${index}`).getAttribute("data-status"),
      ).toBe(status);
      expect(
        screen.getByTestId(`worker-scheduling-w${index}`).textContent,
      ).toContain("resource limit 3");
      expect(
        screen.getByTestId(`worker-scheduling-w${index}`).textContent,
      ).toContain("origin cloud");
      expect(
        screen.getByTestId(`worker-scheduling-w${index}`).textContent,
      ).toContain("cost unknown");
    }
    expect(screen.getByTestId("worker-waiting-w0").textContent).toContain(
      "full (3/3)",
    );
  });

  it("interrupted is never shown as completed", () => {
    render(
      <IdeMessengerContext.Provider value={{ request: vi.fn() } as never}>
        <WorkerRows
          toolCallState={stateWithSnapshot([
            { ...baseWorker, status: "interrupted", scheduling },
          ])}
        />
      </IdeMessengerContext.Provider>,
    );
    expect(
      screen.getByTestId("worker-row-w1").getAttribute("data-status"),
    ).toBe("interrupted");
    expect(screen.getByText(/Interrupted/)).toBeTruthy();
    expect(screen.queryByText(/^Completed$/)).toBeNull();
  });
});

describe("WorkerRows verification-gated Apply (issue #26)", () => {
  it("disables Apply with reason when verification did not pass, Reject stays available", () => {
    const request = vi.fn();
    render(
      <IdeMessengerContext.Provider value={{ request } as never}>
        <WorkerRows
          toolCallState={stateWithSnapshot([
            {
              ...baseWorker,
              status: "completed",
              mode: "write",
              applyState: "pending",
              verificationOutcome: "FAIL",
              applyBlockedReason:
                "Apply unavailable: verification did not pass for this exact diff. Check diff-scope FAILED.",
              diff: {
                baseCommit: "abcdef123456",
                files: [
                  {
                    path: "hello.txt",
                    status: "A",
                    additions: 1,
                    deletions: 0,
                  },
                ],
                patchPreview: "+hello",
              },
            },
          ])}
        />
      </IdeMessengerContext.Provider>,
    );
    const apply = screen.getByTestId("worker-diff-apply") as HTMLButtonElement;
    expect(apply.disabled).toBe(true);
    expect(screen.getByTestId("worker-apply-blocked").textContent).toContain(
      "verification did not pass",
    );
    fireEvent.click(apply);
    expect(request).not.toHaveBeenCalled();
    expect(
      (screen.getByTestId("worker-diff-reject") as HTMLButtonElement).disabled,
    ).toBe(false);
  });
});
