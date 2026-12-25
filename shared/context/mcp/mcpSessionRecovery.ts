/**
 * Declared session-state recovery metadata for stateful MCP servers
 * (issue 440). This is data, declared in a preset or in the server
 * definition: runtime code reads it and never guesses an init tool
 * from its name, and never branches on a server or model name.
 * Without declared metadata, a session-state failure stays
 * guidance-only, exactly as before.
 *
 * This module must stay free of Node/fs imports: the GUI imports it too.
 */
export interface McpSessionRecoveryMetadata {
  /** Tool that (re)creates the server-side session. */
  initTool: string;
  /**
   * Exact arguments for the init tool. Empty or omitted means the
   * init tool is called with empty arguments. Values are config data
   * and are never copied into guidance, logs, or the ledger.
   */
  initArguments?: Record<string, unknown>;
  /**
   * Field name in the init result that carries the new session id,
   * when the server returns one in structured content and a
   * session-bound tool schema accepts it. Threading is schema-checked
   * and only fills a field the original call did not already set.
   */
  sessionIdResultField?: string;
  /**
   * Exhaustive list of session-bound tools eligible for automatic
   * recovery, when known. Omitted means any tool except the init
   * tool itself may recover after a session-state failure, because
   * that failure is itself evidence the tool needs a session.
   */
  sessionBoundTools?: string[];
}

const SAFE_TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Validate untrusted metadata from a server definition. Returns a
 * clean copy, or undefined when the shape is not usable, so a bad
 * declaration degrades to guidance-only instead of breaking config
 * load or widening what recovery may call.
 */
export function normalizeMcpSessionRecoveryMetadata(
  value: unknown,
): McpSessionRecoveryMetadata | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const allowed = new Set([
    "initTool",
    "initArguments",
    "sessionIdResultField",
    "sessionBoundTools",
  ]);
  if (Object.keys(record).some((key) => !allowed.has(key))) {
    return undefined;
  }
  const initTool = record.initTool;
  if (typeof initTool !== "string" || !SAFE_TOOL_NAME.test(initTool)) {
    return undefined;
  }
  let initArguments: Record<string, unknown> | undefined;
  if (record.initArguments !== undefined) {
    if (
      !record.initArguments ||
      typeof record.initArguments !== "object" ||
      Array.isArray(record.initArguments)
    ) {
      return undefined;
    }
    try {
      initArguments = structuredClone(
        record.initArguments as Record<string, unknown>,
      );
    } catch {
      return undefined;
    }
  }
  let sessionIdResultField: string | undefined;
  if (record.sessionIdResultField !== undefined) {
    if (
      typeof record.sessionIdResultField !== "string" ||
      !SAFE_TOOL_NAME.test(record.sessionIdResultField)
    ) {
      return undefined;
    }
    sessionIdResultField = record.sessionIdResultField;
  }
  let sessionBoundTools: string[] | undefined;
  if (record.sessionBoundTools !== undefined) {
    if (
      !Array.isArray(record.sessionBoundTools) ||
      record.sessionBoundTools.some(
        (tool) => typeof tool !== "string" || !SAFE_TOOL_NAME.test(tool),
      )
    ) {
      return undefined;
    }
    sessionBoundTools = [...new Set(record.sessionBoundTools as string[])];
    if (sessionBoundTools.length === 0) return undefined;
  }
  return {
    initTool,
    ...(initArguments ? { initArguments } : {}),
    ...(sessionIdResultField ? { sessionIdResultField } : {}),
    ...(sessionBoundTools ? { sessionBoundTools } : {}),
  };
}

/** True when automatic recovery may run for this tool under the metadata. */
export function isMcpSessionBoundTool(
  metadata: McpSessionRecoveryMetadata | undefined,
  toolName: string,
): boolean {
  if (!metadata || toolName === metadata.initTool) return false;
  return (
    !metadata.sessionBoundTools || metadata.sessionBoundTools.includes(toolName)
  );
}

/** Declared metadata, or false for an explicit opt-out. */
export type McpSessionRecoverySetting = McpSessionRecoveryMetadata | false;

export type McpSessionRecoveryResolution =
  | { kind: "omitted" }
  | { kind: "disabled" }
  | { kind: "invalid" }
  | { kind: "enabled"; metadata: McpSessionRecoveryMetadata };

/**
 * Resolve an explicit declaration without preset fallback. Only an
 * omitted declaration may fall back to preset metadata; false and
 * invalid explicit values fail closed.
 */
export function resolveMcpSessionRecoverySetting(
  value: unknown,
): McpSessionRecoveryResolution {
  if (value === undefined) return { kind: "omitted" };
  if (value === false) return { kind: "disabled" };
  const metadata = normalizeMcpSessionRecoveryMetadata(value);
  return metadata ? { kind: "enabled", metadata } : { kind: "invalid" };
}

function canonicalValue(value: unknown, seen = new Set<object>()): unknown {
  if (value === undefined) return ["undefined"];
  if (value === null) return ["null"];
  if (typeof value === "number") {
    return [
      "number",
      Number.isNaN(value)
        ? "NaN"
        : value === Infinity
          ? "Infinity"
          : value === -Infinity
            ? "-Infinity"
            : Object.is(value, -0)
              ? "-0"
              : String(value),
    ];
  }
  if (typeof value === "bigint") return ["bigint", String(value)];
  if (typeof value !== "object") return [typeof value, String(value)];
  if (seen.has(value)) return ["circular"];
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return ["array", value.map((item) => canonicalValue(item, seen))];
    }
    return [
      "object",
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [
          key,
          canonicalValue((value as Record<string, unknown>)[key], seen),
        ]),
    ];
  } finally {
    seen.delete(value);
  }
}

function hashCanonical(text: string): string {
  // Four FNV-1a 64-bit lanes with distinct offsets. This is a stale
  // binding and fingerprint hash, not an authentication secret: the
  // frontend computes it and the backend recomputes it from live
  // config, so any metadata or argument change changes the value.
  const prime = 0x100000001b3n;
  const mask = (1n << 64n) - 1n;
  const seeds = [
    0xcbf29ce484222325n,
    0x84222325cbf29ce4n,
    0x9e3779b97f4a7c15n,
    0xc2b2ae3d27d4eb4fn,
  ];
  const bytes = new TextEncoder().encode(text);
  return seeds
    .map((seed) => {
      let hash = seed;
      for (const byte of bytes) {
        hash ^= BigInt(byte);
        hash = (hash * prime) & mask;
      }
      return hash.toString(16).padStart(16, "0");
    })
    .join("");
}

/**
 * Hash of the canonical declaration. Valid metadata is normalized
 * first (init argument values included, bound tools deduped and
 * sorted, omitted init arguments equal to empty), while omitted,
 * false, valid and each invalid shape hash distinctly. Only the
 * hash is ever printed, never an init argument value.
 */
export function canonicalMcpSessionRecoveryHash(value: unknown): string {
  const resolution = resolveMcpSessionRecoverySetting(value);
  const canonical =
    resolution.kind === "enabled"
      ? {
          kind: "enabled",
          initTool: resolution.metadata.initTool,
          initArguments: canonicalValue(
            resolution.metadata.initArguments ?? {},
          ),
          sessionIdResultField:
            resolution.metadata.sessionIdResultField ?? null,
          sessionBoundTools: resolution.metadata.sessionBoundTools
            ? [...new Set(resolution.metadata.sessionBoundTools)].sort()
            : null,
        }
      : resolution.kind === "invalid"
        ? { kind: "invalid", raw: canonicalValue(value) }
        : { kind: resolution.kind };
  return hashCanonical(JSON.stringify(canonical));
}

export function mcpSessionRecoveryMetadataHash(
  metadata: McpSessionRecoveryMetadata,
): string {
  return canonicalMcpSessionRecoveryHash(metadata);
}

/**
 * One-time approval binding for one tool call. The frontend computes
 * it from the evaluated metadata (or its hash, when init values are
 * masked for the GUI), the exact original arguments, the server and
 * tool identity, and the tool call id. The backend recomputes it
 * from live metadata before any re-init, so a stale or forged
 * boolean alone can never authorize recovery.
 */
export function computeMcpSessionRecoveryApprovalBinding(input: {
  serverId: string;
  toolName: string;
  toolCallId: string;
  metadata?: McpSessionRecoveryMetadata;
  metadataHash?: string;
  originalArguments: Record<string, unknown>;
}): string {
  return hashCanonical(
    JSON.stringify({
      version: 1,
      serverId: input.serverId,
      toolName: input.toolName,
      toolCallId: input.toolCallId,
      metadataHash:
        input.metadataHash ??
        (input.metadata
          ? mcpSessionRecoveryMetadataHash(input.metadata)
          : null),
      originalArguments: canonicalValue(input.originalArguments),
    }),
  );
}

export const MASKED_MCP_SESSION_RECOVERY_VALUE = "••••••••";

/**
 * Display copy for the GUI: init argument key names stay visible for
 * disclosure, every value is masked. The metadata hash travels
 * separately so approval binding still covers the real values.
 */
export function maskMcpSessionRecoveryForDisplay(
  value: unknown,
): McpSessionRecoverySetting | undefined {
  const resolution = resolveMcpSessionRecoverySetting(value);
  if (resolution.kind === "disabled") return false;
  if (resolution.kind !== "enabled") return undefined;
  const metadata = resolution.metadata;
  return {
    initTool: metadata.initTool,
    ...(metadata.initArguments
      ? {
          initArguments: Object.fromEntries(
            Object.keys(metadata.initArguments).map((key) => [
              key,
              MASKED_MCP_SESSION_RECOVERY_VALUE,
            ]),
          ),
        }
      : {}),
    ...(metadata.sessionIdResultField
      ? { sessionIdResultField: metadata.sessionIdResultField }
      : {}),
    ...(metadata.sessionBoundTools
      ? { sessionBoundTools: [...metadata.sessionBoundTools] }
      : {}),
  };
}

/**
 * Restore masked init values from the definition on disk when the
 * GUI sends an edit back. A mask with nothing on disk is dropped,
 * never stored as a real argument value.
 */
export function unmaskMcpSessionRecovery(
  next: McpSessionRecoverySetting | undefined,
  previous: unknown,
): McpSessionRecoverySetting | undefined {
  if (!next) return next;
  const previousResolution = resolveMcpSessionRecoverySetting(previous);
  const previousArgs =
    previousResolution.kind === "enabled"
      ? (previousResolution.metadata.initArguments ?? {})
      : {};
  if (!next.initArguments) return next;
  const initArguments = Object.fromEntries(
    Object.entries(next.initArguments).flatMap(([key, value]) =>
      value === MASKED_MCP_SESSION_RECOVERY_VALUE
        ? key in previousArgs
          ? [[key, structuredClone(previousArgs[key])]]
          : []
        : [[key, value]],
    ),
  );
  return { ...next, initArguments };
}
