import assert from "node:assert/strict";
import test from "node:test";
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
