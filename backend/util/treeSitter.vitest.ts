import { describe, expect, it } from "vitest";
import { getParserForFile } from "./treeSitter";

describe("treeSitter parser", () => {
  it("loads TypeScript grammar repeatedly without reinit invalidation", async () => {
    for (let i = 0; i < 3; i++) {
      const parser = await getParserForFile("file:///ws/src/app.ts");
      expect(parser).toBeDefined();
      const tree = parser!.parse("export const greeting = 'hi';");
      expect(tree?.rootNode.type).toBe("program");
      expect(tree?.rootNode.hasError).toBe(false);
    }
  });

  it.each([
    ["app.ts", "export const x: number = 1;"],
    ["app.tsx", "export const el = <div>{1}</div>;"],
    ["app.js", "const x = 1;"],
    ["app.py", "x = 1\n"],
    ["app.rs", "fn main() {}"],
    ["app.go", "package main\nfunc main() {}"],
    ["App.java", "class App {}"],
    ["app.c", "int main() { return 0; }"],
    ["app.cpp", "int main() { return 0; }"],
  ])("loads grammar and parses sample for %s", async (file, sample) => {
    const parser = await getParserForFile(`file:///ws/${file}`);
    expect(parser, file).toBeDefined();
    const tree = parser!.parse(sample);
    expect(tree?.rootNode.hasError, file).toBe(false);
  });
});
