import { compactConversation } from "./conversationCompaction.js";

function fakeHistoryManager(history: any[]) {
  let saved: any;
  return {
    load: () => ({ sessionId: "s1", history, title: "t" }),
    save: (session: any) => {
      saved = session;
    },
    get saved() {
      return saved;
    },
  } as any;
}

const history = [
  {
    message: { role: "user", content: "codeword BANANA-7741" },
    contextItems: [],
  },
  { message: { role: "assistant", content: "noted" }, contextItems: [] },
];

describe("compactConversation", () => {
  it("persists reversible summary, originals untouched", async () => {
    const hm = fakeHistoryManager(structuredClone(history));
    const model = {
      chat: async () => ({ content: "Summary: BANANA-7741" }),
    } as any;
    const summary = await compactConversation({
      sessionId: "s1",
      index: 1,
      historyManager: hm,
      currentModel: model,
      trigger: "slash",
    });
    expect(summary).toContain("BANANA-7741");
    expect(hm.saved.history).toHaveLength(2);
    expect(hm.saved.history[0].message.content).toContain("BANANA-7741");
    expect(hm.saved.history[1].conversationSummary).toContain("BANANA-7741");
    expect(hm.saved.history[1].compaction).toMatchObject({
      trigger: "slash",
      coveredMessageCount: 2,
    });
  });

  it("rejects empty summary and does not save", async () => {
    const hm = fakeHistoryManager(structuredClone(history));
    const model = { chat: async () => ({ content: "   " }) } as any;
    await expect(
      compactConversation({
        sessionId: "s1",
        index: 1,
        historyManager: hm,
        currentModel: model,
      }),
    ).rejects.toThrow("empty summary");
    expect(hm.saved).toBeUndefined();
  });

  it("clamps a stale index past the persisted history instead of throwing", async () => {
    const hm = fakeHistoryManager(structuredClone(history));
    const model = {
      chat: async () => ({ content: "Summary: BANANA-7741" }),
    } as any;
    const summary = await compactConversation({
      sessionId: "s1",
      index: 450,
      historyManager: hm,
      currentModel: model,
    });
    expect(summary).toContain("BANANA-7741");
    expect(hm.saved.history[1].conversationSummary).toContain("BANANA-7741");
    expect(hm.saved.history[1].compaction.coveredMessageCount).toBe(2);
  });

  it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid compaction index %s without saving",
    async (index) => {
      const hm = fakeHistoryManager(structuredClone(history));
      const chat = jest.fn(async () => ({ content: "summary" }));
      await expect(
        compactConversation({
          sessionId: "s1",
          index,
          historyManager: hm,
          currentModel: { chat } as any,
        }),
      ).rejects.toThrow(/Invalid compaction index/);
      expect(chat).not.toHaveBeenCalled();
      expect(hm.saved).toBeUndefined();
    },
  );

  it("rejects compaction of an empty history", async () => {
    const hm = fakeHistoryManager([]);
    const model = { chat: async () => ({ content: "x" }) } as any;
    await expect(
      compactConversation({
        sessionId: "s1",
        index: 0,
        historyManager: hm,
        currentModel: model,
      }),
    ).rejects.toThrow("empty");
  });
});
