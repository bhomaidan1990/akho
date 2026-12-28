import { JSONContent } from "@tiptap/core";
import {
  AssistantChatMessage,
  InputModifiers,
  PromptLog,
} from "@continuedev/shared";
import { describe, expect, it, vi } from "vitest";
import { createMockStore } from "../../util/test/mockStore";
import { streamResponseThunk } from "./streamResponse";

// Mock system message construction to keep test readable
vi.mock("../util/getBaseSystemMessage", () => ({
  getBaseSystemMessage: vi.fn(),
}));

import { getBaseSystemMessage } from "../util/getBaseSystemMessage";

vi.mock("uuid", () => ({
  v4: vi.fn(() => "mock-uuid-123"),
}));

vi.mock(
  "../../components/mainInput/TipTapEditor/utils/resolveEditorContent",
  () => ({
    resolveEditorContent: vi.fn(),
  }),
);

import { ModelDescription } from "@continuedev/shared";
import { serializeTool } from "@continuedev/shared/tools";
import {
  editFileTool,
  globSearchTool,
  grepSearchTool,
  lsTool,
  loadToolsTool,
  multiEditTool,
  readCurrentlyOpenFileTool,
  readFileRangeTool,
  readFileTool,
  runTerminalCommandTool,
  singleFindAndReplaceTool,
  viewDiffTool,
} from "@continuedev/shared/tools/definitions";
import { resolveEditorContent } from "../../components/mainInput/TipTapEditor/utils/resolveEditorContent";
import { MockIdeMessenger } from "../../context/MockIdeMessenger";
import { newSession } from "../slices/sessionSlice";
import { RootState } from "../store";
import { callToolById } from "./callToolById";
import { cancelStream } from "./cancelStream";
import { readmeReplacement } from "./readmeUpdate";
import { getRootStateWithClaude } from "./streamResponse.test";

const grepTool = serializeTool(grepSearchTool);
const grepName = grepTool.function.name;
const editTool = serializeTool(editFileTool);
const editName = editTool.function.name;
const terminalTool = serializeTool(runTerminalCommandTool);
const terminalName = terminalTool.function.name;

const mockGetBaseSystemMessage = vi.mocked(getBaseSystemMessage);

const mockResolveEditorContent = vi.mocked(resolveEditorContent);

const mockClaudeModel: ModelDescription = {
  title: "Claude 3.5 Sonnet",
  model: "claude-3-5-sonnet-20241022",
  provider: "anthropic",
  underlyingProviderName: "anthropic",
  completionOptions: { reasoningBudgetTokens: 2048 },
  capabilities: { tools: true, uploadImage: true },
};

// Mock editor state (what user types in the input)
const mockEditorState: JSONContent = {
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [{ type: "text", text: "Hello, please help me with this code" }],
    },
  ],
};

// Mock input modifiers (codebase context, etc.)
const mockModifiers: InputModifiers = {};

beforeEach(() => {
  vi.clearAllMocks();
  // Default mock for resolveEditorContent (can be overridden in individual tests)
  mockResolveEditorContent.mockResolvedValue({
    selectedContextItems: [],
    selectedCode: [],
    content: "Hello, please help me with this code",
  });

  mockGetBaseSystemMessage.mockReturnValue("You are a helpful assistant.");
});

describe("streamResponseThunk - tool calls", () => {
  it.each([true, false])(
    "sends the typed text for memory recall on every step (memory: %s)",
    async (memoryEnabled) => {
      const state = getRootStateWithClaude();
      state.session.mode = "agent";
      state.ui.memoryEnabled = memoryEnabled;
      state.config.config.tools = [grepTool];
      const store = createMockStore(state);
      const messenger = store.mockIdeMessenger;
      const stream = vi.spyOn(messenger, "llmStreamChat");
      const compiled: (string | undefined)[] = [];
      messenger.responseHandlers["llm/compileChat"] = async ({
        messages,
        recallText,
      }) => {
        compiled.push(recallText);
        if (compiled.length === 1) {
          messenger.chatResponse = [
            {
              role: "assistant",
              content: "",
              toolCalls: [
                {
                  id: "missing",
                  function: { name: "code_browse", arguments: "{}" },
                },
              ],
            },
          ];
        } else {
          messenger.setChatResponseText("Done");
        }
        return {
          compiledChatMessages: messages,
          didPrune: false,
          contextPercentage: 0,
        };
      };
      await store.dispatch(
        streamResponseThunk({
          editorState: {
            type: "doc",
            content: [
              ...mockEditorState.content!,
              { type: "codeBlock", attrs: { item: { content: "pnpm" } } },
              {
                type: "paragraph",
                content: [{ type: "text", text: "and explain it" }],
              },
            ],
          },
          modifiers: mockModifiers,
        }) as any,
      );
      const expected = memoryEnabled
        ? "Hello, please help me with this code and explain it"
        : undefined;
      expect(compiled).toEqual([expected, expected]);
      expect(stream.mock.calls.map(([data]) => data.recallText)).toEqual([
        expected,
        expected,
      ]);
    },
  );

  it.each([
    ["code_browse", false],
    ["code_browse", true],
    [editName, true],
  ] as const)(
    "rejects unavailable %s without executing or looping (repeat: %s)",
    async (name, repeat) => {
      const state = getRootStateWithClaude();
      state.session.mode = "agent";
      state.config.config.tools = [grepTool, editTool];
      state.ui.toolSettings[editName] = "disabled";
      const store = createMockStore(state);
      const messenger = store.mockIdeMessenger;
      const request = vi.spyOn(messenger, "request");
      const stream = vi.spyOn(messenger, "llmStreamChat");
      let rounds = 0;
      messenger.responseHandlers["llm/compileChat"] = async ({ messages }) => {
        rounds++;
        if (rounds === 1 || (repeat && rounds === 2)) {
          messenger.chatResponse = [
            {
              role: "assistant",
              content: "",
              toolCalls: [
                {
                  id: `missing-${rounds}`,
                  function: { name, arguments: "{}" },
                },
              ],
            },
          ];
        } else {
          messenger.setChatResponseText("Recovered");
        }
        return {
          compiledChatMessages: messages,
          didPrune: false,
          contextPercentage: 0,
        };
      };
      await store.dispatch(
        streamResponseThunk({
          editorState: mockEditorState,
          modifiers: mockModifiers,
        }) as any,
      );
      expect(stream).toHaveBeenCalledTimes(2);
      expect(request).not.toHaveBeenCalledWith(
        "tools/preprocessArgs",
        expect.anything(),
      );
      expect(request).not.toHaveBeenCalledWith("tools/call", expect.anything());
      expect(request).toHaveBeenCalledWith(
        "audit/append",
        expect.objectContaining({
          toolName: name,
          reason: "unknown-tool-deny",
        }),
      );
      const { history, isStreaming } = (store.getState() as RootState).session;
      const calls = history.flatMap((item) => item.toolCallStates ?? []);
      expect(stream.mock.calls[1][0].messages.at(-1)?.content).toContain(
        name === editName ? "disabled" : grepName,
      );
      expect(calls.at(-1)?.status).toBe("errored");
      expect(isStreaming).toBe(false);
      if (!repeat) expect(history.at(-1)?.message.content).toBe("Recovered");
    },
  );

  it.each([
    ["list files and folders here", false],
    ["show the folder tree", true],
  ] as const)("lists the open workspace for %s", async (content, recursive) => {
    const state = getRootStateWithClaude();
    state.session.mode = "plan";
    state.config.config.tools = [serializeTool(lsTool)];
    state.ui.toolSettings = { ls: "allowedWithoutPermission" };
    const store = createMockStore(state);
    const messenger = store.mockIdeMessenger;
    mockResolveEditorContent.mockResolvedValue({
      selectedContextItems: [],
      selectedCode: [],
      content,
    });
    messenger.responses["llm/compileChat"] = {
      compiledChatMessages: [{ role: "user", content }],
      didPrune: false,
      contextPercentage: 0.1,
    };
    const entries = recursive ? "src/\nsrc/main.ts" : "src/";
    messenger.responses["tools/call"] = {
      contextItems: [{ name: "Files", description: ".", content: entries }],
    };
    await store.dispatch(
      streamResponseThunk({
        editorState: mockEditorState,
        modifiers: mockModifiers,
      }) as any,
    );
    const { history } = (store.getState() as RootState).session;
    expect(
      history
        .flatMap((item) => item.toolCallStates ?? [])
        .map((call) => call.parsedArgs),
    ).toEqual([{ dirPath: ".", recursive }]);
    expect(history.at(-1)?.message.content).toBe(
      `Workspace files and folders:\n\n    ${entries.replace("\n", "\n    ")}`,
    );
  });

  it.each([
    [
      "update README",
      "agent",
      "README.md\npackage.json\n.dockerignore\ndesktop/",
      [
        ".",
        "README.md",
        "package.json",
        "desktop",
        "desktop/package.json",
        "desktop/media",
      ],
    ],
    ["update README", "agent", "README.md", [".", "README.md"]],
    [
      "update README.md",
      "agent",
      "README.md\npackage.json",
      [".", "README.md", "package.json"],
      "ollama",
    ],
    ["update README", "agent", "README.md\nREADME.rst", ["."]],
    ["update README", "agent", "README.md", [], "disabled"],
    ["update README", "chat", "README.md", []],
    ["update README", "plan", "README.md", []],
  ] as const)(
    "grounds %s in %s mode with %s",
    async (
      content,
      mode,
      entries,
      expected,
      readPolicy?: "disabled" | "ollama",
    ) => {
      const state = getRootStateWithClaude();
      state.session.mode = mode;
      if (readPolicy === "disabled")
        state.ui.toolSettings.read_file = readPolicy;
      if (readPolicy === "ollama") {
        state.ui.permissionMode = "manual";
        state.config.config.selectedModelByRole.chat = {
          ...mockClaudeModel,
          underlyingProviderName: "ollama",
        };
      }
      state.config.config.tools = [
        serializeTool(lsTool),
        serializeTool(readFileTool),
        editTool,
        serializeTool(singleFindAndReplaceTool),
      ];
      const store = createMockStore(state);
      const messenger = store.mockIdeMessenger;
      mockResolveEditorContent.mockResolvedValue({
        selectedContextItems: [],
        selectedCode: [],
        content,
      });
      messenger.responseHandlers["llm/compileChat"] = async ({ messages }) => ({
        compiledChatMessages: messages,
        didPrune: false,
        contextPercentage: 0,
      });
      const calls: string[] = [];
      const rootText =
        'Run npm run old.\ncd desktop\nnpm start\n![Workbench](desktop/media/workbench.png)\n<img src="desktop/media/settings.png">\n[ignore](../private/test.txt)\n[external](https://example.com/info)';
      messenger.responseHandlers["tools/preprocessArgs"] = async ({
        toolName,
      }) => ({
        preprocessedArgs:
          toolName === "single_find_and_replace"
            ? {
                editingFileContents: rootText,
                fileUri: "file:///Users/user/workspace1/README.md",
              }
            : undefined,
      });
      if (readPolicy === "ollama")
        messenger.setChatResponseText(
          JSON.stringify({
            section: "",
            start_line: 1,
            end_line: 1,
            new_string: "Run npm test.",
          }),
        );
      messenger.responseHandlers["tools/call"] = async ({ toolCall }) => {
        const { dirPath, filepath } = JSON.parse(toolCall.function.arguments);
        calls.push(dirPath ?? filepath);
        const contents: Record<string, string> = {
          ".": entries,
          desktop: "media/\npackage.json",
          "desktop/media": "workbench.png\nsettings.png",
          "package.json": '{"scripts":{"test":"vitest"}}',
          "desktop/package.json": '{"scripts":{"start":"electron ."}}',
          "README.md": rootText,
        };
        return {
          contextItems: [
            {
              name: "file",
              description: "",
              content: contents[dirPath ?? filepath],
            },
          ],
        };
      };
      const stream = vi.spyOn(messenger, "llmStreamChat");
      await store.dispatch(
        streamResponseThunk({
          editorState: mockEditorState,
          modifiers: mockModifiers,
        }) as any,
      );
      if (readPolicy === "ollama") {
        for (const path of expected) {
          const pending = (store.getState() as RootState).session.history
            .flatMap((item) => item.toolCallStates ?? [])
            .at(-1)!;
          expect(pending.status).toBe("generated");
          expect(
            pending.parsedArgs?.dirPath ?? pending.parsedArgs?.filepath,
          ).toBe(path);
          await store.dispatch(
            callToolById({ toolCallId: pending.toolCallId }) as any,
          );
        }
      }
      expect(calls).toEqual(expected);
      if (readPolicy === "disabled") {
        expect(stream).not.toHaveBeenCalled();
        expect(
          (store.getState() as RootState).session.history.at(-1)?.message
            .content,
        ).toContain("read_file is unavailable");
        return;
      }
      if (entries.includes("README.rst")) {
        expect(stream).not.toHaveBeenCalled();
        expect(
          (store.getState() as RootState).session.history.at(-1)?.message
            .content,
        ).toContain("exact path");
        return;
      }
      expect(stream).toHaveBeenCalledOnce();
      if (readPolicy === "ollama") {
        const { history } = (store.getState() as RootState).session;
        const edit = history
          .flatMap((item) => item.toolCallStates ?? [])
          .at(-1)!;
        expect(edit).toMatchObject({
          status: "generated",
          parsedArgs: {
            filepath: "README.md",
            old_string: "Run npm run old.",
            new_string: "Run npm test.",
          },
        });
        messenger.responses.readFile = rootText + "\nChanged after approval";
        const request = vi.spyOn(messenger, "request");
        await store.dispatch(
          callToolById({ toolCallId: edit.toolCallId }) as any,
        );
        const last = (store.getState() as RootState).session.history
          .flatMap((item) => item.toolCallStates ?? [])
          .at(-1);
        expect(last?.output?.[0].content).toContain(
          "README changed after the proposal",
        );
        expect(request).not.toHaveBeenCalledWith(
          "applyToFile",
          expect.anything(),
        );
        return;
      }
      if (expected.length >= 2) {
        const tools = stream.mock.calls[0][0].completionOptions?.tools?.map(
          (tool) => tool.function.name,
        );
        expect(tools).toEqual(["single_find_and_replace"]);
        expect(JSON.stringify(stream.mock.calls[0][0].messages)).toContain(
          "Run npm run old.",
        );
      }
    },
  );

  describe("README proposals", () => {
    const source = "# Project\n## Install\nnpm run old\n[CLI](cli/README.md)";
    const proposal = {
      section: "Install",
      start_line: 3,
      end_line: 3,
      new_string: "npm test",
    };

    function setup(provider = "ollama", edit = singleFindAndReplaceTool) {
      const state = getRootStateWithClaude();
      state.session.mode = "agent";
      state.config.config.selectedModelByRole.chat = {
        ...mockClaudeModel,
        underlyingProviderName: provider,
      };
      state.config.config.tools = [
        lsTool,
        readFileTool,
        readFileRangeTool,
        globSearchTool,
        viewDiffTool,
        edit,
      ].map((tool) => serializeTool(tool));
      const store = createMockStore(state);
      const messenger = store.mockIdeMessenger;
      mockResolveEditorContent.mockResolvedValue({
        selectedContextItems: [],
        selectedCode: [],
        content: "update README",
      });
      const files: Record<string, string> = {
        ".": "README.md",
        "README.md": source,
        "**/README*": "README.md",
        view_diff: "",
      };
      const calls: string[] = [];
      messenger.responseHandlers["tools/call"] = async ({ toolCall }) => {
        const { dirPath, filepath, pattern } = JSON.parse(
          toolCall.function.arguments,
        );
        const path = dirPath ?? filepath ?? pattern ?? toolCall.function.name;
        calls.push(path);
        if (files[path] === undefined)
          return { contextItems: [], errorMessage: "access denied" };
        const contextItems = [
          {
            name: pattern ? "File results" : "file",
            description: pattern ? "glob search" : path,
            content: files[path],
          },
        ];
        if (path === "**/README*")
          contextItems.push({
            name: "Truncation warning",
            description: "",
            content:
              "Warning: the results above were truncated to the first 100 files. If the results are not satisfactory, refine your search pattern",
          });
        return { contextItems };
      };
      messenger.responseHandlers["llm/compileChat"] = async ({ messages }) => ({
        compiledChatMessages: messages,
        contextPlanId: "plan-1",
        contextPercentage: 0.1,
        didPrune: false,
      });
      const stream = vi.spyOn(messenger, "llmStreamChat");
      const request = vi.spyOn(messenger, "request");
      const run = async () => {
        await store.dispatch(
          streamResponseThunk({
            editorState: mockEditorState,
            modifiers: mockModifiers,
          }) as any,
        );
        return (store.getState() as RootState).session;
      };
      return { calls, files, messenger, request, stream, run, store };
    }

    it("ignores a late discovery read after Stop", async () => {
      const { store, messenger, run, calls, stream, request } = setup();
      const respond = messenger.responseHandlers["tools/call"]!;
      messenger.responseHandlers["tools/call"] = async (data) => {
        const result = await respond(data);
        if (data.toolCall.function.name === "read_file") {
          await store.dispatch(cancelStream() as any);
        }
        return result;
      };
      const { history, isStreaming } = await run();
      expect(calls).toEqual([".", "README.md"]);
      expect(request).toHaveBeenCalledWith("tools/abort", {
        toolCallId: expect.any(String),
      });
      expect(stream).not.toHaveBeenCalled();
      expect(isStreaming).toBe(false);
      expect(history.some((item) => item.message.content === source)).toBe(
        false,
      );
      expect(
        store
          .getActions()
          .filter((a) => a.type === "chat/streamAfterToolCall/pending"),
      ).toHaveLength(1);
    });

    it("continues discovery in its own chat after a session switch", async () => {
      const { store, messenger, run, calls } = setup();
      const { id } = (store.getState() as RootState).session;
      const respond = messenger.responseHandlers["tools/call"]!;
      messenger.responseHandlers["tools/call"] = async (data) => {
        const result = await respond(data);
        if (data.toolCall.function.name === "read_file") {
          store.dispatch(
            newSession({
              sessionId: "next",
              title: "Next",
              workspaceDirectory: "",
              history: [],
            }),
          );
        }
        return result;
      };
      const shown = await run();
      expect(calls.length).toBeGreaterThan(2);
      expect(shown).toMatchObject({ id: "next", history: [] });
      const hidden = (store.getState() as RootState).backgroundSessions[id];
      expect(JSON.stringify(hidden.history)).toContain("npm run old");
    });

    it("prioritizes linked, workspace and changed documentation, disclosing partial and denied evidence", async () => {
      const { files, calls, messenger, run, stream, request } = setup();
      Object.assign(files, {
        ".": "README.md\ncli/\npackages/\npackage.json",
        "**/README*":
          "vendor/README.md\n__fixtures__/README.md\nbuild/README.md\ngenerated/README.md\n../private/README.md\nother/README.md\nchanged\\README.md\r\npackages/api/README.md\n./cli/README.md",
        "package.json": '{"workspaces":["packages/*"]}',
        "**/package.json": "packages/api/package.json",
        view_diff: "+++ b/changed/lib.ts\n+unrelated diff content",
        cli: "README.md\npackage.json",
        "cli/README.md": "CLI usage",
        "cli/package.json": '{"scripts":{"test":"vitest"}}',
        "packages/api": "README.md",
        changed: "README.md",
        "changed/README.md": "Changed usage",
        other: "README.md",
        "other/README.md": "Other usage",
      });
      messenger.setChatResponseText(
        JSON.stringify({
          section: "",
          start_line: 0,
          end_line: 0,
          new_string: "",
        }),
      );
      const { history } = await run();
      expect(calls.slice(6)).toEqual([
        "cli",
        "cli/README.md",
        "cli/package.json",
        "packages/api",
        "packages/api/README.md",
        "changed",
        "changed/README.md",
        "other",
        "other/README.md",
      ]);
      expect(request).toHaveBeenCalledWith(
        "llm/compileChat",
        expect.anything(),
        expect.any(AbortSignal),
      );
      const { messages, messageOptions, completionOptions } =
        stream.mock.calls[0][0];
      expect(messageOptions).toEqual({
        precompiled: true,
        contextPlanId: "plan-1",
      });
      expect(completionOptions.responseSchema?.required).toEqual([
        "section",
        "start_line",
        "end_line",
        "new_string",
      ]);
      expect(messages.find((m) => m.metadata?.contextStart)?.role).toBe("user");
      expect(
        messages.find((m) => m.metadata?.contextRequired)?.content,
      ).toContain("3|npm run old");
      expect(
        messages
          .filter((m) => m.metadata?.contextRequired)
          .map((m) => m.content),
      ).toEqual([
        expect.stringContaining("3|npm run old"),
        files["package.json"],
        files["cli/README.md"],
        files["cli/package.json"],
        files["changed/README.md"],
      ]);
      expect(JSON.stringify(messages)).toContain("Other usage");
      expect(JSON.stringify(messages)).not.toContain("unrelated diff content");
      expect(history.some((item) => item.message.metadata?.contextStart)).toBe(
        false,
      );
      expect(history.at(-1)?.message.content).toContain(
        "Truncated: **/README*",
      );
      expect(history.at(-1)?.message.content).toContain(
        "Denied or unavailable: packages/api/README.md",
      );
    });

    it("does not fall back to unrestricted edit_existing_file for non-Ollama", async () => {
      const { run, stream } = setup("anthropic", editFileTool);
      const { history } = await run();
      expect(stream).not.toHaveBeenCalled();
      expect(history.at(-1)?.message.content).toContain(
        "Enable Single Find and Replace or Multi Edit",
      );
    });

    it.each([
      ["cli/README.md", "npm run old", false],
      ["README.md", "npm run missing", false],
      ["README.md", "npm run old", true],
    ] as const)(
      "checks a non-Ollama edit to %s matching %s before Review",
      async (filepath, old_string, valid) => {
        const { run, messenger, stream, request } = setup("anthropic");
        const fileUri = "file:///Users/user/workspace1/README.md";
        messenger.responses.readFile = source;
        messenger.responseHandlers["tools/preprocessArgs"] = async ({
          toolName,
        }) => ({
          preprocessedArgs:
            toolName === "single_find_and_replace"
              ? { fileUri, editingFileContents: source }
              : undefined,
        });
        messenger.chatResponse = [
          {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "readme-edit",
                function: {
                  name: "single_find_and_replace",
                  arguments: JSON.stringify({
                    filepath,
                    old_string,
                    new_string: "npm test",
                  }),
                },
              },
            ],
          },
        ];
        const { history } = await run();
        expect(
          stream.mock.calls[0][0].messages.find(
            (m) => m.metadata?.contextRequired,
          )?.content,
        ).toBe(source);
        if (valid) {
          expect(request).toHaveBeenCalledWith(
            "applyToFile",
            expect.objectContaining({
              filepath: fileUri,
              text: source.replace(old_string, "npm test"),
              toolCallId: "readme-edit",
            }),
          );
          return;
        }
        expect(request).not.toHaveBeenCalledWith(
          "tools/preprocessArgs",
          expect.objectContaining({ toolName: "single_find_and_replace" }),
        );
        expect(history.at(-1)?.message.content).toContain(
          "Only one verified edit to README.md",
        );
      },
    );

    it("allows one focused correction and rejects a stale source before approval", async () => {
      const { messenger, run, stream, request } = setup();
      messenger.setChatResponseText(JSON.stringify(proposal));
      stream.mockImplementationOnce(async function* () {
        yield [
          {
            role: "assistant",
            content: JSON.stringify({ ...proposal, section: "Other" }),
          },
        ];
        return undefined;
      });
      messenger.responseHandlers["tools/preprocessArgs"] = async ({
        toolName,
      }) => ({
        preprocessedArgs:
          toolName === "single_find_and_replace"
            ? { editingFileContents: source + "\nStale" }
            : undefined,
      });
      const { history } = await run();
      expect(stream).toHaveBeenCalledTimes(2);
      expect(stream.mock.calls[1][0].messages.at(-1)?.content).toContain(
        "previous proposal",
      );
      expect(request).toHaveBeenCalledWith("tools/preprocessArgs", {
        toolName: "single_find_and_replace",
        args: {
          filepath: "README.md",
          old_string: "npm run old",
          new_string: "npm test",
        },
      });
      expect(history.at(-1)?.message.content).toContain("README changed");
    });

    it("focuses an unchanged command block on the matching child guide", async () => {
      const { files, messenger, run, stream, request } = setup();
      Object.assign(files, {
        ".": "README.md\ncli/",
        "README.md":
          "# Install\n```sh\ncd cli\nnpm run old\n```\n[CLI](cli/README.md)",
        cli: "README.md",
        "cli/README.md": "Avoid `npm ci` in parallel.\nRun `node --test` here.",
      });
      stream.mockImplementationOnce(async function* () {
        yield [
          {
            role: "assistant",
            content: JSON.stringify({
              section: "Install",
              start_line: 2,
              end_line: 5,
              new_string: "```sh\ncd cli\nnpm run old\n```",
            }),
          },
        ];
        return undefined;
      });
      messenger.setChatResponseText(
        JSON.stringify({
          section: "# Install",
          start_line: 4,
          end_line: 4,
          new_string: "node --test",
        }),
      );
      await run();
      expect(
        stream.mock.calls[1][0].completionOptions.responseSchema,
      ).toMatchObject({
        properties: {
          start_line: { enum: [4] },
          end_line: { enum: [4] },
          new_string: { enum: ["node --test", ""] },
        },
      });
      expect(request).toHaveBeenCalledWith("tools/preprocessArgs", {
        toolName: "single_find_and_replace",
        args: {
          filepath: "README.md",
          old_string: "npm run old",
          new_string: "node --test",
        },
      });
    });

    it("stops after one unsuccessful correction without generating an edit", async () => {
      const { messenger, run, stream } = setup();
      messenger.setChatResponseText(
        JSON.stringify({ ...proposal, start_line: 99 }),
      );
      const { history } = await run();
      expect(stream).toHaveBeenCalledTimes(2);
      expect(history.at(-1)?.message.content).toContain("No change was made");
      expect(history.flatMap((item) => item.toolCallStates ?? [])).toHaveLength(
        4,
      );
    });

    it("maps a single verified correction to multi_edit when it is the only editor", async () => {
      const { messenger, run, request } = setup("ollama", multiEditTool);
      messenger.setChatResponseText(JSON.stringify(proposal));
      await run();
      expect(request).toHaveBeenCalledWith("tools/preprocessArgs", {
        toolName: "multi_edit",
        args: {
          filepath: "README.md",
          edits: [{ old_string: "npm run old", new_string: "npm test" }],
        },
      });
    });

    it("explains required evidence overflow without streaming a partial proposal", async () => {
      const { run, request, stream, messenger } = setup();
      const original = MockIdeMessenger.prototype.request.bind(messenger);
      request.mockImplementation((type, data) =>
        type === "llm/compileChat"
          ? Promise.resolve({
              status: "error",
              error: "Not enough context for required evidence",
              done: true,
            })
          : original(type, data as never),
      );
      const { history } = await run();
      expect(stream).not.toHaveBeenCalled();
      expect(history.at(-1)?.message.content).toContain(
        "root README and required evidence",
      );
    });

    it("does not try a range after a denied root read", async () => {
      const { files, calls, run, stream } = setup();
      delete files["README.md"];
      await run();
      expect(calls).toEqual([".", "README.md"]);
      expect(stream).not.toHaveBeenCalled();
    });

    it("does not select a root from a truncated listing", async () => {
      const { messenger, run, stream } = setup();
      messenger.responseHandlers["tools/call"] = async () => ({
        contextItems: [
          {
            name: "File/folder list",
            description: "Files/folders in .",
            content: "README.md",
          },
          {
            name: "Truncation warning",
            description: "",
            content: "7 ls entries were truncated",
          },
        ],
      });
      const { history } = await run();
      expect(history.at(-1)?.message.content).toContain("unique root README");
      expect(stream).not.toHaveBeenCalled();
    });

    it("discloses a verified range for an oversized root and records provider usage on early return", async () => {
      const { messenger, run, stream } = setup();
      messenger.responseHandlers["tools/call"] = async ({ toolCall }) => {
        if (toolCall.function.name === "read_file")
          return {
            contextItems: [],
            errorMessage:
              "File README.md is too large (9000 tokens vs 8000 token limit).",
          };
        return {
          contextItems: [
            {
              name: "file",
              description: "",
              content: toolCall.function.name === "ls" ? "README.md" : source,
            },
          ],
        };
      };
      const compile = messenger.responseHandlers["llm/compileChat"]!;
      messenger.responseHandlers["llm/compileChat"] = async (data) => ({
        ...(await compile(data)),
        breakdown: {
          totalTokens: 17,
          availableTokens: 170,
          contextPercentage: 0.1,
          categories: {
            system: 0,
            user: 17,
            assistant: 0,
            toolDefinitions: 0,
            toolOutputs: 0,
            summary: 0,
            thinking: 0,
            other: 0,
          },
          prunedTokens: 0,
          summarizedToolOutputs: 0,
        },
      });
      const usage = { promptTokens: 19, completionTokens: 5 };
      stream.mockImplementation(async function* () {
        yield [
          {
            role: "assistant",
            content: JSON.stringify({
              section: "",
              start_line: 0,
              end_line: 0,
              new_string: "",
            }),
          },
        ];
        return {
          prompt: "",
          completion: "",
          modelProvider: "ollama",
          modelTitle: "",
          usage,
        };
      });
      const { history, contextBreakdown } = await run();
      expect(contextBreakdown).toMatchObject({
        totalTokens: 17,
        providerUsage: usage,
      });
      expect(
        history.flatMap((item) => item.toolCallStates ?? [])[2],
      ).toMatchObject({
        toolCall: { function: { name: "read_file_range" } },
        parsedArgs: { filepath: "README.md", startLine: 1 },
      });
      expect(history.at(-1)?.message.content).toContain(
        "Partial README coverage: only lines 1-4",
      );
    });

    it.each([
      { section: "Other" },
      { start_line: 0 },
      { end_line: 5 },
      { new_string: "npm run old" },
      { new_string: "" },
      { end_line: 4 },
    ])("rejects invalid anchors or no-ops %j", (invalid) => {
      expect(
        readmeReplacement(source, { ...proposal, ...invalid }),
      ).toBeUndefined();
    });

    it("rejects ambiguous passages and preserves CRLF", () => {
      expect(
        readmeReplacement(source + "\nnpm run old", proposal),
      ).toBeUndefined();
      expect(
        readmeReplacement(source.replaceAll("\n", "\r\n"), {
          ...proposal,
          new_string: "npm ci\nnpm test",
        }),
      ).toEqual({
        old_string: "npm run old",
        new_string: "npm ci\r\nnpm test",
      });
    });
  });

  it.each([
    ["review code changes in this repo", "agent", "review"],
    ["Please review my uncommitted changes.", "agent", "review"],
    ["review code changes in this repo", "agent", "disabled"],
    ["review code changes in this repo", "chat", "normal"],
    ["review changes in commit abc123", "agent", "normal"],
  ] as const)("routes %s in %s mode (%s)", async (content, mode, route) => {
    const state = getRootStateWithClaude();
    state.session.mode = mode;
    state.config.config.tools = [serializeTool(viewDiffTool), editTool];
    if (route === "disabled") state.ui.toolSettings.view_diff = "disabled";
    const store = createMockStore(state);
    const messenger = store.mockIdeMessenger;
    mockResolveEditorContent.mockResolvedValue({
      selectedContextItems: [],
      selectedCode: [],
      content,
    });
    messenger.responseHandlers["llm/compileChat"] = async ({ messages }) => ({
      compiledChatMessages: messages,
      didPrune: false,
      contextPercentage: 0,
    });
    messenger.responses["tools/call"] = {
      contextItems: [
        { name: "Diff", description: "", content: "+return a - b" },
      ],
    };
    const request = vi.spyOn(messenger, "request");
    const stream = vi.spyOn(messenger, "llmStreamChat");
    await store.dispatch(
      streamResponseThunk({
        editorState: mockEditorState,
        modifiers: mockModifiers,
      }) as any,
    );
    const calls = request.mock.calls.filter(([type]) => type === "tools/call");
    expect(calls).toHaveLength(route === "review" ? 1 : 0);
    if (route === "disabled") {
      expect(stream).not.toHaveBeenCalled();
      expect(
        (store.getState() as RootState).session.history.at(-1)?.message.content,
      ).toContain("view_diff is unavailable");
    } else if (route === "review") {
      expect(calls[0][1]).toMatchObject({
        toolCall: { function: { name: "view_diff", arguments: "{}" } },
      });
      expect(stream).toHaveBeenCalledOnce();
      expect(stream.mock.calls[0][0].messages.at(-1)?.metadata).toMatchObject({
        reviewDiff: true,
      });
      expect(JSON.stringify(stream.mock.calls[0][0].messages)).toContain(
        "+return a - b",
      );
      expect(
        stream.mock.calls[0][0].completionOptions?.tools,
      ).not.toContainEqual(editTool);
    }
  });

  it.each([false, true])(
    "sends rarely used tools only after load_tools loaded them (loaded: %s)",
    async (loaded) => {
      const state = getRootStateWithClaude();
      state.session.mode = "agent";
      state.config.config.tools = [
        serializeTool(lsTool),
        serializeTool(readCurrentlyOpenFileTool),
        serializeTool(loadToolsTool),
      ];
      if (loaded) {
        state.session.history = [
          {
            message: { id: "a1", role: "assistant", content: "" },
            contextItems: [],
            toolCallStates: [
              {
                toolCallId: "load-1",
                status: "done",
                toolCall: {
                  id: "load-1",
                  type: "function",
                  function: {
                    name: "load_tools",
                    arguments: '{"names":["read_currently_open_file"]}',
                  },
                },
                parsedArgs: { names: ["read_currently_open_file"] },
              },
            ],
          },
        ];
      }
      const store = createMockStore(state);
      const messenger = store.mockIdeMessenger;
      mockResolveEditorContent.mockResolvedValue({
        selectedContextItems: [],
        selectedCode: [],
        content: "what is in my open file?",
      });
      messenger.responseHandlers["llm/compileChat"] = async ({ messages }) => ({
        compiledChatMessages: messages,
        didPrune: false,
        contextPercentage: 0,
      });
      const stream = vi.spyOn(messenger, "llmStreamChat");
      await store.dispatch(
        streamResponseThunk({
          editorState: mockEditorState,
          modifiers: mockModifiers,
        }) as any,
      );
      const tools = stream.mock.calls[0][0].completionOptions?.tools ?? [];
      const names = tools.map((tool) => tool.function.name);
      expect(mockGetBaseSystemMessage).toHaveBeenLastCalledWith(
        "agent",
        expect.anything(),
        tools,
        "what is in my open file?",
      );
      if (loaded) {
        expect(names).toEqual(["ls", "read_currently_open_file"]);
      } else {
        expect(names).toEqual(["ls", "load_tools"]);
        expect(tools[1].function.description).toContain(
          "- read_currently_open_file: ",
        );
      }
    },
  );

  it("should execute streaming flow with tool call execution", async () => {
    // Set up auto-approved tool setting for our test tool
    const initialState = getRootStateWithClaude();
    initialState.session.history = [
      {
        message: {
          id: "1",
          role: "user",
          content: "Please search the codebase",
        },
        contextItems: [],
      },
    ];
    initialState.ui.toolSettings = {
      [grepName]: "allowedWithoutPermission", // Auto-approve this tool
    };
    initialState.session.id = "session-123";
    initialState.config.config.tools = [grepTool];
    const mockStoreWithToolSettings = createMockStore(initialState);
    const mockIdeMessengerWithTool = mockStoreWithToolSettings.mockIdeMessenger;

    const requestSpy = vi.spyOn(mockIdeMessengerWithTool, "request");

    mockIdeMessengerWithTool.responses["llm/compileChat"] = {
      compiledChatMessages: [
        { role: "user", content: "Please search the codebase" },
      ],
      didPrune: false,
      contextPercentage: 0.9,
    };
    mockIdeMessengerWithTool.responses["tools/call"] = {
      contextItems: [
        {
          name: "Search Results",
          description: "Found 3 matches",
          content: "Result 1\nResult 2\nResult 3",
          icon: "search",
          hidden: false,
        },
      ],
      errorMessage: undefined,
    };

    // Setup streaming generator with tool call
    async function* mockStreamGeneratorWithTool(): AsyncGenerator<
      AssistantChatMessage[],
      PromptLog
    > {
      yield [
        { role: "assistant", content: "I'll search the codebase for you." },
      ];
      yield [
        {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "tool-call-1",
              type: "function",
              function: {
                name: grepName,
                arguments: JSON.stringify({ query: "test function" }),
              },
            },
          ],
        },
      ];
      return {
        prompt: "Please search the codebase",
        completion: "I'll search the codebase for you.",
        modelProvider: "anthropic",
        modelTitle: "Claude 3.5 Sonnet",
      };
    }

    // Mock different streaming responses for multiple calls
    let streamCallCount = 0;
    const mockStreamChat = vi.fn().mockImplementation(() => {
      streamCallCount++;
      if (streamCallCount === 1) {
        // First call - main streaming with tool call
        return mockStreamGeneratorWithTool();
      } else {
        // Subsequent calls from streamResponseAfterToolCall - return minimal response
        async function* simpleGenerator(): AsyncGenerator<
          AssistantChatMessage[],
          PromptLog
        > {
          yield [{ role: "assistant", content: "Search completed." }];
          return {
            prompt: "continuing after tool",
            completion: "Search completed.",
            modelProvider: "anthropic",
            modelTitle: "Claude 3.5 Sonnet",
          };
        }
        return simpleGenerator();
      }
    });

    mockIdeMessengerWithTool.llmStreamChat = mockStreamChat;

    // Track isStreaming state changes to detect UI flashing during auto-approved tool execution
    const streamingStateChanges: boolean[] = [];
    let lastStreamingState = (mockStoreWithToolSettings.getState() as RootState)
      .session.isStreaming;
    // Record the initial state
    streamingStateChanges.push(lastStreamingState);

    // Subscribe to store changes to catch ALL state updates
    const unsubscribe = mockStoreWithToolSettings.subscribe(() => {
      const currentState = (mockStoreWithToolSettings.getState() as RootState)
        .session.isStreaming;
      if (currentState !== lastStreamingState) {
        console.log(
          `Store subscription: isStreaming changed from ${lastStreamingState} to ${currentState}`,
        );
        streamingStateChanges.push(currentState);
        lastStreamingState = currentState;
      }
    });

    // // Execute thunk
    const result = await mockStoreWithToolSettings.dispatch(
      streamResponseThunk({
        editorState: mockEditorState,
        modifiers: mockModifiers,
      }) as any,
    );

    // Debug: check what happened
    const debugState = mockStoreWithToolSettings.getState() as RootState;
    const finalStreamingState = debugState.session.isStreaming;
    const toolCallStates = debugState.session.history.flatMap(
      (item) => item.toolCallStates || [],
    );

    console.log("Initial streaming state:", lastStreamingState);
    console.log("Final streaming state:", finalStreamingState);
    console.log(
      "Tool call states:",
      toolCallStates.map((t) => ({
        id: t.toolCallId,
        status: t.status,
        toolName: t.toolCall.function.name,
      })),
    );
    console.log("Tool settings:", debugState.ui.toolSettings);
    console.log(
      "Auto-approved tool streaming state changes:",
      streamingStateChanges,
    );

    // Unsubscribe from store updates
    unsubscribe();

    // Verify no UI flashing during auto-approved tool execution
    // DESIRED: Should stay true throughout tool execution, only becoming false at the very end
    // We expect [true, false] - streaming starts true, stays true during tool execution, then false when all done
    expect(streamingStateChanges).toEqual([false, true, false]);

    // Verify key actions are dispatched (tool calls trigger a complex cascade, so we verify key actions exist)
    const dispatchedActions = mockStoreWithToolSettings.getActions();

    // Verify exact action sequence
    const actionTypes = dispatchedActions.map((action: any) => action.type);
    expect(actionTypes).toEqual([
      "chat/streamResponse/pending",
      "chat/streamWrapper/pending",
      "session/setRunModelKey",
      "session/submitEditorAndInitAtIndex",
      "session/resetNextCodeBlockToApplyIndex",
      "symbols/updateFromContextItems/pending",
      "session/updateHistoryItemAtIndex",
      "chat/streamNormalInput/pending",
      "session/setAppliedRulesAtIndex",
      "session/setActive",
      "session/setInlineErrorMessage",
      "session/setIsPruned",
      "session/setContextPercentage",
      "session/setContextBreakdown",
      "symbols/updateFromContextItems/fulfilled",
      "session/streamUpdate",
      "session/streamUpdate",
      "session/addPromptCompletionPair",
      "session/setToolGenerated",
      "ui/addPermissionAudit",
      "session/setToolCallSessionRecoveryApproved",
      "chat/callTool/pending",
      "session/setToolCallCalling",
      "session/updateToolCallOutput",
      "session/acceptToolCall",
      "chat/callTool/fulfilled",
      "chat/streamAfterToolCall/pending",
      "chat/streamWrapper/pending",
      "session/resetNextCodeBlockToApplyIndex",
      "session/streamUpdate",
      "chat/streamNormalInput/pending",
      "session/setAppliedRulesAtIndex",
      "session/setActive",
      "session/setInlineErrorMessage",
      "session/setIsPruned",
      "session/setContextPercentage",
      "session/setContextBreakdown",
      "session/streamUpdate",
      "session/addPromptCompletionPair",
      "session/setInactive",
      "chat/streamNormalInput/fulfilled",
      "session/saveCurrent/pending",
      "session/update/pending",
      "session/updateSessionMetadata",
      "session/refreshMetadata/pending",
      "session/setIsSessionMetadataLoading",
      "session/setAllSessionMetadata",
      "session/refreshMetadata/fulfilled",
      "session/update/fulfilled",
      "session/saveCurrent/fulfilled",
      "chat/streamWrapper/fulfilled",
      "chat/streamAfterToolCall/fulfilled",
      "chat/streamNormalInput/fulfilled",
      "session/saveCurrent/pending",
      "session/update/pending",
      "session/updateSessionMetadata",
      "session/refreshMetadata/pending",
      "session/setIsSessionMetadataLoading",
      "session/setAllSessionMetadata",
      "session/refreshMetadata/fulfilled",
      "session/update/fulfilled",
      "session/saveCurrent/fulfilled",
      "chat/streamWrapper/fulfilled",
      "chat/streamResponse/fulfilled",
    ]);

    // Verify key payload data for important actions
    const setContextPercentageAction = dispatchedActions.find(
      (a: any) => a.type === "session/setContextPercentage",
    );
    expect(setContextPercentageAction.payload).toBe(0.9);

    const streamUpdates = dispatchedActions.filter(
      (a: any) => a.type === "session/streamUpdate",
    );
    expect(streamUpdates[0].payload).toEqual([
      { role: "assistant", content: "I'll search the codebase for you." },
    ]);
    expect(streamUpdates[1].payload).toEqual([
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "tool-call-1",
            type: "function",
            function: {
              name: grepName,
              arguments: JSON.stringify({ query: "test function" }),
            },
          },
        ],
      },
    ]);

    const completionPairs = dispatchedActions.filter(
      (a: any) => a.type === "session/addPromptCompletionPair",
    );
    expect(completionPairs[0].payload).toEqual([
      {
        completion: "I'll search the codebase for you.",
        modelProvider: "anthropic",
        modelTitle: "Claude 3.5 Sonnet",
        prompt: "Please search the codebase",
      },
    ]);

    const toolCallActions = dispatchedActions.filter(
      (a: any) => a.type === "session/setToolCallCalling",
    );
    expect(toolCallActions[0].payload).toEqual({ toolCallId: "tool-call-1" });

    const toolOutputActions = dispatchedActions.filter(
      (a: any) => a.type === "session/updateToolCallOutput",
    );
    expect(toolOutputActions[0].payload).toEqual({
      toolCallId: "tool-call-1",
      contextItems: [
        {
          name: "Search Results",
          description: "Found 3 matches",
          content: "Result 1\nResult 2\nResult 3",
          icon: "search",
          hidden: false,
        },
      ],
    });

    // Verify IDE messenger calls
    expect(requestSpy).toHaveBeenCalledWith("llm/compileChat", {
      modelKey: "Claude 3.5 Sonnet",
      messages: [
        {
          role: "system",
          content: "You are a helpful assistant.",
        },
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "Please search the codebase",
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "Hello, please help me with this code",
            },
          ],
        },
      ],
      options: {
        tools: [grepTool],
      },
    });

    expect(requestSpy).toHaveBeenCalledWith("tools/call", {
      modelKey: "Claude 3.5 Sonnet",
      toolCall: {
        id: "tool-call-1",
        type: "function",
        function: {
          name: grepName,
          arguments: JSON.stringify({ query: "test function" }),
        },
      },
      sessionId: "session-123",
      autonomousOptedIn: false,
      mcpSessionRecoveryApproved: false,
    });

    // Verify that multiple compilation calls were made (due to tool call continuation)
    const compileCallsCount = requestSpy.mock.calls.filter(
      (call: any) => call[0] === "llm/compileChat",
    ).length;
    expect(compileCallsCount).toBeGreaterThanOrEqual(1);

    expect(result.type).toBe("chat/streamResponse/fulfilled");

    // Verify final state after tool call execution
    const finalState = mockStoreWithToolSettings.getState() as RootState;

    // Check that the tool was executed (status should be 'done' if auto-approved and executed)
    const toolCallState = finalState.session.history.find(
      (item) => item.toolCallStates && item.toolCallStates.length > 0,
    )?.toolCallStates?.[0];

    // With proper mocking, the tool should be auto-executed
    expect(toolCallState?.status).toBe("done");
    expect(toolCallState?.output).toBeDefined();

    // Smart-mode auto-approval is audit-logged (timestamp is nondeterministic)
    expect(finalState.ui.permissionAuditLog).toEqual([
      expect.objectContaining({
        toolName: grepName,
        risk: "read",
        mode: "smart",
        reason: "smart-read-auto",
      }),
    ]);
    expect({
      ...finalState,
      ui: { ...finalState.ui, permissionAuditLog: [] },
    }).toEqual({
      ...initialState,
      session: {
        ...initialState.session,
        runModelKey: "Claude 3.5 Sonnet",
        history: [
          {
            contextItems: [],
            message: {
              id: "1",
              role: "user",
              content: "Please search the codebase",
            },
          },
          {
            appliedRules: [],
            contextItems: [],
            editorState: mockEditorState,
            recalledMemory: undefined,
            message: {
              id: expect.any(String),
              role: "user",
              content: "Hello, please help me with this code",
            },
          },
          {
            contextItems: [],
            message: {
              content: "I'll search the codebase for you.",
              id: expect.any(String),
              role: "assistant",
              toolCalls: [
                {
                  id: "tool-call-1",
                  type: "function",
                  function: {
                    name: grepName,
                    arguments: JSON.stringify({ query: "test function" }),
                  },
                },
              ],
            },
            promptLogs: [
              {
                completion: "I'll search the codebase for you.",
                modelProvider: "anthropic",
                modelTitle: "Claude 3.5 Sonnet",
                prompt: "Please search the codebase",
              },
            ],
            toolCallStates: [
              {
                toolCallId: "tool-call-1",
                toolCall: {
                  id: "tool-call-1",
                  type: "function",
                  function: {
                    name: grepName,
                    arguments: JSON.stringify({ query: "test function" }),
                  },
                },
                parsedArgs: { query: "test function" },
                status: "done",
                startedAt: expect.any(Number),
                endedAt: expect.any(Number),
                output: [
                  {
                    name: "Search Results",
                    description: "Found 3 matches",
                    content: "Result 1\nResult 2\nResult 3",
                    icon: "search",
                    hidden: false,
                  },
                ],
                mcpSessionRecoveryApproved: false,
                mcpUiState: undefined,
                tool: grepTool,
              },
            ],
          },
          {
            contextItems: [],
            message: {
              content: "Result 1\nResult 2\nResult 3",
              id: expect.any(String),
              role: "tool",
              toolCallId: "tool-call-1",
            },
          },
          {
            contextItems: [],
            isGatheringContext: false,
            message: {
              content: "Search completed.",
              id: "mock-uuid-123",
              role: "assistant",
            },
            promptLogs: [
              {
                completion: "Search completed.",
                modelProvider: "anthropic",
                modelTitle: "Claude 3.5 Sonnet",
                prompt: "continuing after tool",
              },
            ],
          },
        ],
        id: "session-123",
        streamAborter: expect.any(AbortController),
        contextPercentage: 0.9,
        isPruned: false,
        title: "Session summary",
        inlineErrorMessage: undefined,
        contextBreakdown: undefined,
        interrupted: undefined,
        queuedFor: undefined,
        runFailed: undefined,
        unknownOutcomes: undefined,
      },
    });
  });

  it("should handle tool call requiring manual approval", async () => {
    // Create store with tool settings that require manual approval (ask first)
    const initialState = getRootStateWithClaude();
    initialState.session.history = [
      {
        message: {
          id: "1",
          role: "user",
          content: "Please search the codebase",
        },
        contextItems: [],
      },
    ];
    initialState.session.id = "session-123";
    initialState.ui.toolSettings = {
      [grepName]: "allowedWithPermission", // Requires manual approval
    };
    initialState.config.config.tools = [grepTool];
    const mockStoreWithManualApproval = createMockStore(initialState);

    const mockIdeMessengerManual = mockStoreWithManualApproval.mockIdeMessenger;
    const requestSpy = vi.spyOn(mockIdeMessengerManual, "request");
    // Setup successful compilation
    mockIdeMessengerManual.responses["llm/compileChat"] = {
      compiledChatMessages: [
        { role: "user", content: "Please search the codebase" },
      ],
      didPrune: false,
      contextPercentage: 0.9,
    };

    // Setup streaming generator with tool call requiring approval
    async function* mockStreamGeneratorWithApprovalTool(): AsyncGenerator<
      AssistantChatMessage[],
      PromptLog
    > {
      yield [
        { role: "assistant", content: "I'll search the codebase for you." },
      ];
      yield [
        {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "tool-approval-1",
              type: "function",
              function: {
                name: grepName,
                arguments: JSON.stringify({ query: "test function" }),
              },
            },
          ],
        },
      ];
      return {
        prompt: "Please search the codebase",
        completion: "I'll search the codebase for you.",
        modelProvider: "anthropic",
        modelTitle: "Claude 3.5 Sonnet",
      };
    }

    const mockChat = vi
      .fn()
      .mockReturnValue(mockStreamGeneratorWithApprovalTool());
    mockIdeMessengerManual.llmStreamChat = mockChat;

    // Track isStreaming state changes to ensure it doesn't become false after tool generation
    const streamingStates: boolean[] = [];
    const originalDispatch = mockStoreWithManualApproval.dispatch;
    mockStoreWithManualApproval.dispatch = (action: any) => {
      const result = originalDispatch(action);
      // Capture isStreaming state after each action
      const currentState = (mockStoreWithManualApproval.getState() as RootState)
        .session.isStreaming;
      streamingStates.push(currentState);
      return result;
    };

    // Execute thunk
    const result = await mockStoreWithManualApproval.dispatch(
      streamResponseThunk({
        editorState: mockEditorState,
        modifiers: mockModifiers,
      }) as any,
    );

    // Verify thunk completed successfully (tool waits for approval)
    expect(result.type).toBe("chat/streamResponse/fulfilled");

    // Since tool requires approval, isStreaming should become false after completion
    // but should stay true throughout the initial streaming phase
    const finalStreamingState = (
      mockStoreWithManualApproval.getState() as RootState
    ).session.isStreaming;
    expect(finalStreamingState).toBe(false); // Final state should be false since we're waiting for approval

    // Verify exact action sequence includes tool generation but NO execution
    const dispatchedActions = mockStoreWithManualApproval.getActions();
    expect(dispatchedActions).toEqual([
      {
        type: "chat/streamResponse/pending",
        meta: {
          arg: {
            editorState: mockEditorState,
            modifiers: mockModifiers,
          },
          requestId: expect.any(String),
          requestStatus: "pending",
        },
        payload: undefined,
      },
      {
        type: "chat/streamWrapper/pending",
        meta: {
          arg: expect.any(Function),
          requestId: expect.any(String),
          requestStatus: "pending",
        },
        payload: undefined,
      },
      {
        type: "session/setRunModelKey",
        payload: "Claude 3.5 Sonnet",
      },
      {
        type: "session/submitEditorAndInitAtIndex",
        payload: {
          editorState: mockEditorState,
          index: 1,
        },
      },
      {
        type: "session/resetNextCodeBlockToApplyIndex",
        payload: undefined,
      },
      {
        type: "symbols/updateFromContextItems/pending",
        meta: {
          arg: [],
          requestId: expect.any(String),
          requestStatus: "pending",
        },
        payload: undefined,
      },
      {
        type: "session/updateHistoryItemAtIndex",
        payload: {
          index: 1,
          updates: {
            contextItems: [],
            message: {
              content: "Hello, please help me with this code",
              id: "mock-uuid-123",
              role: "user",
            },
          },
        },
      },
      {
        type: "chat/streamNormalInput/pending",
        meta: {
          arg: {},
          requestId: expect.any(String),
          requestStatus: "pending",
        },
        payload: undefined,
      },
      {
        type: "session/setAppliedRulesAtIndex",
        payload: {
          appliedRules: [],
          index: 1,
        },
      },
      {
        type: "session/setActive",
        payload: undefined,
      },
      {
        type: "session/setInlineErrorMessage",
        payload: undefined,
      },
      {
        type: "session/setIsPruned",
        payload: false,
      },
      {
        type: "session/setContextPercentage",
        payload: 0.9,
      },
      {
        type: "session/setContextBreakdown",
        payload: undefined,
      },
      {
        type: "symbols/updateFromContextItems/fulfilled",
        meta: {
          arg: [],
          requestId: expect.any(String),
          requestStatus: "fulfilled",
        },
        payload: undefined,
      },
      {
        type: "session/streamUpdate",
        payload: [
          {
            role: "assistant",
            content: "I'll search the codebase for you.",
          },
        ],
      },
      {
        type: "session/streamUpdate",
        payload: [
          {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "tool-approval-1",
                type: "function",
                function: {
                  name: grepName,
                  arguments: JSON.stringify({ query: "test function" }),
                },
              },
            ],
          },
        ],
      },
      {
        type: "session/addPromptCompletionPair",
        payload: [
          {
            completion: "I'll search the codebase for you.",
            modelProvider: "anthropic",
            modelTitle: "Claude 3.5 Sonnet",
            prompt: "Please search the codebase",
          },
        ],
      },
      {
        type: "session/setToolGenerated",
        payload: {
          toolCallId: "tool-approval-1",
          tools: [grepTool],
        },
      },
      // Slice 3D: ask decisions are durably audited too.
      expect.objectContaining({
        type: "ui/addPermissionAudit",
        payload: expect.objectContaining({
          toolName: grepName,
          outcome: "ask",
        }),
      }),
      {
        type: "session/setToolCallSessionRecoveryApproved",
        payload: { toolCallId: "tool-approval-1", approved: false },
      },
      {
        type: "session/setToolCallAwaitingApproval",
        payload: { toolCallId: "tool-approval-1", awaitingApproval: true },
      },
      {
        type: "session/setInactive",
        payload: undefined,
      },
      {
        type: "chat/streamNormalInput/fulfilled",
        meta: {
          arg: {},
          requestId: expect.any(String),
          requestStatus: "fulfilled",
        },
        payload: undefined,
      },
      {
        type: "session/saveCurrent/pending",
        meta: {
          arg: {
            generateTitle: true,
            openNewSession: false,
          },
          requestId: expect.any(String),
          requestStatus: "pending",
        },
        payload: undefined,
      },
      {
        type: "session/update/pending",
        meta: {
          arg: expect.objectContaining({
            history: expect.any(Array),
            sessionId: "session-123",
            title: "Session summary",
            workspaceDirectory: "",
          }),
          requestId: expect.any(String),
          requestStatus: "pending",
        },
        payload: undefined,
      },
      {
        type: "session/updateSessionMetadata",
        payload: {
          sessionId: "session-123",
          title: "Session summary",
        },
      },
      {
        type: "session/refreshMetadata/pending",
        meta: {
          arg: {},
          requestId: expect.any(String),
          requestStatus: "pending",
        },
        payload: undefined,
      },
      {
        type: "session/setIsSessionMetadataLoading",
        payload: false,
      },
      {
        type: "session/setAllSessionMetadata",
        payload: [],
      },
      {
        type: "session/refreshMetadata/fulfilled",
        meta: {
          arg: {},
          requestId: expect.any(String),
          requestStatus: "fulfilled",
        },
        payload: [],
      },
      {
        type: "session/update/fulfilled",
        meta: {
          arg: expect.objectContaining({
            history: expect.any(Array),
            sessionId: "session-123",
            title: "Session summary",
            workspaceDirectory: "",
          }),
          requestId: expect.any(String),
          requestStatus: "fulfilled",
        },
        payload: undefined,
      },
      {
        type: "session/saveCurrent/fulfilled",
        meta: {
          arg: {
            generateTitle: true,
            openNewSession: false,
          },
          requestId: expect.any(String),
          requestStatus: "fulfilled",
        },
        payload: undefined,
      },
      {
        type: "chat/streamWrapper/fulfilled",
        meta: {
          arg: expect.any(Function),
          requestId: expect.any(String),
          requestStatus: "fulfilled",
        },
        payload: undefined,
      },
      {
        type: "chat/streamResponse/fulfilled",
        meta: {
          arg: {
            editorState: mockEditorState,
            modifiers: mockModifiers,
          },
          requestId: expect.any(String),
          requestStatus: "fulfilled",
        },
        payload: undefined,
      },
    ]);

    // Verify IDE messenger calls - compilation should happen, streaming should happen
    expect(requestSpy).toHaveBeenCalledWith("llm/compileChat", {
      modelKey: "Claude 3.5 Sonnet",
      messages: [
        {
          role: "system",
          content: "You are a helpful assistant.",
        },
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "Please search the codebase",
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "Hello, please help me with this code",
            },
          ],
        },
      ],
      options: { tools: [grepTool] },
    });

    expect(mockIdeMessengerManual.llmStreamChat).toHaveBeenCalledWith(
      {
        modelKey: "Claude 3.5 Sonnet",
        completionOptions: { tools: [grepTool] },
        messageOptions: { precompiled: true },
        messages: [
          {
            role: "user",
            content: "Please search the codebase",
          },
        ],
        title: "Claude 3.5 Sonnet",
      },
      expect.any(AbortSignal),
    );

    // Should NOT call tools/call since tool requires approval
    expect(requestSpy).not.toHaveBeenCalledWith(
      "tools/call",
      expect.anything(),
    );

    // Verify session save was called
    expect(requestSpy).toHaveBeenCalledWith("history/save", expect.anything());

    // Verify final state contains the tool call in "generated" state (waiting for approval)
    const finalState =
      mockStoreWithManualApproval.getState() as typeof initialState;
    // Slice 3D: the ask decision is audit-logged (checked separately).
    expect(finalState.ui.permissionAuditLog).toEqual([
      expect.objectContaining({ toolName: grepName, outcome: "ask" }),
    ]);
    expect({
      ...finalState,
      ui: { ...finalState.ui, permissionAuditLog: [] },
    }).toEqual({
      ...initialState,
      session: {
        ...initialState.session,
        runModelKey: "Claude 3.5 Sonnet",
        history: [
          {
            contextItems: [],
            message: {
              id: "1",
              role: "user",
              content: "Please search the codebase",
            },
          },
          {
            appliedRules: [],
            contextItems: [],
            editorState: mockEditorState,
            recalledMemory: undefined,
            message: {
              content: "Hello, please help me with this code",
              id: expect.any(String),
              role: "user",
            },
          },
          {
            contextItems: [],
            isGatheringContext: false,
            message: {
              content: "I'll search the codebase for you.",
              id: "mock-uuid-123",
              role: "assistant",
              toolCalls: [
                {
                  id: "tool-approval-1",
                  type: "function",
                  function: {
                    name: grepName,
                    arguments: JSON.stringify({ query: "test function" }),
                  },
                },
              ],
            },
            promptLogs: [
              {
                completion: "I'll search the codebase for you.",
                modelProvider: "anthropic",
                modelTitle: "Claude 3.5 Sonnet",
                prompt: "Please search the codebase",
              },
            ],
            toolCallStates: [
              {
                toolCallId: "tool-approval-1",
                toolCall: {
                  id: "tool-approval-1",
                  type: "function",
                  function: {
                    name: grepName,
                    arguments: JSON.stringify({ query: "test function" }),
                  },
                },
                parsedArgs: { query: "test function" },
                status: "generated", // Waiting for user approval
                awaitingApproval: true,
                mcpSessionRecoveryApproved: false,
                mcpUiState: undefined,
                tool: grepTool,
              },
            ],
          },
        ],
        streamAborter: expect.any(AbortController),
        contextPercentage: 0.9,
        isPruned: false,
        title: "Session summary",
        inlineErrorMessage: undefined,
        contextBreakdown: undefined,
        interrupted: undefined,
        queuedFor: undefined,
        runFailed: undefined,
        unknownOutcomes: undefined,
      },
      ui: {
        ...initialState.ui,
        toolSettings: {
          [grepName]: "allowedWithPermission",
        },
      },
    });
  });

  it("should handle complete user approval and tool execution flow", async () => {
    // Create store with tool settings that require manual approval
    const initialState = getRootStateWithClaude();
    initialState.session.history = [
      {
        message: {
          id: "1",
          role: "user",
          content: "Please search the codebase for test functions",
        },
        contextItems: [],
      },
    ];
    initialState.ui.toolSettings = {
      [grepName]: "allowedWithPermission", // Requires manual approval
    };
    initialState.session.id = "session-123";
    initialState.config.config.tools = [grepTool];

    const mockStoreWithApproval = createMockStore(initialState);
    const mockIdeMessengerApproval = mockStoreWithApproval.mockIdeMessenger;
    // Setup successful compilation

    mockIdeMessengerApproval.responses["llm/compileChat"] = {
      compiledChatMessages: [
        {
          role: "user",
          content: "Please search the codebase for test functions",
        },
      ],
      didPrune: false,
      contextPercentage: 0.85,
    };

    mockIdeMessengerApproval.responses["tools/call"] = {
      contextItems: [
        {
          name: "Search Results",
          description: "Found test functions",
          content:
            "function testUserLogin() {...}\\nfunction testDataValidation() {...}",
          icon: "search",
          hidden: false,
        },
      ],
      errorMessage: undefined,
    };
    // Setup streaming generator with tool call
    async function* mockStreamGeneratorWithApprovalFlow(): AsyncGenerator<
      AssistantChatMessage[],
      PromptLog
    > {
      yield [
        {
          role: "assistant",
          content: "I'll search for test functions in the codebase.",
        },
      ];
      yield [
        {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "tool-approval-flow-1",
              type: "function",
              function: {
                name: grepName,
                arguments: JSON.stringify({ query: "test function" }),
              },
            },
          ],
        },
      ];
      return {
        prompt: "Please search the codebase for test functions",
        completion: "I'll search for test functions in the codebase.",
        modelProvider: "anthropic",
        modelTitle: "Claude 3.5 Sonnet",
      };
    }

    // Mock subsequent streaming calls (after tool execution)
    let streamCallCount = 0;
    const mockChat = vi.fn().mockImplementation(() => {
      streamCallCount++;
      if (streamCallCount === 1) {
        // First call - initial streaming with tool call
        return mockStreamGeneratorWithApprovalFlow();
      } else {
        // Subsequent calls from streamResponseAfterToolCall
        async function* followupGenerator(): AsyncGenerator<
          AssistantChatMessage[],
          PromptLog
        > {
          yield [
            {
              role: "assistant",
              content:
                "I found several test functions in your codebase. Here are the main ones I discovered...",
            },
          ];
          return {
            prompt: "continuing after tool execution",
            completion:
              "I found several test functions in your codebase. Here are the main ones I discovered...",
            modelProvider: "anthropic",
            modelTitle: "Claude 3.5 Sonnet",
          };
        }
        return followupGenerator();
      }
    });
    mockIdeMessengerApproval.llmStreamChat = mockChat;
    const requestSpy = vi.spyOn(mockIdeMessengerApproval, "request");

    // Track isStreaming state changes throughout the entire test
    const streamingStateChanges: boolean[] = [];
    let lastStreamingState = (mockStoreWithApproval.getState() as RootState)
      .session.isStreaming;
    const originalDispatch = mockStoreWithApproval.dispatch;
    mockStoreWithApproval.dispatch = (action: any) => {
      const result = originalDispatch(action);
      const currentStreamingState = (
        mockStoreWithApproval.getState() as RootState
      ).session.isStreaming;
      // Only record when the state actually changes
      if (currentStreamingState !== lastStreamingState) {
        streamingStateChanges.push(currentStreamingState);
        lastStreamingState = currentStreamingState;
      }
      return result;
    };

    // Execute initial thunk - this should generate the tool call but not execute it
    const initialResult = await mockStoreWithApproval.dispatch(
      streamResponseThunk({
        editorState: mockEditorState,
        modifiers: mockModifiers,
      }) as any,
    );

    // Verify initial streaming completed successfully
    expect(initialResult.type).toBe("chat/streamResponse/fulfilled");

    // Verify exact initial action sequence by comparing action types
    const initialActions = mockStoreWithApproval.getActions();

    expect(initialActions).toEqual([
      {
        type: "chat/streamResponse/pending",
        meta: {
          arg: {
            editorState: mockEditorState,
            modifiers: mockModifiers,
          },
          requestId: expect.any(String),
          requestStatus: "pending",
        },
        payload: undefined,
      },
      {
        type: "chat/streamWrapper/pending",
        meta: {
          arg: expect.any(Function),
          requestId: expect.any(String),
          requestStatus: "pending",
        },
        payload: undefined,
      },
      {
        type: "session/setRunModelKey",
        payload: "Claude 3.5 Sonnet",
      },
      {
        type: "session/submitEditorAndInitAtIndex",
        payload: {
          editorState: mockEditorState,
          index: 1,
        },
      },
      {
        type: "session/resetNextCodeBlockToApplyIndex",
        payload: undefined,
      },
      {
        type: "symbols/updateFromContextItems/pending",
        meta: {
          arg: [],
          requestId: expect.any(String),
          requestStatus: "pending",
        },
        payload: undefined,
      },
      {
        type: "session/updateHistoryItemAtIndex",
        payload: {
          index: 1,
          updates: {
            contextItems: [],
            message: {
              content: "Hello, please help me with this code",
              id: "mock-uuid-123",
              role: "user",
            },
          },
        },
      },
      {
        type: "chat/streamNormalInput/pending",
        meta: {
          arg: {},
          requestId: expect.any(String),
          requestStatus: "pending",
        },
        payload: undefined,
      },
      {
        type: "session/setAppliedRulesAtIndex",
        payload: {
          appliedRules: [],
          index: 1,
        },
      },
      {
        type: "session/setActive",
        payload: undefined,
      },
      {
        type: "session/setInlineErrorMessage",
        payload: undefined,
      },
      {
        type: "session/setIsPruned",
        payload: false,
      },
      {
        type: "session/setContextPercentage",
        payload: 0.85,
      },
      {
        type: "session/setContextBreakdown",
        payload: undefined,
      },
      {
        type: "symbols/updateFromContextItems/fulfilled",
        meta: {
          arg: [],
          requestId: expect.any(String),
          requestStatus: "fulfilled",
        },
        payload: undefined,
      },
      {
        type: "session/streamUpdate",
        payload: [
          {
            role: "assistant",
            content: "I'll search for test functions in the codebase.",
          },
        ],
      },
      {
        type: "session/streamUpdate",
        payload: [
          {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "tool-approval-flow-1",
                type: "function",
                function: {
                  name: grepName,
                  arguments: JSON.stringify({ query: "test function" }),
                },
              },
            ],
          },
        ],
      },
      {
        type: "session/addPromptCompletionPair",
        payload: [
          {
            completion: "I'll search for test functions in the codebase.",
            modelProvider: "anthropic",
            modelTitle: "Claude 3.5 Sonnet",
            prompt: "Please search the codebase for test functions",
          },
        ],
      },
      {
        type: "session/setToolGenerated",
        payload: {
          toolCallId: "tool-approval-flow-1",
          tools: [grepTool],
        },
      },
      // Slice 3D: ask decisions are durably audited too.
      expect.objectContaining({
        type: "ui/addPermissionAudit",
        payload: expect.objectContaining({
          toolName: grepName,
          outcome: "ask",
        }),
      }),
      {
        type: "session/setToolCallSessionRecoveryApproved",
        payload: { toolCallId: "tool-approval-flow-1", approved: false },
      },
      {
        type: "session/setToolCallAwaitingApproval",
        payload: {
          toolCallId: "tool-approval-flow-1",
          awaitingApproval: true,
        },
      },
      {
        type: "session/setInactive",
        payload: undefined,
      },
      {
        type: "chat/streamNormalInput/fulfilled",
        meta: {
          arg: {},
          requestId: expect.any(String),
          requestStatus: "fulfilled",
        },
        payload: undefined,
      },
      {
        type: "session/saveCurrent/pending",
        meta: {
          arg: {
            generateTitle: true,
            openNewSession: false,
          },
          requestId: expect.any(String),
          requestStatus: "pending",
        },
        payload: undefined,
      },
      {
        type: "session/update/pending",
        meta: {
          arg: expect.objectContaining({
            history: expect.any(Array),
            sessionId: "session-123",
            title: "Session summary",
            workspaceDirectory: "",
          }),
          requestId: expect.any(String),
          requestStatus: "pending",
        },
        payload: undefined,
      },
      {
        type: "session/updateSessionMetadata",
        payload: {
          sessionId: "session-123",
          title: "Session summary",
        },
      },
      {
        type: "session/refreshMetadata/pending",
        meta: {
          arg: {},
          requestId: expect.any(String),
          requestStatus: "pending",
        },
        payload: undefined,
      },
      {
        type: "session/setIsSessionMetadataLoading",
        payload: false,
      },
      {
        type: "session/setAllSessionMetadata",
        payload: [],
      },
      {
        type: "session/refreshMetadata/fulfilled",
        meta: {
          arg: {},
          requestId: expect.any(String),
          requestStatus: "fulfilled",
        },
        payload: [],
      },
      {
        type: "session/update/fulfilled",
        meta: {
          arg: expect.objectContaining({
            history: expect.any(Array),
            sessionId: "session-123",
            title: "Session summary",
            workspaceDirectory: "",
          }),
          requestId: expect.any(String),
          requestStatus: "fulfilled",
        },
        payload: undefined,
      },
      {
        type: "session/saveCurrent/fulfilled",
        meta: {
          arg: {
            generateTitle: true,
            openNewSession: false,
          },
          requestId: expect.any(String),
          requestStatus: "fulfilled",
        },
        payload: undefined,
      },
      {
        type: "chat/streamWrapper/fulfilled",
        meta: {
          arg: expect.any(Function),
          requestId: expect.any(String),
          requestStatus: "fulfilled",
        },
        payload: undefined,
      },
      {
        type: "chat/streamResponse/fulfilled",
        meta: {
          arg: {
            editorState: mockEditorState,
            modifiers: mockModifiers,
          },
          requestId: expect.any(String),
          requestStatus: "fulfilled",
        },
        payload: undefined,
      },
    ]);

    // Clear the actions array to track only the approval flow
    mockStoreWithApproval.clearActions();

    // Import the callToolById thunk to simulate user approval
    const { callToolById } = await import("./callToolById");

    // Simulate user clicking "Accept" on the tool call
    const approvalResult = await mockStoreWithApproval.dispatch(
      callToolById({ toolCallId: "tool-approval-flow-1" }) as any,
    );

    // Verify tool execution completed successfully
    expect(approvalResult.type).toBe("chat/callTool/fulfilled");

    // Verify exact approval flow actions
    const approvalActions = mockStoreWithApproval.getActions();
    expect(approvalActions).toEqual([
      {
        type: "chat/callTool/pending",
        meta: {
          arg: { toolCallId: "tool-approval-flow-1" },
          requestId: expect.any(String),
          requestStatus: "pending",
        },
        payload: undefined,
      },
      {
        type: "session/setToolCallCalling",
        payload: { toolCallId: "tool-approval-flow-1" },
      },
      {
        type: "session/updateToolCallOutput",
        payload: {
          toolCallId: "tool-approval-flow-1",
          contextItems: [
            {
              name: "Search Results",
              description: "Found test functions",
              content:
                "function testUserLogin() {...}\\nfunction testDataValidation() {...}",
              icon: "search",
              hidden: false,
            },
          ],
          mcpUiState: undefined,
        },
      },
      {
        type: "session/acceptToolCall",
        payload: { toolCallId: "tool-approval-flow-1" },
      },
      {
        type: "chat/streamAfterToolCall/pending",
        meta: {
          arg: {
            depth: 1,
            toolCallId: "tool-approval-flow-1",
          },
          requestId: expect.any(String),
          requestStatus: "pending",
        },
        payload: undefined,
      },
      {
        type: "chat/streamWrapper/pending",
        meta: {
          arg: expect.any(Function),
          requestId: expect.any(String),
          requestStatus: "pending",
        },
        payload: undefined,
      },
      {
        type: "session/resetNextCodeBlockToApplyIndex",
        payload: undefined,
      },
      {
        type: "session/streamUpdate",
        payload: [
          {
            content:
              "function testUserLogin() {...}\\nfunction testDataValidation() {...}",
            role: "tool",
            toolCallId: "tool-approval-flow-1",
          },
        ],
      },
      {
        type: "chat/streamNormalInput/pending",
        meta: {
          arg: { depth: 2 },
          requestId: expect.any(String),
          requestStatus: "pending",
        },
        payload: undefined,
      },
      {
        type: "session/setAppliedRulesAtIndex",
        payload: {
          appliedRules: [],
          index: 1,
        },
      },
      {
        type: "session/setActive",
        payload: undefined,
      },
      {
        type: "session/setInlineErrorMessage",
        payload: undefined,
      },
      {
        type: "session/setIsPruned",
        payload: false,
      },
      {
        type: "session/setContextPercentage",
        payload: 0.85,
      },
      {
        type: "session/setContextBreakdown",
        payload: undefined,
      },
      {
        type: "session/streamUpdate",
        payload: [
          {
            role: "assistant",
            content:
              "I found several test functions in your codebase. Here are the main ones I discovered...",
          },
        ],
      },
      {
        type: "session/addPromptCompletionPair",
        payload: [
          {
            completion:
              "I found several test functions in your codebase. Here are the main ones I discovered...",
            modelProvider: "anthropic",
            modelTitle: "Claude 3.5 Sonnet",
            prompt: "continuing after tool execution",
          },
        ],
      },
      {
        type: "session/setInactive",
        payload: undefined,
      },
      {
        type: "chat/streamNormalInput/fulfilled",
        meta: {
          arg: { depth: 2 },
          requestId: expect.any(String),
          requestStatus: "fulfilled",
        },
        payload: undefined,
      },
      {
        type: "session/saveCurrent/pending",
        meta: {
          arg: {
            generateTitle: true,
            openNewSession: false,
          },
          requestId: expect.any(String),
          requestStatus: "pending",
        },
        payload: undefined,
      },
      {
        type: "session/update/pending",
        meta: {
          arg: expect.objectContaining({
            history: expect.any(Array),
            sessionId: "session-123",
            title: "Session summary",
            workspaceDirectory: "",
          }),
          requestId: expect.any(String),
          requestStatus: "pending",
        },
        payload: undefined,
      },
      {
        type: "session/updateSessionMetadata",
        payload: {
          sessionId: "session-123",
          title: "Session summary",
        },
      },
      {
        type: "session/refreshMetadata/pending",
        meta: {
          arg: {},
          requestId: expect.any(String),
          requestStatus: "pending",
        },
        payload: undefined,
      },
      {
        type: "session/setIsSessionMetadataLoading",
        payload: false,
      },
      {
        type: "session/setAllSessionMetadata",
        payload: [],
      },
      {
        type: "session/refreshMetadata/fulfilled",
        meta: {
          arg: {},
          requestId: expect.any(String),
          requestStatus: "fulfilled",
        },
        payload: [],
      },
      {
        type: "session/update/fulfilled",
        meta: {
          arg: expect.objectContaining({
            history: expect.any(Array),
            sessionId: "session-123",
            title: "Session summary",
            workspaceDirectory: "",
          }),
          requestId: expect.any(String),
          requestStatus: "fulfilled",
        },
        payload: undefined,
      },
      {
        type: "session/saveCurrent/fulfilled",
        meta: {
          arg: {
            generateTitle: true,
            openNewSession: false,
          },
          requestId: expect.any(String),
          requestStatus: "fulfilled",
        },
        payload: undefined,
      },
      {
        type: "chat/streamWrapper/fulfilled",
        meta: {
          arg: expect.any(Function),
          requestId: expect.any(String),
          requestStatus: "fulfilled",
        },
        payload: undefined,
      },
      {
        type: "chat/streamAfterToolCall/fulfilled",
        meta: {
          arg: {
            depth: 1,
            toolCallId: "tool-approval-flow-1",
          },
          requestId: expect.any(String),
          requestStatus: "fulfilled",
        },
        payload: undefined,
      },
      {
        type: "chat/callTool/fulfilled",
        meta: {
          arg: { toolCallId: "tool-approval-flow-1" },
          requestId: expect.any(String),
          requestStatus: "fulfilled",
        },
        payload: { streamResponse: false },
      },
    ]);

    // Verify IDE messenger calls for tool execution
    expect(requestSpy).toHaveBeenCalledWith("tools/call", {
      modelKey: "Claude 3.5 Sonnet",
      toolCall: {
        id: "tool-approval-flow-1",
        type: "function",
        function: {
          name: grepName,
          arguments: JSON.stringify({ query: "test function" }),
        },
      },
      sessionId: "session-123",
      autonomousOptedIn: false,
      mcpSessionRecoveryApproved: false,
    });

    // Verify second streaming call was made for continuation
    expect(streamCallCount).toBe(2);

    // Verify final state shows completed tool call and follow-up response
    const finalState = mockStoreWithApproval.getState() as typeof initialState;
    // Slice 3D: the ask decision is audit-logged (checked separately).
    expect(finalState.ui.permissionAuditLog).toEqual([
      expect.objectContaining({ toolName: grepName, outcome: "ask" }),
    ]);
    expect({
      ...finalState,
      ui: { ...finalState.ui, permissionAuditLog: [] },
    }).toEqual({
      ...initialState,
      session: {
        ...initialState.session,
        runModelKey: "Claude 3.5 Sonnet",
        title: "Session summary",
        history: [
          {
            contextItems: [],
            message: {
              id: "1",
              role: "user",
              content: "Please search the codebase for test functions",
            },
          },
          {
            appliedRules: [],
            contextItems: [],
            editorState: mockEditorState,
            recalledMemory: undefined,
            message: {
              content: "Hello, please help me with this code",
              id: expect.any(String),
              role: "user",
            },
          },
          {
            contextItems: [],
            isGatheringContext: false,
            message: {
              content: "I'll search for test functions in the codebase.",
              id: expect.any(String),
              role: "assistant",
              toolCalls: [
                {
                  id: "tool-approval-flow-1",
                  type: "function",
                  function: {
                    name: grepName,
                    arguments: JSON.stringify({ query: "test function" }),
                  },
                },
              ],
            },
            promptLogs: [
              {
                completion: "I'll search for test functions in the codebase.",
                modelProvider: "anthropic",
                modelTitle: "Claude 3.5 Sonnet",
                prompt: "Please search the codebase for test functions",
              },
            ],
            toolCallStates: [
              {
                toolCallId: "tool-approval-flow-1",
                toolCall: {
                  id: "tool-approval-flow-1",
                  type: "function",
                  function: {
                    name: grepName,
                    arguments: JSON.stringify({ query: "test function" }),
                  },
                },
                parsedArgs: { query: "test function" },
                status: "done", // Tool call completed successfully
                startedAt: expect.any(Number),
                endedAt: expect.any(Number),
                output: [
                  {
                    name: "Search Results",
                    description: "Found test functions",
                    content:
                      "function testUserLogin() {...}\\nfunction testDataValidation() {...}",
                    icon: "search",
                    hidden: false,
                  },
                ],
                mcpSessionRecoveryApproved: false,
                mcpUiState: undefined,
                tool: grepTool,
              },
            ],
          },
          {
            contextItems: [],
            message: {
              content:
                "function testUserLogin() {...}\\nfunction testDataValidation() {...}",
              id: expect.any(String),
              role: "tool",
              toolCallId: "tool-approval-flow-1",
            },
          },
          {
            contextItems: [],
            isGatheringContext: false,
            message: {
              content:
                "I found several test functions in your codebase. Here are the main ones I discovered...",
              id: "mock-uuid-123",
              role: "assistant",
            },
            promptLogs: [
              {
                completion:
                  "I found several test functions in your codebase. Here are the main ones I discovered...",
                modelProvider: "anthropic",
                modelTitle: "Claude 3.5 Sonnet",
                prompt: "continuing after tool execution",
              },
            ],
          },
        ],
        isStreaming: false, // Inactive after complete flow
        id: "session-123",
        streamAborter: expect.any(AbortController),
        contextPercentage: 0.85,
        inlineErrorMessage: undefined,
        isPruned: false,
      },
      ui: {
        ...initialState.ui,
        toolSettings: {
          [grepName]: "allowedWithPermission",
        },
      },
    });
  });

  describe("dynamic policy evaluation", () => {
    it("should call tools/evaluatePolicy with correct parameters", async () => {
      const initialState = getRootStateWithClaude();
      initialState.session.history = [
        {
          message: { id: "1", role: "user", content: "Run echo hello" },
          contextItems: [],
        },
      ];
      initialState.ui.toolSettings = {
        [terminalName]: "allowedWithoutPermission",
      };
      initialState.config.config.tools = [terminalTool];
      const mockStore = createMockStore(initialState);

      const mockIdeMessenger = mockStore.mockIdeMessenger;
      mockIdeMessenger.responseHandlers["tools/evaluatePolicy"] = async (
        data,
      ) => {
        if (
          "command" in data.parsedArgs &&
          typeof data.parsedArgs.command === "string" &&
          data.parsedArgs.command?.toLowerCase().startsWith("echo")
        ) {
          return { policy: "allowedWithPermission" };
        }
        return { policy: data.basePolicy };
      };
      mockIdeMessenger.responses["llm/compileChat"] = {
        compiledChatMessages: [{ role: "user", content: "Run echo hello" }],
        didPrune: false,
        contextPercentage: 0.5,
      };
      // Setup streaming with echo command (should require permission despite auto-approve base)
      async function* mockStreamWithEcho(): AsyncGenerator<
        AssistantChatMessage[],
        PromptLog
      > {
        yield [{ role: "assistant", content: "I'll run the echo command." }];
        const toolId = `tool-echo-${Date.now()}`;
        yield [
          {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: toolId,
                type: "function",
                function: {
                  name: terminalName,
                  arguments: JSON.stringify({ command: "echo hello" }),
                },
              },
            ],
          },
        ];
        return {
          prompt: "Run echo hello",
          completion: "I'll run the echo command.",
          modelProvider: "anthropic",
          modelTitle: "Claude 3.5 Sonnet",
        };
      }

      const mockChat = vi.fn().mockReturnValue(mockStreamWithEcho());
      mockIdeMessenger.llmStreamChat = mockChat;
      const requestSpy = vi.spyOn(mockIdeMessenger, "request");

      // Execute thunk
      (await mockStore.dispatch(
        streamResponseThunk({
          editorState: mockEditorState,
          modifiers: mockModifiers,
        }) as any,
      ),
        // Just verify the call was made with correct params
        expect(requestSpy).toHaveBeenCalledWith(
          "tools/evaluatePolicy",
          expect.objectContaining({
            toolName: terminalName,
            basePolicy: "allowedWithoutPermission",
            parsedArgs: { command: "echo hello" },
          }),
        ));

      // Verify tool wasn't auto-executed (policy changed to require permission)
      expect(requestSpy).not.toHaveBeenCalledWith(
        "tools/call",
        expect.any(Object),
      );
    });

    it("should respect disabled policy", async () => {
      const initialState = getRootStateWithClaude();
      initialState.session.history = [
        {
          message: { id: "1", role: "user", content: "Run ls" },
          contextItems: [],
        },
      ];
      initialState.ui.toolSettings = {
        [terminalName]: "allowedWithPermission",
      };
      initialState.config.config.tools = [terminalTool];
      const mockStore = createMockStore(initialState);
      const mockIdeMessenger = mockStore.mockIdeMessenger;
      const requestSpy = vi.spyOn(mockIdeMessenger, "request");

      // Simple mock - just return disabled policy
      mockIdeMessenger.responseHandlers["llm/compileChat"] = async (data) => {
        const history = (mockStore.getState() as RootState).session.history;
        return {
          compiledChatMessages: [
            ...history.map((i) => i.message),
            { role: "user", content: "Run ls" },
          ],
          didPrune: false,
          contextPercentage: 0.5,
        };
      };
      let numCalls = 0;
      mockIdeMessenger.responseHandlers["tools/evaluatePolicy"] = async (
        data,
      ) => {
        numCalls++;
        if (numCalls <= 1) {
          return {
            policy: "disabled",
          };
        }
        return {
          policy: "allowedWithPermission",
        };
      };
      async function* mockStreamWithLs(): AsyncGenerator<
        AssistantChatMessage[],
        PromptLog
      > {
        yield [{ role: "assistant", content: "I'll list the files." }];
        const id = `tool-ls-${(() => Date.now())()}`;
        yield [
          {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id,
                type: "function",
                function: {
                  name: terminalName,
                  arguments: JSON.stringify({ command: "ls" }),
                },
              },
            ],
          },
        ];
        return {
          prompt: "Run ls",
          completion: "I'll list the files.",
          modelProvider: "anthropic",
          modelTitle: "Claude 3.5 Sonnet",
        };
      }

      const mockChat = vi.fn().mockImplementation(() => mockStreamWithLs());
      mockIdeMessenger.llmStreamChat = mockChat;

      // Execute thunk
      (await mockStore.dispatch(
        streamResponseThunk({
          editorState: mockEditorState,
          modifiers: mockModifiers,
        }) as any,
      ),
        // Verify tools/evaluatePolicy was called
        expect(requestSpy).toHaveBeenCalledWith(
          "tools/evaluatePolicy",
          expect.objectContaining({
            toolName: terminalName,
            basePolicy: "allowedWithPermission",
            parsedArgs: { command: "ls" },
          }),
        ));

      // Tool should NOT be executed since it's disabled by policy
      expect(requestSpy).not.toHaveBeenCalledWith(
        "tools/call",
        expect.any(Object),
      );

      const state = mockStore.getState() as RootState;
      expect(state.ui.dialogMessage).toBeUndefined();
    });

    it("should handle evaluation errors gracefully", async () => {
      const initialState = getRootStateWithClaude();
      initialState.session.history = [
        {
          message: { id: "1", role: "user", content: "Do something" },
          contextItems: [],
        },
      ];
      const someTool = {
        ...grepTool,
        function: {
          ...grepTool.function,
          name: "some_tool",
        },
      };
      initialState.config.config.tools = [someTool];
      initialState.ui.toolSettings = {
        some_tool: "allowedWithoutPermission",
      };

      const mockStore = createMockStore(initialState);
      const mockIdeMessenger = mockStore.mockIdeMessenger;

      // Mock evaluation failure
      let numCalls = 0;
      const requestSpy = vi.spyOn(mockIdeMessenger, "request");
      requestSpy.mockImplementation(async (endpoint, data) => {
        if (endpoint === "tools/evaluatePolicy") {
          numCalls++;
          if (numCalls <= 1) {
            // Simulate evaluation error
            return {
              done: true as const,
              status: "error",
              error: "Failed to evaluate policy",
            };
          } else {
            return {
              done: true as const,
              status: "success",
              content: {
                policy: "allowedWithPermission",
              },
            };
          }
        }
        mockIdeMessenger.responseHandlers["llm/compileChat"] = async (data) => {
          const history = (mockStore.getState() as RootState).session.history;
          return {
            compiledChatMessages: [
              ...history.map((i) => i.message),
              { role: "user", content: "Do something" },
            ],
            didPrune: false,
            contextPercentage: 0.5,
          };
        };

        return new MockIdeMessenger().request(endpoint, data as never);
      });

      // Setup streaming with tool call
      async function* mockStreamWithTool(): AsyncGenerator<
        AssistantChatMessage[],
        PromptLog
      > {
        yield [{ role: "assistant", content: "I'll help you." }];
        yield [
          {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "tool-1",
                type: "function",
                function: {
                  name: "some_tool",
                  arguments: JSON.stringify({ arg: "value" }),
                },
              },
            ],
          },
        ];
        return {
          prompt: "Do something",
          completion: "I'll help you.",
          modelProvider: "anthropic",
          modelTitle: "Claude 3.5 Sonnet",
        };
      }

      const mockChat = vi.fn().mockImplementation(() => mockStreamWithTool());
      mockIdeMessenger.llmStreamChat = mockChat;

      // Execute thunk - should handle error gracefully
      const result = await mockStore.dispatch(
        streamResponseThunk({
          editorState: mockEditorState,
          modifiers: mockModifiers,
        }) as any,
      );

      // Should complete successfully despite evaluation error
      expect(result.type).toBe("chat/streamResponse/fulfilled");

      // Tool should be treated as disabled due to evaluation error
      expect(mockIdeMessenger.request).not.toHaveBeenCalledWith(
        "tools/call",
        expect.any(Object),
      );

      const state = mockStore.getState() as RootState;
      expect(state.ui.dialogMessage).toBeUndefined();
    });

    it("should properly handle disabled commands and show error status", async () => {
      // Setup store with runTerminalCommand tool
      const initialState = getRootStateWithClaude();
      initialState.config.config.tools = [terminalTool];
      initialState.ui.toolSettings = {
        [terminalName]: "allowedWithPermission",
      };
      const mockStoreWithTerminalTool = createMockStore(initialState);

      const mockTerminalIdeMessenger =
        mockStoreWithTerminalTool.mockIdeMessenger;

      mockTerminalIdeMessenger.responseHandlers["llm/compileChat"] = async (
        data,
      ) => {
        const history = (mockStoreWithTerminalTool.getState() as RootState)
          .session.history;
        return {
          compiledChatMessages: [
            ...history.map((i) => i.message),
            { role: "user", content: "Run eval command" },
          ],
          didPrune: false,
          contextPercentage: 0.9,
        };
      };

      let numCalls = 0;
      mockTerminalIdeMessenger.responseHandlers["tools/evaluatePolicy"] =
        async (data) => {
          const args = data.parsedArgs || {};
          numCalls++;
          if (
            numCalls <= 1 &&
            args.command &&
            typeof args.command === "string" &&
            args.command.includes("eval")
          ) {
            return { policy: "disabled" };
          }
          return { policy: "allowedWithPermission" };
        };

      // Setup streaming with eval command tool call
      async function* mockStreamWithEvalCommand(): AsyncGenerator<
        AssistantChatMessage[],
        PromptLog
      > {
        yield [
          { role: "assistant", content: "I'll run the eval command for you." },
        ];
        yield [
          {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "tool-call-eval",
                type: "function",
                function: {
                  name: terminalName,
                  arguments: JSON.stringify({ command: 'eval "echo hello"' }),
                },
              },
            ],
          },
        ];
        return {
          prompt: "Run eval command",
          completion: "I'll run the eval command for you.",
          modelProvider: "anthropic",
          modelTitle: "Claude 3.5 Sonnet",
        };
      }

      mockTerminalIdeMessenger.llmStreamChat = vi
        .fn()
        .mockImplementation(() => mockStreamWithEvalCommand());
      const requestSpy = vi.spyOn(mockTerminalIdeMessenger, "request");

      // Execute thunk
      await mockStoreWithTerminalTool.dispatch(
        streamResponseThunk({
          editorState: mockEditorState,
          modifiers: mockModifiers,
        }) as any,
      );

      // Get final state
      const finalState = mockStoreWithTerminalTool.getState() as RootState;
      const toolCallStates = finalState.session.history.flatMap(
        (item) => item.toolCallStates || [],
      );

      // Find the eval command tool call
      const evalToolCall = toolCallStates.find(
        (t) => t.toolCallId === "tool-call-eval",
      );

      expect(evalToolCall).toBeDefined();

      // The tool call should have an errored status (not "generated")
      expect(evalToolCall?.status).toBe("errored");

      // The tool call should have an error message explaining it's disabled
      // Errors are stored as ContextItems with the error in the content
      const errorOutput = evalToolCall?.output?.[0];
      expect(errorOutput?.content).toContain("disabled");

      // Verify the command was NOT executed (no tool/call request)
      const toolCallRequests = requestSpy.mock.calls.filter(
        (call) => call[0] === "tools/call",
      );
      expect(toolCallRequests).toHaveLength(0);

      const state = mockStoreWithTerminalTool.getState() as RootState;
      expect(state.ui.dialogMessage).toBeUndefined();
    });
  });

  it("corrects non-MCP parse failures without MCP accounting", async () => {
    const state = getRootStateWithClaude();
    state.session.mode = "agent";
    state.config.config.tools = [serializeTool(lsTool)];
    const store = createMockStore(state);
    const messenger = store.mockIdeMessenger;
    const stream = vi.spyOn(messenger, "llmStreamChat");
    const request = vi.spyOn(messenger, "request");

    messenger.setChatResponseText("Recovered without another tool call");
    stream.mockImplementationOnce(async function* () {
      yield [
        {
          role: "assistant",
          content: "[TOOL_CALLS]ls[ARGS]{not-json}",
        },
      ];
      return undefined;
    });

    await store.dispatch(
      streamResponseThunk({
        editorState: mockEditorState,
        modifiers: mockModifiers,
      }) as any,
    );

    expect(stream).toHaveBeenCalledTimes(2);
    const compiled = request.mock.calls.filter(
      ([name]) => name === "llm/compileChat",
    );
    expect(compiled).toHaveLength(2);
    expect(JSON.stringify(compiled[1]?.[1] ?? {})).toContain(
      "native structured tool call",
    );
    expect(request).not.toHaveBeenCalledWith(
      "mcp/recordLoopFailure",
      expect.anything(),
    );
    expect(
      (store.getState() as RootState).session.history.at(-1)?.message.content,
    ).toBe("Recovered without another tool call");
  });
});
