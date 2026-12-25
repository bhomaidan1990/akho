import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runSchedulerCli } from "./cli";
import {
  describeCron,
  isValidCron,
  nextCronRun,
  parseCron,
} from "@continuedev/shared/scheduler/cron";
import { createMockExecutor, RunExecutor, substituteParams } from "./runner";
import { Scheduler } from "./scheduler";
import { SchedulerStore } from "./store";

let tmpDir: string;
let store: SchedulerStore;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "continue-scheduler-"));
  store = new SchedulerStore(path.join(tmpDir, "scheduler.json"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("cron parser", () => {
  it("every minute fires at the next minute", () => {
    const next = nextCronRun("* * * * *", new Date(2026, 0, 5, 10, 30, 45));
    expect(next).toEqual(new Date(2026, 0, 5, 10, 31, 0));
  });

  it("steps, ranges, lists and names", () => {
    expect(
      nextCronRun("*/15 9-17 * * MON-FRI", new Date(2026, 0, 5, 9, 7)),
    ).toEqual(new Date(2026, 0, 5, 9, 15)); // 2026-01-05 is a Monday
    expect(nextCronRun("0 0 1 JAN *", new Date(2026, 5, 1))).toEqual(
      new Date(2027, 0, 1, 0, 0),
    );
    expect(nextCronRun("30 8 * * 0", new Date(2026, 0, 5))).toEqual(
      new Date(2026, 0, 11, 8, 30),
    ); // Sunday, 0 == 7
    expect(nextCronRun("30 8 * * 7", new Date(2026, 0, 5))).toEqual(
      new Date(2026, 0, 11, 8, 30),
    );
  });

  it("day-of-month / day-of-week OR semantics", () => {
    // 13th of month OR Friday: from Mon 2026-01-05, Friday 9th wins.
    expect(nextCronRun("0 0 13 * 5", new Date(2026, 0, 5))).toEqual(
      new Date(2026, 0, 9, 0, 0),
    );
  });

  it("leap day and impossible dates", () => {
    expect(nextCronRun("0 0 29 2 *", new Date(2027, 0, 1))).toEqual(
      new Date(2028, 1, 29, 0, 0),
    );
    expect(nextCronRun("0 0 30 2 *", new Date(2026, 0, 1))).toBeNull();
  });

  it("rejects invalid expressions", () => {
    for (const bad of [
      "",
      "* * * *",
      "61 * * * *",
      "* 24 * * *",
      "*/0 * * * *",
      "a b c d e",
      "5-1 * * * *",
      "* * * * FUNDAY",
    ]) {
      expect(isValidCron(bad), bad).toBe(false);
      expect(() => parseCron(bad)).toThrow();
    }
    expect(describeCron("* * * * *")).toBe("Every minute");
  });
});

describe("store defaults and persistence", () => {
  it("scheduler and new schedules are off by default", () => {
    expect(store.isEnabled()).toBe(false);
    const schedule = store.createSchedule({
      name: "hi",
      cron: "* * * * *",
      prompt: "hello",
    });
    expect(schedule.enabled).toBe(false);
    expect(schedule.nextRunAt).toBeUndefined();
    expect(schedule.missedRunPolicy).toBe("skip");
  });

  it("persists across instances and audit-logs mutations", () => {
    const schedule = store.createSchedule({
      name: "hi",
      cron: "0 9 * * *",
      prompt: "hello",
      enabled: true,
    });
    store.setEnabled(true);
    const reopened = new SchedulerStore(path.join(tmpDir, "scheduler.json"));
    expect(reopened.isEnabled()).toBe(true);
    expect(reopened.getSchedule(schedule.id)?.name).toBe("hi");
    const events = reopened.getState().audit.map((a) => a.event);
    expect(events).toContain("schedule-created");
    expect(events).toContain("scheduler-enabled");
  });

  it("migrates legacy recipe schedules to disabled unsupported entries", () => {
    const file = path.join(tmpDir, "scheduler.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        enabled: true,
        runs: [],
        audit: [],
        schedules: [
          {
            id: "legacy",
            name: "Nightly",
            cron: "0 9 * * *",
            recipePath: "/tmp/nightly.yaml",
            enabled: true,
            missedRunPolicy: "run-once",
            timeoutMs: 1000,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            nextRunAt: "2026-01-02T09:00:00.000Z",
          },
        ],
      }),
    );
    const migrated = new SchedulerStore(file).getSchedule("legacy") as any;
    expect(migrated.enabled).toBe(false);
    expect(migrated.nextRunAt).toBeUndefined();
    expect(migrated).not.toHaveProperty("recipePath");
    expect(migrated.unsupportedReason).toContain("/tmp/nightly.yaml");
    expect(() =>
      new SchedulerStore(file).updateSchedule("legacy", { enabled: true }),
    ).toThrow(/unsupported/);
  });

  it("requires a prompt", () => {
    expect(() =>
      store.createSchedule({ name: "x", cron: "* * * * *" }),
    ).toThrow(/needs a prompt/);
    expect(() =>
      store.createSchedule({ name: "x", cron: "nope", prompt: "p" }),
    ).toThrow();
  });
});

describe("prompt param substitution", () => {
  it("substitutes known params and leaves unknown ones visible", () => {
    expect(
      substituteParams("Summarize {{topic}} and {{missing}}", {
        topic: "git log",
      }),
    ).toBe("Summarize git log and {{missing}}");
    expect(substituteParams("plain")).toBe("plain");
  });
});

describe("scheduler firing", () => {
  it("every-minute schedule runs and records history + output", async () => {
    store.setEnabled(true);
    const schedule = store.createSchedule({
      name: "minutely",
      cron: "* * * * *",
      prompt: "ping",
      enabled: true,
    });
    const scheduler = new Scheduler(store, createMockExecutor());
    const due = new Date(schedule.nextRunAt as string);
    const fired = await scheduler.tick(due);
    expect(fired).toHaveLength(1);
    expect(fired[0].status).toBe("succeeded");
    expect(fired[0].output).toBe("MOCK: ping");
    expect(fired[0].exitCode).toBe(0);
    const history = store.listRuns(10, schedule.id);
    expect(history[0].output).toBe("MOCK: ping");
    // Next slot advanced exactly one minute.
    expect(store.getSchedule(schedule.id)?.nextRunAt).toBe(
      new Date(due.getTime() + 60_000).toISOString(),
    );
  });

  it("does not fire while globally off or schedule disabled", async () => {
    const schedule = store.createSchedule({
      name: "off",
      cron: "* * * * *",
      prompt: "ping",
      enabled: true,
    });
    const scheduler = new Scheduler(store, createMockExecutor());
    expect(await scheduler.tick(new Date())).toEqual([]);
    store.setEnabled(true);
    store.updateSchedule(schedule.id, { enabled: false });
    expect(await scheduler.tick(new Date(Date.now() + 3_600_000))).toEqual([]);
    expect(store.listRuns()).toEqual([]);
  });

  it("missed-run skip policy audit-logs and advances without running", async () => {
    store.setEnabled(true);
    const schedule = store.createSchedule({
      name: "missed",
      cron: "0 9 * * *",
      prompt: "ping",
      enabled: true,
      missedRunPolicy: "skip",
    });
    // Simulate downtime: next run is in the past.
    const raw = JSON.parse(
      fs.readFileSync(path.join(tmpDir, "scheduler.json"), "utf8"),
    );
    raw.schedules[0].nextRunAt = new Date(Date.now() - 3_600_000).toISOString();
    fs.writeFileSync(path.join(tmpDir, "scheduler.json"), JSON.stringify(raw));
    store.reload();

    const scheduler = new Scheduler(store, createMockExecutor());
    await scheduler.start(new Date());
    scheduler.stop();
    expect(store.listRuns(10, schedule.id)).toEqual([]);
    expect(
      store.getState().audit.some((a) => a.event === "missed-run-skipped"),
    ).toBe(true);
    expect(
      new Date(store.getSchedule(schedule.id)?.nextRunAt as string).getTime(),
    ).toBeGreaterThan(Date.now());
  });

  it("missed-run run-once policy executes exactly once on start", async () => {
    store.setEnabled(true);
    const schedule = store.createSchedule({
      name: "catch-up",
      cron: "0 9 * * *",
      prompt: "ping",
      enabled: true,
      missedRunPolicy: "run-once",
    });
    const raw = JSON.parse(
      fs.readFileSync(path.join(tmpDir, "scheduler.json"), "utf8"),
    );
    raw.schedules[0].nextRunAt = new Date(
      Date.now() - 86_400_000,
    ).toISOString();
    fs.writeFileSync(path.join(tmpDir, "scheduler.json"), JSON.stringify(raw));
    store.reload();

    const scheduler = new Scheduler(store, createMockExecutor());
    await scheduler.start(new Date());
    scheduler.stop();
    const runs = store.listRuns(10, schedule.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].trigger).toBe("missed");
    expect(runs[0].status).toBe("succeeded");
  });

  function blockingExecutor() {
    const started: string[] = [];
    const finish = new Map<string, () => void>();
    const executor: RunExecutor = {
      label: "blocking",
      execute: ({ prompt }) => {
        started.push(prompt);
        return new Promise((resolve) => {
          finish.set(prompt, () =>
            resolve({ output: prompt, modelTitle: "blocking" }),
          );
        });
      },
    };
    return { executor, finish, started };
  }

  function createDueSchedules(...prompts: string[]) {
    store.setEnabled(true);
    for (const prompt of prompts) {
      store.createSchedule({
        name: prompt,
        cron: "* * * * *",
        prompt,
        enabled: true,
      });
    }
    return new Date(Date.now() + 120_000);
  }

  it("a blocked schedule does not delay another due schedule", async () => {
    const due = createDueSchedules("slow", "fast");
    const { executor, finish, started } = blockingExecutor();
    const pass = new Scheduler(store, executor).tick(due);
    await vi.waitFor(() => expect(started).toEqual(["slow", "fast"]));
    finish.get("fast")!();
    await vi.waitFor(() =>
      expect(
        store.listRuns().find((run) => run.scheduleName === "fast")?.status,
      ).toBe("succeeded"),
    );
    finish.get("slow")!();
    expect(await pass).toHaveLength(2);
  });

  it("keeps a due schedule waiting until a run slot is free", async () => {
    const due = createDueSchedules("first", "second", "third");
    const { executor, finish, started } = blockingExecutor();
    const scheduler = new Scheduler(store, executor);
    const pass = scheduler.tick(due);
    await vi.waitFor(() => expect(started).toEqual(["first", "second"]));
    finish.get("first")!();
    finish.get("second")!();
    await pass;
    const nextPass = scheduler.tick(due);
    await vi.waitFor(() =>
      expect(started).toEqual(["first", "second", "third"]),
    );
    finish.get("third")!();
    expect(await nextPass).toHaveLength(1);
  });

  it("a later tick skips a schedule that is still running", async () => {
    const due = createDueSchedules("slow");
    const { executor, finish, started } = blockingExecutor();
    const scheduler = new Scheduler(store, executor);
    const pass = scheduler.tick(due);
    await vi.waitFor(() => expect(started).toEqual(["slow"]));
    expect(await scheduler.tick(new Date(due.getTime() + 60_000))).toEqual([]);
    finish.get("slow")!();
    await pass;
    expect(started).toEqual(["slow"]);
    expect(
      store
        .listRuns()
        .map((run) => run.status)
        .sort(),
    ).toEqual(["skipped", "succeeded"]);
  });

  it("a blocked missed run does not stop later ticks", async () => {
    createDueSchedules("slow");
    const [schedule] = store.listSchedules();
    store.updateSchedule(schedule.id, { missedRunPolicy: "run-once" });
    const { executor, finish, started } = blockingExecutor();
    const scheduler = new Scheduler(store, executor);
    const start = scheduler.start(new Date(Date.now() + 120_000));
    await vi.waitFor(() => expect(started).toEqual(["slow"]));
    expect(scheduler.isRunning).toBe(true);
    finish.get("slow")!();
    await start;
    scheduler.stop();
  });

  it("prompt schedule substitutes params when it runs", async () => {
    store.setEnabled(true);
    store.createSchedule({
      name: "prompt",
      cron: "* * * * *",
      prompt: "From prompt {{x}}",
      params: { x: "42" },
      enabled: true,
    });
    const scheduler = new Scheduler(store, createMockExecutor());
    const fired = await scheduler.tick(new Date(Date.now() + 120_000));
    expect(fired[0].output).toBe("MOCK: From prompt 42");
  });
});

describe("headless CLI", () => {
  const deps = () => ({ store, executor: createMockExecutor() });

  it("run --prompt --json returns exit 0 and JSON output", async () => {
    const result = await runSchedulerCli(
      ["run", "--prompt", "hello", "--json"],
      deps(),
    );
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.status).toBe("succeeded");
    expect(parsed.output).toBe("MOCK: hello");
    expect(store.listRuns()[0].trigger).toBe("cli");
  });

  it("run without --prompt is a usage error, never a file launch", async () => {
    const result = await runSchedulerCli(
      ["run", "--file", "prompt.md", "--json"],
      deps(),
    );
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("--prompt");
  });

  it("usage errors exit 2", async () => {
    expect((await runSchedulerCli(["run"], deps())).exitCode).toBe(2);
    expect((await runSchedulerCli(["bogus"], deps())).exitCode).toBe(2);
  });

  it("schedule add/list/on/history round-trip", async () => {
    const add = await runSchedulerCli(
      [
        "schedule",
        "add",
        "--name",
        "minutely",
        "--cron",
        "* * * * *",
        "--prompt",
        "ping",
        "--enable",
        "--json",
      ],
      deps(),
    );
    expect(add.exitCode).toBe(0);
    const schedule = JSON.parse(add.stdout);
    expect(schedule.enabled).toBe(true);

    const list = await runSchedulerCli(["schedule", "list"], deps());
    expect(list.stdout).toContain("OFF (default)");
    expect(list.stdout).toContain("Every minute");

    expect((await runSchedulerCli(["schedule", "on"], deps())).exitCode).toBe(
      0,
    );
    const runNow = await runSchedulerCli(
      ["schedule", "run-now", schedule.id, "--json"],
      deps(),
    );
    expect(JSON.parse(runNow.stdout).output).toBe("MOCK: ping");

    const history = await runSchedulerCli(
      ["schedule", "history", "--json"],
      deps(),
    );
    expect(JSON.parse(history.stdout)).toHaveLength(1);
  });
});
