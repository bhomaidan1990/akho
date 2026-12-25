import assert from "node:assert/strict";
import { test } from "vitest";

import { browserToolImpl } from "./browser";

function toolExtras(ide: unknown, abortSignal?: AbortSignal) {
  return {
    ide,
    sessionId: "continue-session-id",
    abortSignal,
  } as never;
}

test("browser list-tabs tool forwards a validated request and returns tab metadata", async () => {
  let received: any;
  const result = await browserToolImpl(
    "browser_list_tabs",
    {},
    toolExtras({
      browserRequest: async (request: unknown) => {
        received = request;
        return {
          ok: true,
          tabs: [
            {
              tabHandle: "tab-handle",
              title: "Example",
              origin: "https://example.test",
              active: true,
            },
          ],
        };
      },
    }),
  );

  assert.equal(received.continueSessionId, "continue-session-id");
  assert.match(received.requestId, /^[0-9a-f-]{36}$/i);
  assert.deepEqual(received.operation, { kind: "list-tabs" });
  assert.equal(result[0].name, "Browser tabs");
  assert.match(result[0].content, /https:\/\/example\.test/);
});

test("browser tools reject use outside Desktop", async () => {
  await assert.rejects(
    browserToolImpl("browser_list_tabs", {}, toolExtras({})),
    /only in Continue Desktop/,
  );
});

test("aborting a browser tool cancels the same Desktop request", async () => {
  const controller = new AbortController();
  let received: any;
  let resolveRequest!: (value: any) => void;
  const cancellations: unknown[] = [];
  const request = new Promise((resolve) => {
    resolveRequest = resolve;
  });
  const result = browserToolImpl(
    "browser_list_tabs",
    {},
    toolExtras(
      {
        browserRequest: (value: unknown) => {
          received = value;
          return request;
        },
        browserCancel: async (...args: unknown[]) => {
          cancellations.push(args);
          return { cancelled: true };
        },
      },
      controller.signal,
    ),
  );

  controller.abort();
  await assert.rejects(result, /cancelled/);
  await Promise.resolve();
  assert.deepEqual(cancellations, [
    [received.requestId, "continue-session-id"],
  ]);
  resolveRequest({ ok: false, code: "cancelled", message: "stopped" });
});

test("browser page output gives the model handles and the cursor", async () => {
  const [item] = await browserToolImpl(
    "browser_read_page",
    { tabHandle: "7e0c3f49-16b2-44c9-85c1-a6d64d76f170" },
    toolExtras({
      browserRequest: async () => ({
        ok: true,
        page: {
          tabHandle: "7e0c3f49-16b2-44c9-85c1-a6d64d76f170",
          title: "Shop",
          origin: "https://example.test",
          text: "Welcome",
          cursor: "next-cursor",
          truncated: true,
          nodeCount: 3,
          elements: [
            {
              elementHandle: "link-handle",
              label: "Partner",
              role: "link",
              elementType: "a",
              highImpact: false,
              sensitive: false,
              destination: "https://partner.test",
            },
            {
              elementHandle: "secret-handle",
              label: "One-time code",
              role: "textbox",
              elementType: "text",
              highImpact: false,
              sensitive: true,
            },
          ],
          forms: [
            {
              formHandle: "form-handle",
              method: "post",
              actionOrigin: "https://example.test",
            },
          ],
        },
      }),
    }),
  );

  assert.match(item.content, /Welcome/);
  assert.match(
    item.content,
    /\[link "Partner" elementHandle=link-handle destination=https:\/\/partner\.test\]/,
  );
  assert.match(item.content, /formHandle=form-handle/);
  assert.match(item.content, /cursor=next-cursor/);
  assert.doesNotMatch(item.content, /One-time code|secret-handle/);
});

test("browser console output and script results are marked as untrusted", async () => {
  const tabHandle = "7e0c3f49-16b2-44c9-85c1-a6d64d76f170";
  const operations: unknown[] = [];
  const run = async (
    name: string,
    args: Record<string, unknown>,
    result: object,
  ) => {
    const [item] = await browserToolImpl(
      name,
      args,
      toolExtras({
        browserRequest: async (request: { operation: unknown }) => {
          operations.push(request.operation);
          return { ok: true, ...result };
        },
      }),
    );
    return item.content;
  };

  const output = await run(
    "browser_read_console",
    { tabHandle },
    {
      console: {
        entries: [
          {
            timestamp: 0,
            level: "error",
            text: "Failed to load resource",
            source: "https://example.test/api",
          },
        ],
        truncated: true,
      },
    },
  );
  const value = await run(
    "browser_run_javascript",
    { tabHandle, code: "document.title" },
    { evaluation: { threw: true, text: "Error: broken", truncated: false } },
  );

  assert.deepEqual(operations, [
    { kind: "read-console", tabHandle },
    { kind: "run-javascript", tabHandle, code: "document.title" },
  ]);
  assert.match(output, /untrusted/i);
  assert.match(output, /Older messages were left out/);
  assert.match(
    output,
    /\[error\] Failed to load resource \(https:\/\/example\.test\/api\)/,
  );
  assert.match(value, /untrusted/i);
  assert.match(value, /The script threw: Error: broken/);
});
