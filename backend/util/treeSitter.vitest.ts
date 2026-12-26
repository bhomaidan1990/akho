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
});
