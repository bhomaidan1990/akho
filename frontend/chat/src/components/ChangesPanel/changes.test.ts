import { ApplyState, ToolCallState } from "@continuedev/shared";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { describe, expect, it } from "vitest";
import {
  getApplyStateDiffCount,
  getReviewableApplyStates,
  groupConversationFileChanges,
  groupPendingFileChanges,
} from "./changes";
import { computeDiffSummary, DIFF_INPUT_BUDGET } from "./diffStats";

describe("Changes panel grouping", () => {
  it("groups pending operations by filepath and preserves their stream IDs", () => {
    const states: ApplyState[] = [
      {
        streamId: "a",
        filepath: "/workspace/src/a.ts",
        status: "done",
        numDiffs: 2,
      },
      {
        streamId: "b",
        filepath: "/workspace/src/b.ts",
        status: "streaming",
        numDiffs: 1,
      },
      {
        streamId: "c",
        filepath: "/workspace/src/a.ts",
        status: "done",
        numDiffs: 3,
      },
      {
        streamId: "d",
        filepath: "/workspace/src/old.ts",
        status: "closed",
        numDiffs: 4,
      },
    ];

    const groups = groupPendingFileChanges(states);

    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      filepath: "/workspace/src/a.ts",
      diffCount: 5,
      applyStates: [{ streamId: "a" }, { streamId: "c" }],
    });
    expect(groups[1]).toMatchObject({
      filepath: "/workspace/src/b.ts",
      diffCount: 1,
    });
  });

  it("includes successfully created files without inventing review actions", () => {
    const createdFileToolCall = {
      status: "done",
      toolCall: {
        function: { name: BuiltInToolNames.CreateNewFile },
      },
      output: [
        {
          name: "newFeature.ts",
          description: "/workspace/src/newFeature.ts",
          content: "File created successfully",
          uri: {
            type: "file",
            value: "/workspace/src/newFeature.ts",
          },
        },
      ],
    } as unknown as ToolCallState;

    const files = groupConversationFileChanges([], [createdFileToolCall]);

    expect(files).toEqual([
      {
        filepath: "/workspace/src/newFeature.ts",
        applyStates: [],
        diffCount: 1,
        created: true,
      },
    ]);
  });

  it("retains accepted transaction counts in the Changes history", () => {
    const accepted: ApplyState = {
      streamId: "accepted",
      filepath: "/w/a.ts",
      status: "closed",
      numDiffs: 0,
      txOutcome: "applied",
      originalFileContent: "before\n",
      fileContent: "after\n",
    };

    const [file] = groupPendingFileChanges([accepted], true);
    expect(file).toMatchObject({
      filepath: "/w/a.ts",
      diffCount: 1,
    });
    expect(getReviewableApplyStates([accepted])).toEqual([]);
  });

  it("can include settled edits for the Edited card history", () => {
    const states: ApplyState[] = [
      {
        streamId: "a",
        filepath: "/w/a.ts",
        status: "closed",
        numDiffs: 0,
        txOutcome: "applied",
        originalFileContent: "before\n",
        fileContent: "after\n",
      },
      { streamId: "b", filepath: "/w/b.ts", status: "done", numDiffs: 1 },
    ];
    expect(
      groupConversationFileChanges(states, []).map((file) => file.filepath),
    ).toEqual(["/w/b.ts"]);
    expect(
      groupConversationFileChanges(states, [], true).map(
        (file) => file.filepath,
      ),
    ).toEqual(["/w/a.ts", "/w/b.ts"]);
    expect(
      groupConversationFileChanges(states, [], true)[0].diffCount,
    ).toBe(1);
  });

  it("does not count failed or unchanged settled transactions as edits", () => {
    expect(
      getApplyStateDiffCount({
        streamId: "failed",
        filepath: "/w/failed.ts",
        status: "closed",
        txOutcome: "failed",
      }),
    ).toBe(0);
    expect(
      getApplyStateDiffCount({
        streamId: "unchanged",
        filepath: "/w/unchanged.ts",
        status: "closed",
        txOutcome: "applied",
        originalFileContent: "same\n",
        fileContent: "same\n",
      }),
    ).toBe(0);
  });

  it("exposes only completed diffs to accept/reject controls", () => {
    const states: ApplyState[] = [
      { streamId: "done", filepath: "a.ts", status: "done" },
      { streamId: "streaming", filepath: "b.ts", status: "streaming" },
      { streamId: "closed", filepath: "c.ts", status: "closed" },
    ];

    expect(
      getReviewableApplyStates(states).map((state) => state.streamId),
    ).toEqual(["done"]);
  });
});

describe("bounded diff summaries", () => {
  it("counts added and removed lines without creating a full renderer diff", () => {
    expect(computeDiffSummary("a\nb\nc", "a\nB\nc\nd")).toEqual({
      added: 2,
      removed: 1,
    });
  });

  it("does not count a phantom blank line for file creation or deletion", () => {
    expect(computeDiffSummary("", "line")).toEqual({
      added: 1,
      removed: 0,
    });
    expect(computeDiffSummary("line", "")).toEqual({
      added: 0,
      removed: 1,
    });
  });

  it("preserves existing newline and CRLF counting semantics", () => {
    expect(computeDiffSummary("a\n", "a")).toEqual({
      added: 0,
      removed: 1,
    });
    expect(computeDiffSummary("a\r\nb\r\n", "a\r\nB\r\n")).toEqual({
      added: 1,
      removed: 1,
    });
  });

  it("returns a lightweight fallback when the explicit input budget is exceeded", () => {
    const large = "x".repeat(DIFF_INPUT_BUDGET.maxCharacters + 1);
    expect(computeDiffSummary("", large)).toBeNull();
  });

  it("falls back when the combined line budget is exceeded", () => {
    const large = Array.from(
      { length: DIFF_INPUT_BUDGET.maxLines + 1 },
      (_, index) => `line ${index}`,
    ).join("\n");
    expect(computeDiffSummary("", large)).toBeNull();
  });

  it("records the Myers diff baseline for the M0 synthetic workloads", () => {
    const measure = (lineCount: number) => {
      const before = Array.from(
        { length: lineCount },
        (_, index) => `const value${index} = ${index};`,
      ).join("\n");
      const after = before.replace("value0 = 0", "value0 = -1");
      const started = performance.now();
      const summary = computeDiffSummary(before, after);
      const elapsedMs = performance.now() - started;
      expect(summary).toEqual({ added: 1, removed: 1 });
      return { lineCount, elapsedMs: Number(elapsedMs.toFixed(2)) };
    };

    const singleTransaction = [128, 512, 1024].map(measure);
    const batchStarted = performance.now();
    const batch = [1, 2, 3].map(() => measure(512));
    const batchElapsedMs = Number(
      (performance.now() - batchStarted).toFixed(2),
    );

    // Informational only: no machine-specific timing threshold in CI.
    console.info(
      "[diff-performance-m3]",
      JSON.stringify({ singleTransaction, batch, batchElapsedMs }),
    );
  });
});
