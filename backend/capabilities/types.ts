/**
 * Shared capability metadata/discovery contract (P0.2, PR #59).
 *
 * This module is metadata only. It deliberately has no execution,
 * authorization, loading, or transport surface: Skills, rules,
 * MCP servers, tools, and context providers keep their existing loaders,
 * executors, and security paths, and merely *project* a descriptor here
 * (see adapters.ts) so discovery, collision reporting, and invalidation
 * behave consistently across subsystems.
 *
 * Security invariants:
 * - A descriptor grants nothing. Being listed, valid, enabled, or the
 *   collision winner never implies trust, permission, or executability;
 *   existing tool authorization / MCP workspace trust stay authoritative.
 * - Descriptors must never carry secrets. `fingerprint`, `version`,
 *   `location`, and `metadata` are for display/diagnostics only (e.g. the
 *   MCP `mcp-fp-v2:` fingerprint, which by construction excludes secret
 *   values). Do not put tokens, env values, or headers here.
 * - Untrusted (workspace) content cannot shadow trusted content by
 *   default: see DEFAULT_CAPABILITY_PRECEDENCE in registry.ts.
 */

export const CAPABILITY_KINDS = [
  "skill",
  "rule",
  "mcp-server",
  "tool",
  "context-provider",
] as const;
export type CapabilityKind = (typeof CAPABILITY_KINDS)[number];

/**
 * Where a capability came from, coarse-grained enough to drive default
 * precedence. Loader-specific detail belongs in `provenance.origin`
 * (e.g. "workspace-mcp-json", "agentFile", ".claude/skills").
 *
 * Mapping from existing vocabularies:
 * - McpServerOrigin "global" -> "user"
 * - McpServerOrigin "workspace-*" -> "workspace"
 * - McpServerOrigin "config", RuleSource "json-systemMessage" /
 *   "model-options-*" -> "config"
 * - RuleSource "default-*", built-in tools -> "builtin"
 * - Tools/prompts/resources exposed by a connected MCP server -> "mcp-server"
 */
export const CAPABILITY_SOURCES = [
  "builtin",
  "user",
  "config",
  "git",
  "mcp-server",
  "workspace",
  "unknown",
] as const;
export type CapabilitySource = (typeof CAPABILITY_SOURCES)[number];

/**
 * Applicability scope. `directory` is for path-scoped instructions
 * (P0.4); `server` is for capabilities owned by one MCP server (P0.5/7).
 * Scope describes where a capability applies, not who may use it.
 */
export type CapabilityScope =
  | { type: "global" }
  | { type: "workspace"; workspaceRoot?: string }
  | { type: "directory"; path: string; workspaceRoot?: string }
  | { type: "server"; serverId: string };

export type CapabilityScopeType = CapabilityScope["type"];

export interface CapabilityProvenance {
  source: CapabilitySource;
  /** Loader-specific origin string, preserved verbatim for diagnostics. */
  origin?: string;
  /** File path/URI or other location the capability was loaded from. */
  location?: string;
  /** Owning MCP server id, when source is "mcp-server" or scope is server. */
  serverId?: string;
  /** Non-secret version string, when the subsystem has one. */
  version?: string;
  /** Non-secret fingerprint (e.g. MCP server fingerprint), when available. */
  fingerprint?: string;
}

/** Enabled/disabled is user/config state, independent of validity. */
export type CapabilityStatus = "enabled" | "disabled";

export type CapabilityValidationState = "valid" | "invalid" | "unknown";

export interface CapabilityDiagnostic {
  /** Stable machine-readable code, e.g. "capability.duplicate-name". */
  code: string;
  message: string;
  severity: "error" | "warning";
  /** Descriptor field the diagnostic refers to, when applicable. */
  field?: string;
}

export interface CapabilityValidation {
  state: CapabilityValidationState;
  diagnostics: CapabilityDiagnostic[];
}

export interface CapabilityDescriptor {
  /**
   * Stable, unique identity of this provenance instance. Build it with
   * makeCapabilityId() unless the subsystem already has a stable id.
   * Re-registering the same id replaces the previous descriptor (that is
   * the reload path); two different provenances of the "same" capability
   * must have different ids and collide on name instead.
   */
  id: string;
  kind: CapabilityKind;
  /**
   * Human/model-facing name (skill name, tool function.name, ...).
   * Collision groups are (kind, lookupKey ?? name).
   */
  name: string;
  /**
   * Adapter-normalized collision/lookup key when the subsystem's lookup
   * is not exact-name (e.g. a subsystem looks up by slugified name). Adapters
   * own normalization; the registry compares keys exactly.
   */
  lookupKey?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  tags?: string[];
  provenance: CapabilityProvenance;
  scope: CapabilityScope;
  status: CapabilityStatus;
  validation: CapabilityValidation;
  /**
   * Adapter-specific, non-secret scalar facts for display/diagnostics
   * (e.g. MCP trust state/transport, rule alwaysApply, tool readonly).
   * Never secrets, never instructions, never permission grants.
   */
  metadata?: Record<string, string | number | boolean>;
}

/** Collision/lookup key of a descriptor within its kind. */
export function capabilityLookupKey(
  descriptor: Pick<CapabilityDescriptor, "name" | "lookupKey">,
): string {
  return (descriptor.lookupKey ?? descriptor.name).trim();
}

/**
 * Canonical stable id: `<kind>:<source>:<localId>` with the local id
 * URI-escaped so paths/server ids containing ":" or "/" stay unambiguous.
 * Simple names stay readable: `tool:builtin:read_file`,
 * `skill:workspace:my-skill`.
 */
export function makeCapabilityId(
  kind: CapabilityKind,
  source: CapabilitySource,
  localId: string,
): string {
  const trimmed = localId.trim();
  if (!trimmed) {
    throw new Error("makeCapabilityId: localId must be non-empty");
  }
  return `${kind}:${source}:${encodeURIComponent(trimmed)}`;
}

const MAX_ID_LENGTH = 512;
const MAX_NAME_LENGTH = 256;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function err(
  code: string,
  message: string,
  field: string,
): CapabilityDiagnostic {
  return { code, message, severity: "error", field };
}

type PartialDescriptor = Partial<CapabilityDescriptor>;

function validateProvenance(
  d: PartialDescriptor,
  diagnostics: CapabilityDiagnostic[],
): void {
  if (!isRecord(d.provenance)) {
    diagnostics.push(
      err(
        "capability.missing-provenance",
        "provenance with a source is required",
        "provenance",
      ),
    );
  } else if (
    typeof d.provenance.source !== "string" ||
    !(CAPABILITY_SOURCES as readonly string[]).includes(d.provenance.source)
  ) {
    diagnostics.push(
      err(
        "capability.invalid-source",
        `provenance.source must be one of: ${CAPABILITY_SOURCES.join(", ")}`,
        "provenance.source",
      ),
    );
  } else if (d.provenance.source === "unknown") {
    diagnostics.push({
      code: "capability.unknown-source",
      message:
        "Capability source is unknown; it ranks last in collision precedence",
      severity: "warning",
      field: "provenance.source",
    });
  }
}

function validateScope(
  d: PartialDescriptor,
  diagnostics: CapabilityDiagnostic[],
): void {
  if (!isRecord(d.scope) || typeof d.scope.type !== "string") {
    diagnostics.push(
      err("capability.missing-scope", "scope is required", "scope"),
    );
    return;
  }
  const scope = d.scope as {
    type: string;
    path?: unknown;
    serverId?: unknown;
  };
  if (scope.type === "global" || scope.type === "workspace") return;
  if (scope.type === "directory") {
    if (typeof scope.path !== "string" || !scope.path.trim()) {
      diagnostics.push(
        err(
          "capability.invalid-scope",
          "directory scope requires a non-empty path",
          "scope.path",
        ),
      );
    }
    return;
  }
  if (scope.type === "server") {
    if (typeof scope.serverId !== "string" || !scope.serverId.trim()) {
      diagnostics.push(
        err(
          "capability.invalid-scope",
          "server scope requires a non-empty serverId",
          "scope.serverId",
        ),
      );
    }
    return;
  }
  diagnostics.push(
    err(
      "capability.invalid-scope",
      "scope.type must be global, workspace, directory, or server",
      "scope.type",
    ),
  );
}

function validateValidation(
  d: PartialDescriptor,
  diagnostics: CapabilityDiagnostic[],
): void {
  if (!isRecord(d.validation)) {
    diagnostics.push(
      err(
        "capability.missing-validation",
        "validation state is required (use state: 'unknown' if unchecked)",
        "validation",
      ),
    );
    return;
  }
  if (
    d.validation.state !== "valid" &&
    d.validation.state !== "invalid" &&
    d.validation.state !== "unknown"
  ) {
    diagnostics.push(
      err(
        "capability.invalid-validation-state",
        "validation.state must be valid, invalid, or unknown",
        "validation.state",
      ),
    );
  }
  if (!Array.isArray(d.validation.diagnostics)) {
    diagnostics.push(
      err(
        "capability.invalid-validation-diagnostics",
        "validation.diagnostics must be an array",
        "validation.diagnostics",
      ),
    );
  } else if (
    d.validation.state === "invalid" &&
    d.validation.diagnostics.length === 0
  ) {
    diagnostics.push({
      code: "capability.invalid-without-diagnostic",
      message: "Invalid capability should carry at least one diagnostic",
      severity: "warning",
      field: "validation.diagnostics",
    });
  }
}

function validateMetadata(
  d: PartialDescriptor,
  diagnostics: CapabilityDiagnostic[],
): void {
  if (d.metadata === undefined) return;
  const invalid =
    !isRecord(d.metadata) ||
    Object.values(d.metadata).some(
      (v) =>
        typeof v !== "string" &&
        typeof v !== "number" &&
        typeof v !== "boolean",
    );
  if (invalid) {
    diagnostics.push(
      err(
        "capability.invalid-metadata",
        "metadata values must be string, number, or boolean (no nested data, no secrets)",
        "metadata",
      ),
    );
  }
}

/**
 * Structural validation of a descriptor itself (as opposed to the
 * subsystem validation state it carries in `descriptor.validation`).
 * Returns diagnostics; any severity:"error" entry means the registry
 * will refuse to store the descriptor. Warnings are advisory.
 *
 * Accepts `unknown` so loaders can validate untrusted/projected data
 * before registering it.
 */
export function validateCapabilityDescriptor(
  input: unknown,
): CapabilityDiagnostic[] {
  const diagnostics: CapabilityDiagnostic[] = [];
  if (!isRecord(input)) {
    return [
      err(
        "capability.not-an-object",
        "Capability descriptor must be an object",
        "",
      ),
    ];
  }
  const d = input as PartialDescriptor;

  if (typeof d.id !== "string" || !d.id.trim()) {
    diagnostics.push(
      err("capability.missing-id", "Capability id is required", "id"),
    );
  } else if (d.id.length > MAX_ID_LENGTH || CONTROL_CHARS.test(d.id)) {
    diagnostics.push(
      err(
        "capability.invalid-id",
        `Capability id must be at most ${MAX_ID_LENGTH} characters and contain no control characters`,
        "id",
      ),
    );
  }

  if (
    typeof d.kind !== "string" ||
    !(CAPABILITY_KINDS as readonly string[]).includes(d.kind)
  ) {
    diagnostics.push(
      err(
        "capability.invalid-kind",
        `Capability kind must be one of: ${CAPABILITY_KINDS.join(", ")}`,
        "kind",
      ),
    );
  }

  if (typeof d.name !== "string" || !d.name.trim()) {
    diagnostics.push(
      err("capability.missing-name", "Capability name is required", "name"),
    );
  } else if (d.name.length > MAX_NAME_LENGTH || CONTROL_CHARS.test(d.name)) {
    diagnostics.push(
      err(
        "capability.invalid-name",
        `Capability name must be at most ${MAX_NAME_LENGTH} characters and contain no control characters`,
        "name",
      ),
    );
  }

  if (d.lookupKey !== undefined && typeof d.lookupKey !== "string") {
    diagnostics.push(
      err(
        "capability.invalid-lookup-key",
        "lookupKey must be a string",
        "lookupKey",
      ),
    );
  }
  if (d.description !== undefined && typeof d.description !== "string") {
    diagnostics.push(
      err(
        "capability.invalid-description",
        "description must be a string",
        "description",
      ),
    );
  } else if (!d.description) {
    diagnostics.push({
      code: "capability.missing-description",
      message:
        "Capability has no description; discovery UIs will show name only",
      severity: "warning",
      field: "description",
    });
  }
  if (
    d.tags !== undefined &&
    (!Array.isArray(d.tags) || d.tags.some((t) => typeof t !== "string"))
  ) {
    diagnostics.push(
      err(
        "capability.invalid-tags",
        "tags must be an array of strings",
        "tags",
      ),
    );
  }

  validateProvenance(d, diagnostics);
  validateScope(d, diagnostics);

  if (d.status !== "enabled" && d.status !== "disabled") {
    diagnostics.push(
      err(
        "capability.invalid-status",
        "status must be enabled or disabled",
        "status",
      ),
    );
  }

  validateValidation(d, diagnostics);
  validateMetadata(d, diagnostics);

  return diagnostics;
}

/** Deep-enough copy: callers can never mutate registry-internal state. */
export function cloneCapabilityDescriptor(
  descriptor: CapabilityDescriptor,
): CapabilityDescriptor {
  return {
    ...descriptor,
    tags: descriptor.tags ? [...descriptor.tags] : undefined,
    provenance: { ...descriptor.provenance },
    scope: { ...descriptor.scope },
    validation: {
      state: descriptor.validation.state,
      diagnostics: descriptor.validation.diagnostics.map((diag) => ({
        ...diag,
      })),
    },
    metadata: descriptor.metadata ? { ...descriptor.metadata } : undefined,
  };
}
