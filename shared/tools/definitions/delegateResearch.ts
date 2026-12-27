import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

/**
 * Phase A subagent entry point (issue #418). Only advertised when
 * experimental.enableSubagentsPhaseA is on, so the parent pays zero
 * context for it by default. Workers are read-only researchers that
 * return typed evidence results. They cannot write, run commands, use
 * MCP or the web, or spawn further workers.
 */
export const delegateResearchTool: Tool = {
  type: "function",
  displayTitle: "Delegate Research",
  wouldLikeTo: "delegate research to read-only workers",
  isCurrently: "researching with read-only workers",
  hasAlready: "delegated research to read-only workers",
  readonly: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.DelegateResearch,
    description:
      "Launch 1 to 3 read-only research workers in parallel or queued, each investigating one independent question about this workspace with ls, grep, glob, and file reads only. Use it when a question splits into independent parts, for example tracing separate callers, settings, or tests. Each worker returns typed findings with file and line evidence, files read, and blockers. Workers cannot edit files, run commands, browse, or delegate further. Give each worker a self-contained prompt naming the exact files, symbols, or questions to check. Synthesize your answer from the returned findings and cite their evidence.",
    parameters: {
      type: "object",
      properties: {
        plan: {
          type: "object",
          description:
            "Optional validated decomposition plan (schemaVersion 1, objective, subtasks with dependencies and budgets). Runs sequentially read-only when decomposition planning is enabled. Use instead of tasks.",
        },
        waitForCompletion: {
          type: "boolean",
          description:
            "Internal orchestration option. When true, keep this tool call open until its workers settle and return the final typed snapshot. Leave unset for normal background runs.",
        },
        replan: {
          type: "object",
          description:
            "Optional evidence-linked replan: previousPlan, plan, originatingChecks from deterministic verification, previousPlanVersion, optional currentOrigin, proposedOrigin, requestedMode. Scope, cost, cloud origin, capability, or write changes prompt approval. Read-to-write never executes in this read-only path. Use instead of plan and tasks.",
        },
        tasks: {
          type: "array",
          minItems: 1,
          maxItems: 3,
          description: "Independent research tasks, at most 3.",
          items: {
            type: "object",
            required: ["title", "prompt"],
            properties: {
              title: {
                type: "string",
                description: "Short worker title, a few words.",
              },
              prompt: {
                type: "string",
                description:
                  "Self-contained research question with exact files, symbols, or checks, and what evidence to return.",
              },
            },
          },
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
  systemMessageDescription: {
    prefix: `To delegate independent read-only research to workers, call the ${BuiltInToolNames.DelegateResearch} tool with 1 to 3 tasks. For example:`,
    exampleArgs: [
      [
        "tasks",
        '[{"title":"Trace callers","prompt":"Find every caller of callTool with file and line evidence."}]',
      ],
    ],
  },
  toolCallIcon: "MagnifyingGlassIcon",
};
