/**
 * Scheduler + headless-run types.
 *
 * Design adapted from aaif-goose/goose scheduler (Apache-2.0):
 * https://github.com/aaif-goose/goose/tree/main/crates/goose/src/scheduler
 * Reimplemented in TypeScript; no goose code copied, no goose branding.
 *
 * Safety defaults (deliberate, do not relax silently):
 * - The scheduler is OFF by default (`enabled: false` in the store) and a
 *   newly created schedule is disabled unless explicitly enabled.
 * - Schedules only fire while the desktop app / engine process that hosts
 *   the scheduler is running. There is no OS daemon/cron integration.
 * - Unattended runs are chat-only: no tools are offered to the model, so
 *   no tool approval is bypassed and MCP workspace trust / tool pinning
 *   are never circumvented. MCP servers still load (or not) through the
 *   normal trust-gated config path; an untrusted workspace `.mcp.json`
 *   is not started for a scheduled run.
 */

export type MissedRunPolicy = "skip" | "run-once";
export type RunTrigger = "scheduled" | "manual" | "cli" | "missed";
export type RunStatus = "running" | "succeeded" | "failed" | "skipped";

export interface Schedule {
  id: string;
  name: string;
  /** 5-field cron expression, local time. */
  cron: string;
  /** Inline prompt. Required for a schedule to run. */
  prompt?: string;
  /** Visible reason this preserved schedule cannot run. */
  unsupportedReason?: string;
  /** Values substituted into {{param}} placeholders in the prompt. */
  params?: Record<string, string>;
  workspaceDir?: string;
  /** Chat model title to prefer; defaults to the selected chat model. */
  modelTitle?: string;
  enabled: boolean;
  missedRunPolicy: MissedRunPolicy;
  timeoutMs: number;
  createdAt: string;
  updatedAt: string;
  lastRunAt?: string;
  nextRunAt?: string;
}

export interface ScheduleRun {
  id: string;
  scheduleId: string | null;
  scheduleName: string;
  trigger: RunTrigger;
  status: RunStatus;
  startedAt: string;
  finishedAt?: string;
  exitCode?: number;
  output?: string;
  error?: string;
  modelTitle?: string;
}

export interface SchedulerAuditEntry {
  at: string;
  event:
    | "scheduler-enabled"
    | "scheduler-disabled"
    | "schedule-created"
    | "schedule-updated"
    | "schedule-deleted"
    | "schedule-enabled"
    | "schedule-disabled"
    | "run-started"
    | "run-succeeded"
    | "run-failed"
    | "run-skipped-overlap"
    | "missed-run-skipped"
    | "missed-run-executed";
  scheduleId?: string;
  detail?: string;
}

export interface SchedulerState {
  version: 1;
  /** Global switch. Default false: nothing fires until turned on. */
  enabled: boolean;
  schedules: Schedule[];
  runs: ScheduleRun[];
  audit: SchedulerAuditEntry[];
}

export interface CreateScheduleInput {
  name: string;
  cron: string;
  prompt?: string;
  params?: Record<string, string>;
  workspaceDir?: string;
  modelTitle?: string;
  enabled?: boolean;
  missedRunPolicy?: MissedRunPolicy;
  timeoutMs?: number;
}

export const DEFAULT_RUN_TIMEOUT_MS = 10 * 60 * 1000;
export const MAX_STORED_RUNS = 200;
export const MAX_AUDIT_ENTRIES = 500;
export const MAX_OUTPUT_CHARS = 100_000;
