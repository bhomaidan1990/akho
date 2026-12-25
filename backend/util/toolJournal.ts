import * as fs from "fs";
import type { ContextItem, Session, ToolCall } from "..";
import type {
  McpErrorRecord,
  OperationEffect,
  ToolOperation,
} from "@continuedev/shared/tools/operations";
import { getToolJournalFolderPath, getToolJournalPath } from "./paths";

const SETTLED = ["done", "errored", "canceled"];
const active = new Map<Promise<unknown>, string>();

function writeDurably(file: string, content: string, flag: "a" | "w") {
  const fd = fs.openSync(file, flag, 0o600);
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function append(sessionId: string, entry: Partial<ToolOperation>) {
  fs.mkdirSync(getToolJournalFolderPath(), { recursive: true, mode: 0o700 });
  writeDurably(
    getToolJournalPath(sessionId),
    `\n${JSON.stringify(entry)}`,
    "a",
  );
}

export function readToolJournal(sessionId: string): ToolOperation[] {
  const file = getToolJournalPath(sessionId);
  if (!fs.existsSync(file)) return [];
  const operations = new Map<string, ToolOperation>();
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    let entry: ToolOperation;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    operations.set(
      entry.toolCallId,
      entry.startedAt
        ? entry
        : { ...operations.get(entry.toolCallId)!, ...entry },
    );
  }
  return [...operations.values()];
}

export async function readInterruptedOperations(sessionId: string) {
  await Promise.allSettled(
    [...active].filter(([, id]) => id === sessionId).map(([run]) => run),
  );
  return readToolJournal(sessionId);
}

export function settleToolJournal({ sessionId, history }: Session) {
  const operations = readToolJournal(sessionId);
  const settled = new Set(
    history
      .flatMap((item) => item.toolCallStates ?? [])
      .filter((call) => SETTLED.includes(call.status))
      .map((call) => call.toolCallId),
  );
  const open = operations.filter(({ toolCallId }) => !settled.has(toolCallId));
  if (open.length === operations.length) return;
  const file = getToolJournalPath(sessionId);
  if (open.length === 0) {
    fs.rmSync(file);
    return;
  }
  writeDurably(
    `${file}.tmp`,
    open.map((operation) => JSON.stringify(operation)).join("\n"),
    "w",
  );
  fs.renameSync(`${file}.tmp`, file);
}

export function deleteToolJournal(sessionId?: string) {
  fs.rmSync(
    sessionId ? getToolJournalPath(sessionId) : getToolJournalFolderPath(),
    { recursive: true, force: true },
  );
}

export async function recordOperation<
  T extends {
    contextItems: ContextItem[];
    errorMessage?: string;
    mcpError?: McpErrorRecord;
  },
>(
  sessionId: string,
  toolCall: ToolCall,
  { effect, taskId }: { effect: OperationEffect; taskId?: string },
  run: () => Promise<T>,
): Promise<T | { contextItems: ContextItem[]; errorMessage: string }> {
  try {
    append(sessionId, {
      toolCallId: toolCall.id,
      toolName: toolCall.function.name,
      effect,
      taskId,
      startedAt: Date.now(),
    });
  } catch (error) {
    if (effect === "side-effecting") {
      return {
        contextItems: [],
        errorMessage: `${toolCall.function.name} was not run, because the record needed to recover from an interruption could not be written: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    console.warn("Failed to record the start of a tool call", error);
  }
  const running = run();
  active.set(running, sessionId);
  let result: T;
  try {
    result = await running;
  } finally {
    active.delete(running);
  }
  try {
    append(sessionId, {
      toolCallId: toolCall.id,
      endedAt: Date.now(),
      contextItems: result.contextItems,
      errorMessage: result.errorMessage,
      mcpError: result.mcpError,
    });
  } catch (error) {
    console.warn("Failed to record the end of a tool call", error);
  }
  return result;
}

export interface ToolFailureSummary {
  total: number;
  failures: number;
  byCode: Record<string, number>;
  byServer: Record<string, number>;
  byTool: Record<string, number>;
  retrySafe: number;
  retryUnsafe: number;
  sideEffectUnknown: number;
}

/**
 * Summarize recorded MCP failures (issue #399). Pure over journal
 * entries; old entries without an mcpError record count toward total
 * only, so pre-existing journal files summarize without crashing.
 */
export function summarizeToolFailures(
  operations: readonly ToolOperation[],
): ToolFailureSummary {
  const summary: ToolFailureSummary = {
    total: operations.length,
    failures: 0,
    byCode: {},
    byServer: {},
    byTool: {},
    retrySafe: 0,
    retryUnsafe: 0,
    sideEffectUnknown: 0,
  };
  const increment = (bucket: Record<string, number>, key: string) => {
    bucket[key] = (bucket[key] ?? 0) + 1;
  };
  for (const operation of operations) {
    const record = operation.mcpError;
    if (!record) continue;
    summary.failures += 1;
    increment(summary.byCode, record.code);
    increment(summary.byServer, record.serverId);
    increment(summary.byTool, `${record.serverId}/${record.toolName}`);
    if (record.retrySafe) summary.retrySafe += 1;
    else summary.retryUnsafe += 1;
    if (record.sideEffectUnknown) summary.sideEffectUnknown += 1;
  }
  return summary;
}
