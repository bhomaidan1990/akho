/**
 * Generic Web Search engine model shared by Settings and the backend.
 * One component renders every engine from its definition: adding an
 * engine means adding a definition here plus a backend adapter, never
 * a new hardcoded panel.
 */
export const WEB_SEARCH_ENGINE_IDS = [
  "exa",
  "ddgs",
  "ddgs-duckduckgo",
  "crawl4ai",
] as const;
export type WebSearchEngineId = (typeof WEB_SEARCH_ENGINE_IDS)[number];

export type WebReaderMode = "automatic" | "free" | "crawl4ai";
export const WEB_READER_MODES: WebReaderMode[] = [
  "automatic",
  "free",
  "crawl4ai",
];

export type WebSearchEngineStateKind =
  | "ready"
  | "needs-setup"
  | "invalid-key"
  | "connection-failed"
  | "rate-limited"
  | "quota-exhausted"
  | "environment-override"
  | "disconnected";

export interface WebSearchEngineDefinition {
  id: WebSearchEngineId;
  name: string;
  summary: string;
  typeLabel: string;
  toolLabel: string;
  sources: string[];
  credential?: {
    label: string;
    required: boolean;
    secretName: string;
    help: string;
  };
  setupHelp: string;
  readyStatus: string;
  /** Composer chip label when the engine has no credit balance. */
  chipLabel?: string;
  /** Chip label when an optional credential is saved. */
  chipLabelWithKey?: string;
  /** Below this balance the composer chip warns in amber. */
  lowCreditThreshold?: number;
}

export const WEB_SEARCH_ENGINES: WebSearchEngineDefinition[] = [
  {
    id: "exa",
    name: "Exa",
    summary: "AI search service, ready to use",
    typeLabel: "MCP",
    toolLabel: "web_search_exa",
    sources: ["Exa"],
    credential: {
      label: "Exa API key (optional)",
      required: false,
      secretName: "EXA_API_KEY",
      help: "Keyless MCP is rate limited. An optional key is stored in the system keychain and sent only as the x-api-key header.",
    },
    setupHelp:
      "Managed MCP connection pinned to web_search_exa. Keyless by default.",
    readyStatus: "Keyless MCP, rate limited. Optional API key",
    chipLabel: "Keyless",
    chipLabelWithKey: "API key",
  },
  {
    id: "ddgs",
    name: "DDGS",
    summary: "Free built-in search, more engines via optional ddgs tool",
    typeLabel: "Local CLI",
    toolLabel: "ddgs text",
    sources: ["DuckDuckGo", "Brave", "Wikipedia"],
    setupHelp:
      "Works out of the box via built-in free search. Optional: install ddgs on PATH or set CONTINUE_DDGS_COMMAND for more engines.",
    readyStatus: "Built-in free search ready",
    chipLabel: "Free",
  },
  {
    id: "ddgs-duckduckgo",
    name: "DuckDuckGo only",
    summary: "Privacy focused free built-in search",
    typeLabel: "Local CLI",
    toolLabel: "ddgs text",
    sources: ["DuckDuckGo"],
    setupHelp:
      "Works out of the box via built-in free search. Optional: install ddgs on PATH or set CONTINUE_DDGS_COMMAND for more engines.",
    readyStatus: "Built-in free search ready",
    chipLabel: "Free",
  },
  {
    id: "crawl4ai",
    name: "Crawl4AI",
    summary: "Paid search through your Crawl4AI account",
    typeLabel: "MCP",
    toolLabel: "search",
    sources: ["Crawl4AI"],
    credential: {
      label: "Crawl4AI API key",
      required: true,
      secretName: "CRAWL4AI_API_KEY",
      help: "Shared with the Web page reader. Stored in the system keychain. Search spends credits.",
    },
    setupHelp:
      "Managed MCP connection pinned to the search tool only. Catalog, account, batch, jobs, watch and scrape tools are denied.",
    readyStatus: "API key and credits",
    lowCreditThreshold: 100,
  },
];

export function webSearchEngine(
  id: WebSearchEngineId,
): WebSearchEngineDefinition {
  return WEB_SEARCH_ENGINES.find((engine) => engine.id === id)!;
}

export function isWebSearchEngineId(
  value: unknown,
): value is WebSearchEngineId {
  return (
    typeof value === "string" &&
    (WEB_SEARCH_ENGINE_IDS as readonly string[]).includes(value)
  );
}

/**
 * Normalize a persisted order: keep known unique ids in saved order,
 * append missing engines in definition order, and put the selected
 * engine first so position 1 is always the primary.
 */
export function normalizeWebSearchOrder(
  order: readonly string[] | undefined,
  selected: WebSearchEngineId = "exa",
): WebSearchEngineId[] {
  const out: WebSearchEngineId[] = [];
  for (const id of order ?? []) {
    if (isWebSearchEngineId(id) && !out.includes(id)) {
      out.push(id);
    }
  }
  for (const id of WEB_SEARCH_ENGINE_IDS) {
    if (!out.includes(id)) {
      out.push(id);
    }
  }
  return [selected, ...out.filter((id) => id !== selected)];
}

/** Parse CONTINUE_WEB_SEARCH_PROVIDER. Returns undefined when unset. */
export function parseWebSearchEnvOverride(
  value: string | undefined,
): WebSearchEngineId | undefined {
  const raw = value?.trim().toLowerCase();
  if (!raw) {
    return undefined;
  }
  if (isWebSearchEngineId(raw)) {
    return raw;
  }
  throw new Error(
    `Unknown web search provider "${raw}". Use one of: ${WEB_SEARCH_ENGINE_IDS.join(", ")}.`,
  );
}

export interface WebSearchEngineStatus {
  id: WebSearchEngineId;
  state: WebSearchEngineStateKind;
  message: string;
  hasKey?: boolean;
  creditsLeft?: number;
  connected: boolean;
}

export interface WebSearchStatus {
  engines: WebSearchEngineStatus[];
  /** Engine forced by CONTINUE_WEB_SEARCH_PROVIDER, when set. */
  environmentOverride?: WebSearchEngineId;
  effectiveOrder: WebSearchEngineId[];
}

/** Classify a backend failure into the generic state model. */
export function classifyWebSearchFailure(
  message: string,
): WebSearchEngineStateKind {
  if (/invalid|rejected|unauthorized|401|403/i.test(message)) {
    return "invalid-key";
  }
  if (/credits|quota|spending cap|402/i.test(message)) {
    return "quota-exhausted";
  }
  if (/rate limit|429|captcha|blocked/i.test(message)) {
    return "rate-limited";
  }
  if (/not found|install|no .*key|needs setup/i.test(message)) {
    return "needs-setup";
  }
  return "connection-failed";
}

export const WEB_SEARCH_STATE_LABELS: Record<WebSearchEngineStateKind, string> =
  {
    ready: "Ready",
    "needs-setup": "Needs setup or quota",
    "invalid-key": "Invalid key or sign-in",
    "connection-failed": "Connection failed",
    "rate-limited": "Rate limited or quota exhausted",
    "quota-exhausted": "Rate limited or quota exhausted",
    "environment-override": "Environment override",
    disconnected: "Disconnected",
  };

/**
 * Composer chip credit label for one engine. Paid engines show their
 * balance only when known, never a fake zero. Engines without a
 * balance show their definition label (Keyless, Free).
 */
export function webSearchChipLabel(
  definition: WebSearchEngineDefinition,
  status: WebSearchEngineStatus | undefined,
  formatCredits: (credits: number) => string,
): string | undefined {
  if (status?.creditsLeft !== undefined) {
    return formatCredits(status.creditsLeft);
  }
  if (definition.lowCreditThreshold !== undefined) {
    return undefined;
  }
  return status?.hasKey && definition.chipLabelWithKey
    ? definition.chipLabelWithKey
    : definition.chipLabel;
}

export function webSearchLowCredit(
  definition: WebSearchEngineDefinition,
  status: WebSearchEngineStatus | undefined,
): boolean {
  return (
    definition.lowCreditThreshold !== undefined &&
    status?.creditsLeft !== undefined &&
    status.creditsLeft < definition.lowCreditThreshold
  );
}
