import { expect, it, vi } from "vitest";
import { callBuiltInTool } from "../../../tools/callTool";
import BaseRetrievalPipeline from "./BaseRetrievalPipeline";

vi.mock("../../../tools/callTool", () => ({
  callBuiltInTool: vi.fn(async () => []),
}));
vi.mock("../../../util/pathResolver", () => ({
  resolveInputPath: async (_: unknown, path: string) => ({
    isWithinWorkspace: !path.startsWith("/"),
  }),
}));

it("runs a bounded number of valid, workspace-only tool calls", async () => {
  const read = (filepath: unknown) => ({
    name: "read_file",
    args: { filepath },
  });
  const tools = [
    { name: "run_terminal_command", args: { command: "id" } },
    read("/etc/passwd"),
    read(7),
    null,
    ...Array.from({ length: 8 }, (_, index) => read(`src/${index}.ts`)),
  ];
  const pipeline = Object.assign(
    Object.create(BaseRetrievalPipeline.prototype),
    {
      options: {
        llm: {
          chat: async () => ({ content: JSON.stringify({ tools }) }),
        },
      },
    },
  );

  await pipeline.retrieveWithTools("question");

  expect(
    vi.mocked(callBuiltInTool).mock.calls.map(([, args]) => args.filepath),
  ).toEqual(["src/0.ts"]);
});

it("dedupes identical tool calls and duplicate chunks without console noise", async () => {
  vi.mocked(callBuiltInTool).mockClear();
  vi.mocked(callBuiltInTool).mockImplementation(async (_name, args: any) => [
    {
      name: args.filepath,
      content: `content of ${args.filepath}`,
      uri: { type: "file", value: `file:///${args.filepath}` },
    } as any,
    {
      name: args.filepath,
      content: `content of ${args.filepath}`,
      uri: { type: "file", value: `file:///${args.filepath}` },
    } as any,
  ]);
  const read = (filepath: string) => ({
    name: "read_file",
    args: { filepath },
  });
  const tools = [
    read("src/a.ts"),
    read("src/a.ts"),
    read("src/a.ts"),
    read("src/b.ts"),
  ];
  const pipeline = Object.assign(
    Object.create(BaseRetrievalPipeline.prototype),
    {
      options: {
        llm: {
          chat: async () => ({ content: JSON.stringify({ tools }) }),
        },
      },
    },
  );
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const chunks = await pipeline.retrieveWithTools("question");
    expect(vi.mocked(callBuiltInTool)).toHaveBeenCalledTimes(2);
    expect(chunks.map((chunk: any) => chunk.content)).toEqual([
      "content of src/a.ts",
      "content of src/b.ts",
    ]);
    expect(log).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});
