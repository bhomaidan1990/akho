import { execFile } from "child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import {
  classifyWebSearchFailure,
  normalizeWebSearchOrder,
  parseWebSearchEnvOverride,
  webSearchEngine,
  WebSearchEngineId,
  WebSearchStatus,
} from "@continuedev/shared/webSearch/engines";

import { getDurableAuditLog } from "../audit/durableAuditLog";
import { ContextItem, ExperimentalConfig, FetchFunction } from "..";

/**
 * Web search providers.
 *
 * No Python is shipped: the adapter spawns a user-installed `ddgs`
 * CLI when present and only ever runs its `text` subcommand. When the
 * CLI is missing, a built-in DuckDuckGo lite search (Bing HTML as
 * second source) runs in-process so the free engines work out of the
 * box with nothing to install. The upstream `ddgs mcp` server is deliberately
 * not offered as a preset: it also exposes `search_books` (Anna's
 * Archive), images/news/videos and URL extraction, and this app has no
 * per-tool MCP allowlist to exclude them. Text-only spawning is the
 * enforcement mechanism for "no book search".
 *
 * Disclosure: queries leave the machine. Exa queries go to Exa's
 * keyless MCP endpoint; DDGS queries go directly from the user's
 * machine to each selected search engine (scraped HTML endpoints, so
 * engine terms/rate limits/CAPTCHAs apply). Every search is recorded
 * in the durable audit log (provider + engines + query length, never
 * the raw query) before dispatch; if the audit append fails the
 * search is blocked (fail closed).
 */

export type WebSearchProviderId = WebSearchEngineId;

/** Text engines the ddgs CLI accepts, minus `all` (hammers every engine). */
export const DDGS_ENGINES = [
  "auto",
  "bing",
  "brave",
  "duckduckgo",
  "google",
  "grokipedia",
  "mojeek",
  "startpage",
  "wikipedia",
  "yahoo",
  "yandex",
] as const;
export type DdgsEngine = (typeof DDGS_ENGINES)[number];

export const WEB_SEARCH_DISCLOSURE: Record<WebSearchProviderId, string> = {
  exa: "Web search sends queries to Exa MCP (keyless rate-limited, or with your optional API key).",
  ddgs: "Web search sends queries from this machine to the selected search engines via your installed ddgs CLI, or built-in DuckDuckGo/Bing when no CLI is installed. Text search only; no book/image/news/video search.",
  "ddgs-duckduckgo":
    "Web search sends queries from this machine to DuckDuckGo only, via your installed ddgs CLI or built-in DuckDuckGo when no CLI is installed. Text search only.",
  crawl4ai:
    "Web search sends queries to api.crawl4ai.com and spends Crawl4AI credits.",
};

export const DEFAULT_WEB_SEARCH_TIMEOUT_MS = 10_000;
export const MAX_WEB_SEARCH_TIMEOUT_MS = 30_000;
export const MAX_WEB_SEARCH_RESULTS = 10;
export const MAX_DDGS_ENGINES = 4;
export const MAX_WEB_SEARCH_QUERY_CHARS = 500;
const MAX_DDGS_TITLE_CHARS = 300;
const MAX_DDGS_SNIPPET_CHARS = 2_000;
const MAX_DDGS_STDOUT_BYTES = 1024 * 1024;

export interface WebSearchAuditEntry {
  timestamp: number;
  toolName: string;
  risk: "network";
  mode: "smart";
  reason: "web-search";
  outcome: "auto-approved";
  argSummary: string;
}

export type DdgsRunner = (
  command: string,
  args: string[],
  opts: { timeoutMs: number; env: Record<string, string>; cwd: string },
) => Promise<{ stdout: string; stderr: string }>;

export interface WebSearchOptions {
  preset?: ExperimentalConfig["webSearchPreset"];
  order?: ExperimentalConfig["webSearchOrder"];
  connectedEngines?: ExperimentalConfig["webSearchConnectedEngines"];
  /** Called when fallback switches engines, for a gentle notification. */
  onFallback?: (message: string) => void;
  /** "exa" (default) or "ddgs" (opt-in). Invalid values throw. */
  searchProvider?: string;
  /** DDGS engines: array or comma-separated string. */
  engines?: string | string[];
  /** ddgs executable name or path. Default "ddgs" (user-installed). */
  command?: string;
  timeoutMs?: number | string;
  maxResults?: number | string;
  region?: string;
  safesearch?: string;
  /** Injectable for tests; defaults to the durable audit log. */
  auditSink?: (entry: WebSearchAuditEntry) => unknown;
  /** Injectable for tests; defaults to execFile without a shell. */
  runner?: DdgsRunner;
  /** Injectable for tests; defaults to process.env. */
  env?: Record<string, string | undefined>;
}

export interface ResolvedWebSearchConfig {
  provider: WebSearchProviderId;
  order: WebSearchEngineId[];
  environmentOverride?: WebSearchEngineId;
  engines: DdgsEngine[];
  command: string;
  timeoutMs: number;
  maxResults: number;
  region?: string;
  safesearch: "on" | "moderate" | "off";
}

function clampInt(
  value: number | string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const n = typeof value === "string" ? Number(value) : value;
  if (n === undefined || !Number.isFinite(n)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export function parseDdgsEngines(
  value: string | string[] | undefined,
): DdgsEngine[] {
  if (value === undefined) {
    return ["duckduckgo", "brave"];
  }
  const parts = (Array.isArray(value) ? value : value.split(","))
    .map((p) => String(p).trim().toLowerCase())
    .filter(Boolean);
  const engines: DdgsEngine[] = [];
  for (const part of parts) {
    if (!(DDGS_ENGINES as readonly string[]).includes(part)) {
      throw new Error(
        `Unknown DDGS engine "${part}". Allowed text engines: ${DDGS_ENGINES.join(", ")}. ` +
          `Book/image/news/video search is not available.`,
      );
    }
    if (!engines.includes(part as DdgsEngine)) {
      engines.push(part as DdgsEngine);
    }
  }
  if (engines.length === 0) {
    throw new Error("DDGS web search needs at least one engine.");
  }
  if (engines.length > MAX_DDGS_ENGINES) {
    throw new Error(
      `DDGS web search allows at most ${MAX_DDGS_ENGINES} engines per search (got ${engines.length}).`,
    );
  }
  return engines;
}

export function resolveWebSearchConfig(
  requestedResults: number,
  options: WebSearchOptions = {},
): ResolvedWebSearchConfig {
  const env = options.env ?? process.env;
  const environmentOverride = parseWebSearchEnvOverride(
    env.CONTINUE_WEB_SEARCH_PROVIDER,
  );
  const providerOverride = options.searchProvider
    ? parseWebSearchEnvOverride(options.searchProvider)
    : environmentOverride;
  const rawProvider: WebSearchEngineId =
    providerOverride ?? options.preset ?? "exa";
  const command = (
    options.command ??
    env.CONTINUE_DDGS_COMMAND ??
    "ddgs"
  ).trim();
  if (!isAbsolute(command) && !/^[\w.-]+$/.test(command)) {
    throw new Error(
      `Invalid DDGS command "${command}": expected an executable name or absolute path, no arguments.`,
    );
  }
  const safesearch = (
    options.safesearch ?? "moderate"
  ).toLowerCase() as ResolvedWebSearchConfig["safesearch"];
  if (!["on", "moderate", "off"].includes(safesearch)) {
    throw new Error(
      `Invalid DDGS safesearch "${options.safesearch}": use on, moderate, or off.`,
    );
  }
  const region = options.region?.trim();
  if (region && !/^[a-z]{2}-[a-z]{2}$/i.test(region)) {
    throw new Error(
      `Invalid DDGS region "${region}": expected e.g. "us-en" or "de-de".`,
    );
  }
  let engines = options.engines ?? env.CONTINUE_DDGS_ENGINES;
  if (engines === undefined) {
    if (options.preset === "ddgs-duckduckgo") {
      engines = ["duckduckgo"];
    } else if (rawProvider === "ddgs" && providerOverride === undefined) {
      engines = ["duckduckgo", "brave", "wikipedia"];
    }
  }
  return {
    provider: rawProvider,
    order: options.searchProvider
      ? [rawProvider]
      : normalizeWebSearchOrder(options.order, rawProvider),
    environmentOverride,
    engines: parseDdgsEngines(engines),
    command,
    timeoutMs: clampInt(
      options.timeoutMs ?? env.CONTINUE_WEB_SEARCH_TIMEOUT_MS,
      DEFAULT_WEB_SEARCH_TIMEOUT_MS,
      1_000,
      MAX_WEB_SEARCH_TIMEOUT_MS,
    ),
    maxResults: clampInt(
      options.maxResults ?? requestedResults,
      5,
      1,
      MAX_WEB_SEARCH_RESULTS,
    ),
    region,
    safesearch,
  };
}

/**
 * Environment for the ddgs subprocess: an allowlist, so provider API
 * keys and other secrets in the app environment never reach it. Proxy
 * variables pass through because ddgs needs them on proxied networks.
 */
export function ddgsChildEnv(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const allowed = [
    "PATH",
    "HOME",
    "USERPROFILE",
    "SystemRoot",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
  ];
  const out: Record<string, string> = {};
  for (const key of allowed) {
    if (env[key]) {
      out[key] = env[key] as string;
    }
  }
  return out;
}

const defaultRunner: DdgsRunner = (command, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        cwd: opts.cwd,
        timeout: opts.timeoutMs,
        maxBuffer: MAX_DDGS_STDOUT_BYTES,
        shell: false,
        env: opts.env,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            Object.assign(error, {
              stdout: String(stdout ?? ""),
              stderr: String(stderr ?? ""),
            }),
          );
        } else {
          resolve({ stdout: String(stdout), stderr: String(stderr) });
        }
      },
    );
  });

async function auditWebSearch(
  config: ResolvedWebSearchConfig,
  query: string,
  options: WebSearchOptions,
  outcome = "dispatch",
): Promise<void> {
  const entry: WebSearchAuditEntry = {
    timestamp: Date.now(),
    toolName: "search_web",
    risk: "network",
    // The permission mode lives in the GUI; the GUI's own permission
    // audit entry carries it. This entry records provider disclosure.
    mode: "smart",
    reason: "web-search",
    outcome: "auto-approved",
    argSummary:
      `provider=${config.provider}` +
      (config.provider.startsWith("ddgs")
        ? ` engines=${config.engines.join(",")}`
        : "") +
      ` outcome=${outcome} maxResults=${config.maxResults} queryChars=${query.length}`,
  };
  try {
    await (
      options.auditSink ??
      (async (e) => {
        await getDurableAuditLog().append(e);
      })
    )(entry);
  } catch (e) {
    throw new Error(
      `Web search blocked: audit log unavailable (${e instanceof Error ? e.message : String(e)}). ` +
        `Queries are not sent without an audit record.`,
    );
  }
}

function dedupeAndCap(items: ContextItem[], max: number): ContextItem[] {
  const seen = new Set<string>();
  const out: ContextItem[] = [];
  for (const item of items) {
    const key = (item.description || item.name).trim().toLowerCase();
    if (key && seen.has(key)) {
      continue;
    }
    if (key) {
      seen.add(key);
    }
    out.push(item);
    if (out.length >= max) {
      break;
    }
  }
  return out;
}

export const EXA_ENDPOINT = new URL(
  "https://mcp.exa.ai/mcp?tools=web_search_exa",
);

async function fetchExaResults(
  query: string,
  config: ResolvedWebSearchConfig,
  fetchFn: FetchFunction,
  env: Record<string, string | undefined> = process.env,
): Promise<ContextItem[]> {
  const apiKey = env.EXA_API_KEY?.trim();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  let resp: any;
  let text: string;
  try {
    resp = await fetchFn(EXA_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(apiKey ? { "x-api-key": apiKey } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "web_search_exa",
          arguments: { query, objective: query, numResults: config.maxResults },
        },
      }),
      signal: controller.signal,
    });
    text = await resp.text();
  } catch (e) {
    if (controller.signal.aborted) {
      throw new Error(
        `Exa web search timed out after ${config.timeoutMs}ms. Connect again, raise CONTINUE_WEB_SEARCH_TIMEOUT_MS (max ${MAX_WEB_SEARCH_TIMEOUT_MS}), or check Settings > Web search > Connect Exa.`,
      );
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }

  if (!resp.ok) {
    if (resp.status === 403) {
      throw new Error(
        "Exa web search was refused (403): keyless mode needs a direct IPv4 connection. " +
          "Add an Exa API key under Settings > Web search > Connect Exa, or use a non-proxied connection.",
      );
    }
    if (resp.status === 429) {
      throw new Error(
        "Exa web search rate limit hit (429). Add an Exa API key under Settings > Web search > Connect Exa, or connect again later.",
      );
    }
    throw new Error(
      `Failed to fetch web context: ${resp.status} ${text.slice(0, 300)}`,
    );
  }
  const payload = text
    .split("\n")
    .filter((line: string) => line.startsWith("data:"))
    .map((line: string) => line.slice("data:".length))
    .pop();
  const message = JSON.parse(payload ?? text);
  const results: string = (message.result?.content ?? [])
    .map((part: { text?: string }) => part.text ?? "")
    .join("\n");
  if (message.error || message.result?.isError) {
    const detail = message.error?.message ?? results;
    if (/rate limit/i.test(detail)) {
      throw new Error(
        "rate limit hit on the free keyless tier. Add an Exa API key under Settings > Web search > Connect Exa, or connect again later.",
      );
    }
    throw new Error(
      `Failed to fetch web context: ${detail.split("\n")[0].slice(0, 200)}`,
    );
  }
  const items = results
    .split(/\n(?=Title: )/)
    .filter((result) => result.trim())
    .map((result) => ({
      name: result.match(/^Title: (.*)$/m)?.[1] ?? "Web result",
      description: result.match(/^URL: (.*)$/m)?.[1] ?? "",
      content: `Source: Exa (MCP web_search_exa)\n${result.trim()}`,
    }));
  return dedupeAndCap(items, config.maxResults);
}

export function parseDdgsTextOutput(
  stdout: string,
  engine?: DdgsEngine,
): ContextItem[] {
  const trimmed = stdout.trim();
  // ddgs prints "DDGSException: ..." to stdout and still exits 0.
  const start = trimmed.indexOf("[");
  if (start === -1) {
    throw new Error(
      trimmed.startsWith("DDGSException:")
        ? trimmed.slice(0, 300)
        : trimmed
          ? "ddgs returned unparseable output"
          : "ddgs returned no output",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed.slice(start));
  } catch {
    throw new Error("ddgs returned unparseable output");
  }
  if (!Array.isArray(parsed)) {
    throw new Error("ddgs returned unexpected output (expected a JSON array)");
  }
  const items: ContextItem[] = [];
  for (const row of parsed) {
    const title = typeof row?.title === "string" ? row.title.trim() : "";
    let href: string = typeof row?.href === "string" ? row.href.trim() : "";
    const body = typeof row?.body === "string" ? row.body.trim() : "";
    const target =
      /^(?:https?:)?\/\/duckduckgo\.com\/l\/\?uddg=(.*?)(?:&rut=.*)?$/i.exec(
        href,
      )?.[1];
    if (target !== undefined) {
      href = /^https?:\/\//i.test(target)
        ? target
        : (new URLSearchParams(`uddg=${target}`).get("uddg") ?? "");
    }
    if (!/^https?:\/\/\S+$/i.test(href) || !URL.canParse(href)) {
      continue;
    }
    const name = (title || href).slice(0, MAX_DDGS_TITLE_CHARS);
    const snippet = body.slice(0, MAX_DDGS_SNIPPET_CHARS);
    items.push({
      name,
      description: href,
      content: `Source: DDGS${engine ? ` (${engine})` : ""}\nTitle: ${name}\nURL: ${href}${snippet ? `\n${snippet}` : ""}`,
    });
  }
  return items;
}

async function fetchDdgsResults(
  query: string,
  config: ResolvedWebSearchConfig,
  options: WebSearchOptions,
  fetchFn: FetchFunction,
  engine: WebSearchEngineId,
): Promise<ContextItem[]> {
  const runner = options.runner ?? defaultRunner;
  const env = ddgsChildEnv(options.env ?? process.env);
  const perEngine = await Promise.all(
    config.engines.map(async (engine) => {
      // Text subcommand only — never books/images/news/videos/extract/mcp.
      const dir = await mkdtemp(join(tmpdir(), "continue-ddgs-"));
      const output = join(dir, "results.json");
      const args = [
        "text",
        "-q",
        query,
        "-m",
        String(config.maxResults),
        "-b",
        engine,
        "-s",
        config.safesearch,
        "-o",
        output,
        "-nc",
        ...(config.region ? ["-r", config.region] : []),
      ];
      try {
        const { stdout, stderr } = await runner(config.command, args, {
          cwd: dir,
          timeoutMs: config.timeoutMs,
          env,
        });
        const hasOutput = existsSync(output);
        const diagnostic =
          !hasOutput && /^\s*\[\s*(?:\{|\])/.test(stdout)
            ? stderr
            : `${stderr}\n${stdout}`;
        if (
          engine !== "auto" &&
          /backends do not exist or are disabled|using\s+['"]?auto\b/i.test(
            diagnostic,
          )
        ) {
          throw new Error(
            "Requested engine unavailable; discarded DDGS auto results.",
          );
        }
        if (/TimeoutException|timed out/i.test(diagnostic)) {
          throw new Error("Upstream request timed out.");
        }
        if (/captcha|rate.?limit|forbidden|\b(?:403|429)\b/i.test(diagnostic)) {
          throw new Error("Upstream blocked or rate limited the request.");
        }
        let json = stdout;
        if (hasOutput) {
          if ((await stat(output)).size > MAX_DDGS_STDOUT_BYTES) {
            throw new Error("DDGS result file exceeds the output limit");
          }
          json = await readFile(output, "utf8");
        }
        const text = json.trim();
        if (
          /^\[\s*\]$/.test(text) ||
          /^(?:DDGSException:\s*)?No results found\.?$/i.test(text) ||
          /^DDGSException: DDGSException\(['"]No results found\.?['"]\)$/i.test(
            text,
          )
        ) {
          return {
            items: [],
            empty: true,
            error: `DDGS engine ${engine}: No results found.`,
          };
        }
        const items = parseDdgsTextOutput(text, engine);
        if (!items.length) {
          throw new Error("No valid web URLs in DDGS results");
        }
        return { items, error: undefined };
      } catch (e: any) {
        // ddgs errors embed the engine URL incl. the query; strip it.
        const detail = String(e?.message ?? e)
          .replace(/https?:\/\/\S+/g, "[engine-url]")
          .replaceAll(query, "[query]")
          .slice(0, 300);
        const message =
          e?.code === "ENOENT"
            ? `DDGS CLI not found ("${config.command}") and built-in search unavailable.`
            : e?.killed || e?.signal === "SIGTERM"
              ? `DDGS engine ${engine} timed out after ${config.timeoutMs}ms.`
              : `DDGS engine ${engine} failed: ${detail}`;
        return {
          items: [] as ContextItem[],
          error: message,
          missingCli: e?.code === "ENOENT",
        };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }),
  );

  const failures = perEngine.filter((r) => r.error);
  if (failures.length === perEngine.length) {
    if (failures.every((f) => (f as any).missingCli)) {
      return fetchBuiltinResults(query, config, fetchFn, engine);
    }
    const detail = [...new Set(failures.map((f) => f.error))].join(" ");
    if (!failures.every((f) => f.empty)) {
      throw new Error(detail);
    }
    throw new Error(
      `No results found. No matches or engine blocking (CAPTCHA/rate limit). ` +
        `Try other engines (CONTINUE_DDGS_ENGINES) or reorder engines in Settings > Web search.`,
    );
  }
  // Round-robin merge so one engine cannot crowd out the others.
  const merged: ContextItem[] = [];
  const longest = Math.max(...perEngine.map((r) => r.items.length), 0);
  for (let i = 0; i < longest; i++) {
    for (const r of perEngine) {
      if (r.items[i]) {
        merged.push(r.items[i]);
      }
    }
  }
  const capped = dedupeAndCap(merged, config.maxResults);
  if (failures.length > 0) {
    capped.push({
      name: "Web search warning",
      description: "",
      content: [...new Set(failures.map((f) => f.error))].join(" "),
    });
  }
  return capped;
}

function decodeHtml(text: string): string {
  return text
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/\s+/g, " ")
    .trim();
}

function builtinItems(
  rows: { title: string; href: string; snippet: string }[],
  source: string,
  max: number,
): ContextItem[] {
  const items: ContextItem[] = [];
  for (const row of rows) {
    if (!/^https?:\/\/\S+$/i.test(row.href) || !URL.canParse(row.href)) {
      continue;
    }
    const name = (row.title || row.href).slice(0, MAX_DDGS_TITLE_CHARS);
    const snippet = row.snippet.slice(0, MAX_DDGS_SNIPPET_CHARS);
    items.push({
      name,
      description: row.href,
      content: `Source: ${source} (built-in)\nTitle: ${name}\nURL: ${row.href}${snippet ? `\n${snippet}` : ""}`,
    });
  }
  return dedupeAndCap(items, max);
}

function htmlAttr(attrs: string, name: string): string {
  const match = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
    "i",
  ).exec(attrs);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
}

function hasClass(attrs: string, token: string): boolean {
  return htmlAttr(attrs, "class").split(/\s+/).includes(token);
}

function anchors(html: string): { attrs: string; text: string }[] {
  return [
    ...html.matchAll(
      /<a\b([^>]*)>([\s\S]*?)(?:<\/a\s*>|(?=<a\b)|(?=<\/t[dr]\b)|$)/gi,
    ),
  ].map((match) => ({ attrs: match[1], text: match[2] }));
}

function resolveHref(href: string, base: string): string {
  const decoded = decodeHtml(href);
  if (!decoded.startsWith("/")) return decoded;
  try {
    return new URL(decoded, base).toString();
  } catch {
    return "";
  }
}

export function parseDuckDuckGoLite(html: string, max: number): ContextItem[] {
  const snippets = [
    ...html.matchAll(
      /<(?:td|div|p)\b([^>]*)>([\s\S]*?)(?:<\/(?:td|div|p)\s*>|(?=<tr\b)|$)/gi,
    ),
  ]
    .filter((match) => hasClass(match[1], "result-snippet"))
    .map((match) => decodeHtml(match[2]));
  const rows = anchors(html)
    .filter((anchor) => hasClass(anchor.attrs, "result-link"))
    .map((anchor, i) => {
      let href = decodeHtml(htmlAttr(anchor.attrs, "href"));
      const target = /[?&]uddg=([^&]+)/.exec(href)?.[1];
      if (target) {
        try {
          href = decodeURIComponent(target);
        } catch {
          href = "";
        }
      } else {
        href = resolveHref(href, "https://lite.duckduckgo.com/");
      }
      return {
        title: decodeHtml(anchor.text),
        href,
        snippet: snippets[i] ?? "",
      };
    });
  return builtinItems(rows, "DuckDuckGo", max);
}

export function parseBingHtml(html: string, max: number): ContextItem[] {
  const rows: { title: string; href: string; snippet: string }[] = [];
  const blocks = html.split(/(?=<li\b[^>]*>)/i).filter((block) => {
    const attrs = /^<li\b([^>]*)>/i.exec(block)?.[1] ?? "";
    return hasClass(attrs, "b_algo");
  });
  for (const block of blocks) {
    const anchor = anchors(block)[0];
    if (!anchor) continue;
    let href = decodeHtml(htmlAttr(anchor.attrs, "href"));
    const encoded = /[?&]u=a1([^&]+)/.exec(href)?.[1];
    if (encoded) {
      try {
        href = Buffer.from(
          encoded.replace(/-/g, "+").replace(/_/g, "/"),
          "base64",
        ).toString("utf8");
      } catch {
        href = "";
      }
    } else {
      href = resolveHref(href, "https://www.bing.com/");
    }
    const snippet =
      [...block.matchAll(/<p\b[^>]*>([\s\S]*?)(?:<\/p\s*>|$)/gi)][0]?.[1] ?? "";
    rows.push({
      title: decodeHtml(anchor.text),
      href,
      snippet: decodeHtml(snippet),
    });
  }
  return builtinItems(rows, "Bing", max);
}

export function bingSafeSearchParam(
  safesearch: ResolvedWebSearchConfig["safesearch"],
): string | undefined {
  return { on: "strict", moderate: "moderate", off: "off" }[safesearch];
}

async function fetchBuiltinResults(
  query: string,
  config: ResolvedWebSearchConfig,
  fetchFn: FetchFunction,
  engine: WebSearchEngineId,
): Promise<ContextItem[]> {
  const headers = {
    "User-Agent":
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
    Accept: "text/html",
  };
  const sources: {
    label: string;
    url: string;
    parse: typeof parseDuckDuckGoLite;
  }[] = [
    {
      label: "DuckDuckGo lite",
      url: `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}${config.safesearch === "on" ? "&kp=1" : config.safesearch === "off" ? "&kp=-1" : ""}`,
      parse: parseDuckDuckGoLite,
    },
  ];
  const reasons: string[] = [];
  if (engine !== "ddgs-duckduckgo") {
    const adlt = bingSafeSearchParam(config.safesearch);
    if (adlt) {
      sources.push({
        label: "Bing",
        url: `https://www.bing.com/search?q=${encodeURIComponent(query)}&count=${config.maxResults}&adlt=${adlt}`,
        parse: parseBingHtml,
      });
    } else {
      reasons.push(
        `Bing: skipped, cannot enforce SafeSearch "${config.safesearch}"`,
      );
    }
  }
  for (const source of sources) {
    try {
      const response: any = await fetchFn(source.url, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(config.timeoutMs),
      });
      const html = String(await response.text()).slice(0, 1024 * 1024);
      if (!response.ok) {
        reasons.push(`${source.label}: HTTP ${response.status}`);
        continue;
      }
      const items = source.parse(html, config.maxResults);
      if (items.length) return items;
      reasons.push(
        `${source.label}: no results extracted from ${html.length} chars (blocked, empty, or markup changed)`,
      );
    } catch (e) {
      reasons.push(
        `${source.label}: ${e instanceof Error ? e.message.split("\n")[0].slice(0, 80) : "failed"}`,
      );
    }
  }
  throw new Error(
    `built-in free search failed (${[...new Set(reasons)].join("; ")}). Install ddgs or connect another engine in Settings > Web search.`,
  );
}

export const CRAWL4AI_MCP_ENDPOINT = "https://api.crawl4ai.com/mcp";
const CRAWL4AI_BALANCE_ENDPOINT = "https://api.crawl4ai.com/tools/balance";
const MAX_CRAWL4AI_SEARCH_CHARS = 8_000;

function mcpTextItems(
  text: string,
  source: string,
  max: number,
): ContextItem[] {
  // Crawl4AI MCP returns a JSON envelope with rows plus balance and
  // usage metadata. Parse rows into structured results and never pass
  // account metadata or raw JSON to the model as if it were evidence.
  try {
    const parsed = JSON.parse(text);
    const rows = Array.isArray(parsed?.rows)
      ? parsed.rows
      : Array.isArray(parsed?.data?.rows)
        ? parsed.data.rows
        : Array.isArray(parsed?.results)
          ? parsed.results
          : undefined;
    if (rows) {
      const items = rows
        .map((row: any) => {
          const title = String(row?.title ?? row?.name ?? "").trim();
          const url = String(row?.url ?? row?.href ?? row?.link ?? "").trim();
          const snippet = String(
            row?.snippet ??
              row?.body ??
              row?.description ??
              row?.content ??
              row?.text ??
              row?.markdown ??
              "",
          ).trim();
          const date = String(
            row?.date ?? row?.publishedDate ?? row?.published_date ?? "",
          ).trim();
          if (!title && !url && !snippet) return undefined;
          return {
            name: title || url || `${source} result`,
            description: url,
            content: [
              `Source: ${source} (MCP search)`,
              title ? `Title: ${title}` : "",
              url ? `URL: ${url}` : "",
              date ? `Date: ${date}` : "",
              snippet ? `Snippet: ${snippet}` : "",
            ]
              .filter(Boolean)
              .join("\n"),
          } as ContextItem;
        })
        .filter(Boolean) as ContextItem[];
      if (items.length) return dedupeAndCap(items, max);
    }
  } catch {
    // Plain text MCP results fall through to block parsing.
  }
  const capped = text.slice(0, MAX_CRAWL4AI_SEARCH_CHARS);
  const blocks = capped
    .split(/\n(?=(?:Title:|#{1,3}\s|https?:\/\/))/)
    .map((block) => block.trim())
    .filter(Boolean);
  const items = (blocks.length ? blocks : [capped]).map((block) => ({
    name:
      block.match(/^Title:\s*(.+)$/m)?.[1] ??
      block.match(/^#{1,3}\s+(.+)$/m)?.[1] ??
      `${source} result`,
    description: block.match(/https?:\/\/\S+/)?.[0] ?? "",
    content: `Source: ${source}\n${block}`,
  }));
  return dedupeAndCap(items, max);
}

async function crawl4aiBalance(
  fetchFn: FetchFunction,
  env: Record<string, string | undefined>,
  timeoutMs: number,
): Promise<number | undefined> {
  const key = env.CRAWL4AI_API_KEY?.trim();
  if (!key) {
    throw new Error(
      "Crawl4AI needs setup: add an API key under Settings > Web search > Connect Crawl4AI.",
    );
  }
  const response: any = await fetchFn(CRAWL4AI_BALANCE_ENDPOINT, {
    method: "GET",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let json: any = {};
  try {
    json = JSON.parse(text);
  } catch {
    // Balance shape is best effort; status code still classifies.
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error(
      "Crawl4AI rejected the saved API key (invalid key). Replace it under Settings > Web search > Connect Crawl4AI.",
    );
  }
  if (response.status === 402) {
    throw new Error("Crawl4AI credits are used up (quota exhausted).");
  }
  if (!response.ok) {
    throw new Error(
      `Crawl4AI balance check failed: HTTP ${response.status} ${String(json.message ?? "").slice(0, 200)}`,
    );
  }
  const credits = [json.credits_left, json.monthly_allowance_left]
    .filter((v) => v !== null && v !== undefined && v !== "")
    .map(Number)
    .filter(Number.isFinite);
  const left = credits.length ? Math.min(...credits) : undefined;
  if (left !== undefined && left <= 0) {
    throw new Error("Crawl4AI credits are used up (quota exhausted).");
  }
  return left;
}

/**
 * Managed internal MCP search for Crawl4AI. Only the search tool is
 * ever called; catalog, account, batch, jobs, watch and scrape tools
 * are never requested. A timeout is ambiguous for a paid call, so it
 * is never retried automatically.
 */
async function fetchCrawl4aiResults(
  query: string,
  config: ResolvedWebSearchConfig,
  fetchFn: FetchFunction,
  env: Record<string, string | undefined>,
): Promise<ContextItem[]> {
  await crawl4aiBalance(fetchFn, env, config.timeoutMs);
  const key = env.CRAWL4AI_API_KEY!.trim();
  let response: any;
  let text: string;
  try {
    response = await fetchFn(CRAWL4AI_MCP_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "search",
          arguments: { q: query, rich: true },
        },
      }),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    text = await response.text();
  } catch (e) {
    if (
      (e as Error)?.name === "TimeoutError" ||
      (e as Error)?.name === "AbortError"
    ) {
      throw new Error(
        "Crawl4AI search timed out. The paid call may have completed, so it was not retried automatically.",
      );
    }
    throw e;
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error(
      "Crawl4AI rejected the saved API key (invalid key). Replace it under Settings > Web search > Connect Crawl4AI.",
    );
  }
  if (response.status === 402) {
    throw new Error("Crawl4AI credits are used up (quota exhausted).");
  }
  if (response.status === 429) {
    throw new Error("Crawl4AI rate limit hit (429).");
  }
  if (!response.ok) {
    throw new Error(
      `Crawl4AI search failed: HTTP ${response.status} ${text.slice(0, 300)}`,
    );
  }
  const payload = text
    .split("\n")
    .filter((line: string) => line.startsWith("data:"))
    .map((line: string) => line.slice("data:".length))
    .pop();
  const message = JSON.parse(payload ?? text);
  const results: string = (message.result?.content ?? [])
    .map((part: { text?: string }) => part.text ?? "")
    .join("\n")
    .trim();
  if (message.error || message.result?.isError || !results) {
    throw new Error(
      `Crawl4AI search failed: ${message.error?.message ?? results.slice(0, 300) ?? "empty result"}`,
    );
  }
  return mcpTextItems(results, "Crawl4AI", config.maxResults);
}

async function fetchEngineResults(
  engine: WebSearchEngineId,
  query: string,
  config: ResolvedWebSearchConfig,
  fetchFn: FetchFunction,
  options: WebSearchOptions,
): Promise<ContextItem[]> {
  const env = options.env ?? process.env;
  const engineConfig: ResolvedWebSearchConfig = {
    ...config,
    provider: engine,
    engines:
      engine === "ddgs-duckduckgo"
        ? ["duckduckgo"]
        : engine === "ddgs" &&
            options.engines === undefined &&
            !env.CONTINUE_DDGS_ENGINES
          ? ["duckduckgo", "brave", "wikipedia"]
          : config.engines,
  };
  await auditWebSearch(engineConfig, query, options);
  try {
    const items =
      engine === "exa"
        ? await fetchExaResults(query, engineConfig, fetchFn, env)
        : engine === "crawl4ai"
          ? await fetchCrawl4aiResults(query, engineConfig, fetchFn, env)
          : await fetchDdgsResults(
              query,
              engineConfig,
              options,
              fetchFn,
              engine,
            );
    await auditWebSearch(engineConfig, query, options, "success").catch(
      () => {},
    );
    return items;
  } catch (e) {
    await auditWebSearch(
      engineConfig,
      query,
      options,
      classifyWebSearchFailure(e instanceof Error ? e.message : String(e)),
    ).catch(() => {});
    throw e;
  }
}

function datesInText(text: string): Date[] {
  const dates: Date[] = [];
  const months: Record<string, number> = {
    january: 0,
    february: 1,
    march: 2,
    april: 3,
    may: 4,
    june: 5,
    july: 6,
    august: 7,
    september: 8,
    october: 9,
    november: 10,
    december: 11,
    jan: 0,
    feb: 1,
    mar: 2,
    apr: 3,
    jun: 5,
    jul: 6,
    aug: 7,
    sep: 8,
    sept: 8,
    oct: 9,
    nov: 10,
    dec: 11,
  };
  for (const m of text.matchAll(/(\d{4})-(\d{2})-(\d{2})/g)) {
    dates.push(new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])));
  }
  for (const m of text.matchAll(
    /\b(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\s+(\d{4})\b/gi,
  )) {
    dates.push(new Date(Date.UTC(+m[3], months[m[2].toLowerCase()], +m[1])));
  }
  for (const m of text.matchAll(
    /\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\s+(\d{1,2}),?\s+(\d{4})\b/gi,
  )) {
    dates.push(new Date(Date.UTC(+m[3], months[m[1].toLowerCase()], +m[2])));
  }
  for (const m of text.matchAll(/\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b/g)) {
    dates.push(new Date(Date.UTC(+m[3], +m[2] - 1, +m[1])));
  }
  return dates.filter((d) => !Number.isNaN(d.getTime()));
}

/**
 * Evidence gate: an engine that returns only generic or out-of-range
 * results has not answered a dated current-info query. Treat that as
 * a failed attempt and fall back to the next ordered engine instead
 * of handing the model insufficient evidence to guess from.
 */
export function webSearchEvidenceProblem(
  query: string,
  items: ContextItem[],
): string | undefined {
  const evidence = items.filter((i) => i.name !== "Web search warning");
  const withUrls = evidence.filter((i) =>
    /^https?:\/\/\S+$/.test(i.description ?? ""),
  );
  if (!withUrls.length) return "returned no result URLs";
  const range = query.match(
    /date range (\d{4}-\d{2}-\d{2}) to (\d{4}-\d{2}-\d{2})/i,
  );
  if (range) {
    const start = new Date(`${range[1]}T00:00:00Z`).getTime();
    const end = new Date(`${range[2]}T23:59:59Z`).getTime();
    const text = evidence.map((i) => i.content).join("\n");
    const inRange = datesInText(text).some(
      (d) => d.getTime() >= start && d.getTime() <= end,
    );
    if (!inRange) {
      return `returned no evidence dated ${range[1]} to ${range[2]}`;
    }
  }
  return undefined;
}

function shortReason(reason: string): string {
  const first = reason.replace(/\s+/g, " ").trim();
  if (first.length <= 160) return first;
  if (/rate limit/i.test(first)) return "rate limit";
  const sentence = first.split(". ")[0];
  return sentence.length > 160 ? `${sentence.slice(0, 157)}...` : sentence;
}

export async function fetchWebSearchResults(
  query: string,
  n: number,
  fetchFn: FetchFunction,
  options: WebSearchOptions = {},
): Promise<ContextItem[]> {
  const trimmed = query.trim().slice(0, MAX_WEB_SEARCH_QUERY_CHARS);
  if (!trimmed) {
    throw new Error("Web search query is empty.");
  }
  const config = resolveWebSearchConfig(n, options);
  const attempts: string[] = [];
  for (const engine of config.order) {
    if (
      engine === "crawl4ai" &&
      !(options.env ?? process.env).CRAWL4AI_API_KEY?.trim()
    ) {
      continue;
    }
    try {
      const items = await fetchEngineResults(
        engine,
        trimmed,
        config,
        fetchFn,
        options,
      );
      const problem = webSearchEvidenceProblem(trimmed, items);
      if (problem) {
        attempts.push(
          `${webSearchEngine(engine).name} insufficient: ${problem}`,
        );
        continue;
      }
      if (attempts.length) {
        const warning =
          `Web search fallback: ${attempts.join(" ")} ` +
          `Results below are from ${webSearchEngine(engine).name}.`;
        options.onFallback?.(warning);
        return [
          {
            name: "Web search warning",
            description: "",
            content: warning,
          },
          ...items,
        ];
      }
      return items;
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      attempts.push(
        `${webSearchEngine(engine).name} failed: ${shortReason(reason)}`,
      );
    }
  }
  throw new Error(
    `Web search failed on every engine in your order. ${attempts.join(" ")}`,
  );
}

function commandExists(
  command: string,
  env: Record<string, string | undefined>,
): boolean {
  if (isAbsolute(command)) {
    return existsSync(command);
  }
  return (env.PATH ?? "")
    .split(":")
    .filter(Boolean)
    .some((dir) => existsSync(join(dir, command)));
}

/** Generic status for Settings, computed without spending credits. */
export async function getWebSearchStatus(
  fetchFn: FetchFunction,
  options: WebSearchOptions = {},
): Promise<WebSearchStatus> {
  const env = options.env ?? process.env;
  const config = resolveWebSearchConfig(5, options);
  const connected = new Set(options.connectedEngines ?? []);
  const engines = await Promise.all(
    config.order.map(async (id) => {
      const base = { id, connected: connected.has(id) };
      if (config.environmentOverride && id === config.environmentOverride) {
        return {
          ...base,
          state: "environment-override" as const,
          message: `Forced by CONTINUE_WEB_SEARCH_PROVIDER=${id}. Effective order: ${config.order.join(", ")}.`,
        };
      }
      if (id === "exa") {
        return {
          ...base,
          state: "ready" as const,
          hasKey: Boolean(env.EXA_API_KEY?.trim()),
          message: env.EXA_API_KEY?.trim()
            ? "API key saved. Managed MCP pinned to web_search_exa."
            : "Keyless MCP, rate limited. Optional API key.",
        };
      }
      if (id === "crawl4ai") {
        if (!env.CRAWL4AI_API_KEY?.trim()) {
          return {
            ...base,
            state: "needs-setup" as const,
            hasKey: false,
            message: "Needs setup: add a Crawl4AI API key.",
          };
        }
        try {
          const creditsLeft = await crawl4aiBalance(
            fetchFn,
            env,
            config.timeoutMs,
          );
          return {
            ...base,
            state: "ready" as const,
            hasKey: true,
            creditsLeft,
            message:
              "Key saved and credits available. Managed MCP pinned to search.",
          };
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          return {
            ...base,
            state: classifyWebSearchFailure(message),
            hasKey: true,
            message,
          };
        }
      }
      const installed = commandExists(config.command, env);
      return {
        ...base,
        state: "ready" as const,
        message: installed
          ? "ddgs found. Text search only."
          : "Built-in free search ready. Optional ddgs CLI adds more engines.",
      };
    }),
  );
  return {
    engines,
    environmentOverride: config.environmentOverride,
    effectiveOrder: config.order,
  };
}

/** Validate one engine connection without running a paid search. */
export async function validateWebSearchEngine(
  engine: WebSearchEngineId,
  fetchFn: FetchFunction,
  options: WebSearchOptions = {},
): Promise<{ engine: WebSearchEngineId; message: string }> {
  const env = options.env ?? process.env;
  const config = resolveWebSearchConfig(5, { ...options, preset: engine });
  if (engine === "crawl4ai") {
    await crawl4aiBalance(fetchFn, env, config.timeoutMs);
    return { engine, message: "Crawl4AI connected. Search tool only." };
  }
  if (engine === "exa") {
    const apiKey = env.EXA_API_KEY?.trim();
    const response: any = await fetchFn(EXA_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(apiKey ? { "x-api-key": apiKey } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    const text = await response.text();
    if (response.status === 403) {
      throw new Error(
        "Exa refused the connection (403). Add an Exa API key under Settings > Web search > Connect Exa.",
      );
    }
    if (response.status === 429) {
      throw new Error(
        "Exa rate limit hit (429). Add an Exa API key under Settings > Web search > Connect Exa.",
      );
    }
    if (!response.ok || !text.includes("web_search_exa")) {
      throw new Error(`Exa MCP connection failed: HTTP ${response.status}`);
    }
    return { engine, message: "Exa connected. Pinned to web_search_exa." };
  }
  if (!commandExists(config.command, env)) {
    return {
      engine,
      message: `${webSearchEngine(engine).name} connected via built-in free search. Optional ddgs CLI adds more engines.`,
    };
  }
  return { engine, message: `${webSearchEngine(engine).name} connected.` };
}
