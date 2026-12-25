import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { ChatMessage, ILLM, ToolExtras } from "../index";
import { searchSessionsImpl } from "../tools/implementations/memory";
import historyManager from "../util/history";
import * as paths from "../util/paths";
import {
  learnFromSessions,
  MAX_SESSIONS_PER_RUN,
  MAX_SUGGESTED_FACTS,
  parseLearned,
} from "./learnFromSessions";
import {
  forgetSessionMemory,
  getMemoryStore,
  type MemoryStore,
} from "./memoryStore";

describe("learnFromSessions", () => {
  let dir: string;
  let store: MemoryStore;
  const prompts: string[] = [];
  const ide = { getWorkspaceDirs: async () => [dir] };

  const modelReplying = (reply: () => string | Promise<string>) => {
    const chat = vi.fn(async (messages: ChatMessage[]) => {
      prompts.push(messages.at(-1)!.content as string);
      return { role: "assistant", content: await reply() };
    });
    return { chat, model: { contextLength: 8_000, chat } as unknown as ILLM };
  };
  const learned = (summary: string, ...facts: [string, number?][]) =>
    JSON.stringify({
      summary,
      facts: facts.map(([text, replaces = 0]) => ({ text, replaces })),
    });
  const save = (
    sessionId: string,
    messages: ChatMessage[] = [
      { role: "user", content: `question ${sessionId}` },
      { role: "assistant", content: "answer" },
    ],
    workspaceKey = store.workspaceKey,
  ) =>
    historyManager.save({
      sessionId,
      title: `Chat ${sessionId}`,
      workspaceDirectory: dir,
      workspaceKey,
      history: messages.map((message) => ({ message, contextItems: [] })),
    });

  beforeEach(async () => {
    prompts.length = 0;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "continue-learn-"));
    fs.writeFileSync(path.join(dir, "sessions.json"), "[]");
    vi.spyOn(paths, "getMemoryFilePath").mockReturnValue(
      path.join(dir, "memory.json"),
    );
    vi.spyOn(paths, "getSessionsListPath").mockReturnValue(
      path.join(dir, "sessions.json"),
    );
    vi.spyOn(paths, "getSessionFilePath").mockImplementation((id) =>
      path.join(dir, `${id}.json`),
    );
    vi.spyOn(paths, "getSessionSearchIndexPath").mockReturnValue(
      path.join(dir, "index.json"),
    );
    store = await getMemoryStore(ide);
    store.setEnabled(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("suggests facts once and recalls them only after approval", async () => {
    const old = store.add("We use npm");
    save("a", [
      { role: "user", content: "Switch to pnpm\nMy password is hunter2" },
      { role: "tool", toolCallId: "web", content: "RAW TOOL OUTPUT" },
      {
        role: "assistant",
        content:
          "Switched\n-----BEGIN PRIVATE KEY-----\nKEYBODY\n-----END PRIVATE KEY-----\nAll good",
      },
    ]);
    const { chat, model } = modelReplying(() =>
      learned("Switched to pnpm.", ["We use pnpm", 1], ["We ship on Fridays"]),
    );
    await learnFromSessions(store, model);
    await learnFromSessions(store, model);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(prompts[0]).toContain("1. We use npm");
    expect(prompts[0]).toContain("user: Switch to pnpm");
    expect(prompts[0]).toContain("All good");
    expect(prompts[0]).not.toMatch(/hunter2|KEYBODY|RAW TOOL OUTPUT/);

    const [replacement, friday] = store.suggestions();
    expect(replacement).toMatchObject({
      text: "We use pnpm",
      sessionId: "a",
      sessionTitle: "Chat a",
      replaces: { id: old.id, text: "We use npm" },
    });
    expect(store.recall().map(({ text }) => text)).toEqual(["We use npm"]);

    store.keepSuggestion(replacement.id);
    store.keepSuggestion(friday.id, "We ship on Mondays");
    expect(store.suggestions()).toEqual([]);
    expect(store.list()).toHaveLength(2);
    expect(store.list()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: old.id,
          text: "We use pnpm",
          sessionId: "a",
        }),
        expect.objectContaining({
          text: "We ship on Mondays",
          source: "session",
        }),
      ]),
    );
  });

  test("a continued chat is learned again without repeating a dismissed fact", async () => {
    save("a");
    const { chat, model } = modelReplying(() =>
      learned("Work.", ["We ship on Fridays"]),
    );
    await learnFromSessions(store, model);
    const [found] = await searchSessionsImpl({ query: "question" }, {
      ide,
    } as ToolExtras);
    expect(found.content).toContain("Work. ");
    store.dismissSuggestion(store.suggestions()[0].id);
    save("a", [
      { role: "user", content: "one" },
      { role: "assistant", content: "two" },
      { role: "user", content: "three" },
      { role: "assistant", content: "four" },
    ]);
    await learnFromSessions(store, model);
    expect(chat).toHaveBeenCalledTimes(2);
    expect(store.suggestions()).toEqual([]);
  });

  test("skips other workspaces, chats from before opt-in and work beyond the limit", async () => {
    store.setEnabled(false);
    save("private");
    const metadata = JSON.parse(
      fs.readFileSync(path.join(dir, "sessions.json"), "utf8"),
    );
    metadata[0].dateCreated = String(Date.now() - 1_000);
    fs.writeFileSync(path.join(dir, "sessions.json"), JSON.stringify(metadata));
    const { chat, model } = modelReplying(() => learned("Work."));
    await learnFromSessions(store, model);
    store.setEnabled(true);
    save("foreign", undefined, "f".repeat(64));
    await learnFromSessions(store, model);
    expect(chat).not.toHaveBeenCalled();

    for (let i = 0; i <= MAX_SESSIONS_PER_RUN; i++) save(`s${i}`);
    await Promise.all([
      learnFromSessions(store, model),
      learnFromSessions(store, model),
    ]);
    expect(chat).toHaveBeenCalledTimes(MAX_SESSIONS_PER_RUN);
  });

  test("a failed model call is retried, unusable output is not", async () => {
    save("a");
    const failing = modelReplying(() => Promise.reject(new Error("offline")));
    await expect(learnFromSessions(store, failing.model)).rejects.toThrow(
      "offline",
    );
    const chatty = modelReplying(() => "Sorry, I cannot do that.");
    await learnFromSessions(store, chatty.model);
    await learnFromSessions(store, chatty.model);
    expect(chatty.chat).toHaveBeenCalledTimes(1);
    expect(store.suggestions()).toEqual([]);
  });

  test("deleting a chat or turning memory off leaves nothing behind", async () => {
    save("a");
    save("b");
    const { model } = modelReplying(() =>
      learned("Secret project.", [`Fact ${prompts.length}`]),
    );
    await learnFromSessions(store, model);
    expect(store.suggestions()).toHaveLength(2);
    const { text } = store.keepSuggestion(
      store.suggestions().find(({ sessionId }) => sessionId === "a")!.id,
    );
    expect(store.list()[0].sessionId).toBe("a");
    historyManager.delete("a");
    forgetSessionMemory("a");
    expect(store.list()).toMatchObject([{ text }]);
    expect(store.list()[0].sessionId).toBeUndefined();
    expect(store.suggestions().map(({ sessionId }) => sessionId)).toEqual([
      "b",
    ]);
    expect(store.sessionSummary("a")).toBeUndefined();
    forgetSessionMemory();
    expect(store.suggestions()).toEqual([]);

    save("c");
    const deletedMeanwhile = modelReplying(() => {
      historyManager.delete("c");
      historyManager.delete("b");
      return learned("Late.", ["Late fact"]);
    });
    await learnFromSessions(store, deletedMeanwhile.model);
    save("d");
    const disabledMeanwhile = modelReplying(() => {
      store.setEnabled(false);
      return learned("Late.", ["Late fact"]);
    });
    await learnFromSessions(store, disabledMeanwhile.model);
    expect(store.suggestions()).toEqual([]);
  });

  test("parses fenced output, and drops secrets, long facts and extras", () => {
    const known = [{ id: "k", text: "We use npm" }];
    const output = `\`\`\`json\n${learned(
      "Done.",
      ["We use\npnpm", 1],
      ["api_key = abc123supersecret"],
      ["x".repeat(301)],
      ["Unknown target", 9],
      ...Array.from({ length: 9 }, (_, i): [string] => [`Fact ${i}`]),
    )}\n\`\`\``;
    const { summary, facts } = parseLearned(output, known);
    expect(summary).toBe("Done.");
    expect(facts).toHaveLength(MAX_SUGGESTED_FACTS);
    expect(facts[0]).toEqual({ text: "We use pnpm", replacesId: "k" });
    expect(facts[1]).toEqual({ text: "Unknown target", replacesId: undefined });
    for (const bad of ["", "[]", "{}", '{"facts": "none"}', "{broken"])
      expect(parseLearned(bad, known)).toEqual({ summary: "", facts: [] });
  });
});
