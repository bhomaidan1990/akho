/**
 * Pure projections from existing subsystem types to capability
 * descriptors (P0.2, PR #59). Type-only imports from backend/index.d.ts:
 * no loader, executor, or security behavior changes, and no runtime
 * coupling. Consumers (#60 Skills, #61 rules, #62 MCP, #64 tools) call
 * these after their existing loaders run, then register the result.
 */
import { createHash } from "crypto";

import type {
  ContextProviderDescription,
  ManagedMcpServer,
  RuleWithSource,
  Skill,
  Tool,
} from "..";
import { BUILT_IN_GROUP_NAME } from "@continuedev/shared/tools/builtIn";
import {
  CapabilityDescriptor,
  CapabilityScope,
  CapabilitySource,
  CapabilityStatus,
  CapabilityValidation,
  makeCapabilityId,
} from "./types";

const VALID: CapabilityValidation = { state: "valid", diagnostics: [] };

export interface SkillCapabilityOptions {
  /** Which discovery root the skill came from; Skill itself lacks this. */
  source: CapabilitySource;
  scope?: CapabilityScope;
  /** e.g. ".continue/skills", ".claude/skills", ".agents/skills". */
  origin?: string;
  status?: CapabilityStatus;
  validation?: CapabilityValidation;
}

export function skillCapability(
  skill: Skill,
  options: SkillCapabilityOptions,
): CapabilityDescriptor {
  const location = skill.directory ?? skill.path;
  return {
    id: makeCapabilityId("skill", options.source, location || skill.name),
    kind: "skill",
    name: skill.name,
    description: skill.description,
    provenance: {
      source: options.source,
      origin: options.origin,
      location,
    },
    scope: options.scope ?? { type: "workspace" },
    status: options.status ?? "enabled",
    validation: options.validation ?? VALID,
    metadata: skill.license ? { license: skill.license } : undefined,
  };
}

const RULE_SOURCE_MAP: Record<RuleWithSource["source"], CapabilitySource> = {
  "default-chat": "builtin",
  "default-plan": "builtin",
  "default-agent": "builtin",
  "model-options-chat": "config",
  "model-options-plan": "config",
  "model-options-agent": "config",
  "rules-block": "workspace",
  "colocated-markdown": "workspace",
  "json-systemMessage": "config",
  ".continuerules": "workspace",
  agentFile: "workspace",
};

export interface RuleCapabilityOptions {
  /** Override when the loader knows better (e.g. global rules dir). */
  source?: CapabilitySource;
  /** Directory scope for nested AGENTS.md (P0.4); defaults to workspace. */
  scope?: CapabilityScope;
  status?: CapabilityStatus;
  validation?: CapabilityValidation;
}

export function ruleCapability(
  rule: RuleWithSource,
  options: RuleCapabilityOptions = {},
): CapabilityDescriptor {
  const source = options.source ?? RULE_SOURCE_MAP[rule.source];
  const name =
    rule.name ?? rule.slug ?? rule.sourceFile?.split("/").pop() ?? rule.source;
  const scope: CapabilityScope =
    options.scope ??
    (rule.scopeDirectory
      ? {
          type: "directory",
          path: rule.scopeDirectory,
          workspaceRoot: rule.scopeWorkspaceDirectory,
        }
      : { type: "workspace" });
  const lookupKey =
    scope.type === "directory"
      ? JSON.stringify([
          scope.workspaceRoot,
          scope.path,
          (rule.slug ?? name).trim(),
        ])
      : rule.slug;
  let localId = rule.sourceFile ?? `${rule.source}:${name}`;
  if (
    !rule.sourceFile &&
    (rule.source === "rules-block" || scope.type === "directory")
  ) {
    const digest = createHash("sha256")
      .update(lookupKey ?? "")
      .update(JSON.stringify(rule, Object.keys(rule).sort()))
      .digest("hex");
    localId = `${rule.source}:${digest}`;
  }
  const metadata: Record<string, string | number | boolean> = {
    ruleSource: rule.source,
  };
  if (rule.alwaysApply !== undefined) {
    metadata.alwaysApply = rule.alwaysApply;
  }
  if (rule.invokable !== undefined) metadata.invokable = rule.invokable;
  if (rule.globs !== undefined) {
    metadata.globs = Array.isArray(rule.globs)
      ? rule.globs.join(",")
      : rule.globs;
  }
  return {
    id: makeCapabilityId("rule", source, localId),
    kind: "rule",
    name,
    lookupKey,
    description: rule.description,
    provenance: { source, origin: rule.source, location: rule.sourceFile },
    scope,
    status: options.status ?? "enabled",
    validation: options.validation ?? VALID,
    metadata,
  };
}

const MCP_ORIGIN_MAP: Record<ManagedMcpServer["origin"], CapabilitySource> = {
  global: "user",
  "workspace-continue": "workspace",
  "workspace-mcp-json": "workspace",
  "workspace-cursor": "workspace",
  "workspace-config": "workspace",
  config: "config",
  unknown: "unknown",
};

/**
 * MCP server projection. Trust state is carried as display metadata
 * only: registration here neither grants nor records trust, and the
 * fingerprint is the existing non-secret mcp-fp-v2 value. Env/headers/
 * apiKey are deliberately never copied into the descriptor.
 */
export function mcpServerCapability(
  server: ManagedMcpServer,
): CapabilityDescriptor {
  const source = MCP_ORIGIN_MAP[server.origin];
  const hasErrors = server.errors.length > 0;
  return {
    id: makeCapabilityId("mcp-server", source, server.id),
    kind: "mcp-server",
    name: server.name,
    provenance: {
      source,
      origin: server.origin,
      location: server.sourceFile,
      serverId: server.id,
      fingerprint: server.fingerprint,
    },
    scope: source === "workspace" ? { type: "workspace" } : { type: "global" },
    status: server.enabled ? "enabled" : "disabled",
    validation: hasErrors
      ? {
          state: "invalid",
          diagnostics: server.errors.map((message) => ({
            code: "capability.mcp-server-error",
            message,
            severity: "error" as const,
          })),
        }
      : { state: "unknown", diagnostics: [] },
    metadata: {
      trust: server.trust,
      transport: server.transport,
      connectionStatus: server.status,
      toolCount: server.tools.length,
    },
  };
}

export interface ToolCapabilityOptions {
  /** Override inferred source; required to attribute an MCP tool. */
  source?: CapabilitySource;
  /** Owning MCP server id for MCP tools (Tool itself only has group). */
  serverId?: string;
  status?: CapabilityStatus;
  validation?: CapabilityValidation;
}

/**
 * Tool projection for discovery only. Execution stays in backend/tools
 * callTool with its existing permission path; the model-facing
 * function.name is preserved verbatim as the descriptor name.
 */
export function toolCapability(
  tool: Tool,
  options: ToolCapabilityOptions = {},
): CapabilityDescriptor {
  const isBuiltin = tool.group === BUILT_IN_GROUP_NAME;
  const source =
    options.source ??
    (isBuiltin
      ? "builtin"
      : tool.originalFunctionName
        ? "mcp-server"
        : "unknown");
  const localId =
    source === "mcp-server"
      ? `${encodeURIComponent(options.serverId ?? tool.group)}/${encodeURIComponent(tool.originalFunctionName ?? tool.function.name)}`
      : tool.function.name;
  return {
    id: makeCapabilityId("tool", source, localId),
    kind: "tool",
    name: tool.function.name,
    description: tool.function.description ?? tool.displayTitle,
    inputSchema: tool.function.parameters,
    provenance: {
      source,
      origin: tool.group,
      location: tool.uri,
      serverId: options.serverId,
    },
    scope: options.serverId
      ? { type: "server", serverId: options.serverId }
      : { type: "global" },
    status: options.status ?? "enabled",
    validation: options.validation ?? VALID,
    metadata: {
      group: tool.group,
      readonly: tool.readonly,
      ...(tool.defaultToolPolicy
        ? { defaultToolPolicy: tool.defaultToolPolicy }
        : {}),
      ...(tool.originalFunctionName
        ? { originalFunctionName: tool.originalFunctionName }
        : {}),
    },
  };
}

export function contextProviderCapability(
  provider: ContextProviderDescription,
  options: { source?: CapabilitySource } = {},
): CapabilityDescriptor {
  const source = options.source ?? "builtin";
  return {
    id: makeCapabilityId("context-provider", source, provider.title),
    kind: "context-provider",
    name: provider.title,
    description: provider.description,
    provenance: { source, origin: provider.type },
    scope: { type: "global" },
    status: "enabled",
    validation: VALID,
    metadata: { displayTitle: provider.displayTitle },
  };
}
