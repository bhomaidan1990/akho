import type { ConfigValidationError } from "./yaml-schema";

/**
 * Old-config tolerance only. Context providers were removed in favor
 * of Agent tools: entries in `context:` (config.yaml) or
 * `contextProviders:` (config.json), and indexed `docs:` entries, are
 * ignored with one warning per entry name per process. The user
 * config file is never rewritten.
 */
const AGENT_TOOL_FOR_LEGACY_ENTRY: Record<string, string> = {
  file: "read_file or a plain attachment",
  folder: "view_subdirectory, ls, or codebase",
  codebase: "codebase",
  capabilities: "search_mcp_tools, search_skills, or load_tools",
  currentFile: "read_currently_open_file",
  diff: "view_diff",
  terminal: "terminal_session or run_terminal_command",
  problems: "run_terminal_command with the project checker",
  rules: "system rules, which are always applied",
  tree: "ls or view_subdirectory",
  open: "read_currently_open_file",
  debugger:
    "no Agent tool replacement; debugger locals are no longer available",
  http: "fetch_url_content",
  search: "grep_search",
  os: "run_terminal_command",
  jira: "an MCP server tool",
  code: "grep_search and read_file",
  docs: "search_web or fetch_url_content; indexed docs are no longer available",
  url: "fetch_url_content",
  "repo-map": "view_repo_map",
  web: "search_web",
  mcp: "MCP tools via search_mcp_tools and call_mcp_tool",
};

const warned = new Set<string>();

/** Test-only: forget which legacy entries have been warned about. */
export function resetLegacyContextEntryWarnings(): void {
  warned.clear();
}

export function legacyContextEntryMessage(
  name: string,
  sourceFile?: string,
): string {
  const tool = AGENT_TOOL_FOR_LEGACY_ENTRY[name];
  return (
    `Context provider "${name}" was removed and is ignored. ` +
    (tool
      ? `Migration: use the Agent tool instead: ${tool}. `
      : "Migration: use Agent tools instead. ") +
    "Remove the entry from your config when convenient; it is not rewritten automatically." +
    (sourceFile ? ` Source: ${sourceFile}` : "")
  );
}

/**
 * One non-fatal warning per distinct legacy entry name, ever, per
 * process. Config reloads on every edit, so repeats must not re-warn.
 */
export function legacyContextEntryErrors(
  names: Iterable<string | undefined>,
  sourceFile?: string,
): ConfigValidationError[] {
  const errors: ConfigValidationError[] = [];
  for (const name of names) {
    const key = sourceFile ? name + "\n" + sourceFile : name;
    if (!name || !key || warned.has(key)) {
      continue;
    }
    warned.add(key);
    errors.push({
      fatal: false,
      severity: "info",
      message: legacyContextEntryMessage(name, sourceFile),
      ...(sourceFile ? { uri: sourceFile } : {}),
    });
  }
  return errors;
}

export function legacyDocsEntryErrors(
  docs: Iterable<unknown> | undefined,
  sourceFile?: string,
): ConfigValidationError[] {
  if (!docs || ![...docs].length) {
    return [];
  }
  return legacyContextEntryErrors(["docs"], sourceFile);
}
