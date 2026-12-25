import { describe, expect, it } from "vitest";

import rtkRules from "./rtkRules.json";
import rtkRuleTests from "./fixtures/rtkRuleTests.json";
import {
  applyCommandRule,
  CommandRule,
  compileCommandRule,
  ruleMatchesCommand,
  splitLines,
  truncateChars,
} from "./ruleEngine";

const compiledRules = new Map(
  (rtkRules as CommandRule[]).map((rule) => [
    rule.name,
    compileCommandRule(rule),
  ]),
);

describe("rtk rule data", () => {
  it("compiles every rule", () => {
    expect(compiledRules.size).toBe((rtkRules as CommandRule[]).length);
    expect(compiledRules.size).toBeGreaterThan(50);
  });

  it("has an upstream inline test for every rule", () => {
    const tested = new Set(rtkRuleTests.map((test) => test.filter));
    const untested = [...compiledRules.keys()].filter(
      (name) => !tested.has(name),
    );
    expect(untested).toEqual([]);
  });
});

describe("rtk upstream inline tests", () => {
  it.each(
    rtkRuleTests.map((test) => [`${test.filter}: ${test.name}`, test] as const),
  )("%s", (_, test) => {
    const compiled = compiledRules.get(test.filter);
    expect(compiled).toBeDefined();
    const trimNewlines = (text: string) => text.replace(/\n+$/, "");
    expect(trimNewlines(applyCommandRule(compiled!, test.input))).toBe(
      trimNewlines(test.expected),
    );
  });
});

function rule(overrides: Partial<CommandRule>): CommandRule {
  return { name: "t", matchCommand: "^tool\\b", ...overrides };
}

describe("applyCommandRule", () => {
  it("applies strip, truncate, head and tail in that order", () => {
    const compiled = compileCommandRule(
      rule({
        stripLinesMatching: ["^noise"],
        truncateLinesAt: 8,
        headLines: 1,
        tailLines: 1,
      }),
    );
    const output =
      "keep-first-line\nnoise a\nmiddle\nnoise b\nkeep-last-line\n";
    expect(applyCommandRule(compiled, output)).toBe(
      "keep-...\n... (1 lines omitted)\nkeep-...",
    );
  });

  it("short-circuits on matching output unless the guard matches", () => {
    const compiled = compileCommandRule(
      rule({
        matchOutput: [
          { pattern: "up to date", message: "ok", unless: "(?i)error" },
        ],
      }),
    );
    expect(applyCommandRule(compiled, "all up to date")).toBe("ok");
    expect(applyCommandRule(compiled, "up to date\nERROR: lock")).toBe(
      "up to date\nERROR: lock",
    );
  });

  it("keeps only lines matching keep patterns", () => {
    const compiled = compileCommandRule(rule({ keepLinesMatching: ["^E"] }));
    expect(applyCommandRule(compiled, "E1\nok\nE2")).toBe("E1\nE2");
  });

  it("caps lines with an exact truncation count", () => {
    const compiled = compileCommandRule(rule({ maxLines: 2 }));
    expect(applyCommandRule(compiled, "a\nb\nc\nd")).toBe(
      "a\nb\n... (2 lines truncated)",
    );
  });

  it("returns the empty message when everything is stripped", () => {
    const compiled = compileCommandRule(
      rule({ stripLinesMatching: [".*"], onEmpty: "tool: ok" }),
    );
    expect(applyCommandRule(compiled, "x\ny")).toBe("tool: ok");
  });

  it("applies chained replacements to every occurrence in a line", () => {
    const compiled = compileCommandRule(
      rule({
        replace: [
          { pattern: "\\d+ms", replacement: "Nms" },
          { pattern: "(\\w+)=(\\w+)", replacement: "$2:$1" },
        ],
      }),
    );
    expect(applyCommandRule(compiled, "a=b 10ms 20ms")).toBe("b:a Nms Nms");
  });
});

describe("ruleMatchesCommand", () => {
  it("honours the exclude pattern", () => {
    const compiled = compileCommandRule(
      rule({ matchCommand: "^tool\\b", excludeCommand: "--raw" }),
    );
    expect(ruleMatchesCommand(compiled, "tool build")).toBe(true);
    expect(ruleMatchesCommand(compiled, "tool build --raw")).toBe(false);
    expect(ruleMatchesCommand(compiled, "toolbox")).toBe(false);
  });

  it("supports a leading case-insensitive flag", () => {
    const compiled = compileCommandRule(rule({ matchCommand: "(?i)^TOOL" }));
    expect(ruleMatchesCommand(compiled, "tool")).toBe(true);
  });
});

describe("text helpers", () => {
  it("splits lines like Rust str::lines", () => {
    expect(splitLines("")).toEqual([]);
    expect(splitLines("a\r\nb\n")).toEqual(["a", "b"]);
    expect(splitLines("a\n\nb")).toEqual(["a", "", "b"]);
  });

  it("truncates by characters, not UTF-16 units", () => {
    expect(truncateChars("hello", 5)).toBe("hello");
    expect(truncateChars("hello world", 8)).toBe("hello...");
    expect(truncateChars("hello", 2)).toBe("...");
    expect(truncateChars("😀😀😀😀😀", 4)).toBe("😀...");
  });
});
