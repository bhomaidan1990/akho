/**
 * Coarse model kind class for MCP failure attribution (issue #477).
 *
 * The class answers one diagnostic question: did the failure come
 * from a small local model, a cloud model, an SSH tunnel model, or
 * a remote self-hosted model, and was it using native tool calls or
 * system-message tool calls? It is deliberately coarse: the output
 * is one allowlisted location/tool-mode pair. Model names, provider
 * keys, endpoint hosts, origin names, and workspace paths are
 * inputs to the derivation at most and are never part of the
 * stored value. There are no model-name branches here.
 *
 * Frontend policy reporting and backend callTool recording both
 * derive through this module, so the same selected model produces
 * the same class on both paths. Missing config derives "unknown";
 * derivation never changes policy, it only labels the ledger event.
 *
 * This module must stay free of Node/fs imports: the GUI imports it.
 */

export type ModelKindLocation =
  "local" | "cloud" | "ssh" | "remote" | "unknown";

export type ModelKindToolMode =
  "native-tool" | "system-message" | "unknown-tools";

export type ModelKindClass =
  "unknown" | `${ModelKindLocation}/${ModelKindToolMode}`;

export interface ModelKindInput {
  /** Provider identifier from config, for example "ollama". Never stored. */
  provider?: string | null;
  /** Configured endpoint. Only its host class is read. Never stored. */
  apiBase?: string | null;
  /** Explicit origin marker from the SSH overlay. */
  origin?: string | null;
  /**
   * Whether this run sends native tool calls. Callers compute it
   * with the existing modelSupportsNativeTools contract plus the
   * onlyUseSystemMessageTools setting, identically on both sides.
   * Undefined means the tool mode is not known.
   */
  nativeTools?: boolean;
}

const LOCATIONS: readonly ModelKindLocation[] = [
  "local",
  "cloud",
  "ssh",
  "remote",
  "unknown",
];

const TOOL_MODES: readonly ModelKindToolMode[] = [
  "native-tool",
  "system-message",
  "unknown-tools",
];

/** Providers that run on this machine by default when no apiBase is set. */
const LOCAL_PROVIDERS = new Set([
  "ollama",
  "lmstudio",
  "llama.cpp",
  "llamafile",
  "vllm",
  "text-gen-webui",
  "docker",
  "msty",
  "llamastack",
  "huggingface-tgi",
  "huggingface-tei",
  "transformers.js",
  "lemonade",
  "mock",
]);

/** Providers that are hosted APIs by default when no apiBase is set. */
const CLOUD_PROVIDERS = new Set([
  "openai",
  "anthropic",
  "gemini",
  "google",
  "vertexai",
  "mistral",
  "groq",
  "openrouter",
  "deepseek",
  "together",
  "cohere",
  "xai",
  "moonshot",
  "bedrock",
  "azure",
  "cerebras",
  "fireworks",
  "deepinfra",
  "nvidia",
  "nebius",
  "sambanova",
  "replicate",
  "huggingface-inference-api",
  "cloudflare",
  "voyage",
  "sagemaker",
  "watsonx",
  "asksage",
  "clawrouter",
  "cometapi",
  "inception",
  "kindo",
  "mimo",
  "minimax",
  "nous",
  "novita",
  "ovhcloud",
  "relace",
  "scaleway",
  "siliconflow",
  "tars",
  "tensorix",
  "venice",
]);

/**
 * Well-known cloud API hosts, so a generic OpenAI-compatible config
 * pointing at a hosted API classifies as cloud. Any other public
 * endpoint stays "remote": a public address alone does not prove a
 * cloud provider, self-hosted servers use TLS too.
 */
const CLOUD_HOSTS = new Set([
  "api.openai.com",
  "api.anthropic.com",
  "generativelanguage.googleapis.com",
  "aiplatform.googleapis.com",
  "api.groq.com",
  "api.mistral.ai",
  "openrouter.ai",
  "api.deepseek.com",
  "api.together.xyz",
  "api.cohere.com",
  "api.x.ai",
  "api.moonshot.ai",
]);

function normalizeProvider(provider?: string | null): string {
  return (provider ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/^lm-studio$/, "lmstudio")
    .replace(/^llamacpp$/, "llama.cpp")
    .replace(/^google-gemini$/, "gemini")
    .replace(/^vertex-ai$/, "vertexai")
    .replace(/^x-ai$/, "xai");
}

function endpointHost(apiBase?: string | null): string | undefined {
  const trimmed = (apiBase ?? "").trim();
  if (!trimmed) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  try {
    const host = new URL(withScheme).hostname
      .toLowerCase()
      .replace(/^\[(.*)\]$/, "$1")
      .replace(/\.$/, "");
    return host || undefined;
  } catch {
    return undefined;
  }
}

function parseIpv4(host: string): number[] | undefined {
  const parts = host.split(".");
  if (parts.length !== 4) return undefined;
  const octets = parts.map((part) =>
    /^\d{1,3}$/.test(part) ? Number(part) : NaN,
  );
  return octets.every((octet) => octet >= 0 && octet <= 255)
    ? octets
    : undefined;
}

function isLoopbackHost(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host === "::" || host === "0.0.0.0") return true;
  const ipv4 = parseIpv4(host);
  return ipv4 !== undefined && ipv4[0] === 127;
}

/** LAN, tailnet, or link-local: another machine, not a public cloud API. */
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
  // Single-label names only resolve on a local network.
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

function deriveLocation(input: ModelKindInput): ModelKindLocation {
  // Explicit SSH origin is authoritative: a loopback tunnel endpoint
  // is not a local model, even when apiBase is missing.
  if (input.origin === "ssh") return "ssh";
  const provider = normalizeProvider(input.provider);
  const host = endpointHost(input.apiBase);
  if (host) {
    // The endpoint wins over the provider name: the same provider
    // can point at this machine, another machine, or a cloud API.
    if (isLoopbackHost(host)) return "local";
    if (isPrivateHost(host)) return "remote";
    // A configured endpoint is stronger evidence than the provider
    // adapter. Only known first-party cloud API hosts are classified as
    // cloud; other public endpoints may be user-hosted OpenAI-compatible
    // services and remain remote until explicitly identified otherwise.
    if (CLOUD_HOSTS.has(host)) return "cloud";
    return "remote";
  }
  if (LOCAL_PROVIDERS.has(provider)) return "local";
  if (CLOUD_PROVIDERS.has(provider)) return "cloud";
  return "unknown";
}

/**
 * Derive the coarse kind class. Never throws and never returns a
 * model name, provider name, host, or path: the result is always
 * one allowlisted class, or "unknown" when nothing is known.
 */
export function deriveModelKindClass(
  input?: ModelKindInput | null,
): ModelKindClass {
  if (!input || typeof input !== "object") return "unknown";
  const location = deriveLocation(input);
  const toolMode: ModelKindToolMode =
    input.nativeTools === true
      ? "native-tool"
      : input.nativeTools === false
        ? "system-message"
        : "unknown-tools";
  if (location === "unknown" && toolMode === "unknown-tools") {
    return "unknown";
  }
  return `${location}/${toolMode}`;
}

/** True only for an allowlisted coarse class. */
export function isModelKindClass(value: unknown): value is ModelKindClass {
  if (value === "unknown") return true;
  if (typeof value !== "string") return false;
  const [location, toolMode, extra] = value.split("/");
  return (
    extra === undefined &&
    (LOCATIONS as readonly string[]).includes(location) &&
    (TOOL_MODES as readonly string[]).includes(toolMode)
  );
}

/**
 * Allowlist gate for values crossing a trust boundary, for example
 * a frontend payload: anything that is not a coarse class becomes
 * "unknown", so a model name or path can never be stored as kind.
 */
export function normalizeModelKindClass(value: unknown): ModelKindClass {
  return isModelKindClass(value) ? value : "unknown";
}
