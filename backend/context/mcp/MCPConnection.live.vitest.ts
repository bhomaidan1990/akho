import { expect, it } from "vitest";

import MCPConnection from "./MCPConnection";

it("connects to the filesystem MCP server and lists its tools", async () => {
  const conn = new MCPConnection({
    id: "filesystem",
    name: "Filesystem",
    type: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
  });

  try {
    await conn.connectClient(false, new AbortController().signal);
    expect(conn.status).toBe("connected");
    expect(conn.tools.map(({ name }) => name)).toContain("list_directory");
  } finally {
    await conn.disconnect();
  }
}, 60_000);
