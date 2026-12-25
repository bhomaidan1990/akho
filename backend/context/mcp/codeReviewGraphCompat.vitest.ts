import { describe, expect, it } from "vitest";
import { CODE_REVIEW_GRAPH_ALLOWED_TOOLS } from "@continuedev/shared/context/mcp/mcpPresets";
import {
  adaptCodeReviewGraphPrompt,
  CODE_REVIEW_GRAPH_WITHHELD_TOOL_MAP,
  sanitizeCodeReviewGraphToolResult,
  scrubWithheldToolNames,
} from "./codeReviewGraphCompat";
import type { McpPromptResult } from "./mcpAdapter";

const WITHHELD = Object.keys(CODE_REVIEW_GRAPH_WITHHELD_TOOL_MAP);

/** Upstream-like prompt result referencing withheld tools. */
function upstreamPrompt(text: string): McpPromptResult {
  return {
    description: "Workflow using get_affected_flows_tool and refactor_tool.",
    messages: [{ role: "user", content: { type: "text", text } }],
  };
}

const UPSTREAM_TEXTS: Record<string, string> = {
  review_changes:
    'Call get_affected_flows_tool(base="HEAD~1") and list_communities_tool.',
  architecture_map:
    "Call get_architecture_overview_tool, list_flows_tool, get_community_tool.",
  debug_issue:
    "Call semantic_search_nodes_tool(query=<keywords>) then get_flow_tool.",
  onboard_developer:
    "Call get_architecture_overview_tool, list_communities_tool, list_flows_tool.",
  pre_merge_check:
    'Call get_affected_flows_tool, refactor_tool(mode="dead_code"), find_large_functions_tool.',
};

describe("code-review-graph prompt adaptation", () => {
  it.each(Object.keys(UPSTREAM_TEXTS))(
    "%s is retrievable and references only exposed tools",
    (name) => {
      const args: Record<string, string> =
        name === "debug_issue"
          ? { description: "login timeout" }
          : { base: "origin/devel" };
      const adapted = adaptCodeReviewGraphPrompt(
        name,
        args,
        upstreamPrompt(UPSTREAM_TEXTS[name]),
      );
      expect(adapted.messages).toHaveLength(1);
      expect(adapted.messages[0].role).toBe("user");
      const text = adapted.messages[0].content.text ?? "";
      for (const withheld of WITHHELD) {
        expect(text).not.toContain(withheld);
        expect(adapted.description).not.toContain(withheld);
      }
      // Every *_tool name mentioned is in the six-tool allowlist.
      const mentioned = text.match(/[a-z_]+_tool/g) ?? [];
      expect(mentioned.length).toBeGreaterThan(0);
      for (const tool of mentioned) {
        expect(CODE_REVIEW_GRAPH_ALLOWED_TOOLS).toContain(tool);
      }
      expect(text).toContain("get_minimal_context_tool");
      expect(text).toContain('detail_level="minimal"');
    },
  );

  it("preserves prompt arguments in the adapted workflow", () => {
    const review = adaptCodeReviewGraphPrompt(
      "review_changes",
      { base: "origin/devel" },
      upstreamPrompt(UPSTREAM_TEXTS.review_changes),
    );
    expect(review.messages[0].content.text).toContain('base="origin/devel"');
    const debug = adaptCodeReviewGraphPrompt(
      "debug_issue",
      { description: "login timeout" },
      upstreamPrompt(UPSTREAM_TEXTS.debug_issue),
    );
    expect(debug.messages[0].content.text).toContain("login timeout");
  });

  it("scrubs withheld tools from unknown prompts of this server", () => {
    const adapted = adaptCodeReviewGraphPrompt(
      "some_future_prompt",
      {},
      upstreamPrompt(
        "Use semantic_search_nodes_tool, then refactor_tool, then query_graph_tool.",
      ),
    );
    const text = adapted.messages[0].content.text ?? "";
    for (const withheld of WITHHELD) {
      expect(text).not.toContain(withheld);
    }
    expect(text).toContain("query_graph_tool");
  });

  it("scrubWithheldToolNames maps equivalents and drops write tools", () => {
    expect(scrubWithheldToolNames("call get_affected_flows_tool")).toBe(
      "call get_impact_radius_tool",
    );
    expect(scrubWithheldToolNames("call refactor_tool")).not.toContain(
      "refactor_tool",
    );
  });
});

describe("code-review-graph suggestion sanitization", () => {
  it("maps minimal-context next_tool_suggestions to exposed tools only", () => {
    const payload = {
      status: "ok",
      next_tool_suggestions: [
        "detect_changes_tool",
        "semantic_search_nodes_tool",
        "get_architecture_overview_tool",
        "refactor_tool",
        "build_or_update_graph_tool",
      ],
    };
    const result = sanitizeCodeReviewGraphToolResult({
      content: [{ type: "text", text: JSON.stringify(payload) }],
      structuredContent: payload,
    });
    const expected = [
      "detect_changes_tool",
      "query_graph_tool",
      "list_graph_stats_tool",
    ];
    expect(
      (result.structuredContent as typeof payload).next_tool_suggestions,
    ).toEqual(expected);
    const textPayload = JSON.parse(result.content[0].text as string);
    expect(textPayload.next_tool_suggestions).toEqual(expected);
    for (const tool of expected) {
      expect(CODE_REVIEW_GRAPH_ALLOWED_TOOLS).toContain(tool);
    }
  });

  it("sanitizes nested suggestion fields and dedupes", () => {
    const result = sanitizeCodeReviewGraphToolResult({
      content: [],
      structuredContent: {
        nested: {
          suggested_tools: [
            "get_flow_tool",
            "query_graph_tool",
            "query_graph_tool",
          ],
        },
      },
    });
    expect((result.structuredContent as any).nested.suggested_tools).toEqual([
      "query_graph_tool",
    ]);
  });

  it("leaves non-JSON source snippets byte-identical", () => {
    const snippet =
      'const denied = ["refactor_tool", "semantic_search_nodes_tool"];';
    const result = sanitizeCodeReviewGraphToolResult({
      content: [{ type: "text", text: snippet }],
    });
    expect(result.content[0].text).toBe(snippet);
  });

  it("missing-graph payload stays graceful with no withheld suggestion", () => {
    const payload = {
      status: "not_ready",
      reason: "empty_graph",
      next_tool_suggestions: ["build_or_update_graph_tool"],
    };
    const result = sanitizeCodeReviewGraphToolResult({
      content: [{ type: "text", text: JSON.stringify(payload) }],
      structuredContent: payload,
    });
    expect((result.structuredContent as typeof payload).status).toBe(
      "not_ready",
    );
    expect(
      (result.structuredContent as typeof payload).next_tool_suggestions,
    ).toEqual([]);
  });
});
