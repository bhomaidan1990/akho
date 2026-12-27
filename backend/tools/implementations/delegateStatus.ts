import { ContextItem } from "../..";
import { deriveOrchestrationAvailability } from "@continuedev/shared/subagents/orchestrationAvailability";
import { reconcileJournal, WorkerJournal } from "../../subagents/journal";
import { asyncRunRegistry } from "../../subagents/registry";

import { ToolImpl } from ".";

let restoredFromJournal = false;

/**
 * Startup reconciliation, run once per process on first async
 * control use: restore inspectable runs from the durable journal.
 * Restored runs are never rerun and reject cancel and retry.
 */
export function ensureRestoredFromJournal(): void {
  if (restoredFromJournal) {
    return;
  }
  restoredFromJournal = true;
  try {
    asyncRunRegistry.restoreReconciled(reconcileJournal(new WorkerJournal()));
  } catch {
    // A missing or unreadable journal restores nothing; live runs
    // remain authoritative and persistence health reports it.
  }
}

/**
 * Phase C delegate_status: inspect and list are read-only;
 * cancel and retry are mutations gated by tool permission in the
 * tool definition (evaluateToolCallPolicy), so reaching this
 * implementation for those actions means approval was granted.
 */
export const delegateStatusImpl: ToolImpl = async (args, extras) => {
  const availability = deriveOrchestrationAvailability(
    extras.config.experimental ?? {},
  );
  if (!availability.runTrackingAndControl.active) {
    throw new Error(
      `${availability.runTrackingAndControl.explanation} No run action performed.`,
    );
  }
  ensureRestoredFromJournal();
  const record = (args ?? {}) as Record<string, unknown>;
  const action = typeof record.action === "string" ? record.action : undefined;
  const runRef = typeof record.runRef === "string" ? record.runRef : "";
  const workerId = typeof record.workerId === "string" ? record.workerId : "w1";
  const journalHealth = new WorkerJournal().health();
  let payload: unknown;
  if (!runRef || action === "list") {
    payload = { runs: asyncRunRegistry.list(), journalHealth };
  } else if (action === "cancel") {
    payload = {
      cancelled: asyncRunRegistry.cancel(runRef, workerId),
      journalHealth,
    };
  } else if (action === "retry") {
    const eligibility = asyncRunRegistry.retryEligibility(runRef);
    const ref = eligibility.eligible
      ? asyncRunRegistry.retry(runRef)
      : undefined;
    payload = ref
      ? { retried: true, ref, journalHealth }
      : { retried: false, error: eligibility.reason, journalHealth };
  } else if (action === "inspect" || action === undefined) {
    const found = asyncRunRegistry.inspect(runRef);
    payload = found
      ? { ...found, journalHealth }
      : { error: `Unknown run ${runRef}.`, journalHealth };
  } else {
    payload = {
      error: `Unknown delegate_status action ${action}. Use inspect, list, cancel, or retry.`,
      journalHealth,
    };
  }
  const item: ContextItem = {
    name: "Delegate Status",
    description:
      "Async worker run state. Synthesize only from settled typed results; running workers are not completed work. Restored runs are inspectable history, never rerun automatically.",
    content: JSON.stringify(payload),
  };
  return [item];
};
