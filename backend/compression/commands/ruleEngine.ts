import { stripAnsiEscapes } from "../../tools/implementations/runTerminalCommand";

export interface CommandRule {
  name: string;
  description?: string;
  matchCommand: string;
  excludeCommand?: string;
  stripAnsi?: boolean;
  replace?: { pattern: string; replacement: string }[];
  matchOutput?: { pattern: string; message: string; unless?: string }[];
  stripLinesMatching?: string[];
  keepLinesMatching?: string[];
  truncateLinesAt?: number;
  headLines?: number;
  tailLines?: number;
  maxLines?: number;
  onEmpty?: string;
}

export interface CompiledCommandRule {
  rule: CommandRule;
  matchCommand: RegExp;
  excludeCommand?: RegExp;
  replace: { pattern: RegExp; replacement: string }[];
  matchOutput: { pattern: RegExp; message: string; unless?: RegExp }[];
  stripLines?: RegExp[];
  keepLines?: RegExp[];
}

function compilePattern(source: string, flags = ""): RegExp {
  const caseInsensitive = source.startsWith("(?i)");
  return new RegExp(
    caseInsensitive ? source.slice(4) : source,
    `${caseInsensitive ? "i" : ""}${flags}`,
  );
}

export function compileCommandRule(rule: CommandRule): CompiledCommandRule {
  return {
    rule,
    matchCommand: compilePattern(rule.matchCommand),
    excludeCommand: rule.excludeCommand
      ? compilePattern(rule.excludeCommand)
      : undefined,
    replace: (rule.replace ?? []).map(({ pattern, replacement }) => ({
      pattern: compilePattern(pattern, "g"),
      replacement,
    })),
    matchOutput: (rule.matchOutput ?? []).map(
      ({ pattern, message, unless }) => ({
        pattern: compilePattern(pattern),
        message,
        unless: unless ? compilePattern(unless) : undefined,
      }),
    ),
    stripLines: rule.stripLinesMatching?.map((pattern) =>
      compilePattern(pattern),
    ),
    keepLines: rule.keepLinesMatching?.map((pattern) =>
      compilePattern(pattern),
    ),
  };
}

export function ruleMatchesCommand(
  compiled: CompiledCommandRule,
  command: string,
): boolean {
  return (
    compiled.matchCommand.test(command) &&
    !(compiled.excludeCommand?.test(command) ?? false)
  );
}

export function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

export function truncateChars(line: string, maxChars: number): string {
  const chars = Array.from(line);
  if (chars.length <= maxChars) return line;
  if (maxChars < 3) return "...";
  return `${chars.slice(0, maxChars - 3).join("")}...`;
}

export function applyCommandRule(
  compiled: CompiledCommandRule,
  output: string,
): string {
  const { rule } = compiled;
  let lines = splitLines(output);
  if (rule.stripAnsi) lines = lines.map(stripAnsiEscapes);
  if (compiled.replace.length) {
    lines = lines.map((line) =>
      compiled.replace.reduce(
        (current, { pattern, replacement }) =>
          current.replace(pattern, replacement),
        line,
      ),
    );
  }
  if (compiled.matchOutput.length) {
    const blob = lines.join("\n");
    for (const { pattern, message, unless } of compiled.matchOutput) {
      if (pattern.test(blob) && !(unless?.test(blob) ?? false)) return message;
    }
  }
  if (compiled.stripLines) {
    lines = lines.filter(
      (line) => !compiled.stripLines!.some((re) => re.test(line)),
    );
  } else if (compiled.keepLines) {
    lines = lines.filter((line) =>
      compiled.keepLines!.some((re) => re.test(line)),
    );
  }
  if (rule.truncateLinesAt !== undefined) {
    lines = lines.map((line) => truncateChars(line, rule.truncateLinesAt!));
  }
  const total = lines.length;
  if (rule.headLines !== undefined && rule.tailLines !== undefined) {
    if (total > rule.headLines + rule.tailLines) {
      lines = [
        ...lines.slice(0, rule.headLines),
        `... (${total - rule.headLines - rule.tailLines} lines omitted)`,
        ...lines.slice(total - rule.tailLines),
      ];
    }
  } else if (rule.headLines !== undefined) {
    if (total > rule.headLines) {
      lines = [
        ...lines.slice(0, rule.headLines),
        `... (${total - rule.headLines} lines omitted)`,
      ];
    }
  } else if (rule.tailLines !== undefined && total > rule.tailLines) {
    lines = [
      `... (${total - rule.tailLines} lines omitted)`,
      ...lines.slice(total - rule.tailLines),
    ];
  }
  if (rule.maxLines !== undefined && lines.length > rule.maxLines) {
    const dropped = lines.length - rule.maxLines;
    lines = [
      ...lines.slice(0, rule.maxLines),
      `... (${dropped} lines truncated)`,
    ];
  }
  const result = lines.join("\n");
  if (result.trim() === "" && rule.onEmpty !== undefined) return rule.onEmpty;
  return result;
}
