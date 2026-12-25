import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { getContinueGlobalPath } from "../util/paths";
import { recordFailure } from "../diagnostics/failureLedger";
import { describeError } from "@continuedev/shared/util/errorReport";

import { nextCronRun, parseCron } from "@continuedev/shared/scheduler/cron";
import {
  CreateScheduleInput,
  DEFAULT_RUN_TIMEOUT_MS,
  MAX_AUDIT_ENTRIES,
  MAX_OUTPUT_CHARS,
  MAX_STORED_RUNS,
  Schedule,
  ScheduleRun,
  SchedulerAuditEntry,
  SchedulerState,
} from "@continuedev/shared/scheduler/types";

/**
 * JSON-file store at ~/.continue/scheduler.json (override with
 * CONTINUE_SCHEDULER_PATH, mainly for tests/CLI smoke runs).
 * Writes are atomic (tmp file + rename) and the file is created 0600
 * because prompts/output may contain private workspace content.
 */
export function getSchedulerStorePath(): string {
  return (
    process.env.CONTINUE_SCHEDULER_PATH ??
    path.join(getContinueGlobalPath(), "scheduler.json")
  );
}

function emptyState(): SchedulerState {
  return { version: 1, enabled: false, schedules: [], runs: [], audit: [] };
}

export class SchedulerStore {
  private state: SchedulerState;

  constructor(private readonly filePath: string = getSchedulerStorePath()) {
    this.state = this.readFromDisk();
  }

  private readFromDisk(): SchedulerState {
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<SchedulerState>;
      return {
        version: 1,
        enabled: parsed.enabled === true,
        schedules: Array.isArray(parsed.schedules)
          ? parsed.schedules.map((rawSchedule) => {
              // One-way migration: read a legacy recipe path only at this
              // persistence boundary. Preserve it in the human-readable
              // explanation so users can recreate the schedule, but do not
              // retain executable recipe metadata in the Schedule type.
              const { recipePath, ...schedule } = rawSchedule as Schedule & {
                recipePath?: string;
              };
              return recipePath && !schedule.prompt?.trim()
                ? {
                    ...schedule,
                    enabled: false,
                    nextRunAt: undefined,
                    unsupportedReason: [
                      "Recipes were removed. Original recipe path:",
                      recipePath,
                      "This schedule is unsupported; recreate it with a prompt or delete it.",
                    ].join(" "),
                  }
                : schedule;
            })
          : [],
        runs: Array.isArray(parsed.runs) ? parsed.runs : [],
        audit: Array.isArray(parsed.audit) ? parsed.audit : [],
      };
    } catch {
      // Missing or corrupt file: start from safe defaults (off, empty).
      // A corrupt file is left in place until the next mutation writes.
      return emptyState();
    }
  }

  /** Re-read from disk (another process, e.g. the CLI, may have written). */
  reload(): void {
    this.state = this.readFromDisk();
  }

  private persist(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), {
      mode: 0o600,
    });
    fs.renameSync(tmp, this.filePath);
  }

  private audit(entry: Omit<SchedulerAuditEntry, "at">): void {
    this.state.audit.push({ at: new Date().toISOString(), ...entry });
    if (this.state.audit.length > MAX_AUDIT_ENTRIES) {
      this.state.audit = this.state.audit.slice(-MAX_AUDIT_ENTRIES);
    }
  }

  getState(): SchedulerState {
    return JSON.parse(JSON.stringify(this.state)) as SchedulerState;
  }

  isEnabled(): boolean {
    return this.state.enabled;
  }

  setEnabled(enabled: boolean): SchedulerState {
    this.state.enabled = enabled;
    this.audit({
      event: enabled ? "scheduler-enabled" : "scheduler-disabled",
    });
    // Recompute next runs so enabling does not fire a backlog of stale
    // times except through the explicit missed-run policy on start().
    for (const schedule of this.state.schedules) {
      schedule.nextRunAt =
        schedule.enabled && !schedule.unsupportedReason
          ? (nextCronRun(schedule.cron)?.toISOString() ?? undefined)
          : undefined;
    }
    this.persist();
    return this.getState();
  }

  listSchedules(): Schedule[] {
    return this.getState().schedules;
  }

  getSchedule(id: string): Schedule | undefined {
    return this.state.schedules.find((s) => s.id === id);
  }

  createSchedule(input: CreateScheduleInput): Schedule {
    parseCron(input.cron); // throws with a clear message on bad cron
    if (!input.prompt?.trim()) {
      throw new Error("A schedule needs a prompt");
    }
    const now = new Date().toISOString();
    const enabled = input.enabled === true; // default off per schedule too
    const schedule: Schedule = {
      id: randomUUID(),
      name: input.name.trim() || "Untitled schedule",
      cron: input.cron.trim(),
      prompt: input.prompt,
      params: input.params,
      workspaceDir: input.workspaceDir,
      modelTitle: input.modelTitle,
      enabled,
      missedRunPolicy: input.missedRunPolicy ?? "skip",
      timeoutMs: input.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS,
      createdAt: now,
      updatedAt: now,
      nextRunAt: enabled
        ? (nextCronRun(input.cron)?.toISOString() ?? undefined)
        : undefined,
    };
    this.state.schedules.push(schedule);
    this.audit({
      event: "schedule-created",
      scheduleId: schedule.id,
      detail: `${schedule.name} (${schedule.cron}) enabled=${enabled}`,
    });
    this.persist();
    return { ...schedule };
  }

  updateSchedule(
    id: string,
    patch: Partial<CreateScheduleInput> & { enabled?: boolean },
  ): Schedule {
    const schedule = this.state.schedules.find((s) => s.id === id);
    if (!schedule) {
      throw new Error(`No schedule with id ${id}`);
    }
    if (patch.cron !== undefined) {
      parseCron(patch.cron);
      schedule.cron = patch.cron.trim();
    }
    if (patch.name !== undefined) schedule.name = patch.name;
    if (patch.prompt !== undefined) {
      schedule.prompt = patch.prompt;
      if (patch.prompt.trim()) {
        schedule.unsupportedReason = undefined;
      }
    }
    if (patch.enabled === true && schedule.unsupportedReason) {
      throw new Error(`Schedule is unsupported: ${schedule.unsupportedReason}`);
    }
    if (patch.params !== undefined) schedule.params = patch.params;
    if (patch.workspaceDir !== undefined)
      schedule.workspaceDir = patch.workspaceDir;
    if (patch.modelTitle !== undefined) schedule.modelTitle = patch.modelTitle;
    if (patch.missedRunPolicy !== undefined)
      schedule.missedRunPolicy = patch.missedRunPolicy;
    if (patch.timeoutMs !== undefined) schedule.timeoutMs = patch.timeoutMs;
    const wasEnabled = schedule.enabled;
    if (patch.enabled !== undefined) schedule.enabled = patch.enabled;
    schedule.updatedAt = new Date().toISOString();
    schedule.nextRunAt = schedule.enabled
      ? (nextCronRun(schedule.cron)?.toISOString() ?? undefined)
      : undefined;
    this.audit({
      event:
        patch.enabled !== undefined && patch.enabled !== wasEnabled
          ? schedule.enabled
            ? "schedule-enabled"
            : "schedule-disabled"
          : "schedule-updated",
      scheduleId: id,
      detail: schedule.name,
    });
    this.persist();
    return { ...schedule };
  }

  deleteSchedule(id: string): void {
    const before = this.state.schedules.length;
    this.state.schedules = this.state.schedules.filter((s) => s.id !== id);
    if (this.state.schedules.length === before) {
      throw new Error(`No schedule with id ${id}`);
    }
    this.audit({ event: "schedule-deleted", scheduleId: id });
    this.persist();
  }

  recordRun(run: ScheduleRun): ScheduleRun {
    const stored: ScheduleRun = {
      ...run,
      output: run.output?.slice(0, MAX_OUTPUT_CHARS),
    };
    const wasAlreadyFailed =
      this.state.runs.find((r) => r.id === run.id)?.status === "failed";
    const existing = this.state.runs.findIndex((r) => r.id === run.id);
    if (existing >= 0) {
      this.state.runs[existing] = stored;
    } else {
      this.state.runs.push(stored);
    }
    if (this.state.runs.length > MAX_STORED_RUNS) {
      this.state.runs = this.state.runs.slice(-MAX_STORED_RUNS);
    }
    if (run.status === "running") {
      this.audit({
        event: "run-started",
        scheduleId: run.scheduleId ?? undefined,
        detail: `${run.scheduleName} via ${run.trigger}`,
      });
    } else if (run.status === "succeeded") {
      this.audit({
        event: "run-succeeded",
        scheduleId: run.scheduleId ?? undefined,
        detail: run.scheduleName,
      });
    } else if (run.status === "failed") {
      this.audit({
        event: "run-failed",
        scheduleId: run.scheduleId ?? undefined,
        detail: `${run.scheduleName}: ${run.error ?? "unknown error"}`,
      });
      if (!wasAlreadyFailed) {
        recordFailure({
          report: describeError(
            "scheduler/run",
            new Error(run.error ?? "Scheduled run failed"),
          ),
          recovery: "user_action_needed",
        });
      }
    }
    this.persist();
    return stored;
  }

  /** Mark a schedule as fired at `at` and compute its next fire time. */
  advanceSchedule(id: string, at: Date): void {
    const schedule = this.state.schedules.find((s) => s.id === id);
    if (!schedule) return;
    schedule.lastRunAt = at.toISOString();
    schedule.nextRunAt = schedule.enabled
      ? (nextCronRun(schedule.cron, at)?.toISOString() ?? undefined)
      : undefined;
    this.persist();
  }

  auditEvent(entry: Omit<SchedulerAuditEntry, "at">): void {
    this.audit(entry);
    this.persist();
  }

  listRuns(limit = 50, scheduleId?: string): ScheduleRun[] {
    const runs = scheduleId
      ? this.state.runs.filter((r) => r.scheduleId === scheduleId)
      : this.state.runs;
    return [...runs].reverse().slice(0, limit);
  }
}
