import { describe, expect, it } from "vitest";

import {
  collapseRepeatedLines,
  compressLog,
  isImportantLine,
} from "./logCompressor";

const options = { targetChars: 2000, contextLines: 2, maxLineChars: 200 };

function noise(count: number, prefix = "info: step"): string[] {
  return Array.from(
    { length: count },
    (_, i) => `${prefix} ${i} ok${"x".repeat(i % 7)}`,
  );
}

describe("isImportantLine", () => {
  it.each([
    "Error: Cannot find module 'foo'",
    "FAIL src/app.test.ts",
    "    at Object.<anonymous> (src/app.ts:12:5)",
    "E       AssertionError: expected 1 == 2",
    "thread 'main' panicked at src/main.rs:4:5",
    "Process exited with exit code 2",
    "npm warn deprecated glob@7.2.3",
    "✗ renders the header",
  ])("flags %s", (line) => {
    expect(isImportantLine(line)).toBe(true);
  });

  it.each(["Compiling foo v0.1.0", "  ✓ adds numbers (3 ms)", "Done in 2.1s"])(
    "does not flag %s",
    (line) => {
      expect(isImportantLine(line)).toBe(false);
    },
  );
});

describe("collapseRepeatedLines", () => {
  it("collapses identical runs with an exact count", () => {
    expect(
      collapseRepeatedLines(["a", "same", "same", "same", "same", "b"]),
    ).toEqual(["a", "same", "[... previous line repeated 3 more times]", "b"]);
  });

  it("keeps first and last of a run of lines that differ only in numbers", () => {
    const lines = Array.from(
      { length: 50 },
      (_, i) => `Downloading ${i + 1}/50`,
    );
    expect(collapseRepeatedLines(lines)).toEqual([
      "Downloading 1/50",
      "[... 48 similar lines]",
      "Downloading 50/50",
    ]);
  });

  it("never merges distinct error lines that share a shape", () => {
    const lines = [
      "src/a.ts:12:3 error TS2322",
      "src/a.ts:40:9 error TS2322",
      "src/a.ts:77:1 error TS2322",
    ];
    expect(collapseRepeatedLines(lines)).toEqual(lines);
  });

  it("leaves runs shorter than three lines untouched", () => {
    expect(collapseRepeatedLines(["x 1", "x 2"])).toEqual(["x 1", "x 2"]);
  });

  it("collapses blank runs to one blank line", () => {
    expect(collapseRepeatedLines(["a", "", "", "", "b"])).toEqual([
      "a",
      "",
      "b",
    ]);
  });
});

describe("compressLog", () => {
  it("returns small output unchanged", () => {
    const text = "line one\nline two\nline three";
    expect(compressLog(text, options)).toBe(text);
  });

  it("keeps only the final frame of carriage-return progress lines", () => {
    const text = "start\n 10%\r 50%\r100% done\nend";
    expect(compressLog(text, options)).toBe("start\n100% done\nend");
  });

  it("keeps a buried error with its context, plus head and tail, within budget", () => {
    const lines = [
      ...noise(300),
      "Error: connection refused to db:5432",
      "    retrying in 5s",
      ...noise(300, "debug: tick"),
      "Finished with 1 error",
    ];
    const result = compressLog(lines.join("\n"), options);
    expect(result.length).toBeLessThanOrEqual(options.targetChars);
    expect(result).toContain("Error: connection refused to db:5432");
    expect(result).toContain("    retrying in 5s");
    expect(result).toContain(lines[0]);
    expect(result).toContain("Finished with 1 error");
    expect(result).toMatch(/\[\.\.\. \d+ lines omitted \.\.\.\]/);
  });

  it("reports omitted line counts that add up to the input", () => {
    const lines = [
      ...noise(200),
      "FATAL: disk full",
      ...noise(200, "trace: io"),
    ];
    const result = compressLog(lines.join("\n"), options).split("\n");
    const omitted = result
      .map((line) => line.match(/^\[\.\.\. (\d+) lines? omitted \.\.\.\]$/))
      .filter(Boolean)
      .reduce((sum, match) => sum + Number(match![1]), 0);
    const kept = result.filter(
      (line) => !/^\[\.\.\. \d+ lines? omitted/.test(line),
    );
    expect(kept.length + omitted).toBe(lines.length);
  });

  it("truncates very long lines and states how much was cut", () => {
    const text = `${"a".repeat(500)}\nshort`;
    expect(compressLog(text, options)).toBe(
      `${"a".repeat(200)} [+300 chars]\nshort`,
    );
  });

  it("keeps the first and last error when errors alone exceed the budget", () => {
    const errors = Array.from(
      { length: 400 },
      (_, i) =>
        `src/file${i}.ts:${i + 1}:1 - error TS2345: Argument of type 'string' is not assignable.`,
    );
    const result = compressLog(errors.join("\n"), options);
    expect(result.length).toBeLessThanOrEqual(options.targetChars);
    expect(result).toContain(errors[0]);
    expect(result).toContain(errors[errors.length - 1]);
  });

  it("falls back to head and tail when nothing looks important", () => {
    const lines = noise(1000);
    const result = compressLog(lines.join("\n"), options);
    expect(result.length).toBeLessThanOrEqual(options.targetChars);
    expect(result.startsWith(lines[0])).toBe(true);
    expect(result.endsWith(lines[lines.length - 1])).toBe(true);
  });
});
