import { ToolCallState } from "@continuedev/shared";
import { describe, expect, it } from "vitest";
import { describeToolCallMeta } from "./ToolCallMeta";

const base = {
  toolCallId: "1",
  toolCall: {
    id: "1",
    type: "function",
    function: { name: "x", arguments: "{}" },
  },
  parsedArgs: {},
} as unknown as ToolCallState;

describe("describeToolCallMeta", () => {
  it("shows result count and duration for a finished multi-result call", () => {
    const state = {
      ...base,
      status: "done",
      startedAt: 1000,
      endedAt: 2800,
      output: [1, 2, 3, 4, 5].map((i) => ({
        name: `r${i}`,
        description: "",
        content: "x",
      })),
    } as ToolCallState;
    expect(describeToolCallMeta(state, 0)).toBe("5 results · 1.8s");
  });

  it("shows line count for a single result", () => {
    const state = {
      ...base,
      status: "done",
      startedAt: 1000,
      endedAt: 1100,
      output: [{ name: "f", description: "", content: "a\nb\nc" }],
    } as ToolCallState;
    expect(describeToolCallMeta(state, 0)).toBe("3 lines · 0.1s");
  });

  it("shows elapsed seconds with one decimal while running", () => {
    const state = {
      ...base,
      status: "calling",
      startedAt: 1000,
    } as ToolCallState;
    expect(describeToolCallMeta(state, 13500)).toBe("12.5s");
  });
  it("labels ls by entries of total, not context items", () => {
    const lsBase = {
      ...base,
      status: "done",
      startedAt: 1000,
      endedAt: 1100,
      toolCall: {
        id: "1",
        type: "function",
        function: { name: "ls", arguments: "{}" },
      },
    };
    const truncated = {
      ...lsBase,
      output: [
        {
          name: "File/folder list",
          description: "",
          content:
            "908 entries in . (showing 1-200 of 908, truncated: 708 not shown)\nphoto_0005.jpeg",
        },
      ],
    } as unknown as ToolCallState;
    expect(describeToolCallMeta(truncated, 0)).toBe(
      "200 of 908 entries, truncated \u00b7 0.1s",
    );
    const complete = {
      ...lsBase,
      output: [
        {
          name: "File/folder list",
          description: "",
          content: "3 entries in . (showing 1-3 of 3, complete)\na\nb\nc",
        },
      ],
    } as unknown as ToolCallState;
    expect(describeToolCallMeta(complete, 0)).toBe("3 entries \u00b7 0.1s");
    const lastPage = {
      ...lsBase,
      output: [
        {
          name: "File/folder list",
          description: "",
          content: "250 entries in . (showing 201-250 of 250, complete)\nx",
        },
      ],
    } as unknown as ToolCallState;
    expect(describeToolCallMeta(lastPage, 0)).toBe("250 entries \u00b7 0.1s");
    const legacy = {
      ...lsBase,
      output: [
        { name: "File/folder list", description: "", content: "a\nb" },
        {
          name: "Truncation warning",
          description: "",
          content: "708 ls entries were truncated",
        },
      ],
    } as unknown as ToolCallState;
    expect(describeToolCallMeta(legacy, 0)).toBe(
      "2 of 710 entries, truncated \u00b7 0.1s",
    );
  });
});
