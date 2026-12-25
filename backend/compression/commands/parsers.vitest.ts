import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { commandSegments } from "./commandLine";
import { compressCommandOutput } from "./index";

function fixture(name: string): string {
  return fs.readFileSync(path.join(__dirname, "fixtures", name), "utf8");
}

function compress(command: string, name: string) {
  const original = fixture(name);
  const result = compressCommandOutput(command, original);
  expect(result).toBeDefined();
  expect(result!.content.length).toBeLessThan(original.length);
  return result!;
}

describe("commandSegments", () => {
  it.each([
    ["cd backend && npx vitest run foo 2>&1", ["vitest run foo"]],
    ["FOO=1 timeout 60 uv run pytest -q", ["pytest -q"]],
    ['echo "a && b" ; git status', ['echo "a && b"', "git status"]],
    ["npm test | tee out.log", ["npm test", "tee out.log"]],
    ["python3 -m pytest tests/", ["pytest tests/"]],
    ["npm exec -- eslint .", ["eslint ."]],
    ["export CI=1; . ./env.sh; make", ["make"]],
  ])("%s", (command, expected) => {
    expect(commandSegments(command)).toEqual(expected);
  });
});

describe("vitest", () => {
  it("keeps failures, assertions, diffs and locations and drops frames", () => {
    const { content, method } = compress(
      "cd backend && npx vitest run",
      "vitest-fail.txt",
    );
    expect(method).toBe("command:vitest");
    for (const fact of [
      "FAIL  math.test.mjs > math > divides",
      "AssertionError: expected 2.5 to be 2 // Object.is equality",
      "❯ math.test.mjs:4:38",
      "+ 2.5",
      "FAIL  math.test.mjs > strings > upper",
      '-   "name": "y",',
      "Tests: 3 failed | 89 passed (92)",
      "Test Files: 1 failed | 1 passed (2)",
    ]) {
      expect(content).toContain(fact);
    }
    expect(content).not.toMatch(/^\s+4\| /m);
    expect(content).not.toContain("RUN  v");
    expect(content).not.toContain("Start at");
    expect(content).toMatch(
      /\[\.\.\. \d+ code-frame and dependency stack lines omitted\]/,
    );
  });

  it("reduces a passing run to its summary", () => {
    const { content } = compress(
      "npx vitest run ok.test.mjs",
      "vitest-pass.txt",
    );
    expect(content).toBe(
      "vitest Test Files: 1 passed (1), Tests: 30 passed (30), Duration: 82ms",
    );
  });
});

describe("jest", () => {
  it("keeps failing suites, assertions and own stack frames", () => {
    const { content, method } = compress("npm test", "jest-fail.txt");
    expect(method).toBe("command:jest");
    for (const fact of [
      "FAIL ./math.test.js",
      "● math › divides",
      "Expected: 2",
      "Received: 2.5",
      "at Object.toBe (math.test.js:3:40)",
      "● math › objects",
      "Tests: 2 failed, 82 passed, 84 total",
      "Test Suites: 1 failed, 1 passed, 2 total",
    ]) {
      expect(content).toContain(fact);
    }
    expect(content).not.toMatch(/> 3 \|/);
    expect(content).not.toContain("Ran all test suites");
  });
});

describe("node:test", () => {
  it("keeps the failing test with its assertion and drops passing cases and internal frames", () => {
    const { content, method } = compress("node --test", "nodetest-fail.txt");
    expect(method).toBe("command:node:test");
    expect(content).toContain("✖ fails");
    expect(content).toContain(
      "AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:",
    );
    expect(content).toContain("a.test.mjs:5:30");
    expect(content).toContain(
      "node:test tests 31, pass 30, fail 1, duration_ms 45.170762",
    );
    expect(content).not.toContain("✔ case");
    expect(content).not.toContain("node:internal");
  });
});

describe("pytest", () => {
  it("keeps failing lines, errors, locations and the summary", () => {
    const { content, method } = compress("uv run pytest", "pytest-fail.txt");
    expect(method).toBe("command:pytest");
    for (const fact of [
      "___ test_div ___",
      '>       assert x == {"a": 2, "b": [1]}',
      "E       AssertionError: assert {'a': 1, 'b': [1, 2]} == {'a': 2, 'b': [1]}",
      "test_x.py:7: AssertionError",
      "E       ValueError: bad value 42",
      "FAILED test_x.py::test_div - AssertionError: assert {'a': 1, 'b': [1, 2]} == ...",
      "pytest: 2 failed, 40 passed in 0.06s",
    ]) {
      expect(content).toContain(fact);
    }
    expect(content).not.toContain("platform linux");
    expect(content).not.toContain("........");
  });
});

describe("cargo test", () => {
  it("keeps failures and panics and counts passing tests", () => {
    const { content, method } = compress("cargo test", "cargo-test-fail.txt");
    expect(method).toBe("command:cargo test");
    for (const fact of [
      "test tests::bad_unwrap ... FAILED",
      "panicked at src/lib.rs:12:60:",
      "assertion `left == right` failed: sum mismatch",
      "  left: 4",
      "test result: FAILED. 6 passed; 2 failed",
      "error: test failed, to rerun pass `--lib`",
      "[6 passing tests omitted]",
    ]) {
      expect(content).toContain(fact);
    }
    expect(content).not.toContain("... ok");
    expect(content).not.toContain("Compiling demo");
  });
});

describe("tsc", () => {
  const diagnostics = (text: string) =>
    text.split("\n").filter((line) => /^\s{2}\d+:\d+ TS\d+ /.test(line));

  it("groups plain diagnostics by file with codes and message chains", () => {
    const { content, method } = compress("npx tsc --noEmit", "tsc-plain.txt");
    expect(method).toBe("command:tsc");
    expect(content.split("\n")[0]).toMatch(
      /^TypeScript: 16 diagnostics in 2 files \(TS2322 x4/,
    );
    expect(content).toContain(
      "  1:7 TS2322 Type 'string' is not assignable to type 'number'.",
    );
    expect(content).toContain(
      "    Overload 1 of 2, '(a: string): number', gave the following error.",
    );
    expect(diagnostics(content)).toHaveLength(16);
  });

  it("parses pretty output to the same diagnostics without code frames", () => {
    const plain = compress("tsc", "tsc-plain.txt").content;
    const pretty = compress("tsc --pretty", "tsc-pretty.txt").content;
    expect(diagnostics(pretty)).toEqual(diagnostics(plain));
    expect(pretty).toContain("related: b.ts:1:7");
    expect(pretty).toContain("'x' was also declared here.");
    expect(pretty).not.toMatch(/~~~/);
    expect(pretty).toContain("Found 16 errors in 2 files.");
  });
});

describe("eslint", () => {
  it("lists every error and groups warnings by rule with all locations", () => {
    const { content, method } = compress("npm run lint", "eslint.txt");
    expect(method).toBe("command:eslint");
    expect(content).toContain("✖ 16 problems (2 errors, 14 warnings)");
    expect(content).toContain(
      "/work/project/es/a.js:4:27 'undefinedThing' is not defined (no-undef)",
    );
    expect(content).toContain(
      "/work/project/es/b.js:4:27 'undefinedThing' is not defined (no-undef)",
    );
    const warningLine = content
      .split("\n")
      .find((line) => line.includes("no-unused-vars x14"));
    expect(warningLine).toBeDefined();
    expect(warningLine).toContain("/work/project/es/b.js:6:7");
  });
});

describe("git", () => {
  it("compacts status into sections without hints", () => {
    const { content } = compress("git status", "git-status.txt");
    expect(content).toBe(
      [
        "On branch main",
        "staged:",
        "  modified: f2.txt",
        "unstaged:",
        "  modified: f1.txt",
        "untracked:",
        "  dir/",
        "  new1.txt",
      ].join("\n"),
    );
  });

  it("renders one line per commit with a short body and no emails", () => {
    const { content } = compress("git log", "git-log.txt");
    const commits = content
      .split("\n")
      .filter((line) => /^[0-9a-f]{10} /.test(line));
    expect(commits).toHaveLength(6);
    expect(commits[0]).toBe("24514e822c 2026-12-06 Dev: feat: add file 6");
    expect(content).toContain("    Body line one for change 6.");
    expect(content).toContain("    [+2 body lines]");
    expect(content).not.toContain("dev@example.com");
  });

  it("keeps file stats and the change summary", () => {
    const { content } = compress("git log --stat -3", "git-log-stat.txt");
    expect(content).toContain("  f6.txt | 1 +");
    expect(content).toContain("  1 file changed, 1 insertion(+)");
  });
});

describe("package install", () => {
  it("groups deprecations and keeps the result and vulnerabilities", () => {
    const { content } = compress(
      "npm install rimraf@3 request@2",
      "npm-install.txt",
    );
    expect(content).toContain(
      "npm warn deprecated (6): inflight@1.0.6, rimraf@3.0.2, glob@7.2.3, har-validator@5.1.5, uuid@3.4.0, request@2.88.2",
    );
    expect(content).toContain(
      "added 59 packages, and audited 60 packages in 792ms",
    );
    expect(content).toContain("7 vulnerabilities (5 moderate, 2 critical)");
    expect(content).toContain("Run `npm audit` for details.");
    expect(content).not.toContain("npm audit fix --force");
  });
});

describe("compressCommandOutput routing", () => {
  it("never applies signature detection outside script runners", () => {
    expect(
      compressCommandOutput("cat saved.patch", fixture("git-log.txt")),
    ).toBeUndefined();
    expect(
      compressCommandOutput("cat report.txt", fixture("jest-fail.txt")),
    ).toBeUndefined();
  });

  it("falls back to ported rtk rules by command", () => {
    const output = [
      "make[1]: Entering directory '/w'",
      "gcc -O2 a.c",
      "",
      "make[1]: Leaving directory '/w'",
    ].join("\n");
    expect(compressCommandOutput("make -j4", output)).toEqual({
      content: "gcc -O2 a.c",
      method: "rule:make",
    });
  });

  it("returns undefined for unknown commands", () => {
    expect(compressCommandOutput("ls -la", "total 0")).toBeUndefined();
  });

  it("returns undefined when a matched parser does not recognise the output", () => {
    expect(
      compressCommandOutput("npx vitest run", "Error: config not found"),
    ).toBeUndefined();
  });
});
