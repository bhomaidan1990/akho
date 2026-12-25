import { describe, expect, test } from "vitest";

import { BaseSessionMetadata, Session } from "../index.js";
import { pickTitleModel } from "./chatDescriber";
import {
  escapeHtml,
  exportSession,
  searchSessions,
  sessionToHtml,
  sessionToMarkdown,
} from "./sessionSearchExport";

function makeSession(
  sessionId: string,
  title: string,
  messages: [string, string][],
): Session {
  return {
    sessionId,
    title,
    workspaceDirectory: "/home/user/project",
    history: messages.map(([role, content]) => ({
      message: { role: role as any, content },
      contextItems: [],
    })),
  };
}

const sessions: Record<string, Session> = {
  a: makeSession("a", "Fixing the parser", [
    ["user", "The tokenizer chokes on umlauts like ü"],
    ["assistant", "Fixed the tokenizer encoding"],
  ]),
  b: makeSession("b", "Lunch ideas", [
    ["user", "What about tokenizer soup?"],
    ["assistant", "Soup it is"],
  ]),
  c: makeSession("c", "Unrelated", [["user", "hello world"]]),
};

const metadata: BaseSessionMetadata[] = Object.values(sessions).map(
  (session, i) => ({
    sessionId: session.sessionId,
    title: session.title,
    dateCreated: String(1000 + i),
    workspaceDirectory: session.workspaceDirectory,
    messageCount: 1,
  }),
);

describe("searchSessions", () => {
  test("finds old session by body keyword, title match ranks first", () => {
    const results = searchSessions(metadata, (id) => sessions[id], "tokenizer");
    expect(results.map((r) => r.sessionId)).toEqual(["a", "b"]);
    expect(results[0].snippet).toContain("tokenizer");
  });

  test("AND semantics and case-insensitivity", () => {
    const results = searchSessions(
      metadata,
      (id) => sessions[id],
      "TOKENIZER umlauts",
    );
    expect(results.map((r) => r.sessionId)).toEqual(["a"]);
  });

  test("empty query returns nothing", () => {
    expect(searchSessions(metadata, (id) => sessions[id], "  ")).toEqual([]);
  });
});

describe("session export", () => {
  const evil = makeSession("x", '<script>alert("title")</script>', [
    ["user", '<img src=x onerror="alert(1)"> & "quotes"'],
    ["assistant", "Use `a < b` carefully"],
  ]);

  test("markdown export renders title and messages", () => {
    const md = sessionToMarkdown(sessions.a, new Date(0));
    expect(md).toContain("# Fixing the parser");
    expect(md).toContain("## User");
    expect(md).toContain("tokenizer chokes on umlauts");
    expect(md).toContain("## Assistant");
  });

  test("html export escapes all session content", () => {
    const html = sessionToHtml(evil, new Date(0));
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(html).toContain("a &lt; b");
    expect(html).toContain("Content-Security-Policy");
  });

  test("export never contains a leaked tool marker", () => {
    const leaked = makeSession("leak", "Leak", [
      ["assistant", "Done.[TOOL_CALLS]tool] banana"],
      ["thinking", "Thinking.[TOOL_CALLS]tool]"],
    ]);
    for (const format of ["markdown", "html"] as const) {
      const out = exportSession(leaked, format).content;
      expect(out).not.toContain("[TOOL_CALLS]");
      expect(out).not.toContain("tool]");
      expect(out).toContain("banana");
    }
  });

  test("exportSession picks filename by format", () => {
    expect(exportSession(sessions.a, "markdown").filename).toBe(
      "Fixing-the-parser.md",
    );
    expect(exportSession(sessions.a, "html").filename).toBe(
      "Fixing-the-parser.html",
    );
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe(
      "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;",
    );
  });
});

describe("pickTitleModel", () => {
  const chat = { title: "Big Chat" } as any;
  const small = { title: "Small Summarizer" } as any;

  test("prefers distinct summarize-role (small) model", () => {
    expect(
      pickTitleModel({
        selectedModelByRole: { chat },
        modelsByRole: { summarize: [chat, small] },
      }),
    ).toBe(small);
  });

  test("falls back to chat model when no distinct summarize model", () => {
    expect(
      pickTitleModel({
        selectedModelByRole: { chat },
        modelsByRole: { summarize: [chat] },
      }),
    ).toBe(chat);
    expect(pickTitleModel(null)).toBeUndefined();
  });
});
