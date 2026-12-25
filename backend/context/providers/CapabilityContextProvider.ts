import { createHash } from "crypto";
import type {
  ContextItem,
  ContextProviderDescription,
  ContextProviderExtras,
  ContextSubmenuItem,
  ContinueConfig,
  IDE,
  LoadSubmenuItemsArgs,
  Tool,
} from "../..";
import { BaseContextProvider } from "..";
import {
  contextProviderCapability,
  ruleCapability,
  toolCapability,
} from "../../capabilities/adapters";
import {
  discoverMcpServers,
  discoverSkills,
  discoverTools,
} from "../../capabilities/discovery";
import { CapabilityRegistry } from "../../capabilities/registry";
import type { CapabilityEntry } from "../../capabilities/registry";
import { makeCapabilityId } from "../../capabilities/types";
import type { CapabilityDescriptor } from "../../capabilities/types";
import { decodeMCPToolUri } from "../../tools/callTool";
import { MCPManagerSingleton } from "../mcp/MCPManagerSingleton";
import MCPContextProvider from "./MCPContextProvider";
import { capabilityEntryToContextItem } from "../capabilityContext";

/**
 * Project an already-configured tool into metadata. MCP identity comes from
 * the canonical URI codec and is accepted only for a currently connected
 * server. Display/group names are mutable and are never used as identity.
 */
function configuredToolCapability(
  tool: Tool,
  availableMcpServerIds: ReadonlySet<string>,
): CapabilityDescriptor | undefined {
  if (tool.uri?.startsWith("mcp://")) {
    try {
      const decoded = decodeMCPToolUri(tool.uri);
      if (
        !decoded ||
        !decoded[0] ||
        !decoded[1] ||
        (tool.originalFunctionName &&
          decoded[1] !== tool.originalFunctionName) ||
        !availableMcpServerIds.has(decoded[0])
      ) {
        return undefined;
      }
      return toolCapability(tool, {
        source: "mcp-server",
        serverId: decoded[0],
      });
    } catch {
      return undefined;
    }
  }
  if (tool.originalFunctionName) {
    return undefined;
  }
  return toolCapability(tool);
}

function mcpResourceCapability(
  serverId: string,
  uri: string,
  name: string,
  description: string | undefined,
  kind: "resource" | "resource-template",
): CapabilityDescriptor | undefined {
  if (!uri || !name.trim()) {
    return undefined;
  }

  return {
    id: makeCapabilityId(
      "context-provider",
      "mcp-server",
      `resource:${createHash("sha256")
        .update(JSON.stringify([serverId, kind, uri]))
        .digest("hex")}`,
    ),
    kind: "context-provider",
    name,
    description: description ?? name,
    provenance: {
      source: "mcp-server",
      origin: `mcp-${serverId}:${kind}`,
      location: uri,
      serverId,
    },
    scope: { type: "server", serverId },
    status: "enabled",
    validation: { state: "valid", diagnostics: [] },
    metadata: {
      resource: true,
      resourceTemplate: kind === "resource-template",
    },
  };
}

/**
 * Build a fresh point-in-time capability view from existing subsystem
 * loaders/config. Tool discovery uses the P0.2 discovery API for built-in
 * and config-dependent tools, then adds runtime-configured tools. No tool
 * is invoked and no authorization decision is made.
 *
 * No additional capability cache is retained: each request re-discovers
 * current config, Skills, rules, and tools.
 *
 * MCP resource metadata is projected from the stable P0.5/P0.6 adapter
 * snapshots on each request. The adapter owns pagination and list_changed
 * refresh; this provider does not duplicate protocol or resource loaders.
 */
async function discoverContextCapabilities(
  config: ContinueConfig,
  ide: IDE,
): Promise<CapabilityEntry[]> {
  const [skills, isRemote] = await Promise.all([
    discoverSkills(ide),
    ide.isWorkspaceRemote(),
  ]);

  const mcpServers = discoverMcpServers();
  const availableMcpServerIds = new Set(
    mcpServers
      .filter(
        (server) =>
          server.status === "enabled" && server.validation.state === "valid",
      )
      .map((server) => server.provenance.serverId)
      .filter((serverId): serverId is string => Boolean(serverId)),
  );
  const mcpProviders = config.contextProviders.filter(
    (provider): provider is MCPContextProvider =>
      provider instanceof MCPContextProvider &&
      availableMcpServerIds.has(
        provider.description.title.slice("mcp-".length),
      ),
  );

  const discoveredTools = await discoverTools({
    rules: config.rules,
    enableExperimentalTools:
      config.experimental?.enableExperimentalTools ?? false,
    enableSkillCatalog: config.experimental?.enableSkillCatalog,
    enableSubagentsPhaseA: config.experimental?.enableSubagentsPhaseA ?? false,
    enableSubagentsPhaseB: config.experimental?.enableSubagentsPhaseB ?? false,
    enableSubagentsPhaseC: config.experimental?.enableSubagentsPhaseC ?? false,
    isRemote,
    modelName: config.selectedModelByRole?.chat?.model,
    ide,
  });

  // Prefer the runtime-configured descriptor when P0.2 discovery and the
  // assembled config expose the same tool identity.
  const toolsById = new Map<string, CapabilityDescriptor>();
  for (const descriptor of discoveredTools) {
    toolsById.set(descriptor.id, descriptor);
  }
  for (const tool of config.tools) {
    const descriptor = configuredToolCapability(tool, availableMcpServerIds);
    if (descriptor) {
      toolsById.set(descriptor.id, descriptor);
    }
  }

  const descriptors = [
    ...skills,
    ...mcpServers.filter((server) =>
      availableMcpServerIds.has(server.provenance.serverId ?? ""),
    ),
    ...config.rules.map((rule) => ruleCapability(rule)),
    ...toolsById.values(),
    ...config.contextProviders
      .filter(
        (provider) =>
          provider.description.title !== "capabilities" &&
          !(provider instanceof MCPContextProvider),
      )
      .map((provider) => contextProviderCapability(provider.description)),
    ...mcpProviders.map((provider) => {
      const serverId = provider.description.title.slice("mcp-".length);
      const descriptor = contextProviderCapability(provider.description, {
        source: "mcp-server",
      });
      return {
        ...descriptor,
        provenance: { ...descriptor.provenance, serverId },
        scope: { type: "server" as const, serverId },
      };
    }),
  ];

  // Read the current adapter snapshots on every request. P0.6 updates these
  // arrays after paginated discovery and list_changed notifications.
  const resourceDescriptors = [
    ...MCPManagerSingleton.getInstance().getAdapters().entries(),
  ].flatMap(([serverId, adapter]) => {
    if (
      !availableMcpServerIds.has(serverId) ||
      adapter.status !== "connected"
    ) {
      return [];
    }

    return [
      ...adapter.resources
        .map((resource) =>
          mcpResourceCapability(
            serverId,
            resource.uri,
            resource.name,
            resource.description,
            "resource",
          ),
        )
        .filter(
          (descriptor): descriptor is CapabilityDescriptor =>
            descriptor !== undefined,
        ),
      ...adapter.resourceTemplates
        .map((template) =>
          mcpResourceCapability(
            serverId,
            template.uriTemplate,
            template.name,
            template.description,
            "resource-template",
          ),
        )
        .filter(
          (descriptor): descriptor is CapabilityDescriptor =>
            descriptor !== undefined,
        ),
    ];
  });

  const registry = new CapabilityRegistry();
  registry.registerAll([...descriptors, ...resourceDescriptors]);

  // The registry retains disabled/invalid entries for diagnostics, but
  // context discovery must not expose disabled or invalid capabilities.
  // "unknown" validation is retained for legacy providers with no validator.
  return registry.list({
    statuses: ["enabled"],
    validationStates: ["valid", "unknown"],
  });
}

class CapabilityContextProvider extends BaseContextProvider {
  static description: ContextProviderDescription = {
    title: "capabilities",
    displayTitle: "Capabilities",
    description:
      "Discover Skills, scoped rules, tools, MCP servers/resources, and context providers",
    type: "submenu",
    renderInlineAs: "",
  };

  override get description(): ContextProviderDescription {
    return CapabilityContextProvider.description;
  }

  async loadSubmenuItems(
    args: LoadSubmenuItemsArgs,
  ): Promise<ContextSubmenuItem[]> {
    const entries = await discoverContextCapabilities(args.config, args.ide);

    return entries.map(({ descriptor, effective, shadowedBy }) => ({
      id: descriptor.id,
      title: `${descriptor.kind}: ${descriptor.name}`,
      description: [
        descriptor.provenance.source,
        descriptor.description,
        effective ? "effective" : shadowedBy ? "shadowed" : "not effective",
      ]
        .filter(Boolean)
        .join(" · "),
      metadata: {
        kind: descriptor.kind,
        name: descriptor.name,
        ...(descriptor.kind === "rule" &&
          descriptor.scope.type === "directory" && {
            ruleFile: descriptor.provenance.location,
          }),
        ...(descriptor.kind === "tool" && {
          group: descriptor.metadata?.group,
          disabledByDefault:
            descriptor.metadata?.defaultToolPolicy === "disabled",
        }),
        source: descriptor.provenance.source,
        scope: descriptor.scope,
        effective,
        shadowedBy,
      },
    }));
  }

  async getContextItems(
    query: string,
    extras: ContextProviderExtras,
  ): Promise<ContextItem[]> {
    const entries = await discoverContextCapabilities(
      extras.config,
      extras.ide,
    );
    const entry = entries.find(({ descriptor }) => descriptor.id === query);
    if (!entry) {
      return [];
    }

    const item = capabilityEntryToContextItem(entry, (content) =>
      extras.llm.countTokens(content),
    );
    return item ? [item] : [];
  }
}

export default CapabilityContextProvider;
