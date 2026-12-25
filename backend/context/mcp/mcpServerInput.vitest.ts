import { describe, expect, it } from "vitest";
import {
  classifyMcpServerOrigin,
  MASKED_MCP_VALUE,
  maskMcpHeaders,
  maskMcpRecord,
  maskMcpUrl,
  maskMcpValue,
  mcpServerFileSlug,
  mcpServerInputToJsonConfig,
  normalizeMcpServerInput,
  parseKeyValueLines,
  parseMcpServerJsonPaste,
  unmaskMcpRecord,
  unmaskMcpUrl,
  unmaskMcpValue,
} from "@continuedev/shared/context/mcp/mcpServerInput";

describe("normalizeMcpServerInput", () => {
  it("accepts a stdio server and normalizes ${VAR} env refs to secret refs", () => {
    const input = normalizeMcpServerInput({
      name: " echo ",
      command: "node",
      args: ["server.mjs"],
      env: { TOKEN: "${MY_TOKEN}", PLAIN: "x" },
    });
    expect(input.name).toBe("echo");
    expect(input.type).toBe("stdio");
    expect(input.env).toEqual({
      TOKEN: "${{ secrets.MY_TOKEN }}",
      PLAIN: "x",
    });
  });

  it("keeps ${{ secrets.X }} env refs untouched", () => {
    const input = normalizeMcpServerInput({
      name: "echo",
      command: "node",
      env: { TOKEN: "${{ secrets.MY_TOKEN }}" },
    });
    expect(input.env?.TOKEN).toBe("${{ secrets.MY_TOKEN }}");
  });

  it("accepts http and sse servers with header secret refs", () => {
    const input = normalizeMcpServerInput({
      name: "remote",
      type: "sse",
      url: "https://example.com/sse",
      headers: { Authorization: "Bearer ${{ secrets.API_KEY }}" },
    });
    expect(input.type).toBe("sse");
    expect(input.headers?.Authorization).toContain("secrets.API_KEY");
  });

  it("rejects missing command/url, both, bad urls and path names", () => {
    expect(() => normalizeMcpServerInput({ name: "x" })).toThrow(
      /command.*or a URL/,
    );
    expect(() =>
      normalizeMcpServerInput({
        name: "x",
        command: "node",
        url: "https://example.com",
      }),
    ).toThrow(/both a command and a URL/);
    expect(() =>
      normalizeMcpServerInput({ name: "x", url: "not a url" }),
    ).toThrow(/invalid URL/);
    expect(() =>
      normalizeMcpServerInput({ name: "../evil", command: "node" }),
    ).toThrow(/path separators/);
    expect(() => normalizeMcpServerInput({ name: " ", command: "n" })).toThrow(
      /name is required/,
    );
  });
});

describe("mcpServerInputToJsonConfig", () => {
  it("stores env secret refs in Claude-style ${VAR} form for the loader", () => {
    const json = mcpServerInputToJsonConfig({
      name: "echo",
      command: "node",
      args: ["s.mjs"],
      cwd: "/tmp/work",
      env: { TOKEN: "${{ secrets.MY_TOKEN }}" },
    });
    expect(json).toEqual({
      type: "stdio",
      command: "node",
      args: ["s.mjs"],
      cwd: "/tmp/work",
      env: { TOKEN: "${MY_TOKEN}" },
    });
  });

  it("maps streamable-http to the JSON http type and keeps header refs", () => {
    const json = mcpServerInputToJsonConfig({
      name: "remote",
      url: "https://example.com/mcp",
      headers: { Authorization: "Bearer ${{ secrets.API_KEY }}" },
    });
    expect(json.type).toBe("http");
    expect(json.headers).toEqual({
      Authorization: "Bearer ${{ secrets.API_KEY }}",
    });
  });
});

describe("parseMcpServerJsonPaste", () => {
  it("parses an mcpServers record", () => {
    const servers = parseMcpServerJsonPaste(
      JSON.stringify({
        mcpServers: {
          echo: { command: "node", args: ["echo.mjs"] },
          remote: { type: "http", url: "https://example.com/mcp" },
        },
      }),
    );
    expect(servers.map((s) => s.name)).toEqual(["echo", "remote"]);
    expect(servers[1].type).toBe("streamable-http");
  });

  it("parses a single server with a fallback name", () => {
    const servers = parseMcpServerJsonPaste(
      '{"command":"node","args":["echo.mjs"]}',
      "echo",
    );
    expect(servers).toHaveLength(1);
    expect(servers[0].name).toBe("echo");
  });

  it("rejects invalid JSON, unnamed single servers and projects format", () => {
    expect(() => parseMcpServerJsonPaste("{nope")).toThrow(/Invalid JSON/);
    expect(() => parseMcpServerJsonPaste('{"command":"node"}')).toThrow(
      /needs a name/,
    );
    expect(() =>
      parseMcpServerJsonPaste('{"projects":{"/x":{"mcpServers":{}}}}'),
    ).toThrow(/projects/);
    expect(() => parseMcpServerJsonPaste('{"mcpServers":{}}')).toThrow(/empty/);
  });

  it("rejects incomplete or conflicting pasted definitions instead of dropping arguments", () => {
    for (const server of [
      { command: "npx", args: ["-y", "<your-mcp-server>"] },
      { command: "npx", args: ["-y"] },
      { command: "node", args: "echo.mjs" },
      { command: "node", args: [{}] },
      { command: "node", env: { TOKEN: null } },
      { type: "http", command: "node" },
      { type: "stdio", url: "https://localhost" },
    ]) {
      expect(() =>
        parseMcpServerJsonPaste(JSON.stringify(server), "echo"),
      ).toThrow();
    }
  });

  it("does not echo sensitive input in validation errors", () => {
    expect(() => parseMcpServerJsonPaste('{"private-value":}')).toThrow(
      /^Invalid JSON: check quotes, commas and braces\.$/,
    );
    expect(() => parseKeyValueLines("private-value", "header")).toThrow(
      /^Invalid header line: expected KEY=VALUE$/,
    );
    expect(() =>
      normalizeMcpServerInput({ name: "echo", url: "private-value" }),
    ).toThrow(/^MCP server "echo" has an invalid URL$/);
  });
});

describe("masking", () => {
  it("masks sensitive plaintext but not secret refs or plain values", () => {
    expect(
      maskMcpRecord({
        API_KEY: "plaintext-value",
        TOKEN: "${{ secrets.MY_TOKEN }}",
        DEBUG: "true",
      }),
    ).toEqual({
      API_KEY: MASKED_MCP_VALUE,
      TOKEN: "${{ secrets.MY_TOKEN }}",
      DEBUG: "true",
    });
  });

  it("masks cookies, sessions, DSNs and credentials inside values", () => {
    const secret = {
      COOKIE: "sid=1",
      AWS_SESSION: "abc",
      BEARER: "abc",
      SENTRY_DSN: "https://k@sentry.io/1",
      DATABASE: "postgres://user:pass@db/x",
      API_KEY: "plaintext-${{ secrets.PART }}",
    };
    for (const [key, value] of Object.entries(secret)) {
      expect(maskMcpRecord({ [key]: value })).toEqual({
        [key]: MASKED_MCP_VALUE,
      });
    }
    expect(maskMcpValue("plain ${{ secrets.X }}")).toBe(MASKED_MCP_VALUE);
  });

  it("masks every header except a bare secret reference", () => {
    expect(
      maskMcpHeaders({
        "X-Custom": "value",
        Authorization: "Bearer ${{ secrets.TOKEN }}",
        Cookie: "sid=${{ secrets.SID }}; theme=dark",
      }),
    ).toEqual({
      "X-Custom": MASKED_MCP_VALUE,
      Authorization: "Bearer ${{ secrets.TOKEN }}",
      Cookie: MASKED_MCP_VALUE,
    });
  });

  it("masks URL credentials but keeps secret references verbatim", () => {
    expect(
      maskMcpUrl("http://localhost:9001/mcp/stream?userToken=plain-key&x=1"),
    ).toBe(
      `http://localhost:9001/mcp/stream?userToken=${MASKED_MCP_VALUE}&x=1`,
    );
    const templated =
      "http://localhost:9001/mcp/stream?userToken=${{ secrets.PENPOT_MCP_KEY }}";
    expect(maskMcpUrl(templated)).toBe(templated);
    expect(maskMcpUrl("https://user:pass@example.com/mcp")).toBe(
      `https://user:${MASKED_MCP_VALUE}@example.com/mcp`,
    );
    expect(maskMcpUrl("https://example.com/mcp")).toBe(
      "https://example.com/mcp",
    );
    expect(maskMcpUrl(undefined)).toBeUndefined();
  });

  it("restores masked URL credentials from disk, drops unknown masks", () => {
    const onDisk =
      "http://localhost:9001/mcp/stream?userToken=${{ secrets.PENPOT_MCP_KEY }}";
    expect(
      unmaskMcpUrl(
        `https://design.penpot.app/mcp/stream?userToken=${MASKED_MCP_VALUE}`,
        onDisk,
      ),
    ).toBe(
      "https://design.penpot.app/mcp/stream?userToken=${{ secrets.PENPOT_MCP_KEY }}",
    );
    expect(
      unmaskMcpUrl(
        `http://localhost:9001/mcp/stream?userToken=${MASKED_MCP_VALUE}`,
        "http://localhost:9001/mcp/stream",
      ),
    ).toBe("http://localhost:9001/mcp/stream?");
    expect(unmaskMcpUrl(onDisk, undefined)).toBe(onDisk);
  });

  it("restores masked values from disk and drops unknown placeholders", () => {
    expect(
      unmaskMcpRecord(
        { API_KEY: MASKED_MCP_VALUE, NEW: "v" },
        { API_KEY: "on-disk" },
      ),
    ).toEqual({ API_KEY: "on-disk", NEW: "v" });
    expect(unmaskMcpRecord({ API_KEY: MASKED_MCP_VALUE }, {})).toBeUndefined();
  });
});

describe("parseKeyValueLines", () => {
  it("parses KEY=VALUE with = in values, comments and blanks", () => {
    expect(
      parseKeyValueLines("# comment\nTOKEN=${{ secrets.X }}\nA=b=c\n", "env"),
    ).toEqual({ TOKEN: "${{ secrets.X }}", A: "b=c" });
  });

  it("rejects lines without =", () => {
    expect(() => parseKeyValueLines("TOKEN", "env")).toThrow(/KEY=VALUE/);
  });
});

describe("classifyMcpServerOrigin", () => {
  const globalDir = "file:///home/user/.continue";
  const workspace = ["file:///home/user/project"];

  it("classifies all sources", () => {
    expect(
      classifyMcpServerOrigin(
        "file:///home/user/.continue/mcpServers/echo.json",
        globalDir,
        workspace,
      ),
    ).toBe("global");
    expect(
      classifyMcpServerOrigin(
        "file:///home/user/project/.continue/mcpServers/echo.json",
        globalDir,
        workspace,
      ),
    ).toBe("workspace-continue");
    expect(
      classifyMcpServerOrigin(
        "file:///home/user/project/.mcp.json",
        globalDir,
        workspace,
      ),
    ).toBe("workspace-mcp-json");
    expect(
      classifyMcpServerOrigin(
        "file:///home/user/project/.cursor/mcp.json",
        globalDir,
        workspace,
      ),
    ).toBe("workspace-cursor");
    expect(
      classifyMcpServerOrigin(
        "file:///home/user/project/.continue/config.yaml",
        globalDir,
        workspace,
      ),
    ).toBe("workspace-config");
    expect(classifyMcpServerOrigin(undefined, globalDir, workspace)).toBe(
      "unknown",
    );
  });

  it("derives safe file slugs", () => {
    expect(mcpServerFileSlug("My Server!")).toBe("My-Server");
    expect(() => mcpServerFileSlug("..")).toThrow();
  });
});

describe("apiKey handling (slice 3B)", () => {
  it("keeps apiKey for URL servers and rejects it for stdio", () => {
    expect(
      normalizeMcpServerInput({
        name: "web",
        url: "https://example.com/mcp",
        apiKey: "${{ secrets.API_KEY }}",
      }).apiKey,
    ).toBe("${{ secrets.API_KEY }}");
    expect(() =>
      normalizeMcpServerInput({
        name: "echo",
        command: "node",
        apiKey: "key",
      }),
    ).toThrow(/apiKey only applies/);
  });

  it("stores a JSON apiKey as an Authorization header, refusing clobber", () => {
    expect(
      mcpServerInputToJsonConfig({
        name: "web",
        url: "https://example.com/mcp",
        apiKey: "${{ secrets.API_KEY }}",
      }),
    ).toEqual({
      type: "http",
      url: "https://example.com/mcp",
      headers: { Authorization: "Bearer ${{ secrets.API_KEY }}" },
    });
    expect(() =>
      mcpServerInputToJsonConfig({
        name: "web",
        url: "https://example.com/mcp",
        apiKey: "key",
        headers: { authorization: "Bearer other" },
      }),
    ).toThrow(/both an apiKey and an Authorization/);

    // Authorization secret reference wins over a duplicate apiKey
    // (GitHub preset shape): apiKey is cleared, not an error.
    expect(
      mcpServerInputToJsonConfig({
        name: "github",
        url: "https://api.githubcopilot.com/mcp/",
        apiKey: "${{ secrets.GITHUB_MCP_TOKEN }}",
        headers: {
          Authorization: "Bearer ${{ secrets.GITHUB_MCP_TOKEN }}",
          "X-MCP-Toolsets": "all",
        },
      }),
    ).toEqual({
      type: "http",
      url: "https://api.githubcopilot.com/mcp/",
      headers: {
        Authorization: "Bearer ${{ secrets.GITHUB_MCP_TOKEN }}",
        "X-MCP-Toolsets": "all",
      },
    });
  });

  it("masks plaintext apiKey but not secret refs", () => {
    expect(maskMcpValue("hunter2")).toBe(MASKED_MCP_VALUE);
    expect(maskMcpValue("${{ secrets.API_KEY }}")).toBe(
      "${{ secrets.API_KEY }}",
    );
    expect(unmaskMcpValue(MASKED_MCP_VALUE, "on-disk")).toBe("on-disk");
    expect(unmaskMcpValue(MASKED_MCP_VALUE, undefined)).toBeUndefined();
  });
});
