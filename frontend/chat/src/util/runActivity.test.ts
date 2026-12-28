import { describe, expect, it } from "vitest";
import {
  ChatHistoryItem,
  ChatMessage,
  ToolCallState,
} from "@continuedev/shared";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import {
  activityCallLabel,
  buildRunActivity,
  classifyTool,
  PHASE_LABELS,
} from "./runActivity";

let callSeq = 0;

function call(
  name: string,
  parsedArgs: any,
  status: ToolCallState["status"] = "done",
): ToolCallState {
  callSeq += 1;
  return {
    toolCallId: `call-${callSeq}`,
    toolCall: {
      id: `call-${callSeq}`,
      type: "function",
      function: { name, arguments: JSON.stringify(parsedArgs ?? {}) },
    },
    status,
    parsedArgs,
  };
}

function item(
  role: ChatMessage["role"],
  content: string,
  toolCallStates?: ToolCallState[],
): ChatHistoryItem {
  return {
    message: { role, content } as ChatMessage,
    contextItems: [],
    ...(toolCallStates && { toolCallStates }),
  };
}

function user(text: string): ChatHistoryItem {
  return item("user", text);
}

function assistantRound(
  states: ToolCallState[],
  content = "",
): ChatHistoryItem {
  return item("assistant", content, states);
}

describe("classifyTool", () => {
  it("maps built-in tools to categories", () => {
    expect(classifyTool(BuiltInToolNames.GrepSearch)).toBe("explore");
    expect(classifyTool(BuiltInToolNames.ReadFile)).toBe("explore");
    expect(classifyTool(BuiltInToolNames.CodebaseTool)).toBe("explore");
    expect(classifyTool(BuiltInToolNames.EditExistingFile)).toBe("edit");
    expect(classifyTool(BuiltInToolNames.RenameFile)).toBe("edit");
    expect(classifyTool(BuiltInToolNames.RunTerminalCommand)).toBe("terminal");
    expect(classifyTool(BuiltInToolNames.SearchWeb)).toBe("web");
    expect(classifyTool(BuiltInToolNames.CallMcpTool)).toBe("mcp");
    expect(classifyTool(BuiltInToolNames.DelegateWrite)).toBe("delegate");
  });

  it("classifies browser_ prefixed tools as web and unknown tools as other", () => {
    expect(classifyTool("browser_read_page")).toBe("web");
    expect(classifyTool("some_third_party_tool")).toBe("other");
  });
});

describe("activityCallLabel", () => {
  it("normalizes grep with scope", () => {
    expect(
      activityCallLabel(BuiltInToolNames.GrepSearch, {
        query: "useEffect",
        filepath: "/repo/frontend",
      }),
    ).toBe('Grepped "useEffect" in frontend');
  });

  it("normalizes read_file_range with line numbers", () => {
    expect(
      activityCallLabel(BuiltInToolNames.ReadFileRange, {
        filepath: "/repo/desktop/skills/ponytail/SKILL.md",
        startLine: 1,
        endLine: 80,
      }),
    ).toBe("Read SKILL.md L1-80");
  });

  it("normalizes edit, create, rename, terminal, mcp and unknown tools", () => {
    expect(
      activityCallLabel(BuiltInToolNames.EditExistingFile, {
        filepath: "/repo/src/app.ts",
      }),
    ).toBe("Edited app.ts");
    expect(
      activityCallLabel(BuiltInToolNames.CreateNewFile, {
        filepath: "/repo/src/new.ts",
      }),
    ).toBe("Created new.ts");
    expect(
      activityCallLabel(BuiltInToolNames.RenameFile, {
        oldPath: "/repo/old.md",
        newPath: "/repo/new.md",
      }),
    ).toBe("Renamed old.md → new.md");
    expect(
      activityCallLabel(BuiltInToolNames.RunTerminalCommand, {
        command: "npm test",
      }),
    ).toBe("Ran: npm test");
    expect(
      activityCallLabel(BuiltInToolNames.CallMcpTool, {
        server_id: "workspace",
        tool_name: "read_file",
      }),
    ).toBe("MCP workspace.read_file");
    expect(activityCallLabel("custom_tool", {})).toBe("custom tool");
  });
});

describe("buildRunActivity", () => {
  // Three model rounds: exploration, then an edit + terminal round, then a
  // round that is still generating.
  function threeRoundHistory(): ChatHistoryItem[] {
    return [
      user("fix the bug"),
      assistantRound([
        call(BuiltInToolNames.GrepSearch, { query: "useEffect" }),
        call(BuiltInToolNames.FileGlobSearch, { pattern: "*.ts" }),
        call(BuiltInToolNames.ReadFile, { filepath: "/repo/SKILL.md" }),
        call(BuiltInToolNames.ReadFileRange, {
          filepath: "/repo/SKILL.md",
          startLine: 1,
          endLine: 80,
        }),
        call(BuiltInToolNames.RunTerminalCommand, { command: "npm test" }),
      ]),
      assistantRound(
        [
          call(BuiltInToolNames.GrepSearch, { query: "useEffect" }),
          call(BuiltInToolNames.ReadFile, { filepath: "/repo/util.ts" }),
          call(BuiltInToolNames.EditExistingFile, {
            filepath: "/repo/util.ts",
          }),
          call(BuiltInToolNames.RunTerminalCommand, {
            command: "npm run test",
          }),
        ],
        "Fixing the reducer",
      ),
      assistantRound([
        call(BuiltInToolNames.GrepSearch, { query: "pending" }, "generating"),
      ]),
    ];
  }

  it("counts distinct explored files and searches across rounds", () => {
    const activity = buildRunActivity(threeRoundHistory());
    // SKILL.md is read twice but counted once; util.ts adds one more.
    expect(activity.fileCount).toBe(2);
    // "useEffect" is grepped twice but counted once; the glob pattern adds one.
    expect(activity.searchCount).toBe(2);
  });

  it("excludes canceled calls and edit targets from exploration counts", () => {
    const history = [
      user("go"),
      assistantRound([
        call(BuiltInToolNames.ReadFile, { filepath: "/repo/a.ts" }, "canceled"),
        call(BuiltInToolNames.ReadFile, { filepath: "/repo/b.ts" }),
        call(BuiltInToolNames.EditExistingFile, { filepath: "/repo/b.ts" }),
      ]),
    ];
    const activity = buildRunActivity(history);
    expect(activity.fileCount).toBe(1);
    expect(activity.calls).toHaveLength(2);
  });

  it("derives the phase from tool statuses and streaming", () => {
    expect(buildRunActivity(threeRoundHistory()).phase).toBe("done");

    const approving: ChatHistoryItem[] = [
      user("go"),
      assistantRound([
        call(BuiltInToolNames.RunTerminalCommand, {}, "generated"),
      ]),
    ];
    expect(buildRunActivity(approving).phase).toBe("awaiting_approval");

    const editing: ChatHistoryItem[] = [
      user("go"),
      assistantRound([call(BuiltInToolNames.EditExistingFile, {}, "calling")]),
    ];
    expect(buildRunActivity(editing).phase).toBe("editing");

    const exploring: ChatHistoryItem[] = [
      user("go"),
      assistantRound([call(BuiltInToolNames.GrepSearch, {}, "calling")]),
    ];
    expect(buildRunActivity(exploring).phase).toBe("exploring");

    const terminal: ChatHistoryItem[] = [
      user("go"),
      assistantRound([
        call(BuiltInToolNames.RunTerminalCommand, {}, "calling"),
      ]),
    ];
    expect(buildRunActivity(terminal).phase).toBe("executing");

    expect(buildRunActivity([], true).phase).toBe("thinking");
    expect(
      buildRunActivity([user("go"), assistantRound([], "writing now")], true)
        .phase,
    ).toBe("planning");
  });

  it("only traces the turn since the last user message", () => {
    const history = [
      user("first"),
      assistantRound([
        call(BuiltInToolNames.ReadFile, { filepath: "/repo/old.ts" }),
      ]),
      user("second"),
      assistantRound([
        call(BuiltInToolNames.ReadFile, { filepath: "/repo/new.ts" }),
      ]),
    ];
    const activity = buildRunActivity(history);
    expect(activity.fileCount).toBe(1);
    expect(activity.calls.map((entry) => entry.label)).toEqual(["Read new.ts"]);
  });

  it("labels every phase except done for the UI", () => {
    const phases = Object.keys(PHASE_LABELS).filter((p) => p !== "done");
    for (const phase of phases) {
      expect(PHASE_LABELS[phase as keyof typeof PHASE_LABELS]).not.toBe("");
    }
  });
});
