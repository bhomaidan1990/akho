/**
 * Where a configured model actually runs, derived from its provider and
 * apiBase only. This is a display heuristic for the model picker: the
 * endpoint (when present) wins over the provider name, because the same
 * provider (e.g. "openai" for any OpenAI-compatible server, or "ollama")
 * can point at this machine, another machine on the LAN/tailnet, an SSH
 * tunnel, or a public cloud API.
 *
 * Provider metadata is derived from the AddNewModel provider registry
 * (title, Local/RequiresApiKey tags, default apiBase) so a provider
 * added there is classified without touching this file. The small
 * fallback tables below cover only backend providers that have no
 * registry entry yet; delete an entry when its provider is registered.
 *
 * A loopback endpoint on a non-default port may be an SSH tunnel to a
 * remote machine, but it may equally be a legit local server on a
 * custom port, and the config cannot tell them apart. It is therefore
 * badged plain "Local" (not "Local/tunnel") with the ambiguity spelled
 * out in the tooltip; `isTunnelCandidate` keeps the signal for callers.
 * The desktop sidebar, which knows the configured SSH connections,
 * labels proven tunnels exactly.
 */

import { providers } from "../../pages/AddNewModel/configs/providers";
import { ModelProviderTags } from "./utils";

export type ModelLocationKind =
  "local" | "ssh" | "cloud" | "remote" | "unknown";

export interface ModelLocation {
  kind: ModelLocationKind;
  /** Short pill text, e.g. "Local·Ollama", "Cloud·Gemini", "Remote·ai-pc". */
  badgeLabel: string;
  /** Human-readable provider name, e.g. "LM Studio". */
  providerLabel: string;
  /** Endpoint hostname only (never credentials/query from the apiBase). */
  host?: string;
  port?: number;
  /** Loopback endpoint that might be an SSH tunnel to another machine. */
  isTunnelCandidate: boolean;
  /** Full explanation for title/aria-label. */
  tooltip: string;
}

interface ProviderMeta {
  label: string;
  /** Default location when no apiBase is configured. */
  defaultKind: "local" | "cloud" | undefined;
  /** Default local port, when known. */
  defaultPort?: number;
  /** Default endpoint host, when the registry declares one. */
  defaultHost?: string;
}

/** Default ports for registry local providers that declare no apiBase. */
const DEFAULT_PORT_OVERRIDES: Record<string, number> = {
  "llama.cpp": 8080,
  llamafile: 8080,
};

/** Short badge labels where the registry title is too long for a pill. */
const LABEL_OVERRIDES: Record<string, string> = {
  gemini: "Gemini",
  google: "Gemini",
  nebius: "Nebius",
  tars: "TARS",
  vertexai: "Vertex AI",
};

/**
 * Backend providers with no AddNewModel registry entry. Keep this list
 * shrinking: register the provider instead of extending it.
 */
const FALLBACK_PROVIDERS: Record<string, ProviderMeta> = {
  // Local servers
  vllm: { label: "vLLM", defaultKind: "local", defaultPort: 8000 },
  "text-gen-webui": {
    label: "text-gen-webui",
    defaultKind: "local",
    defaultPort: 5000,
  },
  docker: { label: "Docker", defaultKind: "local" },
  msty: { label: "Msty", defaultKind: "local" },
  llamastack: { label: "Llama Stack", defaultKind: "local" },
  "huggingface-tgi": { label: "Hugging Face TGI", defaultKind: "local" },
  "huggingface-tei": { label: "Hugging Face TEI", defaultKind: "local" },
  "transformers.js": { label: "Transformers.js", defaultKind: "local" },
  mock: { label: "Mock", defaultKind: "local" },
  // Cloud APIs
  google: { label: "Gemini", defaultKind: "cloud" },
  bedrock: { label: "Bedrock", defaultKind: "cloud" },
  deepinfra: { label: "DeepInfra", defaultKind: "cloud" },
  fireworks: { label: "Fireworks", defaultKind: "cloud" },
  "huggingface-inference-api": {
    label: "Hugging Face",
    defaultKind: "cloud",
  },
  kindo: { label: "Kindo", defaultKind: "cloud" },
  nvidia: { label: "NVIDIA", defaultKind: "cloud" },
  relace: { label: "Relace", defaultKind: "cloud" },
  voyage: { label: "Voyage", defaultKind: "cloud" },
  sagemaker: { label: "SageMaker", defaultKind: "cloud" },
};

/** Provider values that carry no location signal by themselves. */
const GENERIC_PROVIDERS = new Set([
  "",
  "custom",
  "openai-compatible",
  "compatible",
]);

/**
 * Well-known cloud API hosts, so an OpenAI-compatible config pointing at
 * e.g. Groq is labelled by the service it actually talks to. Hosts the
 * registry declares as a provider's default apiBase are merged in
 * automatically; this table covers providers whose registry entry does
 * not declare one.
 */
const CLOUD_HOST_LABELS: Record<string, string> = {
  "api.openai.com": "OpenAI",
  "api.anthropic.com": "Anthropic",
  "generativelanguage.googleapis.com": "Gemini",
  "aiplatform.googleapis.com": "Vertex AI",
  "api.groq.com": "Groq",
  "api.mistral.ai": "Mistral",
  "openrouter.ai": "OpenRouter",
  "api.deepseek.com": "DeepSeek",
  "api.together.xyz": "TogetherAI",
  "api.cohere.com": "Cohere",
  "api.x.ai": "xAI",
  "api.moonshot.ai": "Moonshot",
};

function normalizeProvider(provider?: string | null): string {
  return (provider ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/^lm-studio$/, "lmstudio")
    .replace(/^llamacpp$/, "llama.cpp")
    .replace(/^google-gemini$/, "gemini")
    .replace(/^vertex-ai$/, "vertexai");
}

interface ParsedEndpoint {
  host: string;
  port?: number;
  protocol: string;
}

function parseEndpoint(apiBase?: string | null): ParsedEndpoint | undefined {
  const trimmed = (apiBase ?? "").trim();
  if (!trimmed) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  try {
    const url = new URL(withScheme);
    const host = url.hostname
      .toLowerCase()
      .replace(/^\[(.*)\]$/, "$1")
      .replace(/\.$/, "");
    if (!host) return undefined;
    return {
      host,
      port: url.port ? Number(url.port) : undefined,
      protocol: url.protocol.replace(/:$/, "").toLowerCase(),
    };
  } catch {
    return undefined;
  }
}

/**
 * Provider metadata derived from the registry, keyed by normalized
 * registry key (not `entry.provider`: "openai-aiohttp" registers with
 * provider "openai" and a Local tag, which must not make plain "openai"
 * local). Built once at module load.
 */
const REGISTRY_PROVIDERS: Record<string, ProviderMeta> = (() => {
  const meta: Record<string, ProviderMeta> = {};
  for (const [key, entry] of Object.entries(providers)) {
    if (!entry) continue;
    const normalized = normalizeProvider(key);
    const defaultApiBase =
      entry.params?.apiBase ||
      entry.collectInputFor?.find((input) => input.key === "apiBase")
        ?.defaultValue;
    const endpoint =
      typeof defaultApiBase === "string"
        ? parseEndpoint(defaultApiBase)
        : undefined;
    meta[normalized] = {
      label: LABEL_OVERRIDES[normalized] ?? entry.title,
      defaultKind: entry.tags?.includes(ModelProviderTags.Local)
        ? "local"
        : entry.tags?.includes(ModelProviderTags.RequiresApiKey)
          ? "cloud"
          : undefined,
      defaultPort: endpoint?.port ?? DEFAULT_PORT_OVERRIDES[normalized],
      defaultHost: endpoint?.host,
    };
    // A public default endpoint identifies the cloud service by host.
    if (
      endpoint &&
      !isLoopbackHost(endpoint.host) &&
      !isPrivateHost(endpoint.host)
    ) {
      CLOUD_HOST_LABELS[endpoint.host] ??=
        LABEL_OVERRIDES[normalized] ?? entry.title;
    }
  }
  return meta;
})();

function providerMetaFor(normalized: string): ProviderMeta | undefined {
  return REGISTRY_PROVIDERS[normalized] ?? FALLBACK_PROVIDERS[normalized];
}

function providerLabelFor(normalized: string, raw?: string | null): string {
  const meta = providerMetaFor(normalized);
  if (meta) return meta.label;
  if (normalized === "custom") return "Custom";
  if (normalized === "openai-compatible") return "OpenAI-compatible";
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "Custom";
  // Preserve names we do not know, just tidy separators: "acme-ai" -> "Acme ai"
  // would mangle brands, so only capitalize a plain lowercase word.
  return /^[a-z]+$/.test(trimmed)
    ? trimmed.charAt(0).toUpperCase() + trimmed.slice(1)
    : trimmed;
}

function parseIpv4(host: string): number[] | undefined {
  const parts = host.split(".");
  if (parts.length !== 4) return undefined;
  const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return octets.every((o) => o >= 0 && o <= 255) ? octets : undefined;
}

function isLoopbackHost(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host === "::" || host === "0.0.0.0") return true;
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
  // Single-label names (ai-pc, alienware) only resolve on a local network.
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
    (a === 100 && b >= 64 && b <= 127) || // CGNAT, incl. Tailscale
    (a === 169 && b === 254)
  );
}

function endpointLabel(endpoint: ParsedEndpoint): string {
  const host = endpoint.host.includes(":")
    ? `[${endpoint.host}]`
    : endpoint.host;
  return endpoint.port ? `${host}:${endpoint.port}` : host;
}

export function classifyModelLocation(
  provider?: string | null,
  apiBase?: string | null,
  modelTitle?: string,
  origin?: string | null,
  originName?: string | null,
): ModelLocation {
  const normalized = normalizeProvider(provider);
  const meta = providerMetaFor(normalized);
  const providerLabel = providerLabelFor(normalized, provider);
  const endpoint = parseEndpoint(apiBase);
  const hasUnparseableApiBase = Boolean((apiBase ?? "").trim()) && !endpoint;

  const sshTitle = modelTitle?.match(/ \(SSH: (.+)\)$/);
  // Explicit origin from core model metadata (SSH overlay) is
  // authoritative: it wins even if apiBase is missing or not loopback.
  // The title suffix is only a legacy fallback for old configs.
  if (
    origin === "ssh" ||
    (endpoint &&
      isLoopbackHost(endpoint.host) &&
      normalized === "ollama" &&
      sshTitle)
  ) {
    {
      const rawWhere = originName?.trim() || sshTitle?.[1];
      // A raw IP is not a connection name: badge falls back to SSH
      // until the user names the connection (dynamic name rule).
      const where =
        rawWhere && !/^(\d{1,3}\.){3}\d{1,3}$/.test(rawWhere)
          ? rawWhere
          : undefined;
      return {
        kind: "ssh",
        badgeLabel: where || "SSH",
        providerLabel,
        host: endpoint?.host ?? "",
        port: endpoint?.port,
        isTunnelCandidate: true,
        tooltip: where
          ? `Ollama via SSH connection ${where}${endpoint ? `, forwarded to ${endpointLabel(endpoint)}` : ""}`
          : `Ollama via SSH${endpoint ? `, forwarded to ${endpointLabel(endpoint)}` : ""}`,
      };
    }
  }
  if (endpoint && isLoopbackHost(endpoint.host)) {
    const isTunnelCandidate = Boolean(
      endpoint.port &&
      ((meta?.defaultPort !== undefined &&
        endpoint.port !== meta.defaultPort) ||
        // A cloud/generic provider on loopback is a local
        // OpenAI-compatible server or an SSH tunnel; cannot tell which.
        meta?.defaultKind !== "local"),
    );
    return {
      kind: "local",
      // Plain "Local" even for tunnel candidates: a custom local port
      // is at least as likely as a tunnel, and the badge must not claim
      // remote for a legit local server. Tooltip carries the ambiguity.
      badgeLabel: `Local·${providerLabel}`,
      providerLabel,
      host: endpoint.host,
      port: endpoint.port,
      isTunnelCandidate,
      tooltip: isTunnelCandidate
        ? `Local endpoint ${endpointLabel(endpoint)} via ${providerLabel} — runs on this machine, or on another machine reached through an SSH tunnel to this port (cannot be told apart from the config).`
        : `Local endpoint ${endpointLabel(endpoint)} via ${providerLabel} — runs on this machine.`,
    };
  }

  if (endpoint && isPrivateHost(endpoint.host)) {
    return {
      kind: "remote",
      badgeLabel: `Remote·${endpoint.host}`,
      providerLabel,
      host: endpoint.host,
      port: endpoint.port,
      isTunnelCandidate: false,
      tooltip: `Remote/SSH-tunnel endpoint ${endpointLabel(endpoint)} via ${providerLabel} — runs on another machine on your network or tailnet, not this machine or a public cloud API.`,
    };
  }

  if (endpoint) {
    // A public address (including HTTPS) does not prove that the service is
    // hosted by a cloud provider: self-hosted Ollama/vLLM instances commonly
    // use TLS too. Only recognized cloud API hosts or known cloud providers
    // are classified as cloud; other public endpoints remain remote.
    if (CLOUD_HOST_LABELS[endpoint.host] || meta?.defaultKind === "cloud") {
      const cloudLabel =
        CLOUD_HOST_LABELS[endpoint.host] ??
        (GENERIC_PROVIDERS.has(normalized) ? endpoint.host : providerLabel);
      return {
        kind: "cloud",
        badgeLabel: `Cloud·${cloudLabel}`,
        providerLabel,
        host: endpoint.host,
        port: endpoint.port,
        isTunnelCandidate: false,
        tooltip: `Cloud endpoint ${endpointLabel(endpoint)} via ${providerLabel} — requests leave this machine for a hosted API.`,
      };
    }
    return {
      kind: "remote",
      badgeLabel: `Remote·${endpoint.host}`,
      providerLabel,
      host: endpoint.host,
      port: endpoint.port,
      isTunnelCandidate: false,
      tooltip: `Remote/SSH-tunnel endpoint ${endpointLabel(endpoint)} via ${providerLabel} — a self-hosted server at a public address, not this machine or a known cloud API.`,
    };
  }

  // No (parseable) endpoint: fall back to the provider's default location.
  const unparseableNote = hasUnparseableApiBase
    ? " The configured apiBase could not be parsed, so this is based on the provider alone."
    : "";
  if (meta?.defaultKind === "local") {
    return {
      kind: "local",
      badgeLabel: `Local·${providerLabel}`,
      providerLabel,
      isTunnelCandidate: false,
      tooltip: `Local ${providerLabel} model — no apiBase configured, so the provider's local default endpoint is assumed.${unparseableNote}`,
    };
  }
  if (meta?.defaultKind === "cloud") {
    return {
      kind: "cloud",
      badgeLabel: `Cloud·${providerLabel}`,
      providerLabel,
      isTunnelCandidate: false,
      tooltip: `Cloud ${providerLabel} model — requests leave this machine for the hosted API.${unparseableNote}`,
    };
  }
  return {
    kind: "unknown",
    badgeLabel: providerLabel,
    providerLabel,
    isTunnelCandidate: false,
    tooltip: `Location unknown for provider ${providerLabel} — no apiBase configured and the provider is not a known local or cloud provider.${unparseableNote}`,
  };
}
