/**
 * Sidebar model-location classification for the editor workbench.
 * Unlike the chat picker heuristic, the sidebar knows the configured
 * SSH connections, so proven SSH tunnels are labelled exactly; LAN /
 * tailnet endpoints are "remote", not cloud. Keep the host rules in
 * sync with frontend/chat modelLocation.ts.
 */

export type SidebarModelKind = "local" | "ssh" | "remote" | "cloud";

export interface SidebarModelLocation {
  kind: SidebarModelKind;
  /** Group heading, e.g. "Local · port 11434", "Remote · ai-pc". */
  where: string;
  /** Per-row badge text. */
  badge: string;
}

export interface SshProviderRef {
  title: string;
  apiBase?: string;
  ssh?: unknown;
}

/** Providers that are local servers unless apiBase points elsewhere. */
const LOCAL_PROVIDERS = new Set([
  "ollama",
  "lmstudio",
  "llama.cpp",
  "llamafile",
  "lemonade",
  "vllm",
  "transformers.js",
]);

function parseIpv4(host: string): number[] | undefined {
  const parts = host.split(".");
  if (parts.length !== 4) return undefined;
  const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return octets.every((o) => o >= 0 && o <= 255) ? octets : undefined;
}

function isLoopbackHost(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host === "[::1]" || host === "0.0.0.0") return true;
  const ipv4 = parseIpv4(host);
  return ipv4 !== undefined && ipv4[0] === 127;
}

/** LAN / tailnet / link-local: another machine, not a public cloud API. */
function isPrivateHost(host: string): boolean {
  if (
    host.endsWith(".local") ||
    host.endsWith(".lan") ||
    host.endsWith(".home") ||
    host.endsWith(".internal") ||
    host.endsWith(".intranet") ||
    host.endsWith(".ts.net")
  ) {
    return true;
  }
  if (!host.includes(".") && !host.includes(":")) return true;
  if (host.startsWith("fe80:") || /^f[cd][0-9a-f]{2}:/.test(host)) {
    return true;
  }
  const ipv4 = parseIpv4(host);
  if (!ipv4) return false;
  const [a, b] = ipv4;
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254)
  );
}

export function sidebarModelLocation(
  provider: string,
  apiBase: string | undefined,
  ollamaUrl: string,
  providerLabels: Record<string, string>,
  providers: SshProviderRef[] = [],
  origin?: string,
  originName?: string,
): SidebarModelLocation {
  const label = providerLabels[provider] ?? provider;
  if (origin === "ssh") {
    let port = "";
    try {
      port = new URL(apiBase || "").port;
    } catch {}
    return {
      kind: "ssh",
      where: `${originName?.trim() || "Ollama"}${port ? ` · :${port}` : ""}`,
      badge: "",
    };
  }
  let url: URL;
  try {
    url = new URL(apiBase || (provider === "ollama" ? ollamaUrl : ""));
  } catch {
    return LOCAL_PROVIDERS.has(provider)
      ? { kind: "local", where: `Local · ${label}`, badge: "Local" }
      : { kind: "cloud", where: `Cloud · ${label}`, badge: "Cloud" };
  }
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  const tunnel = providers.find((p) => p.ssh && p.apiBase === url.origin);
  if (tunnel) {
    return {
      kind: "ssh",
      where: `${tunnel.title} · :${port}`,
      badge: "",
    };
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (isLoopbackHost(host)) {
    return { kind: "local", where: `Local · port ${port}`, badge: "Local" };
  }
  if (isPrivateHost(host) || LOCAL_PROVIDERS.has(provider)) {
    // A self-hosted server on the LAN/tailnet or at a public address is
    // remote, not a cloud API — the old classifier labelled every
    // non-Ollama remote endpoint "Cloud".
    return { kind: "remote", where: `Remote · ${url.host}`, badge: "Remote" };
  }
  return { kind: "cloud", where: `Cloud · ${label}`, badge: "Cloud" };
}
