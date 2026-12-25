import { describe, expect, it } from "vitest";
import { ContextItemId, ContextItemWithId, RuleWithSource } from "../..";
import { getApplicableRules } from "@continuedev/shared/llm/rules/getSystemMessageWithRules";

const ctx = (value: string): ContextItemWithId => ({
  id: { providerTitle: "file", itemId: value } as ContextItemId,
  uri: { type: "file", value },
  content: "",
  name: value,
  description: value,
});

const agentRule = (
  name: string,
  scopeDirectory: string,
  scopeWorkspaceDirectory: string,
  alwaysApply = false,
): RuleWithSource => ({
  name,
  rule: name,
  source: "agentFile",
  sourceFile: `${scopeDirectory}/AGENTS.md`,
  alwaysApply,
  scopeDirectory,
  scopeWorkspaceDirectory,
});

describe("AGENTS.md scoped rule resolution", () => {
  const root = agentRule("root", "file:///ws-a", "file:///ws-a");
  const nested = agentRule("nested", "file:///ws-a/src", "file:///ws-a");
  const deep = agentRule("deep", "file:///ws-a/src/components", "file:///ws-a");
  const sibling = agentRule(
    "sibling",
    "file:///ws-a/src-other",
    "file:///ws-a",
  );
  const otherRoot = agentRule("other-root", "file:///ws-b", "file:///ws-b");

  it("applies ancestor-to-descendant, isolating siblings and other roots", () => {
    const applicable = getApplicableRules(
      undefined,
      [deep, sibling, otherRoot, nested, root],
      [ctx("file:///ws-a/src/components/Button.tsx")],
    );
    expect(applicable.map((r) => r.name)).toEqual(["root", "nested", "deep"]);
  });

  it("does not leak via same-named directory elsewhere in the path", () => {
    const applicable = getApplicableRules(
      undefined,
      [nested],
      [ctx("file:///ws-b/src/file.ts"), ctx("file:///ws-a/other/src/file.ts")],
    );
    expect(applicable).toHaveLength(0);
  });

  it("matches workspace-relative target paths against nested scope", () => {
    const applicable = getApplicableRules(
      undefined,
      [root, nested, sibling],
      [ctx("src/components/Button.tsx")],
    );
    expect(applicable.map((r) => r.name)).toEqual(["root", "nested"]);
  });

  it("toggles same-name scoped instructions independently with legacy fallback", () => {
    const other = { ...otherRoot, name: root.name };
    const targets = [ctx("file:///ws-a/a.ts"), ctx("file:///ws-b/b.ts")];
    expect(
      getApplicableRules(undefined, [root, other], targets, {
        root: "off",
        [other.sourceFile!]: "on",
      }),
    ).toEqual([other]);
  });

  it("keeps Continue rule order and relative glob matching with a structured target", () => {
    const first: RuleWithSource = {
      source: "rules-block",
      sourceFile: "file:///ws-a/.continue/rules/z.md",
      rule: "first",
      globs: "src/**/*.ts",
    };
    const second = {
      ...first,
      sourceFile: "file:///ws-a/.continue/rules/a.md",
      rule: "second",
    };
    const applicable = getApplicableRules(
      { role: "user", content: "```ts src/file.ts\nx\n```" },
      [nested, first, otherRoot, second, root],
      [ctx("file:///ws-a/src/file.ts")],
    );
    expect(applicable).toEqual([first, second, root, nested]);
  });

  it("scoped rules do not apply with no target; single-root always-apply does", () => {
    expect(getApplicableRules(undefined, [nested], [])).toHaveLength(0);
    const singleRoot = agentRule(
      "single-root",
      "file:///ws-a",
      "file:///ws-a",
      true,
    );
    expect(
      getApplicableRules(undefined, [singleRoot], []).map((r) => r.name),
    ).toEqual(["single-root"]);
    // ...but not to a target in another root.
    expect(
      getApplicableRules(
        undefined,
        [singleRoot],
        [ctx("file:///ws-b/file.ts")],
      ),
    ).toHaveLength(0);
  });

  it("runtime policy off wins over instruction content", () => {
    const applicable = getApplicableRules(
      undefined,
      [root, nested],
      [ctx("file:///ws-a/src/file.ts")],
      { nested: "off" },
    );
    expect(applicable.map((r) => r.name)).toEqual(["root"]);
  });
});
