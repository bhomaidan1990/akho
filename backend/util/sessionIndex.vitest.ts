import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { BaseSessionMetadata, Session } from "../index.js";
import {
  MAX_INDEXED_CHARS_PER_SESSION,
  SessionSearchIndex,
} from "./sessionIndex";

function makeSession(id: string, title: string, body: string): Session {
  return {
    sessionId: id,
    title,
    workspaceDirectory: "/home/user/project",
    history: [
      { message: { role: "user", content: body }, contextItems: [] },
    ] as Session["history"],
  };
}

describe("SessionSearchIndex", () => {
  let dir: string;
  let indexPath: string;
  let sessions: Record<string, Session>;
  let fingerprints: Record<string, { size: number; mtimeMs: number }>;
  let loads: string[];

  const metadata = (): BaseSessionMetadata[] =>
    Object.values(sessions).map((s, i) => ({
      sessionId: s.sessionId,
      title: s.title,
      dateCreated: String(1000 + i),
      workspaceDirectory: s.workspaceDirectory,
      messageCount: 1,
    }));
  const load = (id: string) => {
    loads.push(id);
    return sessions[id];
  };
  const stat = (id: string) => fingerprints[id];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "continue-session-index-"));
    indexPath = path.join(dir, "search-index.json");
    sessions = {
      a: makeSession(
        "a",
        "Fixing the parser",
        "The tokenizer chokes on umlauts; fixed the tokenizer",
      ),
      b: makeSession("b", "Lunch ideas", "What about tokenizer soup?"),
      c: makeSession("c", "Unrelated", "hello world"),
    };
    fingerprints = {
      a: { size: 10, mtimeMs: 1 },
      b: { size: 10, mtimeMs: 1 },
      c: { size: 10, mtimeMs: 1 },
    };
    loads = [];
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("search semantics: AND, case-insensitive, prefix, title ranks first", () => {
    const index = new SessionSearchIndex(indexPath);
    index.sync(metadata(), load, stat);
    expect(index.search("tokenizer").map((r) => r.sessionId)).toEqual([
      "a",
      "b",
    ]);
    // Prefix match: "token" finds "tokenizer" (old substring behaviour
    // for word starts); infix does not match.
    expect(index.search("TOKEN umlauts").map((r) => r.sessionId)).toEqual([
      "a",
    ]);
    expect(index.search("kenizer")).toEqual([]);
    expect(index.search("  ")).toEqual([]);
    expect(index.search("tokenizer")![0].snippet).toContain("tokenizer");
  });

  test("perf sanity: repeat query loads nothing; one change reloads one", () => {
    // 200 sessions: first sync indexes all, then queries are load-free.
    for (let i = 0; i < 200; i++) {
      sessions[`s${i}`] = makeSession(
        `s${i}`,
        `Session ${i}`,
        `body about topic${i} and tokenizer`,
      );
      fingerprints[`s${i}`] = { size: 10, mtimeMs: 1 };
    }
    const index = new SessionSearchIndex(indexPath);
    const first = index.sync(metadata(), load, stat);
    expect(first.indexed).toBe(203);
    expect(loads).toHaveLength(203);

    loads = [];
    const start = Date.now();
    const second = index.sync(metadata(), load, stat);
    const results = index.search("tokenizer", 5);
    const elapsedMs = Date.now() - start;
    expect(second).toEqual({ indexed: 0, reused: 203, removed: 0 });
    expect(loads).toEqual([]); // no load-all per query
    expect(results).toHaveLength(5);
    expect(elapsedMs).toBeLessThan(1000);

    // One session changes on disk: exactly that one is reloaded.
    sessions.b = makeSession("b", "Lunch ideas", "quinoa bowl instead");
    fingerprints.b = { size: 11, mtimeMs: 2 };
    loads = [];
    const third = index.sync(metadata(), load, stat);
    expect(third.indexed).toBe(1);
    expect(loads).toEqual(["b"]);
    expect(index.search("quinoa").map((r) => r.sessionId)).toEqual(["b"]);
    expect(index.search("tokenizer").map((r) => r.sessionId)).not.toContain(
      "b",
    );

    // In-process save invalidation also reindexes exactly one, even if
    // size+mtime happen to collide.
    sessions.c = makeSession("c", "Unrelated", "now about falafel");
    loads = [];
    index.invalidate("c");
    expect(index.sync(metadata(), load, stat).indexed).toBe(1);
    expect(loads).toEqual(["c"]);
    expect(index.search("falafel").map((r) => r.sessionId)).toEqual(["c"]);
  });

  test("persisted index survives restart without reloading sessions", () => {
    new SessionSearchIndex(indexPath).sync(metadata(), load, stat);
    loads = [];
    const reopened = new SessionSearchIndex(indexPath);
    const report = reopened.sync(metadata(), load, stat);
    expect(report).toEqual({ indexed: 0, reused: 3, removed: 0 });
    expect(loads).toEqual([]);
    expect(reopened.search("umlauts").map((r) => r.sessionId)).toEqual(["a"]);
    if (process.platform !== "win32") {
      expect(fs.statSync(indexPath).mode & 0o777).toBe(0o600);
    }
  });

  test("deleted sessions are pruned; missing files are not searchable", () => {
    const index = new SessionSearchIndex(indexPath);
    index.sync(metadata(), load, stat);
    delete sessions.b;
    delete fingerprints.b;
    const report = index.sync(metadata(), load, stat);
    expect(report.removed).toBe(1);
    expect(index.search("soup")).toEqual([]);
  });

  test("corrupt index is discarded and rebuilt, sessions untouched", () => {
    fs.writeFileSync(indexPath, "{not json");
    const index = new SessionSearchIndex(indexPath);
    const report = index.sync(metadata(), load, stat);
    expect(report.indexed).toBe(3);
    expect(index.search("umlauts")).toHaveLength(1);
    // Version mismatch also rebuilds.
    fs.writeFileSync(indexPath, JSON.stringify({ version: 999, entries: [] }));
    const reopened = new SessionSearchIndex(indexPath);
    expect(reopened.sync(metadata(), load, stat).indexed).toBe(3);
  });

  test("caps: oversized body beyond the cap is not indexed; limit capped", () => {
    sessions.big = makeSession(
      "big",
      "Big",
      `${"filler ".repeat(MAX_INDEXED_CHARS_PER_SESSION / 7)}needleterm`,
    );
    fingerprints.big = { size: 999, mtimeMs: 1 };
    const index = new SessionSearchIndex(indexPath);
    index.sync(metadata(), load, stat);
    expect(index.search("filler").map((r) => r.sessionId)).toContain("big");
    expect(index.search("needleterm")).toEqual([]);
    expect(index.search("tokenizer", 10_000).length).toBeLessThanOrEqual(100);
  });
});
