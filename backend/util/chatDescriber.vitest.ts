import { describe, expect, it, vi } from "vitest";
import { ChatDescriber } from "./chatDescriber";

describe("ChatDescriber.describe", () => {
  it("budgets 256 tokens so thinking models can still emit a title", async () => {
    const chat = vi
      .fn()
      .mockResolvedValue({ role: "assistant", content: '"Hello World"' });
    const options: any = {};
    const title = await ChatDescriber.describe(
      { chat } as any,
      options,
      "hello there",
    );
    expect(ChatDescriber.maxTokens).toBe(256);
    expect(options.maxTokens).toBe(256);
    expect(title).toEqual({ title: "Hello World" });
  });

  it("returns the title failure so the GUI can show a calm notice, logging once", async () => {
    (ChatDescriber as any).loggedTitleFailure = false;
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const chat = vi.fn().mockRejectedValue(new Error("auth failed"));
    await expect(
      ChatDescriber.describe({ chat } as any, {} as any, "hi"),
    ).resolves.toEqual({ error: "auth failed" });
    await expect(
      ChatDescriber.describe({ chat } as any, {} as any, "hi again"),
    ).resolves.toEqual({ error: "auth failed" });
    expect(debug).toHaveBeenCalledTimes(1);
    debug.mockRestore();
  });
});
