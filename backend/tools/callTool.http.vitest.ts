import { expect, it, vi } from "vitest";
import { callTool } from "./callTool";

async function run(response: Response) {
  const fetch = vi.fn(async () => response);
  return callTool(
    { uri: "http://localhost:9000/tool", function: { name: "custom" } } as any,
    {
      id: "1",
      type: "function",
      function: { name: "custom", arguments: "{}" },
    },
    { fetch, config: {} } as any,
  );
}

it("returns the items of a config-defined HTTP tool", async () => {
  const output = [{ name: "a", description: "b", content: "c" }];
  const result = await run(Response.json({ output }));
  expect(result.contextItems[0]).toMatchObject({ content: "c" });
});

it("keeps the status of an HTTP tool error that is not JSON", async () => {
  const result = await run(new Response("upstream down", { status: 503 }));
  expect(result.errorMessage).toMatch(/HTTP 503.*upstream down/);
});

it.each([{}, { output: "text" }, { output: [{ name: "no content" }] }])(
  "rejects a malformed HTTP tool reply %j",
  async (data) => {
    const result = await run(Response.json(data));
    expect(result.errorMessage).toMatch(/must return/);
  },
);
