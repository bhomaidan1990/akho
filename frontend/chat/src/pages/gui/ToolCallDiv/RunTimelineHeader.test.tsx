import { fireEvent, screen } from "@testing-library/react";
import {
  ChatHistoryItem,
  ChatMessage,
  ToolCallState,
} from "@continuedev/shared";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { describe, expect, it, vi } from "vitest";
import {
  createMockStore,
  getEmptyRootState,
} from "../../../util/test/mockStore";
import { renderWithProviders } from "../../../util/test/render";
import { ToolCallDiv } from "./index";

// ParallelListeners dispatches cancelStream() on mount, whose
// clearDanglingMessages cancels dangling generated calls; a real run does not.
vi.mock("../../../redux/thunks/cancelStream", () => ({
  cancelStream: () => ({ type: "chat/cancelStream/noop" }),
}));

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

function storeWith(history: ChatHistoryItem[], isStreaming = false) {
  const base = getEmptyRootState();
  return createMockStore({
    session: { ...base.session, history, isStreaming },
  } as any);
}

describe("ToolCallDiv desktop run timeline", () => {
  it("collapses finished exploration into a summary on the turn's first tool item only", async () => {
    (window as any).isDesktopShell = true;
    const round1 = [
      call(BuiltInToolNames.GrepSearch, { query: "foo" }),
      call(BuiltInToolNames.FileGlobSearch, { pattern: "*.ts" }),
      call(BuiltInToolNames.ReadFile, { filepath: "/repo/a.ts" }),
      call(BuiltInToolNames.ReadFile, { filepath: "/repo/a.ts" }),
    ];
    const round2 = [
      call(BuiltInToolNames.ReadFile, { filepath: "/repo/b.ts" }),
    ];
    const history = [
      item("user", "go", undefined),
      item("assistant", "", round1),
      item("assistant", "", round2),
    ];
    const store = storeWith(history);

    const anchor = await renderWithProviders(
      <ToolCallDiv toolCallStates={round1} historyIndex={1} />,
      { store: store as any },
    );
    expect(screen.getByTestId("run-timeline-header")).toBeInTheDocument();
    // The header aggregates the whole turn: a.ts (deduped) + b.ts from the
    // later round, and the two distinct search queries.
    expect(anchor.container.textContent).toContain(
      "Explored 2 files, 2 searches",
    );
    anchor.unmount();

    const later = await renderWithProviders(
      <ToolCallDiv toolCallStates={round2} historyIndex={2} />,
      { store: store as any },
    );
    expect(screen.queryByTestId("run-timeline-header")).not.toBeInTheDocument();
    later.unmount();
  });

  it("expands to normalized per-call lines", async () => {
    (window as any).isDesktopShell = true;
    const round1 = [
      call(BuiltInToolNames.GrepSearch, { query: "foo", filepath: "/repo" }),
      call(BuiltInToolNames.ReadFileRange, {
        filepath: "/repo/SKILL.md",
        startLine: 1,
        endLine: 80,
      }),
    ];
    const history = [
      item("user", "go", undefined),
      item("assistant", "", round1),
    ];
    const view = await renderWithProviders(
      <ToolCallDiv toolCallStates={round1} historyIndex={1} />,
      { store: storeWith(history) as any },
    );
    expect(view.container.textContent).not.toContain("Read SKILL.md L1-80");
    fireEvent.click(screen.getByTestId("run-timeline-toggle"));
    expect(view.container.textContent).toContain('Grepped "foo" in repo');
    expect(view.container.textContent).toContain("Read SKILL.md L1-80");
  });

  it("shows the derived phase label while the run is live", async () => {
    (window as any).isDesktopShell = true;
    const round1 = [call(BuiltInToolNames.GrepSearch, { query: "foo" })];
    const history = [
      item("user", "go", undefined),
      item("assistant", "", round1),
    ];
    const view = await renderWithProviders(
      <ToolCallDiv toolCallStates={round1} historyIndex={1} />,
      { store: storeWith(history, true) as any },
    );
    expect(view.container.textContent).toContain("Thinking");
    expect(view.container.textContent).not.toContain("Explored");
  });

  it("keeps approval, error, and terminal rows visible while collapsing exploration", async () => {
    (window as any).isDesktopShell = true;
    const errored = call(
      BuiltInToolNames.GrepSearch,
      { query: "boom" },
      "errored",
    );
    errored.output = [
      {
        name: "Tool Call Error",
        description: "",
        content: "ripgrep failed\n\nstack",
      },
    ];
    const generatedEdit = call(
      BuiltInToolNames.EditExistingFile,
      { filepath: "/repo/a.ts" },
      "generated",
    );
    const round1 = [
      call(BuiltInToolNames.GrepSearch, { query: "foo" }),
      errored,
      call(BuiltInToolNames.RunTerminalCommand, { command: "npm test" }),
      generatedEdit,
    ];
    const history = [
      item("user", "go", undefined),
      item("assistant", "", round1),
    ];
    const view = await renderWithProviders(
      <ToolCallDiv toolCallStates={round1} historyIndex={1} />,
      { store: storeWith(history) as any },
    );
    // Terminal row keeps its own UI (the desktop command lives in the
    // toggle's title attribute, not the text content).
    expect(screen.getByTestId("terminal-toggle")).toBeInTheDocument();
    expect(screen.getAllByTestId("tool-call-error")).toHaveLength(1);
    expect(
      screen.getByTestId(`tool-approval-${generatedEdit.toolCallId}`),
    ).toBeInTheDocument();
    // A generated call parks the run in the approval phase, which takes
    // priority over the exploration counts in the header.
    expect(view.container.textContent).toContain("Waiting for approval");
  });

  it("leaves the non-desktop path untouched", async () => {
    (window as any).isDesktopShell = false;
    const round1 = [
      call(BuiltInToolNames.GrepSearch, { query: "foo" }),
      call(BuiltInToolNames.ReadFile, { filepath: "/repo/a.ts" }),
    ];
    const history = [
      item("user", "go", undefined),
      item("assistant", "", round1),
    ];
    const view = await renderWithProviders(
      <ToolCallDiv toolCallStates={round1} historyIndex={1} />,
      { store: storeWith(history) as any },
    );
    expect(screen.queryByTestId("run-timeline-header")).not.toBeInTheDocument();
    expect(screen.getByTestId("performing-actions")).toBeInTheDocument();
  });
});
