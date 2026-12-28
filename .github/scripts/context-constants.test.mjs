import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const CONTEXT_CONSTANTS = /\b(4096|8192|32768|131072|262144|1048576)\b/;
const ALLOWED = [
  /DEFAULT_OLLAMA_CONTEXT_LENGTH = 8192/,
  /loaded default\s*\n?\s*\/\/ \(8192\)/,
  /capped at 32768/,
  /config of 32768 still ran at 8192/,
  /reasoning \? 16384/,
  /old 4096/,
  /maxTokens \?\? 4096/,
];

export function contextConstantViolations(source) {
  return source
    .split("\n")
    .map((line, index) => ({ line: line.trim(), number: index + 1 }))
    .filter(({ line }) => CONTEXT_CONSTANTS.test(line))
    .filter(({ line }) => !ALLOWED.some((pattern) => pattern.test(line)))
    .filter(({ line }) => !line.startsWith("//") && !line.startsWith("*"));
}

test("gate catches a seeded hardcoded Ollama context default", () => {
  assert.equal(
    contextConstantViolations("const contextLength = 32768;").length,
    1,
  );
  assert.equal(
    contextConstantViolations("const contextLength = loadedLimit;").length,
    0,
  );
});

test("Ollama and SSH paths have no hardcoded context defaults", () => {
  const files = ["backend/llm/llms/Ollama.ts"];
  for (const name of readdirSync("backend/config")) {
    if (
      /ssh/i.test(name) &&
      name.endsWith(".ts") &&
      !name.includes(".test.") &&
      !name.includes(".vitest.")
    )
      files.push(join("backend/config", name));
  }
  const violations = files.flatMap((file) =>
    contextConstantViolations(readFileSync(file, "utf8")).map(
      (v) => file + ":" + v.number + " " + v.line,
    ),
  );
  assert.deepEqual(violations, []);
});
