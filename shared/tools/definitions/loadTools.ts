import type { ChatHistoryItem, Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

// Basic file tools (create_new_file, edit_existing_file, read_file,
// read_file_range) are deliberately not load-on-request: they are the
// core Agent surface, and holding them back forced models to guess a
// load name (for example edit_file) and loop on the failure. Mode
// filtering upstream still removes write tools in Chat and Plan mode.
export const LOAD_ON_REQUEST_TOOLS = new Set<string>([
  BuiltInToolNames.CreateRuleBlock,
  BuiltInToolNames.RequestRule,
  BuiltInToolNames.RememberFact,
  BuiltInToolNames.RecallMemory,
  BuiltInToolNames.ForgetFact,
  BuiltInToolNames.SearchSessions,
  BuiltInToolNames.ReadSkill,
  BuiltInToolNames.SearchSkills,
  BuiltInToolNames.InstallSkill,
  BuiltInToolNames.TakeScreenshot,
  BuiltInToolNames.ReadCurrentlyOpenFile,
  BuiltInToolNames.CodebaseTool,
  BuiltInToolNames.FetchUrlContent,
  BuiltInToolNames.GrepSearch,
]);

export const loadToolsTool: Tool = {
  type: "function",
  displayTitle: "Load Tools On Request",
  wouldLikeTo: "load the {{{ names }}} tools",
  isCurrently: "loading the {{{ names }}} tools",
  hasAlready: "loaded the {{{ names }}} tools",
  readonly: true,
  isInstant: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.LoadTools,
    description:
      "Load more tools by name. They can be called directly after this returns.",
    parameters: {
      type: "object",
      required: ["names"],
      properties: {
        names: {
          type: "array",
          items: { type: "string" },
          description: "Names of the tools to load",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
  toolCallIcon: "MagnifyingGlassIcon",
};

/**
 * Normalize both native function-call arrays and string-form arguments emitted
 * by text-based tool-call parsers. Keep this shared with the backend loader so
 * a successful load is recognized on the following model turn.
 */
export function normalizeLoadToolNames(raw: unknown): string[] {
  const values =
    typeof raw === "string"
      ? raw
          .trim()
          .replace(/^\[|\]$/g, "")
          .split(/[\s,]+/)
      : raw;
  if (!Array.isArray(values)) {
    return [];
  }
  return values
    .map((name) =>
      String(name)
        .trim()
        .replace(/^["']|["']$/g, ""),
    )
    .filter(Boolean);
}

function loadedToolNames(history: ChatHistoryItem[]): Set<string> {
  const names = new Set<string>();
  for (const item of history) {
    for (const call of item.toolCallStates ?? []) {
      if (
        call.status === "done" &&
        call.toolCall.function.name === BuiltInToolNames.LoadTools
      ) {
        for (const name of normalizeLoadToolNames(call.parsedArgs?.names)) {
          names.add(name);
        }
      }
    }
  }
  return names;
}

export function toolsForRequest(
  activeTools: Tool[],
  history: ChatHistoryItem[],
  neededNames: string[] = [],
): Tool[] {
  const loader = activeTools.find(
    (tool) => tool.function.name === BuiltInToolNames.LoadTools,
  );
  if (!loader) return activeTools;
  const loaded = new Set([...loadedToolNames(history), ...neededNames]);
  const held = activeTools.filter(
    (tool) =>
      LOAD_ON_REQUEST_TOOLS.has(tool.function.name) &&
      !loaded.has(tool.function.name),
  );
  const sent = activeTools.filter(
    (tool) => tool !== loader && !held.includes(tool),
  );
  if (!held.length) return sent;
  const catalog = held
    .map(
      (tool) =>
        `- ${tool.function.name}: ${tool.function.description?.split(/(?<=\.)\s/)[0] ?? ""}`,
    )
    .join("\n");
  return [
    ...sent,
    {
      ...loader,
      function: {
        ...loader.function,
        description: `${loader.function.description} Available:\n${catalog}`,
      },
    },
  ];
}
