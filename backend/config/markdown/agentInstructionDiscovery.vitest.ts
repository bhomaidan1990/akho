import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChatMessage, FileType, IDE } from "../..";
import { streamDiffLines } from "../../edit/streamDiffLines";
import { walkDirCache } from "../../indexing/walkDir";
import { getSystemMessageWithRules } from "@continuedev/shared/llm/rules/getSystemMessageWithRules";
import { testLLM } from "../../test/fixtures";
import { CodebaseRulesCache, loadCodebaseRules } from "./loadCodebaseRules";
import { loadMarkdownRules } from "./loadMarkdownRules";

const contents: Record<string, string> = {
  "file:///ws-a/AGENTS.md": "root A",
  "file:///ws-a/CLAUDE.md": "claude A",
  "file:///ws-b/CLAUDE.md": "root B",
  "file:///ws-a/src/AGENTS.md": "nested src",
  "file:///ws-a/src/CLAUDE.md": "nested claude",
  "file:///ws-a/src/components/AGENT.md": "deep",
  "file:///ws-b/src/AGENTS.md": "nested B",
};

let files: Record<string, string>;
const mockIde = {
  fileExists: async (uri: string) => uri in files,
  readFile: async (uri: string) => files[uri],
  getWorkspaceDirs: async () => ["file:///ws-a", "file:///ws-b"],
  listDir: async (uri: string) => {
    const entries = new Map<string, FileType>();
    for (const path of Object.keys(files)) {
      if (path.startsWith(`${uri}/`)) {
        const [name, child] = path.slice(uri.length + 1).split("/");
        entries.set(name, child ? 2 : 1);
      }
    }
    return [...entries];
  },
} as unknown as IDE;

describe("agent instruction discovery", () => {
  const cache = CodebaseRulesCache.getInstance();
  beforeEach(() => {
    files = { ...contents };
  });
  afterEach(() => {
    cache.rules = [];
    cache.errors = [];
    walkDirCache.invalidate();
  });

  it("loads a root agent file from every workspace with precedence", async () => {
    const { rules, errors } = await loadMarkdownRules(mockIde);
    expect(errors).toEqual([]);
    expect(rules.map((r) => r.sourceFile)).toEqual([
      "file:///ws-a/AGENTS.md",
      "file:///ws-b/CLAUDE.md",
    ]);
    // Multi-root: scoped, not always-apply (no cross-root leak).
    expect(rules.every((r) => r.alwaysApply === false)).toBe(true);
    expect(rules[0].scopeWorkspaceDirectory).toBe("file:///ws-a");
    expect(rules[1].scopeWorkspaceDirectory).toBe("file:///ws-b");
  });

  it("discovers nested agent files, skipping root and lower precedence", async () => {
    const { rules } = await loadCodebaseRules(mockIde);
    expect(rules.map((r) => r.sourceFile)).toEqual([
      "file:///ws-a/src/AGENTS.md",
      "file:///ws-a/src/components/AGENT.md",
      "file:///ws-b/src/AGENTS.md",
    ]);
    expect(rules.every((r) => r.source === "agentFile")).toBe(true);
    expect(rules[0].scopeDirectory).toBe("file:///ws-a/src");
    expect(rules[0].scopeWorkspaceDirectory).toBe("file:///ws-a");
    expect(rules[2].scopeWorkspaceDirectory).toBe("file:///ws-b");
  });

  it("assembles only the target ancestry and preserves Markdown separators", async () => {
    const body = "Read first\n\n---\n\nKeep this section\n\n---\n\nRead last";
    files["file:///ws-a/src/AGENTS.md"] = body;
    const roots = await loadMarkdownRules(mockIde);
    await cache.refresh(mockIde);
    expect(cache.errors).toEqual([]);
    const prompt = (value: string) =>
      getSystemMessageWithRules({
        availableRules: [...cache.rules, ...roots.rules],
        userMessage: {
          role: "user",
          content: "```ts src/components/a.ts\nx\n```",
        },
        contextItems: [{ uri: { type: "file", value }, content: "x" }],
      }).systemMessage;
    expect(prompt("file:///ws-a/src/components/a.ts")).toBe(
      `root A\n\n${body}\n\ndeep`,
    );
    expect(prompt("file:///ws-a/src-other/a.ts")).toBe("root A");
    expect(prompt("file:///ws-b/src/components/a.ts")).toBe(
      "root B\n\nnested B",
    );
    expect(prompt("file:///ws-a/src/.env")).toBe(`root A\n\n${body}`);
    expect(prompt("src/components/a.ts")).toBe("");
  });

  it("does not guess a root when only one workspace has instructions", async () => {
    delete files["file:///ws-b/CLAUDE.md"];
    delete files["file:///ws-b/src/AGENTS.md"];
    const roots = await loadMarkdownRules(mockIde);
    await cache.refresh(mockIde);
    const prompt = (value: string) =>
      getSystemMessageWithRules({
        availableRules: [...cache.rules, ...roots.rules],
        userMessage: undefined,
        contextItems: [{ uri: { type: "file", value }, content: "" }],
      }).systemMessage;
    expect(prompt("src/a.ts")).toBe("");
    expect(prompt("file:///ws-a/src/a.ts")).toBe("root A\n\nnested src");
  });

  it("cache update/remove handles create, precedence, delete (rename)", async () => {
    const winner = "file:///ws-a/src/AGENTS.md";
    delete files[winner];
    await cache.update(mockIde, "file:///ws-a/src/CLAUDE.md");
    expect(cache.rules.map((r) => r.sourceFile)).toEqual([
      "file:///ws-a/src/CLAUDE.md",
    ]);
    // Higher-precedence file created in same directory supersedes it.
    files[winner] = "updated";
    await cache.update(mockIde, winner);
    expect(cache.rules.map((r) => r.sourceFile)).toEqual([
      "file:///ws-a/src/AGENTS.md",
    ]);
    // Lower-precedence update does not displace it.
    await cache.update(mockIde, "file:///ws-a/src/CLAUDE.md");
    expect(cache.rules.map((r) => r.sourceFile)).toEqual([
      "file:///ws-a/src/AGENTS.md",
    ]);
    expect(cache.rules[0].globs).toBeUndefined();
    delete files[winner];
    await cache.remove(mockIde, winner);
    expect(cache.rules.map((r) => r.rule)).toEqual([
      "nested claude",
      "deep",
      "nested B",
    ]);
    files["file:///ws-b/src/AGENT.md"] = "new fallback";
    delete files["file:///ws-b/src/AGENTS.md"];
    await cache.refresh(mockIde);
    expect(cache.rules.map((r) => r.rule)).toEqual([
      "nested claude",
      "deep",
      "new fallback",
    ]);
  });

  it.each(["AGENTS.md", "rules.md"])(
    "loads the same scoped globs on edit and full discovery for %s",
    async (name) => {
      const uri = `file:///ws-a/src/${name}`;
      files[uri] = '---\nglobs: "*.ts"\nregex: marker\n---\nTypeScript';
      await cache.update(mockIde, uri);
      const [rule] = cache.rules;
      expect(rule.globs).toBe("src/**/*.ts");
      await cache.refresh(mockIde);
      expect(cache.rules).toContainEqual(rule);
      const prompt = (value: string) =>
        getSystemMessageWithRules({
          availableRules: [rule],
          userMessage: undefined,
          contextItems: [{ uri: { type: "file", value }, content: "marker" }],
        }).systemMessage;
      expect(prompt("file:///ws-a/src/a.ts")).toBe("TypeScript");
      expect(prompt("file:///ws-a/src/a.js")).toBe("");
    },
  );

  it("scopes an edit prompt to the edited file without a code fence", async () => {
    const prompt: ChatMessage[] = [{ role: "user", content: "edit" }];
    const { rules } = await loadCodebaseRules(mockIde);
    const stream = streamDiffLines(
      {
        type: "edit",
        input: "edit",
        prefix: "",
        highlighted: "old",
        suffix: "",
        language: "ts",
        modelTitle: testLLM.title,
        includeRulesInSystemMessage: true,
        fileUri: "file:///ws-b/src/a.ts",
      },
      testLLM,
      new AbortController(),
      prompt,
      rules,
    );
    await stream.next();
    await stream.return(undefined);
    expect(prompt[0]).toEqual({ role: "system", content: "nested B" });
  });
});
