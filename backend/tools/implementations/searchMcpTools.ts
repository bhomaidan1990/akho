import { ToolExtras } from "../..";
import { listMcpDiscoveryServers } from "../../context/mcp/mcpDiscoveryServers";
import { recordToolingTrace } from "../../diagnostics/toolingTrace";
import { ToolImpl } from ".";
import { summarizeMcpInputSchema } from "@continuedev/shared/tools/mcpArgumentValidation";
import { mcpPresetToolModalities } from "@continuedev/shared/context/mcp/mcpPresets";
import {
  evaluateMcpToolCapability,
  resolveMcpToolModalities,
} from "@continuedev/shared/context/mcp/mcpToolModalities";
import { MCPManagerSingleton } from "../../context/mcp/MCPManagerSingleton";
import { mcpModelCapability } from "./readImage";

export {
  failingFieldsFromMessage,
  mcpFailureSchemaContext,
  summarizeMcpInputSchema,
  validateMcpToolArguments,
  validateMcpToolArgumentsDetailed,
  type McpArgumentValidation,
} from "@continuedev/shared/tools/mcpArgumentValidation";

const MAX_DISCOVERY_RESULTS = 5;
// 160 (was 200) so per-tool modality annotation (issue 446) fits
// inside the same overall discovery size cap.
const MAX_DESCRIPTION_CHARS = 160;
// Ranking scans at most this many schema properties per tool (#429),
// matching the shared argument summary cap.
const MAX_SCHEMA_PROPERTIES = 24;

interface McpToolMatch {
  server_id: string;
  server_name: string;
  tool_name: string;
  description: string;
  server_state?: string;
  usable_now?: boolean;
  reason?: string;
  cached?: boolean;
  cache_age_seconds?: number;
  arguments: {
    required: string[];
    properties: Record<string, string>;
  };
  /**
   * Resolved modalities (issue 446), compact "input->output" form
   * so discovery size stays capped: for example "text->image+text".
   */
  modalities: string;
  /** Present only when the selected model cannot use this tool. */
  unavailable?: string;
}

function rawTokenize(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1);
}

// Light stemming so plurals and verb forms meet: issues/issue,
// creating/create, changed/change. Internal normalization only, applied
// to query, tool fields and the synonym table alike.
function stem(token: string): string {
  let t = token;
  if (t.length > 4 && t.endsWith("ies")) t = `${t.slice(0, -3)}y`;
  else if (t.length > 5 && t.endsWith("ing")) {
    t = t.slice(0, -3);
    if (/(.)\1$/.test(t)) t = t.slice(0, -1);
  } else if (t.length > 4 && t.endsWith("ed")) t = t.slice(0, -2);
  else if (t.length > 4 && /(?:s|x|z|ch|sh)es$/.test(t)) t = t.slice(0, -2);
  else if (t.length > 3 && t.endsWith("s") && !t.endsWith("ss"))
    t = t.slice(0, -1);
  if (t.length > 4 && t.endsWith("e")) t = t.slice(0, -1);
  return t;
}

// Splits snake_case, kebab-case and camelCase tool names alike, so
// create_pull_request, create-pull-request and createPullRequest all
// tokenize to create/pull/request (#429).
function tokenize(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1)
    .map(stem);
}

const QUERY_STOPWORDS = new Set(
  [
    "the",
    "a",
    "an",
    "to",
    "for",
    "of",
    "in",
    "on",
    "with",
    "my",
    "me",
    "i",
    "please",
    "need",
    "want",
    "can",
    "you",
    "what",
    "is",
    "are",
    "do",
    "does",
    "how",
    "this",
    "that",
    "it",
    "and",
    "or",
    "by",
    "from",
    "into",
    "as",
    "at",
  ].map(stem),
);

// Synonym groups for common operation and noun pairs. A synonym match
// scores below an exact match in the same field, so exact tool names
// still win. Embeddings stay behind the #429 gate: this lexical layer
// is measured on the fixture corpus first.
const SYNONYM_GROUPS: string[][] = [
  ["create", "add", "make", "new", "open", "submit", "draw", "insert"],
  ["delete", "remove", "erase", "drop", "destroy"],
  ["search", "find", "lookup", "query"],
  ["list", "show", "enumerate"],
  ["get", "fetch", "retrieve"],
  ["update", "edit", "modify", "change", "set"],
  ["move", "rename", "relocate"],
  ["screenshot", "capture", "image", "picture", "photo"],
  ["diagram", "flowchart", "drawing", "chart"],
  ["object", "mesh"],
  ["repository", "repo"],
  ["issue", "ticket"],
  ["execute", "run"],
  ["start", "launch", "begin"],
  ["stop", "close", "end"],
];
const SYNONYMS = new Map<string, Set<string>>();
for (const group of SYNONYM_GROUPS) {
  const stemmed = group.map(stem);
  for (const token of stemmed) {
    SYNONYMS.set(token, new Set(stemmed.filter((other) => other !== token)));
  }
}

function fieldScore(
  token: string,
  fieldTokens: Set<string>,
  exact: number,
  synonym: number,
): number {
  if (fieldTokens.has(token)) return exact;
  const synonyms = SYNONYMS.get(token);
  if (synonyms) {
    for (const candidate of synonyms) {
      if (fieldTokens.has(candidate)) return synonym;
    }
  }
  return 0;
}

// Operation classes: a query asking to create should not rank a
// read-only getter first just because it shares a noun (the Blender
// top-5 miss in #429). Read-class verbs are mutually compatible.
const OPERATION_CLASSES: Record<string, string> = {};
for (const [operationClass, verbs] of Object.entries({
  create: [
    "create",
    "add",
    "make",
    "open",
    "submit",
    "draw",
    "insert",
    "generate",
  ],
  read: [
    "get",
    "list",
    "search",
    "find",
    "read",
    "fetch",
    "show",
    "query",
    "view",
  ],
  delete: ["delete", "remove", "erase", "drop"],
  update: ["update", "edit", "modify", "change", "set", "move", "rename"],
  merge: ["merge"],
  export: ["export", "download"],
})) {
  for (const verb of verbs) OPERATION_CLASSES[stem(verb)] = operationClass;
}

const OPAQUE_REQUIRED_TOKENS = new Set([
  "id",
  "uid",
  "uuid",
  "guid",
  "token",
  "handle",
]);

interface RankingCandidate {
  serverName: string;
  serverMetadata?: string;
  serverTags?: string[];
  toolName: string;
  toolTitle?: string;
  description: string;
  inputSchema: any;
}

export function scoreMcpToolMatch(
  queryTokens: string[],
  candidate: RankingCandidate,
) {
  const nameTokens = tokenize(candidate.toolName);
  const nameSet = new Set(nameTokens);
  const serverSet = new Set(tokenize(candidate.serverName));
  const tagSet = new Set(tokenize((candidate.serverTags ?? []).join(" ")));
  const metadataSet = new Set(
    tokenize((candidate.serverMetadata ?? "").slice(0, 600)),
  );
  const descriptionSet = new Set(
    tokenize(`${candidate.toolTitle ?? ""} ${candidate.description}`),
  );
  const schema =
    candidate.inputSchema && typeof candidate.inputSchema === "object"
      ? candidate.inputSchema
      : {};
  const propertyNames =
    schema.properties && typeof schema.properties === "object"
      ? Object.keys(schema.properties).slice(0, MAX_SCHEMA_PROPERTIES)
      : [];
  const propertySet = new Set(propertyNames.flatMap((name) => tokenize(name)));

  // Phrase synonyms: merge request and pull request name the same
  // operation on different servers. The virtual token scores at a
  // discount so an exact phrase on the named server still wins.
  const weightedTokens = queryTokens.map((token) => ({ token, weight: 1 }));
  for (let i = 0; i + 1 < queryTokens.length; i++) {
    const pair = `${queryTokens[i]} ${queryTokens[i + 1]}`;
    if (pair === `${stem("merge")} ${stem("request")}`) {
      weightedTokens.push({ token: stem("pull"), weight: 0.8 });
    } else if (pair === `${stem("pull")} ${stem("request")}`) {
      weightedTokens.push({ token: stem("merge"), weight: 0.8 });
    }
  }

  let score = 0;
  let metadataScore = 0;
  let propertyScore = 0;
  const matchedNameTokens = new Set<string>();
  for (const { token, weight } of weightedTokens) {
    let best = fieldScore(token, nameSet, 10, 7);
    if (best === 10) matchedNameTokens.add(token);
    if (best === 0 && token.length >= 4) {
      // Prefix match: config matches configure, auth matches authorize.
      for (const nameToken of nameSet) {
        if (nameToken.startsWith(token) || token.startsWith(nameToken)) {
          best = 5;
          break;
        }
      }
    }
    best = Math.max(best, fieldScore(token, serverSet, 4, 2));
    best = Math.max(best, fieldScore(token, tagSet, 3.5, 2));
    const metadata = fieldScore(token, metadataSet, 1.5, 0.75);
    if (metadata > best) {
      metadataScore += metadata;
      best = metadata;
    }
    const property = fieldScore(token, propertySet, 3, 1.5);
    if (property > best) {
      propertyScore += property;
      best = property;
    }
    best = Math.max(best, fieldScore(token, descriptionSet, 2, 1));
    score += best * weight;
  }
  // Metadata and schema matches are tiebreakers, not the main signal:
  // cap their total contribution so a long preset description or a
  // wide schema cannot flood the top 5.
  score -= Math.max(0, metadataScore - 3);
  score -= Math.max(0, propertyScore - 6);
  if (score <= 0) return 0;

  // Adjacent query tokens appearing adjacently in the tool name, and
  // the share of the tool name the query covers, separate similarly
  // named tools (read_file over get_file_contents for a read query).
  for (let i = 0; i + 1 < queryTokens.length; i++) {
    const at = nameTokens.indexOf(queryTokens[i]);
    if (at >= 0 && nameTokens[at + 1] === queryTokens[i + 1]) score += 6;
  }
  if (nameTokens.length > 0) {
    score += (matchedNameTokens.size / nameTokens.length) * 4;
  }
  const matchedInNameOrder = nameTokens.filter((token) =>
    matchedNameTokens.has(token),
  );
  if (
    matchedInNameOrder.length >= 2 &&
    matchedInNameOrder.every(
      (token, index) =>
        index === 0 ||
        queryTokens.indexOf(matchedInNameOrder[index - 1]) <
          queryTokens.indexOf(token),
    )
  ) {
    score += 2;
  }

  // An explicitly named server is a strong signal, unless the token
  // is a generic operation verb that happens to be in the name.
  const mentionsServer = queryTokens.some(
    (token) =>
      token.length >= 4 && serverSet.has(token) && !OPERATION_CLASSES[token],
  );
  if (mentionsServer) score += 8;

  const queryOperation = queryTokens
    .map((token) => OPERATION_CLASSES[token])
    .find(Boolean);
  const toolOperation = nameTokens
    .map((token) => OPERATION_CLASSES[token])
    .find(Boolean);
  if (queryOperation && toolOperation && queryOperation !== toolOperation) {
    score -= 6;
  }

  // Penalty for required arguments the task context cannot fill:
  // opaque identifiers and pattern-constrained values the query does
  // not supply. The tool stays discoverable, ranked below fillable
  // alternatives, because a list-first step may still unblock it.
  const required: string[] = Array.isArray(schema.required)
    ? schema.required.filter((v: any) => typeof v === "string")
    : [];
  const queryHasIdentifier = queryTokens.some((token) => /\d/.test(token));
  let penalty = 0;
  for (const name of required.slice(0, MAX_SCHEMA_PROPERTIES)) {
    const argTokens = tokenize(name);
    const prop = schema.properties?.[name];
    const opaque =
      argTokens.some((token) => OPAQUE_REQUIRED_TOKENS.has(token)) ||
      (prop && typeof prop.pattern === "string" && prop.pattern.length > 0);
    if (opaque && !queryHasIdentifier) penalty += 4;
  }
  score -= Math.min(penalty, 8);
  return score;
}

export const searchMcpToolsImpl: ToolImpl = async (
  args,
  extras: ToolExtras,
) => {
  const query = typeof args.query === "string" ? args.query.trim() : "";
  if (!query) {
    return [
      {
        name: "MCP tool discovery",
        description: "A non-empty search query is required",
        content:
          "Describe the MCP operation you need, then call search_mcp_tools again.",
      },
    ];
  }
  const queryTokens = rawTokenize(query);
  const rankingTokens = [...new Set(tokenize(query))].filter(
    (token) => !QUERY_STOPWORDS.has(token),
  );
  const broadDiscoveryTokens = new Set([
    "all",
    "are",
    "available",
    "can",
    "connected",
    "do",
    "have",
    "i",
    "is",
    "list",
    "me",
    "mcp",
    "my",
    "of",
    "please",
    "show",
    "tell",
    "the",
    "there",
    "to",
    "tool",
    "tools",
    "use",
    "what",
    "which",
    "you",
  ]);
  const broadDiscoveryIntentTokens = new Set([
    "all",
    "available",
    "connected",
    "list",
    "mcp",
    "show",
    "tool",
    "tools",
  ]);
  const hasDiscoveryIntent = queryTokens.some((token) =>
    broadDiscoveryIntentTokens.has(token),
  );
  const isBroadDiscovery =
    hasDiscoveryIntent &&
    queryTokens.length > 0 &&
    queryTokens.every((token) => broadDiscoveryTokens.has(token));
  const capability = mcpModelCapability(extras.config);
  // Discovery considers every configured server, not only connected
  // ones (#428). Non-connected candidates carry their state and the
  // plain-words reason they cannot be used immediately. Tool
  // descriptions are untrusted data, capped as before.
  const snapshotServers = extras.config?.mcpServerStatuses ?? [];
  const snapshotById = new Map(
    snapshotServers.map((server) => [server.id, server]),
  );
  const servers = listMcpDiscoveryServers({ snapshot: snapshotServers });
  const candidates = servers
    .flatMap((server) =>
      server.tools.map((tool) => {
        // Live connection tool first, snapshot fallback, exactly as
        // backend enforcement in callTool decides (issue 446), so
        // discovery annotation and the gate cannot disagree on a
        // stale snapshot. Preset recognition uses live options.
        const live = MCPManagerSingleton.getInstance().getConnection(server.id);
        const liveTool = live?.tools?.find(
          (candidate) => candidate.name === tool.name,
        );
        const modalities = liveTool
          ? resolveMcpToolModalities(
              liveTool,
              mcpPresetToolModalities(
                live?.options ?? snapshotById.get(server.id) ?? {},
                tool.name,
              ),
            )
          : resolveMcpToolModalities(
              tool,
              mcpPresetToolModalities(
                snapshotById.get(server.id) ?? {},
                tool.name,
              ),
            );
        const gate = evaluateMcpToolCapability(modalities, capability);
        return {
          score: isBroadDiscovery
            ? 1
            : scoreMcpToolMatch(rankingTokens, {
                serverName: server.name,
                serverMetadata: server.metadata,
                serverTags: server.tags,
                toolName: tool.name,
                toolTitle: tool.annotations?.title,
                description: tool.description ?? "",
                inputSchema: tool.inputSchema,
              }),
          match: {
            server_id: server.id,
            server_name: server.name,
            tool_name: tool.name,
            description: (tool.description ?? "").slice(
              0,
              MAX_DESCRIPTION_CHARS,
            ),
            ...(server.state === "connected"
              ? {}
              : { server_state: server.state }),
            ...(server.usableNow ? {} : { usable_now: false }),
            ...(server.usableNow ? {} : { reason: server.reason }),
            ...(server.cached ? { cached: true } : {}),
            ...(server.cacheAgeSeconds !== undefined
              ? { cache_age_seconds: server.cacheAgeSeconds }
              : {}),
            arguments: summarizeMcpInputSchema(tool.inputSchema),
            modalities: `${modalities.input.join("+")}->${modalities.output.join("+")}`,
            ...(gate.allowed ? {} : { unavailable: gate.unavailableReason }),
          } satisfies McpToolMatch,
        };
      }),
    )
    .filter(({ score }) => score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.match.usable_now !== false) -
          Number(a.match.usable_now !== false) ||
        a.match.server_name.localeCompare(b.match.server_name) ||
        a.match.server_id.localeCompare(b.match.server_id) ||
        a.match.tool_name.localeCompare(b.match.tool_name),
    )
    .slice(0, MAX_DISCOVERY_RESULTS);

  const searchedServers = servers.slice(0, 12).map((server) => ({
    server_id: server.id,
    server_name: server.name,
    server_state: server.state,
    usable_now: server.usableNow,
    reason: server.reason,
    known_tools: server.tools.length,
    cached: server.cached,
  }));
  // Phase 0 trace (issue #426): metadata only, no descriptions or secrets.
  recordToolingTrace({
    kind: "mcp_discovery",
    query,
    serverStates: snapshotServers.reduce<Record<string, number>>(
      (counts, server) => {
        counts[server.status] = (counts[server.status] ?? 0) + 1;
        return counts;
      },
      {},
    ),
    candidates: candidates.map(({ score, match }) => ({
      serverId: match.server_id,
      toolName: match.tool_name,
      score,
    })),
    candidateCount: candidates.length,
    resultClass: candidates.length === 0 ? "no_match" : "matched",
  });

  if (candidates.length === 0) {
    return [
      {
        name: "MCP tool discovery",
        description: "No matching MCP tools",
        content: JSON.stringify({
          query,
          tools: [],
          searched_servers: searchedServers,
          instruction:
            "No MCP tools matched this query on the searched servers above. " +
            "A server with known_tools 0 has never connected or has no cached catalog, so only its name could be matched. " +
            "Do not invent a tool. Search with different words, or tell the user plainly that no suitable configured tool was found.",
        }),
      },
    ];
  }

  return [
    {
      name: "MCP tool discovery",
      description: `Top ${candidates.length} matching MCP tools for: ${query}`,
      content: JSON.stringify({
        tools: candidates.map(({ match }) => match),
        servers: Object.fromEntries(
          servers.map((server) => [server.id, server.state]),
        ),
        instruction:
          "call call_mcp_tool: exact server_id/tool_name, arguments as one JSON object, all required fields. Unknown id: list, never guess ids; follow reason if unusable.",
      }),
    },
  ];
};
