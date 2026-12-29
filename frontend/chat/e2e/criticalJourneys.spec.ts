import { expect, test } from "@playwright/test";

const mockModel = {
  model: "mock",
  provider: "mock",
  title: "E2E Mock Model",
  underlyingProviderName: "mock",
  capabilities: { tools: true },
};

const planTools = [
  ["create_plan", "allowedWithoutPermission"],
  ["update_plan", "allowedWithoutPermission"],
  ["run_terminal_command", "allowedWithPermission"],
].map(([name, defaultToolPolicy]) => ({
  type: "function",
  displayTitle: name,
  readonly: name !== "run_terminal_command",
  group: "Built-In",
  defaultToolPolicy,
  function: { name, description: name, parameters: { type: "object" } },
}));

const mockHost = { model: mockModel, tools: planTools };

test.beforeEach(async ({ page }) => {
  await page.addInitScript(({ model, tools }) => {
    const storageKey = "__continueE2EHostState";
    const hostState = JSON.parse(
      window.localStorage.getItem(storageKey) ?? "{}",
    );
    hostState.messages ??= [];

    const persistHostState = () => {
      window.localStorage.setItem(storageKey, JSON.stringify(hostState));
    };
    const send = (messageId: string, data: unknown) => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { messageId, data },
          origin: window.location.origin,
        }),
      );
    };

    const roles = [
      "chat",
      "apply",
      "edit",
      "summarize",
      "autocomplete",
      "rerank",
      "embed",
    ];
    const config = {
      slashCommands: [],
      tools,
      mcpServerStatuses: [],
      modelsByRole: Object.fromEntries(
        roles.map((role) => [role, role === "chat" ? [model] : []]),
      ),
      selectedModelByRole: Object.fromEntries(
        roles.map((role) => [role, role === "chat" ? model : null]),
      ),
      rules: [],
      experimental: {},
      ui: {},
    };

    window.fullColorTheme = {
      rules: [{ token: "comment", foreground: "#6A9955" }],
    };

    (window as any).vscode = {
      postMessage(message: {
        messageType: string;
        messageId?: string;
        data?: any;
      }) {
        hostState.messages.push({
          messageType: message.messageType,
          messageId: message.messageId,
          data: message.data,
        });

        if (message.messageType === "history/save") {
          hostState.savedSession = message.data;
          persistHostState();
        }

        if (message.messageType === "llm/streamChat") {
          const chunks = (window as any).__continueE2EReply?.(message.data) ?? [
            { role: "assistant", content: "E2E assistant response" },
          ];
          window.setTimeout(
            () =>
              // Each streamed chunk is one ChatMessage; the messenger
              // collects chunk contents into the yielded array.
              chunks.forEach((content: unknown) =>
                send(message.messageId!, { done: false, content }),
              ),
            25,
          );
          window.setTimeout(
            () =>
              send(message.messageId!, {
                done: true,
                content: undefined,
              }),
            50,
          );
          persistHostState();
          return this;
        }

        if (!message.messageId) {
          persistHostState();
          return this;
        }

        let content: unknown;
        switch (message.messageType) {
          case "config/getSerializedProfileInfo":
            content = {
              profileId: "local",
              profiles: [{ id: "local", title: "Local" }],
              result: {
                config,
                errors: [],
                configLoadInterrupted: false,
              },
            };
            break;
          case "history/loadChunk": {
            const session = hostState.savedSession ?? {
              sessionId: message.data.id,
              title: "E2E Session",
              workspaceDirectory: "",
              history: [],
            };
            const serialized = JSON.stringify(session);
            const chunkChars = 1_000_000;
            content = {
              index: message.data.index,
              count: Math.max(1, Math.ceil(serialized.length / chunkChars)),
              data: serialized.slice(
                message.data.index * chunkChars,
                (message.data.index + 1) * chunkChars,
              ),
              total: serialized.length,
            };
            break;
          }
          case "getWorkspaceDirs":
            content = ["/workspace"];
            break;
            content = [];
            break;
          case "history/list":
            content = [];
            break;
          case "context/getSymbolsForFiles":
            content = {};
            break;
          case "llm/compileChat":
            content = {
              compiledChatMessages: message.data.messages,
              didPrune: false,
              contextPercentage: 0.1,
            };
            break;
          case "tools/evaluatePolicy":
            content = {
              policy: message.data.basePolicy,
              displayValue: undefined,
            };
            break;
          case "tools/call":
            content = (window as any).__continueE2EToolCall(message.data);
            break;
          case "plan/snapshot":
            content = {
              snapshot: "a".repeat(40),
              diff: message.data.since ? "-expect(total).toBe(3)" : "",
            };
            break;
          case "tools/preprocessArgs":
            content = { preprocessedArgs: undefined };
            break;
          case "history/save":
            content = undefined;
            break;
          default:
            content = undefined;
        }

        window.setTimeout(
          () =>
            send(message.messageId!, {
              status: "success",
              content,
              done: true,
            }),
          0,
        );
        persistHostState();
        return this;
      },
    };
    (window as any).__continueE2EHostState = hostState;
  }, mockHost);

  await page.goto("/");
  await expect(page.getByTestId("chat-main")).toBeVisible();
  await expect(
    page.getByTestId("continue-input-box-main-editor-input"),
  ).toBeVisible();
});

test("streams a conversation and restores it after a webview reload", async ({
  page,
}) => {
  const editor = page
    .getByTestId("continue-input-box-main-editor-input")
    .locator('[contenteditable="true"]')
    .first();

  await editor.fill("Explain why regression tests matter.");
  await page.getByTestId("submit-input-button").click();

  await expect(page.getByText("E2E assistant response")).toBeVisible({
    timeout: 30_000,
  });
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as any).__continueE2EHostState.messages.some(
          (message: { messageType: string }) =>
            message.messageType === "llm/streamChat",
        ),
      ),
    )
    .toBe(true);
  await expect
    .poll(
      () =>
        page.evaluate(() =>
          Boolean((window as any).__continueE2EHostState.savedSession),
        ),
      { timeout: 10_000 },
    )
    .toBe(true);

  await page.reload();

  await expect(page.getByText("E2E assistant response")).toBeVisible({
    timeout: 30_000,
  });
  await expect
    .poll(() =>
      page.evaluate(() => {
        const state = (window as any).__continueE2EHostState;
        return state.messages.some(
          (message: { messageType: string; data?: { id?: string } }) =>
            message.messageType === "history/loadChunk" &&
            message.data?.id === state.savedSession?.sessionId,
        );
      }),
    )
    .toBe(true);
});

test("opens model settings through the host navigation contract", async ({
  page,
}) => {
  await page.evaluate(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          messageType: "navigateTo",
          messageId: "e2e-navigation",
          data: { path: "/config?tab=models" },
        },
      }),
    );
  });

  await expect(
    page.getByRole("heading", { name: "Models", exact: true }),
  ).toBeVisible();
});

test("plans, repairs a failed check and waits for review of a changed test", async ({
  page,
}) => {
  await page.evaluate(() => {
    const call = (name: string, args: unknown) => ({
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: crypto.randomUUID(),
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    });
    const say = (content: string) => ({ role: "assistant", content });
    const complete = (messages: unknown) =>
      call("update_plan", {
        task_updates: [
          {
            task_id: JSON.stringify(messages).match(/task_id: ([\w-]+)/)![1],
            status: "completed",
          },
        ],
      });
    const turns = [
      () => [
        call("create_plan", {
          title: "Fix the total",
          objective: "Correct totals",
          summary: "Fix the sum",
          tasks: [
            {
              title: "Fix sum",
              description: "Correct the sum",
              check: { command: "npm test" },
            },
          ],
        }),
      ],
      () => [say("The plan is ready.")],
      (messages: unknown) => [say("All tests pass."), complete(messages)],
      (messages: unknown) => [say("Repaired it."), complete(messages)],
      () => [say("Final report: the task waits for your review.")],
    ];
    const exitCodes = [1, 0];
    (window as any).__continueE2EReply = ({ messages }: any) =>
      turns.shift()!(messages);
    (window as any).__continueE2EToolCall = () => ({
      contextItems: [
        {
          name: "Terminal",
          description: "",
          content: "Expected 3",
          exitCode: exitCodes.shift(),
        },
      ],
    });
  });

  await page.getByTestId("mode-select-button").first().click();
  await page.getByRole("option", { name: /^Plan mode/ }).click();
  await page
    .getByTestId("continue-input-box-main-editor-input")
    .locator('[contenteditable="true"]')
    .first()
    .fill("Fix the wrong total.");
  await page.getByTestId("submit-input-button").click();

  await expect(page.getByText("The plan is ready.")).toBeVisible();
  // Compact strip only: no big panel, edit form, or file path in chat.
  await expect(page.getByText("Plan 0 of 1 done")).toBeVisible();
  await expect(
    page.getByTestId("plan-panel").getByText("Fix sum"),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit plan" })).toHaveCount(0);
  await page.getByTestId("start-plan-implementation").click();

  const approve = page.getByTestId(/^accept-tool-call-button-/);
  await expect(approve).toBeVisible();
  // One continuous chat: planning activity stays visible as
  // display-only history while the task runs in a fresh session.
  await expect(page.getByText("The plan is ready.")).toBeVisible();
  await approve.click();
  await expect(page.getByText("Plan 0 of 1 done")).toBeVisible();

  await expect(page.getByText("Repaired it.")).toBeVisible();
  await approve.click();
  await expect(
    page.getByText("passed, but its check was changed"),
  ).toBeVisible();
  await expect(page.getByText(/^Final report/)).toBeVisible();
  await expect(page.getByText("Plan 0 of 1 done")).toBeVisible();
  await expect(
    page.getByTestId("plan-panel").getByText("Fix sum"),
  ).toBeVisible();

  await page.getByText("Changes to the check").click();
  await expect(page.getByText("-expect(total).toBe(3)")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("review.png") });
  await page
    .getByRole("button", { name: "Accept and complete task 1" })
    .click();
  await expect(page.getByText("Plan 1 of 1 done")).toBeVisible();
});
