import type { ModelOrigin } from "./modelRouter";

/**
 * The one canonical classifier used by chat routing and worker scheduling.
 * Provider names are intentionally excluded: locality and resource placement
 * come from the explicit SSH marker or configured endpoint only.
 */
export interface ModelOriginMetadata {
  apiBase?: string | null;
  origin?: string | null;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function resolveModelOrigin(
  metadata?: ModelOriginMetadata | null,
): ModelOrigin {
  if (!metadata || typeof metadata !== "object") {
    return "unknown";
  }
  if (metadata.origin?.toLowerCase() === "ssh") {
    return "ssh";
  }
  const apiBase = metadata.apiBase?.trim();
  if (!apiBase) {
    return "unknown";
  }
  try {
    const host = new URL(apiBase).hostname.toLowerCase();
    return LOOPBACK_HOSTS.has(host) ? "local" : "cloud";
  } catch {
    return "unknown";
  }
}
