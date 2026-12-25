import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { pathToFileURL } from "url";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type {
  ChatMessage,
  ContextTokenBreakdown,
  IDE,
  ToolExtras,
} from "../index";
import { TransformersJsEmbeddingsProvider } from "../llm/llms/TransformersJsEmbeddingsProvider";
import { llmStreamChat } from "../llm/streamChat";
import { convertToolCallStatesToSystemCallsAndOutput } from "@continuedev/shared/tools/systemMessageTools/convertSystemTools";
import { SystemMessageToolCodeblocksFramework } from "@continuedev/shared/tools/systemMessageTools/toolCodeblocks";
import {
  forgetFactImpl,
  recallMemoryImpl,
  rememberFactImpl,
  searchSessionsImpl,
} from "../tools/implementations/memory";
import * as paths from "../util/paths";
import historyManager from "../util/history";
import {
  assembleChatContext,
  MEMORY_EMBED_TIMEOUT_MS,
  recalledMemory,
} from "./contextAssembly";
import { detectSecret, getMemoryStore, MemoryStore } from "./memoryStore";

describe("MemoryStore", () => {
  let dir: string;
  let filepath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "continue-memory-"));
    filepath = path.join(dir, "memory.json");
    vi.spyOn(paths, "getMemoryFilePath").mockReturnValue(filepath);
    vi.spyOn(
      TransformersJsEmbeddingsProvider.prototype,
      "embed",
    ).mockImplementation(async (texts) => texts.map(() => [0, 0]));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("isolates concurrent workspaces across restart, aliases and legacy review", async () => {
    const other = fs.mkdtempSync(path.join(dir, "other"));
    const link = path.join(dir, "link");
    fs.symlinkSync(other, link, "junction");
    const open = (...roots: string[]) =>
      getMemoryStore({ getWorkspaceDirs: async () => roots });
    const [a, b] = await Promise.all([
      open(dir),
      open(pathToFileURL(other).href),
    ]);
    const old = {
      id: "old",
      text: "Private project fact",
      createdAt: 1,
      updatedAt: 1,
    };
    fs.writeFileSync(filepath, JSON.stringify([old]));
    expect(a.enabled).toBe(false);
    a.capture("I prefer tabs");
    expect(a.list()).toEqual([]);
    a.setEnabled(true);
    a.capture("We use npm");
    const preference = a.add("I prefer German replies", "gui", "personal");
    expect(b.recall()).toEqual([]);
    b.setEnabled(true);
    b.capture("We use yarn");
    const restarted = await open(link);
    expect(restarted.recall().map(({ text }) => text)).toEqual([
      "We use yarn",
      preference.text,
    ]);
    expect((await open(dir)).list().map(({ text }) => text)).toEqual([
      "We use npm",
    ]);
    expect(a.list(undefined, "legacy")).toEqual([old]);
    expect(a.delete(old.id, "legacy")).toBe(true);
    expect(a.delete(preference.id, "personal")).toBe(true);
    expect(b.recall()).toHaveLength(1);
    (await open(dir, other)).setEnabled(true);
    expect((await open(link, dir)).enabled).toBe(true);
    expect((await open(dir, other)).recall()).toEqual([]);
    await expect(open()).rejects.toThrow();
  });

  test("screens credential names on capture and recall, even in an existing file", () => {
    const store = new MemoryStore(filepath);
    store.setEnabled(true);
    const secrets = [
      "My AWS_SECRET_ACCESS_KEY is DEMO_NOT_REAL",
      "My PIN is 1234",
      "My passcode is 1234",
      "My database access key is synthetic",
      "My awsSecretAccessKey is synthetic",
      "My databasePassword is DEMO_NOT_REAL",
      "My GitHubToken is DEMO_NOT_REAL",
      "My databasepassword is DEMO_NOT_REAL",
      "My githubtoken is DEMO_NOT_REAL",
    ];
    for (const text of secrets) store.capture(text);
    expect(store.list()).toEqual([]);
    fs.writeFileSync(
      filepath,
      JSON.stringify({
        enabled: true,
        facts: secrets.map((text) => ({
          id: text,
          text,
          createdAt: 1,
          updatedAt: 1,
        })),
      }),
    );
    expect(store.recall()).toEqual([]);
  });

  test("corrections preserve project facts and unrelated personal preferences", () => {
    const store = new MemoryStore(filepath);
    store.setEnabled(true);
    store.capture("We use TypeScript");
    store.capture("I prefer Python");
    store.capture("I prefer tabs for scripts");
    store.capture("I prefer Python for scripts");
    store.capture("Actually, I prefer Rust");
    expect(
      store
        .list()
        .map(({ text }) => text)
        .sort(),
    ).toEqual([
      "I prefer Python for scripts",
      "I prefer Rust",
      "I prefer tabs for scripts",
      "We use TypeScript",
    ]);
  });

  test("session recall excludes legacy and multi-root sessions with the same first root", async () => {
    const other = fs.mkdtempSync(path.join(dir, "other"));
    const list = path.join(dir, "sessions.json");
    fs.writeFileSync(list, "[]");
    vi.spyOn(paths, "getSessionsListPath").mockReturnValue(list);
    vi.spyOn(paths, "getSessionFilePath").mockImplementation((id) =>
      path.join(dir, `${id}.json`),
    );
    vi.spyOn(paths, "getSessionSearchIndexPath").mockReturnValue(
      path.join(dir, "index.json"),
    );
    const ide = { getWorkspaceDirs: async () => [dir] };
    const multi = { getWorkspaceDirs: async () => [dir, other] };
    const a = await getMemoryStore(ide);
    const ab = await getMemoryStore(multi);
    a.setEnabled(true);
    ab.setEnabled(true);
    const save = (sessionId: string, workspaceKey?: string) =>
      historyManager.save({
        sessionId,
        title: `Match ${sessionId}`,
        workspaceDirectory: dir,
        history: [],
        workspaceKey,
      });
    save("legacy");
    save("single", a.workspaceKey);
    save("multiple", ab.workspaceKey);
    const search = async (current: typeof ide) =>
      (
        await searchSessionsImpl({ query: "Match" }, {
          ide: current,
        } as ToolExtras)
      )[0].content;
    expect(await search(ide)).not.toContain("multiple");
    expect(await search(ide)).not.toContain("legacy");
    expect(await search(ide)).toContain("single");
    expect(await search(multi)).toContain("multiple");
    expect(await search(multi)).not.toContain("single");
    save("legacy", a.workspaceKey);
    save("multiple", a.workspaceKey);
    expect(await search(ide)).not.toContain("legacy");
    expect(await search(ide)).not.toContain("multiple");
  });

  test("captures only explicit composer text, corrects once and checks budget and opt-in at stream time", async () => {
    const ide = { getWorkspaceDirs: async () => [dir] } as unknown as IDE;
    const store = await getMemoryStore(ide);
    const breakdown = {
      availableTokens: 1000,
      totalTokens: 10,
    } as ContextTokenBreakdown;
    const model = {
      model: "gpt-4",
      compileChatMessages: (compiledChatMessages: ChatMessage[]) => ({
        compiledChatMessages,
        breakdown,
        contextPercentage: 0,
        didPrune: false,
      }),
    };
    const compile = (text: string, composerText?: string) =>
      assembleChatContext(
        [{ role: "user", content: text }],
        ide,
        model,
        {},
        composerText,
      );
    const send = (text: string) => compile(text, text);
    store.setEnabled(true);
    await compile("We use npm");
    await compile("We use yarn", "We use npm");
    await send("My password is unsafe");
    await send("We use abc\nI prefer tabs");
    await send("Remember https://example.org");
    await send("I prefer German?");
    await assembleChatContext(
      [
        {
          role: "user",
          content: [
            {
              type: "imageUrl",
              imageUrl: { url: "data:image/png;base64,AA==" },
            },
            { type: "text", text: "We use yarn" },
          ],
        },
      ],
      ide,
      model,
      {},
      "We use yarn",
    );
    await assembleChatContext(
      [
        { role: "user", content: "We use yarn" },
        { role: "tool", toolCallId: "search_web", content: "We use npm" },
      ],
      ide,
      model,
      {},
      "We use yarn",
    );
    expect(store.list()).toEqual([]);
    await send("We use npm.");
    const id = store.list()[0].id;
    await send("We use npm");
    await send("Actually, we use pnpm.");
    expect(store.list()).toEqual([
      expect.objectContaining({ id, text: "we use pnpm" }),
    ]);
    expect(recalledMemory(await send("How is the weather?"))).toEqual([]);
    const question = "Which package manager?";
    const { userMessage } = convertToolCallStatesToSystemCallsAndOutput(
      { role: "assistant", content: "" },
      [
        {
          toolCallId: "web",
          parsedArgs: {},
          toolCall: {
            id: "web",
            type: "function",
            function: { name: "search_web", arguments: "{}" },
          },
          status: "done",
          output: [{ name: "web", description: "result", content: "pnpm" }],
        },
      ],
      new SystemMessageToolCodeblocksFramework(),
    );
    const unrelated: ChatMessage = {
      role: "user",
      content: "How is the weather?",
    };
    expect(
      recalledMemory(
        await assembleChatContext([unrelated, userMessage], ide, model, {}),
      ),
    ).toEqual([]);
    expect(
      recalledMemory(
        await assembleChatContext(
          [unrelated, userMessage],
          ide,
          model,
          {},
          "How is the weather?",
        ),
      ),
    ).toEqual([]);
    expect(
      recalledMemory(
        await compile(
          "How is the weather?\nAttached: pnpm",
          "How is the weather?",
        ),
      ),
    ).toEqual([]);
    const once = await send(question);
    const stream = async (
      messages: ChatMessage[],
      precompiled: boolean,
      composerText?: string,
    ) => {
      const streamChat = vi.fn(async function* (_messages: ChatMessage[]) {
        yield { role: "assistant", content: "ok" };
      });
      const config = {
        selectedModelByRole: { chat: { ...model, streamChat } },
      };
      const args = [
        { loadConfig: async () => ({ config }) },
        new AbortController(),
        {
          data: {
            messages,
            composerText,
            completionOptions: {},
            messageOptions: { precompiled },
          },
        },
        ide,
      ] as unknown as Parameters<typeof llmStreamChat>;
      await llmStreamChat(...args).next();
      return streamChat.mock.calls[0][0];
    };
    expect(recalledMemory(once)).toEqual(["we use pnpm"]);
    const direct: ChatMessage[] = [{ role: "user", content: question }];
    expect(await stream(once, true, question)).toEqual(once);
    expect(await stream(direct, false, question)).toEqual(once);
    expect(await stream(once, true)).toEqual(direct);
    expect(await stream([unrelated, userMessage], false)).toEqual([
      unrelated,
      userMessage,
    ]);
    expect(
      await stream([once[0], unrelated], true, "How is the weather?"),
    ).toEqual([unrelated]);
    breakdown.availableTokens = 11;
    expect(recalledMemory(await send(question))).toEqual([]);
    store.setEnabled(false);
    breakdown.availableTokens = 1000;
    expect(await stream(once, true, question)).toEqual(direct);
    expect(await stream(direct, false, question)).toEqual(direct);
    expect(recalledMemory(await send("We use yarn"))).toEqual([]);
    expect(store.list()[0].text).toBe("we use pnpm");
  });

  test("recalls by typed text after tool calls and with attachments without capturing", async () => {
    const ide = { getWorkspaceDirs: async () => [dir] } as unknown as IDE;
    const store = await getMemoryStore(ide);
    store.setEnabled(true);
    store.add("We use pnpm");
    const model = {
      model: "gpt-4",
      compileChatMessages: (compiledChatMessages: ChatMessage[]) => ({
        compiledChatMessages,
        breakdown: {
          availableTokens: 1000,
          totalTokens: 10,
        } as ContextTokenBreakdown,
        contextPercentage: 0,
        didPrune: false,
      }),
    };
    const question = "Which package manager?";
    const assemble = (
      messages: ChatMessage[],
      recallText?: string,
      mode: "compile" | "precompiled" = "compile",
    ) =>
      assembleChatContext(
        messages,
        ide,
        model,
        {},
        undefined,
        mode,
        undefined,
        recallText,
      );
    const afterTool: ChatMessage[] = [
      { role: "user", content: question },
      { role: "tool", toolCallId: "ls", content: "package.json" },
    ];
    const attached: ChatMessage[] = [
      {
        role: "user",
        content: [
          {
            type: "imageUrl",
            imageUrl: { url: "data:image/png;base64,AA==" },
          },
          { type: "text", text: question },
        ],
      },
    ];
    for (const messages of [afterTool, attached]) {
      const compiled = await assemble(messages, question);
      expect(recalledMemory(compiled)).toEqual(["We use pnpm"]);
      expect(await assemble(compiled, question, "precompiled")).toEqual(
        compiled,
      );
    }
    expect(
      recalledMemory(
        await assemble(
          [
            { role: "user", content: "How is the weather?" },
            { role: "tool", toolCallId: "web", content: "pnpm" },
          ],
          "How is the weather?",
        ),
      ),
    ).toEqual([]);
    await assemble([{ role: "user", content: "We use yarn" }], "We use yarn");
    expect(store.list().map(({ text }) => text)).toEqual(["We use pnpm"]);
    store.setEnabled(false);
    expect(await assemble(afterTool, question)).toEqual(afterTool);
  });

  test("recalls the closest facts by meaning and falls back to words", async () => {
    const ide = { getWorkspaceDirs: async () => [dir] } as unknown as IDE;
    const store = await getMemoryStore(ide);
    store.setEnabled(true);
    const scores: Record<string, number> = {
      "Mobile depends on the legacy login module": 0.9,
      "Accounts live in the gateway": 0.6,
      "Sessions expire hourly": 0.4,
      "Passkeys arrive next year": 0.3,
      "Invoices run nightly": 0.24,
    };
    for (const text of Object.keys(scores)) store.add(text);
    store.add("Remove unused code before a release");
    const embed = vi
      .spyOn(TransformersJsEmbeddingsProvider.prototype, "embed")
      .mockImplementation(async (texts) =>
        texts.map((text) =>
          text === question ? [1, 0] : [scores[text] ?? 0, 0],
        ),
      );
    const question = "clean up the old sign-in code";
    const model = {
      model: "gpt-4",
      compileChatMessages: (compiledChatMessages: ChatMessage[]) => ({
        compiledChatMessages,
        breakdown: {
          availableTokens: 1000,
          totalTokens: 10,
        } as ContextTokenBreakdown,
        contextPercentage: 0,
        didPrune: false,
      }),
    };
    const recall = async () =>
      recalledMemory(
        await assembleChatContext(
          [{ role: "user", content: question }],
          ide,
          model,
          {},
          question,
        ),
      ).sort();
    const byWord = "Remove unused code before a release";
    const byMeaning = [
      "Accounts live in the gateway",
      "Mobile depends on the legacy login module",
      byWord,
      "Sessions expire hourly",
    ];
    expect(await recall()).toEqual(byMeaning);
    expect(await recall()).toEqual(byMeaning);
    expect(embed.mock.calls.at(-1)![0]).toEqual([question]);

    embed.mockRejectedValue(new Error("model missing"));
    expect(await recall()).toEqual([byWord]);

    vi.useFakeTimers();
    try {
      embed.mockReturnValue(new Promise(() => {}));
      const slow = recall();
      await vi.advanceTimersByTimeAsync(MEMORY_EMBED_TIMEOUT_MS);
      expect(await slow).toEqual([byWord]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("blocks writes, recall and tool access while off", async () => {
    const ide = { getWorkspaceDirs: async () => [dir] };
    const extras = { ide } as ToolExtras;
    const store = await getMemoryStore(ide);
    store.setEnabled(true);
    await rememberFactImpl({ fact: "We use yarn" }, extras);
    const [{ id }] = store.list();
    expect((await recallMemoryImpl({}, extras))[0].content).toContain("yarn");
    store.setEnabled(false);
    await expect(
      rememberFactImpl({ fact: "We use npm" }, extras),
    ).rejects.toThrow(/off/);
    await expect(forgetFactImpl({ id }, extras)).rejects.toThrow(/off/);
    await expect(searchSessionsImpl({ query: "yarn" }, extras)).rejects.toThrow(
      /off/,
    );
    expect((await recallMemoryImpl({}, extras))[0].content).not.toContain(
      "yarn",
    );
    expect(() => store.update(id, "Changed")).toThrow(/off/);
    expect(store.list()).toHaveLength(1);
  });

  test("fact persists across store instances (restart) and is deletable", () => {
    const store = new MemoryStore(filepath);
    store.setEnabled(true);
    const fact = store.add("User prefers German explanations", "gui");

    // Simulate restart: a fresh instance reading the same file.
    const reopened = new MemoryStore(filepath);
    expect(reopened.list().map((f) => f.text)).toEqual([
      "User prefers German explanations",
    ]);

    expect(reopened.delete(fact.id)).toBe(true);
    expect(new MemoryStore(filepath).list()).toEqual([]);
    expect(reopened.delete(fact.id)).toBe(false);
  });

  test("update and query filtering", () => {
    const store = new MemoryStore(filepath);
    store.setEnabled(true);
    const fact = store.add("Alienware has 8 GB VRAM");
    store.add("ai-pc has an RTX 4000 Ada");
    store.update(fact.id, "Alienware GPU has 8 GB VRAM");
    expect(store.list("alienware vram")).toHaveLength(1);
    expect(store.list("rtx")).toHaveLength(1);
    expect(store.list("nonexistent")).toEqual([]);
  });

  test("duplicate facts are not stored twice", () => {
    const store = new MemoryStore(filepath);
    store.setEnabled(true);
    const first = store.add("Prefers tabs");
    const second = store.add("prefers tabs");
    expect(second.id).toBe(first.id);
    expect(store.list()).toHaveLength(1);
  });

  test("secrets are refused and never written", () => {
    const store = new MemoryStore(filepath);
    for (const secret of [
      "my api_key = abc123supersecret",
      "token is sk-1234567890abcdefghij",
      "password: hunter2hunter2",
      "-----BEGIN PRIVATE KEY-----",
      "Authorization: Bearer abcdefghijklmnop1234",
      "google key AIza" + "A".repeat(35),
      "gitlab glpat-" + "a".repeat(20),
      "db postgres://user:hunter2pass@host/db",
      "client_secret: abc123supersecret",
    ]) {
      expect(() => store.add(secret)).toThrow(/Refusing to store/);
    }
    expect(store.list()).toEqual([]);
    expect(fs.existsSync(filepath)).toBe(false);
    expect(detectSecret("User likes dark mode")).toBeNull();
  });

  test("corrupt file is moved aside, not silently destroyed", () => {
    fs.writeFileSync(filepath, "{not json");
    const store = new MemoryStore(filepath);
    expect(store.list()).toEqual([]);
    const backups = fs
      .readdirSync(dir)
      .filter((name) => name.includes(".corrupt-"));
    expect(backups).toHaveLength(1);
    // Store still works afterwards.
    store.setEnabled(true);
    store.add("Recovered fact");
    expect(store.list()).toHaveLength(1);
  });
});
