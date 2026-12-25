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
      'Call with exactly this shape: {"tasks":[{"title":"...","prompt":"..."}]}. Launch exactly one write worker in an isolated git worktree to make a small, well-specified code change. The main tree stays untouched. The worker returns a typed result and a diff that the user reviews and explicitly applies or rejects in the worker row. Use for one bounded edit task with exact files and acceptance criteria. The worker cannot use terminal, MCP, browser, or delegate further, and cannot commit or push. Running repository tests executes code with host permissions and is blocked unless the user explicitly enables it in Settings.',
    parameters: {
      type: "object",
      required: ["tasks"],
      properties: {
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
