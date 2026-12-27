import { deriveModelKindClass } from "./modelKind";
import type { ModelOrigin } from "./modelRouter";

export interface ModelOriginMetadata {
  apiBase?: string | null;
  origin?: string | null;
  providerName?: string | null;
  provider?: string | null;
}

export function resolveModelOrigin(
  metadata?: ModelOriginMetadata | null,
): ModelOrigin {
  if (!metadata || typeof metadata !== "object") {
    return "unknown";
  }
  const kind = deriveModelKindClass({
    provider: metadata.providerName ?? metadata.provider,
    apiBase: metadata.apiBase,
    origin: metadata.origin,
  });
  return kind === "unknown" ? "unknown" : (kind.split("/")[0] as ModelOrigin);
}
