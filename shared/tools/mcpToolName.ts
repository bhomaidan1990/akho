import type { MCPServerStatus, MCPTool } from "..";
export function getMCPToolName(server: MCPServerStatus, tool: MCPTool) {
  return getToolNameFromMCPServer(server.name, tool.name);
}

export function getToolNameFromMCPServer(serverName: string, toolName: string) {
  // Replace any sequence of non-alphanumeric characters with a single underscore
  const serverPrefix = serverName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") // Remove leading/trailing underscores
    .replace(/_+/g, "_"); // Replace multiple sequential underscores with single underscore

  if (toolName.startsWith(serverPrefix)) {
    return toolName;
  }
  return `${serverPrefix}_${toolName}`;
}

const MAX_TOOL_NAME_CHARS = 128;
const MAX_TOOL_LIST_CHARS = 700;
const MAX_COMPLETE_TOOL_LIST = 24;
const MAX_TRUNCATED_TOOL_LIST = 8;

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length];
}

/**
 * Closest configured tool name for an unknown-tool failure, or undefined
 * when nothing is close enough to suggest without misleading the model.
 * Exact configured names only; the requested name is never echoed back
 * as a suggestion.
 */
export function closestMcpToolName(
  requested: string,
  available: readonly string[],
): string | undefined {
  const wanted = requested.trim().toLowerCase().slice(0, MAX_TOOL_NAME_CHARS);
  if (!wanted) return undefined;
  let best: { name: string; distance: number } | undefined;
  for (const name of new Set(available)) {
    if (!name || name.length > MAX_TOOL_NAME_CHARS) continue;
    const candidate = name.toLowerCase();
    if (candidate === wanted) return name;
    const distance = editDistance(wanted, candidate);
    if (!best || distance < best.distance) best = { name, distance };
  }
  if (!best) return undefined;
  const threshold = Math.max(2, Math.floor(wanted.length / 3));
  return best.distance <= threshold ? best.name : undefined;
}

/**
 * Bounded configured-tool list for unknown-tool guidance: complete when
 * short, otherwise explicitly truncated with the total count.
 */
export function formatMcpToolNameList(available: readonly string[]): string {
  const names = [...new Set(available.filter(Boolean))].sort((a, b) =>
    a.localeCompare(b),
  );
  if (names.length === 0) return "";
  const complete = names.join(", ");
  if (
    names.length <= MAX_COMPLETE_TOOL_LIST &&
    complete.length <= MAX_TOOL_LIST_CHARS
  ) {
    return complete;
  }
  const shown: string[] = [];
  let chars = 0;
  for (const name of names.slice(0, MAX_TRUNCATED_TOOL_LIST)) {
    if (shown.length > 0 && chars + name.length + 2 > MAX_TOOL_LIST_CHARS) {
      break;
    }
    shown.push(name);
    chars += name.length + 2;
  }
  return `first ${shown.length} of ${names.length} (list truncated): ${shown.join(", ")}`;
}
