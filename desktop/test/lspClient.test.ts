import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { LspClient } from "../src/main/lspClient.ts";

const server = `
let buffer = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const end = buffer.indexOf("\\r\\n\\r\\n");
    if (end < 0) return;
    const length = Number(/Content-Length: (\\d+)/.exec(buffer.subarray(0, end))[1]);
    if (buffer.length < end + 4 + length) return;
    const message = JSON.parse(buffer.subarray(end + 4, end + 4 + length));
    buffer = buffer.subarray(end + 4 + length);
    const send = (value) => {
      const body = JSON.stringify(value);
      process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\\r\\n\\r\\n" + body);
    };
    if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { capabilities: {} } });
    if (message.method === "textDocument/didOpen") send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: message.params.textDocument.uri, diagnostics: [{ message: "bad" }] } });
    if (message.method === "textDocument/hover") send({ jsonrpc: "2.0", id: message.id, result: { contents: { kind: "markdown", value: "hover" } } });
  }
});
`;

test("LSP client initializes, syncs, reports diagnostics, and requests hover", async () => {
  const diagnostics: unknown[] = [];
  const client = new LspClient(
    process.cwd(),
    (value) => diagnostics.push(value),
    { file: process.execPath, args: ["-e", server] },
  );
  const uri = pathToFileURL(`${process.cwd()}/example.ts`).toString();
  await client.notify("textDocument/didOpen", {
    textDocument: {
      uri,
      languageId: "typescript",
      version: 1,
      text: "const x = 1;",
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(diagnostics, [{ uri, diagnostics: [{ message: "bad" }] }]);
  assert.deepEqual(
    await client.request("textDocument/hover", {
      textDocument: { uri },
      position: { line: 0, character: 6 },
    }),
    { contents: { kind: "markdown", value: "hover" } },
  );
  await assert.rejects(
    client.request("workspace/executeCommand", { textDocument: { uri } }),
    /Unsupported LSP method/,
  );
  await assert.rejects(
    client.request("textDocument/hover", {
      textDocument: { uri: "file:///outside.ts" },
      position: { line: 0, character: 0 },
    }),
    /outside the workspace/,
  );
  client.dispose();
});

test("real TypeScript server resolves from the bundled output layout and initializes", async () => {
  const { typescriptServerCommand } = await import("../src/main/lspClient.ts");
  const { existsSync } = await import("node:fs");
  const { join } = await import("node:path");
  const command = typescriptServerCommand(join(process.cwd(), "out/main.cjs"));
  assert.equal(existsSync(command.args[0]), true, command.args[0]);
  assert.match(command.env?.TSSERVER_PATH ?? "", /tsserver\.js$/);
  assert.equal(existsSync(command.env?.TSSERVER_PATH ?? ""), true);
  const client = new LspClient(process.cwd(), () => undefined);
  const uri = pathToFileURL(`${process.cwd()}/example.ts`).toString();
  await client.notify("textDocument/didOpen", {
    textDocument: {
      uri,
      languageId: "typescript",
      version: 1,
      text: "const x: number = 1;\n",
    },
  });
  const hover = await client.request("textDocument/hover", {
    textDocument: { uri },
    position: { line: 0, character: 6 },
  });
  assert.ok(hover, "hover from the real server");
  client.dispose();
});

test("missing server fails once gracefully, no throw on repeat notify or request", async () => {
  const client = new LspClient(process.cwd(), () => undefined, {
    file: process.execPath,
    args: ["-e", "process.exit(1)"],
  });
  const uri = pathToFileURL(`${process.cwd()}/example.ts`).toString();
  const params = {
    textDocument: {
      uri,
      languageId: "typescript",
      version: 1,
      text: "const x = 1;",
    },
  };
  await client.notify("textDocument/didOpen", params);
  await client.notify("textDocument/didChange", {
    textDocument: { uri, version: 2 },
    contentChanges: [{ text: "const x = 2;" }],
  });
  assert.equal(
    await client.request("textDocument/hover", {
      textDocument: { uri },
      position: { line: 0, character: 6 },
    }),
    null,
  );
  client.dispose();
});


test("LSP retries after a failed server becomes available", async () => {
  const dir = mkdtempSync(join(tmpdir(), "akho-lsp-retry-"));
  const launches = join(dir, "launches");
  const runner = `
const fs = require("node:fs");
const counter = ${JSON.stringify(launches)};
let count = 0;
try { count = Number(fs.readFileSync(counter, "utf8")); } catch {}
fs.writeFileSync(counter, String(count + 1));
if (count === 0) {
  process.exit(1);
} else {
${server}
}
`;
  const client = new LspClient(process.cwd(), () => undefined, {
    file: process.execPath,
    args: ["-e", runner],
  });
  const uri = pathToFileURL(`${process.cwd()}/retry.ts`).toString();
  const hoverParams = {
    textDocument: { uri },
    position: { line: 0, character: 6 },
  };

  try {
    assert.equal(await client.request("textDocument/hover", hoverParams), null);
    assert.equal(readFileSync(launches, "utf8"), "1");
    // Requests during the cooldown fail closed without respawning in a loop.
    assert.equal(await client.request("textDocument/hover", hoverParams), null);
    assert.equal(readFileSync(launches, "utf8"), "1");

    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(
      await client.request("textDocument/hover", hoverParams),
      { contents: { kind: "markdown", value: "hover" } },
    );
    assert.equal(readFileSync(launches, "utf8"), "2");
  } finally {
    client.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
