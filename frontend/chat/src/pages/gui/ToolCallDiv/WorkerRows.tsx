import { ToolCallState } from "@continuedev/shared";
import {
  parseWorkerRunSnapshot,
  WorkerSnapshot,
  WorkerStatus,
} from "@continuedev/shared/subagents/workerResult";
import { useContext, useEffect, useMemo, useState } from "react";

import { IdeMessengerContext } from "../../../context/IdeMessenger";

/**
 * Inline Phase A worker rows (issue #418). Rendered inside the
 * delegate_research tool call in the chat transcript. No Agents tab,
 * tray, or worker tab. Live state arrives as partial tool output
 * snapshots, the final snapshot is the tool output itself.
 */

const STATUS_LABEL: Record<WorkerStatus, string> = {
  queued: "Queued",
  running: "Running",
  cancelling: "Cancelling",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
  timed_out: "Timed out",
  budget_exhausted: "Budget exhausted",
  blocked: "Blocked",
  interrupted: "Interrupted",
};

function statusColor(status: WorkerStatus): string {
  switch (status) {
    case "completed":
      return "text-green-500";
    case "running":
    case "cancelling":
      return "text-yellow-500";
    case "failed":
    case "timed_out":
    case "budget_exhausted":
      return "text-red-500";
    case "cancelled":
    case "interrupted":
    case "queued":
    case "blocked":
      return "text-gray-500";
  }
}

function formatElapsed(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) {
    return `${seconds}s`;
  }
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function WorkerRow({
  runId,
  worker,
}: {
  runId: string;
  worker: WorkerSnapshot;
}) {
  const ideMessenger = useContext(IdeMessengerContext);
  const [open, setOpen] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [localApplyState, setApplyState] =
    useState<WorkerSnapshot["applyState"]>();
  const applyState = localApplyState ?? worker.applyState;
  const [applyError, setApplyError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const showWriteSection =
    worker.mode === "write" &&
    (worker.diff !== undefined || worker.status === "interrupted");
  const active =
    worker.status === "queued" ||
    worker.status === "running" ||
    worker.status === "cancelling";
  // Verification gate, issue #26: Apply is unavailable until
  // provenance-backed checks pass for this exact diff. The backend
  // re-assesses before mutation; this only mirrors that state.
  const applyBlockedReason =
    worker.applyBlockedReason ??
    (worker.mode === "write" &&
    worker.diff &&
    worker.diff.files.length > 0 &&
    worker.verificationOutcome !== "PASS"
      ? "Apply unavailable: verification did not pass for this exact diff. Reject or Abandon it, or rerun the write task to produce verified evidence."
      : undefined);

  return (
    <div
      className="rounded-md border border-border px-3 py-2"
      data-testid={`worker-row-${worker.workerId}`}
      data-status={worker.status}
    >
      <div className="flex min-w-0 flex-row items-center gap-2 text-[13px]">
        <span
          className={`h-2 w-2 shrink-0 rounded-full bg-current ${statusColor(worker.status)}`}
          aria-hidden
        />
        <button
          type="button"
          className="min-w-0 flex-1 truncate border-0 bg-transparent p-0 text-left text-foreground"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
        >
          <span className="font-medium">{worker.title}</span>{" "}
          <span className={statusColor(worker.status)}>
            {STATUS_LABEL[worker.status]}
          </span>{" "}
          <span className="text-description">
            {worker.modelTitle} ({worker.modelLocation}) ·{" "}
            {formatElapsed(worker.elapsedMs)} · {worker.tokensUsed} tokens
          </span>
        </button>
        {active && (
          <button
            type="button"
            className="shrink-0 rounded border border-border bg-transparent px-2 py-0.5 text-[12px] text-foreground disabled:opacity-50"
            disabled={cancelling || worker.status === "cancelling"}
            onClick={async () => {
              setCancelling(true);
              try {
                await ideMessenger.request("subagents/cancelWorker", {
                  runId,
                  workerId: worker.workerId,
                });
              } finally {
                setCancelling(false);
              }
            }}
          >
            Cancel
          </button>
        )}
      </div>
      {(worker.repairAttempts ?? 0) > 0 || worker.decisionReason ? (
        <div
          className="mt-1 text-[12px] text-description"
          data-testid={`worker-repair-${worker.workerId}`}
        >
          Repairs: {worker.repairAttempts ?? 0} of 2
          {worker.decisionReason ? `. ${worker.decisionReason}` : ""}
        </div>
      ) : null}
      {worker.scheduling && (
        <div
          className="mt-1 text-[12px] text-description"
          data-testid={`worker-scheduling-${worker.workerId}`}
        >
          {worker.scheduling.parallelEnabled
            ? "Parallel read-only"
            : "Serial (parallel read-only off)"}{" "}
          · origin {worker.scheduling.origin} · resource limit{" "}
          {worker.scheduling.resourceLimit} ({worker.scheduling.poolKey},{" "}
          {worker.scheduling.capacityStatus}) · context{" "}
          {worker.scheduling.usage.contextTokens} tokens ·{" "}
          {worker.scheduling.usage.toolCalls} tool calls ·{" "}
          {worker.scheduling.usage.tokens} tokens · cost{" "}
          {worker.scheduling.usage.costUsd === undefined
            ? "unknown"
            : `$${worker.scheduling.usage.costUsd.toFixed(4)}`}
        </div>
      )}
      {worker.routing && (
        <details
          className="mt-1 text-[12px] text-description"
          data-testid={`worker-routing-${worker.workerId}`}
        >
          <summary className="cursor-pointer">
            Model selection: {worker.routing.source} · {worker.routing.origin}
            {worker.routing.tier ? ` · ${worker.routing.tier}` : ""}
            {worker.routing.estimatedCost !== undefined
              ? ` · estimated ${worker.routing.estimatedCost.toFixed(4)}`
              : ""}
          </summary>
          <div className="bg-list-active-background mt-1 rounded px-2 py-1.5">
            <div className="font-medium text-foreground">
              {worker.routing.modelId}
            </div>
            <div>{worker.routing.reason}</div>
            {worker.routing.excluded.length > 0 && (
              <div className="mt-1">
                Excluded candidates:
                {worker.routing.excluded.map((entry) => (
                  <div key={entry.modelId}>
                    {entry.modelId}: {entry.reasons.join("; ")}
                  </div>
                ))}
              </div>
            )}
          </div>
        </details>
      )}
      {worker.waitingReason && (
        <div
          className="mt-1 text-[12px] text-description"
          data-testid={`worker-waiting-${worker.workerId}`}
        >
          {worker.waitingReason}
        </div>
      )}
      {showWriteSection && (
        <div
          className="mt-2 flex flex-col gap-1 text-[12px]"
          data-testid="worker-diff"
        >
          <div className="text-foreground">
            {worker.status === "interrupted"
              ? "Interrupted write run recovered from its worktree. Review the diff, then apply, reject, or abandon it to free the writer slot. "
              : ""}
            {worker.diff
              ? `Diff against ${worker.diff.baseCommit.slice(0, 9)}: ${worker.diff.files.length} file(s) changed in isolated worktree. Main tree unchanged until you apply.`
              : "No diff could be computed for this run."}
          </div>
          {(worker.diff?.files ?? []).map((file) => (
            <div key={file.path} className="text-description">
              {file.status} {file.path}
              {file.binary ? " (binary)" : ""}
              {file.additions !== undefined
                ? ` +${file.additions} -${file.deletions ?? 0}`
                : ""}
              {file.renamedFrom ? ` (from ${file.renamedFrom})` : ""}
            </div>
          ))}
          {worker.isolation && (
            <div data-testid="worker-isolation">
              Isolation: {worker.isolation.description} Test execution:{" "}
              {worker.isolation.testExecution === "host-approved"
                ? "host-approved, not sandboxed"
                : "blocked"}
              .
            </div>
          )}
          {worker.diff?.patchPreview && (
            <details>
              <summary className="cursor-pointer text-description">
                View diff
              </summary>
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap text-[11px] text-description">
                {worker.diff.patchPreview}
              </pre>
            </details>
          )}
          {worker.checks && worker.checks.length > 0 && (
            <div data-testid="worker-diff-verification">
              Verification: {worker.verificationOutcome ?? "NOT RUN"}
              {worker.checks.map((check) => (
                <div key={check.id} className="text-description">
                  {check.id}: {check.outcome} ({check.evidenceKind})
                  {check.reason ? `. ${check.reason}` : ""}
                </div>
              ))}
            </div>
          )}
          {applyBlockedReason &&
            (applyState === "pending" || applyState === "conflict") && (
              <div
                className="text-yellow-500"
                role="alert"
                data-testid="worker-apply-blocked"
              >
                {applyBlockedReason}
              </div>
            )}
          {applyError && (
            <div className="text-red-500" role="alert">
              {applyError}
            </div>
          )}
          {applyState === "pending" ||
          applyState === "conflict" ||
          (worker.status === "interrupted" && !applyState) ? (
            <div className="flex flex-row gap-2">
              <button
                type="button"
                data-testid="worker-diff-apply"
                className="rounded border border-border bg-transparent px-2 py-0.5 text-[12px] text-foreground disabled:opacity-50"
                disabled={busy || applyBlockedReason !== undefined}
                title={applyBlockedReason}
                onClick={async () => {
                  setBusy(true);
                  try {
                    const result = await ideMessenger.request(
                      "subagents/applyWorkerDiff",
                      { runId },
                    );
                    if (result.status === "success" && result.content.applied) {
                      setApplyState("applied");
                      setApplyError(result.content.cleanupWarning);
                    } else if (result.status === "success") {
                      const message = result.content.error ?? "Apply failed.";
                      // Conflicts need user resolution in the main
                      // tree; other failures keep the pending diff
                      // available for retry.
                      setApplyState(
                        message.startsWith("Conflict:")
                          ? "conflict"
                          : "pending",
                      );
                      setApplyError(message);
                    } else {
                      setApplyState("pending");
                      setApplyError(
                        "Apply could not reach the backend. The diff is still pending; check the connection and retry.",
                      );
                    }
                  } catch {
                    setApplyState("pending");
                    setApplyError(
                      "Apply could not reach the backend. The diff is still pending; check the connection and retry.",
                    );
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Apply to main tree
              </button>
              <button
                type="button"
                data-testid="worker-diff-reject"
                className="rounded border border-border bg-transparent px-2 py-0.5 text-[12px] text-foreground disabled:opacity-50"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    const result = await ideMessenger.request(
                      "subagents/rejectWorkerDiff",
                      { runId },
                    );
                    if (
                      result.status === "success" &&
                      result.content.rejected
                    ) {
                      setApplyState("rejected");
                      setApplyError(undefined);
                    } else if (result.status === "success") {
                      setApplyState("pending");
                      setApplyError(
                        result.content.error ??
                          "Reject failed. The diff is still pending; retry.",
                      );
                    } else {
                      setApplyState("pending");
                      setApplyError(
                        "Reject could not reach the backend. The diff is still pending; check the connection and retry.",
                      );
                    }
                  } catch {
                    setApplyState("pending");
                    setApplyError(
                      "Reject could not reach the backend. The diff is still pending; check the connection and retry.",
                    );
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Reject
              </button>
              <button
                type="button"
                data-testid="worker-diff-abandon"
                className="rounded border border-border bg-transparent px-2 py-0.5 text-[12px] text-foreground disabled:opacity-50"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    const result = await ideMessenger.request(
                      "subagents/abandonWorkerRun",
                      { runId },
                    );
                    if (
                      result.status === "success" &&
                      result.content.abandoned
                    ) {
                      setApplyState("abandoned");
                      setApplyError(undefined);
                    } else if (result.status === "success") {
                      setApplyState("pending");
                      setApplyError(
                        result.content.error ??
                          "Abandon failed. The run still holds the writer slot; retry.",
                      );
                    } else {
                      setApplyState("pending");
                      setApplyError(
                        "Abandon could not reach the backend. The run still holds the writer slot; check the connection and retry.",
                      );
                    }
                  } catch {
                    setApplyState("pending");
                    setApplyError(
                      "Abandon could not reach the backend. The run still holds the writer slot; check the connection and retry.",
                    );
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Abandon
              </button>
            </div>
          ) : (
            <div className="text-description" data-testid="worker-diff-state">
              {applyState === "applied"
                ? "Applied to main tree."
                : applyState === "rejected"
                  ? "Rejected. Worktree discarded."
                  : applyState === "abandoned"
                    ? "Abandoned. Worktree discarded, writer slot freed."
                    : "No changes to apply."}
            </div>
          )}
        </div>
      )}
      {open && (
        <div className="mt-2 flex flex-col gap-1 text-[12px] text-description">
          <div>Context: {worker.contextTokens} tokens</div>
          <div>Tools allowed: {worker.toolsAllowed.join(", ")}</div>
          <div>
            Tools called:{" "}
            {worker.toolsCalled.length
              ? worker.toolsCalled.join(", ")
              : "none yet"}
          </div>
          {worker.validationFailures > 0 && (
            <div>Result validation failures: {worker.validationFailures}</div>
          )}
          {worker.error && <div className="text-red-500">{worker.error}</div>}
          {worker.result && (
            <div className="flex flex-col gap-1 text-foreground">
              <div>{worker.result.summary}</div>
              {worker.result.findings.map((finding, index) => (
                <div key={index}>
                  <div>{finding.claim}</div>
                  {finding.evidence.map((evidence, evidenceIndex) => (
                    <div key={evidenceIndex} className="pl-3 text-description">
                      {evidence.path}
                      {evidence.line ? `:${evidence.line}` : ""}:{" "}
                      {evidence.observation}
                    </div>
                  ))}
                </div>
              ))}
              {worker.result.blockers.map((blocker, index) => (
                <div key={index} className="text-yellow-500">
                  Blocker: {blocker}
                </div>
              ))}
              {worker.result.truncated && (
                <div className="text-description">
                  Result truncated to fit the context cap.
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function WorkerRows({
  toolCallState,
}: {
  toolCallState: ToolCallState;
}) {
  const snapshot = useMemo(() => {
    for (const item of toolCallState.output ?? []) {
      const parsed = parseWorkerRunSnapshot(item.content);
      if (parsed) {
        return parsed;
      }
    }
    return undefined;
  }, [toolCallState.output]);

  const planSubtasks = Array.isArray(
    (toolCallState.parsedArgs?.plan as { subtasks?: unknown[] } | undefined)
      ?.subtasks,
  )
    ? ((toolCallState.parsedArgs?.plan as { subtasks: unknown[] })
        .subtasks as Array<{ objective?: string; dependencies?: string[] }>)
    : [];
  const tasks = Array.isArray(toolCallState.parsedArgs?.tasks)
    ? toolCallState.parsedArgs.tasks
    : planSubtasks.map((subtask) => ({
        title: subtask.objective ?? "Plan subtask",
        waitingReason: subtask.dependencies?.length
          ? `Waiting for dependency ${subtask.dependencies.join(", ")}.`
          : undefined,
      }));

  const ideMessenger = useContext(IdeMessengerContext);
  const [recovered, setRecovered] = useState<WorkerSnapshot[]>();
  const isWrite = toolCallState.toolCall.function?.name === "delegate_write";
  const terminalWithoutSnapshot =
    !snapshot &&
    isWrite &&
    (toolCallState.status === "canceled" ||
      toolCallState.status === "errored" ||
      toolCallState.status === "done");
  useEffect(() => {
    if (!terminalWithoutSnapshot) {
      return;
    }
    let cancelled = false;
    ideMessenger
      .request("subagents/recoveredWriteRuns", {})
      .then((result) => {
        if (cancelled || result.status !== "success") {
          return;
        }
        setRecovered(
          result.content.runs.map((run) => ({
            workerId: run.runId,
            title: run.title,
            status:
              run.state === "pending_approval"
                ? ("completed" as const)
                : ("interrupted" as const),
            modelTitle: "Recovered run",
            modelLocation: run.state,
            elapsedMs: 0,
            tokensUsed: 0,
            contextTokens: 0,
            toolsAllowed: [],
            toolsCalled: [],
            validationFailures: 0,
            error: run.lastError,
            mode: "write" as const,
            diff: run.diff,
            checks: run.checks,
            verificationOutcome: run.verificationOutcome,
            applyBlockedReason: run.applyApplicable
              ? undefined
              : (run.applyBlockedReason ??
                "Apply unavailable: verification did not pass for this exact diff."),
            applyState: "pending" as const,
          })),
        );
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [terminalWithoutSnapshot, ideMessenger]);

  if (!snapshot && recovered && recovered.length > 0) {
    return (
      <div className="flex flex-col gap-2" data-testid="worker-rows-recovered">
        {recovered.map((worker) => (
          <WorkerRow
            key={worker.workerId}
            runId={worker.workerId}
            worker={worker}
          />
        ))}
      </div>
    );
  }

  if (!snapshot) {
    return (
      <div className="flex flex-col gap-2" data-testid="worker-rows-pending">
        {(tasks.length
          ? tasks
          : [
              {
                title:
                  toolCallState.toolCall.function?.name === "delegate_write"
                    ? "Write worker"
                    : "Research worker",
              },
            ]
        ).map(
          (task: { title?: string; waitingReason?: string }, index: number) => (
            <div
              key={index}
              className="rounded-md border border-border px-3 py-2 text-[13px] text-description"
            >
              {task.title ?? `Worker ${index + 1}`} ·{" "}
              {toolCallState.status === "generated"
                ? "Waiting for approval"
                : toolCallState.status === "canceled"
                  ? "Canceled"
                  : "Queued"}
              {task.waitingReason ? ` · ${task.waitingReason}` : ""}
            </div>
          ),
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2" data-testid="worker-rows">
      {snapshot.repairReplan && (
        <div
          className="rounded-md border border-border px-3 py-2 text-[12px]"
          data-testid="worker-repair-replan"
        >
          <div className="font-medium text-foreground">
            Repair attempts: {snapshot.repairReplan.repairAttempts} of 2 per
            task · Replans: {snapshot.repairReplan.replanCount}
            {snapshot.repairReplan.planVersion
              ? ` · Plan version ${snapshot.repairReplan.planVersion}`
              : ""}
          </div>
          {snapshot.repairReplan.decisionReason && (
            <div className="text-description">
              {snapshot.repairReplan.decisionReason}
            </div>
          )}
          {snapshot.repairReplan.approval && (
            <div
              className="text-description"
              data-testid="worker-approval-state"
              data-status={snapshot.repairReplan.approval.status}
            >
              Approval: {snapshot.repairReplan.approval.status}
              {snapshot.repairReplan.approval.reasons.length
                ? ` (${snapshot.repairReplan.approval.reasons.join(", ")})`
                : ""}
              {snapshot.repairReplan.approval.nextAction
                ? `. ${snapshot.repairReplan.approval.nextAction}`
                : ""}
            </div>
          )}
          {snapshot.repairReplan.blocked && (
            <div className="text-yellow-500" data-testid="worker-blocked-state">
              BLOCKED. Evidence:{" "}
              {snapshot.repairReplan.blocked.evidenceCheckIds.join(", ") ||
                "none"}
              . Next action: {snapshot.repairReplan.blocked.nextAction}
            </div>
          )}
          {snapshot.repairReplan.history.map((entry) => (
            <div
              key={entry.id}
              className="text-description"
              data-testid={`worker-repair-history-${entry.id}`}
            >
              Repair {entry.repairAttempt} for {entry.subtaskId ?? "task"}:{" "}
              {entry.failureCategory}, {entry.outcome}, {entry.tokens} tokens,{" "}
              {entry.latencyMs}ms
              {entry.modelId ? `, model ${entry.modelId}` : ""}
              {entry.costUsd !== undefined
                ? `, cost ${entry.costUsd}`
                : ", cost unknown"}
            </div>
          ))}
        </div>
      )}
      {snapshot.checks && snapshot.checks.length > 0 && (
        <div
          className="rounded-md border border-border px-3 py-2 text-[12px]"
          data-testid="worker-checks"
        >
          <div className="font-medium text-foreground">
            Verification: {snapshot.verificationOutcome ?? "NOT RUN"}
          </div>
          {snapshot.checks.map((check) => (
            <div
              key={check.id}
              className="text-description"
              data-testid={`worker-check-${check.id}`}
              data-outcome={check.outcome}
            >
              {check.id}: {check.outcome} ({check.evidenceKind})
              {check.exitStatus !== null ? `, exit ${check.exitStatus}` : ""}
              {check.critic
                ? `, critic ${check.critic.modelId}` +
                  (check.critic.costUsd !== undefined
                    ? `, cost ${check.critic.costUsd}`
                    : ", cost unknown")
                : ""}
              {check.reason ? `. ${check.reason}` : ""}
            </div>
          ))}
        </div>
      )}
      {snapshot.capacity && (
        <div
          className="rounded-md border border-border px-3 py-2 text-[12px]"
          data-testid="worker-capacity-reason"
          role="status"
          aria-live="polite"
        >
          <div className="font-medium text-foreground">
            Run capacity: {snapshot.capacity.capacity} effective lane(s) ·{" "}
            {snapshot.capacity.status}
          </div>
          <div className="text-description">
            {snapshot.capacity.explanation}
          </div>
        </div>
      )}
      {snapshot.workers.map((worker) => (
        <WorkerRow
          key={worker.workerId}
          runId={worker.runId ?? snapshot.runId}
          worker={worker}
        />
      ))}
    </div>
  );
}
