import { ApplyState, ToolCallState } from "@continuedev/shared";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { describe, expect, it } from "vitest";
import {
  getReviewableApplyStates,
  groupConversationFileChanges,
  groupPendingFileChanges,
  diffApplyState,
  rejectSegment,
  segmentDiff,
} from "./changes";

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

  it("can include settled edits for the Edited card history", () => {
    const states: ApplyState[] = [
      {
        streamId: "a",
        filepath: "/w/a.ts",
        status: "closed",
        numDiffs: 1,
        txOutcome: "applied",
      },
      { streamId: "b", filepath: "/w/b.ts", status: "done", numDiffs: 1 },
    ];
    expect(
      groupConversationFileChanges(states, []).map((f) => f.filepath),
    ).toEqual(["/w/b.ts"]);
    expect(
      groupConversationFileChanges(states, [], true).map((f) => f.filepath),
    ).toEqual(["/w/a.ts", "/w/b.ts"]);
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

describe("diffApplyState", () => {
  it("does not count a phantom blank line for creations or deletions", async () => {
    const { diffApplyState, diffStats } = await import("./changes");
    const state = {
      streamId: "edit",
      originalFileContent: "",
      fileContent: "line",
    };
    expect(diffStats(diffApplyState(state))).toEqual({ added: 1, removed: 0 });
    expect(
      diffStats(
        diffApplyState({
          ...state,
          originalFileContent: "line",
          fileContent: "",
        }),
      ),
    ).toEqual({ added: 0, removed: 1 });
  });

  it("computes added/removed lines with line numbers", async () => {
    const { diffApplyState, diffStats } = await import("./changes");
    const lines = diffApplyState({
      streamId: "x",
      status: "done",
      originalFileContent: "a\nb\nc",
      fileContent: "a\nB\nc\nd",
    });
    expect(lines).not.toBeNull();
    expect(diffStats(lines)).toEqual({ added: 2, removed: 1 });
    expect(lines?.find((l) => l.kind === "added")?.newLine).toBe(2);
  });


  it("records synchronous diff cost for representative files and transaction batches", async () => {
    const { diffApplyState } = await import("./changes");
    const measure = (lineCount: number) => {
      const before = Array.from(
        { length: lineCount },
        (_, index) => `const value${index} = ${index};`,
      ).join("\n");
      const after = before.replace("value0 = 0", "value0 = -1");
      const started = performance.now();
      const lines = diffApplyState({
        streamId: `benchmark-${lineCount}`,
        originalFileContent: before,
        fileContent: after,
      });
      const elapsedMs = performance.now() - started;
      expect(lines).not.toBeNull();
      return { lineCount, elapsedMs: Number(elapsedMs.toFixed(2)) };
    };

    const singleTransaction = [128, 512, 1024].map(measure);
    const batchStarted = performance.now();
    const batch = [1, 2, 3].map(() => measure(512));
    const batchElapsedMs = Number(
      (performance.now() - batchStarted).toFixed(2),
    );

    // Informational baseline only: hardware-dependent timings are not
    // asserted in CI. Keep this output with the test run for comparison.
    console.info(
      "[diff-performance-baseline]",
      JSON.stringify({ singleTransaction, batch, batchElapsedMs }),
    );
  });

  it("returns null without both contents", async () => {
    const { diffApplyState } = await import("./changes");
    expect(
      diffApplyState({ streamId: "x", status: "done", fileContent: "a" }),
    ).toBeNull();
  });
});

describe("rejectSegment", () => {
  it.each([
    ["a replaced line", "a\nb\nc\n", "a\nB\nc\n"],
    ["an added first line", "a\nb", "new\na\nb"],
    ["a removed last line", "a\nb\n", "a\n"],
    ["a removed final newline", "a\n", "a"],
    ["a new file", "", "a\nb\n"],
    ["an emptied file", "a\nb\n", ""],
    ["Windows line endings", "a\r\nb\r\n", "a\r\nB\r\n"],
    ["mixed removals and additions", "a\nb\nc\nd", "x\na\ny\nd\nz"],
  ])("restores the original after rejecting %s", (_, before, after) => {
    let content = after;
    for (;;) {
      const lines = diffApplyState({
        streamId: "x",
        originalFileContent: before,
        fileContent: content,
      })!;
      const change = segmentDiff(lines).find((segment) => segment.changed);
      if (!change) break;
      content = rejectSegment(lines, change);
    }
    expect(content).toBe(before);
  });
});
