import { describe, expect, it } from "vitest";
import { applyCodeBlock } from "./applyCodeBlock";

async function collect(gen: AsyncGenerator<{ type: string; line: string }>) {
  const out = [];
  for await (const d of gen) out.push(d);
  return out;
}
describe("applyCodeBlock capability fallback", () => {
  it("unsupported SSH model falls back to full replacement, no throw", async () => {
    const llm = {
      model: "mistral-5-nano:latest",
      providerName: "ollama",
    } as any;
    const { diffLinesGenerator } = await applyCodeBlock(
      "hello\n",
      "banana",
      "hello.txt",
      llm,
      new AbortController(),
    );
    const lines = await collect(diffLinesGenerator as any);
    expect(lines).toContainEqual({ type: "new", line: "banana" });
  });
  it("unknown model also falls back", async () => {
    const llm = { model: "unknown-model", providerName: "ollama" } as any;
    const { diffLinesGenerator } = await applyCodeBlock(
      "a",
      "b",
      "x.txt",
      llm,
      new AbortController(),
    );
    expect(await collect(diffLinesGenerator as any)).toContainEqual({
      type: "new",
      line: "b",
    });
  });
});
