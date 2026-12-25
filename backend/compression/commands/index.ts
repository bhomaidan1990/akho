import { commandSegments } from "./commandLine";
import { OUTPUT_PARSERS, runParser } from "./parsers";
import {
  applyCommandRule,
  CommandRule,
  compileCommandRule,
  ruleMatchesCommand,
} from "./ruleEngine";
import rtkRules from "./rtkRules.json";

const compiledRules = (rtkRules as CommandRule[]).map(compileCommandRule);

const SCRIPT_RUNNER =
  /^((npm|pnpm|yarn|bun)(\s+run)?\s+[\w:.-]+|make|just|task|nx|turbo|lerna|tox|nox|gradle|mvn|\.\/[\w./-]+\.sh)\b/;

export interface CommandCompression {
  content: string;
  method: string;
}

export function compressCommandOutput(
  command: string,
  output: string,
): CommandCompression | undefined {
  const segments = commandSegments(command);
  const byCommand = OUTPUT_PARSERS.filter((parser) =>
    segments.some((segment) => parser.command.test(segment)),
  );
  const viaScript = segments.some((segment) => SCRIPT_RUNNER.test(segment));
  const bySignature = viaScript
    ? OUTPUT_PARSERS.filter(
        (parser) => parser.viaScripts && !byCommand.includes(parser),
      )
    : [];
  if (byCommand.length > 1) return undefined;
  for (const parser of [...byCommand, ...bySignature]) {
    const content = runParser(parser, output);
    if (content !== undefined)
      return { content, method: `command:${parser.name}` };
  }
  for (const segment of segments) {
    const rule = compiledRules.find((candidate) =>
      ruleMatchesCommand(candidate, segment),
    );
    if (rule) {
      return {
        content: applyCommandRule(rule, output),
        method: `rule:${rule.rule.name}`,
      };
    }
  }
  return undefined;
}
