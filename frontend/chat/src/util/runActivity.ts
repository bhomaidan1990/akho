import {
  ChatHistoryItem,
  MessageContent,
  ToolCallState,
} from "@continuedev/shared";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";

export type ToolCategory =
  "explore" | "edit" | "terminal" | "web" | "mcp" | "delegate" | "other";

export type RunPhase =
  | "thinking"
  | "exploring"
  | "editing"
  | "executing"
  | "awaiting_approval"
  | "planning"
  | "done";

export interface RunActivityCall {
  call: ToolCallState;
  category: ToolCategory;
  label: string;
}

export interface RunActivity {
  calls: RunActivityCall[];
  fileCount: number;
  searchCount: number;
  phase: RunPhase;
}

export const PHASE_LABELS: Record<RunPhase, string> = {
  thinking: "Thinking",
  exploring: "Exploring",
  editing: "Editing",
  executing: "Running commands",
  awaiting_approval: "Waiting for approval",
  planning: "Planning next moves",
  done: "",
};

const CATEGORY_BY_TOOL: Record<string, ToolCategory> = {
  [BuiltInToolNames.GrepSearch]: "explore",
  [BuiltInToolNames.FileGlobSearch]: "explore",
  [BuiltInToolNames.LSTool]: "explore",
  [BuiltInToolNames.ReadFile]: "explore",
  [BuiltInToolNames.ReadFileRange]: "explore",
  [BuiltInToolNames.ReadCurrentlyOpenFile]: "explore",
  [BuiltInToolNames.ReadImage]: "explore",
  [BuiltInToolNames.CodebaseTool]: "explore",
  [BuiltInToolNames.ReadSkill]: "explore",
  [BuiltInToolNames.SearchSkills]: "explore",
  [BuiltInToolNames.ExpandToolOutput]: "explore",
  [BuiltInToolNames.ViewDiff]: "explore",
  [BuiltInToolNames.ViewRepoMap]: "explore",
  [BuiltInToolNames.ViewSubdirectory]: "explore",
  [BuiltInToolNames.EditExistingFile]: "edit",
  [BuiltInToolNames.SingleFindAndReplace]: "edit",
  [BuiltInToolNames.MultiEdit]: "edit",
  [BuiltInToolNames.CreateNewFile]: "edit",
  [BuiltInToolNames.RenameFile]: "edit",
  [BuiltInToolNames.RunTerminalCommand]: "terminal",
  [BuiltInToolNames.TerminalSession]: "terminal",
  [BuiltInToolNames.InteractiveTerminal]: "terminal",
  [BuiltInToolNames.SearchWeb]: "web",
  [BuiltInToolNames.FetchUrlContent]: "web",
  [BuiltInToolNames.CallMcpTool]: "mcp",
  [BuiltInToolNames.SearchMcpTools]: "mcp",
  [BuiltInToolNames.DelegateResearch]: "delegate",
  [BuiltInToolNames.DelegateWrite]: "delegate",
  [BuiltInToolNames.DelegateStatus]: "delegate",
};

const READ_FILE_TOOLS = new Set<string>([
  BuiltInToolNames.ReadFile,
  BuiltInToolNames.ReadFileRange,
  BuiltInToolNames.ReadImage,
  BuiltInToolNames.ReadCurrentlyOpenFile,
]);

export function classifyTool(name: string): ToolCategory {
  const category = CATEGORY_BY_TOOL[name];
  if (category) {
    return category;
  }
  if (name.startsWith("browser_")) {
    return "web";
  }
  // Unknown and third-party tools stay unclassified rather than guessed at;
  // their rows still render, they just never join the exploration counts.
  return "other";
}

function strArg(args: any, key: string): string | undefined {
  const value = args?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function basename(path: string): string {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return cut >= 0 && cut < path.length - 1 ? path.slice(cut + 1) : path;
}

export function activityCallLabel(name: string, parsedArgs: any): string {
  const args = parsedArgs ?? {};
  const filepath = strArg(args, "filepath") ?? strArg(args, "path");
  const query = strArg(args, "query") ?? strArg(args, "pattern");
  switch (name) {
    case BuiltInToolNames.GrepSearch: {
      if (!query) {
        return "Grep search";
      }
      const scope = filepath ? ` in ${basename(filepath)}` : "";
      return `Grepped "${query}"${scope}`;
    }
    case BuiltInToolNames.FileGlobSearch:
      return query ? `Globbed "${query}"` : "Glob search";
    case BuiltInToolNames.LSTool: {
      const dir = strArg(args, "dirPath");
      return dir ? `Listed ${dir}` : "Listed directory";
    }
    case BuiltInToolNames.ReadFileRange: {
      const start = args?.startLine;
      const end = args?.endLine;
      const lines =
        typeof start === "number" && typeof end === "number"
          ? ` L${start}-${end}`
          : "";
      return filepath ? `Read ${basename(filepath)}${lines}` : "Read file";
    }
    case BuiltInToolNames.ReadFile:
    case BuiltInToolNames.ReadImage:
      return filepath ? `Read ${basename(filepath)}` : "Read file";
    case BuiltInToolNames.ReadCurrentlyOpenFile:
      return "Read open file";
    case BuiltInToolNames.CodebaseTool:
      return query ? `Searched codebase for "${query}"` : "Codebase search";
    case BuiltInToolNames.SearchWeb:
      return query ? `Searched web for "${query}"` : "Web search";
    case BuiltInToolNames.FetchUrlContent: {
      const url = strArg(args, "url");
      return url ? `Fetched ${url}` : "Fetched URL";
    }
    case BuiltInToolNames.RunTerminalCommand: {
      const command = strArg(args, "command");
      return command ? `Ran: ${command}` : "Ran command";
    }
    case BuiltInToolNames.CallMcpTool: {
      const server = strArg(args, "server_id");
      const tool = strArg(args, "tool_name");
      return server && tool ? `MCP ${server}.${tool}` : "MCP tool call";
    }
    case BuiltInToolNames.EditExistingFile:
    case BuiltInToolNames.SingleFindAndReplace:
    case BuiltInToolNames.MultiEdit:
      return filepath ? `Edited ${basename(filepath)}` : "Edited file";
    case BuiltInToolNames.CreateNewFile:
      return filepath ? `Created ${basename(filepath)}` : "Created file";
    case BuiltInToolNames.RenameFile: {
      const oldPath = strArg(args, "oldPath");
      const newPath = strArg(args, "newPath");
      return oldPath && newPath
        ? `Renamed ${basename(oldPath)} → ${basename(newPath)}`
        : "Renamed file";
    }
    case BuiltInToolNames.ReadSkill: {
      const skill = strArg(args, "name");
      return skill ? `Read skill "${skill}"` : "Read skill";
    }
    default:
      return name ? name.replaceAll("_", " ") : "tool use";
  }
}

function contentHasText(content: MessageContent | undefined): boolean {
  if (typeof content === "string") {
    return content.trim().length > 0;
  }
  if (Array.isArray(content)) {
    return content.some(
      (part) => part.type === "text" && part.text.trim().length > 0,
    );
  }
  return false;
}

export function buildRunActivity(
  history: ChatHistoryItem[],
  isStreaming = false,
): RunActivity {
  const turnStart = history.findLastIndex(
    (item) => item.message.role === "user",
  );
  const turn = history.slice(turnStart + 1);
  const calls: RunActivityCall[] = [];
  const files = new Set<string>();
  const searches = new Set<string>();
  let roundHasContent = false;

  for (const item of turn) {
    const role = item.message.role;
    if ((role === "assistant" || role === "thinking") && !roundHasContent) {
      roundHasContent = contentHasText(item.message.content);
    }
    for (const call of item.toolCallStates ?? []) {
      if (call.status === "canceled") {
        continue;
      }
      const name = call.toolCall.function?.name ?? "";
      const category = classifyTool(name);
      calls.push({
        call,
        category,
        label: activityCallLabel(name, call.parsedArgs),
      });
      if (call.status !== "done") {
        continue;
      }
      if (category === "explore" && READ_FILE_TOOLS.has(name)) {
        const path = strArg(call.parsedArgs, "filepath");
        if (path) {
          files.add(path);
        }
      }
      if (category === "explore" || category === "web" || category === "mcp") {
        const query =
          strArg(call.parsedArgs, "query") ??
          strArg(call.parsedArgs, "pattern");
        if (query) {
          searches.add(query);
        }
      }
    }
  }

  const running = (category: ToolCategory) =>
    calls.some(
      (entry) => entry.category === category && entry.call.status === "calling",
    );
  const awaitingApproval = calls.some(
    (entry) =>
      entry.call.status === "generated" || entry.call.awaitingApproval === true,
  );

  let phase: RunPhase;
  if (awaitingApproval) {
    phase = "awaiting_approval";
  } else if (running("edit")) {
    phase = "editing";
  } else if (running("terminal")) {
    phase = "executing";
  } else if (calls.some((entry) => entry.call.status === "calling")) {
    phase = "exploring";
  } else if (isStreaming) {
    phase = roundHasContent ? "planning" : "thinking";
  } else {
    phase = "done";
  }

  return { calls, fileCount: files.size, searchCount: searches.size, phase };
}
