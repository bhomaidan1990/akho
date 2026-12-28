import { describe, expect, it } from "vitest";

import {
  runVerificationBenchmark,
  VERIFICATION_BENCHMARK_CASES,
  VERIFICATION_BENCHMARK_VERSION,
} from "./verificationBaseline";

describe("verification baseline benchmark (issue #9)", () => {
  it("M3 has no false passes and beats M2 checker and single-agent baseline", async () => {
    const report = await runVerificationBenchmark();
    expect(report.version).toBe(VERIFICATION_BENCHMARK_VERSION);
    expect(report.cases).toBe(VERIFICATION_BENCHMARK_CASES.length);
    expect(report.m3.falsePasses).toBe(0);
    expect(report.m3.falsePassRate).toBe(0);
    expect(report.m3.correctRate).toBe(1);
    expect(report.m2Checker.falsePassRate).toBeGreaterThan(0);
    expect(report.singleAgentBaseline.falsePassRate).toBe(1);
    expect(report.m3.correctRate).toBeGreaterThan(report.m2Checker.correctRate);
    expect(report.m2Checker.correctRate).toBeGreaterThan(
      report.singleAgentBaseline.correctRate,
    );
  });

  it("results are deterministic across runs", async () => {
    const first = await runVerificationBenchmark();
    const second = await runVerificationBenchmark();
    expect(second.rows).toEqual(first.rows);
    expect(second.m3).toEqual(first.m3);
  });
});
