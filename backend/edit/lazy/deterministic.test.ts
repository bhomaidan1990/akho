import fs from "node:fs";
import path from "node:path";

// @ts-ignore no typings available
import { diff as myersDiff } from "myers-diff";
import { DiffLine } from "../..";
import { myersDiff as continueMyersDiff } from "../../diff/myers";
import { dedent } from "@continuedev/shared/util";
import { deterministicApplyLazyEdit } from "./deterministic";

const UNIFIED_DIFF_SYMBOLS = {
  same: "",
  new: "+",
  old: "-",
};

async function collectDiffs(
  oldFile: string,
  newFile: string,
  filename: string,
): Promise<{ ourDiffs: DiffLine[]; myersDiffs: any }> {
  const ourDiffs: DiffLine[] = [];

  for (const diffLine of (await deterministicApplyLazyEdit({
    oldFile,
    newLazyFile: newFile,
    filename,
  })) ?? []) {
    ourDiffs.push(diffLine);
  }

  const myersDiffs = myersDiff(oldFile, newFile);

  return { ourDiffs, myersDiffs };
}

function displayDiff(diff: DiffLine[]) {
  return diff
    .map(({ type, line }) =>
      type === "same" ? line : `${UNIFIED_DIFF_SYMBOLS[type]} ${line}`,
    )
    .join("\n");
}

function normalizeDisplayedDiff(d: string): string {
  return d
    .split("\n")
    .map((line) => (line.trim() === "" ? "" : line))
    .join("\n");
}

function readExample(file: string) {
  const testFilePath = path.join(
    __dirname,
    "edit",
    "lazy",
    "test-examples",
    file + ".diff",
  );
  const [oldFile, newFile, expectedDiff] = fs
    .readFileSync(testFilePath, "utf-8")
    .split("\n---\n")
    .map((s) => s.replace(/^\n+/, "").trimEnd());
  return { testFilePath, oldFile, newFile, expectedDiff };
}

async function expectDiff(file: string) {
  const { testFilePath, oldFile, newFile, expectedDiff } = readExample(file);
  const { ourDiffs: streamDiffs } = await collectDiffs(oldFile, newFile, file);
  const displayedDiff = displayDiff(streamDiffs);

  if (!expectedDiff || expectedDiff.trim() === "") {
    console.log(
      "Expected diff was empty. Writing computed diff to the test file",
    );
    fs.writeFileSync(
      testFilePath,
      `${oldFile}\n\n---\n\n${newFile}\n\n---\n\n${displayDiff(
        continueMyersDiff(oldFile, newFile),
      )}`,
    );

    throw new Error("Expected diff is empty");
  }

  expect(normalizeDisplayedDiff(displayedDiff)).toEqual(
    normalizeDisplayedDiff(expectedDiff),
  );
}

describe("deterministicApplyLazyEdit(", () => {
  test("no changes", async () => {
    const file = dedent`
        function test() {
            return 1;
        }

        function test2(a) {
            return a * 2;
        }
    `;

    const { ourDiffs: streamDiffs, myersDiffs } = await collectDiffs(
      file,
      file,
      "test.js",
    );

    expect(streamDiffs).toEqual(
      file.split("\n").map((line) => ({
        line,
        type: "same",
      })),
    );

    expect(myersDiffs).toEqual([]);
  });

  test("fastapi", async () => {
    await expectDiff("fastapi.py");
  });

  test("calculator exp", async () => {
    await expectDiff("calculator-exp.js");
  });

  test("calculator exp2", async () => {
    await expectDiff("calculator-exp2.js");
  });

  test("calculator comments", async () => {
    await expectDiff("calculator-comments.js");
  });

  test("calculator docstrings", async () => {
    await expectDiff("calculator-docstrings.js");
  });

  test("rejects calculator stateless because it removes too much code", async () => {
    const { oldFile, newFile } = readExample("calculator-stateless.js");
    expect(
      await deterministicApplyLazyEdit({
        oldFile,
        newLazyFile: newFile,
        filename: "calculator-stateless.js",
      }),
    ).toBeUndefined();
  });

  test.each([
    ["at the end", "  first();\n  second();\n  third();"],
    ["before a kept line", "  first();\n  second();\n  return 1;"],
  ])(
    "keeps old code when new code precedes a lazy block %s",
    async (_, body) => {
      const lines = body.split("\n");
      const kept = body.includes("return") ? "\n  return 1;" : "";
      const { ourDiffs } = await collectDiffs(
        `function run() {\n${body}\n}`,
        `function run() {\n  const added = 5;\n  // ... existing code ...${kept}\n}`,
        "run.js",
      );
      expect(ourDiffs.filter(({ type }) => type === "old")).toEqual([]);
      expect(ourDiffs.map(({ line }) => line)).toEqual([
        "function run() {",
        "  const added = 5;",
        ...lines,
        "}",
      ]);
    },
  );

  test("top level same blocks", async () => {
    await expectDiff("top-level-same.js");
  });

  test("gui add toggle", async () => {
    await expectDiff("gui.js");
  });

  test("rust calculator", async () => {
    await expectDiff("rust-calc-exp.rs");
  });

  test("no lazy blocks", async () => {
    await expectDiff("no-lazy.js");
  });

  test("no lazy blocks in single top level class", async () => {
    await expectDiff("no-lazy-single-class.js");
  });

  test("should acknowledge jsx_expression lazy comments", async () => {
    await expectDiff("migration-page.tsx");
  });

  test("should handle case where surrounding class is neglected, with lazy block surrounding", async () => {
    await expectDiff("calculator-class-neglected.js");
  });

  test("should handle case where surrounding class is neglected, without lazy block surrounding", async () => {
    await expectDiff("calculator-only-method.js");
  });
});
