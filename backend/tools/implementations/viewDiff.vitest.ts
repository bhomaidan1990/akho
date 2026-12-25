import { expect, test, vi } from "vitest";
import { DEFAULT_GIT_DIFF_LINE_LIMIT, viewDiffImpl } from "./viewDiff";
import { ToolExtras } from "../..";
import { compileChatMessages } from "../../llm/countTokens";

const getDiff = vi.fn();
const mockExtras = {
  ide: { getDiff },
  llm: { model: "gpt-4", contextLength: 128000 },
} as unknown as ToolExtras;

test.each(["gpt-4", "claude-3-5-sonnet"])(
  "fits a partial review after reserving system and output tokens for %s",
  (modelName) => {
    const content = "+return a - b\n" + " unchanged\n".repeat(500);
    const result = compileChatMessages({
      modelName,
      knownContextLength: 2048,
      maxTokens: 1000,
      supportsImages: false,
      msgs: [
        { role: "system", content: " rule".repeat(500) },
        { role: "user", content: "Review changes" },
        {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "diff",
              type: "function",
              function: { name: "view_diff", arguments: "{}" },
            },
          ],
        },
        {
          role: "tool",
          toolCallId: "diff",
          content,
          metadata: { reviewDiff: true },
        },
      ],
    });
    expect(result.didPrune).toBe(true);
    expect(result.compiledChatMessages).toContainEqual({
      role: "user",
      content: "Review changes",
    });
    const review = result.compiledChatMessages.at(-1)?.content;
    expect(review).toContain("+return a - b");
    expect(review).toContain("partial");
    expect(result.contextPercentage).toBeLessThanOrEqual(1);
  },
);

test("review prioritizes modified files and discloses context truncation", async () => {
  getDiff.mockResolvedValue([
    "diff --git a/old.md b/old.md\ndeleted file mode 100644\n" +
      "-removed\n".repeat(500),
    "diff --git a/calc.py b/calc.py\n+return a - b",
  ]);
  const [summary, diff, warning] = await viewDiffImpl(
    {},
    {
      ...mockExtras,
      llm: { ...mockExtras.llm, contextLength: 256 },
    },
  );
  expect(getDiff).toHaveBeenCalledWith(true);
  expect(summary.content).toContain("user did not paste");
  expect(summary.content).toContain("2 changed file(s): calc.py, old.md");
  expect(summary.content).toContain("partial");
  expect(diff.content).toContain("+return a - b");
  expect(warning.content).toContain("partial");
});

test("viewDiff should not truncate diffs under line limit", async () => {
  // Create a small diff with just a few lines
  const smallDiff = [
    "diff --git a/file1.txt b/file1.txt",
    "index 1234..5678 100644",
    "--- a/file1.txt",
    "+++ b/file1.txt",
    "@@ -1,3 +1,4 @@",
    " line1",
    "-line2",
    "+line2 modified",
    "+line3 added",
  ];

  getDiff.mockResolvedValue(smallDiff);

  const result = await viewDiffImpl({}, mockExtras);

  expect(result).toHaveLength(2); // Summary + diff, no warning
  expect(result[0].content).toContain("1 changed file(s): file1.txt");
  expect(result[1].name).toBe("Diff");
  expect(result[1].content).toBe(smallDiff.join("\n"));
});

test("viewDiff should truncate diffs exceeding line limit", async () => {
  // Create a large diff that exceeds the line limit
  const largeDiffLines = Array(DEFAULT_GIT_DIFF_LINE_LIMIT + 1000).fill(
    "line content",
  );
  const largeDiff = [
    "diff --git a/file1.txt b/file1.txt",
    "index 1234..5678 100644",
    ...largeDiffLines,
  ];

  getDiff.mockResolvedValue([largeDiff.join("\n")]);

  const result = await viewDiffImpl({}, mockExtras);

  expect(result).toHaveLength(3); // Summary + diff + warning

  // Count the number of lines in the result
  const resultLines = result[1].content.split("\n");
  expect(resultLines.length).toBe(DEFAULT_GIT_DIFF_LINE_LIMIT);

  // Check the warning
  expect(result[2].name).toBe("Truncation warning");
  expect(result[2].content).toContain("truncated");
  expect(result[2].content).toContain(`${DEFAULT_GIT_DIFF_LINE_LIMIT} lines`);
});

test("viewDiff should handle multiple diffs correctly", async () => {
  const DEFAULT_GIT_DIFF_LINE_LIMIT = 5000;

  // Create multiple diffs that together exceed the line limit
  const diff1Lines = Array(3000).fill("diff1 line");
  const diff2Lines = Array(3000).fill("diff2 line");
  const diff1 = diff1Lines.join("\n");
  const diff2 = diff2Lines.join("\n");

  getDiff.mockResolvedValue([diff1, diff2]);

  const result = await viewDiffImpl({}, mockExtras);

  expect(result).toHaveLength(3); // Summary + diff + warning

  // Count the number of lines in the result
  const resultLines = result[1].content.split("\n");
  expect(resultLines.length).toBe(DEFAULT_GIT_DIFF_LINE_LIMIT);

  // Check the warning
  expect(result[2].name).toBe("Truncation warning");
});

test("summary names spaced, renamed and quoted paths", async () => {
  getDiff.mockResolvedValue([
    "diff --git a/my file.txt b/my file.txt\n--- a/my file.txt\n+++ b/my file.txt\n@@\n+x",
    "diff --git a/old name.txt b/new name.txt\nsimilarity index 90%\nrename from old name.txt\nrename to new name.txt\n--- a/old name.txt\n+++ b/new name.txt\n@@\n+x",
    'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"\n--- "a/caf\\303\\251.txt"\n+++ "b/caf\\303\\251.txt"\n@@\n+x',
  ]);
  const [summary] = await viewDiffImpl({}, mockExtras);
  expect(summary.content).toContain(
    "3 changed file(s): my file.txt, new name.txt, caf\u00e9.txt",
  );
});
