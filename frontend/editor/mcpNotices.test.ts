import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  McpNoticeStore,
  mcpNoticeAutoDismissMs,
  type McpNotice,
} from "./mcpNotices.ts";

const notice = (key: string, level: McpNotice["level"] = "success") =>
  ({
    level,
    title: `${key} MCP connected`,
    message: "9 tools available.",
    progress: 1,
    dedupeKey: `mcp-connection:${key}`,
  }) satisfies McpNotice;

test("one card per server evolves in place, max 3 visible", () => {
  const store = new McpNoticeStore();
  store.upsert({ ...notice("github", "info"), autoDismissMs: 0 });
  store.upsert(notice("github"));
  store.upsert(notice("exa"));
  store.upsert(notice("crawl4ai"));
  store.upsert(notice("extra"));
  assert.equal(store.visible().length, 3);
  assert.equal(store.visible()[0].level, "success");
  store.remove("mcp-connection:github");
  assert.deepEqual(
    store.visible().map((item) => item.dedupeKey),
    ["mcp-connection:exa", "mcp-connection:crawl4ai", "mcp-connection:extra"],
  );
});

test("auto-dismiss matches chat card timing", () => {
  assert.equal(mcpNoticeAutoDismissMs(notice("a")), 6000);
  assert.equal(
    mcpNoticeAutoDismissMs({ ...notice("a", "info"), autoDismissMs: 0 }),
    0,
  );
  assert.equal(mcpNoticeAutoDismissMs(notice("a", "error")), 0);
  assert.equal(
    mcpNoticeAutoDismissMs({
      ...notice("a", "error"),
      actions: [{ id: "mcp-retry:a", label: "Retry" }],
    }),
    0,
  );
});

test("cards render at center bottom above footer, outside chat section", () => {
  const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const css = readFileSync(new URL("./workbench.css", import.meta.url), "utf8");
  assert.ok(
    html.indexOf('id="empty-editor"') < html.indexOf('id="mcp-notices"'),
  );
  assert.ok(html.indexOf('id="mcp-notices"') < html.indexOf('id="chat-slot"'));
  assert.match(css, /#mcp-notices \{[^}]*left: 50%/s);
  assert.match(css, /#mcp-notices \{[^}]*pointer-events: none/s);
  assert.match(css, /#mcp-notices \{[^}]*width: fit-content/s);
  assert.match(css, /#empty-editor \{[^}]*scrollbar-width: none/s);
  assert.match(css, /\.mcp-notice \{[^}]*min-height: 38px/s);
  assert.match(css, /#mcp-notices \{[^}]*justify-items: stretch/s);
  assert.match(css, /#mcp-notices \{[^}]*bottom: 12px/s);
});
