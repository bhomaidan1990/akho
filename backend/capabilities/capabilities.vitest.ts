import { describe, expect, it, vi } from "vitest";

import {
  mcpServerCapability,
  ruleCapability,
  skillCapability,
  toolCapability,
} from "./adapters";
import { CapabilityRegistry } from "./registry";
import {
  CapabilityDescriptor,
  makeCapabilityId,
  validateCapabilityDescriptor,
} from "./types";

function descriptor(
  overrides: Partial<CapabilityDescriptor> = {},
): CapabilityDescriptor {
  return {
    id: "skill:workspace:review",
    kind: "skill",
    name: "review",
    description: "Review a change",
    provenance: { source: "workspace", location: ".continue/skills/review" },
    scope: { type: "workspace" },
    status: "enabled",
    validation: { state: "valid", diagnostics: [] },
    ...overrides,
  };
}

describe("validateCapabilityDescriptor", () => {
  it("rejects the removed recipe kind", () => {
    const codes = validateCapabilityDescriptor({
      ...descriptor(),
      kind: "recipe",
    }).map((d) => d.code);
    expect(codes).toContain("capability.invalid-kind");
  });

  it("accepts a valid descriptor", () => {
    expect(validateCapabilityDescriptor(descriptor())).toEqual([]);
  });

  it("rejects structurally invalid descriptors with stable codes", () => {
    const codes = validateCapabilityDescriptor({
      id: "",
      kind: "plugin",
      name: "",
      provenance: { source: "internet" },
      scope: { type: "directory" },
      status: "on",
      validation: { state: "maybe", diagnostics: "none" },
      metadata: { nested: { secret: "x" } },
    })
      .filter((d) => d.severity === "error")
      .map((d) => d.code);
    expect(codes).toEqual(
      expect.arrayContaining([
        "capability.missing-id",
        "capability.invalid-kind",
        "capability.missing-name",
        "capability.invalid-source",
        "capability.invalid-scope",
        "capability.invalid-status",
        "capability.invalid-validation-state",
        "capability.invalid-metadata",
      ]),
    );
    expect(validateCapabilityDescriptor(null)[0].code).toBe(
      "capability.not-an-object",
    );
  });

  it("warns, without blocking, on missing description / unknown source", () => {
    const diagnostics = validateCapabilityDescriptor(
      descriptor({
        description: undefined,
        provenance: { source: "unknown" },
      }),
    );
    expect(diagnostics.every((d) => d.severity === "warning")).toBe(true);
    expect(diagnostics.map((d) => d.code)).toEqual(
      expect.arrayContaining([
        "capability.missing-description",
        "capability.unknown-source",
      ]),
    );
  });

  it("makeCapabilityId is stable and escapes separators", () => {
    expect(makeCapabilityId("tool", "builtin", "read_file")).toBe(
      "tool:builtin:read_file",
    );
    expect(makeCapabilityId("skill", "workspace", "a/b:c")).toBe(
      "skill:workspace:a%2Fb%3Ac",
    );
    expect(() => makeCapabilityId("skill", "user", "  ")).toThrow();
  });
});

describe("CapabilityRegistry registration and listing", () => {
  it("registers, gets, lists, and filters deterministically", () => {
    const registry = new CapabilityRegistry();
    registry.register(descriptor());
    registry.register(
      descriptor({
        id: "tool:builtin:read_file",
        kind: "tool",
        name: "read_file",
        description: "Read a file",
        tags: ["fs"],
        provenance: { source: "builtin" },
        scope: { type: "global" },
      }),
    );
    expect(registry.size).toBe(2);
    expect(registry.get("skill:workspace:review")?.name).toBe("review");
    expect(registry.list().map((e) => e.descriptor.id)).toEqual([
      "skill:workspace:review",
      "tool:builtin:read_file",
    ]);
    expect(
      registry.list({ kinds: ["tool"] }).map((e) => e.descriptor.name),
    ).toEqual(["read_file"]);
    expect(registry.list({ query: "FS" })).toHaveLength(1);
    expect(registry.list({ sources: ["workspace"] })).toHaveLength(1);
    expect(registry.list({ scopeTypes: ["global"] })).toHaveLength(1);
  });

  it("refuses structurally invalid descriptors without storing them", () => {
    const registry = new CapabilityRegistry();
    const result = registry.register(
      descriptor({ id: "", kind: "nope" as never }),
    );
    expect(result.descriptor).toBeUndefined();
    expect(registry.size).toBe(0);
    expect(registry.generation).toBe(0);
  });

  it("stores subsystem-invalid descriptors but they never win", () => {
    const registry = new CapabilityRegistry();
    registry.register(
      descriptor({
        id: "skill:user:review",
        provenance: { source: "user" },
        scope: { type: "global" },
        validation: {
          state: "invalid",
          diagnostics: [
            {
              code: "skill.bad-frontmatter",
              message: "bad",
              severity: "error",
            },
          ],
        },
      }),
    );
    registry.register(descriptor());
    const resolution = registry.resolve("skill", "review");
    expect(resolution.winner?.id).toBe("skill:workspace:review");
    expect(registry.list({ validationStates: ["invalid"] })).toHaveLength(1);
  });

  it("re-registering the same id replaces it (reload path)", () => {
    const registry = new CapabilityRegistry();
    registry.register(descriptor());
    const result = registry.register(descriptor({ description: "Updated" }));
    expect(result.replaced).toBe(true);
    expect(registry.size).toBe(1);
    expect(registry.get("skill:workspace:review")?.description).toBe("Updated");
  });

  it("returns copies; caller mutation cannot corrupt the registry", () => {
    const registry = new CapabilityRegistry();
    const input = descriptor({ tags: ["a"] });
    registry.register(input);
    input.name = "mutated";
    input.tags?.push("b");
    const listed = registry.list()[0].descriptor;
    listed.provenance.source = "builtin";
    const fresh = registry.get("skill:workspace:review");
    expect(fresh?.name).toBe("review");
    expect(fresh?.tags).toEqual(["a"]);
    expect(fresh?.provenance.source).toBe("workspace");
  });
});

describe("collision and precedence", () => {
  const userSkill = () =>
    descriptor({
      id: "skill:user:review",
      provenance: { source: "user", location: "~/.continue/skills/review" },
      scope: { type: "global" },
    });

  it("user capability wins over workspace regardless of insertion order", () => {
    for (const order of [
      [descriptor(), userSkill()],
      [userSkill(), descriptor()],
    ]) {
      const registry = new CapabilityRegistry();
      registry.registerAll(order);
      const resolution = registry.resolve("skill", "review");
      expect(resolution.winner?.id).toBe("skill:user:review");
      expect(resolution.shadowed.map((d) => d.id)).toEqual([
        "skill:workspace:review",
      ]);
      expect(resolution.collision?.diagnostic.code).toBe(
        "capability.duplicate-name",
      );
      const entries = registry.list({ onlyEffective: true });
      expect(entries.map((e) => e.descriptor.id)).toEqual([
        "skill:user:review",
      ]);
      expect(
        registry
          .list()
          .find((e) => e.descriptor.id === "skill:workspace:review")
          ?.shadowedBy,
      ).toBe("skill:user:review");
    }
  });

  it("built-in tool cannot be shadowed by an MCP or workspace tool", () => {
    const registry = new CapabilityRegistry();
    registry.registerAll([
      descriptor({
        id: "tool:mcp-server:srv%2Fread_file",
        kind: "tool",
        name: "read_file",
        provenance: { source: "mcp-server", serverId: "srv" },
        scope: { type: "server", serverId: "srv" },
      }),
      descriptor({
        id: "tool:builtin:read_file",
        kind: "tool",
        name: "read_file",
        provenance: { source: "builtin" },
        scope: { type: "global" },
      }),
    ]);
    expect(registry.resolve("tool", "read_file").winner?.id).toBe(
      "tool:builtin:read_file",
    );
  });

  it("more specific scope wins within one source; ties break by id", () => {
    const registry = new CapabilityRegistry();
    registry.registerAll([
      descriptor({
        id: "rule:workspace:root",
        kind: "rule",
        name: "AGENTS.md",
        scope: { type: "workspace" },
      }),
      descriptor({
        id: "rule:workspace:packages%2Fapi",
        kind: "rule",
        name: "AGENTS.md",
        scope: { type: "directory", path: "packages/api" },
      }),
    ]);
    expect(registry.resolve("rule", "AGENTS.md").winner?.id).toBe(
      "rule:workspace:packages%2Fapi",
    );
  });

  it("disabled winner does not shadow; next eligible wins", () => {
    const registry = new CapabilityRegistry();
    registry.registerAll([
      { ...userSkill(), status: "disabled" as const },
      descriptor(),
    ]);
    expect(registry.resolve("skill", "review").winner?.id).toBe(
      "skill:workspace:review",
    );
    expect(registry.collisions()).toHaveLength(1);
  });

  it("per-kind precedence override is honored", () => {
    const registry = new CapabilityRegistry({
      precedence: { rule: ["workspace", "user"] },
    });
    registry.registerAll([
      descriptor({
        id: "rule:user:style",
        kind: "rule",
        name: "style",
        provenance: { source: "user" },
        scope: { type: "global" },
      }),
      descriptor({ id: "rule:workspace:style", kind: "rule", name: "style" }),
    ]);
    expect(registry.resolve("rule", "style").winner?.id).toBe(
      "rule:workspace:style",
    );
  });

  it("different kinds with the same name do not collide", () => {
    const registry = new CapabilityRegistry();
    registry.registerAll([
      descriptor(),
      descriptor({
        id: "rule:workspace:review",
        kind: "rule",
        name: "review",
      }),
    ]);
    expect(registry.collisions()).toEqual([]);
  });
});

describe("invalidation", () => {
  it.each(["invalidate", "replace"] as const)(
    "%s removes only the winners before the mutation",
    (operation) => {
      const registry = new CapabilityRegistry();
      registry.registerAll([
        descriptor({ id: "winner", provenance: { source: "user" } }),
        descriptor(),
        descriptor({ id: "off", name: "other", status: "disabled" }),
      ]);
      const filter = { onlyEffective: true };
      if (operation === "invalidate") registry.invalidate(filter);
      else registry.replace(filter, []);

      expect(registry.list().map((entry) => entry.descriptor.id)).toEqual([
        "off",
        "skill:workspace:review",
      ]);
    },
  );

  it("invalidate drops only matching descriptors and notifies once", () => {
    const registry = new CapabilityRegistry();
    const listener = vi.fn();
    registry.subscribe(listener);
    registry.registerAll([
      descriptor(),
      descriptor({
        id: "skill:user:other",
        name: "other",
        provenance: { source: "user" },
        scope: { type: "global" },
      }),
    ]);
    listener.mockClear();
    const generationBefore = registry.generation;

    const removed = registry.invalidate({
      kinds: ["skill"],
      sources: ["workspace"],
    });
    expect(removed).toEqual(["skill:workspace:review"]);
    expect(registry.list().map((e) => e.descriptor.id)).toEqual([
      "skill:user:other",
    ]);
    expect(registry.generation).toBe(generationBefore + 1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][0]).toMatchObject({
      type: "invalidated",
      ids: ["skill:workspace:review"],
    });

    // No-op invalidation: no event, no generation bump.
    expect(registry.invalidate({ kinds: ["tool"] })).toEqual([]);
    expect(registry.generation).toBe(generationBefore + 1);
  });

  it("replace atomically reloads one loader slice", () => {
    const registry = new CapabilityRegistry();
    const listener = vi.fn();
    registry.registerAll([
      descriptor(),
      descriptor({
        id: "skill:user:keep",
        name: "keep",
        provenance: { source: "user" },
        scope: { type: "global" },
      }),
    ]);
    registry.subscribe(listener);
    const generationBefore = registry.generation;

    const results = registry.replace(
      { kinds: ["skill"], sources: ["workspace"] },
      [
        descriptor({
          id: "skill:workspace:fresh",
          name: "fresh",
          provenance: { source: "workspace" },
        }),
        descriptor({ id: "", name: "broken" }),
      ],
    );
    expect(results[0].descriptor?.id).toBe("skill:workspace:fresh");
    expect(results[1].descriptor).toBeUndefined();
    // Stale workspace skill is gone even though one fresh entry failed.
    expect(
      registry
        .list()
        .map((e) => e.descriptor.id)
        .sort(),
    ).toEqual(["skill:user:keep", "skill:workspace:fresh"]);
    expect(registry.generation).toBe(generationBefore + 1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][0].type).toBe("replaced");
    expect(registry.snapshot().generation).toBe(registry.generation);
  });

  it("remove and clear emit events; unsubscribe stops them", () => {
    const registry = new CapabilityRegistry();
    const listener = vi.fn();
    const unsubscribe = registry.subscribe(listener);
    registry.register(descriptor());
    expect(registry.remove("skill:workspace:review")).toBe(true);
    expect(registry.remove("skill:workspace:review")).toBe(false);
    unsubscribe();
    registry.register(descriptor());
    registry.clear();
    expect(registry.size).toBe(0);
    expect(listener.mock.calls.map((c) => c[0].type)).toEqual([
      "registered",
      "removed",
    ]);
  });
});

describe("adapters project existing subsystem types", () => {
  it("reports duplicate inline rules without exposing instructions", () => {
    const registry = new CapabilityRegistry();
    const first = ruleCapability({ source: "rules-block", rule: "first" });
    const second = ruleCapability({ source: "rules-block", rule: "second" });
    const [, duplicate] = registry.registerAll([first, second]);
    expect(duplicate.collision?.diagnostic.code).toBe(
      "capability.duplicate-name",
    );
    expect(duplicate.replaced).toBe(false);
    expect(JSON.stringify(first)).not.toContain("first");
    expect(registry.register(first).replaced).toBe(true);
  });

  it("isolates same-name directory rules across siblings and roots", () => {
    const registry = new CapabilityRegistry();
    const inline = { source: "rules-block" as const, rule: "instructions" };
    const scoped = (workspaceRoot: string, path: string) =>
      ruleCapability({
        source: "agentFile",
        sourceFile: `${workspaceRoot}/${path}/AGENTS.md`,
        scopeDirectory: path,
        scopeWorkspaceDirectory: workspaceRoot,
        rule: "instructions",
      });
    registry.registerAll([
      scoped("/one", "api"),
      scoped("/one", "ui"),
      scoped("/two", "api"),
      ruleCapability(inline, { scope: { type: "directory", path: "/one" } }),
      ruleCapability(inline, { scope: { type: "directory", path: "/two" } }),
    ]);
    expect(registry.list({ onlyEffective: true })).toHaveLength(5);
    expect(registry.collisions()).toEqual([]);
  });

  it("keeps MCP server and function name boundaries in tool ids", () => {
    const id = (serverId: string, originalFunctionName: string) =>
      toolCapability(
        {
          type: "function",
          function: { name: "search", description: "Search" },
          displayTitle: "Search",
          readonly: true,
          group: "mcp",
          originalFunctionName,
        },
        { serverId },
      ).id;
    expect(id("a/b", "c")).not.toBe(id("a", "b/c"));
    expect(id("a/b", "c")).not.toBe(id("a%2Fb", "c"));
    expect(id("srv", "search")).toBe("tool:mcp-server:srv%2Fsearch");
  });

  it("skill / rule", () => {
    const skill = skillCapability(
      {
        name: "review",
        description: "Review",
        path: ".claude/skills/review/SKILL.md",
        content: "...",
        files: [],
      },
      { source: "workspace", origin: ".claude/skills" },
    );
    expect(skill).toMatchObject({
      kind: "skill",
      name: "review",
      provenance: { source: "workspace", origin: ".claude/skills" },
    });

    const rule = ruleCapability({
      rule: "Be terse",
      source: "agentFile",
      sourceFile: "file:///ws/AGENTS.md",
      alwaysApply: true,
    });
    expect(rule.provenance.source).toBe("workspace");
    expect(rule.name).toBe("AGENTS.md");
    expect(rule.metadata).toMatchObject({ alwaysApply: true });
  });

  it("mcp server: trust is metadata only, secrets never copied", () => {
    const projected = mcpServerCapability({
      id: "srv1",
      name: "github",
      origin: "workspace-mcp-json",
      sourceFile: ".mcp.json",
      status: "untrusted",
      trust: "untrusted",
      fingerprint: "mcp-fp-v2:abc",
      enabled: true,
      editable: true,
      transport: "stdio",
      command: "npx",
      env: { TOKEN: "secret-value" },
      apiKey: "secret-value",
      tools: [],
      prompts: [],
      resources: [],
      errors: [],
      infos: [],
      isProtectedResource: false,
    });
    expect(projected.provenance).toMatchObject({
      source: "workspace",
      origin: "workspace-mcp-json",
      fingerprint: "mcp-fp-v2:abc",
    });
    expect(projected.metadata).toMatchObject({ trust: "untrusted" });
    expect(JSON.stringify(projected)).not.toContain("secret-value");
  });

  it("tool: builtin vs MCP attribution, model-facing name preserved", () => {
    const builtin = toolCapability({
      type: "function",
      function: {
        name: "read_file",
        description: "Read",
        parameters: { type: "object", required: ["path"] },
      },
      defaultToolPolicy: "disabled",
      displayTitle: "Read file",
      readonly: true,
      group: "Built-In",
    });
    expect(builtin.id).toBe("tool:builtin:read_file");
    expect(builtin.inputSchema).toEqual({ type: "object", required: ["path"] });
    expect(builtin.metadata?.defaultToolPolicy).toBe("disabled");

    const mcp = toolCapability(
      {
        type: "function",
        function: { name: "github_search", description: "Search" },
        displayTitle: "github search",
        readonly: false,
        group: "github",
        originalFunctionName: "search",
        uri: "mcp://srv1/search",
      },
      { serverId: "srv1" },
    );
    expect(mcp.name).toBe("github_search");
    expect(mcp.provenance).toMatchObject({
      source: "mcp-server",
      serverId: "srv1",
    });
    expect(mcp.scope).toEqual({ type: "server", serverId: "srv1" });
  });
});
