/**
 * Live discovery entry points (P0.2), contributed by Grok and adapted to
 * the existing descriptor/registry contract in this PR.
 *
 * These helpers call the existing loaders and project their results into
 * CapabilityDescriptors via adapters.ts. They never execute tools, grant
 * permissions, record MCP trust, or replace the underlying loaders;
 * discovery remains separate from invocation/authorization.
 */
import type { ConfigDependentToolParams, GetTool, IDE, Tool } from "..";
import { loadMarkdownSkills } from "../config/markdown/loadMarkdownSkills";
import { MCPManagerSingleton } from "../context/mcp/MCPManagerSingleton";
import {
  getBaseToolDefinitions,
  getConfigDependentToolDefinitions,
} from "../tools";
import { skillCapability, toolCapability } from "./adapters";
import {
  CapabilityCollision,
  CapabilityEntry,
  CapabilityFilter,
  CapabilityRegistry,
} from "./registry";
import { CapabilityDescriptor, makeCapabilityId } from "./types";

/**
 * Project loaded Skills into descriptors. Load errors surface
 * as invalid descriptors with diagnostics instead of being dropped.
 */
export async function discoverSkills(
  ide: IDE,
): Promise<CapabilityDescriptor[]> {
  const { skills, errors } = await loadMarkdownSkills(ide, {
    includeContent: false,
  });
  const descriptors = skills.map((skill) =>
    skillCapability(skill, {
      source: skill.scope ?? "unknown",
      scope:
        skill.scope === "user" ? { type: "global" } : { type: "workspace" },
    }),
  );
  errors.forEach((error, index) => {
    descriptors.push({
      id: makeCapabilityId("skill", "unknown", `load-error-${index}`),
      kind: "skill",
      name: "(load error)",
      description: error.message,
      provenance: { source: "unknown" },
      scope: { type: "global" },
      status: "enabled",
      validation: {
        state: "invalid",
        diagnostics: [
          {
            code: "capability.skill-load-error",
            message: error.message,
            severity: "error",
          },
        ],
      },
    });
  });
  return descriptors;
}

/**
 * Project built-in + config-dependent tools into descriptors. Base tool
 * definitions are GetTool factories and must be invoked with params to
 * obtain Tool objects; no tool itself is executed.
 */
export async function discoverTools(
  params: ConfigDependentToolParams,
): Promise<CapabilityDescriptor[]> {
  const [base, configDependent] = await Promise.all([
    Promise.all(
      // Base definitions mix Tool objects and GetTool factories.
      (getBaseToolDefinitions() as (Tool | GetTool)[]).map((definition) =>
        typeof definition === "function" ? definition(params) : definition,
      ),
    ),
    getConfigDependentToolDefinitions(params),
  ]);
  return [...base, ...configDependent].map((tool) => toolCapability(tool));
}

export interface McpConnectionLike {
  status: string;
}

/**
 * Project current MCP server connections into descriptors. Connection
 * status is display metadata only; this neither grants nor records
 * workspace trust and copies no secrets.
 */
export function discoverMcpServers(
  connections: ReadonlyMap<
    string,
    McpConnectionLike
  > = MCPManagerSingleton.getInstance().getAdapters(),
): CapabilityDescriptor[] {
  return [...connections.entries()].map(([id, connection]) => ({
    id: makeCapabilityId("mcp-server", "mcp-server", id),
    kind: "mcp-server" as const,
    name: id,
    description: `MCP server (${connection.status})`,
    provenance: { source: "mcp-server" as const, serverId: id },
    scope: { type: "server" as const, serverId: id },
    status:
      connection.status === "disabled"
        ? ("disabled" as const)
        : ("enabled" as const),
    validation:
      connection.status === "error"
        ? {
            state: "invalid" as const,
            diagnostics: [
              {
                code: "capability.mcp-server-error",
                message: `Server status: ${connection.status}`,
                severity: "error" as const,
              },
            ],
          }
        : connection.status === "connected"
          ? { state: "valid" as const, diagnostics: [] }
          : { state: "unknown" as const, diagnostics: [] },
    metadata: { connectionStatus: connection.status },
  }));
}

export interface ListCapabilitiesResult {
  entries: CapabilityEntry[];
  collisions: CapabilityCollision[];
}

/**
 * Unified discovery: Skills + tools + MCP servers, registered into a
 * fresh CapabilityRegistry so filtering, deterministic collision
 * resolution, and effective/shadowed marking use the shared contract.
 */
export async function listCapabilities(
  params: ConfigDependentToolParams,
  filter: CapabilityFilter = {},
  connections?: ReadonlyMap<string, McpConnectionLike>,
): Promise<ListCapabilitiesResult> {
  const [skills, tools] = await Promise.all([
    discoverSkills(params.ide),
    discoverTools(params),
  ]);
  const registry = new CapabilityRegistry();
  registry.registerAll([
    ...skills,
    ...tools,
    ...discoverMcpServers(connections),
  ]);
  return { entries: registry.list(filter), collisions: registry.collisions() };
}
