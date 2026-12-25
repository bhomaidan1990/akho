/**
 * Compatibility layer between upstream code-review-graph prompts and
 * Continue's six-tool read-only allowlist for that preset.
 *
 * Upstream `--tools` filters the tool catalogue but not prompts: the
 * five upstream prompts instruct the model to call tools Continue
 * withholds (affected flows, architecture overview, communities,
 * semantic search, refactor, and more), and get_minimal_context_tool
 * can suggest withheld tools in next_tool_suggestions. This module
 * rewrites those instructions and suggestions to the exposed tools
 * only, preserving each prompt's workflow. It is applied solely to a
 * recognized code-review-graph server (policy id
 * "code-review-graph"); unrelated MCP servers are untouched.
 */

import { CODE_REVIEW_GRAPH_ALLOWED_TOOLS } from "@continuedev/shared/context/mcp/mcpPresets";
import type { McpPromptResult, McpToolCallResult } from "./mcpAdapter";

/**
 * Upstream tools Continue withholds, mapped to the exposed tool that
 * covers the same need, or undefined when the tool writes and has no
 * read-only equivalent (suggestions for those are dropped).
 */
export const CODE_REVIEW_GRAPH_WITHHELD_TOOL_MAP: Record<
  string,
  string | undefined
> = {
  get_affected_flows_tool: "get_impact_radius_tool",
  get_architecture_overview_tool: "list_graph_stats_tool",
  list_flows_tool: "list_graph_stats_tool",
  get_community_tool: "query_graph_tool",
  list_communities_tool: "list_graph_stats_tool",
  semantic_search_nodes_tool: "query_graph_tool",
  get_flow_tool: "query_graph_tool",
  find_large_functions_tool: "query_graph_tool",
  refactor_tool: undefined,
  apply_refactor_tool: undefined,
  build_or_update_graph_tool: undefined,
  embed_graph_tool: undefined,
  generate_wiki_tool: undefined,
  run_postprocess_tool: undefined,
};

const ALLOWED = new Set<string>(CODE_REVIEW_GRAPH_ALLOWED_TOOLS);
const WITHHELD_NAMES = Object.keys(CODE_REVIEW_GRAPH_WITHHELD_TOOL_MAP);

/**
 * Replace every withheld tool name in free text with its exposed
 * equivalent, or with a plain description when it has none, so the
 * model is never instructed to call a tool it cannot see.
 */
export function scrubWithheldToolNames(text: string): string {
  let result = text;
  for (const name of WITHHELD_NAMES) {
    if (!result.includes(name)) {
      continue;
    }
    const replacement =
      CODE_REVIEW_GRAPH_WITHHELD_TOOL_MAP[name] ??
      "a withheld write tool (not available in this preset)";
    result = result.split(name).join(replacement);
  }
  return result;
}

const TOKEN_RULES = `## Rules for Token-Efficient Graph Usage
1. ALWAYS call \`get_minimal_context_tool\` first with a task description.
2. Use \`detail_level="minimal"\` on all tool calls unless the minimal output is insufficient.
3. Only escalate to \`detail_level="standard"\` for the specific entities that need deeper inspection.
4. Never request more than 3 tool calls per turn unless absolutely necessary.
5. Prefer targeted queries (query_graph_tool with a specific symbol) over broad scans.
6. When reviewing changes: detect_changes_tool(detail_level="minimal") first, then only expand on high-risk items.
7. Only these graph tools are available in this preset: ${CODE_REVIEW_GRAPH_ALLOWED_TOOLS.join(", ")}. Do not call or recommend any other graph tool. If the graph is missing or stale, say so and fall back to source search and the repository map; rebuilding the graph is the user's job in a terminal (\`code-review-graph build\`), not a tool call.`;

function promptText(body: string): string {
  return `${TOKEN_RULES}\n\n${body}\n`;
}

/**
 * Adapted workflows for the five upstream prompts, using only the
 * six exposed tools. Argument values (base ref, issue description)
 * are interpolated from the prompts/get arguments, falling back to
 * the upstream defaults.
 */
const ADAPTED_PROMPTS: Record<
  string,
  ((args: Record<string, string>) => string) | undefined
> = {
  review_changes: (args) => {
    const base = args.base || "HEAD~1";
    return promptText(`## Review Workflow
1. Call \`get_minimal_context_tool(task="review changes against ${base}", base="${base}")\` to get the risk overview.
2. If risk is "low": call \`detect_changes_tool(base="${base}", detail_level="minimal")\` and report the summary plus any test gaps.
3. If risk is "medium" or "high":
   a. Call \`detect_changes_tool(base="${base}", detail_level="standard")\` for the full change list.
   b. For each high-risk function, call \`query_graph_tool(pattern="callers_of", target=<func>, detail_level="minimal")\`.
   c. If more than 3 functions changed, call \`get_impact_radius_tool(detail_level="minimal")\` to trace the affected components and execution paths.
4. Summarize: risk level, what changed, test gaps, specific improvements needed. Verify test-gap claims in the source first: graph test linkage can miss existing test suites.

Do NOT call get_review_context_tool unless you need source code snippets for a specific function.`);
  },
  architecture_map: () =>
    promptText(`## Architecture Mapping Workflow
1. Call \`get_minimal_context_tool(task="map architecture")\` for graph size, top communities and affected flows.
2. Call \`list_graph_stats_tool()\` for node, edge and language totals.
3. For the 1-2 most central modules or entry points, call \`query_graph_tool(pattern="callees_of", target=<symbol>, detail_level="minimal")\` and \`query_graph_tool(pattern="callers_of", target=<symbol>, detail_level="minimal")\` to map real dependencies. Use source search to find entry-point symbol names when needed.
4. Produce a concise Mermaid diagram showing the main modules as boxes and the dependencies you actually observed as arrows. Community and flow detail beyond the minimal-context summary is not exposed in this preset: do not invent coupling or criticality scores.`),
  debug_issue: (args) => {
    const description = args.description || "<description>";
    return promptText(`## Debug Workflow
1. Call \`get_minimal_context_tool(task="debug: ${description}")\`.
2. Find candidate symbols with source search for keywords from the description, then call \`query_graph_tool(pattern="callers_of", target=<name>, detail_level="minimal")\` and \`query_graph_tool(pattern="callees_of", target=<name>, detail_level="minimal")\` for the top 1-2 results to trace the execution path.
3. If a recent change is suspected, call \`detect_changes_tool(detail_level="minimal")\` and check whether the suspect symbols changed.
4. Only call \`get_review_context_tool\` or \`get_impact_radius_tool\` if you need source snippets or the blast radius of a specific change.`);
  },
  onboard_developer: () =>
    promptText(`## Onboarding Workflow
1. Call \`get_minimal_context_tool(task="onboard developer")\` for graph size and top communities.
2. Call \`list_graph_stats_tool()\` for the technology overview.
3. Present the main modules from the minimal-context communities and stats as a table of names and sizes. Community membership and flow rankings beyond that summary are not exposed in this preset.
4. For the main entry points, call \`query_graph_tool(pattern="callees_of", target=<symbol>, detail_level="minimal")\` to show what they drive.
5. Only drill into a specific module if the developer asks.`),
  pre_merge_check: (args) => {
    const base = args.base || "HEAD~1";
    return promptText(`## Pre-Merge Check Workflow
1. Call \`get_minimal_context_tool(task="pre-merge check", base="${base}")\`.
2. Call \`detect_changes_tool(base="${base}", detail_level="minimal")\` for the risk score and test gaps.
3. If risk > 0.4: call \`get_impact_radius_tool(detail_level="minimal")\` for affected components and execution paths.
4. If test_gap_count > 0: call \`query_graph_tool(pattern="tests_for", target=<each untested function>, detail_level="minimal")\` for up to 3 functions, and verify in the source: graph test linkage can miss existing test suites.
5. Dead code and large-function checks have no direct equivalent in this preset: for changed symbols, use \`query_graph_tool(pattern="callers_of", target=<symbol>, detail_level="minimal")\` to check for remaining callers, and inspect the source for size. Do not claim a dead-code scan ran.
6. Only call \`get_impact_radius_tool\` again with standard detail if risk > 0.7.
7. Output: GO/NO-GO recommendation with 1-sentence justification + list of required follow-ups.`);
  },
};

/**
 * Adapt one prompts/get result to the six exposed tools. Known
 * upstream prompts get a rewritten workflow preserving their
 * arguments and message roles; unknown prompts from this server get
 * withheld tool names scrubbed from their text. The description is
 * scrubbed either way.
 */
export function adaptCodeReviewGraphPrompt(
  name: string,
  args: Record<string, string>,
  result: McpPromptResult,
): McpPromptResult {
  const adapted = ADAPTED_PROMPTS[name];
  return {
    ...result,
    description: result.description
      ? scrubWithheldToolNames(result.description)
      : result.description,
    messages: result.messages.map((message, index) => {
      if (message.content.type !== "text" || !message.content.text) {
        return message;
      }
      const text =
        adapted && index === 0
          ? adapted(args)
          : scrubWithheldToolNames(message.content.text);
      return { ...message, content: { ...message.content, text } };
    }),
  };
}

/** Map one suggested tool name to an exposed tool, or drop it. */
function mapSuggestedTool(name: unknown): string | undefined {
  if (typeof name !== "string") {
    return undefined;
  }
  if (ALLOWED.has(name)) {
    return name;
  }
  return CODE_REVIEW_GRAPH_WITHHELD_TOOL_MAP[name];
}

const SUGGESTION_KEYS = new Set([
  "next_tool_suggestions",
  "suggested_tools",
  "next_tools",
  "recommended_tools",
]);

/** Recursively rewrite suggestion arrays inside a parsed payload. */
function sanitizeSuggestions(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeSuggestions);
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (SUGGESTION_KEYS.has(key) && Array.isArray(entry)) {
      const mapped: string[] = [];
      for (const suggestion of entry) {
        const tool = mapSuggestedTool(suggestion);
        if (tool && !mapped.includes(tool)) {
          mapped.push(tool);
        }
      }
      out[key] = mapped;
    } else {
      out[key] = sanitizeSuggestions(entry);
    }
  }
  return out;
}

/**
 * Sanitize suggestion fields in a tool result, in structuredContent
 * and in JSON text content, so the agent only receives actionable
 * suggestions from the exposed catalogue. Non-JSON text (source
 * snippets) is left byte-identical.
 */
export function sanitizeCodeReviewGraphToolResult(
  result: McpToolCallResult,
): McpToolCallResult {
  return {
    ...result,
    structuredContent: result.structuredContent
      ? (sanitizeSuggestions(result.structuredContent) as Record<
          string,
          unknown
        >)
      : result.structuredContent,
    content: result.content.map((item) => {
      if (item.type !== "text" || typeof item.text !== "string") {
        return item;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(item.text);
      } catch {
        return item;
      }
      if (!parsed || typeof parsed !== "object") {
        return item;
      }
      return { ...item, text: JSON.stringify(sanitizeSuggestions(parsed)) };
    }),
  };
}
