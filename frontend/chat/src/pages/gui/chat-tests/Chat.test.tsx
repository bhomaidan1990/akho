import { act, fireEvent, screen, within } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { vi } from "vitest";
import ContextXrayDialog from "../../../components/ContextXray/ContextXrayDialog";
import { HistoryTableRow } from "../../../components/History/HistoryTableRow";
import { MockIdeMessenger } from "../../../context/MockIdeMessenger";
import { updateConfig } from "../../../redux/slices/configSlice";
import {
  abortStream,
  newSession,
  setMode,
  updateSessionTitle,
} from "../../../redux/slices/sessionSlice";
import { streamNormalInput } from "../../../redux/thunks/streamNormalInput";
import { addAndSelectMockLlm } from "../../../util/test/config";
import { renderWithProviders } from "../../../util/test/render";
import {
  getElementByTestId,
  getElementByText,
  getMainEditor,
  sendInputWithMockedResponse,
} from "../../../util/test/utils";
import { autosaveFailureNotice, Chat, isShutdownSaveError } from "../Chat";

test("should render input box", async () => {
  await renderWithProviders(<Chat />);
  await getElementByTestId("continue-input-box-main-editor-input");
});

describe("desktop task views", () => {
  beforeEach(() => {
    vi.stubGlobal("isDesktopShell", true);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test(
    "renders a review with tables, math and an actionable code block",
    { timeout: 15000 },
    async () => {
      const { store, ideMessenger, container } = await renderWithProviders(
        <Chat />,
      );
      act(() => addAndSelectMockLlm(store, ideMessenger));
      await sendInputWithMockedResponse(ideMessenger, "Review calc.py", [
        {
          role: "assistant",
          content:
            "| File | Line |\n|:---|---:|\n| calc.py | 2 |\n\n$$x^2$$\n\n```python calc.py\nreturn a + b\n```",
        },
      ]);
      expect(await screen.findByRole("cell", { name: "2" })).toHaveStyle({
        textAlign: "right",
      });
      expect(container.querySelector(".katex")).toBeInTheDocument();
      expect(
        container.querySelector("pre code.language-python"),
      ).toHaveTextContent("return a + b");
      expect(screen.getAllByText("calc.py").length).toBeGreaterThan(1);
    },
  );

  test("pins each prompt within its own turn", async () => {
    const { store } = await renderWithProviders(<Chat />);
    act(() => {
      store.dispatch(
        newSession({
          sessionId: "turns",
          title: "Turns",
          workspaceDirectory: "/w",
          history: ["First", "Second"].flatMap((name) => [
            {
              message: { role: "user" as const, content: `${name} question` },
              contextItems: [],
            },
            {
              message: {
                role: "assistant" as const,
                content: `${name} answer`,
              },
              contextItems: [],
            },
          ]),
        }),
      );
    });
    await getElementByText("Second question");
    const pins = screen
      .getAllByTestId("user-bubble")
      .map((bubble) => bubble.closest(".user-prompt-pin")!);
    expect(pins).toHaveLength(2);
    expect(pins[0].parentElement).toHaveTextContent("First answer");
    expect(pins[0].parentElement).not.toHaveTextContent("Second");
    expect(pins[1].parentElement).toHaveTextContent("Second answer");
  });

  test("clamps a long pinned prompt behind a triangle toggle", async () => {
    const { store } = await renderWithProviders(<Chat />);
    const longPrompt = `Delegate this research task. ${"Find the flag gate and cite evidence. ".repeat(8)}`;
    act(() => {
      store.dispatch(
        newSession({
          sessionId: "long-prompt",
          title: "Long",
          workspaceDirectory: "/w",
          history: [
            {
              message: { role: "user" as const, content: longPrompt },
              contextItems: [],
            },
            {
              message: { role: "assistant" as const, content: "Working" },
              contextItems: [],
            },
          ],
        }),
      );
    });
    const bubble = await screen.findByTestId("user-bubble");
    expect(bubble).toHaveAttribute("data-long", "true");
    expect(bubble).toHaveAttribute("data-expanded", "false");
    const toggle = screen.getByRole("button", { name: "Expand prompt" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle.querySelector(".user-prompt-triangle")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Expand" })).toBeNull();
    expect(screen.getByText(`${longPrompt.length} chars`)).toBeVisible();
    fireEvent.click(toggle);
    expect(bubble).toHaveAttribute("data-expanded", "true");
    expect(
      screen.getByRole("button", { name: "Collapse prompt" }),
    ).toHaveAttribute("aria-expanded", "true");
  });

  test("shows a short prompt in full with no toggle", async () => {
    const { store } = await renderWithProviders(<Chat />);
    act(() => {
      store.dispatch(
        newSession({
          sessionId: "short-prompt",
          title: "Short",
          workspaceDirectory: "/w",
          history: [
            {
              message: { role: "user" as const, content: "Short question" },
              contextItems: [],
            },
            {
              message: { role: "assistant" as const, content: "Answer" },
              contextItems: [],
            },
          ],
        }),
      );
    });
    const bubble = await screen.findByTestId("user-bubble");
    expect(bubble).toHaveAttribute("data-long", "false");
    expect(screen.queryByRole("button", { name: "Expand prompt" })).toBeNull();
  });

  test("shows the last compiled request and keeps the composer mounted", async () => {
    const { store, ideMessenger } = await renderWithProviders(
      <>
        <Chat />
        <ContextXrayDialog />
      </>,
    );
    const composer = screen.getByTestId("continue-input-box-main-editor-input");
    expect(screen.queryByTestId("changes-panel")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    expect(screen.getByTestId("changes-panel")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Context" })).toBeNull();
    act(() => addAndSelectMockLlm(store, ideMessenger));
    ideMessenger.responses["llm/compileChat"] = {
      compiledChatMessages: [{ role: "user", content: "Test context" }],
      didPrune: true,
      contextPercentage: 0.2,
      breakdown: {
        categories: {
          system: 30,
          user: 50,
          summary: 0,
          assistant: 0,
          thinking: 0,
          toolOutputs: 20,
          toolDefinitions: 0,
          other: 0,
        },
        totalTokens: 100,
        availableTokens: 500,
        contextPercentage: 0.2,
        prunedTokens: 24,
        summarizedToolOutputs: 1,
      },
    };
    await sendInputWithMockedResponse(ideMessenger, "Test context", [
      { role: "assistant", content: "Response" },
    ]);
    expect(screen.getByRole("button", { name: "Review" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(screen.getByText(/Included in the last request/)).toBeVisible();
    expect(screen.getByText(/400 tokens remaining/)).toBeVisible();
    expect(screen.getByText(/24 tokens dropped/)).toBeVisible();
    expect(screen.getByText(/1 older tool output summarized/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Agents" })).toBeNull();
    expect(screen.getByTestId("continue-input-box-main-editor-input")).toBe(
      composer,
    );
    act(() => {
      store.dispatch(newSession());
    });
    expect(screen.getByText(/No request breakdown/)).toBeVisible();
  });

  test.each(["switch", "abort"])(
    "ignores a late compilation after %s",
    async (operation) => {
      const { store, ideMessenger } = await renderWithProviders(<Chat />);
      const request = vi.spyOn(ideMessenger, "request");
      const stream = vi.spyOn(ideMessenger, "llmStreamChat");
      await act(async () => {
        addAndSelectMockLlm(store, ideMessenger);
        store.dispatch(
          newSession({
            sessionId: "before",
            title: "Before",
            workspaceDirectory: "/w",
            history: [
              {
                message: { role: "user", content: "Old session" },
                contextItems: [],
              },
            ],
          }),
        );
        const pending = store.dispatch(streamNormalInput({}));
        expect(request).toHaveBeenCalledWith(
          "llm/compileChat",
          expect.anything(),
        );
        store.dispatch(operation === "switch" ? newSession() : abortStream());
        await pending.unwrap();
      });
      expect(store.getState().session.contextPercentage).toBeUndefined();
      expect(stream).not.toHaveBeenCalled();
    },
  );

  test("reviews only actionable files, advances after settlement and opens the editor", async () => {
    const { ideMessenger, store } = await renderWithProviders(<Chat />);
    const editor = await getMainEditor();
    act(() => editor.view.dom.focus());
    const post = vi.spyOn(ideMessenger, "post");
    const first = {
      streamId: "first",
      filepath: "z.ts",
      txId: "tx1",
      workspaceId: "w",
      engineGeneration: 2,
    };
    act(() => {
      ideMessenger.mockMessageToWebview("updateApplyState", {
        streamId: "waiting",
        filepath: "a.ts",
        status: "streaming",
      });
      ideMessenger.mockMessageToWebview("updateApplyState", {
        streamId: "first",
        status: "not-started",
      });
      ideMessenger.mockMessageToWebview("updateApplyState", {
        ...first,
        status: "done",
        originalFileContent: "before",
        fileContent: "after",
      });
      ideMessenger.mockMessageToWebview("updateApplyState", {
        streamId: "second",
        filepath: "b.ts",
        status: "done",
      });
    });
    const reviewButton = screen.getByRole("button", { name: "Review 2" });
    expect(reviewButton).toHaveAttribute("aria-pressed", "false");
    expect(editor.view.dom).toHaveFocus();
    fireEvent.click(reviewButton);
    expect(reviewButton).toHaveAttribute("aria-pressed", "true");
    const review = within(screen.getByTestId("changes-panel"));
    expect(review.getByText("after")).toBeVisible();
    fireEvent.click(review.getByRole("button", { name: "Open in editor" }));
    expect(post).toHaveBeenCalledWith("showFile", {
      filepath: first.filepath,
      txId: first.txId,
    });
    fireEvent.click(review.getByRole("button", { name: "Accept" }));
    expect(post).toHaveBeenCalledWith("acceptDiff", first);
    act(() => {
      ideMessenger.mockMessageToWebview("updateApplyState", {
        ...first,
        status: "closed",
        txOutcome: "applied",
      });
    });
    expect(review.getByRole("tab", { selected: true })).toHaveTextContent(
      "b.ts",
    );
    fireEvent.click(review.getByRole("button", { name: "Reject all" }));
    expect(post).toHaveBeenCalledWith(
      "rejectDiff",
      expect.objectContaining({ streamId: "second" }),
    );
    act(() => {
      store.dispatch(newSession());
      ideMessenger.mockMessageToWebview("updateApplyState", {
        streamId: "second",
        filepath: "b.ts",
        status: "closed",
        txOutcome: "rejected",
      });
    });
    expect(store.getState().session.codeBlockApplyStates.states).toHaveLength(
      0,
    );
    expect(screen.getByRole("button", { name: "Review" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });


  test("shows run details at the end of each turn, including one that ends on a tool result", async () => {
    const { store } = await renderWithProviders(<Chat />);
    await act(async () => {
      store.dispatch(
        newSession({
          sessionId: "runs",
          title: "Runs",
          workspaceDirectory: "/w",
          history: [
            {
              message: { role: "user", content: "list files" },
              contextItems: [],
            },
            {
              message: {
                role: "assistant",
                content: "",
                toolCalls: [
                  {
                    id: "ls-1",
                    type: "function",
                    function: { name: "ls", arguments: '{"dirPath":"."}' },
                  },
                ],
              },
              contextItems: [],
              toolCallStates: [
                {
                  toolCallId: "ls-1",
                  toolCall: {
                    id: "ls-1",
                    type: "function",
                    function: { name: "ls", arguments: '{"dirPath":"."}' },
                  },
                  status: "done",
                  parsedArgs: { dirPath: "." },
                  output: [{ name: "ls", description: "", content: "calc.py" }],
                },
              ],
            },
            {
              message: {
                role: "tool",
                content: "calc.py",
                toolCallId: "ls-1",
              },
              contextItems: [],
            },
            {
              message: { role: "user", content: "thanks" },
              contextItems: [],
            },
            {
              message: { role: "assistant", content: "You are welcome." },
              contextItems: [],
            },
          ],
        }),
      );
    });
    const dock = screen.getByTestId("run-details");
    expect(
      within(dock).getByRole("tab", { name: /Tools used/ }),
    ).toHaveTextContent("0");
    fireEvent.click(within(dock).getByRole("tab", { name: /Tools used/ }));
    fireEvent.change(within(dock).getByLabelText("Run shown"), {
      target: { value: "0" },
    });
    expect(within(dock).getByText("ls")).toBeInTheDocument();
    expect(within(dock).getAllByText("calc.py").length).toBeGreaterThan(0);
  });

  test("restores the saved draft after New chat and History remount the editor", async () => {
    const session = {
      sessionId: "draft",
      title: "Earlier chat",
      workspaceDirectory: "/w",
      history: [
        {
          message: { role: "user" as const, content: "Earlier message" },
          contextItems: [],
        },
      ],
    };
    const { store, ideMessenger } = await renderWithProviders(
      <Routes>
        <Route path="/" element={<Chat />} />
        <Route
          path="/history"
          element={
            <table>
              <tbody>
                <HistoryTableRow
                  sessionMetadata={{ ...session, dateCreated: "1" }}
                  index={0}
                />
              </tbody>
            </table>
          }
        />
      </Routes>,
    );
    ideMessenger.responseHandlers["history/save"] = async (saved) => {
      ideMessenger.responses["history/load"] = saved;
    };
    await act(async () => {
      store.dispatch(newSession(session));
    });
    const editor = await getMainEditor();
    act(() => {
      editor.commands.insertContent("Original draft");
      editor.commands.insertContent(" plus sample");
    });
    const draft = editor.getJSON();
    await act(async () => {
      screen.getByTestId("chat-header-new").click();
    });
    expect(editor.getText()).toBe("");
    expect(ideMessenger.responses["history/load"]?.composerState).toEqual(
      draft,
    );
    fireEvent.click(screen.getByTestId("chat-header-history"));
    await act(async () => {
      screen.getByTestId("history-row-0").click();
    });
    expect(store.getState().session.id).toBe(session.sessionId);
    expect((await getMainEditor()).getJSON()).toEqual(draft);
    expect(store.getState().session.composerDraft).toEqual(draft);
  });

  test("scopes desktop reviews and stale editor clicks to the active chat", async () => {
    const { store, ideMessenger } = await renderWithProviders(<Chat />);
    const post = vi.spyOn(ideMessenger, "post");
    const request = vi.spyOn(ideMessenger, "request");
    const sessionId = store.getState().session.id;
    const edit = {
      sessionId,
      workspaceId: "w",
      streamId: "s",
      txId: "tx",
      filepath: "unit.py",
      status: "done" as const,
    };
    act(() => ideMessenger.mockMessageToWebview("updateApplyState", edit));
    expect(post).toHaveBeenCalledWith("desktop/reviewState", {
      sessionId,
      txIds: ["tx"],
    });
    await act(async () => {
      screen.getByTestId("chat-header-new").click();
    });
    expect(request).toHaveBeenCalledWith(
      "history/save",
      expect.objectContaining({ sessionId }),
    );
    expect(store.getState().session.id).not.toBe(sessionId);
    expect(post).toHaveBeenCalledWith("desktop/reviewState", {
      sessionId: store.getState().session.id,
      txIds: [],
    });
    const click = { sessionId, txId: "tx", workspaceId: "w", accept: true };
    act(() => {
      ideMessenger.mockMessageToWebview("desktop/settleReview", click);
      ideMessenger.mockMessageToWebview("updateApplyState", {
        ...edit,
        txId: "replay",
        restored: true,
      });
    });
    expect(post).not.toHaveBeenCalledWith("acceptDiff", expect.anything());
    expect(store.getState().session.codeBlockApplyStates.states).toEqual([]);
    act(() => {
      store.dispatch(
        newSession({
          sessionId,
          title: "Original",
          workspaceDirectory: "/w",
          history: [],
        }),
      );
    });
    expect(post).toHaveBeenCalledWith("desktop/reviewState", {
      sessionId,
      txIds: ["tx", "replay"],
    });
    act(() => ideMessenger.mockMessageToWebview("desktop/settleReview", click));
    expect(post).toHaveBeenCalledWith(
      "acceptDiff",
      expect.objectContaining({ txId: "tx", workspaceId: "w" }),
    );
    post.mockClear();
    act(() => {
      ideMessenger.mockMessageToWebview("updateApplyState", {
        ...edit,
        status: "closed",
      });
      ideMessenger.mockMessageToWebview("desktop/settleReview", click);
    });
    expect(post).not.toHaveBeenCalledWith("acceptDiff", expect.anything());
  });

  test("offers review without interrupting an unsent draft", async () => {
    const { store, ideMessenger } = await renderWithProviders(<Chat />);
    const editor = await getMainEditor();
    const post = vi.spyOn(ideMessenger, "post");
    await act(async () => {
      addAndSelectMockLlm(store, ideMessenger);
      editor.commands.insertContent("My draft");
    });
    act(() => {
      for (const streamId of ["one", "two"]) {
        ideMessenger.mockMessageToWebview("updateApplyState", {
          streamId,
          filepath: "a.ts",
          status: "done",
          kind: "create",
        });
      }
    });
    expect(screen.queryByTestId("changes-panel")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Review 1 pending file" }),
    );
    expect(screen.getByTestId("changes-panel")).toBeVisible();
    fireEvent.click(screen.getByTestId("submit-input-button"));
    expect(post).not.toHaveBeenCalledWith("rejectDiff", expect.anything());
    expect(editor.getText()).toBe("My draft");
    fireEvent.click(screen.getByRole("button", { name: "Reject all" }));
    for (const streamId of ["one", "two"]) {
      expect(post).toHaveBeenCalledWith(
        "rejectDiff",
        expect.objectContaining({ streamId }),
      );
      act(() =>
        ideMessenger.mockMessageToWebview("updateApplyState", {
          streamId,
          status: "closed",
          txOutcome: "rejected",
        }),
      );
    }
    expect(screen.getByRole("button", { name: "Review" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Open in editor" })).toBeNull();
  });
});

test("should be able to toggle modes", async () => {
  await renderWithProviders(<Chat />);
  await getElementByText("Agent");

  // Simulate cmd+. keyboard shortcut to toggle modes
  act(() => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: ".",
        metaKey: true, // cmd key on Mac
      }),
    );
  });

  // Check that it switched to Chat mode
  await getElementByText("Chat");

  act(() => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: ".",
        metaKey: true, // cmd key on Mac
      }),
    );
  });

  // Check that it switched to Plan mode
  await getElementByText("Plan");

  act(() => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: ".",
        metaKey: true, // cmd key on Mac
      }),
    );
  });

  await getElementByText("Agent");
});

test("should send a message and receive a response", async () => {
  const { ideMessenger, store } = await renderWithProviders(<Chat />);

  // First add and select the mock LLM
  await act(async () => {
    addAndSelectMockLlm(store, ideMessenger);
  });

  const CONTENT = "Expected response";
  const INPUT = "User input";

  await sendInputWithMockedResponse(ideMessenger, INPUT, [
    { role: "assistant", content: CONTENT },
  ]);

  await getElementByText(CONTENT);
});

test("message actions target the right history item after a system message", async () => {
  const { store } = await renderWithProviders(<Chat />);
  act(() => {
    store.dispatch(
      newSession({
        sessionId: "with-system",
        title: "With system",
        workspaceDirectory: "/w",
        history: [
          {
            message: { role: "system", content: "Be brief" },
            contextItems: [],
          },
          {
            message: { role: "user", content: "Question" },
            contextItems: [],
          },
          {
            message: { role: "assistant", content: "Answer" },
            contextItems: [],
          },
        ],
      }),
    );
  });

  fireEvent.click(await getElementByTestId("delete-button-2"));

  expect(
    store.getState().session.history.map((item) => item.message.content),
  ).toEqual(["Be brief"]);
});

test("autosaves during continuous updates instead of waiting for a pause", async () => {
  const { store, ideMessenger } = await renderWithProviders(<Chat />);
  act(() => {
    store.dispatch(
      newSession({
        sessionId: "streaming",
        title: "chunk",
        workspaceDirectory: "",
        history: [
          {
            message: { role: "user", content: "Hi" },
            contextItems: [],
          },
        ],
      }),
    );
  });

  const request = vi.spyOn(ideMessenger, "request");
  const saves = () =>
    request.mock.calls.filter(([type]) => type === "history/save");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    for (let elapsed = 0; elapsed < 12_000; elapsed += 500) {
      act(() => {
        store.dispatch(updateSessionTitle(`chunk ${elapsed}`));
      });
      await act(() => vi.advanceTimersByTimeAsync(500));
    }
    expect(saves().length).toBeGreaterThanOrEqual(2);
    expect(saves().length).toBeLessThanOrEqual(3);

    request.mockClear();
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(saves()).toHaveLength(1);
    expect(saves()[0][1]).toMatchObject({ title: "chunk 11500" });
  } finally {
    vi.useRealTimers();
  }
});

test("flushes pending autosave on pagehide and hides shutdown save rejection", async () => {
  const { store, ideMessenger } = await renderWithProviders(<Chat />);
  act(() => {
    store.dispatch(
      newSession({
        sessionId: "unload",
        title: "Unload",
        workspaceDirectory: "",
        history: [
          {
            message: { role: "user", content: "Hi" },
            contextItems: [],
          },
        ],
      }),
    );
  });
  const request = vi.spyOn(ideMessenger, "request");
  const post = vi.spyOn(ideMessenger, "post");
  request.mockClear();
  post.mockClear();
  act(() => {
    window.dispatchEvent(new Event("pagehide"));
  });
  await vi.waitFor(() =>
    expect(
      request.mock.calls.filter(([type]) => type === "history/save"),
    ).toHaveLength(1),
  );

  ideMessenger.responseHandlers["history/save"] = async () => {
    throw new Error("Engine stopped; request terminated");
  };
  act(() => {
    store.dispatch(updateSessionTitle("Unload again"));
  });
  act(() => {
    window.dispatchEvent(new Event("pagehide"));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(post).not.toHaveBeenCalledWith("showToast", [
    "error",
    "This chat was not saved. Saving is tried again on the next change.",
  ]);
});

test("real autosave failure shows its cause in the toast", async () => {
  const { store, ideMessenger } = await renderWithProviders(<Chat />);
  ideMessenger.responseHandlers["history/save"] = async () => {
    throw new Error("ENOSPC: no space left on device");
  };
  const post = vi.spyOn(ideMessenger, "post");
  act(() => {
    store.dispatch(
      newSession({
        sessionId: "autosave-fail",
        title: "Fail",
        workspaceDirectory: "",
        history: [
          {
            message: { role: "user", content: "Hi" },
            contextItems: [],
          },
        ],
      }),
    );
  });
  act(() => {
    window.dispatchEvent(new Event("pagehide"));
  });
  await vi.waitFor(() =>
    expect(post).toHaveBeenCalledWith("showToast", [
      "error",
      "This chat was not saved: ENOSPC: no space left on device. Saving is tried again on the next change.",
    ]),
  );
});

test("autosave failure notice names the bounded cause", () => {
  expect(
    autosaveFailureNotice(
      "ENOSPC: no space left on device, write '/home/belal/.continue/sessions/abc.json'",
    ),
  ).toBe(
    "This chat was not saved: ENOSPC: no space left on device, write 'abc.json'. Saving is tried again on the next change.",
  );
  expect(autosaveFailureNotice("")).toBe(
    "This chat was not saved. Saving is tried again on the next change.",
  );
  expect(autosaveFailureNotice("x".repeat(300)).length).toBeLessThan(240);
});

test("shutdown autosave rejections are suppressed, real failures are not", () => {
  for (const message of [
    "Engine stopped; request terminated",
    "engine is stopping",
    "Engine restarting",
    "request cancelled",
    "messenger closed",
    "port disconnected",
  ]) {
    expect(isShutdownSaveError(message)).toBe(true);
  }
  expect(isShutdownSaveError("ENOSPC: no space left on device")).toBe(false);
  expect(isShutdownSaveError("EACCES: permission denied")).toBe(false);
});
