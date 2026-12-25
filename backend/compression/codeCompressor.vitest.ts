import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { compressCode } from "./codeCompressor";

function body(
  lines: number,
  indent: string,
  statement = (i: number) => `x${i} = ${i};`,
): string {
  return Array.from(
    { length: lines },
    (_, i) => `${indent}${statement(i)}`,
  ).join("\n");
}

function expand(compressed: string, original: string): string {
  const source = original.split("\n");
  return compressed
    .split("\n")
    .slice(1)
    .flatMap((line) => {
      const marker = line.match(/^\s*\.\.\. \[lines (\d+)-(\d+) elided\]$/);
      return marker
        ? source.slice(Number(marker[1]) - 1, Number(marker[2]))
        : [line];
    })
    .join("\n");
}

const typescript = [
  'import { a } from "./a";',
  "",
  "export class Service {",
  "  private count = 0;",
  "",
  "  handle(request: string): number {",
  body(8, "    ", (i) => `const v${i} = request.length + ${i};`),
  "    return 1;",
  "  }",
  "",
  "  short(): number {",
  "    return this.count;",
  "  }",
  "}",
  "",
  "export function helper(value: number): number {",
  body(7, "  ", (i) => `value += ${i};`),
  "  const inner = () => {",
  body(7, "    ", (i) => `value -= ${i};`),
  "  };",
  "  return value;",
  "}",
  "",
  "export const arrow = (x: number) => x + 1;",
  "",
].join("\n");

describe("compressCode", () => {
  it("elides long function bodies and keeps signatures, fields and short bodies", async () => {
    const result = await compressCode("src/service.ts", typescript, 6);
    expect(result).toBeDefined();
    const lines = result!.split("\n");
    expect(lines[0]).toBe(
      "[Outline of src/service.ts: 2 function bodies (26 lines) elided. Call read_file_range with the line numbers shown before editing or quoting elided code.]",
    );
    expect(result).toContain("  handle(request: string): number {");
    expect(result).toContain("    ... [lines 7-15 elided]");
    expect(result).toContain(
      "  short(): number {\n    return this.count;\n  }",
    );
    expect(result).toContain("export function helper(value: number): number {");
    expect(result).toContain("  private count = 0;");
    expect(result).toContain("export const arrow = (x: number) => x + 1;");
    expect(result).not.toContain("const inner");
  });

  it("round-trips: expanding markers from the original restores the file exactly", async () => {
    const result = await compressCode("src/service.ts", typescript, 6);
    expect(expand(result!, typescript)).toBe(typescript);
  });

  it("keeps Python docstrings and elides the rest of the body", async () => {
    const python = [
      "class Repo:",
      "    def load(self, key):",
      '        """Load a value by key."""',
      body(7, "        ", (i) => `value_${i} = key * ${i}`),
      "        return value_0",
      "",
      "def tiny():",
      "    return 1",
      "",
    ].join("\n");
    const result = await compressCode("repo.py", python, 6);
    expect(result).toContain(
      '        """Load a value by key."""\n        ... [lines 4-11 elided]',
    );
    expect(result).toContain("def tiny():\n    return 1");
    expect(expand(result!, python)).toBe(python);
  });

  it.each([
    [
      "main.go",
      "package main\n\nfunc run() int {\n" +
        body(8, "\t", (i) => `x := ${i}`) +
        "\n\treturn 0\n}\n",
      9,
    ],
    [
      "lib.rs",
      "fn run() -> i32 {\n" +
        body(8, "    ", (i) => `let x${i} = ${i};`) +
        "\n    0\n}\n",
      9,
    ],
    [
      "App.java",
      "class App {\n  int run() {\n" +
        body(8, "    ", (i) => `int x${i} = ${i};`) +
        "\n    return 0;\n  }\n}\n",
      9,
    ],
    [
      "app.cpp",
      "int run() {\n" +
        body(8, "  ", (i) => `int x${i} = ${i};`) +
        "\n  return 0;\n}\n",
      9,
    ],
    [
      "app.rb",
      "def run\n" + body(8, "  ", (i) => `x${i} = ${i}`) + "\nend\n",
      8,
    ],
  ])("elides function bodies in %s", async (file, source, elided) => {
    const result = await compressCode(file, source, 6);
    expect(result).toBeDefined();
    expect(result!.split("\n")[0]).toContain(
      `1 function bodies (${elided} lines) elided`,
    );
    expect(expand(result!, source)).toBe(source);
  });

  it("returns undefined when no body reaches the threshold", async () => {
    expect(
      await compressCode("a.ts", "function f() {\n  return 1;\n}\n", 6),
    ).toBeUndefined();
  });

  it("returns undefined for unsupported file types", async () => {
    expect(await compressCode("notes.txt", typescript, 6)).toBeUndefined();
  });

  it("returns undefined when the file does not parse cleanly", async () => {
    const broken = "function f( {\n" + body(10, "  ") + "\n";
    expect(await compressCode("broken.ts", broken, 6)).toBeUndefined();
  });

  it("round-trips on a real source file from this repository", async () => {
    const file = path.join(__dirname, "logCompressor.ts");
    const source = fs.readFileSync(file, "utf8");
    const result = await compressCode(file, source, 6);
    expect(result).toBeDefined();
    expect(result!.length).toBeLessThan(source.length);
    expect(expand(result!, source)).toBe(source);
  });
});
