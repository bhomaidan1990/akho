import { nextCronRun } from "@continuedev/shared/scheduler/cron";
import { executeHeadlessRun, RunExecutor, scheduleToRunInput } from "./runner";
import { SchedulerStore } from "./store";
import {
  RunTrigger,
  Schedule,
  ScheduleRun,
} from "@continuedev/shared/scheduler/types";

/**
 * In-process scheduler. Fires only while the host process (desktop app /
 * engine) is running — there is deliberately no OS-level daemon, so
 * closing the app pauses schedules. Missed runs are handled on start()
 * per each schedule's missedRunPolicy:
 * - "skip" (default): audit-log the miss, advance to the next future time.
 * - "run-once": execute exactly once for the missed slot, then advance.
 * Overlapping runs of the same schedule are skipped and audit-logged.
 * Nothing fires while the global store switch is off (the default).
 */
export class Scheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly running = new Set<string>();

  constructor(
    private readonly store: SchedulerStore,
    private readonly executor: RunExecutor,
    private readonly tickMs = 10_000,
    private readonly maxConcurrentRuns = 2,
  ) {}

  get isRunning(): boolean {
    return this.timer !== null;
  }

  async start(now: Date = new Date()): Promise<void> {
    if (this.timer) return;
    this.store.reload();
    this.timer = setInterval(() => {
      void this.tick(new Date());
    }, this.tickMs);
    // Do not keep a headless CLI process alive just for the scheduler.
    this.timer.unref?.();
    if (this.store.isEnabled()) {
      await this.handleMissedRuns(now);
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private hasFreeSlot(schedule: Schedule): boolean {
    return (
      this.running.has(schedule.id) ||
      this.running.size < this.maxConcurrentRuns
    );
  }

  private async handleMissedRuns(now: Date): Promise<void> {
    const runs: Promise<ScheduleRun | null>[] = [];
    for (const schedule of this.store.listSchedules()) {
      if (!schedule.enabled || !schedule.nextRunAt) continue;
      if (new Date(schedule.nextRunAt).getTime() > now.getTime()) continue;
      if (schedule.missedRunPolicy === "run-once") {
        if (!this.hasFreeSlot(schedule)) continue;
        this.store.auditEvent({
          event: "missed-run-executed",
          scheduleId: schedule.id,
          detail: `${schedule.name} missed ${schedule.nextRunAt}`,
        });
        runs.push(this.runSchedule(schedule, "missed", now));
      } else {
        this.store.auditEvent({
          event: "missed-run-skipped",
          scheduleId: schedule.id,
          detail: `${schedule.name} missed ${schedule.nextRunAt}`,
        });
        this.store.advanceSchedule(schedule.id, now);
      }
    }
    await Promise.all(runs);
  }

  /** One scheduler pass. Public for tests; the interval calls this. */
  async tick(now: Date = new Date()): Promise<ScheduleRun[]> {
    this.store.reload();
    if (!this.store.isEnabled()) {
      return [];
    }
    const due = this.store
      .listSchedules()
      .filter((schedule) => schedule.enabled)
      .map((schedule) => ({
        schedule,
        next: schedule.nextRunAt
          ? new Date(schedule.nextRunAt)
          : nextCronRun(schedule.cron, now),
      }))
      .filter(({ next }) => next && next.getTime() <= now.getTime())
      .sort((a, b) => a.next!.getTime() - b.next!.getTime());
    const runs: Promise<ScheduleRun | null>[] = [];
    for (const { schedule } of due) {
      if (!this.hasFreeSlot(schedule)) continue;
      runs.push(this.runSchedule(schedule, "scheduled", now));
    }
    return (await Promise.all(runs)).filter((run) => run !== null);
  }

  async runNow(scheduleId: string): Promise<ScheduleRun> {
    const schedule = this.store.getSchedule(scheduleId);
    if (!schedule) {
      throw new Error(`No schedule with id ${scheduleId}`);
    }
    const run = await this.runSchedule(schedule, "manual", new Date());
    if (!run) {
      throw new Error(`Schedule "${schedule.name}" is already running`);
    }
    return run;
  }

  private async runSchedule(
    schedule: Schedule,
    trigger: RunTrigger,
    now: Date,
  ): Promise<ScheduleRun | null> {
    if (this.running.has(schedule.id)) {
      this.store.auditEvent({
        event: "run-skipped-overlap",
        scheduleId: schedule.id,
        detail: schedule.name,
      });
      this.store.recordRun({
        id: `skipped-${schedule.id}-${now.getTime()}`,
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        trigger,
        status: "skipped",
        startedAt: now.toISOString(),
        finishedAt: now.toISOString(),
        exitCode: 0,
        error: "Skipped: previous run still in progress",
      });
      this.store.advanceSchedule(schedule.id, now);
      return null;
    }
    this.running.add(schedule.id);
    try {
      // Advance first so a crash mid-run does not re-fire the same slot
      // and so nextRunAt is correct while the run is in flight.
      this.store.advanceSchedule(schedule.id, now);
      return await executeHeadlessRun(
        this.executor,
        scheduleToRunInput(schedule, trigger),
        (run) => this.store.recordRun(run),
      );
    } finally {
      this.running.delete(schedule.id);
    }
  }
}
