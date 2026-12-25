# Capability metadata/discovery contract (P0.2)

Minimal shared contract so Skills (#60), rules/AGENTS.md (#61), MCP
servers (#62), and tools/context (#64) can be discovered, listed,
filtered, validated, collision-checked, and invalidated consistently —
without a universal execution abstraction and without a second tool
registry.

Existing subsystems remain the source of truth and keep their loaders,
executors, and security paths:

| Kind               | Source of truth today                                             |
| ------------------ | ----------------------------------------------------------------- |
| `skill`            | `backend/config/markdown/loadMarkdownSkills.ts` (`Skill`)         |
| `rule`             | `backend/config/markdown/loadMarkdownRules.ts` (`RuleWithSource`) |
| `mcp-server`       | `backend/context/mcp/` (`ManagedMcpServer`, trust/fingerprint)    |
| `tool`             | `backend/tools/` (`Tool`, `callTool`, permissions)                |
| `context-provider` | context providers (`ContextProviderDescription`)                  |

This module only stores projected `CapabilityDescriptor`s. Registering,
listing, or winning a collision grants nothing: no trust, no permission,
no executability. Tool calls still go through `backend/tools` authorization;
MCP workspace trust/fingerprinting is unchanged.

## API

```ts
import {
  CapabilityRegistry,
  makeCapabilityId,
  validateCapabilityDescriptor,
  skillCapability,
  ruleCapability,
  mcpServerCapability,
  toolCapability,
  contextProviderCapability,
} from "../capabilities"; // adjust relative path

const registry = new CapabilityRegistry();
registry.register(
  skillCapability(skill, { source: "workspace", origin: ".claude/skills" }),
);
registry.list({ kinds: ["skill"], onlyEffective: true }); // CapabilityEntry[]
registry.resolve("skill", "review"); // { winner, shadowed, collision }
registry.collisions(); // duplicate groups with diagnostics
registry.invalidate({ kinds: ["skill"], sources: ["workspace"] }); // watcher hook
registry.replace(filter, freshDescriptors); // atomic loader reload
registry.subscribe((e) => {
  /* e.generation is a cache key */
});
```

Descriptor fields: stable `id` (build with `makeCapabilityId(kind,
source, localId)`), `kind`, `name`, optional adapter-normalized
`lookupKey`, `description`, `tags`, `provenance`
(`source`/`origin`/`location`/`serverId`/`version`/`fingerprint`),
`scope` (`global` | `workspace` | `directory` | `server`), `status`
(`enabled`/`disabled`), `validation` (`valid`/`invalid`/`unknown` +
diagnostics), and scalar non-secret `metadata`.

Sources: `builtin`, `user`, `config`, `git`, `mcp-server`, `workspace`,
`unknown`. Existing vocabularies map onto these (McpServerOrigin
`global` to `user`, `workspace-*` to `workspace`, etc.) while the
original string is preserved in `provenance.origin`.

## Collision / precedence

Collision group = `(kind, lookupKey ?? name)`, compared exactly;
adapters own normalization. Default precedence, most-trusted first:

`builtin` > `user` > `config` > `git` > `mcp-server` > `workspace` >
`unknown`

User content wins over workspace content, so workspace files cannot
silently shadow the user's own, and MCP/workspace tools cannot shadow
built-ins. Within one source, more specific scope wins
(`directory` > `server` > `workspace` > `global`); remaining ties break
by location then id — never insertion order, so loader completion order
cannot change the winner. Disabled or validation-`invalid` descriptors
are stored for diagnostics but never win and never shadow others.
Per-kind precedence can be overridden in `CapabilityRegistryOptions`;
do not weaken it for executable kinds.

Duplicates are always reported (`collisions()`, `resolve().collision`,
`list()` entries carry `effective`/`shadowedBy`), never silently picked.

## Validation

`validateCapabilityDescriptor(unknown)` structurally validates a
descriptor and returns `CapabilityDiagnostic[]` with stable codes
(`capability.missing-id`, `capability.invalid-kind`, …). Errors mean
the registry refuses to store it; warnings (missing description,
unknown source) do not block. This is separate from the subsystem
validation state carried in `descriptor.validation`.

## Invalidation

Loaders own change detection (file watchers, config reload, MCP server
lifecycle) and call `invalidate(filter)` or, preferably,
`replace(filter, fresh)` for an atomic slice reload as one generation
bump. `generation`/`snapshot()` give context/cache consumers a key that
changes exactly when the registry changes. Subscribers receive
`registered` / `removed` / `invalidated` / `replaced` events.

## Security notes

- Descriptors must never contain secrets: no tokens, env values, or
  headers in `metadata`, `location`, `version`, or `fingerprint`.
  `mcpServerCapability` copies only the non-secret `mcp-fp-v2:`
  fingerprint and carries trust state as display metadata.
- Instructions/Skills represented here remain model context, not a
  security boundary; runtime permissions stay authoritative.
- No execution surface exists here by design. Do not add `execute`,
  `invoke`, or permission fields to the descriptor; extend the owning
  subsystem instead.
