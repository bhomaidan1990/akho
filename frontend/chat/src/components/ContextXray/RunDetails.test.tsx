import { ChatHistoryItem } from "@continuedev/shared";
import { fireEvent, render, screen } from "@testing-library/react";
import { Provider } from "react-redux";
import { describe, expect, it, vi } from "vitest";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { ChatHistoryItemWithMessageId } from "../../redux/slices/sessionSlice";
import { createMockStore, getEmptyRootState } from "../../util/test/mockStore";
import ContextXrayDialog from "./ContextXrayDialog";
import RunDetails from "./RunDetails";

const selectedModel = {
  title: "lfm3-vl",
  provider: "ollama",
  underlyingProviderName: "ollama",
  model: "lfm3-vl",
  capabilities: { uploadImage: false, tools: true },
};

function imageTurn(answeredBy: string): ChatHistoryItem[] {
  return [
    {
      message: {
        role: "user",
        content: [
          { type: "text", text: "rename the image" },
          { type: "imageUrl", imageUrl: { url: "data:image/png;base64,AA" } },
        ],
      },
      contextItems: [],
    },
    {
      message: {
        role: "assistant",
        content: "renaming",
        usage: { promptTokens: 9000, completionTokens: 120 },
      },
      contextItems: [],
      promptLogs: [
        {
          modelTitle: answeredBy,
          modelProvider: "ollama",
          prompt: "",
          completion: "",
        },
      ],
      toolCallStates: [
        {
          toolCallId: "call-1",
          toolCall: {
            id: "call-1",
            type: "function",
            function: {
              name: "rename_file",
              arguments: '{"from":"images.jpeg","to":"cheat.jpeg"}',
            },
          },
          status: "errored",
          parsedArgs: { from: "images.jpeg", to: "cheat.jpeg" },
          output: [
            {
              content: 'File "images.jpeg" does not exist',
              name: "error",
              description: "",
            },
          ],
          startedAt: 1000,
          endedAt: 2500,
        },
      ],
    },
  ];
}

function setup(
  history: ChatHistoryItem[],
  ui = <RunDetails />,
  isStreaming = false,
) {
  const empty = getEmptyRootState();
  const { mockIdeMessenger, ...store } = createMockStore({
    config: {
      ...empty.config,
      config: {
        ...empty.config.config,
        selectedModelByRole: {
          ...empty.config.config.selectedModelByRole,
          chat: selectedModel as any,
        },
      },
    },
    session: {
      ...empty.session,
      isStreaming,
      history: history.map((item, i) => ({
        ...item,
        message: { ...item.message, id: `m${i}` },
      })) as ChatHistoryItemWithMessageId[],
    },
  });
  render(
    <Provider store={store}>
      <IdeMessengerContext.Provider value={mockIdeMessenger}>
        {ui}
      </IdeMessengerContext.Provider>
    </Provider>,
  );
}

const tabNamed = (name: RegExp) => screen.getByRole("tab", { name });

describe("RunDetails", () => {
  it("shows only tabs with counts and issues until one is opened", () => {
    setup(imageTurn("lfm3-vl"));
    expect(tabNamed(/Tools used/)).toHaveTextContent("1");
    expect(tabNamed(/Skills used/)).toHaveTextContent("0");
    expect(tabNamed(/MCP/)).toHaveTextContent("0");
    expect(tabNamed(/Debug/)).toHaveTextContent("1 warning1 error");
    expect(screen.queryByRole("tabpanel")).toBeNull();
    expect(screen.queryByLabelText("Running")).toBeNull();
  });

  it("lists tool calls in their tab and the run trace under Debug", () => {
    setup(imageTurn("lfm3-vl"));
    fireEvent.click(tabNamed(/Tools used/));
    expect(screen.getByText("rename_file")).toBeInTheDocument();
    expect(screen.getByText("errored")).toBeInTheDocument();
    expect(screen.getByText(/"to": "cheat.jpeg"/)).toBeInTheDocument();
    expect(
      screen.getByText('File "images.jpeg" does not exist'),
    ).toBeInTheDocument();

    fireEvent.click(tabNamed(/Debug/));
    const panel = screen.getByRole("tabpanel");
    expect(panel).toHaveTextContent(
      "lfm3-vl · 1 tool in 1.5s · 9k in / 120 out",
    );
    expect(screen.getByText("via ollama")).toBeInTheDocument();
    expect(screen.getByText("vision: no")).toHaveClass("text-amber-700");
    const issues = screen.getByTestId("run-details-issues");
    expect(issues).toHaveTextContent("declares uploadImage: false");
    expect(issues).toHaveTextContent("Tool rename_file errored");
    expect(screen.getByText("Copy trace JSON")).toBeInTheDocument();
    const prompt = screen.getByRole("region", { name: "Prompt" });
    expect(prompt).toHaveTextContent("1 image");
    expect(prompt).not.toHaveTextContent("rename the image");
    fireEvent.click(screen.getByRole("button", { name: /Show raw prompt/ }));
    expect(prompt).toHaveTextContent("rename the image");
    const response = screen.getByRole("region", { name: "Response" });
    expect(response).toHaveTextContent("9,000 in / 120 out");
    fireEvent.click(screen.getByRole("button", { name: /Show raw response/ }));
    expect(response).toHaveTextContent("renaming");
    expect(screen.getByText("1 mismatch")).toBeInTheDocument();

    fireEvent.click(tabNamed(/Debug/));
    expect(screen.queryByRole("tabpanel")).toBeNull();
  });

  it("lists MCP calls under MCP and not under Tools used", () => {
    const history = imageTurn("lfm3-vl");
    history[1].toolCallStates![0] = {
      ...history[1].toolCallStates![0],
      toolCall: {
        id: "call-1",
        type: "function",
        function: { name: "call_mcp_tool", arguments: "{}" },
      },
      parsedArgs: { server_id: "github", tool_name: "list_issues" },
    };
    setup(history);
    expect(tabNamed(/Tools used/)).toHaveTextContent("0");
    fireEvent.click(tabNamed(/MCP/));
    expect(screen.getByText("github / list_issues")).toBeInTheDocument();
  });

  it("blinks while running and shows tools that have no result yet", () => {
    const history = imageTurn("lfm3-vl");
    history[1].toolCallStates![0] = {
      ...history[1].toolCallStates![0],
      status: "calling",
      output: undefined,
      endedAt: undefined,
    };
    setup(history, undefined, true);
    expect(screen.getByLabelText("Running")).toHaveClass("animate-pulse");
    fireEvent.click(tabNamed(/Tools used/));
    expect(screen.getByText("calling")).toBeInTheDocument();
    expect(screen.getByText(/no result recorded yet/)).toBeInTheDocument();
  });

  it("can show an older run without judging it by the model selected now", () => {
    setup([...imageTurn("magistral"), ...imageTurn("lfm3-vl")]);
    fireEvent.click(tabNamed(/Debug/));
    fireEvent.change(screen.getByLabelText("Run shown"), {
      target: { value: "0" },
    });
    expect(screen.getByRole("tabpanel")).toHaveTextContent("magistral");
    expect(tabNamed(/Debug/)).toHaveTextContent("1 error");
    expect(tabNamed(/Debug/)).not.toHaveTextContent("warning");
    expect(screen.queryByText("vision: no")).toBeNull();
    expect(screen.getByTestId("run-details-issues")).not.toHaveTextContent(
      "uploadImage",
    );
  });

  it("still shows the prompt, model and response of a plain answer", () => {
    setup([
      { message: { role: "user", content: "hi" }, contextItems: [] },
      {
        message: { role: "assistant", content: "hello" },
        contextItems: [],
        promptLogs: [
          {
            modelTitle: "lfm3-vl",
            modelProvider: "ollama",
            prompt: "",
            completion: "",
          },
        ],
      },
    ]);
    fireEvent.click(tabNamed(/Tools used/));
    expect(screen.getByRole("tabpanel")).toHaveTextContent(
      "Nothing called in this run.",
    );
    fireEvent.click(tabNamed(/Debug/));
    fireEvent.click(screen.getByRole("button", { name: /Show raw prompt/ }));
    expect(screen.getByRole("region", { name: "Prompt" })).toHaveTextContent(
      "hi",
    );
    expect(screen.getByRole("region", { name: "Model" })).toHaveTextContent(
      "aligned",
    );
    fireEvent.click(screen.getByRole("button", { name: /Show raw response/ }));
    expect(screen.getByRole("region", { name: "Response" })).toHaveTextContent(
      "hello",
    );
  });
});

describe("explicit run trace", () => {
  it("names the skill and tools in the chat and exports a redacted raw payload", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const key = "sk-ant-abcdefghijklmnop1234";
    const history = imageTurn("lfm3-vl");
    history[1].promptLogs = [
      {
        modelTitle: "lfm3-vl",
        modelProvider: "ollama",
        prompt: `<system>\nkey ${key}`,
        completion: "renaming",
        preloadedSkills: ["lfm3"],
      },
    ];
    setup(history);
    fireEvent.click(tabNamed(/Skills used/));
    expect(screen.getByText("lfm3: preloaded")).toBeInTheDocument();
    fireEvent.click(tabNamed(/Debug/));
    const payload = screen.getByRole("region", { name: "Raw payload" });
    expect(payload).not.toHaveTextContent("<system>");
    fireEvent.click(screen.getByRole("button", { name: /Show raw payload/ }));
    expect(payload).toHaveTextContent("<system> key [redacted]");
    fireEvent.click(screen.getByText("Copy trace JSON"));
    await screen.findByText("JSON copied");
    const exported = writeText.mock.calls[0][0];
    expect(exported).not.toContain(key);
    expect(JSON.parse(exported)).toMatchObject({
      skills: [{ name: "lfm3", source: "preloaded" }],
      modelCalls: [{ prompt: "<system>\nkey [redacted]" }],
    });
    vi.unstubAllGlobals();
  });
});

describe("Context X-Ray", () => {
  it("shows how context was used, not how the run went", () => {
    const history = imageTurn("lfm3-vl");
    history[0].contextItems = [
      {
        content: "note body",
        name: "notes.md",
        description: "",
        id: { providerTitle: "file", itemId: "notes.md" },
      },
    ];
    setup(history, <ContextXrayDialog />);
    expect(screen.getByText("Context items (1)")).toBeInTheDocument();
    expect(screen.getByText("notes.md")).toBeInTheDocument();
    for (const text of ["rename_file", "Copy trace JSON", "via ollama"]) {
      expect(screen.queryByText(text)).toBeNull();
    }
    expect(screen.queryByText(/does not exist/)).toBeNull();
  });
});
