import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const createPlanTool: Tool = {
  type: "function",
  displayTitle: "Create Implementation Plan",
  wouldLikeTo: "create an implementation plan",
  isCurrently: "creating an implementation plan",
  hasAlready: "created an implementation plan",
  readonly: true,
  group: BUILT_IN_GROUP_NAME,
  defaultToolPolicy: "allowedWithoutPermission",
  function: {
    name: BuiltInToolNames.CreatePlan,
    description:
      'Create or replace the structured plan for the current conversation. Use this in Plan mode after inspecting the workspace. Always include a short non-empty title, objective, concise summary, ordered tasks, relevant file paths, risks and testing strategy. Use execution "research" for read-only fleet work, "write" only for implementation that must use an isolated Phase B worktree, and "agent" for ordinary fresh Agent-session work. A write task must declare minimum write_capabilities, risk and write_budget. Plan approval is not write approval or Apply approval: delegate_write asks separately, and every diff still requires explicit human Apply/Reject. This changes only the plan; it does not edit project files.',
    parameters: {
      type: "object",
      required: ["title", "objective", "summary", "tasks"],
      properties: {
        title: {
          type: "string",
          description:
            'Required short descriptive plan title, a non-empty string such as "Fix login redirect". Never omit it or send an empty string.',
        },
        objective: {
          type: "string",
          description: "What the user wants to achieve.",
        },
        summary: {
          type: "string",
          description: "High-level implementation approach and key decisions.",
        },
        tasks: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["title", "description"],
            properties: {
              title: { type: "string" },
              description: { type: "string" },
              execution: {
                type: "string",
                enum: ["agent", "research", "write"],
                description:
                  'Execution policy: "research" for read-only inspection through the constrained fleet; "write" for implementation dispatched through isolated Phase B worktrees with separate approval and human Apply/Reject; "agent" for the normal fresh Agent-session path. Omit to use "agent".',

              },
              write_capabilities: {
                type: "array",
                items: {
                  type: "string",
                  enum: ["write_file", "edit_file", "delete_file"],
                },
                description:
                  'Required when execution is "write". Use the minimum capabilities needed; the worker allowlist is enforced again in the isolated worktree.',
              },
              risk: {
                type: "string",
                enum: ["low", "normal", "high"],
                description: 'Required when execution is "write".',
              },
              write_budget: {
                type: "object",
                required: ["context_tokens", "tool_calls", "time_seconds"],
                description:
                  'Required when execution is "write". Bounded per-task resource budget. Unknown cost does not bypass a configured cost cap.',
                properties: {
                  context_tokens: {
                    type: "integer",
                    minimum: 1,
                    maximum: 200000,
                  },
                  tool_calls: {
                    type: "integer",
                    minimum: 1,
                    maximum: 100,
                  },
                  time_seconds: {
                    type: "integer",
                    minimum: 1,
                    maximum: 3600,
                  },
                  cost_usd: {
                    type: "number",
                    minimum: 0,
                    maximum: 1000,
                  },
                },
              },
              files: {
                type: "array",
                items: { type: "string" },
                description: "Relevant workspace-relative file paths.",
              },
              dependencies: {
                type: "array",
                items: { type: "integer" },
                description:
                  "1-based numbers of earlier tasks whose concise results this task actually needs. Omit when none.",
              },
              acceptance_criteria: {
                type: "array",
                items: { type: "string" },
                description: "Observable criteria that prove this task done.",
              },
              check: {
                type: "object",
                required: ["command"],
                description:
                  "A command that proves the task is done, such as its test. The app runs it when the task is marked completed. Omit check entirely when no command can prove the task. Never send an empty check object or an empty command.",
                properties: {
                  command: { type: "string" },
                  exit_code: {
                    type: "integer",
                    description: "Exit code that means success. Default 0.",
                  },
                },
              },
            },
          },
        },
        risks: { type: "array", items: { type: "string" } },
        decisions: {
          type: "array",
          items: { type: "string" },
          description:
            "Architectural decisions later tasks and final validation must preserve.",
        },
        test_strategy: { type: "array", items: { type: "string" } },
        tools: {
          type: "array",
          items: { type: "string" },
          description:
            "Exact names of tools the tasks need beyond reading, editing and the terminal. Omit when none.",
        },
        skills: {
          type: "array",
          items: { type: "string" },
          description:
            "Exact names of enabled skills the tasks should follow, as found with search_skills. Omit when none.",
        },
      },
    },
  },
  systemMessageDescription: {
    prefix:
      "Record the reviewed approach with create_plan. Include concrete, ordered tasks and likely file paths, not just a prose summary.",
    exampleArgs: [
      ["title", "Add structured plan support"],
      [
        "objective",
        "Make Plan mode produce an editable implementation checklist.",
      ],
      [
        "summary",
        "Inspect existing session and tool flows, then add plan persistence and handoff.",
      ],
      [
        "tasks",
        '[{"title":"Add plan model","description":"Persist plan metadata","files":["shared/index.ts"]}]',
      ],
    ],
  },
  toolCallIcon: "ClipboardDocumentListIcon",
};
