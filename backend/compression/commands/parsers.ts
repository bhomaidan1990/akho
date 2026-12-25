import { stripAnsiEscapes } from "../../tools/implementations/runTerminalCommand";
import { splitLines } from "./ruleEngine";

export interface OutputParser {
  name: string;
  command: RegExp;
  viaScripts: boolean;
  detect: (output: string) => boolean;
  parse: (lines: string[]) => string | undefined;
}

function isStackFrame(line: string): boolean {
  return /^\s+at\s/.test(line);
}

function isDependencyFrame(line: string): boolean {
  return (
    isStackFrame(line) &&
    (line.includes("node_modules") ||
      line.includes("node:internal") ||
      line.trimEnd().endsWith("(<anonymous>)"))
  );
}

function isCodeFrameLine(line: string): boolean {
  return /^\s*>?\s*\d+\s?\|/.test(line) || /^\s*\|\s*[\^~]+\s*$/.test(line);
}

function squeezeBlankLines(lines: string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    if (line.trim() === "" && (out.length === 0 || out[out.length - 1] === ""))
      continue;
    out.push(line.trim() === "" ? "" : line);
  }
  while (out.length && out[out.length - 1] === "") out.pop();
  return out;
}

function omitted(count: number, what: string): string[] {
  return count > 0 ? [`[... ${count} ${what} omitted]`] : [];
}

const vitest: OutputParser = {
  name: "vitest",
  command: /\bvitest\b/,
  viaScripts: true,
  detect: (output) =>
    /^\s*Test Files\s+.*\(\d+\)\s*$/m.test(output) &&
    /^\s*Tests\s+.*\(\d+\)\s*$/m.test(output),
  parse: (lines) => {
    const failures: string[] = [];
    const summary: string[] = [];
    let inFailures = false;
    let skipped = 0;
    for (const line of lines) {
      const summaryMatch = line.match(
        /^\s*(Test Files|Tests|Errors|Duration)\s+(.*)$/,
      );
      if (summaryMatch) {
        const value =
          summaryMatch[1] === "Duration"
            ? summaryMatch[2].replace(/\s*\(.*\)\s*$/, "")
            : summaryMatch[2];
        summary.push(`${summaryMatch[1]}: ${value.trim()}`);
        inFailures = false;
        continue;
      }
      if (
        /^⎯+\s*(Failed Tests?|Failed Suites?|Unhandled Errors?|Unhandled Rejections?)\b/.test(
          line,
        )
      ) {
        inFailures = true;
        failures.push(line.replace(/⎯+/g, "").trim());
        continue;
      }
      if (!inFailures) continue;
      if (/^⎯+(\[\d+\/\d+\])?⎯*$/.test(line.trim())) {
        failures.push("");
      } else if (isCodeFrameLine(line) || isDependencyFrame(line)) {
        skipped++;
      } else {
        failures.push(line);
      }
    }
    if (!summary.length) return undefined;
    return [
      ...squeezeBlankLines(failures),
      ...(failures.length ? [""] : []),
      `vitest ${summary.join(", ")}`,
      ...omitted(skipped, "code-frame and dependency stack lines"),
    ].join("\n");
  },
};

const jest: OutputParser = {
  name: "jest",
  command: /\bjest\b/,
  viaScripts: true,
  detect: (output) =>
    /^Tests:\s+.*\btotal\b/m.test(output) && /^Test Suites:/m.test(output),
  parse: (lines) => {
    const out: string[] = [];
    const summary: string[] = [];
    let passedSuites = 0;
    let skipped = 0;
    let inConsole = false;
    for (const line of lines) {
      if (/^(Test Suites|Tests|Time):/.test(line)) {
        summary.push(
          line.replace(/\s{2,}/g, " ").replace(/, estimated .*$/, ""),
        );
        continue;
      }
      if (/^(Snapshots:\s+0 total|Ran all test suites)/.test(line)) continue;
      if (/^PASS\s/.test(line)) {
        passedSuites++;
        inConsole = false;
        continue;
      }
      if (/^FAIL\s/.test(line)) {
        inConsole = false;
        out.push(line);
        continue;
      }
      if (/^\s*● Console\s*$/.test(line)) {
        inConsole = true;
        skipped++;
        continue;
      }
      if (/^\s*● /.test(line)) inConsole = false;
      if (
        inConsole ||
        /^\s*✓ /.test(line) ||
        isCodeFrameLine(line) ||
        isDependencyFrame(line)
      ) {
        skipped++;
        continue;
      }
      out.push(line);
    }
    if (!summary.length) return undefined;
    return [
      ...squeezeBlankLines(out),
      ...(out.length ? [""] : []),
      ...(passedSuites
        ? [`PASS ${passedSuites} suite${passedSuites === 1 ? "" : "s"}`]
        : []),
      ...summary,
      ...omitted(
        skipped,
        "passing-test, console, code-frame and dependency stack lines",
      ),
    ].join("\n");
  },
};

const nodeTest: OutputParser = {
  name: "node:test",
  command: /\bnode\b.*\s--test\b/,
  viaScripts: true,
  detect: (output) =>
    /^ℹ tests \d+$/m.test(output) && /^ℹ fail \d+$/m.test(output),
  parse: (lines) => {
    const summary: string[] = [];
    const failing: string[] = [];
    let inFailing = false;
    let skipped = 0;
    for (const line of lines) {
      const info = line.match(/^ℹ (\w+) (\S+)$/);
      if (info) {
        if (
          ["tests", "pass", "fail", "duration_ms"].includes(info[1]) ||
          (["cancelled", "skipped", "todo"].includes(info[1]) &&
            info[2] !== "0")
        ) {
          summary.push(`${info[1]} ${info[2]}`);
        }
        continue;
      }
      if (/^✖ failing tests:/.test(line)) {
        inFailing = true;
        continue;
      }
      if (inFailing) {
        if (isDependencyFrame(line)) skipped++;
        else failing.push(line);
      }
    }
    if (!summary.length) return undefined;
    return [
      ...(failing.length
        ? ["failing tests:", ...squeezeBlankLines(failing), ""]
        : []),
      `node:test ${summary.join(", ")}`,
      ...omitted(skipped, "dependency stack lines"),
    ].join("\n");
  },
};

const pytest: OutputParser = {
  name: "pytest",
  command: /\bpy\.?test\b/,
  viaScripts: true,
  detect: (output) => /^=+ test session starts =+$/m.test(output),
  parse: (lines) => {
    const blocks: string[] = [];
    const shortSummary: string[] = [];
    let finalSummary = "";
    let section: "header" | "failures" | "summary" | "other" = "header";
    let skipped = 0;
    for (const line of lines) {
      const banner = line.match(/^=+ (.*?) =+$/);
      if (banner) {
        const title = banner[1];
        if (/FAILURES|ERRORS/.test(title)) section = "failures";
        else if (/short test summary/.test(title)) section = "summary";
        else if (
          /\b(passed|failed|error|errors|skipped|no tests ran)\b.* in [\d.]+s/.test(
            title,
          )
        ) {
          finalSummary = title;
        } else section = "other";
        continue;
      }
      if (section === "other" && /^_{3,} .* _{3,}$/.test(line)) {
        section = "failures";
      }
      if (section === "failures") {
        const header = line.match(/^_{3,} (.*?) _{3,}$/);
        if (header) {
          blocks.push("", `___ ${header[1]} ___`);
        } else if (/^-{3,} Captured /.test(line)) {
          skipped++;
          section = "other";
        } else if (/^(>|E\s)/.test(line) || /^\S.*:\d+: /.test(line)) {
          blocks.push(line);
        } else if (line.trim() !== "") {
          skipped++;
        }
      } else if (section === "summary") {
        if (/^(FAILED|ERROR|XPASS|XFAIL)\b/.test(line)) shortSummary.push(line);
      }
    }
    if (!finalSummary) return undefined;
    return [
      ...squeezeBlankLines(blocks),
      ...(shortSummary.length ? ["", ...shortSummary] : []),
      "",
      `pytest: ${finalSummary}`,
      ...omitted(skipped, "source, captured-output and progress lines"),
    ].join("\n");
  },
};

const cargoTest: OutputParser = {
  name: "cargo test",
  command: /\bcargo\s+(\+\S+\s+)?(test|nextest)\b/,
  viaScripts: true,
  detect: (output) => /^test result: (ok|FAILED)\./m.test(output),
  parse: (lines) => {
    const out: string[] = [];
    let passed = 0;
    let inFailures = false;
    for (const line of lines) {
      if (/^test .+ \.\.\. ok$/.test(line)) {
        passed++;
        continue;
      }
      if (
        /^\s*(Compiling|Checking|Downloaded|Downloading|Fresh|Blocking|Locking|Updating|Adding)\s/.test(
          line,
        )
      )
        continue;
      if (/^note: run with `RUST_BACKTRACE/.test(line)) continue;
      if (/^failures:$/.test(line)) inFailures = true;
      if (
        /^(running \d+ tests?|test result:|\s*Running |\s*Doc-tests |\s*Finished )/.test(
          line,
        )
      ) {
        inFailures = false;
      }
      if (/^running 0 tests$/.test(line)) continue;
      out.push(line);
    }
    if (!out.some((line) => line.startsWith("test result:"))) return undefined;
    return [
      ...squeezeBlankLines(out),
      ...(passed ? [`[${passed} passing tests omitted]`] : []),
    ].join("\n");
  },
};

interface TscDiagnostic {
  file?: string;
  position?: string;
  code: string;
  message: string;
  details: string[];
}

function parseTscLine(line: string): TscDiagnostic | undefined {
  const plain = line.match(
    /^(.+?)\((\d+),(\d+)\): (error|warning) (TS\d+): (.*)$/,
  );
  if (plain)
    return {
      file: plain[1],
      position: `${plain[2]}:${plain[3]}`,
      code: plain[5],
      message: plain[6],
      details: [],
    };
  const pretty = line.match(
    /^(.+?):(\d+):(\d+) - (error|warning) (TS\d+): (.*)$/,
  );
  if (pretty)
    return {
      file: pretty[1],
      position: `${pretty[2]}:${pretty[3]}`,
      code: pretty[5],
      message: pretty[6],
      details: [],
    };
  const global = line.match(/^(error|warning) (TS\d+): (.*)$/);
  if (global) return { code: global[2], message: global[3], details: [] };
  return undefined;
}

const tsc: OutputParser = {
  name: "tsc",
  command: /\b(tsc|vue-tsc)\b/,
  viaScripts: true,
  detect: (output) =>
    /^.+\(\d+,\d+\): error TS\d+:/m.test(output) ||
    /^.+:\d+:\d+ - error TS\d+:/m.test(output),
  parse: (lines) => {
    const diagnostics: TscDiagnostic[] = [];
    let current: TscDiagnostic | undefined;
    let found = "";
    for (const line of lines) {
      const parsed = parseTscLine(line);
      if (parsed) {
        current = parsed;
        diagnostics.push(parsed);
        continue;
      }
      if (/^Found \d+ errors?/.test(line)) {
        found = line;
        current = undefined;
        continue;
      }
      if (!current || line.trim() === "") continue;
      if (
        /^\s*\d+\s/.test(line) ||
        /^\s*~+\s*$/.test(line) ||
        /^\s*$/.test(line)
      )
        continue;
      if (/^\s+\S.*:\d+:\d+$/.test(line)) {
        current.details.push(`related: ${line.trim()}`);
        continue;
      }
      if (/^\s+/.test(line)) current.details.push(line.trim());
      else current = undefined;
    }
    if (!diagnostics.length) return undefined;
    const files = new Map<string, TscDiagnostic[]>();
    for (const diagnostic of diagnostics) {
      const key = diagnostic.file ?? "(global)";
      files.set(key, [...(files.get(key) ?? []), diagnostic]);
    }
    const codes = new Map<string, number>();
    diagnostics.forEach(({ code }) =>
      codes.set(code, (codes.get(code) ?? 0) + 1),
    );
    const topCodes = [...codes.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([code, count]) => `${code} x${count}`)
      .join(", ");
    const out = [
      `TypeScript: ${diagnostics.length} diagnostics in ${files.size} files (${topCodes})`,
    ];
    for (const [file, entries] of files) {
      out.push(file);
      for (const entry of entries) {
        out.push(`  ${entry.position ?? "-"} ${entry.code} ${entry.message}`);
        entry.details.forEach((detail) => out.push(`    ${detail}`));
      }
    }
    if (found) out.push(found);
    return out.join("\n");
  },
};

const eslint: OutputParser = {
  name: "eslint",
  command: /\beslint\b/,
  viaScripts: true,
  detect: (output) =>
    /^✖ \d+ problems? \(\d+ errors?, \d+ warnings?\)/m.test(output),
  parse: (lines) => {
    const errors: string[] = [];
    const warnings = new Map<string, string[]>();
    let file = "";
    let total = "";
    for (const line of lines) {
      if (/^✖ \d+ problem/.test(line)) {
        total = line;
        continue;
      }
      const problem = line.match(
        /^\s+(\d+:\d+)\s+(error|warning)\s+(.*?)(?:\s{2,}(\S+))?\s*$/,
      );
      if (problem) {
        const [, position, severity, message, rule = "no rule"] = problem;
        if (severity === "error")
          errors.push(`${file}:${position} ${message} (${rule})`);
        else
          warnings.set(rule, [
            ...(warnings.get(rule) ?? []),
            `${file}:${position}`,
          ]);
        continue;
      }
      if (/^\S/.test(line) && !/^✖|^\d+ (error|warning)/.test(line))
        file = line.trim();
    }
    if (!total) return undefined;
    const out = [total];
    if (errors.length)
      out.push("errors:", ...errors.map((entry) => `  ${entry}`));
    if (warnings.size) {
      out.push("warnings by rule:");
      for (const [rule, locations] of warnings) {
        out.push(`  ${rule} x${locations.length}: ${locations.join(", ")}`);
      }
    }
    return out.join("\n");
  },
};

const gitStatus: OutputParser = {
  name: "git status",
  command: /\bgit\s+(-\S+\s+)*status\b/,
  viaScripts: false,
  detect: (output) =>
    /^(On branch |HEAD detached )/m.test(output) &&
    /^(Changes (to be committed|not staged for commit)|Untracked files|Unmerged paths|nothing to commit)/m.test(
      output,
    ),
  parse: (lines) => {
    const out: string[] = [];
    let section = "";
    for (const line of lines) {
      if (/^\s+\(use "git /.test(line) || /^\s+\(commit or discard/.test(line))
        continue;
      if (line.trim() === "") continue;
      const header = line.match(
        /^(Changes to be committed|Changes not staged for commit|Untracked files|Unmerged paths|Ignored files):$/,
      );
      if (header) {
        section = {
          "Changes to be committed": "staged",
          "Changes not staged for commit": "unstaged",
          "Untracked files": "untracked",
          "Unmerged paths": "conflicts",
          "Ignored files": "ignored",
        }[header[1]]!;
        out.push(`${section}:`);
        continue;
      }
      const entry = line.match(
        /^\t(?:(new file|modified|deleted|renamed|copied|typechange|both modified|both added|both deleted|added by us|added by them|deleted by us|deleted by them):\s+)?(.*)$/,
      );
      if (entry && section) {
        out.push(`  ${entry[1] ? `${entry[1]}: ` : ""}${entry[2]}`);
        continue;
      }
      out.push(line);
    }
    return out.join("\n");
  },
};

const gitLog: OutputParser = {
  name: "git log",
  command: /\bgit\s+(-\S+\s+)*log\b/,
  viaScripts: false,
  detect: (output) =>
    /^commit [0-9a-f]{40}\b/m.test(output) && /^(Author|Date):\s/m.test(output),
  parse: (lines) => {
    const out: string[] = [];
    let commit:
      | {
          sha: string;
          author: string;
          date: string;
          message: string[];
          stat: string[];
        }
      | undefined;
    const flush = () => {
      if (!commit) return;
      const [subject = "", ...body] = commit.message;
      const bodyLines = body.filter((line) => line.trim() !== "");
      out.push(
        `${commit.sha.slice(0, 10)} ${commit.date} ${commit.author}: ${subject.trim()}`,
      );
      bodyLines.slice(0, 2).forEach((line) => out.push(`    ${line.trim()}`));
      if (bodyLines.length > 2)
        out.push(`    [+${bodyLines.length - 2} body lines]`);
      const summary = commit.stat.find((line) =>
        /\d+ files? changed/.test(line),
      );
      const files = commit.stat.filter((line) => line.includes("|"));
      files.slice(0, 8).forEach((line) => out.push(`  ${line.trim()}`));
      if (files.length > 8) out.push(`  [+${files.length - 8} files]`);
      if (summary) out.push(`  ${summary.trim()}`);
    };
    for (const line of lines) {
      const header = line.match(/^commit ([0-9a-f]{40})/);
      if (header) {
        flush();
        commit = {
          sha: header[1],
          author: "",
          date: "",
          message: [],
          stat: [],
        };
        continue;
      }
      if (!commit) return undefined;
      const author = line.match(/^Author:\s+(.*?)\s*(<.*>)?$/);
      if (author) {
        commit.author = author[1];
        continue;
      }
      const date = line.match(/^Date:\s+(.*)$/);
      if (date) {
        const parsed = new Date(date[1]);
        commit.date = Number.isNaN(parsed.getTime())
          ? date[1].trim()
          : parsed.toISOString().slice(0, 10);
        continue;
      }
      if (/^Merge:\s/.test(line)) continue;
      if (line.startsWith("    ")) commit.message.push(line.slice(4));
      else if (line.startsWith(" ")) commit.stat.push(line);
      else if (line.trim() !== "") return undefined;
    }
    flush();
    return out.join("\n");
  },
};

const packageInstall: OutputParser = {
  name: "package install",
  command: /\b(npm|pnpm|yarn)\s+(install|i|ci|add|update|up)\b/,
  viaScripts: false,
  detect: (output) =>
    /^(added|removed|changed|up to date)\b.*\bpackages?\b/m.test(output),
  parse: (lines) => {
    const deprecated: string[] = [];
    const out: string[] = [];
    let inAuditAdvice = false;
    for (const line of lines) {
      const deprecation = line.match(/^npm warn deprecated (\S+?):/);
      if (deprecation) {
        deprecated.push(deprecation[1]);
        continue;
      }
      if (
        /^\d+ packages? (are|is) looking for funding/.test(line) ||
        /^\s+run `npm fund`/.test(line)
      )
        continue;
      if (
        /^To address (all|issues)/.test(line) ||
        /^Some issues need review/.test(line)
      ) {
        inAuditAdvice = true;
        continue;
      }
      if (inAuditAdvice && line.trim() !== "" && !/^Run `npm audit`/.test(line))
        continue;
      inAuditAdvice = false;
      out.push(line);
    }
    return [
      ...(deprecated.length
        ? [
            `npm warn deprecated (${deprecated.length}): ${deprecated.join(", ")}`,
          ]
        : []),
      ...squeezeBlankLines(out),
    ].join("\n");
  },
};

export const OUTPUT_PARSERS: OutputParser[] = [
  vitest,
  jest,
  nodeTest,
  pytest,
  cargoTest,
  tsc,
  eslint,
  gitStatus,
  gitLog,
  packageInstall,
];

export function runParser(
  parser: OutputParser,
  output: string,
): string | undefined {
  const cleaned = stripAnsiEscapes(output);
  if (!parser.detect(cleaned)) return undefined;
  return parser.parse(splitLines(cleaned));
}
