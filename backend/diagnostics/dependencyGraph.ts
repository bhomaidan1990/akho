/**
 * Known dependency graph for deterministic diagnosis (issue #395).
 * An upstream node can explain failures in nodes reachable from it.
 * Time order alone never creates an explanation edge.
 */
import type { FailureEvent } from "@continuedev/shared/contracts/diagnostics";

export type DependencyNode =
  | "config"
  | "secret-store"
  | "mcp-server"
  | "tool-call"
  | "provider"
  | "model"
  | "ssh-tunnel"
  | "engine"
  | "ipc"
  | "filesystem"
  | "session-save"
  | "speech-backend"
  | "unknown";

export const DEPENDENCY_EDGES: ReadonlyArray<
  readonly [DependencyNode, DependencyNode]
> = [
  ["config", "mcp-server"],
  ["secret-store", "mcp-server"],
  ["mcp-server", "tool-call"],
  ["provider", "model"],
  ["ssh-tunnel", "provider"],
  ["engine", "ipc"],
  ["filesystem", "session-save"],
  ["speech-backend", "tool-call"],
  ["tool-call", "model"],
  ["engine", "session-save"],
  ["config", "provider"],
  ["secret-store", "provider"],
];

const REACHABLE = new Map<DependencyNode, Set<DependencyNode>>();
for (const [from, to] of DEPENDENCY_EDGES) {
  const set = REACHABLE.get(from) ?? new Set<DependencyNode>();
  set.add(to);
  REACHABLE.set(from, set);
}
let changed = true;
while (changed) {
  changed = false;
  for (const [from, targets] of REACHABLE) {
    for (const target of [...targets]) {
      for (const next of REACHABLE.get(target) ?? []) {
        if (!targets.has(next)) {
          targets.add(next);
          changed = true;
        }
      }
    }
  }
}

/** True when an upstream failure can explain a downstream failure. */
export function canExplain(
  upstream: DependencyNode,
  downstream: DependencyNode,
): boolean {
  if (upstream === "unknown" || downstream === "unknown") return false;
  return REACHABLE.get(upstream)?.has(downstream) ?? false;
}

function text(event: FailureEvent): string {
  return `${event.source} ${event.category} ${event.reason ?? ""} ${event.message} ${event.toolName ?? ""} ${event.mcpServerId ?? ""}`.toLowerCase();
}

/** Classify one ledger event into a dependency node from allowlisted fields. */
export function classifyNode(event: FailureEvent): DependencyNode {
  const t = text(event);
  if (/secret|keychain|credential|unresolved.*auth|auth.*unresolved/.test(t)) {
    return "secret-store";
  }
  if (/espeak|spd-say|speech|tts/.test(t)) return "speech-backend";
  if (/ssh|tunnel/.test(t)) return "ssh-tunnel";
  if (/history\/save|session.*save|autosave|chat.*save/.test(t)) {
    return "session-save";
  }
  if (/engine.*(stopped|stopping|restart|shutdown)|shutdown/.test(t)) {
    return "engine";
  }
  if (/navigateto|ipc|object has been destroyed/.test(t)) return "ipc";
  if (/config|duplicate.*(apikey|authorization)|invalid.*config/.test(t)) {
    return "config";
  }
  if (
    event.mcpServerId ||
    /mcp|bridge unavailable|bridge.*down|execute_blender_code/.test(t)
  ) {
    // A tool call against a named MCP server is downstream of the server.
    if (event.toolName && /tool|call/.test(event.source.toLowerCase())) {
      return "tool-call";
    }
    return "mcp-server";
  }
  if (event.toolName || event.category === "tool") return "tool-call";
  if (event.modelKind || /model.*(wander|invent|hallucinat)/.test(t)) {
    return "model";
  }
  if (event.providerKind || event.category === "provider") return "provider";
  if (event.category === "filesystem" || /enoent|eacces|eperm|disk/.test(t)) {
    return "filesystem";
  }
  if (event.category === "ipc") return "ipc";
  return "unknown";
}
