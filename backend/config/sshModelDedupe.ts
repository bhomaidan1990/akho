import type { BaseLLM } from "../llm";

/**
 * A manual app-settings entry pointing at the same loopback
 * endpoint as a managed SSH tunnel (e.g. localhost:11435) is the same
 * remote model, not a local one. When both exist, keep the SSH-origin
 * model (yellow, correctly classified) and fold the duplicate's
 * roles/capabilities/context into it instead of listing it as Local.
 */
function endpointKey(llm: BaseLLM): string {
  let host = "";
  try {
    const url = new URL(llm.apiBase ?? "");
    host = `${url.hostname === "localhost" ? "127.0.0.1" : url.hostname}:${url.port}`;
  } catch {
    host = llm.apiBase ?? "";
  }
  return `${llm.providerName}|${llm.model}|${host}`;
}

export function dedupeSshDuplicates(models: BaseLLM[]): BaseLLM[] {
  const sshByKey = new Map<string, BaseLLM>();
  const sshByOriginModel = new Map<string, BaseLLM>();
  for (const m of models) {
    if (m.origin !== "ssh") continue;
    sshByKey.set(endpointKey(m), m);
    // Managed tunnels get a random local port each launch, so a
    // manual-tunnel entry (localhost:11435) rarely
    // shares the endpoint. Its title names the same host, e.g.
    // "Bonsai 2 (ai-pc)" for originName "ai-pc": same remote model.
    if (m.originName) {
      sshByOriginModel.set(`${m.providerName}|${m.model}|${m.originName}`, m);
    }
  }
  if (!sshByKey.size) return models;
  return models.filter((m) => {
    if (m.origin === "ssh") return true;
    const hostSuffix = m.title?.match(/\(([^()]+)\)$/)?.[1]?.trim();
    const ssh =
      sshByKey.get(endpointKey(m)) ??
      (hostSuffix
        ? sshByOriginModel.get(`${m.providerName}|${m.model}|${hostSuffix}`)
        : undefined);
    if (!ssh) return true;
    ssh.roles = [...new Set([...(ssh.roles ?? []), ...(m.roles ?? [])])];
    ssh.capabilities = { ...m.capabilities, ...ssh.capabilities };
    // Fold only an explicit/known manual-entry context when live SSH
    // discovery reported none. Never fold a generic fallback, and
    // never override live SSH metadata with a larger stored value.
    const manualKnown = (m as { knownContextLength?: number })
      .knownContextLength;
    const sshKnown = (ssh as { knownContextLength?: number })
      .knownContextLength;
    if (manualKnown && sshKnown === undefined) {
      const target = ssh as unknown as {
        _contextLength?: number;
        configuredLimit?: number;
      };
      target._contextLength = manualKnown;
      target.configuredLimit = manualKnown;
    }
    if (m.completionOptions?.maxTokens && !ssh.completionOptions?.maxTokens) {
      ssh.completionOptions = {
        ...ssh.completionOptions,
        maxTokens: m.completionOptions.maxTokens,
      };
    }
    return false;
  });
}

/**
 * Hand-maintained entries on a loopback tunnel port (not Ollama's
 * default 11434), e.g. localhost:11435 for a manual ai-pc tunnel,
 * are remote models, not local. Mark origin so every surface shows
 * the yellow icon and clean name, even after the managed SSH server
 * entry is removed (the config entry itself is the user's to keep).
 */
export function markTunnelModels(models: BaseLLM[]): BaseLLM[] {
  for (const m of models) {
    if (m.origin === "ssh" || m.providerName !== "ollama") continue;
    try {
      const url = new URL(m.apiBase ?? "");
      const loopback = ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
      if (loopback && url.port && url.port !== "11434") {
        m.origin = "ssh";
        m.originName = m.title?.match(/\(([^()]+)\)$/)?.[1]?.trim() || url.host;
        if (m.title) m.title = m.title.replace(/ \([^()]*\)$/, "");
      }
    } catch {}
  }
  return models;
}
