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
      'Create or replace the structured plan for the current conversation. Use this in Plan mode after inspecting the workspace. Always include a short non-empty title (for example "Fix login redirect"), an objective, concise summary, ordered tasks with relevant file paths, risks, and a testing strategy. Mark read-only investigation tasks with execution "research"; keep implementation and validation tasks as "agent". This changes only the conversation plan; it does not edit project files.',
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
                enum: ["agent", "research"],
                description:
                  'Execution policy: "research" for read-only inspection or repository analysis that should run through the constrained research-worker fleet; "agent" for tasks that edit files, run commands, or otherwise require normal Agent execution. Omit to use "agent".',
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
