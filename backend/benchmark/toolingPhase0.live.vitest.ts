import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  LIVE_TASKS,
  LiveRunResult,
  summarizeLiveRuns,
  validateLiveRuns,
} from "./toolingPhase0";

/**
 * Opt-in live layer for the Phase 0 benchmark (issue #426).
 *
 * Excluded from the deterministic suite by the *.live.vitest.ts suffix.
 * Live tasks run in the real GUI with real models. This runner validates
 * and aggregates recorded run results; it does not drive the GUI and must
 * never fabricate rows. Point CONTINUE_TOOLING_RESULTS at a JSON file of
 * LiveRunResult entries recorded from GUI runs, 3 runs per task per model.
 * Without it, the runner prints the task list and records NOT RUN.
 * A missing, incomplete, or invalid results file fails this test: it is
 * never reported as a successful benchmark.
 */
describe("tooling Phase 0 live benchmark", () => {
  it("aggregates recorded GUI run results, or records NOT RUN", () => {
    const resultsPath = process.env.CONTINUE_TOOLING_RESULTS;
    if (!resultsPath) {
      console.log(
        `NOT RUN: no CONTINUE_TOOLING_RESULTS file. ${LIVE_TASKS.length} live tasks defined: ${LIVE_TASKS.map((task) => task.id).join(", ")}`,
      );
      expect(LIVE_TASKS).toHaveLength(12);
      return;
    }
    expect(
      existsSync(resultsPath),
      `INVALID: CONTINUE_TOOLING_RESULTS file not found: ${resultsPath}`,
    ).toBe(true);
    const results = JSON.parse(readFileSync(resultsPath, "utf8")) as unknown;
    const validation = validateLiveRuns(results);
    console.log(
      `${validation.status}: errors=${JSON.stringify(validation.errors)} duplicates=${JSON.stringify(validation.duplicates)} missing=${JSON.stringify(validation.missing)}`,
    );
    expect(validation.status).toBe("COMPLETE");
    const summary = summarizeLiveRuns(results as LiveRunResult[]);
    console.log(JSON.stringify(summary, null, 2));
    expect(summary.length).toBeGreaterThanOrEqual(LIVE_TASKS.length);
  });
});
