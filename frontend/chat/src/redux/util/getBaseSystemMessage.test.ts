import { ModelDescription, Tool } from "@continuedev/shared";
import {
  DEFAULT_AGENT_SYSTEM_MESSAGE,
  DEFAULT_CHAT_SYSTEM_MESSAGE,
  DEFAULT_PLAN_SYSTEM_MESSAGE,
  IMAGE_FILE_RULES,
  LEAN_CHANGE_RULES,
  RENAME_RULES,
} from "@continuedev/shared/llm/defaultSystemMessages";
import {
  lsTool,
  readImageTool,
  searchWebTool,
} from "@continuedev/shared/tools/definitions";
import { getBaseSystemMessage, NO_TOOL_WARNING } from "./getBaseSystemMessage";

test("available read-tool guidance is included in Chat and Plan modes", () => {
  const model = {} as ModelDescription;
  const web = getBaseSystemMessage("plan", model, [searchWebTool]);
  expect(web).toContain("call search_web");
  expect(web).toContain(`Today is ${new Date().toLocaleDateString("en-CA")}`);
  expect(web).not.toContain('dirPath "."');
  const local = getBaseSystemMessage("plan", model, [lsTool]);
  expect(local).toContain('dirPath "."');
  expect(local).not.toContain("call search_web");
});

test("returns the configured system message for each mode", () => {
  const mockModel = {
    baseChatSystemMessage: "Custom Chat System Message",
    basePlanSystemMessage: "Custom Plan System Message",
    baseAgentSystemMessage: "Custom Agent System Message",
  } as ModelDescription;

  const mockTool = {
    function: {
      name: "testTool",
      description: "Test tool",
      parameters: {},
    },
  } as Tool;

  // Test agent mode with custom message and tools
  expect(getBaseSystemMessage("agent", mockModel, [mockTool])).toBe(
    "Custom Agent System Message",
  );

  // Test plan mode with custom message and tools
  expect(getBaseSystemMessage("plan", mockModel, [mockTool])).toBe(
    "Custom Plan System Message",
  );

  // Test chat mode with custom message and tools
  expect(getBaseSystemMessage("chat", mockModel, [mockTool])).toBe(
    "Custom Chat System Message",
  );

  // Test agent mode with default message and tools
  expect(
    getBaseSystemMessage("agent", {} as ModelDescription, [
      mockTool,
      readImageTool,
    ]),
  ).toBe(DEFAULT_AGENT_SYSTEM_MESSAGE);

  // Test plan mode with default message and tools
  expect(getBaseSystemMessage("plan", {} as ModelDescription, [mockTool])).toBe(
    DEFAULT_PLAN_SYSTEM_MESSAGE,
  );

  // Test chat mode with default message and tools
  expect(getBaseSystemMessage("chat", {} as ModelDescription, [mockTool])).toBe(
    DEFAULT_CHAT_SYSTEM_MESSAGE,
  );
});

test("adds the no-tools warning for Agent and Plan modes", () => {
  const mockModel = {
    baseChatSystemMessage: "Custom Chat System Message",
    basePlanSystemMessage: "Custom Plan System Message",
    baseAgentSystemMessage: "Custom Agent System Message",
  } as ModelDescription;

  // Test agent mode without tools
  expect(getBaseSystemMessage("agent", mockModel, [])).toBe(
    "Custom Agent System Message" + NO_TOOL_WARNING,
  );

  // Test plan mode without tools
  expect(getBaseSystemMessage("plan", mockModel, [])).toBe(
    "Custom Plan System Message" + NO_TOOL_WARNING,
  );

  // Test chat mode without tools (should not append warning)
  expect(getBaseSystemMessage("chat", mockModel, [])).toBe(
    "Custom Chat System Message",
  );

  // Test agent mode with undefined tools
  expect(getBaseSystemMessage("agent", mockModel)).toBe(
    "Custom Agent System Message" + NO_TOOL_WARNING,
  );

  // Test plan mode with undefined tools
  expect(getBaseSystemMessage("plan", mockModel)).toBe(
    "Custom Plan System Message" + NO_TOOL_WARNING,
  );
});

test("Chat gets context guidance for available read-only tools", () => {
  const message = getBaseSystemMessage("chat", {} as ModelDescription, [
    searchWebTool,
  ]);
  expect(message).toContain("call search_web");
});

test("Plan mode keeps built-in writes out, trusted MCP tools active, hands off through PLAN.md", () => {
  const message = getBaseSystemMessage("plan", {} as ModelDescription, [
    lsTool,
  ]);
  expect(message).toContain("Built-in write tools are unavailable");
  expect(message).toContain(
    "trusted, enabled, connected MCP server is active by default",
  );
  expect(message).toContain("PLAN.md");
  expect(message).toContain("fresh Agent session");
  expect(message).not.toContain("Do not invoke MCP tools in Plan mode");
  expect(message).toContain("Ask one question at a time");
  expect(message).toContain("If nothing is open, ask nothing");
});

test("Chat mode is explicitly non-mutating", () => {
  const message = getBaseSystemMessage("chat", {} as ModelDescription, [
    lsTool,
  ]);
  expect(message).toContain("read-only tools");
  expect(message).toContain("Shell/terminal");
  expect(message).toContain("file-editing tools");
});

test.each([
  ["list files in this folder", false, false],
  ["what is in the photos here?", true, false],
  ["what is on my screen", true, false],
  ["rename the files in this folder", true, true],
  ["give these better names", true, true],
])("agent rules for %j: image %s, rename %s", (text, image, rename) => {
  const message = getBaseSystemMessage(
    "agent",
    {} as ModelDescription,
    [lsTool, readImageTool],
    text,
  );
  expect(message.includes(IMAGE_FILE_RULES)).toBe(image);
  expect(message.includes(RENAME_RULES)).toBe(rename);
  expect(message).toContain("Always include the language and file name");
  expect(message).toContain("</important_rules>");
});

test("keeps every agent rule when the request text is unknown", () => {
  expect(
    getBaseSystemMessage("agent", {} as ModelDescription, [
      lsTool,
      readImageTool,
    ]),
  ).toContain(RENAME_RULES);
});

test("non-vision guidance does not advertise image tools", () => {
  const message = getBaseSystemMessage(
    "agent",
    {
      provider: "ollama",
      model: "text-model",
      title: "Text",
      capabilities: { uploadImage: false },
    } as ModelDescription,
    [lsTool],
    "take a screenshot and read this photo",
  );
  expect(message).not.toContain(IMAGE_FILE_RULES);
  expect(message).toContain("This model cannot see images");
  expect(message).toContain("Do not call take_screenshot or read_image");
});

test.each([
  ["cloud agent", "agent", { provider: "gemini" }, true],
  ["cloud plan", "plan", { provider: "gemini" }, false],
  ["cloud chat", "chat", { provider: "gemini" }, false],
  ["local agent", "agent", { provider: "ollama" }, false],
  [
    "cloud provider on a local endpoint",
    "agent",
    { provider: "openai", apiBase: "http://localhost:8001/v1" },
    false,
  ],
  ["SSH agent", "agent", { provider: "ollama", origin: "ssh" }, false],
  [
    "custom agent message",
    "agent",
    { provider: "gemini", baseAgentSystemMessage: "Custom" },
    false,
  ],
])("lean change rules for %s", (_name, mode, model, expected) => {
  const message = getBaseSystemMessage(mode, model as ModelDescription, [
    lsTool,
  ]);
  expect(message.includes(LEAN_CHANGE_RULES)).toBe(expected);
});
