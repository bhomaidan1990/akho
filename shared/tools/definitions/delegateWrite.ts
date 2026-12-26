import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";
export const delegateWriteTool: Tool = {
  type: "function",
  displayTitle: "Delegate Write",
  wouldLikeTo: "delegate a write task to an isolated worker",
  isCurrently: "writing in an isolated worktree",
  hasAlready: "delegated a write task",
  readonly: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.DelegateWrite,
    description:
      'Call with exactly this shape: {"tasks":[{"title":"...","prompt":"..."}]} for one write worker, or {"plan":{...}} with a validated decomposition plan containing kind write subtasks for an approved sequential write plan. A write plan is presented to the user with sequence, model, origin, budgets and cost, and needs separate approvals before any worker starts; execution approval never approves Apply. Launch exactly one write worker at a time in an isolated git worktree to make a small, well-specified code change. The main tree stays untouched. The worker returns a typed result and a diff that the user reviews and explicitly applies or rejects in the worker row. Use for one bounded edit task with exact files and acceptance criteria. The worker cannot use terminal, MCP, browser, or delegate further, and cannot commit or push. Running repository tests executes code with host permissions and is blocked unless the user explicitly enables it in Settings.',
    parameters: {
      type: "object",
      properties: {
        plan: {
          type: "object",
          description:
            "Validated decomposition plan with explicit kind write subtasks and writeCapabilities. Presented for separate human approvals, executed sequentially one writer at a time, stops at a pending diff.",
        },
        attempt: { type: "number", description: "Retry attempt, 1-based." },
        runId: {
          type: "string",
          description: "Prior write plan run id for a verified retry.",
        },
        onlySubtaskIds: {
          type: "array",
          items: { type: "string" },
          description: "Retry only these subtask ids.",
        },
        tasks: {
          type: "array",
          minItems: 1,
          maxItems: 1,
          description: "Exactly one write task.",
          items: {
            type: "object",
            required: ["title", "prompt"],
            properties: {
              title: { type: "string" },
              prompt: { type: "string" },
            },
          },
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
  systemMessageDescription: {
    prefix: `To delegate one isolated write task, call ${BuiltInToolNames.DelegateWrite} with exactly one task. For example:`,
    exampleArgs: [
      [
        "tasks",
        '[{"title":"Add hello file","prompt":"Create hello.txt containing hello."}]',
      ],
    ],
  },
  toolCallIcon: "PencilIcon",
};
